// Decides whether an interrupted job may be resumed, and how. evaluateResume is pure: callers gather
// the job row, event log, stop record, and report freshness, and act on the decision it returns.
// The auto-resume reservation helpers are the only I/O here.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Job } from "../store.ts";
import type { LogEvent } from "../protocol/host.ts";
import { hostLockKey, takeLockSync, writeFileAtomic, type StopIntent } from "./hoststate.ts";
import { validateResetWindow } from "../protocol/common.ts";
import { chainForRootTurn, deterministicContinuationId, supportsAutoRetry } from "./retry.ts";

/** At most this many automatic resumes per job in any AUTO_RESUME_WINDOW_MS. Manual resumes don't count. */
export const AUTO_RESUME_CAP = 3;
export const AUTO_RESUME_WINDOW_MS = 5 * 60 * 1_000;

export const RESUME_NUDGE =
  "The previous run was interrupted before finishing. Inspect the workspace and any partial changes before repeating anything, then finish and write your report.";

// ---------------------------------------------------------------------------------------------
// Automatic resume reservations
// ---------------------------------------------------------------------------------------------

export function autoResumesPath(hostDir: string): string {
  return join(hostDir, "auto-resumes.json");
}

// A row in the state folder's locks.sqlite, outside the host folder.
const autoResumesLock = (hostDir: string) => hostLockKey(hostDir, "auto-resumes.lock");

/** The recorded reservations, or null when the file exists but can't be read as a list of timestamps. */
function readReservations(hostDir: string): number[] | null {
  let text: string;
  try {
    text = readFileSync(autoResumesPath(hostDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return null;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return null;
    const times: number[] = [];
    for (const entry of parsed) {
      if (typeof entry !== "string") return null;
      const ms = Date.parse(entry);
      if (!Number.isFinite(ms)) return null;
      times.push(ms);
    }
    return times;
  } catch {
    return null;
  }
}

const inWindow = (ms: number, nowMs: number): boolean => ms >= nowMs - AUTO_RESUME_WINDOW_MS;

/**
 * How many automatic resumes were reserved in `[nowMs - AUTO_RESUME_WINDOW_MS, ∞)`. Entries ahead
 * of `nowMs` (a clock skew or another process reserving while this caller waited for the lock)
 * still count. A damaged reservation file counts as the cap, so it can never let extra resumes through.
 */
export function recentAutoResumeCount(hostDir: string, nowMs: number = Date.now()): number {
  const times = readReservations(hostDir);
  if (times === null) return AUTO_RESUME_CAP;
  return times.filter((ms) => inWindow(ms, nowMs)).length;
}

/**
 * Reserve one automatic resume, durably, before the replacement host is opened. Refused (and
 * nothing written) once the window already holds AUTO_RESUME_CAP reservations. A reservation whose
 * resume then fails still counts. Manual `rex-pack resume` never calls this.
 */
export function reserveAutoResume(hostDir: string, nowMs?: number): { allowed: boolean; count: number } {
  mkdirSync(hostDir, { recursive: true, mode: 0o700 });
  // Two reservers must not both read a count under the cap and both write.
  const release = takeLockSync(autoResumesLock(hostDir));
  try {
    const at = nowMs ?? Date.now();
    const count = recentAutoResumeCount(hostDir, at);
    if (count >= AUTO_RESUME_CAP) return { allowed: false, count };
    // Keep the file bounded: drop entries that fell out of the window. Entries ahead of `at` (a
    // clock that moved back or a concurrent reserver) are kept and counted.
    const kept = (readReservations(hostDir) ?? []).filter((ms) => ms >= at - AUTO_RESUME_WINDOW_MS);
    kept.push(at);
    kept.sort((a, b) => a - b);
    writeFileAtomic(autoResumesPath(hostDir), JSON.stringify(kept.map((ms) => new Date(ms).toISOString())) + "\n", 0o600);
    return { allowed: true, count: count + 1 };
  } finally {
    release();
  }
}

// ---------------------------------------------------------------------------------------------
// Guard rails
// ---------------------------------------------------------------------------------------------

export interface ResumeEvalInput {
  job: Job;
  /** The job's whole host event log, every epoch, in order. Empty for pane jobs. */
  events: readonly LogEvent[];
  /** The job's private stop record (readStopIntent). */
  stopIntent: StopIntent | null;
  /** The parent job (when there is one) has a stop record or was cancelled. */
  parentStopped: boolean;
  /** The worker wrote result.md after the source turn was accepted. */
  reportFresh: boolean;
  nowMs: number;
  mode: "auto" | "manual";
  /** recentAutoResumeCount for the job. Only consulted in "auto" mode. */
  recentAutoResumes: number;
  /** The pane vanished with no stop record and no recorded host or provider crash. */
  paneGoneWithoutCrash?: boolean;
  /** The dead epoch's provider process group could not be confirmed gone. */
  providerExitUnconfirmed?: boolean;
  /** A steer was in flight, or ended with an unknown outcome, when the host died. */
  unresolvedSteer?: boolean;
  /** The dead epoch opened an approval or question whose decision never reached the provider. */
  undeliveredRequest?: boolean;
  /**
   * The turn a pinned caller follows. Its continuation chain's newest turn is the source; a newer
   * turn outside that chain (someone else's follow-up) is never resumed for this caller.
   */
  sourceTurn?: number;
  /** For pane jobs: whether the job folder holds a saved screen.txt to point a person at. */
  screenSaved?: boolean;
}

export type DeliveryState = "not_dispatched" | "uncertain_dispatch" | "confirmed";

export type ResumeDecision =
  | { action: "keep_stopped"; reason: string }
  | { action: "collect_report"; sourceTurn: number }
  | { action: "none"; reason: string }
  | { action: "hold"; reason: string }
  | { action: "cap_reached"; reason: string; count: number }
  | {
    action: "restore_wait";
    sourceTurn: number;
    rootTurn: number;
    resetAt: string;
    nativeSessionId: string;
    accountFingerprint: string | null;
    effectiveModel: string | null;
    continuationId: string;
  }
  | {
    action: "resume";
    sourceTurn: number;
    rootTurn: number;
    delivery: DeliveryState;
    nativeSessionId: string;
    nativeTurnId: string | null;
    commandId: string;
    accountFingerprint: string | null;
    effectiveModel: string | null;
    continuationId: string;
  };

type Accepted = Extract<LogEvent, { type: "turn.accepted" }>;
type Ended = Extract<LogEvent, { type: "turn.ended" }>;
type Waiting = Extract<LogEvent, { type: "turn.waiting" }>;

// Interruptions that came from the host or provider going away, not from a person. A turn.ended
// "interrupted" without one of these (a CLI or pane interrupt) is the user's choice and is not resumed.
const CRASH_INTERRUPTIONS = new Set(["host_stopped", "provider_exited", "machine_restarted", "pane_closed"]);

/** The latest accepted turn: the one a crash could have left unfinished. */
function latestAccepted(events: readonly LogEvent[]): { accepted: Accepted; index: number } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event?.type === "turn.accepted") return { accepted: event, index: i };
  }
  return null;
}

