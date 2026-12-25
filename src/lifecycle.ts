// Job lifecycle primitives shared by jobs.ts and the transports: context, outcomes, stops, and locks.
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Approvals, Config } from "./config.ts";
import { readStopIntent, type StopIntent, takeJobLock, writeStopIntent } from "./host/state.ts";
import { resultPath, screenPath } from "./jobfiles.ts";
import type { HostSpec, InterruptionReason, LogEvent, PendingRequest } from "./protocol/host.ts";
import type { Failure } from "./protocol/session.ts";
import { evaluateResume, type ResumeDecision } from "./resume.ts";
import { paneState, type Rex, raceRead } from "./rex.ts";
import type { Job, JobStatus, Store } from "./store.ts";
import { takeLock } from "./sys/locks.ts";
import { CLI_DEFAULT, type Worker } from "./workers.ts";
import type { Worktree } from "./worktrees.ts";

export type Clock = { now(): number; sleep(ms: number): Promise<void> };

export interface HostOptions {
  cliDecisions?: (provider: HostSpec["provider"]) => boolean;
  sendBudgetMs?: number;
  consolidated?: boolean;
  /** The script a host pane runs; defaults to this build's host/main.js (main.ts when run from source). */
  hostEntrypoint?: string;
}

export interface Ctx {
  store: Store;
  rex: Rex;
  clock?: Clock;
  stateDir: string;
  parentBlock: string;
  config: Config;
  now?: () => Date;
  skipInstallCheck?: boolean;
  hostOptions?: HostOptions;
  /** The parent agent's folder (default: process.cwd()); null means none (HTTP mode). */
  cwd?: string | null;
  /** Extra ownership rule: jobs this returns true for belong to the caller (HTTP mode). */
  owns?: (job: Job) => boolean;
  /** The parent's durable identity. Default: REX_PACK_PARENT_ID, else REX_SESSION. */
  parentIdentity?: string | null;
  /** A verified local caller owns its workers even when they run in another session. */
  keepParentIdentity?: boolean;
}

export interface LaunchSpec {
  worker: Worker;
  anchor: string;
  split: "right" | "below";
  opened: (block: string) => void;
  trust: boolean;
  trustHooks: boolean;
  inParentFolder?: boolean;
  timeoutMs?: number;
  /** The executable launch located for `worker.command`, or null when none; never looked up again. */
  located?: string | null;
}

export type LaunchOutcome =
  | { ok: true; block: string; detail?: string }
  | {
      ok: false;
      block: string | null;
      status: "blocked" | "exited" | "error" | "launching";
      detail: string;
      failure?: Failure;
      /** The original error text when `detail` is its safe form, for CLI display only. Never saved. */
      diagnostic?: string;
    };

export interface TurnOutcome {
  status: JobStatus;
  turn: number | null;
  seq: number;
  detail: string;
  failure?: Failure;
  requests?: PendingRequest[];
  model?: string;
  speed?: string | null;
  speedNote?: string | null;
  /** No fresh turn status: the job's stored status and detail stand. */
  stale?: true;
  resetAt?: string | null;
  waitReason?: string | null;
  /** The turn in the pinned turn's continuation chain this outcome describes, when it moved on. */
  continuationTurn?: number;
  /** The host epoch the outcome was observed under, to fence the row update. */
  epoch?: number;
  interruptionReason?: InterruptionReason;
  /** Nothing resumes or closes the job by itself: a person must look first. */
  heldForInspection?: true;
  /** The turn is still running but its pane showed no meaningful change for the stall threshold. */
  stalled?: true;
  lastActivityAt?: string | null;
  quietMs?: number | null;
}

export type ObservedJob = Job & {
  requests?: PendingRequest[];
  stalled?: true;
  last_activity_at?: string | null;
  quiet_ms?: number | null;
};
export type SentJob = Job & { steered?: true };
type LiveObservation = { job: Job; requests: PendingRequest[] };
export type JobLiveStatus = {
  job: Job;
  pane: unknown;
  requests: PendingRequest[];
  failure: Failure | null;
  last_activity_at: string | null;
  quiet_ms: number | null;
};

