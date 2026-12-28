import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as proto from "../protocol/host.ts";
import {
  Failure,
  type ProviderSession,
  type SessionEvent,
  type SessionHooks,
  STEER_DEADLINE_MS,
  type TurnConfirmationEvidence,
  transportFailure,
} from "../protocol/session.ts";
import { tryTakeLockSync } from "../sys/locks.ts";
import { type GroupIdentity, processInfo, reapGroup, within } from "../sys/process.ts";
import { stripUnsafeControls as safeText } from "../ui/format.ts";
import { type ControlServer, removeLiveFiles, serveControl, writeHostToken } from "./control.ts";
import { dispatch } from "./dispatch.ts";
import { EventLog, readEvents } from "./eventlog.ts";
import { heldFailure, RECONCILING, Reconciler, replacementHold } from "./reconcile.ts";
import { Requests } from "./requests.ts";
import * as retry from "./retry.ts";
import * as state from "./state.ts";
import { Commands, type Reply } from "./steer.ts";
import { Terminal } from "./terminal.ts";

type ActiveTurn = retry.ActiveTurn;
type Ended = retry.Ended;
type Exited = Extract<SessionEvent, { type: "exited" }>;
type Factory = (spec: proto.HostSpec, hooks: SessionHooks) => ProviderSession;
interface HostOptions extends retry.RetryOptions {
  openTimeoutMs?: number;
  steerDeadlineMs?: number;
}

const SUPERSEDED = "a newer host took over this job; this one takes no more input";
const WAITING_FOR_BRIEF = "Waiting for the initial task from rex-pack; type again once it starts.";
const ignore = (): undefined => undefined;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
function quietly(work: () => unknown): void {
  try {
    work();
  } catch {
    return;
  }
}

function failureOf(error: unknown, fallback: Failure["class"]): Failure {
  const parsed = Failure.safeParse(error);
  if (parsed.success) return parsed.data;
  return { class: fallback, message: message(error), code: null, retryable: fallback === "transport" };
}

/**
 * INVARIANT: claim-before-mutate. The epoch claim and published lease come before the log, and the
 * log before any control file; until then this process creates or removes nothing in the host folder.
 */
export async function runHost(input: proto.HostSpec, factory: Factory, options: HostOptions = {}): Promise<void> {
  const spec = proto.HostSpec.parse(input);
  const startedAt = processInfo(process.pid)?.startedAt;
  if (!startedAt) throw new Error("cannot identify host process");
  if (realpathSync(spec.hostDir) !== state.hostDirectory(realpathSync(spec.stateDir), spec.jobId)) {
    throw new Error("hostDir must be the job's private state directory");
  }
  const socketPath = state.socketFor(spec.hostDir, spec.jobId, spec.epoch);
  const lease = state.claimHostEpoch(spec.hostDir, spec.epoch, { pid: process.pid, startedAt, socketPath });
  state.publishHostLease(spec.hostDir, lease);
  const log = EventLog.open(spec.hostDir, { epoch: spec.epoch });
  try {
    const own = spec.epoch === 1 ? readFileSync(join(spec.hostDir, "token"), "utf8").trim() : null;
    const token = own ?? randomBytes(32).toString("hex");
    if (own === null) writeHostToken(spec.hostDir, token);
    if (!/^[0-9a-f]{64}$/.test(token)) throw new Error("invalid host token");
    await new Host(spec, factory, options, log, socketPath).run(token, startedAt);
  } catch (error) {
    quietly(() => removeLiveFiles(spec.hostDir, socketPath, spec.epoch));
    throw error;
  }
}