/** The accepted turn `turn`, with its index in the log. */
function acceptedTurn(events: readonly LogEvent[], turn: number): { accepted: Accepted; index: number } | null {
  const index = events.findIndex((event) => event.type === "turn.accepted" && event.turn === turn);
  const accepted = events[index];
  return accepted?.type === "turn.accepted" ? { accepted, index } : null;
}

/** The newest turn of `pinned`'s continuation chain: retries and resumes the host started for it. */
function chainHead(events: readonly LogEvent[], pinned: number): number {
  const accepted = acceptedTurn(events, pinned)?.accepted;
  return Math.max(pinned, ...chainForRootTurn(events, accepted?.rootTurn ?? pinned));
}

/** The root of `accepted`'s continuation chain. Older events without rootTurn follow sourceTurn links. */
function rootOf(events: readonly LogEvent[], accepted: Accepted): number {
  if (accepted.rootTurn !== undefined) return accepted.rootTurn;
  const byTurn = new Map<number, Accepted>();
  for (const event of events) if (event.type === "turn.accepted") byTurn.set(event.turn, event);
  let current = accepted;
  const seen = new Set<number>();
  while ((current.by === "retry" || current.by === "resume") && current.sourceTurn !== undefined && !seen.has(current.turn)) {
    seen.add(current.turn);
    const source = byTurn.get(current.sourceTurn);
    if (!source) return current.sourceTurn;
    if (source.rootTurn !== undefined) return source.rootTurn;
    current = source;
  }
  return current.turn;
}

/** The protocol version of the epoch that accepted the event at `index`. No host.started means protocol 1. */
function protocolAt(events: readonly LogEvent[], index: number): number {
  for (let i = index; i >= 0; i--) {
    const event = events[i];
    if (event?.type === "host.started") return event.protocolVersion;
  }
  return 1;
}

/**
 * The latest non-null session identity the log recorded up to `end` (exclusive). The model is the
 * latest one the provider reported for the session or the source turn: at readiness, in a later
 * identification, or as a model change (a reroute) during the turn. A turn's requested settings
 * (turn.started's effective model, which may be an alias) count only when nothing else reported one.
 */