export interface ResumeResult {
  job: Job;
  action: ResumeDecision["action"];
  resumed: boolean;
  /** Why nothing was resumed, in plain words; null when resumed. */
  reason: string | null;
  /** When a live host refused the resume: the job as that liveness check saw it. */
  live?: LiveObservation;
}

export interface ResumeOptions {
  timeoutMs?: number;
  /** An absolute deadline (ms since the epoch), shared with the caller's wait. */
  deadline?: number;
  signal?: AbortSignal;
  mode?: "manual" | "auto";
  /** The turn a pinned caller follows; its own continuation chain is resumed, nothing newer. */
  sourceTurn?: number;
}

export interface LaunchOptions {
  /** Worker name: a built-in or one from the config file. */
  worker: string;
  task: string;
  workdir: string;
  model?: string;
  effort?: string;
  speed?: string;
  approvals?: Approvals;
  label?: string;
  /** Confirm the worker's folder-trust dialog when it names workdir. */
  trust?: boolean;
  trustHooks?: boolean;
  /** Run in a new git worktree (branch rex-pack/<id>) made from workdir's checkout. */
  worktree?: boolean;
  launchTimeoutMs?: number;
  retry?: { usageLimits?: boolean; afterInterruption?: boolean };
  /** The folder a relative configured command is found from. Default: process.cwd(). */
  commandCwd?: string;
  /** Called with the job ID as soon as its row is recorded, before any pane opens. */
  created?: (id: string) => void;
  /** Return a failed launch's original error text in detail (CLI display); the saved row keeps the safe form. */
  originalDiagnostics?: boolean;
}

const activeTurn = ["running", "blocked", "waiting"] as const;
export const nonTerminal = ["launching", ...activeTurn] as const;
export const settled: readonly JobStatus[] = ["done", "no_result", "error", "exited"];
export const isActive = (status: JobStatus) => activeTurn.some((s) => s === status);
export const iso = (ctx: Pick<Ctx, "now">) => (ctx.now?.() ?? new Date()).toISOString();
export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
export const joinDetail = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join("; ") || null;

export const unresolvedSend = (job: Job) =>
  new Error(
    `job ${job.id}: the previous send has an unknown outcome; wait or inspect the job before sending another message`,
  );

/** The job's pane or dispatch lock. Refused while a live pre-v3 host drives the job. */
export const jobLock = (
  ctx: Pick<Ctx, "stateDir">,
  id: string,
  kind: "pane" | "dispatch" = "pane",
  opts: { deadline?: number; signal?: AbortSignal } = {},
) => takeJobLock(ctx.stateDir, id, kind, opts);

export const layoutLock = (ctx: Pick<Ctx, "stateDir">, opts: { deadline?: number; signal?: AbortSignal } = {}) =>
  takeLock(join(ctx.stateDir, "layout.lock"), opts);

/** SAFETY: the stop record, a pane's final stop check, and its keystroke share this critical section. */
export async function withDispatchLock<T>(ctx: Pick<Ctx, "stateDir">, id: string, work: () => T | Promise<T>) {
  const release = await jobLock(ctx, id, "dispatch");
  try {
    return await work();
  } finally {
    release();
  }
}

/** Whether a deliberate stop was recorded for the job ID, read fresh. */
export function stopRecorded(ctx: Pick<Ctx, "stateDir" | "store">, id: string): boolean {
  if (readStopIntent(ctx.stateDir, id) !== null) return true;
  try {
    return ctx.store.get(id).cancel_requested_at !== null;
  } catch {
    return false;
  }
}

export function stopRequested(ctx: Pick<Ctx, "stateDir" | "store">, job: Job): boolean {
  if (readStopIntent(ctx.stateDir, job.id) !== null) return true;
  return job.cancel_requested_at !== null || ctx.store.get(job.id).cancel_requested_at !== null;
}

