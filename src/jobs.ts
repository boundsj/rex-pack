// Core job operations: launch, wait, status, result, cancel. Plain functions so a later MCP
// adapter can expose the same calls.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Clock } from "./driver.ts";
import type { Rex } from "./rex.ts";
import type { Config } from "./config.ts";
import { paneLockDirectory, SHUTDOWN_CODE } from "./host/host.ts";
import type { PendingRequest } from "./host/protocol.ts";
import { Failure, type Decision } from "./host/session.ts";
import { CLI_DEFAULT, onPath, resolveWorker } from "./workers.ts";
import { Store, type Job, type JobStatus } from "./store.ts";
import { HostTransport } from "./transports/host.ts";
import { PaneTransport } from "./transports/pane.ts";
import type { TurnOutcome } from "./transport.ts";
import { createWorktree, integration, removeWorktree, type Worktree } from "./worktrees.ts";

export interface Ctx {
  store: Store;
  rex: Rex;
  clock?: Clock;
  stateDir: string;
  parentBlock: string;
  config: Config;
  now?: () => Date;
  /** Tests: don't require the worker command on PATH. */
  skipInstallCheck?: boolean;
  /** Provider decision policy passed to structured launches. */
  hostOptions?: ConstructorParameters<typeof HostTransport>[2];
}

export function defaultStateDir(): string {
  const base = process.env.REX_PACK_STATE_DIR ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "rex-pack");
  mkdirSync(join(base, "jobs"), { recursive: true, mode: 0o700 });
  return realpathSync(base);
}

const iso = (ctx: Ctx) => (ctx.now?.() ?? new Date()).toISOString();

export const resultPath = (job: Pick<Job, "job_dir">) => join(job.job_dir, "result.md");
export const briefPath = (job: Pick<Job, "job_dir">) => join(job.job_dir, "brief.md");
export { screenPath } from "./transports/pane.ts";

export function renderBrief(task: string, job: Pick<Job, "id" | "workdir" | "job_dir" | "provider" | "model" | "branch">): string {
  const place = job.branch
    ? `- This directory is a git worktree made for you alone, on branch \`${job.branch}\`. When you are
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

${task.trim()}

## Report (required)

When you are finished, or if you cannot finish, write your complete final report as Markdown to
this exact absolute path:

    ${resultPath(job)}

Put everything the requesting agent needs in that file: the answer or summary of what you did,
files you changed, commands you ran and their outcomes, and anything left unresolved. The file
is the only thing returned to the requester; your terminal screen is not. Start the report with
a line \`Model: <your exact model ID>\` (the model you are actually running on).

## Rules

- Stay within the task and the directory above. Do not touch other repositories.
${place}
- Do not rename the Rex session or tab.
- Write the report file last, then end your turn without asking follow-up questions.
`;
}

function newId(ctx: Ctx, provider: string): string {
  const t = (ctx.now?.() ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
  return `${provider}-${t}-${randomBytes(3).toString("hex")}`;
}

export interface LaunchOptions {
  /** Worker name: a built-in (claude, codex, agy, grok, muse) or one from the config file. */
  worker: string;
  task: string;
  workdir: string;
  /** Model ID to pass through. Omit to use the config default, else the CLI's own default. */
  model?: string;
  effort?: string;
  label?: string;
  /** Confirm the worker's folder-trust dialog when it names workdir (only for a directory made for the task or the user's own project). */
  trust?: boolean;
  trustHooks?: boolean;
  /** Run in a new git worktree (branch rex-pack/<id>) made from workdir's checkout, instead of workdir itself. */
  worktree?: boolean;
  launchTimeoutMs?: number;
}

export function transportFor(job: Pick<Job, "transport">, ctx: Ctx): PaneTransport | HostTransport {
  return job.transport === "host"
    ? new HostTransport(ctx.rex, ctx.stateDir, ctx.hostOptions)
    : new PaneTransport(ctx.rex, ctx.clock);
}

const activeTurn = ["running", "blocked"] as const;
const nonTerminal = ["launching", ...activeTurn] as const;

/** Seconds from "540s", "9m", or a plain number of seconds. */
export function durationMs(d: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(d.trim());
  if (!m) throw new Error(`bad duration "${d}" (use e.g. 540s or 9m)`);
  const n = Number(m[1]);
  return n * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] ?? "s"] ?? 1000);
}

