// Shared command operations: the business logic behind each CLI command, used by both the CLI
// (src/cli.ts) and the MCP server so the two never drift. Nothing here writes to stdout or stderr.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cliRex } from "./rex.ts";
import { emptyReport, prune, pruneHint, type PruneReport } from "./prune.ts";
import {
  cleanup, cleanupDone, closeSettledPane, durationMs, eventTranscript, launch, liveStatus, requestFor, result, resume, stateRoot, wait,
  type CleanupResult, type Ctx, type LaunchOptions, type ObservedJob, type ResumeResult,
} from "./jobs.ts";
import { configPath, loadConfig, saveConfig, setField, type Config } from "./config.ts";
import type { Decision } from "./host/session.ts";
import { AcpSession } from "./providers/acp.ts";
import { checkClaudeAuthStatus, claudeConfigDirEnv, claudeEnvironment } from "./providers/claude-auth.ts";
import { grokAcp, listWorkers, onPath, resolveWorker, type Worker } from "./workers.ts";
import { listPlaybooks, playbooksDir, removePlaybook, type PlaybookListing, type PlaybookRemoval } from "./playbooks.ts";
import { Store, type Job } from "./store.ts";
import { MAX_USAGE_TIMEOUT_MS, MIN_USAGE_TIMEOUT_MS, UsageSelectionError, usage } from "./usage/index.ts";
import type { UsageReport } from "./usage/types.ts";

/** How a set of observed jobs ended, in the CLI's exit-code priority order. */
export type Outcome = "done" | "blocked" | "waiting" | "running" | "failed";

const FAILED = ["error", "no_result", "exited", "cancelled"];

/** The CLI exit code for wait/run: 10 blocked, 11 failed, 12 waiting, 124 running, else 0. */
export function exitFor(jobs: Pick<Job, "status">[]): number {
  if (jobs.some((j) => j.status === "blocked")) return 10;
  if (jobs.some((j) => FAILED.includes(j.status))) return 11;
  if (jobs.some((j) => j.status === "waiting")) return 12;
  if (jobs.some((j) => j.status === "running" || j.status === "launching")) return 124;
  return 0;
}

/** The same priority as exitFor, as a name. */
export function outcomeFor(jobs: Pick<Job, "status">[]): Outcome {
  switch (exitFor(jobs)) {
    case 10: return "blocked";
    case 11: return "failed";
    case 12: return "waiting";
    case 124: return "running";
    default: return "done";
  }
}

export type JobWithRequests = ObservedJob & { requests: NonNullable<ObservedJob["requests"]> };

/** An observed job with its pending requests always present (empty when there are none). */
export const withRequests = (job: ObservedJob): JobWithRequests => ({ ...job, requests: job.requests ?? [] });

/** A wait length: a duration string (e.g. "540s") or milliseconds. Default 540s. */
export interface TimeoutOption {
  timeout?: string;
  timeoutMs?: number;
}

const timeoutArg = (o: TimeoutOption): string | undefined => (o.timeoutMs !== undefined ? `${o.timeoutMs}ms` : o.timeout);

// --- workers -------------------------------------------------------------------------------

/** Whether the optional Claude Agent SDK can be imported. */
export function sdkInstalled(): boolean {
  try {
    import.meta.resolve("@anthropic-ai/claude-agent-sdk");
    return true;
  } catch {
    return false;
  }
}

