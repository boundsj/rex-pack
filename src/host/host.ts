import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface, type Interface, type Key } from "node:readline";
import { Writable } from "node:stream";
import { removeLiveFiles, serveControl, UnknownOutcome } from "./control.ts";
import { EventLog } from "./eventlog.ts";
import { detectRenderOptions, type RenderOptions } from "./format.ts";
import { gitBranch, hostDirectory, paneLockDirectory, processInfo, readStopIntent, reapGroup, snapshot, socketFor, within, writeStopIntent, type GroupIdentity } from "./hoststate.ts";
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
  type HeaderInfo,
} from "./render.ts";
import { PANE_SHUTDOWN_CODE, SHUTDOWN_CODE, type HostSpec, type LogEvent, type PendingRequest, type SocketRequest } from "./protocol.ts";
import { Failure, STEER_DEADLINE_MS, SteerRefused, transportFailure, type Decision, type ProviderSession, type RequestDraft, type SessionEvent, type SessionHooks } from "./session.ts";
import { PaneWriter } from "./tty.ts";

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
  nativeId?: string;
  model: string | null;
  early: NativeEvent[];
  interruptPending: boolean;
  by: "cli" | "pane";
  /** Set by ctrlC for the rest of the turn, so a steer cannot land in a turn being interrupted. */
  interrupting: boolean;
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

