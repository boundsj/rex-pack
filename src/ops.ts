import {
  type CleanupResult,
  cancel,
  cleanup,
  cleanupDone,
  closeSettledPane,
  collectPaneTurn,
  eventTranscript,
  followUp,
  launch,
  liveStatus,
  recover,
  report,
  requestFor,
  result,
  resume,
  wait,
} from "./jobs.ts";
import {
  type Ctx,
  durationMs,
  type LaunchOptions,
  nonTerminal,
  type ObservedJob,
  type ResumeResult,
} from "./lifecycle.ts";
import type { ApprovalPersist, Decision } from "./protocol/session.ts";
import { pruneHint } from "./prune.ts";
import { MalformedReplyError, safeMessageOf } from "./rex.ts";
import type { Job, JobStatus } from "./store.ts";
import { transportFor } from "./transport.ts";

export * from "./admin.ts";
export { type Ctx, defaultStateDir, durationMs, type LaunchOptions } from "./lifecycle.ts";
export * from "./wt-ops.ts";

export const cancelJob = (ctx: Ctx, id: string): Promise<Job> => cancel(ctx, id);
export const sendJob = (ctx: Ctx, id: string, text: string): Promise<Job & { steered?: true }> =>
  followUp(ctx, id, text);
export const recoverJobs = (ctx: Ctx) => recover(ctx);
export async function listJobs(ctx: Ctx, opts: { all?: boolean; owned?: boolean } = {}): Promise<Job[]> {
  const rows = opts.owned
    ? ctx.store.list().filter((j) => ctx.owns?.(j))
    : ctx.store.list(opts.all ? undefined : ctx.parentBlock);
  // Bound concurrent host probes even for large --all histories. Keep the last known
  // row when a single host or event log is unavailable.
  const active = rows.flatMap((job, i) => (nonTerminal.some((status) => status === job.status) ? [i] : []));
  async function refresh() {
    for (let i = active.pop(); i !== undefined; i = active.pop()) {
      const job = rows[i]!;
      const transport = transportFor(job, ctx);
      if (transport.listed) rows[i] = await transport.listed(ctx, job).catch(() => job);
    }
  }
  await Promise.all(Array.from({ length: Math.min(active.length, 6) }, refresh));
  return rows;
}

type Outcome = "done" | "blocked" | "waiting" | "stalled" | "running" | "failed";

const FAILED = ["error", "no_result", "exited", "cancelled"];

/** The CLI exit code for wait/run: 10 blocked, 11 failed, 12 waiting, 13 stalled, 124 running, else 0. */
export function exitFor(jobs: { status: JobStatus; stalled?: boolean | undefined }[]): number {
  if (jobs.some((j) => j.status === "blocked")) return 10;
  if (jobs.some((j) => FAILED.includes(j.status))) return 11;
  if (jobs.some((j) => j.status === "waiting")) return 12;
  if (jobs.some((j) => j.stalled === true)) return 13;
  if (jobs.some((j) => j.status === "running" || j.status === "launching")) return 124;
  return 0;
}

function outcomeFor(jobs: Parameters<typeof exitFor>[0]): Outcome {
  switch (exitFor(jobs)) {
    case 10:
      return "blocked";
    case 11:
      return "failed";
    case 12:
      return "waiting";
    case 13:
      return "stalled";
    case 124:
      return "running";
    default:
      return "done";
  }
}

type JobWithRequests = ObservedJob & { requests: NonNullable<ObservedJob["requests"]> };

const withRequests = (job: ObservedJob): JobWithRequests => ({ ...job, requests: job.requests ?? [] });

interface TimeoutOption {
  timeout?: string;
  timeoutMs?: number;
}

const timeoutArg = (o: TimeoutOption): string | undefined =>
  o.timeoutMs !== undefined ? `${o.timeoutMs}ms` : o.timeout;

interface LaunchJobResult {
  job: Job;
  pruneHint: string | null;
  /** Why the launch stopped after its row was recorded; the job may still be launching. */
  error?: string;
}

interface LaunchJobOptions {
  pruneHint?: boolean;
  signal?: AbortSignal;
  /** Once the row exists, return it with a safe `error` instead of throwing (MCP never relaunches). */
  receipt?: boolean;
}

/** SAFETY: a JSON parse failure is named, never quoted: its excerpt can carry a credential. */
export function safeErrorMessage(error: unknown): string {
  if (error instanceof MalformedReplyError) return error.safeMessage;
  const safe = safeMessageOf(error);
  if (safe !== undefined) return safe;
  if (error instanceof SyntaxError) return "a reply could not be parsed (malformed JSON; its text is not shown)";
  return error instanceof Error ? error.message : String(error);
}