/** Open a worker pane, wait until it is ready, and send it the brief. Returns the job record. */
export async function launch(ctx: Ctx, opts: LaunchOptions): Promise<Job> {
  const worker = resolveWorker(opts.worker, ctx.config, opts.model, opts.effort);
  const transport = transportFor({ transport: worker.transport === "structured" ? "host" : "pane" }, ctx);
  if (transport.name === "pane" && !ctx.skipInstallCheck && !onPath(worker.command)) {
    throw new Error(`${worker.adapter.label} isn't installed here: \`${worker.command}\` is not on PATH (see \`rex-pack workers\`)`);
  }
  const startDir = realpathSync(resolve(opts.workdir));
  if (!statSync(startDir).isDirectory()) throw new Error(`${startDir} is not a directory`);

  const id = newId(ctx, worker.name);
  const jobDir = join(ctx.stateDir, "jobs", id);
  mkdirSync(jobDir, { recursive: true, mode: 0o700 });
  const wt = opts.worktree ? createWorktree(startDir, id, join(ctx.stateDir, "worktrees")) : null;
  const workdir = wt ? realpathSync(wt.path) : startDir;

  const job: Job = {
    id,
    parent_block: ctx.parentBlock,
    block_id: null,
    provider: worker.adapter.name,
    model: worker.model ?? CLI_DEFAULT,
    label: opts.label ?? id,
    workdir,
    job_dir: jobDir,
    status: "launching",
    detail: wt?.originDirty ? `worktree made from ${wt.base.slice(0, 12)}; your uncommitted changes in ${wt.origin} are not in it` : null,
    created_at: iso(ctx),
    sent_at: null,
    finished_at: null,
    transport: transport.name,
    turn: null,
    command_id: null,
    event_seq: 0,
    failure: null,
    origin_dir: wt?.origin ?? null,
    branch: wt?.branch ?? null,
    base_commit: wt?.base ?? null,
  };
  writeFileSync(briefPath(job), renderBrief(opts.task, job));
  ctx.store.insert(job);

  // Layout: you on the left, workers in one column on the right, in launch order. The lock makes
  // parallel launches take turns, so each sees the pane opened before it.
  const release = await layoutLock(ctx);
  let anchor = ctx.parentBlock;
  let split: "right" | "below" = "right";
  const guard = { turn: job.turn, maxSeq: job.event_seq, statuses: ["launching"] as const };
  try {
    for (const j of ctx.store.list(ctx.parentBlock).reverse()) {
      if (j.id !== id && j.block_id && (await ctx.rex.exists(j.block_id))) {
        anchor = j.block_id;
        split = "below";
        break;
      }
    }
    const started = await transport.launch(job, {
      worker,
      anchor,
      split,
      opened: (block) => {
        if (block) ctx.store.updateIf(id, guard, { block_id: block });
        release();
      },
      // A worktree rex-pack just made for this job is a folder made for the task, so trust it.
      trust: !!(opts.trust || wt),
      trustHooks: opts.trustHooks ?? false,
      ...(opts.launchTimeoutMs !== undefined ? { timeoutMs: opts.launchTimeoutMs } : {}),
    });
    if (!started.ok) {
      return ctx.store.updateIf(id, guard, {
        block_id: started.block,
        status: started.status,
        detail: started.detail,
        failure: started.failure ?? null,
        finished_at: started.status === "blocked" ? null : iso(ctx),
      });
    }
    const ready = transport.name === "host" ? transport.events(job).find((event) => event.type === "session.ready") : undefined;
    const warnings = ready?.effective.warnings;
    const detail = [job.detail, started.detail, ...(Array.isArray(warnings) ? warnings.filter((w) => typeof w === "string") : [])]
      .filter(Boolean).join("; ") || null;
    const opened = ctx.store.updateIf(id, guard, {
      block_id: started.block,
      detail,
    });
    if (opened.status !== "launching") return opened;

    try {
      return await submit(ctx, transport, opened, `Read ${briefPath(job)} and do what it says.`, opened.detail);
    } catch (e) {
      const typed = Failure.safeParse(e);
      return ctx.store.updateIf(id, guard, {
        status: "error", detail: typed.success ? typed.data.message : String(e instanceof Error ? e.message : e),
        failure: typed.success ? typed.data : null, finished_at: iso(ctx),
      });
    }
  } finally {
    release();
  }
}

