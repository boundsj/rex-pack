// Core job operations: launch, wait, status, result, cancel. Plain functions so a later MCP
// adapter can expose the same calls.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Clock } from "./driver.ts";
import type { Rex, StatusRecord } from "./rex.ts";
import type { Config } from "./config.ts";
import { CLI_DEFAULT, onPath, resolveWorker } from "./workers.ts";
import { Store, type Job } from "./store.ts";
import { PaneTransport } from "./transports/pane.ts";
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

export function transportFor(job: Pick<Job, "transport">, ctx: Pick<Ctx, "rex" | "clock">): PaneTransport {
  if (job.transport !== "pane") throw new Error("structured transport is not available yet");
  return new PaneTransport(ctx.rex, ctx.clock);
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
  if (!ctx.skipInstallCheck && !onPath(worker.command)) {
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
        if (block) ctx.store.update(id, { block_id: block });
        release();
      },
      // A worktree rex-pack just made for this job is a folder made for the task, so trust it.
      trust: !!(opts.trust || wt),
      trustHooks: opts.trustHooks ?? false,
      ...(opts.launchTimeoutMs !== undefined ? { timeoutMs: opts.launchTimeoutMs } : {}),
    });
    const guard = { turn: job.turn, maxSeq: job.event_seq, statuses: ["launching"] as const };
    if (!started.ok) {
      return ctx.store.updateIf(id, guard, {
        block_id: started.block,
        status: started.status,
        detail: started.detail,
        failure: started.failure ?? null,
        finished_at: started.status === "blocked" ? null : iso(ctx),
      });
    }
    const opened = ctx.store.updateIf(id, guard, {
      block_id: started.block,
      ...(started.detail !== undefined ? { detail: [job.detail, started.detail].filter(Boolean).join("; ") } : {}),
    });
    if (opened.status !== "launching") return opened;

    try {
      return await submit(ctx, opened, `Read ${briefPath(job)} and do what it says.`, opened.detail);
    } catch (e) {
      return ctx.store.updateIf(id, guard, { status: "error", detail: (e as Error).message, finished_at: iso(ctx) });
    }
  } finally {
    release();
  }
}

/** Wait for the current turn to finish, need a person, or reach the timeout. */
export async function wait(ctx: Ctx, id: string, timeout = "540s"): Promise<Job> {
  const job = ctx.store.get(id);
  if ((job.status !== "running" && job.status !== "blocked") || !job.sent_at) return job;
  const outcome = await transportFor(job, ctx).wait(job, { timeoutMs: durationMs(timeout) });
  const waiting = outcome.status === "running" || outcome.status === "blocked";
  return ctx.store.updateIf(id, { turn: outcome.turn, maxSeq: outcome.seq, statuses: activeTurn }, {
    status: outcome.status,
    detail: outcome.detail,
    failure: outcome.failure ?? null,
    finished_at: waiting ? null : iso(ctx),
    event_seq: outcome.seq,
    ...(outcome.model !== undefined ? { model: outcome.model } : {}),
  });
}

async function submit(ctx: Ctx, job: Job, text: string, detail: string | null): Promise<Job> {
  const commandId = randomUUID();
  const { turn, sentAt } = await transportFor(job, ctx).send(job, text, commandId);
  return ctx.store.updateIf(job.id, { turn: job.turn, maxSeq: job.event_seq }, {
    status: "running",
    turn,
    command_id: commandId,
    // Pane jobs have no event log. Use the sequence as a generation for each submitted prompt.
    event_seq: job.event_seq + 1,
    sent_at: new Date(sentAt).toISOString(),
    finished_at: null,
    failure: null,
    detail,
  });
}

/** Send a follow-up prompt to a finished worker and mark it running again. */
export async function followUp(ctx: Ctx, id: string, text: string): Promise<Job> {
  const job = ctx.store.get(id);
  if (job.status === "cancelled") throw new Error(`job ${id} was cancelled`);
  return submit(ctx, job, text, null);
}

export async function liveStatus(ctx: Ctx, id: string): Promise<{ job: Job; pane: (StatusRecord & { alive: boolean }) | null }> {
  const job = ctx.store.get(id);
  return { job, pane: await transportFor(job, ctx).live(job) };
}

export function result(ctx: Ctx, id: string): { job: Job; text: string | null } {
  const job = ctx.store.get(id);
  const p = resultPath(job);
  return { job, text: existsSync(p) ? readFileSync(p, "utf8") : null };
}

/** Close the worker pane. The job's files stay on disk. A pane Rex still lists afterwards is reported, not assumed closed. */
export async function cancel(ctx: Ctx, id: string): Promise<Job> {
  return (await stopJob(ctx, ctx.store.get(id))).job;
}

async function stopJob(ctx: Ctx, job: Job): Promise<{ job: Job; stop: "closed" | "unconfirmed"; note: string | null }> {
  const stop = await transportFor(job, ctx).stop(job);
  // A send may have updated the row while Rex was closing this same pane.
  let current = ctx.store.get(job.id);
  if (current.block_id !== job.block_id) return { job: current, stop, note: null };
  if (stop === "unconfirmed") {
    const note = `asked Rex to close ${job.block_id}, but it is still listed; it may still be running`;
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

/** A cross-process lock (a directory) around opening a pane. Stale after 30s. */
async function layoutLock(ctx: Ctx): Promise<() => void> {
  const dir = join(ctx.stateDir, "layout.lock");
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
      if (Date.now() > deadline) throw new Error(`could not take the pane layout lock ${dir}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
