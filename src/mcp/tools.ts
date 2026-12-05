// The 20 rex-pack MCP tools. Every input schema is a strict object, so a misspelled or unknown key
// is refused before a handler runs. Handlers call the same src/ops.ts code as the CLI.
import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { Approvals, validArgsValue } from "../config.ts";
import { cancel, durationMs, followUp, recover, type LaunchOptions } from "../jobs.ts";
import {
  cleanupJobs, configOp, inspectWorkers, jobStatus, launchAborted, launchJob, playbooksOp, pruneOp, readResult, respondRequest, resumeJob,
  runJob, usageOp, waitJobs, type DecisionInput,
} from "../ops.ts";
import { DEFAULT_PRUNE_AGE, emptyReport } from "../prune.ts";
import type { RexSessionInfo } from "../rex.ts";
import type { Job } from "../store.ts";
import type { RetryOverrides } from "../workers.ts";
import { httpLaunched, resolveDir, withCtx, type CallerContext, type McpDeps } from "./context.ts";
import { errResult, maskConfig, okResult, projectPane } from "./format.ts";
import { callSignal, withProgressHeartbeat, type ToolExtra } from "./progress.ts";

export const TOOL_NAMES = [
  "launch", "wait", "run", "status", "result", "send", "resume", "recover", "approve", "deny", "answer", "cancel",
  "cleanup", "ls", "workers", "config", "playbooks", "usage", "prune", "help",
] as const;

const DEFAULT_SKILL_URI = "skill://rex-pack/SKILL.md";
const DEFAULT_SKILL_FILE = new URL("../../skills/rex-pack/SKILL.md", import.meta.url);

const DEFAULT_WAIT = "540s";

const text = z.string().min(1);
/** Text with at least one non-blank character; valid text is passed on exactly as given. */
const nonBlank = z.string().refine((value) => value.trim().length > 0, { message: "must not be empty or only whitespace" });
const Duration = z.string().refine((value) => {
  try {
    return Number.isFinite(durationMs(value));
  } catch {
    return false;
  }
}, { message: "bad duration (use e.g. 540s, 9m, or 30d)" });
const Seq = z.int().min(1).optional().describe("The request's sequence number (default: the request's own)");
const JobIds = z.array(text).min(1);

/** What a relative `dir` is relative to over stdio. HTTP callers say so through `caller.dirDescription`. */
const STDIO_DIR_BASE = "relative to the client's first root, else the server's folder";
const launchDir = (base: string) => z.string().optional().describe(
  `Folder the worker runs in; ${base}. A relative configured worker command is found from here too, as in the workers tool`,
);

const launchShape = {
  worker: nonBlank.describe("Worker name, a built-in (claude, codex, agy, grok, opencode, muse, pi) or a configured one; see the workers tool"),
  task: nonBlank.describe("The complete brief for the worker"),
  dir: launchDir(STDIO_DIR_BASE),
  model: z.string().optional(),
  effort: z.string().optional(),
  speed: z.string().optional(),
  approvals: Approvals.optional().describe("auto (default): the agent's automatic reviewer; ask: a person decides"),
  label: z.string().optional(),
  trust: z.boolean().optional().describe("Confirm the worker's folder-trust dialog for dir"),
  trust_hooks: z.boolean().optional(),
  worktree: z.boolean().optional().describe("Run in a new git worktree made from dir's checkout"),
  retry_usage_limits: z.boolean().optional(),
  retry_after_interruption: z.boolean().optional(),
};

type LaunchInput = z.infer<z.ZodObject<typeof launchShape>>;

