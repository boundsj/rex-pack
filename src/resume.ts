// Decides whether an interrupted job may be resumed. evaluateResume is pure; the auto-resume
// reservation helpers are the only I/O here.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chainForRootTurn, deterministicContinuationId, supportsAutoRetry } from "./host/retry.ts";
import type { StopIntent } from "./host/state.ts";
import { validateResetWindow } from "./protocol/common.ts";
import type { LogEvent } from "./protocol/host.ts";
import type { Job } from "./store.ts";
import { writeFileAtomic } from "./sys/fs.ts";
import { hostLockKey, takeLockSync } from "./sys/locks.ts";

/** At most this many automatic resumes per job in any AUTO_RESUME_WINDOW_MS. Manual resumes don't count. */
export const AUTO_RESUME_CAP = 3;
export const AUTO_RESUME_WINDOW_MS = 5 * 60 * 1_000;

export const autoResumesPath = (hostDir: string): string => join(hostDir, "auto-resumes.json");

/** The recorded reservations, or null when the file exists but isn't a list of timestamps. */
function readReservations(hostDir: string): number[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(autoResumesPath(hostDir), "utf8"));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
  if (!Array.isArray(parsed)) return null;
  const times = parsed.map((entry) => (typeof entry === "string" ? Date.parse(entry) : Number.NaN));
  return times.every(Number.isFinite) ? times : null;
}

// INVARIANT: entries ahead of nowMs (clock skew, a concurrent reserver) still count, and a damaged
// reservation file counts as the cap, so it can never let extra resumes through.
const inWindow = (times: number[] | null, nowMs: number) => times?.filter((ms) => ms >= nowMs - AUTO_RESUME_WINDOW_MS);

export function recentAutoResumeCount(hostDir: string, nowMs = Date.now()): number {
  return inWindow(readReservations(hostDir), nowMs)?.length ?? AUTO_RESUME_CAP;
}

/** Durably reserve one automatic resume before the replacement host opens; refused at the cap. */
export function reserveAutoResume(hostDir: string, nowMs?: number): { allowed: boolean; count: number } {
  mkdirSync(hostDir, { recursive: true, mode: 0o700 });
  const release = takeLockSync(hostLockKey(hostDir, "auto-resumes.lock"));
  try {
    const at = nowMs ?? Date.now();
    const kept = inWindow(readReservations(hostDir), at);
    if (!kept || kept.length >= AUTO_RESUME_CAP) return { allowed: false, count: kept?.length ?? AUTO_RESUME_CAP };
    kept.push(at);
    kept.sort((a, b) => a - b);
    const text = JSON.stringify(kept.map((ms) => new Date(ms).toISOString()));
    writeFileAtomic(autoResumesPath(hostDir), `${text}\n`, 0o600);
    return { allowed: true, count: kept.length };
  } finally {
    release();
  }
}

export interface ResumeEvalInput {
  job: Job;
  events: readonly LogEvent[];
  stopIntent: StopIntent | null;
  parentStopped: boolean;
  reportFresh: boolean;
  nowMs: number;
  mode: "auto" | "manual";
  recentAutoResumes: number;
  paneGoneWithoutCrash?: boolean;
  providerExitUnconfirmed?: boolean;
  unresolvedSteer?: boolean;
  undeliveredRequest?: boolean;
  /** The turn a pinned caller follows; a newer turn outside its chain is never resumed for it. */
  sourceTurn?: number;
  screenSaved?: boolean;
}

export type DeliveryState = "not_dispatched" | "uncertain_dispatch" | "confirmed";

interface Continuation {
  sourceTurn: number;
  rootTurn: number;
  nativeSessionId: string;
  accountFingerprint: string | null;
  effectiveModel: string | null;
  continuationId: string;
}

export type ResumeDecision =
  | { action: "keep_stopped" | "none" | "hold"; reason: string }
  | { action: "collect_report"; sourceTurn: number }
  | { action: "cap_reached"; reason: string; count: number }
  | (Continuation & { action: "restore_wait"; resetAt: string })
  | (Continuation & { action: "resume"; delivery: DeliveryState; nativeTurnId: string | null; commandId: string });