function sessionIdentity(events: readonly LogEvent[], end = events.length): {
  nativeSessionId: string | null; accountFingerprint: string | null; effectiveModel: string | null;
} {
  let nativeSessionId: string | null = null;
  let accountFingerprint: string | null = null;
  let reported: string | null = null;
  let requested: string | null = null;
  for (const event of events.slice(0, end)) {
    if (event.type === "model") {
      if (event.model) reported = event.model;
    } else if (event.type === "turn.started") {
      const model = event.effective.model;
      if (typeof model === "string" && model) requested = model;
    } else if (event.type === "session.ready" || event.type === "session.identified") {
      if (event.nativeSessionId) nativeSessionId = event.nativeSessionId;
      if (event.accountFingerprint) accountFingerprint = event.accountFingerprint;
      if (event.effectiveModel) reported = event.effectiveModel;
    }
  }
  return { nativeSessionId, accountFingerprint, effectiveModel: reported ?? requested };
}

function deliveryOf(events: readonly LogEvent[], turn: number): { delivery: DeliveryState; nativeTurnId: string | null } {
  let dispatched = false;
  let confirmedId: string | null = null;
  let startedId: string | null = null;
  for (const event of events) {
    if (event.type === "turn.dispatching" && event.turn === turn) dispatched = true;
    else if (event.type === "turn.confirmed" && event.turn === turn) confirmedId = event.nativeTurnId;
    else if (event.type === "turn.started" && event.turn === turn) startedId = event.nativeTurnId;
  }
  const nativeTurnId = confirmedId ?? startedId;
  if (confirmedId !== null) return { delivery: "confirmed", nativeTurnId };
  return { delivery: dispatched ? "uncertain_dispatch" : "not_dispatched", nativeTurnId };
}

/** Whether a turn carrying `continuationId` was already handed to the provider. */
function continuationDispatched(events: readonly LogEvent[], continuationId: string): boolean {
  const turns = new Set<number>();
  for (const event of events) {
    if (event.type === "turn.accepted" && event.continuationId === continuationId) turns.add(event.turn);
  }
  return events.some((event) => event.type === "turn.dispatching" && turns.has(event.turn));
}

const interruptionReasonOf = (ended: Ended): string | undefined => {
  const reason = (ended as { interruptionReason?: unknown }).interruptionReason;
  return typeof reason === "string" ? reason : undefined;
};

function agyHoldReason(job: Job, screenSaved: boolean): string {
  const files = screenSaved ? "screen.txt and result.md in the job folder" : "the job folder";
  return job.provider === "agy"
    ? `agy runs in pane mode, which rex-pack can't resume. Inspect ${files}, or run \`agy --resume <id>\` yourself; rex-pack doesn't record a verified agy conversation ID in pane mode`
    : `${job.provider} runs in pane mode, which rex-pack can't resume; inspect the pane output and ${screenSaved ? "screen.txt and " : ""}result.md`;
}

/**
 * Apply every resume guard rail, in priority order, and say what to do with an interrupted job.
 * The same rules serve automatic recovery and `rex-pack resume`; only the auto cap and the
 * ambiguous-pane rule differ by `mode`. A stopped job is never resumed, in either mode.
 */