/** Launch options for one call. Throws, before anything is recorded, once `signal` has aborted. */
async function launchOptions(caller: CallerContext, v: LaunchInput, signal: AbortSignal): Promise<LaunchOptions> {
  const retry: RetryOverrides = {
    ...(v.retry_usage_limits !== undefined ? { usageLimits: v.retry_usage_limits } : {}),
    ...(v.retry_after_interruption !== undefined ? { afterInterruption: v.retry_after_interruption } : {}),
  };
  const workdir = await resolveDir(caller, v.dir, signal);
  // Cancelled (or the server is shutting down) while the client's roots were being read: start nothing.
  if (signal.aborted) throw launchAborted(signal);
  return {
    worker: v.worker,
    task: v.task,
    workdir,
    // The workers tool checks a relative command from the same folder, so the two agree.
    commandCwd: workdir,
    ...(v.model ? { model: v.model } : {}),
    ...(v.effort !== undefined ? { effort: v.effort } : {}),
    ...(v.speed !== undefined ? { speed: v.speed } : {}),
    ...(v.approvals !== undefined ? { approvals: v.approvals } : {}),
    ...(v.label ? { label: v.label } : {}),
    ...(v.trust ? { trust: true } : {}),
    ...(v.trust_hooks ? { trustHooks: true } : {}),
    ...(v.worktree ? { worktree: true } : {}),
    ...(Object.keys(retry).length ? { retry } : {}),
  };
}

/** The error for a call cancelled before its change was made. */
const cancelledBefore = (signal: AbortSignal, what: string): Error =>
  signal.reason instanceof Error ? signal.reason : new Error(`cancelled before ${what}`);

const optional = <K extends string, V>(key: K, value: V | null | undefined, keep = true) =>
  (value !== undefined && value !== null && keep ? { [key]: value } : {}) as Partial<Record<K, V>>;

/** A Rex session's ID and label for a reply; nothing at all when there is none (always, over stdio). */
const sessionFields = (info: RexSessionInfo | null | undefined) =>
  ({ ...optional("session_id", info?.sessionId), ...optional("session_label", info?.sessionLabel) });

const SessionArg = nonBlank.optional().describe("Target an existing Rex session by ID or label instead of this MCP session's default.");

/**
 * Over the `session` argument, only HTTP-launched jobs recorded in that Rex session: a local
 * terminal agent's jobs in the same session are never listed, cleaned up, or recovered remotely.
 */
const inSession = (target: RexSessionInfo) => (job: Job): boolean => httpLaunched(job) && job.parent_identity === target.sessionId;

export interface ToolEnv {
  caller: CallerContext;
  deps: McpDeps;
  /** Aborts every in-flight wait when the server shuts down. */
  shutdown: AbortSignal;
  /** Called with every tool call as it starts, so shutdown can let it finish. */
  track?: (call: Promise<unknown>) => void;
  /** URI and reader for the bundled rex-pack skill guide (used by the read-only `help` tool). */
  skillUri?: string;
  readSkill?: () => string;
}