export const launchAborted = (signal: AbortSignal): Error =>
  signal.reason instanceof Error ? signal.reason : new Error("cancelled before the launch started");

async function launchCollecting(
  ctx: Ctx,
  opts: LaunchOptions,
  signal?: AbortSignal,
  receipt = false,
): Promise<{ job: Job; error?: string }> {
  if (signal?.aborted) throw launchAborted(signal);
  let created: string | null = null;
  try {
    const job = await launch(ctx, {
      ...opts,
      created: (id) => {
        created = id;
        opts.created?.(id);
      },
    });
    return { job };
  } catch (error) {
    if (created === null || !receipt) throw error;
    // The row exists (and a pane may be open): hand back its durable ID so a caller never launches twice.
    let job: Job;
    try {
      job = ctx.store.get(created);
    } catch {
      throw error;
    }
    return { job, error: safeErrorMessage(error) };
  }
}

export function safePruneHint(ctx: Ctx): string | null {
  try {
    return pruneHint(ctx.stateDir);
  } catch {
    return null;
  }
}

export async function launchJob(ctx: Ctx, opts: LaunchOptions, o: LaunchJobOptions = {}): Promise<LaunchJobResult> {
  const { job, error } = await launchCollecting(ctx, opts, o.signal, o.receipt === true);
  return { job, pruneHint: o.pruneHint ? safePruneHint(ctx) : null, ...(error !== undefined ? { error } : {}) };
}

interface WaitJobsOptions extends TimeoutOption {
  close?: boolean;
  signal?: AbortSignal;
  /** Return early once a running pane worker shows no meaningful screen change for this long. */
  stallAfter?: string;
  stallAfterMs?: number;
}

function stallArg(o: WaitJobsOptions): number | undefined {
  const parse = (d: string) => {
    try {
      return durationMs(d);
    } catch {
      return Number.NaN;
    }
  };
  const ms = o.stallAfterMs ?? (o.stallAfter !== undefined ? parse(o.stallAfter) : undefined);
  if (ms !== undefined && !(Number.isFinite(ms) && ms > 0)) {
    throw new Error("--stall-after must be a positive duration (use e.g. 2m or 90s)");
  }
  return ms;
}

/** Wait in parallel; one blocked, waiting, or stalled job stops the rest, and a failure drains every sibling first. */
export async function waitJobs(
  ctx: Ctx,
  ids: string[],
  opts: WaitJobsOptions = {},
): Promise<{ outcome: Outcome; jobs: JobWithRequests[] }> {
  const timeout = timeoutArg(opts);
  const stallAfterMs = stallArg(opts);
  const attention = new AbortController();
  const signal = opts.signal ? AbortSignal.any([attention.signal, opts.signal]) : attention.signal;
  let failure: { error: unknown } | null = null;
  const settled = await Promise.allSettled(
    ids.map(async (id) => {
      try {
        const observed = await wait(ctx, id, timeout, signal, stallAfterMs);
        const attend = observed.status === "blocked" || observed.status === "waiting" || observed.stalled === true;
        if (attend) attention.abort();
        return opts.close && !failure ? (await closeSettledPane(ctx, observed)).job : observed;
      } catch (error) {
        failure ??= { error };
        attention.abort();
        throw error;
      }
    }),
  );
  if (failure) throw (failure as { error: unknown }).error;
  const jobs = settled.map((r) => (r as PromiseFulfilledResult<ObservedJob>).value);
  return { outcome: outcomeFor(jobs), jobs: jobs.map(withRequests) };
}

interface RunJobOptions extends TimeoutOption {
  keep?: boolean;
  signal?: AbortSignal;
  pruneHint?: boolean;
  /** Once the row exists, a failure returns the job with a safe `error` and `stage` instead of throwing. */
  receipt?: boolean;
}

type RunStage = "launch" | "wait" | "result" | "close";

interface RunJobResult extends LaunchJobResult {
  job: JobWithRequests;
  outcome: Outcome;
  result: string | null;
  stage?: RunStage;
}

/** Why a shared-report run returns no report: a follow-up took over the pane before this run's report was read. */
const SUPERSEDED =
  "a follow-up turn superseded this run before its report was collected; its report and pane belong to the follow-up now";

/** Whether the row moved on from the launched command or holds a pending send (read without the lock). */
function followUpPending(ctx: Ctx, launched: Job): boolean {
  try {
    const fresh = ctx.store.get(launched.id);
    return fresh.command_id !== launched.command_id || fresh.pending_command_id !== null;
  } catch {
    return false;
  }
}