export type ObservedJob = Job & { requests?: PendingRequest[] };

function outcomeFields(ctx: Ctx, outcome: TurnOutcome) {
  const waiting = outcome.status === "running" || outcome.status === "blocked";
  return {
    status: outcome.status,
    detail: outcome.detail,
    failure: outcome.failure ?? null,
    finished_at: waiting ? null : iso(ctx),
    event_seq: outcome.seq,
    ...(outcome.model !== undefined ? { model: outcome.model } : {}),
  };
}

function isShutdown(transport: HostTransport, job: Job, outcome: TurnOutcome): boolean {
  return transport.events(job).some((event) => event.type === "turn.ended" && event.seq === outcome.seq
    && event.status === "interrupted" && event.failure?.code === SHUTDOWN_CODE);
}

/** Wait for one turn. Passing the launch row lets run pin that turn before any follow-up. */
export async function wait(ctx: Ctx, target: string | Job, timeout = "540s"): Promise<ObservedJob> {
  const job = typeof target === "string" ? ctx.store.get(target) : target;
  if ((job.status !== "running" && job.status !== "blocked") || !job.sent_at) return job;
  const transport = transportFor(job, ctx);
  const outcome = await transport.wait(job, { timeoutMs: durationMs(timeout) });
  if (transport.name === "host" && isShutdown(transport, job, outcome)) {
    const current = ctx.store.get(job.id);
    return { ...(current.turn === job.turn ? current : job), requests: [] };
  }
  const fields = outcomeFields(ctx, outcome);
  const current = ctx.store.updateIf(job.id, { turn: outcome.turn, maxSeq: outcome.seq, statuses: activeTurn }, fields);
  if (transport.name === "pane") return current;
  if (current.turn !== outcome.turn) {
    return { ...job, ...fields, requests: outcome.requests ?? [] };
  }
  if (current.event_seq > outcome.seq && activeTurn.some((status) => status === current.status)) {
    const live = await transport.live(current);
    return { ...current, requests: live.requests.filter((request) => request.turn === current.turn) };
  }
  return { ...current, requests: current.status === outcome.status ? outcome.requests ?? [] : [] };
}

async function submit(ctx: Ctx, transport: ReturnType<typeof transportFor>, job: Job, text: string, detail: string | null): Promise<Job> {
  const commandId = randomUUID();
  const { turn, sentAt } = await transport.send(job, text, commandId);
  const accepted = transport.name === "host" ? transport.acceptedCommand(job, commandId) : undefined;
  if (transport.name === "host" && (!accepted || accepted.turn !== turn)) {
    throw new Error("host did not record the accepted command");
  }
  const seq = accepted?.seq ?? job.event_seq + 1;
  const fields = {
    status: "running" as const,
    turn,
    command_id: commandId,
    // Pane jobs have no event log. Use the sequence as a generation for each submitted prompt.
    event_seq: seq,
    sent_at: new Date(sentAt).toISOString(),
    finished_at: null,
    failure: null,
    detail,
  };
  if (!accepted) return ctx.store.updateIf(job.id, { turn: job.turn, maxSeq: job.event_seq }, fields);

  // Two accepted sends can return in either order. Advance from any older row, never regress it.
  let current = ctx.store.get(job.id);
  while ((current.turn ?? 0) < accepted.turn && current.event_seq < seq && current.status !== "cancelled") {
    current = ctx.store.updateIf(job.id, { turn: current.turn, maxSeq: seq - 1 }, fields);
  }
  return current;
}

/** Send a follow-up prompt to a finished worker and mark it running again. */
export async function followUp(ctx: Ctx, id: string, text: string): Promise<Job> {
  const release = await takeLock(paneLockDirectory(ctx.stateDir, ctx.store.get(id).id));
  try {
    const job = ctx.store.get(id);
    if (job.status === "cancelled") throw new Error(`job ${id} was cancelled`);
    const transport = transportFor(job, ctx);
    const closed = () => transport.name === "host"
      ? `job ${id} cannot resume because its worker pane is closed`
      : `job ${id} has a closed worker pane`;
    const block = job.block_id;
    if (!block || !(await ctx.rex.exists(block))) throw new Error(closed());
    try {
      return await submit(ctx, transport, job, text, null);
    } catch (error) {
      if (!(await ctx.rex.exists(block))) throw new Error(closed());
      if (transport.name === "host" && !(await transport.live(job)).alive) {
        throw new Error(`job ${id} cannot resume because its host has exited`);
      }
      throw error;
    }
  } finally {
    release();
  }
}