export async function runHost(spec: HostSpec, factory: Factory, options: { openTimeoutMs?: number; steerDeadlineMs?: number } = {}): Promise<void> {
  const token = readFileSync(join(spec.hostDir, "token"), "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error("invalid host token");
  const startedAt = processInfo(process.pid)?.startedAt;
  if (!startedAt) throw new Error("cannot identify host process");
  if (realpathSync(spec.hostDir) !== hostDirectory(realpathSync(spec.stateDir), spec.jobId)) {
    throw new Error("hostDir must be the job's private state directory");
  }
  // The exclusive create claims the job: a second start of the same job fails here and touches nothing.
  const log = new EventLog(spec.hostDir);
  const socketPath = socketFor(spec.hostDir, spec.jobId);
  try {
    await runClaimed(spec, factory, options, token, startedAt, log, socketPath);
  } catch (error) {
    // This process owns the folder now. The socket goes only if this host recorded it.
    try {
      removeLiveFiles(spec.hostDir, socketPath);
    } catch {}
    throw error;
  }
}

async function runClaimed(
  spec: HostSpec, factory: Factory, options: { openTimeoutMs?: number; steerDeadlineMs?: number },
  token: string, startedAt: string, log: EventLog, socketPath: string,
): Promise<void> {
  const outcomes = new Map<string, Outcome>();
  const inFlight = new Map<string, InFlightSteer>();
  const pending = new Set<RequestEntry>();
  const shownRequests = new Map<string, RequestEntry>();
  const resolved = new Map<string, Source>();
  // The private stop record is the one authority on a deliberate stop; read it right before any provider write.
  const stopRequested = () => readStopIntent(spec.stateDir, spec.jobId) !== null;
  const STOPPED = "this job was stopped; it takes no more input";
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
  let nextTurn = 0;
  let nextRequest = 0;
  let active: ActiveTurn | null = null;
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
    const shouldRun = (viewState.phase === "starting" || viewState.phase === "working")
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
    if (spinnerTimer === undefined) {
      spinnerTimer = setInterval(() => {
        if (stopping || exited || inputOwned()) {
          pauseLiveFooter();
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
    if (viewState.phase !== "starting" && viewState.phase !== "working") {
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
      status(blocked ? "blocked" : active || !open ? "working" : idleStatus);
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
    // A recorded stop wins over any grant still on its way: only a refusal may reach the provider.
    if (decision.kind !== "deny" && stopRequested()) throw new Error(STOPPED);
    settle(entry, decision, by);
    return request;
  }

  function endTurn(turn: ActiveTurn, ended: Pick<Terminal, "status" | "failure" | "speed" | "speedNote">, by: "turn_end" | "stop" | "death"): void {
    if (active !== turn) return;
    for (const entry of pending) if (entry.turn === turn.turn) settle(entry, { kind: "cancel" }, by);
    let report = null;
    try {
      report = snapshot(spec.hostDir, spec.jobDir, turn.turn, turn.sentAt);
    } catch {
      ended = { status: "failed", failure: transportFailure(`could not snapshot report for turn ${turn.turn}`) };
    }
    const endedEvent = log.append({
      type: "turn.ended", turn: turn.turn, status: ended.status, report,
      ...(ended.failure ? { failure: ended.failure } : {}),
      ...(turn.model ? { model: turn.model } : {}),
      ...(ended.speed !== undefined ? { speed: ended.speed } : {}),
      ...(ended.speedNote !== undefined ? { speed_note: ended.speedNote } : {}),
    });
    active = null;
    idleStatus = ended.status === "completed" ? "done" : "error";
    applyEvent(endedEvent);
    updatePane();
    syncLiveFooter();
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
    switch (event.type) {
      case "turn.ended":
        endTurn(turn, stopping && event.status === "interrupted" ? {
          status: "interrupted",
          failure: shutdownFailure(),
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
        applyEvent(log.append(event));
        break;
    }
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
        if (active) {
          if (stopping) {
            endTurn(active, { status: "interrupted", failure: shutdownFailure() }, "stop");
          } else {
            endTurn(active, { status: "failed", failure }, "death");
          }
        }
        for (const entry of pending) settle(entry, { kind: "cancel" }, stopping ? "stop" : "death");
        logProviderExit(event);
        if (!stopping) {
          if (normal) void shutdown();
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
      default:
        native(event);
    }
  }

  let session: ProviderSession | undefined;
  function accept(text: string, commandId: string, by: "cli" | "pane"): Acceptance {
    if (stopping || exited || !open || !session) throw new Error("host session is not ready");
    if (stopRequested()) throw new Error(STOPPED);
    if (active) throw new Error(`turn ${active.turn} is already running`);
    // Turn 1 belongs to the brief rex-pack sends: text typed in the pane before it can't take its place.
    if (by === "pane" && nextTurn === 0) throw new Error(WAITING_FOR_BRIEF);
    const provider = session;
    const sentAt = Date.now();
    const accepted = { turn: ++nextTurn, sentAt };
    const acceptedEvent = log.append({ type: "turn.accepted", turn: accepted.turn, commandId, by }, new Date(sentAt).toISOString());
    outcomes.set(commandId, { value: accepted });
    const turn: ActiveTurn = { ...accepted, early: [], model: sessionModel, interruptPending: false, by, interrupting: false };
    active = turn;
    applyEvent(acceptedEvent);
    updatePane();
    syncLiveFooter();
    void Promise.resolve().then(() => {
      if (active !== turn || stopping) return;
      if (stopRequested()) {
        endTurn(turn, { status: "interrupted", failure: transportFailure(STOPPED) }, "stop");
        return;
      }
      return provider.startTurn(turn.turn, text, commandId);
    }).then((started) => {
      if (active !== turn || !started) return;
      turn.nativeId = started.nativeTurnId;
      applyEvent(log.append({ type: "turn.started", turn: turn.turn, ...started }));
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
    });
    return accepted;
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
    if (stopping || exited || !open || !session) refuse(op.commandId, "host session is not ready");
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
    const lock = paneLockDirectory(spec.stateDir, spec.jobId);
    try {
      mkdirSync(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new Error("The worker pane is busy. Try again if it stays open.");
    }
    try {
      accept(text, randomUUID(), "pane");
    } finally {
      rmdirSync(lock);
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
      for (const entry of pending) settle(entry, { kind: "cancel" }, "stop");
      if (active) endTurn(active, {
        status: "interrupted",
        failure: shutdownFailure(),
      }, "stop");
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
        removeLiveFiles(spec.hostDir, socketPath);
      } catch {
        // Leftover files are tidied by `rex-pack prune`.
      }
      finish();
    })();
    return shutdownWork;
  }

  const control = await serveControl(socketPath, spec.hostDir, token, (op) => {
    switch (op.op) {
      case "hello": return { ready: open && !stopping && !exited };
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
    type: "host.started", pid: process.pid, startedAt,
    ...(socketPath !== join(spec.hostDir, "host.sock") ? { socketPath } : {}),
  }));
  const stopSignal = () => { void shutdown(); };
  const ctrlC = () => {
    discardPendingInput();
    if (shown === null) flushDeferred();
    updatePane();
    syncLiveFooter();
    if (!active) return;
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
      }));
      updatePane();
      syncLiveFooter();
    } catch (error) {
      if (stopping || exited) return;
      exited = true;
      const failure = failureOf(error, "transport");
      for (const entry of pending) settle(entry, { kind: "cancel" }, "death");
      applyEvent(log.append({ type: "session.failed", failure }));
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