type Accepted = Extract<LogEvent, { type: "turn.accepted" }>;
type Ended = Extract<LogEvent, { type: "turn.ended" }>;
type Waiting = Extract<LogEvent, { type: "turn.waiting" }>;
type Found = { accepted: Accepted; index: number } | null;

// Interruptions from the host or provider going away; any other interruption was a person's choice.
const CRASH_INTERRUPTIONS = new Set(["host_stopped", "provider_exited", "machine_restarted", "pane_closed"]);

function acceptedTurn(events: readonly LogEvent[], turn?: number): Found {
  const index =
    turn === undefined
      ? events.findLastIndex((e) => e.type === "turn.accepted")
      : events.findIndex((e) => e.type === "turn.accepted" && e.turn === turn);
  const accepted = events[index];
  return accepted?.type === "turn.accepted" ? { accepted, index } : null;
}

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
  while ((current.by === "retry" || current.by === "resume") && current.sourceTurn !== undefined) {
    if (seen.has(current.turn)) break;
    seen.add(current.turn);
    const source = byTurn.get(current.sourceTurn);
    if (!source) return current.sourceTurn;
    if (source.rootTurn !== undefined) return source.rootTurn;
    current = source;
  }
  return current.turn;
}

function protocolAt(events: readonly LogEvent[], index: number): number {
  const started = events.slice(0, index + 1).findLast((e) => e.type === "host.started");
  return started?.type === "host.started" ? started.protocolVersion : 1;
}

// INVARIANT: the model is the latest one the provider reported (readiness, identification, reroute);
// turn.started's requested model, possibly an alias, counts only when nothing was reported.
function sessionIdentity(events: readonly LogEvent[], end: number) {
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
      nativeSessionId = event.nativeSessionId || nativeSessionId;
      accountFingerprint = event.accountFingerprint || accountFingerprint;
      reported = event.effectiveModel || reported;
    }
  }
  return { nativeSessionId, accountFingerprint, effectiveModel: reported ?? requested };
}

function deliveryOf(events: readonly LogEvent[], turn: number) {
  let dispatched = false;
  let confirmedId: string | null = null;
  let startedId: string | null = null;
  for (const event of events) {
    if (event.type === "turn.dispatching" && event.turn === turn) dispatched = true;
    else if (event.type === "turn.confirmed" && event.turn === turn) confirmedId = event.nativeTurnId;
    else if (event.type === "turn.started" && event.turn === turn) startedId = event.nativeTurnId;
  }
  const delivery: DeliveryState =
    confirmedId !== null ? "confirmed" : dispatched ? "uncertain_dispatch" : "not_dispatched";
  return { delivery, nativeTurnId: confirmedId ?? startedId };
}

function continuationDispatched(events: readonly LogEvent[], continuationId: string): boolean {
  const turns = new Set<number>();
  for (const e of events) if (e.type === "turn.accepted" && e.continuationId === continuationId) turns.add(e.turn);
  return events.some((event) => event.type === "turn.dispatching" && turns.has(event.turn));
}

function paneHoldReason(job: Job, screenSaved: boolean): string {
  const files = screenSaved ? "screen.txt and result.md in the job folder" : "the job folder";
  return job.provider === "agy"
    ? `agy runs in pane mode, which rex-pack can't resume. Inspect ${files}, or run \`agy --resume <id>\` yourself; rex-pack doesn't record a verified agy conversation ID in pane mode`
    : `${job.provider} runs in pane mode, which rex-pack can't resume; inspect the pane output and ${screenSaved ? "screen.txt and " : ""}result.md`;
}

const hold = (reason: string): ResumeDecision => ({ action: "hold", reason });
const none = (reason: string): ResumeDecision => ({ action: "none", reason });
const capReason = (count: number) =>
  `${count} automatic resumes in the last ${AUTO_RESUME_WINDOW_MS / 60_000} minutes; run rex-pack resume manually if appropriate`;