export async function liveStatus(ctx: Ctx, id: string) {
  const job = ctx.store.get(id);
  const transport = transportFor(job, ctx);
  if (transport.name === "pane") return { job, pane: await transport.live(job), requests: [], failure: job.failure };

  const pane = await transport.live(job);
  const requests = pane.requests.filter((request) => request.turn === job.turn);
  const outcome = pane.outcome;
  const active = activeTurn.some((status) => status === job.status);
  let observed = job;
  if (active && outcome && !isShutdown(transport, job, outcome)) {
    observed = { ...job, ...outcomeFields(ctx, outcome) };
  } else if (active && !outcome && pane.alive) {
    const blocked = requests.some((request) => request.blocking);
    if (blocked) observed = { ...job, status: "blocked", detail: "waiting for a response" };
    else if (job.status === "blocked") observed = { ...job, status: "running", detail: null };
  }
  return { job: observed, pane, requests: active && !outcome ? requests : [], failure: observed.failure };
}

export function eventTranscript(ctx: Ctx, id: string): string {
  const job = ctx.store.get(id);
  const transport = transportFor(job, ctx);
  if (transport.name === "pane") throw new Error("this pane worker has no structured events");
  return transport.transcript(job);
}

export function requestFor(ctx: Ctx, id: string, requestId: string) {
  const job = ctx.store.get(id);
  const transport = transportFor(job, ctx);
  if (transport.name === "pane") throw new Error("answer it in the worker pane");
  const opened = transport.events(job).find((event) => event.type === "request.opened" && event.request.id === requestId);
  if (!opened || opened.type !== "request.opened") throw new Error(`unknown request ${requestId}`);
  return { job, request: opened.request, respond: (decision: Decision, seq: number) => transport.respond(job, requestId, decision, seq) };
}

