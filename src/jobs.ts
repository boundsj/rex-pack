// Job operations over any transport: launch, wait, follow-up, resume, status, result, cancel, cleanup.
import { randomBytes } from "node:crypto";
import { mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { briefPath, renderBrief } from "./jobfiles.ts";
import {
  type Ctx,
  durationMs,
  errorText,
  findAnchor,
  isActive,
  iso,
  jobLock,
  joinDetail,
  type LaunchOptions,
  type LaunchOutcome,
  layoutLock,
  newJob,
  nonTerminal,
  type ObservedJob,
  ownedBy,
  type ResumeOptions,
  type ResumeResult,
  ResumeRun,
  recordStop,
  type SentJob,
  settled,
  stopRequested,
} from "./lifecycle.ts";
import type { Decision } from "./protocol/session.ts";
import { Failure } from "./protocol/session.ts";
import type { ResumeDecision } from "./resume.ts";
import { paneState } from "./rex.ts";
import type { Job, JobStatus } from "./store.ts";
import { LockWaitEnded } from "./sys/locks.ts";
import { consolidatedMode, type Transport, transportFor, transportForWorker } from "./transport.ts";
import { pinCommand, resolveCommand, resolveWorker } from "./workers.ts";
import {
  createWorktree,
  integration,
  isWorktreeDir,
  removeWorktree,
  type Worktree,
  worktreesRoot,
  worktreeTarget,
} from "./worktrees.ts";

const launchGuard = { turn: null, maxSeq: 0, statuses: ["launching"] as const };

/** Open a worker pane, wait until it is ready, and send it the brief. Returns the job record. */
export async function launch(ctx: Ctx, opts: LaunchOptions): Promise<Job> {
  const { worker: name, model, effort, approvals, speed, retry } = opts;
  const resolved = resolveWorker(name, ctx.config, model, effort, approvals, speed, retry);
  const located = resolveCommand(resolved.command, opts.commandCwd) ?? null;
  const worker = { ...resolved, command: pinCommand(resolved.command, opts.commandCwd) };
  const t = transportForWorker(worker, ctx);
  t.preflight(ctx, worker, located);
  const startDir = realpathSync(resolve(opts.workdir));
  if (!statSync(startDir).isDirectory()) throw new Error(`${startDir} is not a directory`);
  const stamp = iso(ctx).replace(/[-:]/g, "").replace(/\..*$/, "");
  const id = `${worker.name}-${stamp}-${randomBytes(3).toString("hex")}`;
  mkdirSync(join(ctx.stateDir, "jobs", id), { recursive: true, mode: 0o700 });
  const wt = opts.worktree ? createWorktree(startDir, id, worktreesRoot()) : null;
  const workdir = wt ? worktreeTarget(wt.path, wt.origin, startDir) : startDir;
  const job = newJob(ctx, worker, t, { ...opts, workdir }, id, wt);
  const board = t.name === "host" && consolidatedMode(ctx);
  if (board && !opts.label) {
    // Keep arbitrary prompt text out of pane titles.
    const role =
      /\b(audit|review|research|test|inspect|count|summarize|implement|fix|debug|compare|ask|verify|check|document|explore|build|design|analyze)\b/i.exec(
        opts.task,
      )?.[1];
    if (role)
      job.label =
        worker.name +
        " · " +
        (role.toLowerCase() === "ask" ? "Question" : role[0]!.toUpperCase() + role.slice(1).toLowerCase());
  }
  writeFileSync(briefPath(job), renderBrief(opts.task, job, t.sharedReport, board));
  ctx.store.insert(job);
  opts.created?.(job.id);
  const release = await layoutLock(ctx);
  try {
    const place = ctx.rex.workerTab
      ? { anchor: ctx.parentBlock, split: "right" as const }
      : (await findAnchor(ctx, job))!;
    if (wt && !isWorktreeDir(wt.path, workdir)) {
      const detail = `worktree folder changed before launch: ${workdir}`;
      return failedStart(ctx, job, { ok: false, block: null, status: "error", detail }, false);
    }
    const started = await t.launch(job, {
      worker,
      ...place,
      opened: (block) => {
        if (block) {
          const sid = ctx.rex.sessionId?.();
          const session = sid && !ctx.keepParentIdentity ? { parent_identity: sid } : {};
          const tab = sid && ctx.rex.workerTab ? { worker_session: sid } : {};
          ctx.store.updateIf(job.id, launchGuard, { block_id: block, opened_at: iso(ctx), ...session, ...tab });
        }
        release();
      },
      trust: !!(opts.trust || wt),
      inParentFolder: ctx.cwd !== null && !wt && startDir === realpathSync(ctx.cwd ?? process.cwd()),
      trustHooks: opts.trustHooks ?? false,
      located,
      ...(opts.launchTimeoutMs !== undefined ? { timeoutMs: opts.launchTimeoutMs } : {}),
    });
    if (!started.ok) return failedStart(ctx, job, started, opts.originalDiagnostics === true);
    const detail = joinDetail(job.detail, started.detail);
    const opened = t.reconcile(ctx, ctx.store.updateIf(job.id, launchGuard, { block_id: started.block, detail }), {
      session: true,
    });
    return opened.status === "launching" ? await sendBrief(ctx, t, job) : opened;
  } finally {
    release();
  }
}

/** An open pane whose brief was never sent stays launching, so a later wait or status can still find it. */
function failedStart(ctx: Ctx, job: Job, started: Extract<LaunchOutcome, { ok: false }>, original: boolean): Job {
  if (started.status === "launching" && started.block !== null) {
    const detail = joinDetail(job.detail, started.detail);
    const fields = { block_id: started.block, detail, failure: started.failure ?? null, finished_at: null };
    return ctx.store.updateIf(job.id, launchGuard, fields);
  }
  const row = ctx.store.updateIf(job.id, launchGuard, {
    block_id: started.block,
    status: started.status === "launching" ? "error" : started.status,
    detail: started.detail,
    failure: started.failure ?? null,
    finished_at: started.status === "blocked" ? null : iso(ctx),
  });
  if (!original || started.diagnostic === undefined || row.detail !== started.detail) return row;
  const shown = row.failure?.message === started.detail ? { ...row.failure, message: started.diagnostic } : row.failure;
  return { ...row, detail: started.diagnostic, failure: shown };
}

/** SAFETY: a cancel or cleanup recorded while the pane opened wins: the brief is never sent then. */
async function sendBrief(ctx: Ctx, t: Transport, job: Job): Promise<Job> {
  const releasePane = await jobLock(ctx, job.id);
  try {
    const current = ctx.store.get(job.id);
    if (current.status !== "launching" || stopRequested(ctx, current)) return current;
    return await submit(ctx, t, current, t.prompt(job), current.detail, false);
  } catch (e) {
    const current = ctx.store.get(job.id);
    const settledRow = t.launchFailed(ctx, current, e, stopRequested(ctx, current), job.detail);
    if (settledRow) return settledRow;
    const typed = Failure.safeParse(e);
    return ctx.store.updateIf(job.id, launchGuard, {
      status: "error",
      detail: typed.success ? typed.data.message : errorText(e),
      failure: typed.success ? typed.data : null,
      finished_at: iso(ctx),
    });
  } finally {
    releasePane();
  }
}

function submit(ctx: Ctx, t: Transport, job: Job, text: string, detail: string | null, followUp: boolean) {
  if (stopRequested(ctx, job)) throw new Error(`job ${job.id} was stopped; it takes no more input`);
  return t.submit(ctx, job, text, detail, followUp);
}

/** Wait for one turn; a caller's own job whose host died mid-turn is resumed within the same deadline. */
export async function wait(
  ctx: Ctx,
  target: string | Job,
  timeout = "540s",
  signal?: AbortSignal,
  stallAfterMs?: number,
) {
  const deadline = Date.now() + durationMs(timeout);
  const pinned = typeof target !== "string";
  let current: string | Job = target;
  const follow = (row: Job): void => {
    if (pinned && typeof current !== "string" && row.turn !== null && row.turn >= (current.turn ?? 0)) current = row;
  };
  for (;;) {
    const observed = await waitOnce(ctx, current, `${Math.max(0, deadline - Date.now())}ms`, signal, stallAfterMs);
    if (signal?.aborted || observed.stalled) return observed;
    if (transportFor(observed, ctx).takeovers && observed.status === "running" && Date.now() < deadline) {
      follow(ctx.store.get(observed.id));
      await new Promise((r) => setTimeout(r, Math.min(50, Math.max(0, deadline - Date.now()))));
      continue;
    }
    if (!autoResumable(ctx, observed)) return observed;
    const sourceTurn = pinned && observed.turn !== null ? { sourceTurn: observed.turn } : {};
    const resumed = await resume(ctx, observed.id, {
      mode: "auto",
      deadline,
      ...(signal ? { signal } : {}),
      ...sourceTurn,
    });
    if (!resumed.resumed) {
      const row = ctx.store.get(observed.id);
      if ((row.host_epoch ?? 1) > (observed.host_epoch ?? 1) && row.status === "running" && Date.now() < deadline) {
        follow(row);
        continue;
      }
      return { ...resumed.job, requests: [] } as ObservedJob;
    }
    current = pinned ? resumed.job : target;
  }
}

const CRASH_REASONS: readonly string[] = ["host_stopped", "provider_exited", "machine_restarted"];

function autoResumable(ctx: Ctx, job: Job): boolean {
  const crashed = job.interruption_reason !== null && CRASH_REASONS.includes(job.interruption_reason);
  return (
    transportFor(job, ctx).takeovers &&
    job.status === "exited" &&
    !job.held_for_inspection &&
    crashed &&
    job.retry_after_interruption !== false &&
    ownedBy(ctx, job) &&
    !stopRequested(ctx, job)
  );
}

async function waitOnce(
  ctx: Ctx,
  target: string | Job,
  timeout: string,
  signal?: AbortSignal,
  stallAfterMs?: number,
): Promise<ObservedJob> {
  const pinned = typeof target !== "string";
  const t = transportFor(typeof target === "string" ? ctx.store.get(target) : target, ctx);
  const job = t.reconcile(ctx, typeof target === "string" ? ctx.store.get(target) : target, { pinned, launch: true });
  if (job.status === "launching") return settleUnsentLaunch(ctx, t, job);
  if (!isActive(job.status) || !job.sent_at) return job;
  const stall = stallAfterMs !== undefined ? { stallAfterMs } : {};
  const outcome = await t.wait(job, { timeoutMs: durationMs(timeout), ...stall, ...(signal ? { signal } : {}) });
  return t.settle(ctx, job, outcome, pinned);
}

/** A launch whose brief was never sent ends once its pane (or host) is proven gone. */
async function settleUnsentLaunch(ctx: Ctx, t: Transport, job: Job): Promise<Job> {
  const unsent = (row: Job) =>
    row.status === "launching" &&
    row.sent_at === null &&
    row.turn === null &&
    row.pending_command_id === null &&
    row.block_id !== null;
  if (!unsent(job)) return job;
  const release = await jobLock(ctx, job.id);
  try {
    const current = ctx.store.get(job.id);
    if (!unsent(current)) return current;
    const gone = await t.unsentGone(ctx, current);
    if (gone === null) return current;
    const stopped = stopRequested(ctx, current);
    return ctx.store.updateIf(
      current.id,
      { ...launchGuard, maxSeq: current.event_seq },
      {
        status: stopped ? "cancelled" : "exited",
        detail: stopped ? "stopped before its brief was sent" : gone,
        finished_at: iso(ctx),
      },
    );
  } finally {
    release();
  }
}

/** Send a follow-up prompt to a finished worker, or add it to a running structured turn. */
export async function followUp(ctx: Ctx, id: string, text: string): Promise<SentJob> {
  const release = await jobLock(ctx, ctx.store.get(id).id);
  try {
    const t = transportFor(ctx.store.get(id), ctx);
    const job = t.reconcile(ctx, ctx.store.get(id));
    if (job.status === "cancelled") throw new Error(`job ${id} was cancelled`);
    if (stopRequested(ctx, job)) throw new Error(`job ${job.id} was stopped; it takes no more input`);
    if (job.status === "launching" && job.sent_at === null) {
      throw new Error(`job ${id} is still launching; its brief has not been sent yet`);
    }
    if (t.takeovers && job.pending_command_id !== null) throw new Error(unresolved(job));
    const closed = new Error(`job ${id} ${t.closedPane}`);
    if (!job.block_id) throw closed;
    const state = await paneState(ctx.rex, job.block_id);
    if (state === "gone") throw closed;
    if (state === "unknown") {
      throw new Error(
        `job ${id}: Rex is unreachable, so its worker pane could not be checked; try again once Rex is back`,
      );
    }
    if (!release.held()) throw new Error("lost the pane lock before sending");
    try {
      return await submit(ctx, t, job, text, null, true);
    } catch (error) {
      throw await t.sendFailure(ctx, job, error);
    }
  } finally {
    release();
  }
}

const unresolved = (job: Job) =>
  `job ${job.id}: the previous send has an unknown outcome; wait or inspect the job before sending another message`;

/** Resume an interrupted job in a new host, or settle it with a report the worker already wrote. */
export async function resume(ctx: Ctx, id: string, opts: ResumeOptions = {}): Promise<ResumeResult> {
  const run = new ResumeRun(opts);
  let release: () => void;
  try {
    release = await jobLock(ctx, ctx.store.get(id).id, "pane", run.lockOpts);
  } catch (error) {
    if (!(error instanceof LockWaitEnded)) throw error;
    const reason = `${run.endedReason(error.why)}: another rex-pack command holds this job`;
    return { job: ctx.store.get(id), action: "none", resumed: false, reason };
  }
  try {
    const t = transportFor(ctx.store.get(id), ctx);
    return await t.resume(ctx, t.reconcile(ctx, ctx.store.get(id)), run);
  } finally {
    release();
  }
}

export interface RecoverEntry {
  id: string;
  action: ResumeDecision["action"] | "skipped";
  resumed: boolean;
  status: JobStatus;
  reason: string | null;
}

/** For a parent that came back: resume each of its jobs whose host or provider died mid-turn. */
export async function recover(ctx: Ctx): Promise<RecoverEntry[]> {
  const out: RecoverEntry[] = [];
  const statuses = ["launching", "running", "blocked", "waiting", "exited"];
  for (const row of ctx.store.list()) {
    const t = transportFor(row, ctx);
    if (!t.takeovers || !ownedBy(ctx, row) || row.retry_after_interruption === false) continue;
    if (!statuses.includes(row.status)) continue;
    let job: Job = row;
    const skip = (reason: string) =>
      out.push({ id: job.id, action: "skipped", resumed: false, status: job.status, reason });
    try {
      if (job.status === "launching" && job.turn === null) {
        job = t.reconcile(ctx, job, { latest: true });
        if (job.status === "launching") continue;
      }
      if (isActive(job.status)) job = await waitOnce(ctx, row.id, "0ms");
      if (!autoResumable(ctx, job)) {
        if (job.status !== "exited") continue;
        skip(
          job.held_for_inspection
            ? "held for inspection"
            : stopRequested(ctx, job)
              ? "stopped"
              : "not interrupted by a crash",
        );
        continue;
      }
      const r = await resume(ctx, job.id, { mode: "auto" });
      out.push({ id: job.id, action: r.action, resumed: r.resumed, status: r.job.status, reason: r.reason });
    } catch (error) {
      skip(errorText(error));
    }
  }
  return out;
}

export async function liveStatus(ctx: Ctx, id: string) {
  const job = ctx.store.get(id);
  return transportFor(job, ctx).status(ctx, job);
}

export function eventTranscript(ctx: Ctx, id: string): string {
  const job = ctx.store.get(id);
  const t = transportFor(job, ctx);
  if (!t.transcript) throw new Error("this pane worker has no structured events");
  return t.transcript(job);
}

export function requestFor(ctx: Ctx, id: string, requestId: string) {
  const job = ctx.store.get(id);
  const t = transportFor(job, ctx);
  const request = t.request(job, requestId);
  return { job, request, respond: (decision: Decision, seq: number) => t.respond(job, requestId, decision, seq) };
}

/** The report for a job the caller already observed (after `wait` or a settled turn). */
export function report(ctx: Ctx, job: Job): string | null {
  return transportFor(job, ctx).report(job);
}

/** Catch up a turn that ended without a `wait` (on the row's own turn), then read its report. */
export async function result(ctx: Ctx, id: string): Promise<{ job: Job; text: string | null }> {
  const job = ctx.store.get(id);
  const t = transportFor(job, ctx);
  const current = await t.catchUp(ctx, job, false);
  return { job: current, text: t.report(current) };
}

/** Close the worker pane. The job's files stay on disk. A pane Rex still lists is reported, not assumed closed. */
export async function cancel(ctx: Ctx, id: string): Promise<Job> {
  return (await stopJob(ctx, ctx.store.get(id), { deliberate: "cli_cancel" })).job;
}

/** INVARIANT: a deliberate stop writes the stop record before it signals the host or closes the pane. */
async function stopJob(
  ctx: Ctx,
  job: Job,
  { deliberate, epoch }: { deliberate: "cli_cancel" | "cli_cleanup" | false; epoch?: number },
): Promise<{ job: Job; stop: "closed" | "unconfirmed"; note: string | null }> {
  if (deliberate) job = await recordStop(ctx, job, deliberate);
  const t = transportFor(job, ctx);
  const opening = job.status === "launching" && job.block_id === null;
  const stop = opening ? "unconfirmed" : await t.stop(job, epoch);
  let current = t.reconcile(ctx, ctx.store.get(job.id));
  if (current.block_id !== job.block_id) return { job: current, stop, note: null };
  if (stop === "unconfirmed") {
    const note = opening ? "the worker pane is still opening; closure is unconfirmed" : t.stopNote(job);
    const row = ctx.store.updateIf(job.id, { turn: current.turn, maxSeq: current.event_seq }, { detail: note });
    return { job: row, stop, note };
  }
  while (current.block_id === job.block_id && nonTerminal.some((status) => current.status === status)) {
    current = ctx.store.updateIf(
      job.id,
      { turn: current.turn, maxSeq: current.event_seq, statuses: nonTerminal },
      {
        status: "cancelled",
        pending_command_id: null,
        finished_at: iso(ctx),
        reset_at: null,
        wait_reason: null,
        ...(current.status === "waiting" ? { detail: null } : {}),
      },
    );
  }
  return { job: current, stop, note: null };
}

export const worktreeOf = (job: Job): Worktree | null =>
  job.branch && job.origin_dir && job.base_commit
    ? { path: job.worktree_root ?? job.workdir, branch: job.branch, base: job.base_commit, origin: job.origin_dir }
    : null;

export interface CleanupResult {
  id: string;
  pane: "closed" | "unconfirmed" | "none";
  worktree: "removed" | "kept" | "none";
  reason: string | null;
}

/** Close only the settled turn the caller observed and keep its report and worktree. */
export async function closeSettledPane(ctx: Ctx, observed: ObservedJob) {
  if (!observed.block_id || !settled.includes(observed.status)) {
    return { job: observed, pane: "none" as CleanupResult["pane"], reason: null as string | null };
  }
  const release = await jobLock(ctx, observed.id);
  try {
    return await closeSettledPaneLocked(ctx, observed);
  } finally {
    release();
  }
}

type Collected =
  | { superseded: true }
  | { superseded: false; job: ObservedJob; text: string | null; closeError?: unknown; readError?: undefined }
  | { superseded: false; job: ObservedJob; text: null; readError: unknown; closeError?: undefined };

/** SAFETY: a settled turn is collected under the job lock a follow-up holds while it sends. */
export async function collectPaneTurn(
  ctx: Ctx,
  launched: Job,
  observed: ObservedJob,
  keep: boolean,
  lockOpts: { deadline?: number; signal?: AbortSignal } = {},
): Promise<Collected> {
  const release = await jobLock(ctx, launched.id, "pane", lockOpts);
  try {
    const current = ctx.store.get(launched.id);
    const mine = current.command_id === launched.command_id && observed.command_id === launched.command_id;
    if (!mine || current.pending_command_id !== null) return { superseded: true };
    const verified: ObservedJob = { ...observed, pending_command_id: current.pending_command_id };
    let text: string | null;
    try {
      text = verified.status === "done" ? report(ctx, verified) : null;
    } catch (readError) {
      return { superseded: false, job: verified, text: null, readError };
    }
    if (keep) return { superseded: false, job: verified, text };
    try {
      return { superseded: false, job: (await closeSettledPaneLocked(ctx, verified)).job, text };
    } catch (closeError) {
      return { superseded: false, job: verified, text, closeError };
    }
  } finally {
    release();
  }
}

async function closeSettledPaneLocked(ctx: Ctx, observed: ObservedJob) {
  const unchanged = { job: observed, pane: "none" as CleanupResult["pane"], reason: null as string | null };
  if (!observed.block_id || !settled.includes(observed.status)) return unchanged;
  const job = ctx.store.get(observed.id);
  if (job.turn !== observed.turn || job.event_seq !== observed.event_seq || !settled.includes(job.status)) {
    return unchanged;
  }
  if (job.held_for_inspection || observed.held_for_inspection) {
    return { ...unchanged, reason: "held for inspection; the worker pane was left open" };
  }
  if (job.block_id === null) return { ...unchanged, job: { ...observed, block_id: null } };
  if (job.block_id !== observed.block_id) return unchanged;
  const state = await paneState(ctx.rex, job.block_id);
  if (state === "unknown") {
    return { ...unchanged, pane: "unconfirmed" as const, reason: "Rex is unreachable; the worker pane was left open" };
  }
  const t = transportFor(job, ctx);
  if (!(await t.canClose(ctx, job, observed, state === "open"))) return unchanged;
  const stopped = await stopJob(ctx, job, { deliberate: false, epoch: observed.host_epoch ?? 1 });
  if (stopped.stop === "unconfirmed") {
    const shown = { ...observed, block_id: stopped.job.block_id, detail: stopped.job.detail };
    return { job: shown, pane: "unconfirmed" as const, reason: stopped.note };
  }
  const guard = { turn: job.turn, maxSeq: job.event_seq, statuses: settled };
  const closed = ctx.store.updateIf(job.id, guard, { block_id: null });
  const pane = state === "open" ? ("closed" as const) : ("none" as const);
  return { job: { ...observed, block_id: closed.block_id }, pane, reason: null };
}

export async function cleanupDone(ctx: Ctx, id: string): Promise<CleanupResult> {
  const release = await jobLock(ctx, ctx.store.get(id).id);
  try {
    const job = ctx.store.get(id);
    const current = await transportFor(job, ctx).catchUp(ctx, job);
    const { pane, reason } = await closeSettledPaneLocked(ctx, current);
    return { id, pane, worktree: worktreeOf(current) ? "kept" : "none", reason };
  } finally {
    release();
  }
}

/** Close the pane and remove rex-pack's worktree once its commits are integrated (or with `force`). */
export async function cleanup(ctx: Ctx, id: string, force = false): Promise<CleanupResult> {
  let job = ctx.store.get(id);
  // A turn that ended without a `wait` keeps its settled status instead of being recorded as cancelled.
  job = await transportFor(job, ctx).catchUp(ctx, job, false);
  let pane: CleanupResult["pane"] = "none";
  if (job.block_id || job.status === "launching") {
    const existed = job.block_id !== null && (await paneState(ctx.rex, job.block_id)) !== "gone";
    const stopped = await stopJob(ctx, job, { deliberate: "cli_cleanup" });
    if (stopped.stop === "unconfirmed") {
      return { id, pane: "unconfirmed", worktree: worktreeOf(job) ? "kept" : "none", reason: stopped.note };
    }
    if (existed) pane = "closed";
    job = ctx.store.update(id, { block_id: null });
  } else {
    job = await recordStop(ctx, job, "cli_cleanup");
  }
  const wt = worktreeOf(job);
  if (!wt) return { id, pane, worktree: "none", reason: null };
  const check = integration(wt);
  if (!check.integrated && !force) return { id, pane, worktree: "kept", reason: check.reason };
  removeWorktree(wt, force);
  ctx.store.update(id, { branch: null, worktree_root: null, origin_dir: null, base_commit: null });
  return { id, pane, worktree: "removed", reason: check.integrated ? check.reason : `forced: ${check.reason}` };
}