class Host {
  readonly spec: proto.HostSpec;
  readonly log: EventLog;
  readonly ui: Terminal;
  readonly retry: retry.Retry;
  readonly identity: { accountFingerprint?: string | null; effectiveModel?: string | null } = {};
  session: ProviderSession | undefined;
  active: ActiveTurn | null = null;
  stopping = false;
  exited = false;
  nextTurn: number;
  runModel: string | null | undefined;
  sessionModel: string | null = null;
  private readonly factory: Factory;
  private readonly options: HostOptions;
  private readonly socketPath: string;
  readonly requests: Requests;
  private readonly commands = new Commands();
  private prior: proto.LogEvent[] = [];
  private reconciler: Reconciler | undefined;
  private control: ControlServer | undefined;
  private open = false;
  private openingExit: Exited | undefined;
  private providerExitLogged = false;
  private shutdownOrigin: "cli" | "pane" = "pane";
  private shutdownWork: Promise<void> | undefined;
  private reconciling = true;
  private held: string | null = null;
  private identifiedAs: { id: string; model: string | null | undefined } | null = null;
  private idleStatus: "idle" | "done" | "error" = "idle";
  private group: GroupIdentity | undefined;
  private finish: () => void = ignore;
  private readonly finished = new Promise<void>((resolve) => {
    this.finish = resolve;
  });

  constructor(spec: proto.HostSpec, factory: Factory, options: HostOptions, log: EventLog, socketPath: string) {
    this.spec = spec;
    this.factory = factory;
    this.options = options;
    this.log = log;
    this.socketPath = socketPath;
    this.nextTurn = log.lastTurn;
    this.ui = new Terminal(spec, this);
    this.requests = new Requests(this);
    this.retry = new retry.Retry(this, options);
  }

  get turnRunning(): boolean {
    return this.active !== null;
  }
  get account(): string | null | undefined {
    return this.identity.accountFingerprint;
  }

  // INVARIANT: the private stop record is the one authority on a deliberate stop; it is read right
  // before every provider write, and a stopped parent's child never continues by itself.
  stopRequested = () => state.readStopIntent(this.spec.stateDir, this.spec.jobId) !== null;
  parentStopRequested = () =>
    this.spec.parentJobId !== undefined && state.readStopIntent(this.spec.stateDir, this.spec.parentJobId) !== null;
  superseded = () => {
    try {
      return !state.isCurrentEpoch(this.spec.hostDir, this.spec.epoch);
    } catch {
      return true;
    }
  };

  async run(token: string, startedAt: string): Promise<void> {
    const { spec } = this;
    if (spec.epoch > 1 || spec.resume) this.prior = readEvents(spec.hostDir);
    if (spec.resume) this.reconciler = new Reconciler(this, spec.resume, this.prior);
    this.control = await serveControl(this.socketPath, spec.hostDir, token, (op) => this.handle(op));
    const socket = this.socketPath !== join(spec.hostDir, "host.sock") ? { socketPath: this.socketPath } : {};
    const resumed = spec.resume ? { resumedFromTurn: spec.resume.sourceTurn } : {};
    const started = { pid: process.pid, startedAt, protocolVersion: proto.HOST_PROTOCOL_VERSION, epoch: spec.epoch };
    this.show(this.log.append({ type: "host.started", ...started, ...socket, ...resumed }));
    this.signals("on");
    this.ui.status("working");
    this.ui.syncLiveFooter();
    void this.startProvider();
    try {
      await this.finished;
    } finally {
      this.retry.dispose();
      this.ui.close();
      this.signals("off");
    }
  }

  private signals(how: "on" | "off") {
    process[how]("SIGHUP", this.stopSignal);
    process[how]("SIGTERM", this.stopSignal);
    process[how]("SIGINT", this.ctrlC);
  }

  private handle(op: proto.SocketRequest): unknown {
    switch (op.op) {
      case "hello":
        return { ready: this.open && !this.stopping && !this.exited && !this.reconciling };
      case "send":
        return this.send(op);
      case "respond":
        if (!this.spec.cliDecisions) throw new Error("answer it in the worker pane");
        if (this.stopping) throw new Error("host is stopping");
        return this.requests.decide(op.id, op.seq, op.decision, "cli");
      case "interrupt":
        return this.ctrlC();
      default:
        queueMicrotask(() => void this.shutdown("cli"));
        return undefined;
    }
  }