export function result(ctx: Ctx, target: string | Job): { job: Job; text: string | null } {
  const job = typeof target === "string" ? ctx.store.get(target) : target;
  const transport = transportFor(job, ctx);
  if (transport.name === "host" && job.turn === null) return { job, text: null };
  const p = transport.name === "host" && job.turn !== null ? transport.reportPath(job, job.turn) : resultPath(job);
  try {
    return { job, text: readFileSync(p, "utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { job, text: null };
  }
}

/** Close the worker pane. The job's files stay on disk. A pane Rex still lists afterwards is reported, not assumed closed. */
export async function cancel(ctx: Ctx, id: string): Promise<Job> {
  return (await stopJob(ctx, ctx.store.get(id))).job;
}

async function stopJob(ctx: Ctx, job: Job): Promise<{ job: Job; stop: "closed" | "unconfirmed"; note: string | null }> {
  const stop = job.status === "launching" && job.block_id === null ? "unconfirmed" : await transportFor(job, ctx).stop(job);
  // A send may have updated the row while Rex was closing this same pane.
  let current = ctx.store.get(job.id);
  if (current.block_id !== job.block_id) return { job: current, stop, note: null };
  if (stop === "unconfirmed") {
    const note = job.block_id === null && job.status === "launching"
      ? "the worker pane is still opening; closure is unconfirmed"
      : job.transport === "host" ? "host shutdown or provider exit is unconfirmed; the worker may still be running"
      : `asked Rex to close ${job.block_id}, but it is still listed; it may still be running`;
    return { job: ctx.store.updateIf(job.id, { turn: current.turn, maxSeq: current.event_seq }, { detail: note }), stop, note };
  }
  while (current.block_id === job.block_id && nonTerminal.some((status) => current.status === status)) {
    current = ctx.store.updateIf(job.id, { turn: current.turn, maxSeq: current.event_seq, statuses: nonTerminal }, {
      status: "cancelled",
      finished_at: iso(ctx),
    });
  }
  return { job: current, stop, note: null };
}

const worktreeOf = (job: Job): Worktree | null =>
  job.branch && job.origin_dir && job.base_commit ? { path: job.workdir, branch: job.branch, base: job.base_commit, origin: job.origin_dir } : null;

export interface CleanupResult {
  id: string;
  pane: "closed" | "unconfirmed" | "none";
  worktree: "removed" | "kept" | "none";
  reason: string | null;
}

const settled: readonly JobStatus[] = ["done", "no_result", "error", "exited"];

/** Close only the settled turn the caller observed and keep its report and worktree. */
export async function closeSettledPane(ctx: Ctx, observed: ObservedJob): Promise<{
  job: ObservedJob; pane: CleanupResult["pane"]; reason: string | null;
}> {
  const unchanged = { job: observed, pane: "none" as const, reason: null };
  if (!observed.block_id || !settled.includes(observed.status)) return unchanged;

  const release = await takeLock(paneLockDirectory(ctx.stateDir, observed.id));
  try {
    const job = ctx.store.get(observed.id);
    if (job.turn !== observed.turn || job.event_seq !== observed.event_seq || !settled.includes(job.status)) return unchanged;
    if (job.block_id === null) return { ...unchanged, job: { ...observed, block_id: null } };
    if (job.block_id !== observed.block_id) return unchanged;
    const existed = await ctx.rex.exists(job.block_id);
    const transport = transportFor(job, ctx);
    if (transport.name === "host" && transport.events(job).some((event) =>
      event.type === "turn.accepted" && event.turn > (job.turn ?? 0))) return unchanged;

    const stopped = await stopJob(ctx, job);
    const withPane = (row: Job) => ({ ...observed, block_id: row.block_id, detail: row.detail });
    if (stopped.stop === "unconfirmed") {
      return { job: withPane(stopped.job), pane: "unconfirmed", reason: stopped.note };
    }
    const closed = ctx.store.updateIf(job.id, { turn: job.turn, maxSeq: job.event_seq, statuses: settled }, { block_id: null });
    return { job: withPane(closed), pane: existed ? "closed" : "none", reason: null };
  } finally {
    release();
  }
}

export async function cleanupDone(ctx: Ctx, id: string): Promise<CleanupResult> {
  const job = ctx.store.get(id);
  const { pane, reason } = await closeSettledPane(ctx, job);
  return { id, pane, worktree: worktreeOf(job) ? "kept" : "none", reason };
}

/**
 * Close the job's pane and, if rex-pack made a worktree for it, remove the worktree and its branch
 * once every change the worker committed is in the checkout it came from. Unintegrated or
 * uncommitted work keeps the worktree (and the job stays listed) unless force is set.
 */
export async function cleanup(ctx: Ctx, id: string, force = false): Promise<CleanupResult> {
  let job = ctx.store.get(id);
  let pane: CleanupResult["pane"] = "none";
  if (job.block_id) {
    const existed = await ctx.rex.exists(job.block_id);
    const stopped = await stopJob(ctx, job);
    if (stopped.stop === "unconfirmed") {
      return { id, pane: "unconfirmed", worktree: worktreeOf(job) ? "kept" : "none", reason: stopped.note };
    }
    if (existed) pane = "closed";
    job = ctx.store.update(id, { block_id: null });
  }
  const wt = worktreeOf(job);
  if (!wt) return { id, pane, worktree: "none", reason: null };
  const check = integration(wt);
  if (!check.integrated && !force) return { id, pane, worktree: "kept", reason: check.reason };
  removeWorktree(wt, force);
  ctx.store.update(id, { branch: null, origin_dir: null, base_commit: null });
  return { id, pane, worktree: "removed", reason: check.integrated ? check.reason : `forced: ${check.reason}` };
}

function layoutLock(ctx: Ctx): Promise<() => void> {
  return takeLock(join(ctx.stateDir, "layout.lock"));
}

/** Cross-process lock. Recover a lock left by an interrupted CLI after 30s. */
async function takeLock(dir: string): Promise<() => void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      mkdirSync(dir);
      let released = false;
      return () => {
        if (!released) rmSync(dir, { recursive: true, force: true });
        released = true;
      };
    } catch {
      try {
        if (Date.now() - statSync(dir).mtimeMs > 30_000) rmSync(dir, { recursive: true, force: true });
      } catch {
        // gone already
      }
      if (Date.now() > deadline) throw new Error(`could not take the pane lock ${dir}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
