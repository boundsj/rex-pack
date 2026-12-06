import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface, type Interface, type Key } from "node:readline";
import { Writable } from "node:stream";
import { removeLiveFiles, serveControl, UnknownOutcome, writeHostToken } from "./control.ts";
import { EventLog, readEvents } from "./eventlog.ts";
import { detectRenderOptions, type RenderOptions } from "../ui/format.ts";
import {
  claimHostEpoch, dispatchLockDirectory, eventsForEpoch, gitBranch, hostDirectory, isCurrentEpoch, paneLockDirectory, processInfo,
  publishHostLease, readStopIntent, readTurnInput, reapGroup, snapshot, socketFor, takeLock, tryTakeLockSync, turnInputPath, within,
  writeStopIntent, writeTurnInput, type GroupIdentity, type LockRelease,
} from "./hoststate.ts";
import {
  createViewState,
  reduceEvent,
  reduceNotice,
  renderCommit,
  renderLiveFooter,
  renderQuestionPrompt,
  renderRequestCard,
  safeText,
  statusOsc,
  waitingLine,
  type HeaderInfo,
} from "./render.ts";
import { OVERDUE_RESET_CAP_MS, validateResetWindow } from "../protocol/common.ts";
import {
  BACKOFF_BUDGET_MS, BACKOFF_SCHEDULE_MS, deterministicContinuationId, isRetryableTransient, nextBackoffDelay, QUIET_PROBE_MS,
  supportsAutoRetry, TRANSIENT_NUDGE, USAGE_LIMIT_NUDGE,
} from "./retry.ts";
import {
  HOST_PROTOCOL_VERSION, HostSpec, PANE_SHUTDOWN_CODE, SHUTDOWN_CODE, type InterruptionReason, type LogEvent, type PendingRequest, type SocketRequest,
} from "../protocol/host.ts";
import { RESUME_NUDGE } from "./resume.ts";
import {
  Failure, STEER_DEADLINE_MS, SteerRefused, transportFailure,
  type Decision, type ProviderSession, type RequestDraft, type SessionEvent, type SessionHooks, type TurnConfirmationEvidence,
  type TurnProbeResult,
} from "../protocol/session.ts";
import { PaneWriter } from "../ui/tty.ts";

type Source = "cli" | "pane" | "policy" | "provider" | "turn_end" | "stop" | "death";
type Terminal = Extract<SessionEvent, { type: "turn.ended" }>;
type NativeEvent = Extract<SessionEvent, { nativeTurnId: string }>;
type Factory = (spec: HostSpec, hooks: SessionHooks) => ProviderSession;

interface Acceptance {
  turn: number;
  sentAt: number;
}
interface Reply extends Acceptance {
  steered?: true;
}
/** What a send command was answered with, kept so a retry of the same commandId gets the same answer. */
type Outcome = { value: Reply } | { error: string; unknown?: true };
interface InFlightSteer {
  promise: Promise<Reply>;
  /** Settle as unknown because the host is stopping. */
  stop: (reason: string) => void;
}
interface ActiveTurn extends Acceptance {
  commandId: string;
  nativeId?: string;
  /** Set once the provider proved it received the input; each turn confirms at most once. */
  confirmed: boolean;
  /** Set once turn.dispatching is logged: from then on the provider may have the input. */
  dispatched: boolean;
  model: string | null;
  early: NativeEvent[];
  interruptPending: boolean;
  by: "cli" | "pane" | "retry" | "resume";
  /** The first turn of this turn's continuation chain (itself unless the host retried it). */
  rootTurn: number;
  /** Set by ctrlC for the rest of the turn, so a steer cannot land in a turn being interrupted. */
  interrupting: boolean;
  /** When the provider last said anything about this turn, for the silent-turn probe. */
  lastActivityAt: number;
  /** Set when the host started this turn by itself to continue a failed one. */
  continuation?: Continuation;
}
/** A turn that failed in a way the host retries by itself, and the continuation it will start. */
interface WaitState {
  turn: number;
  rootTurn: number;
  sentAt: number;
  model: string | null;
  reason: "usage_limit" | "backoff";
  resetAt: string;
  resetAtMs: number;
  attempt: number;
  continuationId: string;
  /** The latest moment the continuation may still be sent: the backoff budget's end, or the overdue cap. */
  deadlineMs: number;
  failure: Failure;
  /** Whether the failed turn was confirmed; if not, it was never dispatched and its own input is sent again. */
  confirmed: boolean;
  /** The provider identity when the wait began, which the continuation must still have. */
  accountFingerprint: string | null | undefined;
  effectiveModel: string | null | undefined;
  timer?: NodeJS.Timeout;
  tick?: NodeJS.Timeout;
  settled: boolean;
}
interface Continuation {
  rootTurn: number;
  sourceTurn: number;
  continuationId: string;
  /** "interruption": a resumed host continues a turn its predecessor never finished. */
  reason: WaitState["reason"] | "interruption";
  /** When the source turn was sent: a report written after it means the work may be done. */
  sourceSentAt: number;
  /** Past this, the continuation is never sent. */
  deadlineMs: number;
  /** The source turn's failure, which a continuation refused at dispatch ends with. */
  failure: Failure;
}
interface RequestEntry {
  draft: RequestDraft;
  visible: PendingRequest | null;
  turn: number | null;
  dispose: () => void;
  resolve: (decision: Decision) => void;
}

function failureOf(error: unknown, fallback: Failure["class"]): Failure {
  const parsed = Failure.safeParse(error);
  if (parsed.success) return parsed.data;
  return {
    class: fallback,
    message: error instanceof Error ? error.message : String(error),
    code: null,
    retryable: fallback === "transport",
  };
}

function answerMatches(request: PendingRequest, decision: Decision): boolean {
  if (decision.kind === "cancel" || decision.kind === "deny") return true;
  if (request.kind === "elicitation") return false;
  if (decision.kind === "approve") return request.kind !== "question";
  const ids = new Set((request.questions ?? []).map((question) => question.id));
  const keys = Object.keys(decision.answers);
  return request.kind === "question" && keys.length > 0 && keys.every((id) => ids.has(id));
}

export interface HostOptions {
  openTimeoutMs?: number;
  steerDeadlineMs?: number;
  /** Test only, fake provider only: the transient backoff delays. */
  backoffScheduleMs?: readonly number[];
  /** Test only, fake provider only: the transient backoff budget per root turn. */
  backoffBudgetMs?: number;
  /** Test only, fake provider only: how long a turn may stay silent before the host probes it. */
  quietProbeMs?: number;
  /** Test only, fake provider only: die right after a turn is accepted, before its dispatch is logged. */
  crashBeforeDispatch?: boolean;
}

export async function runHost(input: HostSpec, factory: Factory, options: HostOptions = {}): Promise<void> {
  // Parsed again so a spec from before epochs and retry gets their defaults (epoch 1, retries on).
  const spec = HostSpec.parse(input);
  const startedAt = processInfo(process.pid)?.startedAt;
  if (!startedAt) throw new Error("cannot identify host process");
  if (realpathSync(spec.hostDir) !== hostDirectory(realpathSync(spec.stateDir), spec.jobId)) {
    throw new Error("hostDir must be the job's private state directory");
  }
  const socketPath = socketFor(spec.hostDir, spec.jobId, spec.epoch);
  // The exclusive create of this epoch's claim file claims the job: a second start of the same
  // epoch fails here and touches nothing. A later epoch also needs the earlier host and its
  // provider proven gone, and epoch 1 refuses a folder an older host occupies. Until the claim is
  // published and the log opened, this process reads, creates and removes none of the control files.
  const lease = claimHostEpoch(spec.hostDir, spec.epoch, { pid: process.pid, startedAt, socketPath });
  // Publish the lease before the log: every append is fenced on it.
  publishHostLease(spec.hostDir, lease);
  const log = EventLog.open(spec.hostDir, { epoch: spec.epoch });
  try {
    // Epoch 1 uses the token its launcher made for it. A later epoch makes its own, replacing the
    // dead predecessor's, so no client holding the old token can reach this host.
    let token: string;
    if (spec.epoch === 1) {
      token = readFileSync(join(spec.hostDir, "token"), "utf8").trim();
    } else {
      token = randomBytes(32).toString("hex");
      writeHostToken(spec.hostDir, token);
    }
    if (!/^[0-9a-f]{64}$/.test(token)) throw new Error("invalid host token");
    await runClaimed(spec, factory, options, token, startedAt, log, socketPath);
  } catch (error) {
    // This process owns the folder now. The socket goes only if this host recorded it, and nothing
    // goes once a newer epoch took over.
    try {
      removeLiveFiles(spec.hostDir, socketPath, spec.epoch);
    } catch {}
    throw error;
  }
}

/**
 * Why a replacement host started without a resume plan must keep refusing new input, or null when
 * it may take input now: an earlier turn with no recorded end, a provider identity that differs from
 * the earlier epoch's, or an earlier epoch's model this one has not confirmed yet. A resumed host
 * (spec.resume) is judged by its own startup reconciliation instead. `current` is this epoch's
 * latest reported identity, from session.ready and any later session.identified.
 */
function replacementHold(
  spec: HostSpec, current: { accountFingerprint?: string | null; effectiveModel?: string | null },
): string | null {
  if (spec.epoch === 1) return null;
  const all = readEvents(spec.hostDir);
  const ownStart = all.findIndex((event) => event.type === "host.started" && event.epoch === spec.epoch);
  const prior = ownStart < 0 ? all : all.slice(0, ownStart);
  const ended = new Set(prior.flatMap((event) => event.type === "turn.ended" ? [event.turn] : []));
  // A turn settled by turn.waiting is finished once the continuation that consumed its wait has
  // finished, directly or through its own continuations.
  const continuedBy = new Map<number, number>();
  for (const event of prior) {
    if (event.type !== "turn.waiting") continue;
    const next = prior.find((accepted) => accepted.type === "turn.accepted" && accepted.continuationId === event.continuationId);
    if (next?.type === "turn.accepted") continuedBy.set(event.turn, next.turn);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const [turn, next] of continuedBy) {
      if (!ended.has(turn) && ended.has(next)) {
        ended.add(turn);
        changed = true;
      }
    }
  }
  const open = prior.find((event) => event.type === "turn.accepted" && !ended.has(event.turn));
  if (open?.type === "turn.accepted") {
    return `turn ${open.turn} from an earlier host has no recorded end; host epoch ${spec.epoch} takes no input until it is reconciled`;
  }
  // The earlier epoch's last reported identity, from its own events only.
  const lastStart = prior.findLast((event) => event.type === "host.started");
  const previous = lastStart?.type === "host.started" ? eventsForEpoch(prior, lastStart.epoch) : prior;
  let account: string | null | undefined;
  let model: string | null | undefined;
  for (const event of previous) {
    if (event.type === "session.ready" || event.type === "session.identified") {
      if (event.accountFingerprint !== undefined) account = event.accountFingerprint;
      if (event.effectiveModel !== undefined) model = event.effectiveModel;
    }
  }
  if (account && current.accountFingerprint && account !== current.accountFingerprint) {
    return `host epoch ${spec.epoch} signed in to a different provider account than the earlier host; it takes no input until it is reconciled`;
  }
  if (model && current.effectiveModel && model !== current.effectiveModel) {
    return `host epoch ${spec.epoch} runs ${current.effectiveModel}, not the earlier host's ${model}; it takes no input until it is reconciled`;
  }
  // The earlier host ran a known model: input waits until this one confirms the same model.
  if (model && !current.effectiveModel) {
    return `host epoch ${spec.epoch} has not confirmed it runs the earlier host's ${model}; it takes no input until it does`;
  }
  return null;
}

