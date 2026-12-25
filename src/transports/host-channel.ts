import { readFileSync, rmSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { openConsolidated } from "../console/open.ts";
import {
  type ControlOperation,
  callControl,
  isUnknownDelivery,
  RejectedOperation,
  recordedSocketIdentity,
  socketIdentity,
  UnknownDelivery,
} from "../host/control.ts";
import { readEvents } from "../host/eventlog.ts";
import { renderEvents } from "../host/render.ts";
import { chainForRootTurn } from "../host/retry.ts";
import {
  assertSupportedProtocol,
  claimedEpochs,
  eventsForEpoch,
  hostAlive,
  hostDirectory,
  hostLiveness,
  legacyLiveHost,
  readEpochClaim,
  readHostLease,
  snapshotPath,
} from "../host/state.ts";
import type { HostOptions, TurnOutcome } from "../lifecycle.ts";
import {
  type InterruptionReason,
  type LogEvent,
  PANE_SHUTDOWN_CODE,
  type PendingRequest,
  SHUTDOWN_CODE,
} from "../protocol/host.ts";
import { type Failure, transportFailure } from "../protocol/session.ts";
import { type Rex, raceRead } from "../rex.ts";
import type { Job, JobStatus } from "../store.ts";
import type { ProcessIdentity } from "../sys/process.ts";

export type AcceptedEvent = Extract<LogEvent, { type: "turn.accepted" }>;
export type WaitingEvent = Extract<LogEvent, { type: "turn.waiting" }>;
type EndedEvent = Extract<LogEvent, { type: "turn.ended" }>;
export type Liveness = "alive" | "dead" | "unknown";
export const UNCONFIRMED = "host liveness could not be confirmed";
const Acceptance = z.object({ turn: z.int().positive(), sentAt: z.number(), steered: z.literal(true).exactOptional() });
type Acceptance = z.infer<typeof Acceptance>;
/** The longest one send may take across its attempts: well under the 30 s abandoned-lock age. */
const SEND_BUDGET_MS = 20_000;
const CRASHES: ReadonlySet<string> = new Set(["host_stopped", "provider_exited", "machine_restarted"]);
const DEFAULT_HOST_ENTRYPOINT = fileURLToPath(
  new URL(import.meta.url.endsWith(".ts") ? "../host/main.ts" : "../host/main.js", import.meta.url),
);

export type Readiness =
  | { state: "ready"; ready: Extract<LogEvent, { type: "session.ready" }> }
  | { state: "failed"; failure: Failure }
  | { state: "aborted" | "deadline" | "unanswered" }
  | { state: "timeout"; started: boolean };

/** Why a host proven dead stopped: the machine restarted since it started, or it stopped by itself. */
export function deadHostReason(host: ProcessIdentity): InterruptionReason {
  const started = Date.parse(host.startedAt.trim().replace(/\s+/g, " "));
  return Number.isFinite(started) && started < Date.now() - uptime() * 1000 ? "machine_restarted" : "host_stopped";
}

/** One host epoch's view of the log: `all` for lookups by turn/command/request, `scoped` for the process. */
export interface EpochView {
  epoch: number;
  all: LogEvent[];
  scoped: LogEvent[];
}

/** The events of the epoch that holds `index`: from its host.started up to the next one. */
export function segmentAt(events: LogEvent[], index: number): LogEvent[] {
  const before = events.slice(0, index + 1).findLastIndex((event) => event.type === "host.started");
  const after = events.findIndex((event, i) => i > index && event.type === "host.started");
  return events.slice(Math.max(0, before), after < 0 ? events.length : after);
}

/** Where the pinned turn's continuation chain stands: its newest turn, and the wait that turn is in. */
export function chainState(events: LogEvent[], pinned: number): { turn: number; waiting?: WaitingEvent } {
  const accepted = events.find((e): e is AcceptedEvent => e.type === "turn.accepted" && e.turn === pinned);
  const turn = Math.max(pinned, ...chainForRootTurn(events, accepted?.rootTurn ?? pinned));
  let waiting: WaitingEvent | undefined;
  for (const event of events) {
    if (event.type === "turn.waiting" && event.turn === turn) waiting = event;
    else if (event.type === "turn.ended" && event.turn === turn) waiting = undefined;
  }
  return { turn, ...(waiting ? { waiting } : {}) };
}

/** The turn's end that stands: the last one logged, unless a later host resumed the turn. */
export function endOf(events: readonly LogEvent[], turn: number | null): EndedEvent | undefined {
  if (turn === null) return;
  let ended: EndedEvent | undefined;
  for (const event of events) {
    if (event.type === "turn.ended" && event.turn === turn) ended = event;
    else if (event.type === "host.started" && event.resumedFromTurn === turn) ended = undefined;
  }
  return ended;
}

/** The job status a logged turn end settles to once its host is gone. */
export function endedStatus(ended: EndedEvent): JobStatus {
  if (ended.status === "completed") return ended.report ? "done" : "no_result";
  if (ended.failure?.code === SHUTDOWN_CODE) return "cancelled";
  return ended.failure?.code === PANE_SHUTDOWN_CODE ? "exited" : "error";
}

/** Requests of one epoch that never reached the provider: open, decided but undelivered, or cut off. */
export function undeliveredRequests(events: readonly LogEvent[]): string[] {
  const opened = new Set<string>();
  for (const event of events) {
    if (event.type === "request.opened") opened.add(event.request.id);
    else if (event.type === "request.resolved" && ["provider", "turn_end", "stop"].includes(event.by)) {
      opened.delete(event.id);
    } else if (event.type === "request.delivered") opened.delete(event.id);
  }
  return [...opened];
}

export function providerExitUnconfirmed(events: LogEvent[]): boolean {
  const last = events.findLast((e) => e.type === "provider.spawn_unverified" || e.type === "session.exited");
  return last?.type === "provider.spawn_unverified";
}

/** Whether no process is left in group `pgid`. Only ESRCH is proof. */
export function groupGone(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export function requestsFrom(events: LogEvent[]): PendingRequest[] {
  const pending = new Map<string, PendingRequest>();
  for (const event of events) {
    if (event.type === "request.opened") pending.set(event.request.id, event.request);
    else if (event.type === "request.resolved") pending.delete(event.id);
  }
  return [...pending.values()];
}

export const pause = (ms: number, signal?: AbortSignal): Promise<void> =>
  signal ? (signal.aborted ? Promise.resolve() : sleep(ms, undefined, { signal }).catch(() => undefined)) : sleep(ms);

/** A send whose earlier attempt may have reached an epoch that a newer one has since replaced. */
class EpochChanged extends UnknownDelivery {}
const undelivered = new WeakSet<object>();
/** Whether `error` came from a send none of whose frames may have reached the host. */
export const sentNothing = (error: unknown): boolean =>
  typeof error === "object" && error !== null && undelivered.has(error);
const unknownInput = (what: string, why: string) =>
  `rex-pack can't tell whether ${what} got this input (${why}). Don't send it again;`;

export class HostChannel {
  readonly rex: Rex;
  readonly stateDir: string;
  readonly options: HostOptions;

  constructor(rex: Rex, stateDir: string, options: HostOptions = {}) {
    this.rex = rex;
    this.stateDir = stateDir;
    this.options = options;
  }

  directory(job: Pick<Job, "id">): string {
    return hostDirectory(this.stateDir, job.id);
  }

  /** The job's log; a torn final frame (a crashed writer) is skipped so the next epoch can repair it. */
  events(job: Pick<Job, "id">): LogEvent[] {
    return readEvents(this.directory(job), { tolerateTornTail: true });
  }

  /** The epoch that owns the job now: the published lease, else the newest host.started, else 1. */
  observedEpoch(job: Pick<Job, "id">, events = this.events(job)): number {
    let lease: number | undefined;
    try {
      lease = readHostLease(this.directory(job))?.epoch;
    } catch {
      lease = undefined;
    }
    if (lease !== undefined) return lease;
    const started = events.findLast((event) => event.type === "host.started");
    return started?.type === "host.started" ? started.epoch : 1;
  }

  view(job: Pick<Job, "id">, all = this.events(job)): EpochView {
    const epoch = this.observedEpoch(job, all);
    return { epoch, all, scoped: eventsForEpoch(all, epoch) };
  }

  /** The process holding the view's epoch: its host.started, else the lease when it names that epoch. */
  hostIdentity(job: Pick<Job, "id">, view: EpochView = this.view(job)): ProcessIdentity | undefined {
    const started = view.scoped.find((event) => event.type === "host.started");
    if (started?.type === "host.started") return started;
    try {
      const lease = readHostLease(this.directory(job));
      if (lease?.epoch === view.epoch) return lease;
    } catch {
      return undefined;
    }
    return undefined;
  }

  superseded(job: Pick<Job, "id">, epoch: number): boolean {
    try {
      const current = readHostLease(this.directory(job))?.epoch;
      return current !== undefined && current !== epoch;
    } catch {
      return true;
    }
  }

  /** Whether a newer epoch has been claimed by a host not proven dead; an unreadable claim counts. */
  newerClaimant(job: Pick<Job, "id">, epoch: number): boolean {
    try {
      const dir = this.directory(job);
      return claimedEpochs(dir).some((n) => {
        const claim = n > epoch ? readEpochClaim(dir, n) : null;
        return claim !== null && hostLiveness(claim) !== "dead";
      });
    } catch {
      return true;
    }
  }

  ownedBy(job: Pick<Job, "id">, epoch: number): boolean {
    return !this.superseded(job, epoch) && !this.newerClaimant(job, epoch) && this.legacyHost(job) === null;
  }

  protected provenDead(job: Pick<Job, "id">, host: ProcessIdentity): boolean {
    return hostLiveness(host) === "dead" && this.legacyHost(job) === null;
  }

  acceptedCommand(job: Pick<Job, "id">, commandId: string): AcceptedEvent | undefined {
    return this.events(job).find((e): e is AcceptedEvent => e.type === "turn.accepted" && e.commandId === commandId);
  }

  /** What the log says about a send: the turn it started, or the running turn it was added to. */
  receipt(job: Pick<Job, "id">, commandId: string): Acceptance | undefined {
    const events = this.events(job);
    const acceptance = (e: AcceptedEvent) => ({ turn: e.turn, sentAt: Date.parse(e.at) });
    const accepted = events.find((e): e is AcceptedEvent => e.type === "turn.accepted" && e.commandId === commandId);
    if (accepted) return acceptance(accepted);
    const steered = events.find((event) => event.type === "turn.steered" && event.commandId === commandId);
    if (steered?.type !== "turn.steered") return;
    const original = events.find((e): e is AcceptedEvent => e.type === "turn.accepted" && e.turn === steered.turn);
    return original ? { ...acceptance(original), steered: true } : undefined;
  }

  hostExited(job: Pick<Job, "id">): boolean {
    const host = this.hostIdentity(job);
    return host !== undefined && !hostAlive(host) && this.legacyHost(job) === null;
  }

  transcript(job: Pick<Job, "id">): string {
    return renderEvents(this.events(job));
  }

  reportPath(job: Pick<Job, "id">, turn: number): string {
    if (!Number.isSafeInteger(turn) || turn < 1) throw new Error("invalid turn number");
    return snapshotPath(this.directory(job), turn);
  }

  report(job: Job): string | null {
    if (job.turn === null) return null;
    let text: string;
    try {
      text = readFileSync(this.reportPath(job, job.turn), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return null;
    }
    const all = this.events(job);
    const ended = endOf(all, job.turn);
    const startedAt = all.findIndex((event) => event.type === "turn.started" && event.turn === job.turn);
    const started = all[startedAt];
    const events = startedAt >= 0 ? segmentAt(all, startedAt) : this.view(job, all).scoped;
    const turnModel = events.findLast(
      (e) => e.type === "model" && started?.type === "turn.started" && e.nativeTurnId === started.nativeTurnId,
    );
    const ready = events.find((event) => event.type === "session.ready");
    const model = ended?.model || (turnModel?.type === "model" && turnModel.model) || ready?.model || "unknown";
    const body = text.replace(/^\uFEFF?Model:[^\r\n]*(?:\r?\n(?:[ \t]*\r?\n)?|$)/, "");
    const note = ended?.speed_note;
    const speedLine = !ended
      ? ""
      : ended.speed
        ? `\nSpeed: ${ended.speed}${note ? ` (${note})` : ""}`
        : note
          ? `\nSpeed: unverified (${note})`
          : "";
    return `Model: ${model}${job.effort ? `\nEffort: ${job.effort}` : ""}${speedLine}\n\n${body}`;
  }

  call(job: Job, op: ControlOperation, view = this.view(job), timeoutMs = 2000): Promise<unknown> {
    const started = view.scoped.find((event) => event.type === "host.started");
    if (!started) throw new Error("host has not started");
    const hostDir = this.directory(job);
    return callControl(hostDir, started.socketPath ?? join(hostDir, "host.sock"), op, timeoutMs);
  }

  protected openHost(
    job: Job,
    dir: string,
    specFile: string,
    anchor: string,
    split: "right" | "below",
    epoch: number,
    session?: string,
  ) {
    const entry = this.options.hostEntrypoint ?? DEFAULT_HOST_ENTRYPOINT;
    const args = [...(entry.endsWith(".ts") ? ["--experimental-strip-types"] : []), entry, "--spec", specFile];
    const where = session ? { session } : {};
    const pane = {
      dir,
      label: job.label,
      command: process.execPath,
      args,
      anchor,
      split,
      workerSession: job.worker_session,
      workerParent: job.worker_parent,
      resume: epoch > 1,
      ...where,
    };
    return openConsolidated(this.rex, this.stateDir, job, pane, epoch, this.options.consolidated === true);
  }

  /** Poll an epoch until its provider is ready, it fails, its pane or host is gone (throws), or time runs out. */
  protected async awaitReady(job: Job, block: string, epoch: number, deadline: number, signal?: AbortSignal) {
    const start = Date.now();
    for (;;) {
      const events = eventsForEpoch(this.events(job), epoch);
      const failed = events.find((event) => event.type === "session.failed");
      if (failed) return { state: "failed", failure: failed.failure } as Readiness;
      const started = events.find((event) => event.type === "host.started");
      const ready = events.find((event) => event.type === "session.ready");
      if (ready && !events.some((event) => event.type === "session.exited")) return { state: "ready", ready } as const;
      const now = Date.now();
      if (signal?.aborted) return { state: "aborted" } as const;
      if (now >= deadline) return { state: "deadline" } as const;
      let asked = false;
      const probe = await raceRead(
        (stop) => {
          asked = true;
          return this.rex.alive(block, { signal: stop, timeoutMs: Math.max(1, deadline - now) });
        },
        { deadline, ...(signal ? { signal } : {}) },
      );
      if (probe === null) return { state: signal?.aborted ? "aborted" : asked ? "unanswered" : "deadline" } as const;
      if (probe.value === false || (started !== undefined && hostLiveness(started) === "dead")) {
        throw new Error(epoch === 1 ? "host failed to start" : `replacement host epoch ${epoch} failed to start`);
      }
      if (signal?.aborted) return { state: "aborted" } as const;
      if ((!started && now - start >= 30_000) || now >= deadline)
        return { state: "timeout", started: !!started } as const;
      await pause(Math.max(0, Math.min(100, deadline - now)), signal);
    }
  }

  async send(job: Job, text: string, commandId: string, opts: { steer?: boolean } = {}): Promise<Acceptance> {
    let maybeDelivered = false;
    try {
      return await this.deliver(job, text, commandId, opts.steer === true, () => {
        maybeDelivered = true;
      });
    } catch (error) {
      if (!maybeDelivered && !isUnknownDelivery(error) && typeof error === "object" && error !== null) {
        undelivered.add(error);
      }
      throw error;
    }
  }

  /**
   * PROTOCOL: every attempt goes to the epoch the first one saw; a newer epoch has no record of what
   * the older host took before it died, so resending there could deliver the input twice.
   */
  private async deliver(job: Job, text: string, commandId: string, steer: boolean, delivered: () => void) {
    const existing = this.receipt(job, commandId);
    if (existing) return existing;
    const end = Date.now() + (this.options.sendBudgetMs ?? SEND_BUDGET_MS);
    const asked = steer;
    let reached = false;
    const mark = () => {
      reached = true;
      delivered();
    };
    assertSupportedProtocol(this.stateDir, job.id);
    const pinned = this.observedEpoch(job);
    for (let attempt = 0; ; attempt++) {
      try {
        const view = this.view(job);
        if (view.epoch !== pinned) {
          const message = `a newer host epoch (${view.epoch}) took over from epoch ${pinned} during this send`;
          if (reached)
            throw new EpochChanged(`${unknownInput(`host epoch ${pinned}`, message)} read the job's status.`);
          throw new RejectedOperation(`${message}; it was not delivered, send again`);
        }
        const op: ControlOperation = steer
          ? { op: "send", text, commandId, steer: true }
          : { op: "send", text, commandId };
        const reply = await this.call(job, op, view, Math.max(1, end - Date.now()));
        mark();
        return Acceptance.parse(reply);
      } catch (error) {
        if (isUnknownDelivery(error)) mark();
        const receipt = this.receipt(job, commandId);
        if (receipt) return receipt;
        if (error instanceof EpochChanged) throw error;
        if (steer && error instanceof RejectedOperation && error.message === "invalid host request") {
          steer = false;
          attempt--;
          continue;
        }
        if (error instanceof RejectedOperation) throw error;
        if (attempt >= 1 || Date.now() >= end) {
          const why = (error as Error).message;
          if (asked && reached) {
            throw new UnknownDelivery(
              `${unknownInput("the running turn", why)} wait for the turn and read its report.`,
            );
          }
          throw error instanceof UnknownDelivery ? new Error(error.message) : error;
        }
      }
    }
  }

  /** "dead" needs proof (the recorded PID is gone or reused); a host that never started is "unknown". */
  protected async liveness(job: Job, view: EpochView): Promise<Liveness> {
    try {
      await this.call(job, { op: "hello" }, view);
      return "alive";
    } catch {
      const host = this.hostIdentity(job, view);
      const liveness = host ? hostLiveness(host) : "unknown";
      if (liveness !== "dead") return liveness;
      const legacy = this.legacyHost(job);
      return legacy ? (legacy.verified ? "alive" : "unknown") : "dead";
    }
  }

  /** PROTOCOL: a live pre-v3 host is judged by ESRCH only; an unreadable folder counts as one (fail closed). */
  private legacyHost(job: Pick<Job, "id">): { verified: boolean } | null {
    try {
      return legacyLiveHost(this.directory(job));
    } catch {
      return { verified: false };
    }
  }

  protected terminal(job: Job, events: LogEvent[], turn: number | null = job.turn): TurnOutcome | undefined {
    const ended = endOf(events, turn);
    if (!ended) return;
    const crashed = ended.status === "interrupted" && ended.interruptionReason;
    const base = {
      turn,
      seq: ended.seq,
      requests: [],
      ...(ended.model ? { model: ended.model } : {}),
      ...(ended.speed !== undefined ? { speed: ended.speed } : {}),
      ...(ended.speed_note !== undefined ? { speedNote: ended.speed_note } : {}),
      ...(crashed ? { interruptionReason: ended.interruptionReason } : {}),
      ...(ended.held || ended.interruptionReason === "pane_closed" ? { heldForInspection: true as const } : {}),
    };
    if (ended.status === "completed") {
      if (ended.report) return { ...base, status: "done", detail: "report saved" };
      const detail = `the turn ended without writing a fresh ${join(job.job_dir, "result.md")}`;
      return { ...base, status: "no_result", detail };
    }
    if (ended.failure?.code === SHUTDOWN_CODE || ended.failure?.code === PANE_SHUTDOWN_CODE) {
      return { ...base, status: job.status, detail: job.detail ?? "", failure: ended.failure };
    }
    const failure =
      ended.failure ??
      transportFailure(ended.status === "interrupted" ? "interrupted in the pane" : "provider turn failed");
    if (crashed && CRASHES.has(ended.interruptionReason!)) {
      const why = ended.interruptionReason!.replace(/_/g, " ");
      return { ...base, status: "exited", detail: `${failure.message}; the turn was interrupted (${why})`, failure };
    }
    return { ...base, status: "error", detail: failure.message, failure };
  }

  removeDeadSocket(job: Pick<Job, "id">, view: EpochView): void {
    const started = view.scoped.find((event) => event.type === "host.started");
    if (!started || !this.provenDead(job, started) || this.superseded(job, view.epoch)) return;
    unlinkHostSocket(this.directory(job), started);
  }
}

/** Remove a host's control socket, but only while it is still the one that host recorded. */
export function unlinkHostSocket(hostDir: string, started: { socketPath?: string | undefined }): void {
  const path = started.socketPath ?? join(hostDir, "host.sock");
  const expected = recordedSocketIdentity(hostDir);
  if (expected && socketIdentity(path) === expected) rmSync(path, { force: true });
}