/** INVARIANT: the private stop record is written, then mirrored in SQLite, before any signal or close. */
export function recordStop(ctx: Ctx, job: Job, by: Extract<StopIntent["by"], "cli_cancel" | "cli_cleanup">) {
  return withDispatchLock(ctx, job.id, () => {
    writeStopIntent(ctx.stateDir, job.id, { requestedAt: iso(ctx), by });
    const recorded = readStopIntent(ctx.stateDir, job.id)?.requestedAt || iso(ctx);
    const current = ctx.store.get(job.id);
    return current.cancel_requested_at === null ? ctx.store.update(job.id, { cancel_requested_at: recorded }) : current;
  });
}

/** The job whose pane launched this one: the ID kept at launch, else (older rows) the pane match now. */
function parentJobId(ctx: Ctx, job: Job): string | null {
  if (job.parent_job_id) return job.parent_job_id;
  const rows = ctx.store.list();
  return (
    rows.find((row) => row.id !== job.id && row.block_id !== null && row.block_id === job.parent_block)?.id ?? null
  );
}

export function parentStopped(ctx: Ctx, job: Job): boolean {
  const id = parentJobId(ctx, job);
  if (id === null) return false;
  if (readStopIntent(ctx.stateDir, id) !== null) return true;
  try {
    const parent = ctx.store.get(id);
    return parent.status === "cancelled" || parent.cancel_requested_at !== null;
  } catch {
    return false;
  }
}

/** Prefer the old pane, then the newest sibling in the parent's window. Null on resume timeout. */
export async function findAnchor(
  ctx: Ctx,
  job: Job,
  run?: ResumeRun,
  oldPane?: string,
): Promise<{ anchor: string; split: "right" | "below" } | null> {
  const parent = job.worker_parent ?? job.parent_block;
  const candidates = ctx.store.layoutBlocks(parent, job.id);
  const inspect = parent.startsWith("block:") && ctx.rex.inspect;
  if (oldPane) candidates.unshift(oldPane);
  const sibling = async (signal?: AbortSignal) => {
    const opts = signal ? { signal } : undefined;
    if (oldPane && !inspect) return oldPane;
    const home = inspect && candidates.length ? await inspect(parent, opts) : null;
    if (home && (home.status !== "open" || !home.windowId || !home.sessionId)) return oldPane;
    for (const anchor of candidates) {
      if (signal?.aborted) return undefined;
      if (inspect && home) {
        const pane = await inspect(anchor, opts);
        if (pane.status === "open" && pane.sessionId === home.sessionId && pane.windowId === home.windowId)
          return anchor;
      } else if ((await paneState(ctx.rex, anchor, opts)) === "open") return anchor;
    }
    return undefined;
  };
  const anchor = run ? await run.within(sibling) : await sibling();
  if (anchor === null) return null;
  if (anchor) return { anchor, split: "below" };
  return { anchor: oldPane ? parent : (job.worker_parent ?? ctx.parentBlock), split: "right" };
}

/** The row fields a settled or observed turn outcome sets. */
function outcomeFields(ctx: Ctx, outcome: TurnOutcome) {
  const unfinished = isActive(outcome.status);
  const waiting = outcome.status === "waiting";
  return {
    interruption_reason: unfinished ? null : (outcome.interruptionReason ?? null),
    held_for_inspection: outcome.heldForInspection === true,
    status: outcome.status,
    detail: outcome.detail,
    failure: outcome.failure ?? null,
    finished_at: unfinished ? null : iso(ctx),
    event_seq: outcome.seq,
    reset_at: waiting ? (outcome.resetAt ?? null) : null,
    wait_reason: waiting ? (outcome.waitReason ?? null) : null,
    ...(outcome.model !== undefined ? { model: outcome.model } : {}),
    ...(outcome.speed !== undefined ? { speed: outcome.speed } : {}),
    ...(outcome.speedNote !== undefined ? { speed_note: outcome.speedNote } : {}),
  };
}