/** Apply every resume guard rail in priority order. A stopped job is never resumed, in either mode. */
export function evaluateResume(input: ResumeEvalInput): ResumeDecision {
  const { job, events, nowMs, mode } = input;
  const onRequest = input.stopIntent !== null || job.cancel_requested_at !== null;
  const stopReason = onRequest ? "the job was stopped on request" : "the parent job was stopped";
  if (onRequest || input.parentStopped) return { action: "keep_stopped", reason: stopReason };
  const newest = acceptedTurn(events);
  const latest = input.sourceTurn === undefined ? newest : acceptedTurn(events, chainHead(events, input.sourceTurn));
  if (job.transport === "pane") {
    if (input.reportFresh) return { action: "collect_report", sourceTurn: job.turn ?? 1 };
    if (job.status === "done") return none("the turn already finished");
    return hold(paneHoldReason(job, input.screenSaved === true));
  }
  if (latest && newest && newest.accepted.turn > latest.accepted.turn) {
    const [n, l] = [newest.accepted.turn, latest.accepted.turn];
    return none(`turn ${n} was accepted after turn ${l}; it is not this caller's turn to resume`);
  }
  const reportTurn = latest?.accepted.turn ?? job.turn;
  if (input.reportFresh && reportTurn !== null) return { action: "collect_report", sourceTurn: reportTurn };
  if (!latest) {
    return none(
      input.sourceTurn === undefined ? "no turn was ever accepted" : `turn ${input.sourceTurn} was never accepted`,
    );
  }
  const { accepted, index } = latest;
  const sourceTurn = accepted.turn;
  const ended = events.findLast((e): e is Ended => e.type === "turn.ended" && e.turn === sourceTurn);
  if (ended?.status === "completed") return none(`turn ${sourceTurn} already completed`);
  if (ended?.status === "failed") return none(`turn ${sourceTurn} failed; resuming would not change that`);
  if (ended) {
    const why = (ended as { interruptionReason?: unknown }).interruptionReason;
    if (typeof why !== "string" || !CRASH_INTERRUPTIONS.has(why))
      return none(`turn ${sourceTurn} was interrupted on request`);
  }
  if (!supportsAutoRetry(job.provider))
    return hold(`${job.provider} can't be resumed automatically yet; held for inspection`);
  if (protocolAt(events, index) < 2) return hold("legacy protocol-1 host cannot be safely resumed automatically");
  if (input.unresolvedSteer === true || job.pending_command_id !== null) return hold("unresolved send/steer outcome");
  if (input.undeliveredRequest === true) return hold("pending or undelivered approval/question callback");
  if (input.providerExitUnconfirmed) return hold("previous provider process group could not be confirmed exited");
  if (mode === "auto" && input.paneGoneWithoutCrash === true) {
    return hold("pane disappeared without confirmed crash evidence; run rex-pack resume manually if appropriate");
  }
  const nextTurn = events.findIndex((event, i) => i > index && event.type === "turn.accepted");
  const identity = sessionIdentity(events, nextTurn < 0 ? events.length : nextTurn);
  const nativeSessionId = identity.nativeSessionId ?? job.native_session_id;
  if (!nativeSessionId) return hold("no native session ID was recorded, so the conversation can't be resumed");
  const { accountFingerprint, effectiveModel } = identity;
  if (!accountFingerprint) {
    return hold("the provider account was never verified, so a resume could run as a different account");
  }
  const rootTurn = rootOf(events, accepted);
  const count = input.recentAutoResumes;
  const capped =
    mode === "auto" && count >= AUTO_RESUME_CAP
      ? { action: "cap_reached" as const, reason: capReason(count), count }
      : null;
  const ids = { sourceTurn, nativeSessionId, accountFingerprint, effectiveModel };
  if (!ended) {
    const waiting = events.findLast((e): e is Waiting => e.type === "turn.waiting" && e.turn === sourceTurn);
    const window = waiting?.reason === "usage_limit" ? validateResetWindow(waiting.resetAt, nowMs) : null;
    if (window && !window.ok && window.reason === "overdue") return hold("usage-limit reset is more than 24h overdue");
    if (waiting && window?.ok) {
      const { rootTurn: root, resetAt, continuationId } = waiting;
      return capped ?? { action: "restore_wait", ...ids, rootTurn: root, resetAt, continuationId };
    }
  }
  if (capped) return capped;
  const continuationId = deterministicContinuationId(job.id, rootTurn, "interruption", String(sourceTurn));
  if (continuationDispatched(events, continuationId)) return hold("continuation already dispatched");
  const { commandId } = accepted;
  return { action: "resume", ...ids, rootTurn, ...deliveryOf(events, sourceTurn), commandId, continuationId };
}