function pinnedOnFailure(ctx: Ctx, job: Job, observed: ObservedJob | null, stage: RunStage, text: string | null) {
  // Unverified ownership with a follow-up pending: the observation may be its turn, so report the launch.
  if (stage === "result" && text === null && observed !== null && transportFor(job, ctx).sharedReport) {
    if (observed.pending_command_id !== null || followUpPending(ctx, job)) return job;
  }
  if (observed !== null) return observed;
  try {
    const fresh = ctx.store.get(job.id);
    if (fresh.command_id === job.command_id && (job.turn === null || fresh.turn === job.turn)) return fresh;
  } catch {
    return job; // The launch's own row is still the best answer.
  }
  return job;
}

type RunReply = (job: ObservedJob, text: string | null, extra?: { error: string; stage: RunStage }) => RunJobResult;

/**
 * INVARIANT: every turn of a shared-report transport writes one report file, so the report is read
 * and the pane closed under the lock a follow-up send holds, and only while this run still owns it.
 */
async function collectShared(
  ctx: Ctx,
  job: Job,
  observed: ObservedJob,
  opts: RunJobOptions,
  deadline: number,
  reply: RunReply,
): Promise<RunJobResult> {
  const superseded = () => reply(job, null, { error: SUPERSEDED, stage: "result" });
  if (observed.command_id !== job.command_id) return superseded();
  const settled = (["done", "no_result", "error", "exited"] as const).some((s) => s === observed.status);
  const closeDue = !opts.keep && observed.block_id !== null && settled;
  if (observed.status !== "done" && !closeDue) {
    if (observed.pending_command_id !== null || followUpPending(ctx, job)) return superseded();
    return reply(observed, null);
  }
  const lockWait = opts.signal?.aborted
    ? { deadline: Date.now() }
    : { deadline, ...(opts.signal ? { signal: opts.signal } : {}) };
  const collected = await collectPaneTurn(ctx, job, observed, opts.keep === true, lockWait);
  if (collected.superseded) return superseded();
  if (collected.readError !== undefined) {
    if (!opts.receipt) throw collected.readError;
    return reply(collected.job, null, { error: safeErrorMessage(collected.readError), stage: "result" });
  }
  if (collected.closeError !== undefined) {
    if (!opts.receipt) throw collected.closeError;
    return reply(collected.job, collected.text, { error: safeErrorMessage(collected.closeError), stage: "close" });
  }
  return reply(collected.job, collected.text);
}

/** Launch, wait, read the report of the observed turn, and close that settled pane unless `keep`. */
export async function runJob(ctx: Ctx, launchOpts: LaunchOptions, opts: RunJobOptions = {}): Promise<RunJobResult> {
  const { job, error } = await launchCollecting(ctx, launchOpts, opts.signal, opts.receipt === true);
  const reply: RunReply = (current, text, extra) => ({
    job: withRequests(current),
    outcome: outcomeFor([current]),
    result: text,
    pruneHint: opts.pruneHint ? safePruneHint(ctx) : null,
    ...extra,
  });
  if (error !== undefined) return reply(job, null, { error, stage: "launch" });
  let stage: RunStage = "wait";
  let observed: ObservedJob | null = null;
  let text: string | null = null;
  const timeout = timeoutArg(opts);
  const deadline = Date.now() + durationMs(timeout ?? "540s");
  try {
    observed = await wait(ctx, job, timeout, opts.signal);
    stage = "result";
    if (transportFor(job, ctx).sharedReport) return await collectShared(ctx, job, observed, opts, deadline, reply);
    text = observed.status === "done" ? report(ctx, observed) : null;
    stage = "close";
    return reply(opts.keep ? observed : (await closeSettledPane(ctx, observed)).job, text);
  } catch (failure) {
    if (!opts.receipt) throw failure;
    // The job exists and may be done: hand back its ID so the caller follows it instead of relaunching.
    return reply(pinnedOnFailure(ctx, job, observed, stage, text), text, { error: safeErrorMessage(failure), stage });
  }
}

type JobStatusResult =
  { kind: "live"; status: Awaited<ReturnType<typeof liveStatus>> } | { kind: "events"; job_id: string; events: string };

export async function jobStatus(ctx: Ctx, id: string, opts: { events?: boolean } = {}): Promise<JobStatusResult> {
  if (opts.events) return { kind: "events", job_id: id, events: eventTranscript(ctx, id) };
  return { kind: "live", status: await liveStatus(ctx, id) };
}

interface ReadResult {
  job: Job;
  text: string | null;
  /** Close the settled pane unless `keep` or no report; best effort, called after the report is delivered. */
  closePane: () => Promise<Job>;
}

export async function readResult(ctx: Ctx, id: string, opts: { keep?: boolean } = {}): Promise<ReadResult> {
  const r = await result(ctx, id);
  const closePane = async (): Promise<Job> => {
    if (opts.keep || r.text === null) return r.job;
    return await closeSettledPane(ctx, r.job).then(
      (closed) => closed.job,
      () => r.job,
    );
  };
  return { job: r.job, text: r.text, closePane };
}