async function runClaimed(
  spec: HostSpec, factory: Factory, options: HostOptions,
  token: string, startedAt: string, log: EventLog, socketPath: string,
): Promise<void> {
  const outcomes = new Map<string, Outcome>();
  const inFlight = new Map<string, InFlightSteer>();
  const pending = new Set<RequestEntry>();
  const shownRequests = new Map<string, RequestEntry>();
  const resolved = new Map<string, Source>();
  // The private stop record is the one authority on a deliberate stop; read it right before any provider write.
  const stopRequested = () => readStopIntent(spec.stateDir, spec.jobId) !== null;
  // The job that launched this one was stopped. Checked before any continuation the host starts by
  // itself (a resume or a retry) reaches the provider: a stopped parent's child never carries on.
  const parentStopRequested = () => spec.parentJobId !== undefined && readStopIntent(spec.stateDir, spec.parentJobId) !== null;
  // Whether a newer host epoch took over. An unreadable lease counts as superseded.
  const superseded = () => {
    try {
      return !isCurrentEpoch(spec.hostDir, spec.epoch);
    } catch {
      return true;
    }
  };
  const STOPPED = "this job was stopped; it takes no more input";
  const SUPERSEDED = "a newer host took over this job; this one takes no more input";
  const RECONCILING = "host is reconciling previous turn; retry shortly";
  const WAITING_FOR_BRIEF = "Waiting for the initial task from rex-pack; type again once it starts.";
  const rawOutput = (text: string) => process.stdout.write(text);
  const status = (state: Parameters<typeof statusOsc>[0]) => rawOutput(statusOsc(state));

  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const renderOpts: RenderOptions = {
    ...detectRenderOptions(process.env, process.stdout, homedir()),
    workdir: spec.workdir,
    timeZone,
  };
  const header: HeaderInfo = {
    worker: spec.worker ?? spec.provider,
    ...(spec.label ? { label: spec.label } : {}),
    provider: spec.provider,
    model: spec.model,
    effort: spec.effort,
    ...(spec.speed ? { speed: spec.speed, speedPending: true } : {}),
    approvals: spec.approvals,
    workdir: spec.workdir,
    branch: spec.branch ?? gitBranch(spec.workdir),
  };
  const pane = new PaneWriter(process.stdout, {
    isTTY: process.stdout.isTTY,
    columns: renderOpts.width,
    utf8: renderOpts.utf8,
  });
  let viewState = createViewState(header);

  let open = false;
  let exited = false;
  let openingExit: Extract<SessionEvent, { type: "exited" }> | undefined;
  let providerExitLogged = false;
  let stopping = false;
  let shutdownOrigin: "cli" | "pane" = "pane";
  let shutdownWork: Promise<void> | undefined;
  // A later epoch continues the turn and request numbers its predecessors used.
  let nextTurn = log.lastTurn;
  let nextRequest = log.lastRequest;
  // Input is refused until startup reconciliation of any earlier epoch's turn is done.
  let reconciling = true;
  // Set when a replacement host must stay closed: why it refuses input.
  let held: string | null = null;
  // The session ID (and model) last logged as session.identified. Only a repeat of it is dropped.
  let identifiedAs: { id: string; model: string | null | undefined } | null = null;
  // This epoch's latest reported provider identity, from session.ready and session.identified.
  const identity: { accountFingerprint?: string | null; effectiveModel?: string | null } = {};
  // The model the provider most recently said it runs: from session.ready, session.identified, and
  // each turn's model events. A usage-limit continuation must still run this model.
  let runModel: string | null | undefined;
  let active: ActiveTurn | null = null;
  // Set while a failed turn waits to be continued by the host (usage-limit reset or backoff).
  let waiting: WaitState | null = null;
  // Per root turn: when its first retried failure happened, and how many retries it has used.
  // `lastUsageResetMs` is the latest usage-limit reset already waited for: only a later one waits again.
  const retryRoots = new Map<number, { firstFailureAt: number; backoffs: number; usageWaits: number; lastUsageResetMs?: number }>();
  const backoffSchedule = options.backoffScheduleMs ?? BACKOFF_SCHEDULE_MS;
  const backoffBudgetMs = options.backoffBudgetMs ?? BACKOFF_BUDGET_MS;
  const quietProbeMs = options.quietProbeMs ?? QUIET_PROBE_MS;
  let idleStatus: "idle" | "done" | "error" = "idle";
  let sessionModel: string | null = null;
  let group: GroupIdentity | undefined;
  let shown: PendingRequest | null = null;
  let answers: string[] = [];
  let input: { request: PendingRequest | null; secret: boolean } | undefined;
  let discardInput = false;
  let rlClosed = false;
  let lineBroken = false;
  let spinnerFrame = 0;
  let spinnerTimer: NodeJS.Timeout | undefined;
  const deferredCommits: string[] = [];

  const questions = () => shown?.kind === "question" ? shown.questions : undefined;
  const secretInput = () => input?.secret ?? questions()?.[answers.length]?.secret ?? false;
  // Provider output bypasses this stream. Suppress readline echo and redraws for a secret line.
  const echo = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (!secretInput()) {
        pane.noteExternalOutput(chunk.toString("utf8"));
        process.stdout.write(chunk);
      }
      callback();
    },
  });
  const terminal = process.stdin.isTTY ?? false;
  let rl: Interface | undefined;
  let secretDirty = false;
  const editingInput = () => input !== undefined || (terminal && (rl?.line.length ?? 0) > 0);
  const inputOwned = () => shown !== null || editingInput();

  function resetReadline(): void {
    secretDirty = false;
    if (!terminal || rlClosed || stopping || !rl) return;
    const prev = rl;
    rl = undefined;
    prev.close();
    rl = createReadline();
  }

  function stopSpinner(): void {
    if (spinnerTimer !== undefined) {
      clearInterval(spinnerTimer);
      spinnerTimer = undefined;
    }
  }

  function pauseLiveFooter(): void {
    stopSpinner();
    pane.pauseLive();
  }

  function syncLiveFooter(): void {
    const shouldRun = (viewState.phase === "starting" || viewState.phase === "working" || viewState.phase === "waiting")
      && !stopping && !exited && !inputOwned();
    if (!shouldRun) {
      stopSpinner();
      if (inputOwned()) pane.pauseLive();
      else pane.clearLive();
      return;
    }
    if (!pane.isTTY) return;
    const line = renderLiveFooter(viewState, spinnerFrame, Date.now(), renderOpts);
    if (line === null) {
      stopSpinner();
      pane.clearLive();
      return;
    }
    pane.updateLive([line]);
    pane.resumeLive();
    // A wait redraws on its one-second countdown tick only; the spinner timer is for live work.
    if (viewState.phase === "waiting") {
      stopSpinner();
      return;
    }
    if (spinnerTimer === undefined) {
      spinnerTimer = setInterval(() => {
        if (stopping || exited || inputOwned()) {
          pauseLiveFooter();
          return;
        }
        if (viewState.phase === "waiting") {
          stopSpinner();
          return;
        }
        spinnerFrame += 1;
        const next = renderLiveFooter(viewState, spinnerFrame, Date.now(), renderOpts);
        if (next === null) {
          stopSpinner();
          pane.clearLive();
          return;
        }
        pane.updateLive([next]);
      }, 100);
      spinnerTimer.unref();
    }
  }

  function commitPane(text: string): void {
    if (text.length === 0) return;
    if (inputOwned()) {
      deferredCommits.push(text);
      return;
    }
    if (deferredCommits.length > 0) {
      const chunks = deferredCommits.splice(0);
      chunks.push(text);
      pane.commitAll(chunks);
      return;
    }
    pane.commit(text);
  }

  function flushDeferred(force = false): void {
    if (deferredCommits.length === 0) return;
    if (!force && inputOwned()) return;
    const prefix = force && !lineBroken && terminal && (editingInput() || secretInput()) ? "\n" : "";
    if (prefix) lineBroken = true;
    const chunks = deferredCommits.splice(0);
    if (prefix) pane.commitRaw(prefix);
    pane.commitAll(chunks);
  }

  function applyEvent(event: LogEvent): void {
    const res = reduceEvent(viewState, event);
    viewState = res.state;
    if (viewState.phase !== "starting" && viewState.phase !== "working" && viewState.phase !== "waiting") {
      stopSpinner();
      pane.clearLive();
    }
    for (const item of res.commit) {
      commitPane(renderCommit(item, renderOpts));
    }
  }

  function applyNotice(text: string): void {
    const res = reduceNotice(viewState, text);
    viewState = res.state;
    for (const item of res.commit) {
      commitPane(renderCommit(item, renderOpts));
    }
  }

  // Pause live footer before readline echoes or moves cursor, and bind a line to the visible request.
  // Release the binding after readline processes the key if the input buffer is still empty.
  function captureRequest(_text: string | undefined, key: Key | undefined): void {
    if (rlClosed) return;
    pauseLiveFooter();
    if (secretInput()) secretDirty = true;
    if (!input && key?.name !== "return" && key?.name !== "enter") {
      input = { request: shown, secret: secretInput() };
    }
  }

  function releaseEmptyInput(): void {
    if (stopping || discardInput || rlClosed || !terminal || !input || !rl) return;
    if (rl.line.length > 0 || rl.cursor > 0) return;
    const wasSecret = input.secret;
    input = undefined;
    if (wasSecret || secretDirty) resetReadline();
    if (shown === null) flushDeferred();
    updatePane();
    syncLiveFooter();
  }

  function discardPendingInput(): void {
    const wasSecret = secretInput();
    if (!rlClosed && terminal && (wasSecret || secretDirty)) {
      resetReadline();
    } else if (!rlClosed && terminal && rl?.line) {
      discardInput = true;
      try {
        rl.write(undefined, { name: "return" });
      } finally {
        discardInput = false;
      }
    }
    input = undefined;
  }

  const onResize = () => {
    const cols = typeof process.stdout.columns === "number" && Number.isFinite(process.stdout.columns) && process.stdout.columns > 0
      ? Math.floor(process.stdout.columns)
      : undefined;
    renderOpts.width = cols;
    pane.resize(cols);
    syncLiveFooter();
  };
  if (process.stdout.isTTY) process.stdout.on("resize", onResize);

  function promptQuestion(): void {
    const list = questions();
    const question = list?.[answers.length];
    if (list && question) pane.commit(renderQuestionPrompt(question, answers.length, list.length));
  }

  function updatePane(): void {
    if (!stopping && !exited) {
      const blocked = [...shownRequests.values()].some((entry) => entry.visible?.blocking);
      // A wait is still work in progress: "working", with the countdown as Rex's status message.
      if (!blocked && !active && waiting) rawOutput(statusOsc("working", waitingLine(waiting, Date.now(), renderOpts)));
      else status(blocked ? "blocked" : active || !open ? "working" : idleStatus);
    }
    if (editingInput()) return;
    if (secretDirty) resetReadline();
    if (shown === null) flushDeferred();
    const next = [...shownRequests.values()][0]?.visible ?? null;
    if (shown?.id !== next?.id) {
      shown = next;
      answers = [];
      if (next) {
        pauseLiveFooter();
        if (questions()?.length) {
          pane.commit(renderRequestCard(next, { ...renderOpts, questionFollows: true }));
          promptQuestion();
        } else {
          pane.commit(renderRequestCard(next, renderOpts));
        }
      }
    }
  }

  function settle(entry: RequestEntry, decision: Decision, by: Source, withdrawn = false): void {
    if (!pending.delete(entry)) return;
    entry.dispose();
    const request = entry.visible;
    if (request) {
      shownRequests.delete(request.id);
      resolved.set(request.id, by);
      if (shown?.id === request.id) {
        shown = null;
        answers = [];
      }
      applyEvent(log.append({
        type: "request.resolved", id: request.id, outcome: withdrawn ? "withdrawn" : decision.kind, by,
      }));
    }
    entry.resolve(decision);
    // A decision someone made is handed to the provider's callback above. Once the callback's own
    // continuation has run, record that it reached the provider, so a later epoch can tell a decision
    // the provider took from one that died with this host.
    if (request && (by === "cli" || by === "pane" || by === "policy")) {
      setImmediate(() => {
        if (exited) return;
        try {
          applyEvent(log.append({ type: "request.delivered", turn: request.turn, id: request.id }));
        } catch {
          // A newer epoch owns the log; it never saw this decision reach a provider.
        }
      });
    }
    updatePane();
    syncLiveFooter();
  }

  function reveal(entry: RequestEntry): void {
    const { draft, turn } = entry;
    const request: PendingRequest = { ...draft, turn, id: `r${++nextRequest}`, seq: log.nextSeq };
    applyEvent(log.append({ type: "request.opened", request }));
    entry.visible = request;
    if (request.kind === "elicitation") {
      applyNotice("Provider elicitation declined by policy.");
      settle(entry, { kind: "deny" }, "policy");
    } else {
      shownRequests.set(request.id, entry);
      updatePane();
      syncLiveFooter();
    }
  }

  function request(draft: RequestDraft, withdrawn: AbortSignal): Promise<Decision> {
    const turn = active;
    if (stopping || exited || withdrawn.aborted || (!turn && draft.nativeTurnId !== null)
      || (turn?.nativeId && draft.nativeTurnId !== null && draft.nativeTurnId !== turn.nativeId)) {
      return Promise.resolve({ kind: "cancel" });
    }
    return new Promise((resolve) => {
      const withdraw = () => settle(entry, { kind: "cancel" }, "provider", true);
      const entry: RequestEntry = {
        draft, turn: turn?.turn ?? null, visible: null, resolve,
        dispose: () => withdrawn.removeEventListener("abort", withdraw),
      };
      pending.add(entry);
      withdrawn.addEventListener("abort", withdraw, { once: true });
      if (draft.nativeTurnId === null || turn?.nativeId || draft.kind === "elicitation") reveal(entry);
    });
  }

  function decide(id: string, seq: number, decision: Decision, by: "pane" | "cli"): PendingRequest {
    const entry = shownRequests.get(id);
    const request = entry?.visible;
    if (!entry || !request) {
      const source = resolved.get(id);
      throw new Error(source ? `${id} already resolved by ${source}` : `unknown request ${id}`);
    }
    if (request.seq !== seq) throw new Error(`sequence mismatch for ${id}`);
    if (!answerMatches(request, decision)) throw new Error(`invalid decision for ${id}`);
    fence();
    // A recorded stop wins over any grant still on its way: only a refusal may reach the provider.
    if (decision.kind !== "deny" && stopRequested()) throw new Error(STOPPED);
    settle(entry, decision, by);
    return request;
  }

  function endTurn(
    turn: ActiveTurn, ended: Pick<Terminal, "status" | "failure" | "speed" | "speedNote"> & { interruptionReason?: InterruptionReason },
    by: "turn_end" | "stop" | "death", reportSince: number = turn.sentAt,
  ): void {
    if (active !== turn) return;
    for (const entry of pending) if (entry.turn === turn.turn) settle(entry, { kind: "cancel" }, by);
    // A failure the host retries by itself is settled by one durable turn.waiting, never a failed turn.ended.
    if (by === "turn_end" && ended.status === "failed" && ended.failure) {
      const decision = retryDecision(turn, ended.failure);
      if (decision.wait) {
        enterWait(turn, ended.failure, decision.wait);
        return;
      }
      if (decision.failure) ended = { ...ended, failure: decision.failure };
    }
    let report = null;
    try {
      report = snapshot(spec.hostDir, spec.jobDir, turn.turn, reportSince);
    } catch {
      ended = { status: "failed", failure: transportFailure(`could not snapshot report for turn ${turn.turn}`) };
    }
    const endedEvent = log.append({
      type: "turn.ended", turn: turn.turn, status: ended.status, report,
      ...(ended.failure ? { failure: ended.failure } : {}),
      ...(turn.model ? { model: turn.model } : {}),
      ...(ended.speed !== undefined ? { speed: ended.speed } : {}),
      ...(ended.speedNote !== undefined ? { speed_note: ended.speedNote } : {}),
      ...(ended.status === "interrupted" && ended.interruptionReason ? { interruptionReason: ended.interruptionReason } : {}),
    });
    active = null;
    idleStatus = ended.status === "completed" ? "done" : "error";
    applyEvent(endedEvent);
    updatePane();
    syncLiveFooter();
  }

  /** Whether the worker wrote result.md after `sentAt`: the turn's work may be done. */
  function freshReport(sentAt: number): boolean {
    try {
      const stat = statSync(join(spec.jobDir, "result.md"));
      return stat.isFile() && stat.mtimeMs > sentAt;
    } catch {
      return false;
    }
  }

  type WaitPlan = Pick<WaitState, "reason" | "resetAtMs" | "attempt" | "continuationId" | "deadlineMs">;
  /**
   * Whether the host continues a failed turn by itself, and how. Only on a provider that supports
   * it, on a runtime that is still usable, with no stop, and only when delivery is known: the
   * provider confirmed the input, or the turn was never dispatched. `failure` replaces the turn's
   * failure when retries ran out.
   */
  function retryDecision(turn: ActiveTurn, failure: Failure): { wait?: WaitPlan; failure?: Failure } {
    if (!failure.retryable) return {};
    const usage = failure.class === "usage_limit";
    if (!usage && !isRetryableTransient(failure)) return {};
    // A turn the user or CLI is interrupting is never continued.
    if (turn.interrupting || turn.interruptPending) return {};
    if (!supportsAutoRetry(spec.provider) || session?.isUsable?.() === false) return {};
    if (stopping || exited || stopRequested() || superseded()) return {};
    if (turn.dispatched && !turn.confirmed) return {};
    if (freshReport(turn.sentAt)) return {};
    const now = Date.now();
    const root = retryRoots.get(turn.rootTurn) ?? { firstFailureAt: now, backoffs: 0, usageWaits: 0 };
    if (usage) {
      if (!spec.retry.usageLimits || !failure.resetAt) return {};
      // The continuation must run as the same account on the same model, so both must be known now
      // and the provider must be able to confirm them again at wakeup.
      if (!identity.accountFingerprint || !runModel || !session?.verifyIdentity) return {};
      const window = validateResetWindow(failure.resetAt, now);
      if (!window.ok) return {};
      // One attempt per reset on a root turn: a reset already waited for (often one already past)
      // never schedules another wait, so an exhausted window can't loop.
      if (root.lastUsageResetMs !== undefined && window.resetAtMs <= root.lastUsageResetMs) return {};
      const resetAt = new Date(window.resetAtMs).toISOString();
      const continuationId = deterministicContinuationId(spec.jobId, turn.rootTurn, "usage_limit", resetAt);
      if (log.seenContinuationIds.has(continuationId)) return {};
      const attempt = root.usageWaits + 1;
      retryRoots.set(turn.rootTurn, { ...root, usageWaits: attempt, lastUsageResetMs: window.resetAtMs });
      return {
        wait: { reason: "usage_limit", resetAtMs: window.resetAtMs, attempt, continuationId, deadlineMs: window.resetAtMs + OVERDUE_RESET_CAP_MS },
      };
    }
    const attempt = root.backoffs + 1;
    const delay = nextBackoffDelay(attempt, now - root.firstFailureAt, backoffSchedule, backoffBudgetMs);
    if (delay === null) {
      if (root.backoffs === 0) return {};
      const retries = root.backoffs === 1 ? "1 automatic retry" : `${root.backoffs} automatic retries`;
      return { failure: { ...failure, message: `${failure.message} (gave up after ${retries})` } };
    }
    const continuationId = deterministicContinuationId(spec.jobId, turn.turn, "backoff", String(attempt));
    if (log.seenContinuationIds.has(continuationId)) return {};
    retryRoots.set(turn.rootTurn, { ...root, backoffs: attempt });
    return { wait: { reason: "backoff", resetAtMs: now + delay, attempt, continuationId, deadlineMs: root.firstFailureAt + backoffBudgetMs } };
  }

  /** Settle the failed turn with one synced turn.waiting and keep the host alive until it can continue. */
  function enterWait(turn: ActiveTurn, failure: Failure, plan: WaitPlan): void {
    const resetAt = new Date(plan.resetAtMs).toISOString();
    const event = log.append({
      type: "turn.waiting", turn: turn.turn, rootTurn: turn.rootTurn, reason: plan.reason, resetAt,
      attempt: plan.attempt, continuationId: plan.continuationId, failure,
    }, { sync: true });
    active = null;
    const w: WaitState = {
      ...plan, turn: turn.turn, rootTurn: turn.rootTurn, sentAt: turn.sentAt, model: turn.model, resetAt, failure,
      confirmed: turn.confirmed, accountFingerprint: identity.accountFingerprint, effectiveModel: runModel,
      settled: false,
    };
    waiting = w;
    applyEvent(event);
    startWait(w);
  }

  /** Run a wait: the pane countdown and Rex's status message once a second, and the wakeup timer. */
  function startWait(w: WaitState): void {
    w.tick = setInterval(() => {
      if (waiting !== w) return;
      updatePane();
      syncLiveFooter();
    }, 1000);
    w.tick.unref();
    updatePane();
    syncLiveFooter();
    armWake(w);
  }

  // Short steps, so a machine that slept past the reset wakes promptly once it is awake again.
  function armWake(w: WaitState): void {
    if (w.settled || waiting !== w) return;
    const remaining = w.resetAtMs - Date.now();
    if (remaining <= 0) {
      void wake(w);
      return;
    }
    w.timer = setTimeout(() => armWake(w), Math.min(remaining, 30_000));
  }

  function clearWait(w: WaitState): void {
    w.settled = true;
    clearTimeout(w.timer);
    clearInterval(w.tick);
    if (waiting === w) waiting = null;
  }

  /** End a waiting turn for good, without continuing it. "completed" means the worker's fresh report stands. */
  function endWaiting(w: WaitState, status: "completed" | "failed" | "interrupted", failure?: Failure): void {
    if (w.settled) return;
    clearWait(w);
    let report = null;
    try {
      report = snapshot(spec.hostDir, spec.jobDir, w.turn, w.sentAt);
    } catch {}
    const ended = log.append({
      type: "turn.ended", turn: w.turn, status, report,
      ...(failure ? { failure } : {}),
      ...(w.model ? { model: w.model } : {}),
    });
    idleStatus = status === "completed" && report ? "done" : "error";
    applyEvent(ended);
    updatePane();
    syncLiveFooter();
  }

  type ContinuationCheck =
    | { kind: "superseded" } | { kind: "stopped" } | { kind: "report" } | { kind: "defer" } | { kind: "refuse"; why: string };
  const blockingRequest = () => [...pending].some((entry) => entry.visible?.blocking);
  /**
   * What still stands between a continuation and the provider write, or null when it may be sent.
   * Checked at wakeup, again after every asynchronous step, and last inside the dispatch lock right
   * before the provider is asked: the budget, a fresh report, a person being asked something, a
   * stop, the epoch lease, and the runtime.
   */
  function continuationCheck(c: Pick<Continuation, "reason" | "sourceSentAt" | "deadlineMs">): ContinuationCheck | null {
    if (superseded()) return { kind: "superseded" };
    if (stopRequested() || parentStopRequested()) return { kind: "stopped" };
    if (Date.now() > c.deadlineMs) {
      return {
        kind: "refuse",
        why: c.reason === "usage_limit" ? "the usage limit reset is more than 24 hours overdue"
          : "the automatic retry budget ran out before it could be sent",
      };
    }
    // The worker wrote its report meanwhile: that report stands, and nothing may overwrite it.
    if (freshReport(c.sourceSentAt)) return { kind: "report" };
    // A request still waiting on a person goes first.
    if (blockingRequest()) return { kind: "defer" };
    const provider = session;
    if (!provider || exited || provider.isUsable?.() === false) return { kind: "refuse", why: "the provider session is no longer usable" };
    return null;
  }

  /** At the reset (or after the backoff delay): check again that continuing is still right, then start the continuation. */
  async function wake(w: WaitState): Promise<void> {
    if (w.settled || waiting !== w || stopping) return;
    const refuse = (why: string) => endWaiting(w, "failed", { ...w.failure, message: `${w.failure.message}; not continued: ${why}` });
    const c = { reason: w.reason, sourceSentAt: w.sentAt, deadlineMs: w.deadlineMs };
    // Acts on a failed check. Returns true when the wakeup must stop here.
    const stopsHere = (check: ContinuationCheck | null): boolean => {
      if (!check) return false;
      switch (check.kind) {
        case "superseded":
          clearWait(w);
          void shutdown();
          break;
        case "stopped":
          endWaiting(w, "interrupted", transportFailure(STOPPED));
          break;
        case "report":
          endWaiting(w, "completed");
          break;
        case "defer":
          // Look again shortly.
          w.timer = setTimeout(() => void wake(w), 1000);
          break;
        case "refuse":
          refuse(check.why);
          break;
      }
      return true;
    };
    const gone = () => w.settled || waiting !== w || stopping;
    try {
      if (stopsHere(continuationCheck(c))) return;
      if (nextTurn > w.turn) return refuse("a newer turn started");
      if (log.seenContinuationIds.has(w.continuationId)) return refuse("this continuation was already sent");
      const provider = session!;
      if (w.reason === "usage_limit") {
        // Never continue as a different account or on a different model than the turn ran with,
        // nor when either can't be confirmed.
        if (!provider.verifyIdentity) return refuse("the provider can't confirm its account and model");
        if (!w.accountFingerprint || !w.effectiveModel) return refuse("the account or model the turn ran with is unknown");
        let current: { accountFingerprint: string | null; effectiveModel: string | null };
        try {
          current = await within(() => provider.verifyIdentity!(), 15_000, "provider identity check timed out");
        } catch (error) {
          if (gone()) return;
          return refuse(`could not confirm the provider account and model (${error instanceof Error ? error.message : String(error)})`);
        }
        if (gone()) return;
        if (!current.accountFingerprint) return refuse("could not confirm the provider account");
        if (current.accountFingerprint !== w.accountFingerprint) return refuse("the provider is no longer signed in to the same account");
        if (!current.effectiveModel) return refuse("could not confirm the provider model");
        if (current.effectiveModel !== w.effectiveModel) return refuse(`the provider no longer runs ${w.effectiveModel}`);
        // The identity check took time: everything else is checked again.
        if (stopsHere(continuationCheck(c))) return;
        if (nextTurn > w.turn) return refuse("a newer turn started");
      }
      // A confirmed turn gets a fixed nudge; a turn never dispatched gets its own saved input.
      const text = w.confirmed ? (w.reason === "usage_limit" ? USAGE_LIMIT_NUDGE : TRANSIENT_NUDGE) : readTurnInput(spec.hostDir, w.turn);
      if (text === null) return refuse("its input was not saved");
      accept(text, w.continuationId, "retry", {
        rootTurn: w.rootTurn, sourceTurn: w.turn, continuationId: w.continuationId,
        reason: w.reason, sourceSentAt: w.sentAt, deadlineMs: w.deadlineMs, failure: w.failure,
      });
      clearWait(w);
    } catch (error) {
      try {
        refuse(error instanceof Error ? error.message : String(error));
      } catch {
        // The log refused the end, so a newer epoch owns the job: stop this host.
        clearWait(w);
        void shutdown();
      }
    }
  }

  /**
   * A continuation turn that was accepted but must not be sent after all, settled without asking the
   * provider. Never retried again. Returns false when it should be looked at again shortly.
   */
  function settleUnsent(turn: ActiveTurn, c: Continuation, check: ContinuationCheck): boolean {
    switch (check.kind) {
      case "defer":
        return false;
      case "superseded":
        queueMicrotask(() => void shutdown());
        return true;
      case "stopped":
        endTurn(turn, { status: "interrupted", failure: transportFailure(STOPPED) }, "stop");
        return true;
      case "report":
        // The source turn's fresh report is this continuation's result: settle done with it.
        endTurn(turn, { status: "completed" }, "stop", c.sourceSentAt);
        return true;
      case "refuse":
        endTurn(turn, { status: "failed", failure: { ...c.failure, message: `${c.failure.message}; not continued: ${check.why}` } }, "stop");
        return true;
    }
  }

  /** Ask the provider about a turn that has said nothing for quietProbeMs. Never sends input. */
  let probing = false;
  async function probeQuiet(): Promise<void> {
    const turn = active;
    const provider = session;
    if (probing || !turn || !provider?.probeTurn || turn.nativeId === undefined || stopping || exited) return;
    const asked = () => [...pending].some((entry) => entry.turn === turn.turn);
    if (asked()) return;
    const quietMs = Date.now() - turn.lastActivityAt;
    if (quietMs < quietProbeMs) return;
    const nativeTurnId = turn.nativeId;
    probing = true;
    let result: TurnProbeResult;
    try {
      result = await within(() => provider.probeTurn!(nativeTurnId), 30_000, "provider probe timed out");
    } catch (error) {
      result = { state: "unknown", detail: error instanceof Error ? error.message : String(error) };
    } finally {
      probing = false;
    }
    // Act only on the turn that was probed, and only if nobody is being asked anything now.
    if (active !== turn || stopping || exited || asked()) return;
    turn.lastActivityAt = Date.now();
    try {
      applyEvent(log.append({ type: "turn.probed", turn: turn.turn, quietMs: Math.round(quietMs), state: result.state, detail: result.detail }));
      if (result.state !== "failed") return;
      // The provider confirmed the turn is over: it always settles. A retryable failure on a usable
      // runtime waits to be continued; anything else (a sign-in failure, an interrupt) ends failed.
      const failure: Failure = result.failure ?? {
        class: "provider", message: result.detail || "the provider reports the turn failed", code: null, retryable: false,
      };
      endTurn(turn, { status: "failed", failure }, "turn_end");
    } catch {
      void shutdown();
    }
  }
  const probeTimer = setInterval(() => void probeQuiet(), Math.max(25, Math.min(30_000, Math.floor(quietProbeMs / 4))));
  probeTimer.unref();

  /**
   * Why a shutdown interrupts a turn. A pane close (SIGHUP, stdin closed) with no stop recorded is
   * "pane_closed": nobody asked rex-pack to stop, so a person may resume it. A recorded stop is not.
   */
  function shutdownReason(): InterruptionReason {
    if (shutdownOrigin === "cli") return "cli_shutdown";
    return stopRequested() ? "pane_shutdown" : "pane_closed";
  }

  function shutdownFailure(): Failure {
    return shutdownOrigin === "cli"
      ? { ...transportFailure("interrupted by CLI shutdown"), code: SHUTDOWN_CODE }
      : { ...transportFailure("interrupted by pane shutdown"), code: PANE_SHUTDOWN_CODE };
  }

  function native(event: NativeEvent): void {
    const turn = active;
    if (!turn) return;
    if (turn.nativeId === undefined) {
      turn.early.push(event);
      return;
    }
    if (event.nativeTurnId !== turn.nativeId) return;
    turn.lastActivityAt = Date.now();
    switch (event.type) {
      case "turn.ended":
        endTurn(turn, stopping && event.status === "interrupted" ? {
          status: "interrupted",
          failure: shutdownFailure(),
          interruptionReason: shutdownReason(),
        } : event, stopping ? "stop" : "turn_end");
        break;
      case "text.delta":
        if (!viewState.responding) {
          viewState = { ...viewState, responding: true };
          syncLiveFooter();
        }
        break;
      case "message":
        applyEvent(log.append(event));
        syncLiveFooter();
        break;
      case "tool":
        applyEvent(log.append(event));
        syncLiveFooter();
        break;
      case "model":
        turn.model = event.model;
        sessionModel = event.model;
        runModel = event.model;
        applyEvent(log.append(event));
        break;
      case "turn.confirmed":
        confirm(turn, event.nativeTurnId, event.evidence);
        break;
    }
  }

  function confirm(turn: ActiveTurn, nativeTurnId: string, evidence: TurnConfirmationEvidence): void {
    if (turn.confirmed) return;
    turn.confirmed = true;
    applyEvent(log.append({ type: "turn.confirmed", turn: turn.turn, commandId: turn.commandId, nativeTurnId, evidence }));
  }

  // The provider's first confirmation is always logged, even when it repeats the ID proposed at
  // readiness: only then is the ID known to be the one the provider uses.
  function identified(nativeSessionId: string, accountFingerprint: string | null | undefined, effectiveModel: string | null | undefined): void {
    if (accountFingerprint !== undefined) identity.accountFingerprint = accountFingerprint;
    if (effectiveModel !== undefined) identity.effectiveModel = effectiveModel;
    if (effectiveModel) runModel = effectiveModel;
    // A late identity can open a replacement waiting for its model, or close one it contradicts.
    if (open && spec.epoch > 1) judgeReplacement();
    if (identifiedAs?.id === nativeSessionId && (effectiveModel === undefined || effectiveModel === identifiedAs.model)) return;
    identifiedAs = { id: nativeSessionId, model: effectiveModel ?? identifiedAs?.model };
    applyEvent(log.append({
      type: "session.identified", nativeSessionId,
      ...(accountFingerprint !== undefined ? { accountFingerprint } : {}),
      ...(effectiveModel !== undefined ? { effectiveModel } : {}),
    }));
  }

  /**
   * Decide whether a replacement epoch may take input, from its latest reported identity. Called at
   * readiness and again on every later identification: a mismatch closes input again at once.
   */
  function judgeReplacement(): void {
    const reason = spec.resume ? resumeHold() : replacementHold(spec, identity);
    const changed = reason !== held;
    held = reason;
    reconciling = reason !== null;
    if (reason && changed) applyNotice(reason);
    updatePane();
    syncLiveFooter();
  }

  /** Refuse input once a newer epoch owns the job (and stop this host), or while reconciling. */
  function fence(): void {
    if (superseded()) {
      queueMicrotask(() => void shutdown());
      throw new Error(SUPERSEDED);
    }
    if (reconciling) throw new Error(held ?? RECONCILING);
  }

  function showExit(code: number | null, signal: string | null): void {
    stopSpinner();
    pane.stop();
    discardPendingInput();
    flushDeferred(true);
    process.stdout.off("resize", onResize);
    status("error");
    const detail = signal ? ` (signal ${safeText(signal)})` : code === null ? "" : ` (exit ${code})`;
    const prefix = !lineBroken && terminal && (editingInput() || secretInput()) ? "\n" : "";
    if (prefix) lineBroken = true;
    rawOutput(`${prefix}Provider exited${detail}. Press Enter to close.\n`);
  }

  function logProviderExit(event: Extract<SessionEvent, { type: "exited" }>): void {
    if (providerExitLogged) return;
    applyEvent(log.append({ type: "session.exited", code: event.code, stderrTail: event.stderrTail }));
    providerExitLogged = true;
  }

  function emit(event: SessionEvent): void {
    switch (event.type) {
      case "spawned":
        group = { pid: event.pid, pgid: event.pgid, startedAt: event.startedAt };
        applyEvent(log.append({ ...group, type: "provider.spawned" }));
        break;
      case "spawn.unverified":
        applyEvent(log.append({ type: "provider.spawn_unverified" }));
        break;
      case "exited": {
        if (!open && !stopping && !exited) {
          openingExit = event;
          break;
        }
        if (exited) {
          logProviderExit(event);
          break;
        }
        const normal = !active && event.code === 0 && event.signal === null;
        exited = true;
        const failure = transportFailure("provider process exited");
        // The provider died under a live host: the turn was interrupted, not failed by the provider.
        // With resume after interruption on, the host then exits by itself (reaping the provider
        // group and giving up its lease) so rex-pack can resume the turn in a new host.
        const resumable = !stopping && spec.retry.afterInterruption;
        if (active) {
          if (stopping) {
            endTurn(active, { status: "interrupted", failure: shutdownFailure(), interruptionReason: shutdownReason() }, "stop");
          } else {
            endTurn(active, { status: "interrupted", failure, interruptionReason: "provider_exited" }, "death");
          }
        }
        if (waiting) {
          // A wait the new host can restore keeps its turn.waiting as the turn's last record.
          if (resumable) clearWait(waiting);
          else endWaiting(waiting, stopping ? "interrupted" : "failed", stopping ? shutdownFailure() : failure);
        }
        for (const entry of pending) settle(entry, { kind: "cancel" }, stopping ? "stop" : "death");
        logProviderExit(event);
        if (!stopping) {
          if (normal || resumable) void shutdown();
          else showExit(event.code, event.signal);
        }
        break;
      }
      case "request.withdrawn":
        for (const entry of pending) {
          if (entry.draft.nativeId === event.nativeId) settle(entry, { kind: "cancel" }, "provider", true);
        }
        break;
      case "notice":
        applyNotice(event.text);
        break;
      case "session.identified":
        identified(event.nativeSessionId, event.accountFingerprint, event.effectiveModel);
        break;
      default:
        native(event);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Startup reconciliation of a resumed host
  // ---------------------------------------------------------------------------------------------

  // A resumed host takes no input until it has settled the turn its predecessor left unfinished.
  // "closed": it stays closed for good (an identity mismatch, a stop), with `resumeClosed` saying why.
  let resumeState: "pending" | "done" | "closed" = "pending";
  let resumeClosed: string | null = null;

  /** Why the resumed session runs as someone or something other than the interrupted one, or null. */
  function resumeIdentityMismatch(strict: boolean): string | null {
    const r = spec.resume;
    if (!r) return null;
    const expectedAccount = r.expectedAccountFingerprint ?? null;
    const expectedModel = r.expectedEffectiveModel ?? null;
    const account = identity.accountFingerprint ?? null;
    const model = identity.effectiveModel ?? runModel ?? null;
    if (strict && expectedAccount === null) return "the interrupted session's provider account was never verified";
    if (strict && expectedModel === null) return "the interrupted session's model was never recorded";
    if (expectedAccount !== null && (strict ? account !== expectedAccount : account !== null && account !== expectedAccount)) {
      return account === null ? "the provider account could not be confirmed"
        : "the provider is signed in to a different account than the interrupted session";
    }
    if (expectedModel !== null && (strict ? model !== expectedModel : model !== null && model !== expectedModel)) {
      return model === null ? `the provider could not confirm it runs ${expectedModel}`
        : `the provider runs ${model}, not the interrupted session's ${expectedModel}`;
    }
    return null;
  }

  function resumeHold(): string | null {
    if (resumeState === "pending") {
      return `host epoch ${spec.epoch} is reconciling turn ${spec.resume?.sourceTurn ?? "?"} from the earlier host; ${RECONCILING}`;
    }
    if (resumeState === "closed") return resumeClosed;
    // A late identification may still contradict the resumed session.
    const mismatch = resumeIdentityMismatch(false);
    return mismatch ? `${mismatch}; host epoch ${spec.epoch} takes no input` : null;
  }

  /** Whether the source turn already has a turn.ended in this epoch's log. */
  let sourceSettled = false;

  /**
   * End the resumed source turn without sending anything. `held` marks an outcome rex-pack could not
   * determine: nothing continues it by itself, and its pane is left open for a person.
   */
  function settleSource(
    turn: number, sentAt: number, model: string | null, status: "completed" | "interrupted" | "failed",
    opts: { failure?: Failure; held?: true } = {},
  ): void {
    if (sourceSettled) return;
    sourceSettled = true;
    let report = null;
    try {
      report = snapshot(spec.hostDir, spec.jobDir, turn, sentAt);
    } catch {}
    const ended = log.append({
      type: "turn.ended", turn, status, report,
      ...(opts.failure ? { failure: opts.failure } : {}),
      ...(model ? { model } : {}),
      ...(opts.held ? { held: true as const } : {}),
    });
    idleStatus = status === "completed" && report ? "done" : "error";
    applyEvent(ended);
    updatePane();
    syncLiveFooter();
  }

  /** When the earlier host accepted `turn`; a report must be newer than this to belong to it. */
  function sourceSentAt(turn: number): number {
    const accepted = readEvents(spec.hostDir).find((event) => event.type === "turn.accepted" && event.turn === turn);
    return accepted ? Date.parse(accepted.at) : Number.POSITIVE_INFINITY;
  }

  const heldFailure = (why: string): Failure => ({
    class: "provider", message: `held for inspection: ${why}`, code: "held_for_inspection", retryable: false,
  });

  /**
   * Settle the turn the earlier host left unfinished, before any input is taken: wait on a usage
   * limit it was waiting out, follow the turn if the provider is still running it, collect a report
   * that already exists, send its saved input once if it was never dispatched, nudge it once if the
   * provider shows it was interrupted, and otherwise hold it for a person. Never sends the original
   * input again once its dispatch may have begun.
   */
  async function reconcileResume(r: NonNullable<HostSpec["resume"]>): Promise<void> {
    const source = r.sourceTurn;
    const prior = readEvents(spec.hostDir);
    const accepted = prior.find((event): event is Extract<LogEvent, { type: "turn.accepted" }> =>
      event.type === "turn.accepted" && event.turn === source);
    const sentAt = accepted ? Date.parse(accepted.at) : Number.POSITIVE_INFINITY;
    const modelEvent = prior.findLast((event) => event.type === "turn.ended" && event.turn === source && event.model !== undefined);
    const model = modelEvent?.type === "turn.ended" ? modelEvent.model ?? sessionModel : sessionModel;
    const close = (why: string, status: "failed" | "interrupted" = "failed", failure: Failure = heldFailure(why)) => {
      settleSource(source, sentAt, model, status, status === "failed" ? { failure, held: true } : { failure });
      resumeState = "closed";
      resumeClosed = `${why}; host epoch ${spec.epoch} takes no input`;
    };
    const hold = (why: string) => {
      // The session itself is the right one: a person may still send to it on purpose.
      settleSource(source, sentAt, model, "failed", { failure: heldFailure(why), held: true });
      resumeState = "done";
    };
    if (!accepted) return close(`turn ${source} has no record of being accepted`);
    // B5: never continue as a different account or on a different model.
    const mismatch = resumeIdentityMismatch(true);
    if (mismatch) return close(mismatch);
    // B2: a stop (this job's or its parent's) recorded since the resume was decided wins.
    if (stopRequested() || parentStopRequested()) {
      close(STOPPED, "interrupted", transportFailure(STOPPED));
      queueMicrotask(() => void shutdown());
      return;
    }
    // B8: the earlier host was waiting out a usage limit. Wait on here, with the same continuation.
    if (r.restoreWaitResetAt) {
      const saved = prior.findLast((event): event is Extract<LogEvent, { type: "turn.waiting" }> =>
        event.type === "turn.waiting" && event.turn === source);
      if (!saved) return hold(`turn ${source} has no recorded usage-limit wait to restore`);
      const now = Date.now();
      const window = validateResetWindow(r.restoreWaitResetAt, now);
      if (!window.ok) {
        const failure = r.restoreWaitFailure ?? saved.failure;
        settleSource(source, sentAt, model, "failed", {
          failure: { ...failure, message: `${failure.message}; not continued: the usage limit reset is more than 24 hours overdue` },
        });
        resumeState = "done";
        return;
      }
      if (log.seenContinuationIds.has(saved.continuationId)) return hold("the usage-limit continuation was already sent");
      const resetAt = new Date(window.resetAtMs).toISOString();
      retryRoots.set(saved.rootTurn, { firstFailureAt: now, backoffs: 0, usageWaits: saved.attempt, lastUsageResetMs: window.resetAtMs });
      const w: WaitState = {
        turn: source, rootTurn: saved.rootTurn, sentAt, model, reason: "usage_limit", resetAt, resetAtMs: window.resetAtMs,
        attempt: saved.attempt, continuationId: saved.continuationId, deadlineMs: window.resetAtMs + OVERDUE_RESET_CAP_MS,
        failure: r.restoreWaitFailure ?? saved.failure,
        confirmed: prior.some((event) => event.type === "turn.confirmed" && event.turn === source),
        accountFingerprint: r.expectedAccountFingerprint ?? identity.accountFingerprint,
        effectiveModel: r.expectedEffectiveModel ?? runModel,
        settled: false,
      };
      waiting = w;
      resumeState = "done";
      // Show the wait in the new pane, from the record the earlier host wrote.
      applyEvent(saved);
      startWait(w);
      return;
    }
    const continuation = (failure: Failure): Continuation | null => {
      if (!r.continuationId) return null;
      return {
        rootTurn: r.rootTurn ?? accepted.rootTurn ?? source, sourceTurn: source, continuationId: r.continuationId,
        reason: "interruption", sourceSentAt: sentAt, deadlineMs: Date.now() + 10 * 60_000, failure,
      };
    };
    const send = (text: string, why: string): void => {
      const c = continuation(transportFailure(why));
      if (!c) return hold("no continuation ID was given for the resume");
      if (log.seenContinuationIds.has(c.continuationId) || log.seenCommandIds.has(c.continuationId)) {
        return hold("the resume continuation was already sent");
      }
      resumeState = "done";
      judgeReplacement();
      accept(text, c.continuationId, "resume", c);
    };
    // The worker already wrote its report: that report is the turn's result.
    if (freshReport(sentAt)) {
      settleSource(source, sentAt, model, "completed");
      resumeState = "done";
      return;
    }
    const delivery = r.delivery ?? "uncertain_dispatch";
    // Proved never dispatched (protocol 2 logs dispatch before any provider write): send the saved
    // input, once.
    if (delivery === "not_dispatched") {
      if (prior.some((event) => event.type === "turn.dispatching" && event.turn === source)) {
        return hold(`turn ${source} may have been sent before the host stopped`);
      }
      const text = readTurnInput(spec.hostDir, source);
      if (text === null) return hold(`turn ${source}'s input was not saved`);
      return send(text, `turn ${source} was never sent before the host stopped`);
    }
    const provider = session;
    if (!provider?.inspectTurn) {
      return hold(`${spec.worker ?? spec.provider} can't report what became of turn ${source}`);
    }
    // Steers the earlier host added to the source turn are part of it, not later turns.
    const steerIds = prior.flatMap((event) => event.type === "turn.steered" && event.turn === source ? [event.commandId] : []);
    let inspection: Awaited<ReturnType<NonNullable<ProviderSession["inspectTurn"]>>>;
    try {
      inspection = await within(
        () => provider.inspectTurn!(r.nativeTurnId ?? null, r.commandId ?? accepted.commandId, steerIds), 30_000, "provider history check timed out",
      );
    } catch (error) {
      return hold(`could not read the provider's history (${error instanceof Error ? error.message : String(error)})`);
    }
    if (stopping || exited) return;
    if (stopRequested() || parentStopRequested()) {
      close(STOPPED, "interrupted", transportFailure(STOPPED));
      queueMicrotask(() => void shutdown());
      return;
    }
    // Look once more: the worker may have finished its report while the history was read.
    if (freshReport(sentAt)) {
      settleSource(source, sentAt, model, "completed");
      resumeState = "done";
      return;
    }
    const detail = inspection.detail ? ` (${inspection.detail})` : "";
    switch (inspection.state) {
      case "running": {
        const nativeId = inspection.nativeTurnId ?? r.nativeTurnId ?? undefined;
        if (!nativeId) return hold(`the provider reports turn ${source} running but gave no turn ID${detail}`);
        // Follow the live turn without sending anything: it ends as it would have.
        const turn: ActiveTurn = {
          turn: source, sentAt, commandId: accepted.commandId, nativeId, confirmed: true, dispatched: true, model,
          early: [], interruptPending: false, by: accepted.by, rootTurn: accepted.rootTurn ?? source,
          interrupting: false, lastActivityAt: Date.now(),
        };
        active = turn;
        resumeState = "done";
        applyNotice(`Following turn ${source}, which the provider is still running.`);
        updatePane();
        syncLiveFooter();
        return;
      }
      case "completed":
        settleSource(source, sentAt, model, "completed");
        resumeState = "done";
        return;
      case "failed":
        // A failure nothing can fix by asking again (signed out, a request too large) is the turn's
        // end: settle it as failed and send nothing.
        if (inspection.failure && !inspection.failure.retryable) {
          settleSource(source, sentAt, model, "failed", { failure: inspection.failure });
          resumeState = "done";
          return;
        }
        return send(RESUME_NUDGE, `turn ${source} failed when the host stopped`);
      case "interrupted":
        // The provider's history shows it took the input and stopped: nudge it once to finish.
        return send(RESUME_NUDGE, `turn ${source} was interrupted when the host stopped`);
      case "not_found":
      case "unknown":
        // Never replay input whose dispatch may have begun: a person decides.
        return hold(delivery === "uncertain_dispatch"
          ? `rex-pack can't tell whether the provider got turn ${source}'s input${detail}; it was not sent again`
          : `the provider has no record of how turn ${source} ended${detail}`);
    }
  }

  let session: ProviderSession | undefined;
  function accept(text: string, commandId: string, by: "cli" | "pane" | "retry" | "resume", continuation?: Continuation): Acceptance {
    if (stopping || exited || !open || !session) throw new Error("host session is not ready");
    fence();
    if (stopRequested()) throw new Error(STOPPED);
    if (active) throw new Error(`turn ${active.turn} is already running`);
    // Only the continuation itself may follow a waiting turn.
    if (waiting && !continuation) {
      throw new Error(waiting.reason === "usage_limit"
        ? `turn ${waiting.turn} is waiting for the usage limit to reset at ${waiting.resetAt} and then continues by itself; cancel the job to stop it`
        : `turn ${waiting.turn} is retrying after a transient failure; send again once it ends`);
    }
    // Turn 1 belongs to the brief rex-pack sends: text typed in the pane before it can't take its place.
    if (by === "pane" && nextTurn === 0) throw new Error(WAITING_FOR_BRIEF);
    const provider = session;
    const sentAt = Date.now();
    const number = nextTurn + 1;
    // The exact input is saved durably before the turn is accepted, so a later epoch can tell what was asked.
    const inputHash = saveTurnInput(number, text);
    nextTurn = number;
    const accepted = { turn: number, sentAt };
    const acceptedEvent = log.append({
      type: "turn.accepted", turn: accepted.turn, commandId, by, inputHash,
      ...(continuation ? { rootTurn: continuation.rootTurn, sourceTurn: continuation.sourceTurn, continuationId: continuation.continuationId } : {}),
    }, new Date(sentAt).toISOString());
    outcomes.set(commandId, { value: accepted });
    const turn: ActiveTurn = {
      ...accepted, commandId, confirmed: false, dispatched: false, early: [], model: sessionModel, interruptPending: false, by,
      rootTurn: continuation?.rootTurn ?? number, interrupting: false, lastActivityAt: sentAt,
      ...(continuation ? { continuation } : {}),
    };
    active = turn;
    applyEvent(acceptedEvent);
    updatePane();
    syncLiveFooter();
    void Promise.resolve().then(async () => {
      for (;;) {
        if (active !== turn || stopping) return;
        // A continuation waits while a person is being asked something; its deadline still holds.
        if (continuation && blockingRequest() && Date.now() <= continuation.deadlineMs) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          continue;
        }
        // The final stop check, the synced dispatch record, and the provider submission happen inside
        // the job's dispatch critical section, the one a CLI stop is recorded in. A stop is therefore
        // wholly before them (and wins) or wholly after (and interrupts the started turn).
        const release = await takeLock(dispatchLockDirectory(spec.stateDir, spec.jobId));
        // A continuation also holds the parent's dispatch section, the one a parent's stop is recorded
        // in, so that stop lands wholly before this check (and wins) or wholly after the submission.
        let releaseParent: LockRelease | undefined;
        // Whether a stop that ends this turn was recorded: the job's own, or for a continuation its parent's.
        const stopped = () => stopRequested() || (continuation !== undefined && parentStopRequested());
        let starting: ReturnType<ProviderSession["startTurn"]> | undefined;
        try {
          if (continuation && spec.parentJobId !== undefined) {
            releaseParent = await takeLock(dispatchLockDirectory(spec.stateDir, spec.parentJobId));
          }
          if (active !== turn || stopping) return;
          if (stopped()) {
            endTurn(turn, { status: "interrupted", failure: transportFailure(STOPPED) }, "stop");
            return;
          }
          // A continuation may have waited for this lock: everything that allowed it is checked again
          // here, right before the provider write.
          if (continuation) {
            const check = continuationCheck(continuation);
            if (check && !settleUnsent(turn, continuation, check)) continue;
            if (check) return;
          }
          // Test hook: die where a crash proves the provider was never asked to start the turn.
          if (options.crashBeforeDispatch) process.kill(process.pid, "SIGKILL");
          // Synced before the provider write: a later epoch must never replay input that may have been sent.
          log.append({ type: "turn.dispatching", turn: turn.turn, commandId, epoch: spec.epoch }, { sync: true });
          turn.dispatched = true;
          // Checked again once the fsync returned, synchronously before the submission.
          if (stopped()) {
            endTurn(turn, { status: "interrupted", failure: transportFailure(STOPPED) }, "stop");
            return;
          }
          // The critical section must still be ours: if our claim was taken over, a stop may have
          // been recorded under someone else's claim, so the turn is never submitted. Both sections
          // count: a continuation's parent lock as much as the job's own.
          if (!release.held() || (releaseParent && !releaseParent.held())) {
            endTurn(turn, { status: "interrupted", failure: transportFailure("lost the dispatch lock before submitting the turn; it was not sent") }, "stop");
            return;
          }
          starting = provider.startTurn(turn.turn, text, commandId);
        } finally {
          // Each release is independent and never throws, so neither can skip the other or mask the outcome.
          try {
            releaseParent?.();
          } finally {
            release();
          }
        }
        return starting;
      }
    }).then((started) => {
      if (active !== turn || !started) return;
      // turn.started is strict: only the native turn ID and effective settings go in it.
      const { nativeTurnId, effective, confirmed } = started;
      if (typeof effective.model === "string" && effective.model) runModel = effective.model;
      turn.nativeId = nativeTurnId;
      turn.lastActivityAt = Date.now();
      applyEvent(log.append({ type: "turn.started", turn: turn.turn, nativeTurnId, effective }));
      if (confirmed === true) confirm(turn, nativeTurnId, "provider_turn_id");
      for (const entry of pending) {
        if (entry.turn !== turn.turn || entry.visible) continue;
        if (entry.draft.nativeTurnId === turn.nativeId) reveal(entry);
        else settle(entry, { kind: "cancel" }, "turn_end");
      }
      for (const event of turn.early) native(event);
      turn.early.length = 0;
      if (active === turn && turn.interruptPending && !stopping) ctrlC();
    }).catch((error) => {
      endTurn(turn, { status: "failed", failure: failureOf(error, "provider") }, stopping ? "stop" : "turn_end");
    }).catch(() => {
      // The log refused the turn's end, so a newer epoch owns the job: stop this host.
      void shutdown();
    });
    return accepted;
  }

  // A file left by an epoch that crashed before acceptance was never dispatched; replace it.
  function saveTurnInput(turn: number, text: string): string {
    try {
      return writeTurnInput(spec.hostDir, turn, text);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || turn <= log.lastTurn) throw error;
      rmSync(turnInputPath(spec.hostDir, turn), { force: true });
      return writeTurnInput(spec.hostDir, turn, text);
    }
  }

  function refuse(commandId: string, message: string): never {
    outcomes.set(commandId, { error: message });
    throw new Error(message);
  }

  /** Answer a CLI send: a new turn when idle, else add the text to the running turn if the CLI asked to steer. */
  function send(op: Extract<SocketRequest, { op: "send" }>): Reply | Promise<Reply> {
    const known = outcomes.get(op.commandId);
    if (known) {
      if ("error" in known) throw known.unknown ? new UnknownOutcome(known.error) : new Error(known.error);
      return known.value;
    }
    const flying = inFlight.get(op.commandId);
    if (flying) return flying.promise;
    if (log.seenCommandIds.has(op.commandId)) {
      throw new Error(`command ${op.commandId} was already taken by an earlier host; read the job's status instead of sending again`);
    }
    if (stopping || exited || !open || !session) refuse(op.commandId, "host session is not ready");
    // Not cached as an outcome: the same command may be sent again once reconciling ends.
    fence();
    const turn = active;
    if (!turn) return accept(op.text, op.commandId, "cli");
    if (!op.steer) refuse(op.commandId, `turn ${turn.turn} is already running`);
    if (turn.by === "pane") {
      refuse(op.commandId, `turn ${turn.turn} was typed in the worker pane; wait for it to end, then send again`);
    }
    if (!session.steer) {
      refuse(op.commandId, `${spec.worker ?? spec.provider} can't take input during a turn (turn ${turn.turn} is running). Wait for it to end, then send again.`);
    }
    if (turn.nativeId === undefined) refuse(op.commandId, `turn ${turn.turn} is still starting; send again in a moment`);
    if (turn.interrupting || stopping) refuse(op.commandId, `turn ${turn.turn} is being interrupted`);
    if (inFlight.size > 0) {
      refuse(op.commandId, `an earlier send to turn ${turn.turn} is still being delivered; send again once it answers`);
    }
    if (stopRequested()) refuse(op.commandId, STOPPED);
    return steer(turn, session, op.commandId, op.text);
  }

  // Settles once: confirmed, refused, or unknown. Anything the provider says after that is ignored.
  function steer(turn: ActiveTurn, provider: ProviderSession, commandId: string, text: string): Promise<Reply> {
    const deadlineMs = options.steerDeadlineMs ?? STEER_DEADLINE_MS;
    const nativeTurnId = turn.nativeId!;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let stop!: (reason: string) => void;
    const promise = new Promise<Reply>((resolve, reject) => {
      const done = (outcome: Outcome) => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        inFlight.delete(commandId);
        outcomes.set(commandId, outcome);
        return true;
      };
      const unknown = (reason: string) => {
        const error = `rex-pack can't tell whether turn ${turn.turn} got this input (${reason}). Don't send it again; wait for the turn and read its report.`;
        if (done({ error, unknown: true })) reject(new UnknownOutcome(error));
      };
      stop = unknown;
      timer = setTimeout(() => unknown(`no confirmation within ${deadlineMs / 1000} s`), deadlineMs);
      let delivery: Promise<void>;
      try {
        // Checked synchronously before the write, so a stop recorded meanwhile wins.
        if (stopRequested()) throw new SteerRefused(STOPPED);
        delivery = provider.steer!(nativeTurnId, text, commandId);
      } catch (error) {
        delivery = Promise.reject(error);
      }
      delivery.then(() => {
        if (settled) return;
        // The receipt goes in the log before the host caches or sends success.
        let logged: LogEvent;
        try {
          logged = log.append({ type: "turn.steered", turn: turn.turn, commandId, nativeTurnId });
        } catch (error) {
          unknown(`the host could not record it: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        const reply: Reply = { turn: turn.turn, sentAt: turn.sentAt, steered: true };
        done({ value: reply });
        try {
          applyEvent(logged);
        } catch {
          // The receipt is already in the log. A render failure must not turn a recorded steer into an error.
        }
        resolve(reply);
      }, (error: unknown) => {
        if (error instanceof SteerRefused) {
          if (done({ error: error.message })) reject(new Error(error.message));
        } else {
          unknown(error instanceof Error ? error.message : String(error));
        }
      });
    });
    // The reply goes to the socket. A rejection no caller awaits must not crash the host.
    promise.catch(() => {});
    inFlight.set(commandId, { promise, stop });
    return promise;
  }

  function acceptFromPane(text: string): void {
    // The same pane lock CLI sends take, tried once: a CLI send in progress makes the pane busy.
    const release = tryTakeLockSync(paneLockDirectory(spec.stateDir, spec.jobId));
    if (!release) throw new Error("The worker pane is busy. Try again if it stays open.");
    try {
      accept(text, randomUUID(), "pane");
    } finally {
      release();
    }
  }

  async function interrupt(): Promise<void> {
    if (!active || !session) return;
    const provider = session;
    await within(() => provider.interrupt(), 5000, "provider interrupt timed out");
  }

  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  function shutdown(origin: "cli" | "pane" = "pane"): Promise<void> {
    if (shutdownWork) return shutdownWork;
    stopping = true;
    shutdownOrigin = origin;
    stopSpinner();
    pane.clearLive();
    status("working");
    shutdownWork = (async () => {
      // Settle steers first so their replies are written before the socket closes.
      for (const flying of [...inFlight.values()]) flying.stop("the host is stopping");
      await interrupt().catch(() => {});
      // A superseded epoch's log refuses appends; shutting down must still finish.
      try {
        for (const entry of pending) settle(entry, { kind: "cancel" }, "stop");
        if (active) endTurn(active, {
          status: "interrupted",
          failure: shutdownFailure(),
          interruptionReason: shutdownReason(),
        }, "stop");
        // A stop during a wait ends the waiting turn; its wakeup never fires.
        if (waiting) endWaiting(waiting, "interrupted", shutdownFailure());
      } catch {}
      if (waiting) clearWait(waiting);
      clearInterval(probeTimer);
      pane.stop();
      discardPendingInput();
      flushDeferred(true);
      process.stdout.off("resize", onResize);
      const provider = session;
      if (provider) await within(() => provider.close(), 5000, "provider close timed out").catch(() => {});
      if (group && !(await reapGroup(group, 2000, true))) process.exitCode = 1;
      rlClosed = true;
      rl?.close();
      if (terminal) {
        process.stdin.removeListener("keypress", captureRequest);
        process.stdin.removeListener("keypress", releaseEmptyInput);
      }
      process.stdin.pause();
      await control.close();
      try {
        removeLiveFiles(spec.hostDir, socketPath, spec.epoch);
      } catch {
        // Leftover files are tidied by `rex-pack prune`.
      }
      finish();
    })();
    return shutdownWork;
  }

  const control = await serveControl(socketPath, spec.hostDir, token, (op) => {
    switch (op.op) {
      case "hello": return { ready: open && !stopping && !exited && !reconciling };
      case "send": return send(op);
      case "respond":
        if (!spec.cliDecisions) throw new Error("answer it in the worker pane");
        if (stopping) throw new Error("host is stopping");
        return decide(op.id, op.seq, op.decision, "cli");
      case "interrupt":
        ctrlC();
        return;
      case "shutdown":
        // Start shutting down only after serveControl has written the reply.
        queueMicrotask(() => void shutdown("cli"));
        return;
    }
  });
  applyEvent(log.append({
    type: "host.started", pid: process.pid, startedAt, protocolVersion: HOST_PROTOCOL_VERSION, epoch: spec.epoch,
    ...(socketPath !== join(spec.hostDir, "host.sock") ? { socketPath } : {}),
    ...(spec.resume ? { resumedFromTurn: spec.resume.sourceTurn } : {}),
  }));
  const stopSignal = () => { void shutdown(); };
  const ctrlC = () => {
    discardPendingInput();
    if (shown === null) flushDeferred();
    updatePane();
    syncLiveFooter();
    if (!active) {
      // Ctrl-C during a wait cancels the automatic continuation; the turn ends interrupted.
      if (waiting) {
        try {
          endWaiting(waiting, "interrupted");
        } catch (error) {
          commitPane(safeText(String(error)) + "\n");
        }
      }
      return;
    }
    active.interrupting = true;
    if (active.nativeId === undefined) { active.interruptPending = true; return; }
    void interrupt().catch((error: unknown) => commitPane(safeText(String(error)) + "\n"));
  };
  function handleLine(line: string): void {
    const bound = input ? input.request : shown;
    const wasSecret = secretInput();
    if (terminal && (wasSecret || secretDirty)) {
      resetReadline();
      if (wasSecret) pane.commitRaw("\n");
    }
    input = undefined;
    const trimmed = line.trim();
    try {
      if (stopping || discardInput) return;
      if (bound?.kind === "question" && bound.questions?.length) {
        if (shown?.id !== bound.id || !shownRequests.has(bound.id)) throw new Error(`${bound.id} is no longer displayed`);
        if (line === "/decline") {
          decide(bound.id, bound.seq, { kind: "deny" }, "pane");
          return;
        }
        answers.push(/^\/{2,}decline$/.test(line) ? line.slice(1) : line);
        if (answers.length < bound.questions.length) promptQuestion();
        else decide(bound.id, bound.seq, {
          kind: "answer",
          answers: Object.fromEntries(bound.questions.map(({ id }, index) => [id, answers[index]!])),
        }, "pane");
        return;
      }
      if (trimmed === "/exit" || (exited && !trimmed)) {
        // An explicit /exit is a deliberate stop: record it first so nothing dispatches afterwards.
        if (trimmed === "/exit") {
          try {
            writeStopIntent(spec.stateDir, spec.jobId, { requestedAt: new Date().toISOString(), by: "pane_exit" });
          } catch (error) {
            // Still shut down, since the user asked to stop, but say the stop was not recorded and
            // exit non-zero so nothing reads this as a clean, durable stop.
            pane.commit(safeText(`could not record the stop: ${(error as Error).message}`) + "\n");
            process.exitCode = 1;
          }
        }
        void shutdown();
        return;
      }
      if (bound) {
        if (/^y$/i.test(trimmed)) decide(bound.id, bound.seq, { kind: "approve" }, "pane");
        else if (/^n(?:\s|$)/i.test(trimmed)) {
          const message = trimmed.slice(1).trim();
          decide(bound.id, bound.seq, { kind: "deny", ...(message ? { message } : {}) }, "pane");
        } else pane.commit("Use y or n for the displayed request. Ctrl-C interrupts.\n");
        return;
      }
      if (active) { pane.commit("A turn is running. Ctrl-C interrupts.\n"); return; }
      if (/^[yn]$/i.test(trimmed)) { pane.commit("No request is displayed.\n"); return; }
      if (trimmed) acceptFromPane(line);
    } catch (error) {
      pane.commit(safeText((error as Error).message) + "\n");
    } finally {
      if (!stopping && !discardInput) {
        if (shown === null) flushDeferred();
        updatePane();
        syncLiveFooter();
      }
    }
  }
  function createReadline(): Interface {
    if (terminal) {
      process.stdin.removeListener("keypress", captureRequest);
      process.stdin.removeListener("keypress", releaseEmptyInput);
    }
    const iface = createInterface({
      input: process.stdin,
      output: echo,
      terminal,
      historySize: 0,
      prompt: "",
    });
    if (terminal) {
      process.stdin.prependListener("keypress", captureRequest);
      process.stdin.on("keypress", releaseEmptyInput);
    }
    iface.on("SIGINT", ctrlC);
    iface.on("close", () => {
      if (iface !== rl || rlClosed) return;
      rlClosed = true;
      stopSignal();
    });
    iface.on("line", handleLine);
    return iface;
  }
  process.on("SIGHUP", stopSignal);
  process.on("SIGTERM", stopSignal);
  process.on("SIGINT", ctrlC);
  rl = createReadline();

  status("working");
  syncLiveFooter();
  void (async () => {
    try {
      const provider = factory(spec, {
        emit,
        request,
        policyDecision: ({ outcome, ...native }) => {
          applyEvent(log.append({ type: "request.resolved", id: `r${++nextRequest}`, outcome, by: "policy", native }));
        },
      });
      session = provider;
      const ready = await within(() => provider.open(), options.openTimeoutMs ?? 60_000, "provider open timed out");
      if (stopping || exited) return;
      if (openingExit) throw transportFailure("provider process exited before it was ready");
      open = true;
      sessionModel = ready.model;
      applyEvent(log.append({
        type: "session.ready", model: ready.model, account: ready.account, effective: ready.effective,
        ...(ready.speed !== undefined ? { speed: ready.speed } : {}),
        ...(ready.nativeSessionId !== undefined ? { nativeSessionId: ready.nativeSessionId } : {}),
        ...(ready.accountFingerprint !== undefined ? { accountFingerprint: ready.accountFingerprint } : {}),
        ...(ready.effectiveModel !== undefined ? { effectiveModel: ready.effectiveModel } : {}),
      }));
      // A resumed host reconciles its predecessor's unfinished turn before it takes input. Any other
      // replacement whose predecessor left unfinished work, or whose provider identity differs,
      // stays closed to input rather than run new work in the wrong context.
      if (ready.accountFingerprint !== undefined) identity.accountFingerprint ??= ready.accountFingerprint;
      if (ready.effectiveModel !== undefined) identity.effectiveModel ??= ready.effectiveModel;
      runModel ??= ready.effectiveModel ?? undefined;
      judgeReplacement();
      if (spec.resume) {
        const resume = spec.resume;
        try {
          await reconcileResume(resume);
        } catch (error) {
          // Whatever went wrong, the turn is not continued by itself.
          const why = `reconciling turn ${resume.sourceTurn} failed: ${error instanceof Error ? error.message : String(error)}`;
          try {
            settleSource(resume.sourceTurn, sourceSentAt(resume.sourceTurn), sessionModel, "failed", { failure: heldFailure(why), held: true });
          } catch {}
          resumeState = "closed";
          resumeClosed = why;
        }
        // An accepted continuation already opened input; anything else is judged here.
        if (!stopping && !exited) judgeReplacement();
      }
    } catch (error) {
      if (stopping || exited) return;
      exited = true;
      const failure = failureOf(error, "transport");
      for (const entry of pending) settle(entry, { kind: "cancel" }, "death");
      applyEvent(log.append({ type: "session.failed", failure }));
      // A resumed provider that would not open (an identity mismatch, say) leaves its source turn
      // held: nothing resumes it again by itself.
      if (spec.resume) {
        try {
          const source = spec.resume.sourceTurn;
          settleSource(source, sourceSentAt(source), sessionModel, "failed",
            { failure: { ...heldFailure(failure.message), class: failure.class }, held: true });
        } catch {}
      }
      if (openingExit) logProviderExit(openingExit);
      if (openingExit) {
        showExit(openingExit.code, openingExit.signal);
        if (session) await within(() => session!.close(), 5000, "provider close timed out").catch(() => {});
        if (group) await reapGroup(group, 2000, true);
      } else {
        discardPendingInput();
        flushDeferred(true);
        syncLiveFooter();
        status("error");
        void shutdown();
      }
    }
  })();

  try {
    await finished;
  } finally {
    clearInterval(probeTimer);
    if (waiting) clearWait(waiting);
    stopSpinner();
    pane.stop();
    if (!rlClosed) {
      rlClosed = true;
      rl?.close();
    }
    if (terminal) {
      process.stdin.removeListener("keypress", captureRequest);
      process.stdin.removeListener("keypress", releaseEmptyInput);
    }
    process.stdout.off("resize", onResize);
    process.off("SIGHUP", stopSignal);
    process.off("SIGTERM", stopSignal);
    process.off("SIGINT", ctrlC);
  }
}