/** INVARIANT: an outcome lands only under the turn, sequence, and epoch it was observed under. */
export function writeOutcome(
  ctx: Ctx,
  job: Job,
  outcome: TurnOutcome,
  pinned: boolean,
): { done: ObservedJob } | { current: Job } {
  const fence = outcome.epoch === undefined ? {} : { hostEpoch: outcome.epoch };
  if (outcome.stale) {
    const current = ctx.store.get(job.id);
    if (pinned && current.turn !== outcome.turn) return { done: { ...job, detail: outcome.detail, requests: [] } };
    if (current.status !== "running" || current.turn !== outcome.turn) return { done: current };
    const guard = { turn: outcome.turn, maxSeq: outcome.seq, statuses: ["running"] as const, ...fence };
    return { done: ctx.store.updateIf(job.id, guard, { detail: outcome.detail }) };
  }
  const guard = { turn: outcome.turn, maxSeq: outcome.seq, statuses: activeTurn, ...fence };
  return { current: ctx.store.updateIf(job.id, guard, fieldsOf(ctx, outcome)) };
}

export const fieldsOf = (ctx: Ctx, outcome: TurnOutcome) => ({
  ...outcomeFields(ctx, outcome),
  ...(outcome.epoch === undefined ? {} : { host_epoch: outcome.epoch }),
});

/** How status reads one liveness check: an outcome the row hasn't caught up with, or blocked on a request. */
export function observeLive(
  ctx: Ctx,
  job: Job,
  live: { alive: boolean | null; requests: PendingRequest[]; outcome?: TurnOutcome },
): LiveObservation {
  const requests = live.requests.filter((request) => request.turn === job.turn);
  const { outcome } = live;
  const active = isActive(job.status);
  let observed = job;
  if (active && outcome && outcome.status !== job.status) observed = { ...job, ...outcomeFields(ctx, outcome) };
  else if (active && !outcome && live.alive) {
    if (requests.some((request) => request.blocking)) {
      observed = { ...job, status: "blocked", detail: "waiting for a response" };
    } else if (job.status === "blocked") observed = { ...job, status: "running", detail: null };
  }
  return { job: observed, requests: active && !outcome ? requests : [] };
}

type Ended = "deadline" | "aborted";

/** One resume attempt's mode and bounds. A manual resume answers within its caller's deadline and signal. */
export class ResumeRun {
  readonly mode: "manual" | "auto";
  readonly bounded: boolean;
  readonly opts: ResumeOptions;
  readonly lockOpts: { deadline?: number; signal?: AbortSignal };
  constructor(opts: ResumeOptions) {
    this.opts = opts;
    this.mode = opts.mode ?? "manual";
    this.bounded = this.mode === "manual";
    const { deadline, signal } = opts;
    this.lockOpts = this.bounded
      ? { ...(deadline !== undefined ? { deadline } : {}), ...(signal ? { signal } : {}) }
      : {};
  }

  ended = (): Ended | null => {
    if (!this.bounded) return null;
    if (this.opts.signal?.aborted) return "aborted";
    return this.opts.deadline !== undefined && Date.now() >= this.opts.deadline ? "deadline" : null;
  };

  endedReason = (why: Ended | null = this.ended()): string =>
    why === "aborted"
      ? "the resume was cancelled before a replacement started"
      : "the resume ran out of time before a replacement started";

  /** A read bounded by the caller's deadline and signal (manual mode); null when they ended it first. */
  async within<T>(start: (signal?: AbortSignal) => Promise<T>): Promise<T | null> {
    if (!this.bounded || (this.opts.deadline === undefined && !this.opts.signal)) return await start();
    const read = await raceRead(start, this.lockOpts);
    return read === null ? null : read.value;
  }
}

export const notResumed = (job: Job, action: ResumeDecision["action"], reason: string, live?: LiveObservation) => ({
  job,
  action,
  resumed: false,
  reason,
  ...(live ? { live } : {}),
});

export const holdJob = (ctx: Ctx, job: Job, reason: string) =>
  ctx.store.update(job.id, { held_for_inspection: true, detail: `held for inspection: ${reason}` });

type Accepted = Extract<LogEvent, { type: "turn.accepted" }>;