interface ProbeRun {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

/** Run a short probe without blocking the event loop: no stdin, captured output, killed at the timeout. */
function probe(command: string, args: string[], opts: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number; maxBuffer: number }): Promise<ProbeRun> {
  return new Promise((done) => {
    let stdout = "";
    let stderr = "";
    let error: Error | undefined;
    let finished = false;
    const finish = (run: ProbeRun) => {
      if (finished) return;
      finished = true;
      done(run);
    };
    let child;
    try {
      child = spawn(command, args, {
        env: opts.env, cwd: opts.cwd, timeout: opts.timeoutMs, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      finish({ status: null, signal: null, stdout, stderr, error: e instanceof Error ? e : new Error(String(e)) });
      return;
    }
    const collect = (which: "stdout" | "stderr") => (chunk: string) => {
      if (which === "stdout") stdout += chunk;
      else stderr += chunk;
      if (!error && (stdout.length > opts.maxBuffer || stderr.length > opts.maxBuffer)) {
        error = new Error(`${which} maxBuffer exceeded`);
        child.kill("SIGKILL");
      }
    };
    child.stdout.setEncoding("utf8").on("data", collect("stdout"));
    child.stderr.setEncoding("utf8").on("data", collect("stderr"));
    child.on("error", (e) => finish({ status: null, signal: null, stdout, stderr, error: e }));
    child.on("close", (status, signal) => finish({ status, signal, stdout, stderr, ...(error ? { error } : {}) }));
  });
}

export interface WorkerCheck {
  status: string;
  sdkInstalled?: boolean;
}

/**
 * Probe whether a worker is signed in without starting a turn. Null for workers rex-pack can't probe.
 * A relative configured command is resolved from `cwd` (default: this process's working folder).
 */
export async function checkWorker(worker: Worker, opts: { installed?: boolean; cwd?: string } = {}): Promise<WorkerCheck | null> {
  const provider = worker.adapter.name;
  if (provider !== "claude" && provider !== "codex" && provider !== "grok" && provider !== "muse") return null;
  const sdk = provider === "claude" ? { sdkInstalled: sdkInstalled() } : {};
  const installed = opts.installed ?? onPath(worker.command, opts.cwd);
  if (!installed) return { status: "not_installed", ...sdk };
  const claude = provider === "claude";
  const command = worker.command.includes("/") ? resolve(opts.cwd ?? process.cwd(), worker.command) : worker.command;
  if (provider === "grok") {
    const workdir = tmpdir();
    const session = new AcpSession({ command, workdir, jobDir: workdir, model: null, effort: null, approvals: "auto" }, {
      emit: () => {}, request: async () => ({ kind: "cancel" }), policyDecision: () => {},
    }, grokAcp);
    return { status: await session.checkAuth() };
  }
  const run = await probe(command, claude ? ["auth", "status", "--json"] : provider === "muse" ? ["usage"] : ["login", "status"], {
    env: claude ? claudeEnvironment(claudeConfigDirEnv()) : process.env,
    cwd: tmpdir(), timeoutMs: provider === "muse" ? 20_000 : 5_000, maxBuffer: 128 * 1024,
  });
  if (run.error || run.signal) return { status: "unverified", ...sdk };
  if (claude) {
    const signedIn = run.status === 0 && !checkClaudeAuthStatus(run.stdout);
    return { status: signedIn ? "signed_in" : "unverified", ...sdk };
  }
  if (run.status === 0) return { status: "signed_in" };
  const output = `${run.stdout}\n${run.stderr}`;
  const signedOut = provider === "muse"
    ? /muse usage: not logged in/i.test(output) && !/couldn't read your saved .*credentials/i.test(output)
    : /^Not logged in\.?$/im.test(output);
  return { status: signedOut ? "signed_out" : "unverified" };
}

export type WorkerSummary = ReturnType<typeof listWorkers>[number];

/** Every worker, and with `check` whether each is signed in (probes run in parallel). */
export async function inspectWorkers(config: Config, opts: { check?: boolean; cwd?: string } = {}): Promise<Array<WorkerSummary & { check?: WorkerCheck | null }>> {
  const workers = listWorkers(config, opts.cwd !== undefined ? { cwd: opts.cwd } : {});
  if (!opts.check) return workers;
  return await Promise.all(workers.map(async (worker) => ({
    ...worker,
    check: await checkWorker(resolveWorker(worker.name, config), { installed: worker.installed, ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}) }),
  })));
}

// --- launch, wait, run ---------------------------------------------------------------------

export interface LaunchJobResult {
  job: Job;
  /** Advice about saved settings, in the order launch gave it. Also passed to `opts.notice` as it arrives. */
  notices: string[];
  /** A one-line hint to prune old state once it is large, else null. Never fails the launch. */
  pruneHint: string | null;
}

async function launchCollecting(ctx: Ctx, opts: LaunchOptions): Promise<{ job: Job; notices: string[] }> {
  const notices: string[] = [];
  const job = await launch(ctx, {
    ...opts,
    notice: (message) => {
      notices.push(message);
      opts.notice?.(message);
    },
  });
  return { job, notices };
}

function safePruneHint(ctx: Ctx): string | null {
  try {
    return pruneHint(ctx.stateDir);
  } catch {
    // A hint is never worth failing a launch over.
    return null;
  }
}

/** Open a worker pane and send the brief. */
export async function launchJob(ctx: Ctx, opts: LaunchOptions): Promise<LaunchJobResult> {
  const { job, notices } = await launchCollecting(ctx, opts);
  return { job, notices, pruneHint: safePruneHint(ctx) };
}

export interface WaitJobsOptions extends TimeoutOption {
  /** Close each settled pane after observing it (keeps report and worktree). */
  close?: boolean;
  /** Stop waiting (every job reports as it stands) when this aborts. */
  signal?: AbortSignal;
}