export type DecisionInput =
  | { kind: "approve"; persist?: ApprovalPersist }
  | { kind: "deny"; message?: string }
  | {
      kind: "answer";
      text?: string;
      /** A function is read only after the request is found and `seq` checked. */
      answers?: Record<string, string> | (() => Record<string, string>);
    };

/** Approve, deny, or answer a structured worker's request; the response never echoes answer text. */
export async function respondRequest(
  ctx: Ctx,
  id: string,
  requestId: string,
  input: DecisionInput,
  seqInput?: number,
): Promise<{ request: Awaited<ReturnType<ReturnType<typeof requestFor>["respond"]>>; note?: string }> {
  const { job, request, respond } = requestFor(ctx, id, requestId);
  const seq = seqInput === undefined ? request.seq : seqInput;
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("--seq needs a positive integer");
  let decision: Decision = {
    kind: "approve",
    ...(input.kind === "approve" && input.persist !== undefined ? { persist: input.persist } : {}),
  };
  let note: string | undefined;
  if (input.kind === "deny") {
    const message = input.message;
    const noMessage = job.provider === "codex";
    decision = { kind: "deny", ...(message !== undefined && !noMessage ? { message } : {}) };
    if (message !== undefined && noMessage)
      note = "Codex denied the request. This request type does not carry denial text.";
  } else if (input.kind === "answer") {
    if (input.answers !== undefined) {
      if (input.text !== undefined) throw new Error("answer takes TEXT or --json");
      decision = { kind: "answer", answers: typeof input.answers === "function" ? input.answers() : input.answers };
    } else {
      const question = request.questions?.[0];
      if (!question || request.questions?.length !== 1 || input.text === undefined) {
        throw new Error("answer needs TEXT for a single question or --json with question IDs");
      }
      decision = { kind: "answer", answers: { [question.id]: input.text } };
    }
  }
  return { request: await respond(decision, seq), ...(note ? { note } : {}) };
}

interface ResumeJobOptions extends TimeoutOption {
  deadline?: number;
  signal?: AbortSignal;
}

interface ResumeJobResult {
  resumed: boolean;
  /** From the refusing liveness check when a live worker refused, so a blocked worker shows as blocked. */
  job: JobWithRequests;
  row: Job;
  action: ResumeResult["action"];
  reason: string | null;
  outcome: Outcome;
}

/** Resume an interrupted worker in a new pane, then wait for it; one deadline covers both. */
export async function resumeJob(ctx: Ctx, id: string, opts: ResumeJobOptions = {}): Promise<ResumeJobResult> {
  const timeout = timeoutArg(opts);
  const deadline = opts.deadline ?? Date.now() + (opts.timeoutMs ?? durationMs(timeout ?? "540s"));
  const outcome = await resume(ctx, id, { mode: "manual", deadline, ...(opts.signal ? { signal: opts.signal } : {}) });
  if (!outcome.resumed) {
    // A live host that refused: report it from that check; a second look could outlast the deadline.
    const job: JobWithRequests = outcome.live
      ? { ...outcome.live.job, requests: outcome.live.requests }
      : withRequests(outcome.job);
    return {
      resumed: false,
      job,
      row: outcome.job,
      action: outcome.action,
      reason: outcome.reason,
      outcome: outcomeFor([job]),
    };
  }
  const observed = await wait(ctx, outcome.job, `${Math.max(0, deadline - Date.now())}ms`, opts.signal);
  return {
    resumed: true,
    job: withRequests(observed),
    row: outcome.job,
    action: outcome.action,
    reason: outcome.reason,
    outcome: outcomeFor([observed]),
  };
}

/** Close panes and remove worktrees rex-pack made (with `done`, close settled panes and keep worktrees). */
export async function cleanupJobs(
  ctx: Ctx,
  opts: { jobs?: string[]; done?: boolean; force?: boolean } = {},
): Promise<{ results: CleanupResult[]; incomplete: boolean }> {
  const ids =
    opts.jobs ??
    ctx.store
      .list(ctx.parentBlock)
      .filter((j) => j.block_id || (!opts.done && j.branch))
      .map((j) => j.id);
  const results: CleanupResult[] = [];
  if (opts.done) {
    for (const id of ids) results.push(await cleanupDone(ctx, id));
    return { results, incomplete: results.some((r) => r.pane === "unconfirmed") };
  }
  for (const id of ids) results.push(await cleanup(ctx, id, opts.force ?? false));
  return { results, incomplete: results.some((r) => r.worktree === "kept") };
}