/** What a resume is judged on, beyond what each transport observes. */
interface ResumeFacts {
  events: LogEvent[];
  latest: Accepted | undefined;
  recentAutoResumes?: number;
  paneGone?: boolean;
  providerExitUnconfirmed?: boolean;
  undeliveredRequest?: boolean;
}

/** The turn a resume picks up and when it was sent; a report written since then is fresh. */
export function resumeSource(job: Job, events: LogEvent[], latest: Accepted | undefined) {
  const since = latest ? Date.parse(latest.at) : job.sent_at ? Date.parse(job.sent_at) : Number.POSITIVE_INFINITY;
  const end = latest ? events.findLast((e) => e.type === "turn.ended" && e.turn === latest.turn) : undefined;
  const paneClosed =
    job.interruption_reason === "pane_closed" ||
    (end?.type === "turn.ended" && end.interruptionReason === "pane_closed");
  return { since, paneClosed };
}

export function judgeResume(ctx: Ctx, job: Job, run: ResumeRun, facts: ResumeFacts): ResumeDecision {
  const { since, paneClosed } = resumeSource(job, facts.events, facts.latest);
  const reportMtime = statSync(resultPath(job), { throwIfNoEntry: false })?.mtimeMs;
  return evaluateResume({
    job,
    events: facts.events,
    stopIntent: readStopIntent(ctx.stateDir, job.id),
    parentStopped: parentStopped(ctx, job),
    reportFresh: reportMtime !== undefined && reportMtime > since,
    nowMs: Date.now(),
    mode: run.mode,
    recentAutoResumes: facts.recentAutoResumes ?? 0,
    paneGoneWithoutCrash: paneClosed || facts.paneGone === true,
    providerExitUnconfirmed: facts.providerExitUnconfirmed === true,
    undeliveredRequest: facts.undeliveredRequest === true,
    screenSaved: existsSync(screenPath(job)),
    ...(run.opts.sourceTurn !== undefined ? { sourceTurn: run.opts.sourceTurn } : {}),
  });
}

/** Settle every decision that opens nothing (null for "resume" and "restore_wait"); `collect` saves the report. */
export function settleDecision(
  ctx: Ctx,
  job: Job,
  decision: ResumeDecision,
  collect: () => number | null | { failed: string },
): ResumeResult | null {
  const { action } = decision;
  switch (action) {
    case "keep_stopped":
      return notResumed(job, action, `${decision.reason}; a stopped job is never resumed`);
    case "none":
      return notResumed(job, action, decision.reason);
    case "hold":
    case "cap_reached":
      return notResumed(holdJob(ctx, job, decision.reason), action, decision.reason);
    case "collect_report": {
      const turn = collect();
      if (turn !== null && typeof turn === "object") {
        return notResumed(holdJob(ctx, job, "the report could not be saved"), action, turn.failed);
      }
      const row = ctx.store.update(job.id, {
        status: "done",
        turn,
        detail: "report recovered after the interruption",
        failure: null,
        finished_at: iso(ctx),
        held_for_inspection: false,
        pending_command_id: null,
        reset_at: null,
        wait_reason: null,
      });
      return { job: row, action, resumed: false, reason: null };
    }
    default:
      return null;
  }
}

/** The caller's durable parent identity, or null when it has none. */
function parentIdentityOf(ctx: Pick<Ctx, "parentIdentity">): string | null {
  if (ctx.parentIdentity !== undefined) return ctx.parentIdentity || null;
  return process.env.REX_PACK_PARENT_ID || process.env.REX_SESSION || null;
}

/** Whether the caller launched the job: the same parent pane, or the same durable parent identity. */
export function ownedBy(ctx: Ctx, job: Job): boolean {
  if (ctx.owns?.(job) || job.parent_block === ctx.parentBlock) return true;
  const identity = parentIdentityOf(ctx);
  return identity !== null && job.parent_identity === identity;
}

/** The configured state folder, before anything creates or resolves it. */
export function stateRoot(): string {
  const xdg = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  return process.env.REX_PACK_STATE_DIR ?? join(xdg, "rex-pack");
}