/**
 * Wait for jobs in parallel, in input order. As soon as one is blocked or waiting out a usage
 * limit, the others stop waiting and report as they stand. If any wait fails (an unknown job ID),
 * every sibling is stopped and drained before the error is rethrown, so the caller can close the
 * store safely.
 */
export async function waitJobs(ctx: Ctx, ids: string[], opts: WaitJobsOptions = {}): Promise<{ outcome: Outcome; jobs: JobWithRequests[] }> {
  const timeout = timeoutArg(opts);
  const attention = new AbortController();
  const signal = opts.signal ? AbortSignal.any([attention.signal, opts.signal]) : attention.signal;
  let failure: { error: unknown } | null = null;
  const settled = await Promise.allSettled(ids.map(async (id) => {
    try {
      const observed = await wait(ctx, id, timeout, signal);
      if (observed.status === "blocked" || observed.status === "waiting") attention.abort();
      // Once a sibling failed, the call fails: don't close panes on the way out.
      return opts.close && !failure ? (await closeSettledPane(ctx, observed)).job : observed;
    } catch (error) {
      failure ??= { error };
      attention.abort();
      throw error;
    }
  }));
  if (failure) throw (failure as { error: unknown }).error;
  const jobs = settled.map((r) => (r as PromiseFulfilledResult<ObservedJob>).value);
  return { outcome: outcomeFor(jobs), jobs: jobs.map(withRequests) };
}

export interface RunJobOptions extends TimeoutOption {
  /** Leave the settled pane open for a follow-up. */
  keep?: boolean;
  signal?: AbortSignal;
}

export interface RunJobResult extends LaunchJobResult {
  job: JobWithRequests;
  outcome: Outcome;
  /** The worker's report when the job is done, else null. */
  result: string | null;
}

/** Launch, wait, read the report of the observed turn, and close that settled pane unless `keep`. */
export async function runJob(ctx: Ctx, launchOpts: LaunchOptions, opts: RunJobOptions = {}): Promise<RunJobResult> {
  const { job, notices } = await launchCollecting(ctx, launchOpts);
  const observed = await wait(ctx, job, timeoutArg(opts), opts.signal);
  const text = observed.status === "done" ? result(ctx, observed).text : null;
  const finished = opts.keep ? observed : (await closeSettledPane(ctx, observed)).job;
  return { job: withRequests(finished), outcome: outcomeFor([finished]), result: text, notices, pruneHint: safePruneHint(ctx) };
}

// --- status, result, requests, resume, cleanup ---------------------------------------------

export type JobStatusResult =
  | { kind: "live"; status: Awaited<ReturnType<typeof liveStatus>> }
  | { kind: "events"; job_id: string; events: string };

/** Live status, or with `events` the structured transcript (structured workers only). */
export async function jobStatus(ctx: Ctx, id: string, opts: { events?: boolean } = {}): Promise<JobStatusResult> {
  if (opts.events) return { kind: "events", job_id: id, events: eventTranscript(ctx, id) };
  return { kind: "live", status: await liveStatus(ctx, id) };
}

export interface ReadResult {
  job: Job;
  /** The report, or null when there is none yet. */
  text: string | null;
  /**
   * Close the settled pane unless `keep` or there is no report. Best effort: never rejects. Call it
   * after the report is delivered, so a pane that will not close can't cost the caller the report.
   */
  closePane: () => Promise<void>;
}

export function readResult(ctx: Ctx, id: string, opts: { keep?: boolean } = {}): ReadResult {
  const r = result(ctx, id);
  const closePane = async () => {
    if (opts.keep || r.text === null) return;
    await closeSettledPane(ctx, r.job).catch(() => undefined);
  };
  return { job: r.job, text: r.text, closePane };
}

export type DecisionInput =
  | { kind: "approve" }
  | { kind: "deny"; message?: string }
  | {
    kind: "answer";
    /** The answer to a request with exactly one question. */
    text?: string;
    /** Answers by question ID. A function is read only after the request is found and `seq` checked. */
    answers?: Record<string, string> | (() => Record<string, string>);
  };

/**
 * Approve, deny, or answer a pending request of a structured worker. `seq` defaults to the
 * request's own. The response never echoes answer text.
 */
