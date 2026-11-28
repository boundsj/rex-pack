// Core job operations: launch, wait, status, result, cancel. Plain functions so a later MCP
// adapter can expose the same calls.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DriverStatus, LaunchExit, SendExit, WaitExit, type RunDriver } from "./driver.ts";
import { resolveProvider } from "./providers.ts";
import { Store, type Job } from "./store.ts";

export interface Ctx {
  store: Store;
  driver: RunDriver;
  stateDir: string;
  parentBlock: string;
  now?: () => Date;
}

export function defaultStateDir(): string {
  const base = process.env.REX_PACK_STATE_DIR ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "rex-pack");
  mkdirSync(join(base, "jobs"), { recursive: true, mode: 0o700 });
  return realpathSync(base);
}

const iso = (ctx: Ctx) => (ctx.now?.() ?? new Date()).toISOString();

export const resultPath = (job: Pick<Job, "job_dir">) => join(job.job_dir, "result.md");
export const briefPath = (job: Pick<Job, "job_dir">) => join(job.job_dir, "brief.md");
export const screenPath = (job: Pick<Job, "job_dir">) => join(job.job_dir, "screen.txt");

export function renderBrief(task: string, job: Pick<Job, "id" | "workdir" | "job_dir" | "provider" | "model">): string {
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
a line \`Model: <your exact model ID>\`.

## Rules

- Stay within the task and the directory above. Do not touch other repositories.
- Do not rename the Rex session or tab.
- Write the report file last, then end your turn without asking follow-up questions.
`;
}