export function evaluateResume(input: ResumeEvalInput): ResumeDecision {
  const { job, events, nowMs, mode } = input;

  // 1. A stop is final.
  if (input.stopIntent !== null || job.cancel_requested_at !== null || input.parentStopped) {
    const reason = input.stopIntent !== null || job.cancel_requested_at !== null
      ? "the job was stopped on request"
      : "the parent job was stopped";
    return { action: "keep_stopped", reason };
  }

  // A pinned caller's source is its own chain's newest turn; anyone else's is the log's newest turn.
  const newest = latestAccepted(events);
  const latest = input.sourceTurn === undefined ? newest : acceptedTurn(events, chainHead(events, input.sourceTurn));

  // Pane jobs have no host event log; their row is all there is.
  if (job.transport === "pane") {
    const sourceTurn = job.turn ?? 1;
    if (input.reportFresh) return { action: "collect_report", sourceTurn };
    if (job.status === "done") return { action: "none", reason: "the turn already finished" };
    return { action: "hold", reason: agyHoldReason(job, input.screenSaved === true) };
  }

  // A newer turn outside the pinned chain moved the conversation on: it is not this caller's to
  // resume, and a fresh report may be that turn's.
  if (latest && newest && newest.accepted.turn > latest.accepted.turn) {
    return { action: "none", reason: `turn ${newest.accepted.turn} was accepted after turn ${latest.accepted.turn}; it is not this caller's turn to resume` };
  }

  // 2. The worker already finished the work.
  if (input.reportFresh) {
    const sourceTurn = latest?.accepted.turn ?? job.turn;
    if (sourceTurn !== null) return { action: "collect_report", sourceTurn };
  }

  // 3. Something must be left unfinished.
  if (!latest) {
    return { action: "none", reason: input.sourceTurn === undefined ? "no turn was ever accepted" : `turn ${input.sourceTurn} was never accepted` };
  }
  const { accepted, index } = latest;
  const sourceTurn = accepted.turn;
  const ended = events.findLast((event): event is Ended => event.type === "turn.ended" && event.turn === sourceTurn);
  if (ended) {
    if (ended.status === "completed") return { action: "none", reason: `turn ${sourceTurn} already completed` };
    if (ended.status === "failed") return { action: "none", reason: `turn ${sourceTurn} failed; resuming would not change that` };
    const why = interruptionReasonOf(ended);
    if (why === undefined || !CRASH_INTERRUPTIONS.has(why)) {
      return { action: "none", reason: `turn ${sourceTurn} was interrupted on request` };
    }
  }

  // 4–5. Only structured providers with resume support.
  if (!supportsAutoRetry(job.provider)) {
    return { action: "hold", reason: `${job.provider} can't be resumed automatically yet; held for inspection` };
  }

  // 6. Hosts from before protocol 2 never recorded whether dispatch began.
  if (protocolAt(events, index) < 2) {
    return { action: "hold", reason: "legacy protocol-1 host cannot be safely resumed automatically" };
  }

  // 7. A steer or send whose outcome is unknown could be repeated.
  if (input.unresolvedSteer === true || job.pending_command_id !== null) {
    return { action: "hold", reason: "unresolved send/steer outcome" };
  }

  // 8. An approval or question the provider may still be waiting on.
  if (input.undeliveredRequest === true) {
    return { action: "hold", reason: "pending or undelivered approval/question callback" };
  }

  // 9. The old provider could still be working in the same folder.
  if (input.providerExitUnconfirmed === true) {
    return { action: "hold", reason: "previous provider process group could not be confirmed exited" };
  }

  // 10. A pane that vanished without a crash record may have been closed on purpose.
  if (mode === "auto" && input.paneGoneWithoutCrash === true) {
    return {
      action: "hold",
      reason: "pane disappeared without confirmed crash evidence; run rex-pack resume manually if appropriate",
    };
  }

  // 11. Resuming needs the same native session, verified against the same account, on the model the
  // source turn last ran on.
  const nextTurn = events.findIndex((event, i) => i > index && event.type === "turn.accepted");
  const identity = sessionIdentity(events, nextTurn < 0 ? events.length : nextTurn);
  const nativeSessionId = identity.nativeSessionId ?? job.native_session_id;
  if (!nativeSessionId) return { action: "hold", reason: "no native session ID was recorded, so the conversation can't be resumed" };
  if (!identity.accountFingerprint) {
    return { action: "hold", reason: "the provider account was never verified, so a resume could run as a different account" };
  }
  const { accountFingerprint, effectiveModel } = identity;
  const rootTurn = rootOf(events, accepted);
  const capReached = mode === "auto" && input.recentAutoResumes >= AUTO_RESUME_CAP;
  const capDecision = (): ResumeDecision => ({
    action: "cap_reached",
    reason: `${input.recentAutoResumes} automatic resumes in the last ${AUTO_RESUME_WINDOW_MS / 60_000} minutes; run rex-pack resume manually if appropriate`,
    count: input.recentAutoResumes,
  });

  // 12. The dead host was waiting out a usage limit: wait on in the new host.
  if (!ended) {
    const waiting = events.findLast((event): event is Waiting => event.type === "turn.waiting" && event.turn === sourceTurn);
    const window = waiting?.reason === "usage_limit" ? validateResetWindow(waiting.resetAt, nowMs) : null;
    // A reset long overdue is not waited on, and not resumed as an ordinary interruption either.
    if (window && !window.ok && window.reason === "overdue") {
      return { action: "hold", reason: "usage-limit reset is more than 24h overdue" };
    }
    if (waiting && window?.ok) {
      if (capReached) return capDecision();
      return {
        action: "restore_wait",
        sourceTurn,
        rootTurn: waiting.rootTurn,
        resetAt: waiting.resetAt,
        nativeSessionId,
        accountFingerprint,
        effectiveModel,
        continuationId: waiting.continuationId,
      };
    }
  }

  // 13. Automatic resumes are capped.
  if (capReached) return capDecision();

  // 14. How far the source turn got.
  const { delivery, nativeTurnId } = deliveryOf(events, sourceTurn);

  // 15. One interruption continuation per source turn.
  const continuationId = deterministicContinuationId(job.id, rootTurn, "interruption", String(sourceTurn));
  if (continuationDispatched(events, continuationId)) return { action: "hold", reason: "continuation already dispatched" };

  return {
    action: "resume",
    sourceTurn,
    rootTurn,
    delivery,
    nativeSessionId,
    nativeTurnId,
    commandId: accepted.commandId,
    accountFingerprint,
    effectiveModel,
    continuationId,
  };
}