  show = (event: proto.LogEvent) => this.ui.show(event);
  notice = (text: string) => this.ui.notice(text);
  refresh = () => this.ui.refresh();
  forget = (id: string) => this.ui.forget(id);
  visibleRequests = () => this.requests.visible();
  hasRequests = (filter: { turn?: number; blocking?: true }) => this.requests.has(filter);
  decide: Requests["decide"] = (...args) => this.requests.decide(...args);

  paneStatus() {
    const blocked = this.visibleRequests().some((request) => request.blocking);
    const waiting = this.retry.waiting ?? undefined;
    if (!blocked && !this.active && waiting) return { state: "working" as const, waiting };
    return { state: blocked ? "blocked" : this.active || !this.open ? "working" : this.idleStatus } as const;
  }

  freshReport = (sentAt: number) => state.freshReport(this.spec.jobDir, sentAt);

  /** The one way a turn ends: snapshot its report, log turn.ended, and redraw. */
  finishTurn(
    t: Pick<ActiveTurn, "turn" | "sentAt" | "model">,
    ended: Ended,
    opts: { since?: number; ofActive?: true } = {},
  ) {
    let report: ReturnType<typeof state.snapshot> = null;
    try {
      report = state.snapshot(this.spec.hostDir, this.spec.jobDir, t.turn, opts.since ?? t.sentAt);
    } catch {
      if (opts.ofActive)
        ended = { status: "failed", failure: transportFailure(`could not snapshot report for turn ${t.turn}`) };
    }
    const { status, failure, speed, speedNote, interruptionReason, held } = ended;
    const reason = status === "interrupted" ? interruptionReason || undefined : undefined;
    const extra = { failure: failure || undefined, model: t.model || undefined, held: held || undefined };
    const optional = { ...extra, speed, speed_note: speedNote, interruptionReason: reason };
    const defined = Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined));
    const event = this.log.append({ type: "turn.ended", turn: t.turn, status, report, ...defined });
    if (opts.ofActive) this.active = null;
    this.idleStatus = status === "completed" && (opts.ofActive || report) ? "done" : "error";
    this.show(event);
    this.refresh();
  }

  endTurn(turn: ActiveTurn, ended: Ended, by: "turn_end" | "stop" | "death", since = turn.sentAt) {
    if (this.active !== turn) return;
    this.requests.cancel(by, (e) => e.turn === turn.turn);
    if (by === "turn_end" && ended.status === "failed" && ended.failure) {
      const decision = this.retry.decide(turn, ended.failure);
      if (decision.wait) return this.retry.enter(turn, ended.failure, decision.wait);
      if (decision.failure) ended = { ...ended, failure: decision.failure };
    }
    this.finishTurn(turn, ended, { since, ofActive: true });
  }

  private shutdownEnd(): Ended & { failure: Failure } {
    const cli = this.shutdownOrigin === "cli";
    const failure = cli
      ? { ...transportFailure("interrupted by CLI shutdown"), code: proto.SHUTDOWN_CODE }
      : { ...transportFailure("interrupted by pane shutdown"), code: proto.PANE_SHUTDOWN_CODE };
    const interruptionReason = cli ? "cli_shutdown" : this.stopRequested() ? "pane_shutdown" : "pane_closed";
    return { status: "interrupted", failure, interruptionReason };
  }

  private native(event: retry.NativeEvent) {
    const turn = this.active;
    if (!turn) return;
    if (turn.nativeId === undefined) return void turn.early.push(event);
    if (event.nativeTurnId !== turn.nativeId) return;
    turn.lastActivityAt = Date.now();
    if (event.type === "turn.ended") {
      const ended = this.stopping && event.status === "interrupted" ? this.shutdownEnd() : event;
      this.endTurn(turn, ended, this.stopping ? "stop" : "turn_end");
    } else if (event.type === "text.delta") this.ui.responding();
    else if (event.type === "turn.confirmed") this.confirm(turn, event.nativeTurnId, event.evidence);
    else if (event.type === "model") {
      [turn.model, this.sessionModel, this.runModel] = [event.model, event.model, event.model];
      this.show(this.log.append(event));
    } else {
      this.show(this.log.append(event));
      this.ui.syncLiveFooter();
    }
  }

  private confirm(turn: ActiveTurn, nativeTurnId: string, evidence: TurnConfirmationEvidence): void {
    if (turn.confirmed) return;
    turn.confirmed = true;
    const { commandId } = turn;
    this.show(this.log.append({ type: "turn.confirmed", turn: turn.turn, commandId, nativeTurnId, evidence }));
  }

  private identified(
    id: string,
    accountFingerprint: string | null | undefined,
    effectiveModel: string | null | undefined,
  ) {
    if (accountFingerprint !== undefined) this.identity.accountFingerprint = accountFingerprint;
    if (effectiveModel !== undefined) this.identity.effectiveModel = effectiveModel;
    if (effectiveModel) this.runModel = effectiveModel;
    if (this.open && this.spec.epoch > 1) this.judge();
    const same = this.identifiedAs?.id === id;
    if (same && (effectiveModel === undefined || effectiveModel === this.identifiedAs?.model)) return;
    this.identifiedAs = { id, model: effectiveModel ?? this.identifiedAs?.model };
    const account = accountFingerprint !== undefined ? { accountFingerprint } : {};
    const model = effectiveModel !== undefined ? { effectiveModel } : {};
    this.show(this.log.append({ type: "session.identified", nativeSessionId: id, ...account, ...model }));
  }

  /** Whether a replacement epoch may take input; judged at readiness and on every later identification. */
  judge(): void {
    const reason = this.reconciler ? this.reconciler.hold() : replacementHold(this.spec, this.prior, this.identity);
    const changed = reason !== this.held;
    this.held = reason;
    this.reconciling = reason !== null;
    if (reason && changed) this.notice(reason);
    this.refresh();
  }

  fence(): void {
    if (this.superseded()) {
      queueMicrotask(() => void this.shutdown());
      throw new Error(SUPERSEDED);
    }
    if (this.reconciling) throw new Error(this.held ?? RECONCILING);
  }

  private logProviderExit(event: Exited): void {
    if (this.providerExitLogged) return;
    this.show(this.log.append({ type: "session.exited", code: event.code, stderrTail: event.stderrTail }));
    this.providerExitLogged = true;
  }

  private emit(event: SessionEvent): void {
    if (event.type === "spawned") {
      this.group = { pid: event.pid, pgid: event.pgid, startedAt: event.startedAt };
      this.show(this.log.append({ ...this.group, type: "provider.spawned" }));
    } else if (event.type === "spawn.unverified") this.show(this.log.append({ type: "provider.spawn_unverified" }));
    else if (event.type === "exited") this.providerExited(event);
    else if (event.type === "request.withdrawn") {
      this.requests.cancel("provider", (e) => e.nativeId === event.nativeId, true);
    } else if (event.type === "notice") this.notice(event.text);
    else if (event.type === "session.identified") {
      this.identified(event.nativeSessionId, event.accountFingerprint, event.effectiveModel);
    } else this.native(event);
  }

  /**
   * SAFETY: the provider died under a live host. Its turn ends interrupted, not failed; with resume
   * after interruption on, the host exits by itself (reaping the group, giving up its lease) so
   * rex-pack can resume the turn in a new host, and a wait it can restore keeps its turn.waiting.
   */
  private providerExited(event: Exited) {
    if (!this.open && !this.stopping && !this.exited) {
      this.openingExit = event;
      return;
    }
    if (this.exited) return this.logProviderExit(event);
    const normal = !this.active && event.code === 0 && event.signal === null;
    this.exited = true;
    const failure = transportFailure("provider process exited");
    const resumable = !this.stopping && this.spec.retry.afterInterruption;
    const death: Ended = { status: "interrupted", failure, interruptionReason: "provider_exited" };
    if (this.active)
      this.endTurn(this.active, this.stopping ? this.shutdownEnd() : death, this.stopping ? "stop" : "death");
    const waiting = this.retry.waiting;
    if (waiting && resumable) this.retry.clear(waiting);
    else if (waiting && this.stopping) this.retry.end(waiting, "interrupted", this.shutdownEnd().failure);
    else if (waiting) this.retry.end(waiting, "failed", failure);
    this.requests.cancel(this.stopping ? "stop" : "death");
    this.logProviderExit(event);
    if (this.stopping) return;
    if (normal || resumable) void this.shutdown();
    else this.ui.showExit(event.code, event.signal);
  }

  accept(text: string, commandId: string, by: retry.TurnBy, continuation?: retry.Continuation): Reply {
    const provider = this.session;
    if (this.stopping || this.exited || !this.open || !provider) throw new Error("host session is not ready");
    this.fence();
    if (this.stopRequested()) throw new Error(retry.STOPPED);
    if (this.active) throw new Error(`turn ${this.active.turn} is already running`);
    const w = this.retry.waiting;
    if (w && !continuation) throw new Error(retry.waitingRefusal(w));
    if (by === "pane" && this.nextTurn === 0) throw new Error(WAITING_FOR_BRIEF);
    const sentAt = Date.now();
    const number = this.nextTurn + 1;
    const inputHash = this.saveTurnInput(number, text);
    this.nextTurn = number;
    const rootTurn = continuation?.rootTurn ?? number;
    const link = continuation
      ? { rootTurn, sourceTurn: continuation.sourceTurn, continuationId: continuation.continuationId }
      : {};
    const at = new Date(sentAt).toISOString();
    const event = this.log.append({ type: "turn.accepted", turn: number, commandId, by, inputHash, ...link }, at);
    this.commands.accepted(commandId, { turn: number, sentAt });
    const turn: ActiveTurn = {
      ...{ turn: number, sentAt, commandId, by, rootTurn, model: this.sessionModel, lastActivityAt: sentAt, early: [] },
      ...{ confirmed: false, dispatched: false, interruptPending: false, interrupting: false },
      ...(continuation ? { continuation } : {}),
    };
    this.active = turn;
    this.show(event);
    this.refresh();
    const by_ = () => (this.stopping ? "stop" : "turn_end");
    dispatch(this, turn, provider, text)
      .then((started) => started && this.started(turn, started))
      .catch((error: unknown) => this.endTurn(turn, { status: "failed", failure: failureOf(error, "provider") }, by_()))
      .catch(() => void this.shutdown());
    return { turn: number, sentAt };
  }

  private started(turn: ActiveTurn, started: Awaited<ReturnType<ProviderSession["startTurn"]>>): void {
    if (this.active !== turn) return;
    const { nativeTurnId, effective, confirmed } = started;
    if (typeof effective.model === "string" && effective.model) this.runModel = effective.model;
    turn.nativeId = nativeTurnId;
    turn.lastActivityAt = Date.now();
    this.show(this.log.append({ type: "turn.started", turn: turn.turn, nativeTurnId, effective }));
    if (confirmed === true) this.confirm(turn, nativeTurnId, "provider_turn_id");
    this.requests.started(turn.turn, nativeTurnId);
    for (const event of turn.early.splice(0)) this.native(event);
    if (this.active === turn && turn.interruptPending && !this.stopping) this.ctrlC();
  }

  // An input file left by an epoch that crashed before acceptance was never dispatched; replace it.
  private saveTurnInput(turn: number, text: string): string {
    try {
      return state.writeTurnInput(this.spec.hostDir, turn, text);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || turn <= this.log.lastTurn) throw error;
      rmSync(state.turnInputPath(this.spec.hostDir, turn), { force: true });
      return state.writeTurnInput(this.spec.hostDir, turn, text);
    }
  }

  /** Answer a CLI send: a new turn when idle, else steer the running turn if asked. */
  private send(op: Extract<proto.SocketRequest, { op: "send" }>): Reply | Promise<Reply> {
    const refuse = (error: string): never => this.commands.refuse(op.commandId, error);
    const known = this.commands.known(op.commandId);
    if (known) return known;
    if (this.log.seenCommandIds.has(op.commandId)) {
      throw new Error(
        `command ${op.commandId} was already taken by an earlier host; read the job's status instead of sending again`,
      );
    }
    const provider = this.session;
    if (this.stopping || this.exited || !this.open || !provider) return refuse("host session is not ready");
    this.fence();
    const turn = this.active;
    if (!turn) return this.accept(op.text, op.commandId, "cli");
    const n = `turn ${turn.turn}`;
    const who = this.spec.worker ?? this.spec.provider;
    if (!op.steer) refuse(`${n} is already running`);
    if (turn.by === "pane") refuse(`${n} was typed in the worker pane; wait for it to end, then send again`);
    if (!provider.steer)
      refuse(`${who} can't take input during a turn (${n} is running). Wait for it to end, then send again.`);
    if (turn.nativeId === undefined) refuse(`${n} is still starting; send again in a moment`);
    if (turn.interrupting || this.stopping) refuse(`${n} is being interrupted`);
    if (this.commands.busy) refuse(`an earlier send to ${n} is still being delivered; send again once it answers`);
    if (this.stopRequested()) refuse(retry.STOPPED);
    const deadlineMs = this.options.steerDeadlineMs ?? STEER_DEADLINE_MS;
    const target = { turn: turn.turn, sentAt: turn.sentAt, nativeId: turn.nativeId! };
    const o = { commandId: op.commandId, text: op.text, deadlineMs, log: this.log, stopped: this.stopRequested };
    return this.commands.steer(target, provider, o, (event) => this.show(event));
  }

  submit(text: string): void {
    const release = tryTakeLockSync(state.paneLockDirectory(this.spec.stateDir, this.spec.jobId));
    if (!release) throw new Error("The worker pane is busy. Try again if it stays open.");
    try {
      this.accept(text, randomUUID(), "pane");
    } finally {
      release();
    }
  }

  exit(recordStop: boolean): void {
    try {
      const stop = { requestedAt: new Date().toISOString(), by: "pane_exit" as const };
      if (recordStop) state.writeStopIntent(this.spec.stateDir, this.spec.jobId, stop);
    } catch (error) {
      this.ui.note(`${safeText(`could not record the stop: ${message(error)}`)}\n`);
      process.exitCode = 1;
    }
    void this.shutdown();
  }

  private async interrupt(): Promise<void> {
    const provider = this.session;
    if (this.active && provider) await within(() => provider.interrupt(), 5000, "provider interrupt timed out");
  }

  readonly stopSignal = (): void => void this.shutdown();

  readonly ctrlC = (): void => {
    this.ui.interrupted();
    const turn = this.active;
    const report = (error: unknown) => this.ui.commit(`${safeText(failureOf(error, "provider").message)}\n`);
    if (!turn && this.retry.waiting) {
      try {
        this.retry.end(this.retry.waiting, "interrupted");
      } catch (error) {
        report(error);
      }
    }
    if (!turn) return;
    turn.interrupting = true;
    if (turn.nativeId === undefined) turn.interruptPending = true;
    else void this.interrupt().catch(report);
  };

  readonly shutdown = (origin: "cli" | "pane" = "pane"): Promise<void> => {
    if (this.shutdownWork) return this.shutdownWork;
    this.stopping = true;
    this.shutdownOrigin = origin;
    this.ui.clearLive();
    this.ui.status("working");
    this.shutdownWork = (async () => {
      const idle = this.open && !this.exited && !this.active && !this.retry.waiting && !this.reconciling;
      const final = idle && this.spec.archiveThreads && !this.superseded();
      this.commands.stopAll("the host is stopping");
      await this.interrupt().catch(ignore);
      quietly(() => {
        this.requests.cancel("stop");
        if (this.active) this.endTurn(this.active, this.shutdownEnd(), "stop");
        if (this.retry.waiting) this.retry.end(this.retry.waiting, "interrupted", this.shutdownEnd().failure);
      });
      this.retry.dispose();
      this.ui.stop();
      if (!(await this.closeProvider(final))) process.exitCode = 1;
      this.ui.close();
      process.stdin.pause();
      await this.control?.close();
      quietly(() => removeLiveFiles(this.spec.hostDir, this.socketPath, this.spec.epoch));
      this.finish();
    })();
    return this.shutdownWork;
  };

  /** Close the provider and reap its process group; false when the group could not be reaped. */
  private async closeProvider(final = false): Promise<boolean> {
    const provider = this.session;
    // INVARIANT: some providers cannot resume archived sessions. Archive only after the log confirms idle state on disk.
    const archive = final && this.log.sync() ? provider?.archive?.bind(provider) : undefined;
    if (archive) await within(archive, 2000, "provider archive timed out").catch(ignore);
    if (provider) await within(() => provider.close(), 5000, "provider close timed out").catch(ignore);
    return !this.group || reapGroup(this.group, 2000, true);
  }

  private async startProvider(): Promise<void> {
    try {
      const provider = this.factory(this.spec, {
        emit: (event) => this.emit(event),
        request: (draft, withdrawn) => this.requests.request(draft, withdrawn),
        policyDecision: ({ outcome, ...native }) => {
          const id = this.requests.nextId();
          this.show(this.log.append({ type: "request.resolved", id, outcome, by: "policy", native }));
        },
      });
      this.session = provider;
      const ready = await within(
        () => provider.open(),
        this.options.openTimeoutMs ?? 60_000,
        "provider open timed out",
      );
      if (this.stopping || this.exited) return;
      if (this.openingExit) throw transportFailure("provider process exited before it was ready");
      this.open = true;
      this.sessionModel = ready.model;
      const { model, account, effective, speed, nativeSessionId, accountFingerprint, effectiveModel } = ready;
      const optional = { speed, nativeSessionId, accountFingerprint, effectiveModel };
      const defined = Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined));
      this.show(this.log.append({ type: "session.ready", model, account, effective, ...defined }));
      if (accountFingerprint !== undefined) this.identity.accountFingerprint ??= accountFingerprint;
      if (effectiveModel !== undefined) this.identity.effectiveModel ??= effectiveModel;
      this.runModel ??= effectiveModel ?? undefined;
      this.judge();
      if (!this.reconciler) return;
      const source = this.spec.resume?.sourceTurn;
      await this.reconciler.run().catch((error: unknown) => {
        this.reconciler?.fail(`reconciling turn ${source} failed: ${message(error)}`);
      });
      if (!this.stopping && !this.exited) this.judge();
    } catch (error) {
      await this.openFailed(error);
    }
  }

  private async openFailed(error: unknown): Promise<void> {
    if (this.stopping || this.exited) return;
    this.exited = true;
    const failure = failureOf(error, "transport");
    this.requests.cancel("death");
    this.show(this.log.append({ type: "session.failed", failure }));
    this.reconciler?.fail(failure.message, { ...heldFailure(failure.message), class: failure.class });
    const exit = this.openingExit;
    if (!exit) {
      this.ui.flush();
      this.ui.syncLiveFooter();
      this.ui.status("error");
      return void this.shutdown();
    }
    this.logProviderExit(exit);
    this.ui.showExit(exit.code, exit.signal);
    await this.closeProvider();
  }
}