export function registerTools(server: McpServer, { caller, deps, shutdown, track, skillUri, readSkill }: ToolEnv): void {
  // HTTP only: the `session` argument, and `dir` described against the server's default folder.
  // Over stdio both shapes are exactly the originals.
  // Typed as always present so handlers can read v.session; over stdio the key is absent and refused.
  const sessionShape = (caller.allowSessionArg === true ? { session: SessionArg } : {}) as { session: typeof SessionArg };
  const callLaunchShape = caller.dirDescription ? { ...launchShape, dir: launchDir(caller.dirDescription) } : launchShape;
  /** A job context for a launch: in the named Rex session, or this caller's own. */
  const openLaunchCtx = async (session: string | undefined) =>
    session !== undefined ? await caller.openCtxForSession!(session) : { ...caller.openCtx(), target: null };

  /** Turn a thrown error into an MCP error result, and let shutdown see the call until it settles. */
  const guard = (fn: () => Promise<CallToolResult> | CallToolResult): Promise<CallToolResult> => {
    const call = (async () => {
      try {
        return await fn();
      } catch (error) {
        return errResult(error);
      }
    })();
    track?.(call);
    return call;
  };

  const heartbeat = <T>(extra: ToolExtra, label: string, fn: () => Promise<T>) =>
    withProgressHeartbeat(extra, { ...(deps.progressIntervalMs !== undefined ? { intervalMs: deps.progressIntervalMs } : {}), label }, fn);

  server.registerTool("launch", {
    title: "Launch a worker",
    description: "Open a worker pane, send the brief, and return the job without waiting. A job that failed to start still has a durable job ID.",
    inputSchema: z.strictObject({ ...callLaunchShape, ...sessionShape }),
  }, (v, extra) => guard(async () => {
    const { session, ...launchInput } = v;
    const signal = callSignal(extra, shutdown);
    const opts = await launchOptions(caller, launchInput, signal);
    const { ctx, target, close } = await openLaunchCtx(session);
    try {
      const r = await launchJob(ctx, opts, { pruneHint: true, signal, receipt: true });
      // A launch that stopped after its row was recorded still returns that durable job, never a bare error.
      return okResult({
        job: r.job, ...optional("launch_error", r.error), ...optional("notices", r.notices, r.notices.length > 0),
        ...optional("prune_hint", r.pruneHint),
        // Read after the launch, so a Rex session it just created is included.
        ...sessionFields(target ?? caller.activeSession?.()),
      });
    } finally {
      close();
    }
  }));

  server.registerTool("wait", {
    title: "Wait for jobs",
    description: "Wait for jobs in parallel. Returns as soon as any job is blocked or waiting, else when all settle or the timeout passes (status running).",
    inputSchema: z.strictObject({
      jobs: JobIds,
      timeout: Duration.optional().describe("How long to wait (default 540s)"),
      close: z.boolean().optional().describe("Close each settled pane (keeps the report and worktree)"),
    }),
  }, (v, extra) => guard(() => withCtx(caller, (ctx) => heartbeat(extra, `waiting for ${v.jobs.length} job(s)`, async () => {
    const r = await waitJobs(ctx, v.jobs, { timeout: v.timeout ?? DEFAULT_WAIT, close: v.close === true, signal: callSignal(extra, shutdown) });
    return okResult({ outcome: r.outcome, jobs: r.jobs });
  }))));

  server.registerTool("run", {
    title: "Run a worker to completion",
    description: "Launch, wait, return the report, and close the settled pane unless keep.",
    inputSchema: z.strictObject({
      ...callLaunchShape,
      timeout: Duration.optional().describe("How long to wait (default 540s)"),
      keep: z.boolean().optional().describe("Leave the settled pane open for a follow-up send"),
      ...sessionShape,
    }),
  }, (v, extra) => guard(async () => {
    const { timeout, keep, session, ...launchInput } = v;
    const signal = callSignal(extra, shutdown);
    const opts = await launchOptions(caller, launchInput, signal);
    const { ctx, target, close } = await openLaunchCtx(session);
    try {
      return await heartbeat(extra, `running ${v.worker}`, async () => {
        const r = await runJob(ctx, opts, { timeout: timeout ?? DEFAULT_WAIT, keep: keep === true, signal, pruneHint: true, receipt: true });
        // After the job row exists, every failure comes back with the job: a launch that stopped
        // partway as launch_error, a failed wait, report read, or pane close as error with its stage.
        const collecting = r.error !== undefined && r.stage !== undefined && r.stage !== "launch";
        return okResult({
          outcome: r.outcome, job: r.job, result: r.result, ...optional("launch_error", r.error, !collecting),
          ...optional("error", r.error, collecting), ...optional("stage", r.stage, collecting),
          ...optional("notices", r.notices, r.notices.length > 0), ...optional("prune_hint", r.pruneHint),
          ...sessionFields(target ?? caller.activeSession?.()),
        });
      });
    } finally {
      close();
    }
  }));

  server.registerTool("status", {
    title: "Job status",
    description: "A job's record and live status, or with events the structured worker's transcript.",
    inputSchema: z.strictObject({ job: text, events: z.boolean().optional() }),
  }, (v) => guard(() => withCtx(caller, async (ctx) => {
    const status = await jobStatus(ctx, v.job, { events: v.events === true });
    if (status.kind === "events") return okResult({ job_id: status.job_id, events: status.events }, status.events);
    const { job, pane, requests, failure } = status.status;
    return okResult({
      job, pane: projectPane(pane, job.transport), requests, failure,
      // HTTP only, and only what the job already records: no extra Rex probe.
      ...optional("session_id", caller.allowSessionArg && job.parent_identity?.startsWith("session:") ? job.parent_identity : undefined),
    });
  })));

  server.registerTool("result", {
    title: "Read a job's report",
    description: "The worker's complete Markdown report. Closes a finished worker's pane unless keep.",
    inputSchema: z.strictObject({ job: text, keep: z.boolean().optional() }),
  }, (v) => guard(() => withCtx(caller, async (ctx) => {
    const r = readResult(ctx, v.job, { keep: v.keep === true });
    if (r.text === null) return errResult(`no result yet for ${v.job} (status ${r.job.status})`);
    // The report is already read; closing never fails the call. Return the job as it now stands.
    const job = await r.closePane();
    return okResult({ job, text: r.text }, r.text);
  })));

  server.registerTool("send", {
    title: "Send a follow-up",
    description: "A follow-up prompt to an idle worker, or text added to a running claude/codex/muse turn (steered).",
    inputSchema: z.strictObject({ job: text, text }),
  }, (v) => guard(() => withCtx(caller, async (ctx) => {
    const { steered, ...job } = await followUp(ctx, v.job, v.text);
    return okResult({ job, ...(steered ? { steered: true } : {}) });
  })));

  server.registerTool("resume", {
    title: "Resume an interrupted worker",
    description: "Resume a claude/codex worker whose host or provider stopped mid-turn, in a new pane, then wait like wait.",
    inputSchema: z.strictObject({ job: text, timeout: Duration.optional().describe("Covers startup and the wait (default 540s)") }),
  }, (v, extra) => guard(() => withCtx(caller, (ctx) => heartbeat(extra, `resuming ${v.job}`, async () => {
    const r = await resumeJob(ctx, v.job, { timeout: v.timeout ?? DEFAULT_WAIT, signal: callSignal(extra, shutdown) });
    return okResult({ outcome: r.outcome, job: r.job, action: r.action, resumed: r.resumed, reason: r.reason });
  }))));

  server.registerTool("recover", {
    title: "Recover interrupted workers",
    description: "Resume this parent's interrupted claude/codex workers that may resume by themselves.",
    inputSchema: z.strictObject({ ...sessionShape }),
  }, (v) => guard(async () => {
    if (v.session === undefined) return withCtx(caller, async (ctx) => okResult({ entries: await recover(ctx) }));
    // Resume in the named session, and only its HTTP-launched jobs: no parent pane or identity of
    // this caller's own widens the set.
    const { ctx, target, close } = await caller.openCtxForSession!(v.session);
    try {
      const scoped: typeof ctx = { ...ctx, owns: inSession(target), parentBlock: `session-scope:${target.sessionId}`, parentIdentity: null };
      return okResult({ entries: await recover(scoped) });
    } finally {
      close();
    }
  }));

  const respond = (job: string, request: string, input: DecisionInput, seq: number | undefined) =>
    guard(() => withCtx(caller, async (ctx) => {
      const r = await respondRequest(ctx, job, request, input, seq);
      return okResult({ request: r.request, ...optional("note", r.note) });
    }));

  server.registerTool("approve", {
    title: "Approve a request",
    description: "Approve a structured worker's pending request once.",
    inputSchema: z.strictObject({ job: text, request: text, seq: Seq }),
  }, (v) => respond(v.job, v.request, { kind: "approve" }, v.seq));

  server.registerTool("deny", {
    title: "Deny a request",
    description: "Deny a structured worker's pending request, optionally with a message.",
    inputSchema: z.strictObject({ job: text, request: text, seq: Seq, message: z.string().optional() }),
  }, (v) => respond(v.job, v.request, { kind: "deny", ...optional("message", v.message) }, v.seq));

  server.registerTool("answer", {
    title: "Answer a question",
    description: "Answer a structured worker's question: text for a single question, or answers by question ID.",
    inputSchema: z.strictObject({
      job: text, request: text, seq: Seq,
      text: z.string().optional().describe("The answer to a request with exactly one question"),
      answers: z.record(z.string(), z.string()).optional().describe("Answers by question ID"),
    }).refine((v) => (v.text === undefined) !== (v.answers === undefined), { message: "answer takes exactly one of text or answers" })
      .refine((v) => v.answers === undefined || Object.keys(v.answers).length > 0, { message: "answers needs at least one question ID", path: ["answers"] }),
  }, (v) => respond(v.job, v.request, { kind: "answer", ...optional("text", v.text), ...optional("answers", v.answers) }, v.seq));

  server.registerTool("cancel", {
    title: "Cancel a job",
    description: "Close the worker pane. Files and any worktree are kept.",
    inputSchema: z.strictObject({ job: text }),
  }, (v) => guard(() => withCtx(caller, async (ctx) => okResult({ job: await cancel(ctx, v.job) }))));

  server.registerTool("cleanup", {
    title: "Clean up jobs",
    description: "Close panes and remove the worktrees rex-pack made once their changes are in your checkout (default: this pane's jobs). done: close settled panes and keep worktrees.",
    inputSchema: z.strictObject({
      jobs: JobIds.optional(),
      done: z.boolean().optional(),
      force: z.boolean().optional().describe("Remove worktrees even when their changes are not integrated"),
      ...sessionShape,
    }).superRefine((v, issue) => {
      if (v.jobs !== undefined && v.session !== undefined) issue.addIssue({ code: "custom", message: "cleanup takes either jobs or session, not both" });
    }),
  }, (v) => guard(async () => {
    const target = v.session !== undefined ? await caller.resolveSessionTarget!(v.session) : null;
    return withCtx(caller, async (ctx) => {
      // The default selection, applied to the named session's HTTP-launched jobs instead of this caller's.
      const jobs = target
        ? ctx.store.list().filter(inSession(target)).filter((j) => j.block_id || (v.done !== true && j.branch)).map((j) => j.id)
        : v.jobs;
      const r = await cleanupJobs(ctx, { ...optional("jobs", jobs), done: v.done === true, force: v.force === true });
      return okResult({ results: r.results, incomplete: r.incomplete });
    });
  }));

  server.registerTool("ls", {
    title: "List jobs",
    description: "Jobs launched from this pane, or every job with all.",
    inputSchema: z.strictObject({ all: z.boolean().optional(), ...sessionShape }).superRefine((v, issue) => {
      if (v.all === true && v.session !== undefined) issue.addIssue({ code: "custom", message: "ls takes either all or session, not both" });
    }),
  }, (v) => guard(async () => {
    const target = v.session !== undefined ? await caller.resolveSessionTarget!(v.session) : null;
    return withCtx(caller, (ctx) => {
      const jobs = target ? ctx.store.list().filter(inSession(target)) : ctx.store.list(v.all ? undefined : ctx.parentBlock);
      return okResult({ jobs, ...sessionFields(target ?? caller.activeSession?.()) });
    });
  }));

  server.registerTool("workers", {
    title: "List workers",
    description: "Workers and their models. check probes sign-in without starting a turn.",
    inputSchema: z.strictObject({
      check: z.boolean().optional(),
      dir: z.string().optional().describe(`Folder a relative configured command is found from; ${caller.dirDescription ?? STDIO_DIR_BASE}`),
    }),
  }, (v, extra) => guard(async () => {
    const config = caller.config();
    const cwd = await resolveDir(caller, v.dir, callSignal(extra, shutdown));
    return okResult({ workers: await inspectWorkers(config, { check: v.check === true, cwd }) });
  }));

  server.registerTool("config", {
    title: "Show or change config",
    description: "Show the config (get), save one setting (set WORKER.FIELD to value), or remove one (unset WORKER[.FIELD]).",
    inputSchema: z.strictObject({
      action: z.enum(["get", "set", "unset"]).optional(),
      key: z.string().optional(),
      value: z.string().optional(),
    }).superRefine((v, issue) => {
      const action = v.action ?? "get";
      if (action === "get" && (v.key !== undefined || v.value !== undefined)) issue.addIssue({ code: "custom", message: "get takes no key or value" });
      if (action !== "get" && !v.key) issue.addIssue({ code: "custom", message: `${action} needs a key`, path: ["key"] });
      if (action === "set" && v.value === undefined) issue.addIssue({ code: "custom", message: "set needs a value", path: ["value"] });
      if (action === "unset" && v.value !== undefined) issue.addIssue({ code: "custom", message: "unset takes no value", path: ["value"] });
    }),
  }, (v) => guard(() => {
    // The CLI reports a malformed args value with the parser's message, which quotes it: refuse it
    // here first, naming the field only.
    if (v.action === "set" && v.key !== undefined && v.value !== undefined && /\.args$/.test(v.key) && !validArgsValue(v.value)) {
      throw new Error("args must be a valid JSON array of strings");
    }
    const r = configOp(v.action ?? "get", { ...optional("key", v.key), ...optional("value", v.value) }, { loadConfig: caller.config });
    return okResult({ path: r.path, config: maskConfig(r.config) });
  }));

  server.registerTool("playbooks", {
    title: "List or remove playbooks",
    description: "Every saved playbook, its repo, whether it applies and wins in dir (list), or remove the one that wins there.",
    inputSchema: z.strictObject({
      action: z.enum(["list", "remove"]).optional(),
      dir: z.string().optional().describe("The folder whose repo decides which playbooks apply"),
      name: z.string().optional(),
      global: z.boolean().optional(),
    }).superRefine((v, issue) => {
      if ((v.action ?? "list") === "list" && (v.name !== undefined || v.global !== undefined)) {
        issue.addIssue({ code: "custom", message: "list takes no name or global" });
      }
      if (v.action === "remove" && !v.name) issue.addIssue({ code: "custom", message: "remove needs a name", path: ["name"] });
    }),
  }, (v, extra) => guard(async () => {
    const signal = callSignal(extra, shutdown);
    const cwd = await resolveDir(caller, v.dir, signal);
    const base = { cwd, ...optional("playbooksDir", deps.playbooksDir), loadConfig: caller.config };
    if (v.action !== "remove") return okResult({ ...playbooksOp("list", base) });
    // Cancelled (or the server is shutting down) while the client's roots were read: delete nothing.
    if (signal.aborted) throw cancelledBefore(signal, "the playbook was removed");
    return okResult({ ...playbooksOp("remove", { ...base, name: v.name!, global: v.global === true }) });
  }));

  server.registerTool("usage", {
    title: "Worker usage",
    description: "How much each worker has left (5-hour, weekly, per model). Never starts a turn.",
    inputSchema: z.strictObject({
      workers: z.array(text).optional(),
      timeout: z.string().optional().describe("Between 100ms and 10m (default 20s)"),
      dir: z.string().optional(),
    }),
  }, (v, extra) => guard(async () => {
    const config = caller.config();
    const cwd = await resolveDir(caller, v.dir, callSignal(extra, shutdown));
    const report = await usageOp(config, {
      ...optional("workers", v.workers), ...optional("timeout", v.timeout), cwd,
      ...optional("env", deps.env), ...optional("usage", deps.usage), signal: callSignal(extra, shutdown),
    });
    return okResult({ ...report });
  }));

  server.registerTool("prune", {
    title: "Prune old jobs",
    description: "Delete finished jobs older than older_than (default 30d), or list them with dry_run.",
    inputSchema: z.strictObject({ older_than: Duration.optional(), dry_run: z.boolean().optional() }),
  }, (v) => guard(async () => {
    const opts = { olderThanMs: durationMs(v.older_than ?? DEFAULT_PRUNE_AGE), dryRun: v.dry_run === true };
    if (!caller.openPruneCtx) return okResult({ ...await pruneOp(opts, { parentBlock: caller.parentBlock, loadConfig: caller.config }) });
    // HTTP: the parent is not a pane, so the context's Rex confirms the server itself.
    const opened = caller.openPruneCtx(opts.dryRun);
    if (!opened) return okResult({ ...emptyReport(Date.now() - opts.olderThanMs, opts.dryRun) });
    try {
      return okResult({ ...await pruneOp(opts, { ctx: () => opened.ctx }) });
    } finally {
      opened.close();
    }
  }));

  const guideUri = skillUri ?? DEFAULT_SKILL_URI;
  const readGuide = readSkill ?? (() => readFileSync(DEFAULT_SKILL_FILE, "utf8"));
  server.registerTool("help", {
    title: "rex-pack guide",
    description: "Read the rex-pack skill guide (how to delegate tasks, pick workers and models, handle approvals, and use playbooks). Use this if your client cannot read MCP resources.",
    inputSchema: z.strictObject({}),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, () => guard(() => {
    const guide = readGuide();
    return {
      content: [{ type: "text", text: guide }],
      structuredContent: { uri: guideUri, mimeType: "text/markdown", text: guide },
    };
  }));
}