function newId(ctx: Ctx, provider: string): string {
  const t = (ctx.now?.() ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
  return `${provider}-${t}-${randomBytes(3).toString("hex")}`;
}

export interface LaunchOptions {
  provider: string;
  task: string;
  workdir: string;
  model?: string;
  label?: string;
  /** Confirm the worker's folder-trust dialog when it names workdir (only for a directory made for the task or the user's own project). */
  trust?: boolean;
  /** Placement passed to the driver, e.g. ["--tab", "workers"]. */
  placement?: string[];
  launchTimeout?: string;
}

/** Open a worker pane, wait until it is ready, and send it the brief. Returns the job record. */
export async function launch(ctx: Ctx, opts: LaunchOptions): Promise<Job> {
  const provider = resolveProvider(opts.provider);
  const model = opts.model ?? provider.defaultModel;
  const workdir = realpathSync(resolve(opts.workdir));
  if (!statSync(workdir).isDirectory()) throw new Error(`${workdir} is not a directory`);

  const id = newId(ctx, provider.id);
  const jobDir = join(ctx.stateDir, "jobs", id);
  mkdirSync(jobDir, { recursive: true, mode: 0o700 });

  const job: Job = {
    id,
    parent_block: ctx.parentBlock,
    block_id: null,
    provider: provider.id,
    model,
    label: opts.label ?? id,
    workdir,
    job_dir: jobDir,
    status: "launching",
    detail: null,
    created_at: iso(ctx),
    sent_at: null,
    finished_at: null,
  };
  writeFileSync(briefPath(job), renderBrief(opts.task, job));
  ctx.store.insert(job);

  const spec = provider.launch({ model, jobDir });
  const args = ["launch", "-d", workdir, "-l", job.label, "--agent", spec.agent, "--kind", spec.kind, "--no-cage"];
  if (opts.trust) args.push("--trust");
  args.push("--timeout", opts.launchTimeout ?? "120s", ...(opts.placement ?? []), "--", ...spec.args);

  const res = await ctx.driver(args);
  const block = res.stdout.trim().split("\n").pop()?.trim() || null;
  writeFileSync(join(jobDir, "launch.log"), `$ ${args.join(" ")}\nexit ${res.code}\n${res.stdout}\n${res.stderr}`);

  if (res.code !== LaunchExit.ready) {
    const status = res.code === LaunchExit.dialog ? "blocked" : res.code === LaunchExit.exited ? "exited" : "error";
    return ctx.store.update(id, { block_id: block, status, detail: `launch exit ${res.code}: ${lastLine(res.stderr)}`, finished_at: status === "blocked" ? null : iso(ctx) });
  }
  ctx.store.update(id, { block_id: block });

  const send = await ctx.driver(["send", block!, `Read ${briefPath(job)} and do what it says.`]);
  if (send.code !== SendExit.sent) {
    return ctx.store.update(id, { status: send.code === SendExit.exited ? "exited" : "error", detail: `send exit ${send.code}: ${lastLine(send.stderr)}` });
  }
  return ctx.store.update(id, { status: "running", sent_at: iso(ctx) });
}

/** Wait for the job's current turn. Returns when it finishes, needs a person, or the timeout passes (status stays running). */
export async function wait(ctx: Ctx, id: string, timeout = "540s"): Promise<Job> {
  const job = ctx.store.get(id);
  if (!["running", "blocked"].includes(job.status) || !job.block_id) return job;
  const spec = resolveProvider(job.provider).launch({ model: job.model, jobDir: job.job_dir });

  const args = ["wait", job.block_id, "--timeout", timeout];
  if (spec.approveWritesInJobDir) args.push("--approve-in", job.job_dir);
  const res = await ctx.driver(args);
  const out = (res.stdout.trim() || lastLine(res.stderr)) || null;
  await saveScreen(ctx, job);

  switch (res.code) {
    case WaitExit.done:
      return existsSync(resultPath(job))
        ? ctx.store.update(id, { status: "done", detail: out, finished_at: iso(ctx) })
        : ctx.store.update(id, { status: "no_result", detail: `turn ended (${out}) without ${resultPath(job)}`, finished_at: iso(ctx) });
    case WaitExit.blocked:
      return ctx.store.update(id, { status: "blocked", detail: out });
    case WaitExit.timeout:
      return ctx.store.update(id, { status: "running", detail: out });
    case WaitExit.exited:
      return ctx.store.update(id, { status: existsSync(resultPath(job)) ? "done" : "exited", detail: out, finished_at: iso(ctx) });
    default:
      return ctx.store.update(id, { status: "error", detail: `wait exit ${res.code}: ${out}`, finished_at: iso(ctx) });
  }
}

/** Send a follow-up prompt to a finished or blocked worker and mark it running again. */
export async function followUp(ctx: Ctx, id: string, text: string): Promise<Job> {
  const job = ctx.store.get(id);
  if (!job.block_id) throw new Error(`job ${id} has no pane`);
  const res = await ctx.driver(["send", job.block_id, text]);
  if (res.code !== SendExit.sent) throw new Error(`send exit ${res.code}: ${lastLine(res.stderr)}`);
  return ctx.store.update(id, { status: "running", sent_at: iso(ctx), finished_at: null, detail: null });
}

export async function liveStatus(ctx: Ctx, id: string): Promise<{ job: Job; pane: DriverStatus | null }> {
  const job = ctx.store.get(id);
  if (!job.block_id) return { job, pane: null };
  const res = await ctx.driver(["status", job.block_id]);
  if (res.code !== 0) return { job, pane: null };
  const parsed = DriverStatus.safeParse(JSON.parse(res.stdout));
  return { job, pane: parsed.success ? parsed.data : null };
}

export function result(ctx: Ctx, id: string): { job: Job; text: string | null } {
  const job = ctx.store.get(id);
  const p = resultPath(job);
  return { job, text: existsSync(p) ? readFileSync(p, "utf8") : null };
}

/** Close the worker pane. The job's files stay on disk. */
export async function cancel(ctx: Ctx, id: string): Promise<Job> {
  const job = ctx.store.get(id);
  if (job.block_id) {
    await saveScreen(ctx, job);
    await ctx.driver(["close", job.block_id]);
  }
  const terminal = ["done", "no_result", "error", "exited"].includes(job.status);
  return ctx.store.update(id, terminal ? {} : { status: "cancelled", finished_at: iso(ctx) });
}

async function saveScreen(ctx: Ctx, job: Job): Promise<void> {
  if (!job.block_id) return;
  const res = await ctx.driver(["screen", job.block_id, "400"]);
  if (res.code === 0) writeFileSync(screenPath(job), res.stdout);
}

function lastLine(s: string): string {
  return s.trim().split("\n").filter(Boolean).pop() ?? "";
}