export async function respondRequest(
  ctx: Ctx, id: string, requestId: string, input: DecisionInput, seqInput?: number,
): Promise<{ request: Awaited<ReturnType<ReturnType<typeof requestFor>["respond"]>>; note?: string }> {
  const { job, request, respond } = requestFor(ctx, id, requestId);
  const seq = seqInput === undefined ? request.seq : seqInput;
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("--seq needs a positive integer");
  let decision: Decision = { kind: "approve" };
  let note: string | undefined;
  if (input.kind === "deny") {
    const message = input.message;
    const noMessage = job.provider === "codex" && request.method !== "execCommandApproval" && request.method !== "applyPatchApproval";
    decision = { kind: "deny", ...(message !== undefined && !noMessage ? { message } : {}) };
    if (message !== undefined && noMessage) note = "Codex denied the request. This request type does not carry denial text.";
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

export interface ResumeJobOptions extends TimeoutOption {
  /** An absolute deadline (ms since the epoch) for startup and the wait; overrides the timeout. */
  deadline?: number;
  signal?: AbortSignal;
}

export type ResumeJobResult =
  | { resumed: false; job: Job; action: ResumeResult["action"]; reason: string | null; outcome: Outcome }
  | { resumed: true; job: JobWithRequests; action: ResumeResult["action"]; reason: null; outcome: Outcome };

/** Resume an interrupted worker in a new pane, then wait for it; one deadline covers both. */
export async function resumeJob(ctx: Ctx, id: string, opts: ResumeJobOptions = {}): Promise<ResumeJobResult> {
  const timeout = timeoutArg(opts);
  const deadline = opts.deadline ?? Date.now() + (opts.timeoutMs ?? durationMs(timeout ?? "540s"));
  const outcome = await resume(ctx, id, { mode: "manual", deadline, ...(opts.signal ? { signal: opts.signal } : {}) });
  if (!outcome.resumed) {
    return { resumed: false, job: outcome.job, action: outcome.action, reason: outcome.reason, outcome: outcomeFor([outcome.job]) };
  }
  const observed = await wait(ctx, outcome.job, `${Math.max(0, deadline - Date.now())}ms`, opts.signal);
  return { resumed: true, job: withRequests(observed), action: outcome.action, reason: null, outcome: outcomeFor([observed]) };
}

/**
 * Close panes and remove worktrees rex-pack made (or with `done`, close settled panes and keep
 * worktrees, even with `force`). Without `jobs`, this parent pane's jobs. `incomplete` is true when
 * a pane could not be confirmed closed (done) or a worktree was kept (full cleanup).
 */
export async function cleanupJobs(
  ctx: Ctx, opts: { jobs?: string[]; done?: boolean; force?: boolean } = {},
): Promise<{ results: CleanupResult[]; incomplete: boolean }> {
  const ids = opts.jobs ?? ctx.store.list(ctx.parentBlock).filter((j) => j.block_id || (!opts.done && j.branch)).map((j) => j.id);
  const results: CleanupResult[] = [];
  if (opts.done) {
    for (const id of ids) results.push(await cleanupDone(ctx, id));
    return { results, incomplete: results.some((r) => r.pane === "unconfirmed") };
  }
  for (const id of ids) results.push(await cleanup(ctx, id, opts.force ?? false));
  return { results, incomplete: results.some((r) => r.worktree === "kept") };
}

// --- config, playbooks, usage, prune -------------------------------------------------------

/** Show the config, or set or unset one field and save it. */
export function configOp(
  action: "get" | "set" | "unset", opts: { key?: string; value?: string } = {}, deps: { loadConfig?: typeof loadConfig } = {},
): { path: string; config: Config } {
  const readConfig = deps.loadConfig ?? loadConfig;
  if (action === "get") return { path: configPath(), config: readConfig() };
  if ((action !== "set" && action !== "unset") || !opts.key || (action === "set" ? opts.value === undefined : opts.value !== undefined)) {
    throw new Error("usage: rex-pack config [set WORKER.FIELD VALUE | unset WORKER[.FIELD]]");
  }
  const next = setField(readConfig(), opts.key, action === "set" ? opts.value : undefined);
  saveConfig(next);
  return { path: configPath(), config: next };
}

export interface PlaybooksOpOptions {
  /** The folder whose repo decides which playbooks apply (PlaybookOptions.cwd). */
  cwd: string;
  /** For remove: the playbook name. */
  name?: string;
  /** For remove: remove the global playbook. */
  global?: boolean;
  /** The saved playbooks folder (default: next to the config file). */
  playbooksDir?: string;
  loadConfig?: typeof loadConfig;
}

export function playbooksOp(action: "list", opts: PlaybooksOpOptions): PlaybookListing;
export function playbooksOp(action: "remove", opts: PlaybooksOpOptions): PlaybookRemoval;
export function playbooksOp(action: "list" | "remove", opts: PlaybooksOpOptions): PlaybookListing | PlaybookRemoval;
/** List every saved playbook, or remove the one that wins here (or the global one). */
export function playbooksOp(action: "list" | "remove", opts: PlaybooksOpOptions): PlaybookListing | PlaybookRemoval {
  const base = { dir: opts.playbooksDir ?? playbooksDir(), cwd: opts.cwd, config: (opts.loadConfig ?? loadConfig)() };
  if (action === "list") return listPlaybooks(base);
  if (!opts.name) throw new Error("usage: rex-pack playbook remove NAME [--global]");
  return removePlaybook({ ...base, name: opts.name, global: opts.global === true });
}

/** A usage failure with a sanitized message and the CLI exit code it maps to. */
export class UsageOpError extends Error {
  readonly kind: "bad_timeout" | "unknown_worker" | "failed";
  readonly exitCode: number;
  constructor(kind: UsageOpError["kind"], message: string, exitCode: number) {
    super(message);
    this.name = "UsageOpError";
    this.kind = kind;
    this.exitCode = exitCode;
  }
}

/** Parse and range-check a usage timeout. Undefined when none was given. */
export function usageTimeoutMs(timeout: string | number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  let ms: number;
  try {
    ms = typeof timeout === "number" ? timeout : durationMs(timeout);
  } catch {
    ms = Number.NaN;
  }
  if (!Number.isFinite(ms) || ms < MIN_USAGE_TIMEOUT_MS || ms > MAX_USAGE_TIMEOUT_MS) {
    throw new UsageOpError("bad_timeout", "timeout must be between 100ms and 10m", 2);
  }
  return ms;
}

export interface UsageOpOptions {
  workers?: string[];
  timeoutMs?: number;
  timeout?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  usage?: typeof usage;
}

/** How much each worker has left. Errors are UsageOpErrors with no detail from the sources. */
export async function usageOp(config: Config, opts: UsageOpOptions = {}): Promise<UsageReport> {
  const timeoutMs = usageTimeoutMs(opts.timeoutMs ?? opts.timeout);
  try {
    return await (opts.usage ?? usage)(config, {
      ...(opts.workers?.length ? { names: opts.workers } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      signal: opts.signal,
    });
  } catch (error) {
    if (error instanceof UsageSelectionError) throw new UsageOpError("unknown_worker", "unknown worker", 2);
    throw new UsageOpError("failed", "couldn't read usage", 1);
  }
}

const REX_BLOCK_MISSING = "REX_BLOCK is not set: run inside a Rex pane (or prefix with REX_BLOCK=…)";

/**
 * The context for prune, which must not create or migrate state. Null when there is no state yet.
 * The configured folder itself must not be a link, checked before anything resolves it.
 */
export function pruneCtx(dryRun: boolean, deps: { parentBlock?: string; loadConfig?: typeof loadConfig } = {}): Ctx | null {
  const parentBlock = deps.parentBlock ?? process.env.REX_BLOCK;
  if (!parentBlock) throw new Error(REX_BLOCK_MISSING);
  // "link/" would make lstat follow the link, so check the last component without trailing separators.
  const root = stateRoot().replace(/(.)\/+$/, "$1");
  const entry = lstatSync(root, { throwIfNoEntry: false });
  if (!entry) return null;
  if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error(`${root} is not a plain folder; nothing was pruned`);
  const stateDir = realpathSync(root);
  const db = join(stateDir, "jobs.sqlite");
  if (!existsSync(db)) return null;
  return {
    store: dryRun ? Store.readOnly(db) : new Store(db), rex: cliRex(parentBlock), stateDir, parentBlock, config: (deps.loadConfig ?? loadConfig)(),
  };
}

/**
 * Delete finished jobs older than the cutoff (or list them with `dryRun`). Without `deps.ctx` it
 * opens its own no-create context (read-only for a dry run) and always closes it; a given context
 * is left open for its owner.
 */
export async function pruneOp(
  opts: { olderThanMs: number; dryRun?: boolean },
  deps: { ctx?: () => Ctx; parentBlock?: string; loadConfig?: typeof loadConfig } = {},
): Promise<PruneReport> {
  const dryRun = opts.dryRun ?? false;
  const owned = !deps.ctx;
  const c = deps.ctx ? deps.ctx() : pruneCtx(dryRun, deps);
  try {
    return c ? await prune(c, { olderThanMs: opts.olderThanMs, dryRun }) : emptyReport(Date.now() - opts.olderThanMs, dryRun);
  } finally {
    if (owned) c?.store.close();
  }
}