export function defaultStateDir(): string {
  const base = stateRoot();
  mkdirSync(join(base, "jobs"), { recursive: true, mode: 0o700 });
  return realpathSync(base);
}

export function renderBrief(
  task: string,
  job: Pick<Job, "id" | "workdir" | "job_dir" | "branch">,
  includeModelLine: boolean,
) {
  const modelInstruction = includeModelLine
    ? ` Start the report with
a line \`Model: <your exact model ID>\` (the model you are actually running on).`
    : "";
  const place = job.branch
    ? `- This directory is in a git worktree made for you alone, on branch \`${job.branch}\`. When you are
  done, commit all your changes on that branch (do not push, merge, or switch branches). The
  requesting agent combines your commits.`
    : `- Other agents may be working in this directory at the same time. Change only the files your task
  covers, and if a file you need looks like it is changing under you, say so in your report.
- Leave git state alone unless the task says otherwise: no commit, stash, reset, checkout, branch
  switch, or rebase. The requesting agent reviews and integrates your changes.`;
  return `# rex-pack task ${job.id}

You are a worker launched by another coding agent through rex-pack. Do the task below in
\`${job.workdir}\`, then write your report.

## Task

${task.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd()}

## Report (required)

When you are finished, or if you cannot finish, write your complete final report as Markdown to
this exact absolute path:

    ${resultPath(job)}

Put everything the requesting agent needs in that file: the answer or summary of what you did,
files you changed, commands you ran and their outcomes, and anything left unresolved. The file
is the only thing returned to the requester; your terminal screen is not.${modelInstruction}

## Rules

- Stay within the task and the directory above. Do not touch other repositories.
${place}
- Do not rename the Rex session or tab.
- Write the report file last, then end your turn without asking follow-up questions.
`;
}

/** Milliseconds from "540s", "9m", "30d", or a plain number of seconds. */
export function durationMs(d: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(d.trim());
  if (!m) throw new Error(`bad duration "${d}" (use e.g. 540s, 9m, or 30d)`);
  return Number(m[1]) * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] ?? "s"] ?? 1000);
}

export function newJob(
  ctx: Ctx,
  worker: Worker,
  t: { name: Job["transport"]; takeovers: boolean },
  opts: LaunchOptions,
  id: string,
  wt: Worktree | null,
) {
  const parentJob = ctx.store.list().find((row) => row.block_id !== null && row.block_id === ctx.parentBlock);
  const dirty = wt?.originDirty
    ? `worktree made from ${wt.base.slice(0, 12)}; your uncommitted changes in ${wt.origin} are not in it`
    : null;
  const job: Job = {
    id,
    parent_block: ctx.parentBlock,
    block_id: null,
    provider: worker.adapter.name,
    model: worker.model ?? CLI_DEFAULT,
    label: opts.label ?? id,
    workdir: opts.workdir,
    worktree_root: wt?.path ?? null,
    job_dir: join(ctx.stateDir, "jobs", id),
    status: "launching",
    detail: dirty,
    created_at: iso(ctx),
    sent_at: null,
    finished_at: null,
    transport: t.name,
    turn: null,
    command_id: null,
    event_seq: 0,
    failure: null,
    origin_dir: wt?.origin ?? null,
    branch: wt?.branch ?? null,
    base_commit: wt?.base ?? null,
    pending_command_id: null,
    effort: worker.effort,
    requested_speed: worker.speed,
    speed: null,
    speed_note: null,
    cancel_requested_at: null,
    worker_name: worker.name,
    native_session_id: null,
    retry_usage_limits: worker.retry.usageLimits,
    retry_after_interruption: worker.retry.afterInterruption,
    host_epoch: t.takeovers ? 1 : null,
    reset_at: null,
    wait_reason: null,
    interruption_reason: null,
    held_for_inspection: false,
    parent_identity: parentIdentityOf(ctx),
    worker_session: ctx.rex.workerParent ? (ctx.rex.sessionId?.() ?? null) : null,
    worker_parent: ctx.rex.workerParent ?? null,
    opened_at: null,
    parent_job_id: parentJob?.id ?? null,
  };
  return job;
}
