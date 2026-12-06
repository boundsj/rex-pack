import { createHash } from "node:crypto";
import { OVERDUE_RESET_CAP_MS, validateResetWindow } from "../protocol/common.ts";
import type { HostSpec, InterruptionReason, LogEvent } from "../protocol/host.ts";
import { type Failure, type ProviderSession, type SessionEvent, transportFailure } from "../protocol/session.ts";
import { within } from "../sys/process.ts";
import type { EventLog } from "./eventlog.ts";
import { readTurnInput } from "./state.ts";

export const BACKOFF_SCHEDULE_MS = [2_000, 4_000, 8_000, 16_000, 30_000] as const;
export const BACKOFF_BUDGET_MS = 10 * 60 * 1_000;
export const QUIET_PROBE_MS = 10 * 60 * 1_000;
export const CONTINUE_NUDGE =
  "Continue where you left off. Check what is already in the workspace before repeating any work, then finish and write your report.";
export const RESUME_NUDGE =
  "The previous run was interrupted before finishing. Inspect the workspace and any partial changes before repeating anything, then finish and write your report.";
export const STOPPED = "this job was stopped; it takes no more input";

export type ContinuationCause = "usage_limit" | "backoff" | "interruption";

// INVARIANT: this RFC 4122 namespace is frozen. Continuation IDs must stay stable across hosts and
// versions so a replayed continuation dedupes against the one already sent.
const NAMESPACE_BYTES = Buffer.from("3f0c8a52-6d1e-4b7a-9e24-5c81d0f7a6b3".replaceAll("-", ""), "hex");

/** RFC 4122 UUIDv5 over `rex-pack:v1:${jobId}:${sourceTurn}:${cause}:${discriminator}`. */
export function deterministicContinuationId(
  jobId: string,
  sourceTurn: number,
  cause: ContinuationCause,
  discriminator: string,
) {
  const name = `rex-pack:v1:${jobId}:${sourceTurn}:${cause}:${discriminator}`;
  const bytes = createHash("sha1").update(NAMESPACE_BYTES).update(name, "utf8").digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Providers whose runtimes support in-host wait and retry; the others are held for inspection. */
export const supportsAutoRetry = (provider: string): boolean => provider === "claude" || provider === "codex";

/** Only retryable overload and transport failures get transient backoff. */
export const isRetryableTransient = (failure: Failure | null | undefined): boolean =>
  failure?.retryable === true && (failure.class === "overloaded" || failure.class === "transport");

/** The delay before backoff attempt `attempt` (1-based), or null once attempts or the budget run out. */
export function nextBackoffDelay(
  attempt: number,
  elapsedMs: number,
  schedule: readonly number[] = BACKOFF_SCHEDULE_MS,
  budgetMs: number = BACKOFF_BUDGET_MS,
): number | null {
  const delay = Number.isInteger(attempt) && attempt >= 1 ? schedule[attempt - 1] : undefined;
  return delay === undefined || elapsedMs + delay > budgetMs ? null : delay;
}

/** `rootTurn`'s continuation chain in log order: turns naming it as root, or (older logs) retries of a member. */
export function chainForRootTurn(events: readonly LogEvent[], rootTurn: number): number[] {
  const chain = [rootTurn];
  for (const event of events) {
    if (event.type !== "turn.accepted" || chain.includes(event.turn)) continue;
    const linked = (event.by === "retry" || event.by === "resume") && chain.includes(event.sourceTurn ?? Number.NaN);
    if (event.rootTurn !== undefined ? event.rootTurn === rootTurn : linked) chain.push(event.turn);
  }
  return chain;
}

export type NativeEvent = Extract<SessionEvent, { nativeTurnId: string }>;
export type TurnBy = "cli" | "pane" | "retry" | "resume";

export interface ActiveTurn {
  turn: number;
  sentAt: number;
  commandId: string;
  nativeId?: string;
  confirmed: boolean;
  dispatched: boolean;
  model: string | null;
  early: NativeEvent[];
  interruptPending: boolean;
  interrupting: boolean;
  by: TurnBy;
  rootTurn: number;
  lastActivityAt: number;
  continuation?: Continuation;
}

/** A turn the host starts by itself to continue `sourceTurn`; never sent past `deadlineMs`. */
export interface Continuation {
  rootTurn: number;
  sourceTurn: number;
  continuationId: string;
  reason: "usage_limit" | "backoff" | "interruption";
  sourceSentAt: number;
  deadlineMs: number;
  failure: Failure;
}

export interface WaitState extends Omit<Continuation, "sourceTurn" | "sourceSentAt" | "reason"> {
  turn: number;
  sentAt: number;
  model: string | null;
  reason: "usage_limit" | "backoff";
  resetAt: string;
  resetAtMs: number;
  attempt: number;
  confirmed: boolean;
  accountFingerprint: string | null | undefined;
  effectiveModel: string | null | undefined;
  timer?: NodeJS.Timeout;
  tick?: NodeJS.Timeout;
  settled: boolean;
}

export const waitingRefusal = (w: Pick<WaitState, "turn" | "reason" | "resetAt">) =>
  w.reason === "usage_limit"
    ? `turn ${w.turn} is waiting for the usage limit to reset at ${w.resetAt} and then continues by itself; cancel the job to stop it`
    : `turn ${w.turn} is retrying after a transient failure; send again once it ends`;
type WaitPlan = Pick<WaitState, "reason" | "resetAtMs" | "attempt" | "continuationId" | "deadlineMs">;

export interface Ended {
  status: "completed" | "failed" | "interrupted";
  failure?: Failure | undefined;
  speed?: string | null;
  speedNote?: string | null;
  interruptionReason?: InterruptionReason;
  held?: true;
}

export type Check = "superseded" | "stopped" | "report" | "defer" | { refuse: string };

/** What the retry machinery needs from the host loop. */
export interface RetryHost {
  readonly spec: HostSpec;
  readonly log: EventLog;
  readonly stopping: boolean;
  readonly exited: boolean;
  readonly session: ProviderSession | undefined;
  readonly nextTurn: number;
  readonly account: string | null | undefined;
  readonly runModel: string | null | undefined;
  active: ActiveTurn | null;
  stopRequested(): boolean;
  parentStopRequested(): boolean;
  superseded(): boolean;
  freshReport(sentAt: number): boolean;
  hasRequests(filter: { turn?: number; blocking?: true }): boolean;
  finishTurn(turn: Pick<ActiveTurn, "turn" | "sentAt" | "model">, ended: Ended, opts?: { since?: number }): void;
  endTurn(turn: ActiveTurn, ended: Ended, by: "turn_end"): void;
  accept(text: string, commandId: string, by: TurnBy, continuation: Continuation): unknown;
  show(event: LogEvent): void;
  refresh(): void;
  shutdown(): Promise<void>;
}

export interface RetryOptions {
  backoffScheduleMs?: readonly number[];
  backoffBudgetMs?: number;
  quietProbeMs?: number;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** INVARIANT: a failed turn is settled by one synced turn.waiting, and its continuation is sent at most once. */
export class Retry {
  waiting: WaitState | null = null;
  private readonly roots = new Map<number, { first: number; backoffs: number; usage: number; lastReset?: number }>();
  private readonly host: RetryHost;
  private readonly options: RetryOptions;
  private readonly probeTimer: NodeJS.Timeout;
  private probing = false;

  constructor(host: RetryHost, options: RetryOptions) {
    this.host = host;
    this.options = options;
    const every = Math.max(25, Math.min(30_000, Math.floor((options.quietProbeMs ?? QUIET_PROBE_MS) / 4)));
    this.probeTimer = setInterval(() => void this.probe(), every).unref();
  }

  /** Whether a failed turn waits to be continued, or the failure it ends with once retries ran out. */
  decide(turn: ActiveTurn, failure: Failure): { wait?: WaitPlan; failure?: Failure } {
    const { host } = this;
    const usage = failure.class === "usage_limit";
    if (!failure.retryable || (!usage && !isRetryableTransient(failure))) return {};
    if (turn.interrupting || turn.interruptPending || !supportsAutoRetry(host.spec.provider)) return {};
    if (host.session?.isUsable?.() === false || host.stopping || host.exited) return {};
    if (host.stopRequested() || host.superseded() || (turn.dispatched && !turn.confirmed)) return {};
    if (host.freshReport(turn.sentAt)) return {};
    const now = Date.now();
    const root = this.roots.get(turn.rootTurn) ?? { first: now, backoffs: 0, usage: 0 };
    const seen = (id: string) => host.log.seenContinuationIds.has(id);
    if (usage) {
      if (!host.spec.retry.usageLimits || !failure.resetAt || !host.account || !host.runModel) return {};
      const window = host.session?.verifyIdentity ? validateResetWindow(failure.resetAt, now) : undefined;
      if (!window?.ok || (root.lastReset !== undefined && window.resetAtMs <= root.lastReset)) return {};
      const id = deterministicContinuationId(
        host.spec.jobId,
        turn.rootTurn,
        "usage_limit",
        new Date(window.resetAtMs).toISOString(),
      );
      if (seen(id)) return {};
      this.roots.set(turn.rootTurn, { ...root, usage: root.usage + 1, lastReset: window.resetAtMs });
      const deadlineMs = window.resetAtMs + OVERDUE_RESET_CAP_MS;
      return {
        wait: {
          reason: "usage_limit",
          resetAtMs: window.resetAtMs,
          attempt: root.usage + 1,
          continuationId: id,
          deadlineMs,
        },
      };
    }
    const attempt = root.backoffs + 1;
    const budget = this.options.backoffBudgetMs ?? BACKOFF_BUDGET_MS;
    const delay = nextBackoffDelay(attempt, now - root.first, this.options.backoffScheduleMs, budget);
    if (delay === null) {
      if (root.backoffs === 0) return {};
      const retries = root.backoffs === 1 ? "1 automatic retry" : `${root.backoffs} automatic retries`;
      return { failure: { ...failure, message: `${failure.message} (gave up after ${retries})` } };
    }
    const continuationId = deterministicContinuationId(host.spec.jobId, turn.turn, "backoff", String(attempt));
    if (seen(continuationId)) return {};
    this.roots.set(turn.rootTurn, { ...root, backoffs: attempt });
    return {
      wait: { reason: "backoff", resetAtMs: now + delay, attempt, continuationId, deadlineMs: root.first + budget },
    };
  }

  /** Settle the failed turn with one synced turn.waiting and keep the host alive until it can continue. */
  enter(turn: ActiveTurn, failure: Failure, plan: WaitPlan): void {
    const resetAt = new Date(plan.resetAtMs).toISOString();
    const { rootTurn, attempt, continuationId } = { ...turn, ...plan };
    const event = this.host.log.append(
      {
        type: "turn.waiting",
        turn: turn.turn,
        rootTurn,
        reason: plan.reason,
        resetAt,
        attempt,
        continuationId,
        failure,
      },
      { sync: true },
    );
    this.host.active = null;
    const { account, runModel } = this.host;
    const base = { turn: turn.turn, rootTurn, sentAt: turn.sentAt, model: turn.model, resetAt, failure };
    this.start(
      {
        ...plan,
        ...base,
        confirmed: turn.confirmed,
        accountFingerprint: account,
        effectiveModel: runModel,
        settled: false,
      },
      event,
    );
  }

  /** Restore the usage-limit wait an earlier epoch logged for `saved.turn`, as a resumed host. */
  restore(saved: Extract<LogEvent, { type: "turn.waiting" }>, wait: Omit<WaitState, "settled" | "reason">): void {
    this.roots.set(saved.rootTurn, { first: Date.now(), backoffs: 0, usage: saved.attempt, lastReset: wait.resetAtMs });
    this.start({ ...wait, reason: "usage_limit", settled: false }, saved);
  }

  private start(w: WaitState, event: LogEvent): void {
    this.waiting = w;
    this.host.show(event);
    w.tick = setInterval(() => {
      if (this.waiting === w) this.host.refresh();
    }, 1000).unref();
    this.host.refresh();
    this.arm(w);
  }

  // Short steps, so a machine that slept past the reset wakes promptly once it is awake again.
  private arm(w: WaitState): void {
    if (w.settled || this.waiting !== w) return;
    const remaining = w.resetAtMs - Date.now();
    if (remaining <= 0) void this.wake(w);
    else w.timer = setTimeout(() => this.arm(w), Math.min(remaining, 30_000));
  }

  clear(w: WaitState | null = this.waiting): void {
    if (!w) return;
    w.settled = true;
    clearTimeout(w.timer);
    clearInterval(w.tick);
    if (this.waiting === w) this.waiting = null;
  }

  /** End a waiting turn without continuing it. "completed" means the worker's fresh report stands. */
  end(w: WaitState, status: Ended["status"], failure?: Failure): void {
    if (w.settled) return;
    this.clear(w);
    this.host.finishTurn(w, { status, failure });
  }

  /** What still stands between a continuation and the provider write, or null when it may be sent. */
  check(c: Pick<Continuation, "reason" | "sourceSentAt" | "deadlineMs">): Check | null {
    const { host } = this;
    if (host.superseded()) return "superseded";
    if (host.stopRequested() || host.parentStopRequested()) return "stopped";
    if (Date.now() > c.deadlineMs) {
      return c.reason === "usage_limit"
        ? { refuse: "the usage limit reset is more than 24 hours overdue" }
        : { refuse: "the automatic retry budget ran out before it could be sent" };
    }
    if (host.freshReport(c.sourceSentAt)) return "report";
    if (host.hasRequests({ blocking: true })) return "defer";
    const usable = host.session && !host.exited && host.session.isUsable?.() !== false;
    return usable ? null : { refuse: "the provider session is no longer usable" };
  }

  /** Act on a failed check during a wake; true when the wakeup stops here. */
  private stops(w: WaitState, check: Check | null): boolean {
    if (check === "superseded") {
      this.clear(w);
      void this.host.shutdown();
    } else if (check === "stopped") this.end(w, "interrupted", transportFailure(STOPPED));
    else if (check === "report") this.end(w, "completed");
    else if (check === "defer") w.timer = setTimeout(() => void this.wake(w), 1000);
    else if (check) this.refuse(w, check.refuse);
    return check !== null;
  }

  private refuse(w: WaitState, why: string): void {
    this.end(w, "failed", { ...w.failure, message: `${w.failure.message}; not continued: ${why}` });
  }

  /** At the reset or after the backoff delay: check again that continuing is right, then start the continuation. */
  private async wake(w: WaitState): Promise<void> {
    const { host } = this;
    if (w.settled || this.waiting !== w || host.stopping) return;
    const c = { reason: w.reason, sourceSentAt: w.sentAt, deadlineMs: w.deadlineMs };
    try {
      if (this.stops(w, this.check(c))) return;
      if (host.nextTurn > w.turn) return this.refuse(w, "a newer turn started");
      if (host.log.seenContinuationIds.has(w.continuationId))
        return this.refuse(w, "this continuation was already sent");
      if (w.reason === "usage_limit") {
        const why = await this.verify(w);
        if (w.settled || this.waiting !== w || host.stopping) return;
        if (why) return this.refuse(w, why);
        if (this.stops(w, this.check(c))) return;
        if (host.nextTurn > w.turn) return this.refuse(w, "a newer turn started");
      }
      const text = w.confirmed ? CONTINUE_NUDGE : readTurnInput(host.spec.hostDir, w.turn);
      if (text === null) return this.refuse(w, "its input was not saved");
      const { rootTurn, continuationId, reason, deadlineMs, failure } = w;
      const continuation = {
        rootTurn,
        sourceTurn: w.turn,
        continuationId,
        reason,
        sourceSentAt: w.sentAt,
        deadlineMs,
        failure,
      };
      host.accept(text, continuationId, "retry", continuation);
      this.clear(w);
    } catch (error) {
      try {
        this.refuse(w, message(error));
      } catch {
        this.clear(w);
        void host.shutdown();
      }
    }
  }

  /** SAFETY: why a usage-limit continuation must not run: another account or model, or one that can't be confirmed. */
  private async verify(w: WaitState): Promise<string | null> {
    const provider = this.host.session;
    if (!provider?.verifyIdentity) return "the provider can't confirm its account and model";
    if (!w.accountFingerprint || !w.effectiveModel) return "the account or model the turn ran with is unknown";
    let current: { accountFingerprint: string | null; effectiveModel: string | null };
    try {
      current = await within(() => provider.verifyIdentity!(), 15_000, "provider identity check timed out");
    } catch (error) {
      return `could not confirm the provider account and model (${message(error)})`;
    }
    if (!current.accountFingerprint) return "could not confirm the provider account";
    if (current.accountFingerprint !== w.accountFingerprint)
      return "the provider is no longer signed in to the same account";
    if (!current.effectiveModel) return "could not confirm the provider model";
    return current.effectiveModel !== w.effectiveModel ? `the provider no longer runs ${w.effectiveModel}` : null;
  }

  /** Ask the provider about a turn silent for quietProbeMs. Never sends input. */
  private async probe(): Promise<void> {
    const { host } = this;
    const turn = host.active;
    const provider = host.session;
    if (this.probing || !turn || !provider?.probeTurn || turn.nativeId === undefined || host.stopping || host.exited)
      return;
    const quietMs = Date.now() - turn.lastActivityAt;
    if (host.hasRequests({ turn: turn.turn }) || quietMs < (this.options.quietProbeMs ?? QUIET_PROBE_MS)) return;
    const nativeTurnId = turn.nativeId;
    this.probing = true;
    const result = await within(() => provider.probeTurn!(nativeTurnId), 30_000, "provider probe timed out")
      .catch((error: unknown) => ({ state: "unknown" as const, detail: message(error), failure: undefined }))
      .finally(() => {
        this.probing = false;
      });
    if (host.active !== turn || host.stopping || host.exited || host.hasRequests({ turn: turn.turn })) return;
    turn.lastActivityAt = Date.now();
    try {
      const { state, detail } = result;
      host.show(host.log.append({ type: "turn.probed", turn: turn.turn, quietMs: Math.round(quietMs), state, detail }));
      if (state !== "failed") return;
      const failure = result.failure ?? {
        class: "provider",
        message: detail || "the provider reports the turn failed",
        code: null,
        retryable: false,
      };
      host.endTurn(turn, { status: "failed", failure }, "turn_end");
    } catch {
      void host.shutdown();
    }
  }

  dispose(): void {
    clearInterval(this.probeTimer);
    this.clear();
  }
}
