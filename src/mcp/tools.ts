// The rex-pack MCP tools: strict input schemas, handlers calling the same src/ops.ts code as the CLI.
import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
  ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { Approvals, validArgsValue } from "../config.ts";
import * as ops from "../ops.ts";
import { ApprovalPersist } from "../protocol/session.ts";
import { DEFAULT_PRUNE_AGE, emptyReport } from "../prune.ts";
import type { RexSessionInfo } from "../rex.ts";
import type { Job } from "../store.ts";
import { usageOp } from "../usage/index.ts";
import { type CallerContext, httpLaunched, type McpDeps, type OpenedCtx, resolveDir, withCtx } from "./context.ts";
import { errResult, maskConfig, okResult, projectPane } from "./format.ts";
import { runStackTool, stackInput } from "./stack-tool.ts";
import { runWtTool, wtInput } from "./wt-tool.ts";

type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;
const PROGRESS_INTERVAL_MS = 15_000;
const DEFAULT_SKILL_URI = "skill://rex-pack/SKILL.md";
const DEFAULT_SKILL_FILE = new URL("../../skills/rex-pack/SKILL.md", import.meta.url);
const DEFAULT_WAIT = "540s";
const STDIO_DIR_BASE = "relative to the client's first root, else the server's folder";

/** PROTOCOL: clients reset their request timeout on each progress notification, so long waits never look hung. */
async function withProgressHeartbeat<T>(
  extra: Pick<ToolExtra, "_meta" | "sendNotification">,
  { intervalMs = PROGRESS_INTERVAL_MS, label }: { intervalMs?: number; label: string },
  fn: () => Promise<T>,
): Promise<T> {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined) return await fn();
  const started = Date.now();
  let progress = 0;
  const timer = setInterval(() => {
    const message = `${label} (${Math.round((Date.now() - started) / 1000)}s)`;
    const params = { progressToken, progress: ++progress, message };
    extra.sendNotification({ method: "notifications/progress", params }).catch(() => undefined);
  }, intervalMs);
  timer.unref();
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}

const strict = z.strictObject;
const str = z.string().optional();
const text = z.string().min(1);
const nonBlank = z.string().refine((v) => v.trim().length > 0, { message: "must not be empty or only whitespace" });
const validDuration = (v: string) => {
  try {
    return Number.isFinite(ops.durationMs(v));
  } catch {
    return false;
  }
};
const Duration = z.string().refine(validDuration, { message: "bad duration (use e.g. 540s, 9m, or 30d)" });
const Timeout = Duration.optional().describe("How long to wait (default 540s)");
const positiveDuration = (v: string) => {
  try {
    const ms = ops.durationMs(v);
    return Number.isFinite(ms) && ms > 0;
  } catch {
    return false;
  }
};
const PositiveDuration = z
  .string()
  .refine(positiveDuration, { message: "must be a positive duration (use e.g. 2m or 90s)" });
const Seq = z.int().min(1).optional().describe("The request's sequence number (default: the request's own)");
const JobIds = z.array(text).min(1);
const flag = z.boolean().optional();
const SessionArg = nonBlank.optional().describe("An existing Rex session ID or label instead of this MCP session's");
const launchShape = (base: string) => ({
  session: nonBlank
    .optional()
    .describe(
      "Rex session ID or exact label. Pair with block. External HTTP clients omit both for an on-demand session.",
    ),
  block: nonBlank
    .optional()
    .describe("Inside Rex, verify and reuse the full parent block ID. Never ask for IDs. Omit for untargeted HTTP."),
  tab: flag.describe("Open a dedicated background tab in session instead of splitting. Omit block."),
  new_session: flag.describe("Launch in a fresh Rex session instead of using a parent pane or an existing session"),
  worker: nonBlank.describe("A built-in (claude, codex, agy, grok, opencode, muse, pi) or configured worker"),
  task: nonBlank.describe("The complete brief for the worker"),
  dir: str.describe(`Folder the worker runs in, and a relative configured command is found from; ${base}`),
  model: str,
  effort: str,
  speed: str,
  approvals: Approvals.optional().describe("auto (default): the agent's automatic reviewer; ask: a person decides"),
  label: str,
  trust: flag.describe("Confirm the worker's folder-trust dialog for dir"),
  trust_hooks: flag,
  worktree: flag.describe("Run in a new git worktree, keeping dir's subfolder when available"),
  retry_usage_limits: flag,
  retry_after_interruption: flag,
});
type LaunchInput = z.infer<z.ZodObject<ReturnType<typeof launchShape>>>;

interface Shapes {
  launch: ReturnType<typeof launchShape>;
  session: { session: typeof SessionArg };
  dirBase: string;
}

export interface ToolEnv {
  caller: CallerContext;
  deps: McpDeps;
  shutdown: AbortSignal;
  track?: (call: Promise<unknown>) => void;
  skillUri?: string;
  readSkill?: () => string;
}

interface Call extends ToolEnv {
  extra: ToolExtra;
  signal: AbortSignal;
  heartbeat: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
}

type Result = Promise<CallToolResult> | CallToolResult;
interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  title: string;
  description: string;
  input: (shapes: Shapes) => S;
  annotations?: ToolAnnotations;
  run: (v: z.output<S>, call: Call) => Result;
}
const defineTool = <S extends z.ZodType>(def: ToolDef<S>) => def as unknown as ToolDef;

const optional = <K extends string, V>(key: K, value: V | null | undefined, keep = true) =>
  (value !== undefined && value !== null && keep ? { [key]: value } : {}) as Partial<Record<K, V>>;
const sessionFields = (info: RexSessionInfo | null | undefined) => ({
  ...optional("session_id", info?.sessionId),
  ...optional("session_label", info?.sessionLabel),
});
const openFor = async (caller: CallerContext, session: string | undefined) => {
  if (session === undefined) return { ...caller.openCtx(), target: null };
  if (!caller.http) throw new Error("the session argument is only available over HTTP");
  return await caller.http.openCtxForSession(session);
};
type Scoped = { ctx: OpenedCtx["ctx"]; target: RexSessionInfo | null };
/** SAFETY: a named session only reaches HTTP-launched jobs, never a local agent's jobs in the same Rex session. */
async function inSession<T>(caller: CallerContext, session: string | undefined, fn: (o: Scoped) => Promise<T>) {
  const { ctx, target, close } = await openFor(caller, session);
  const owns = (job: Job) => httpLaunched(job) && job.parent_identity === target?.sessionId;
  const scope = { owns, parentBlock: `session-scope:${target?.sessionId}`, parentIdentity: null };
  try {
    return await fn({ ctx: target ? { ...ctx, ...scope } : ctx, target });
  } finally {
    close();
  }
}

async function launchOptions(caller: CallerContext, v: LaunchInput, signal: AbortSignal): Promise<ops.LaunchOptions> {
  const workdir = await resolveDir(caller, v.dir, signal);
  if (signal.aborted) throw ops.launchAborted(signal);
  const [usageLimits, afterInterruption] = [v.retry_usage_limits, v.retry_after_interruption];
  const retry = { ...optional("usageLimits", usageLimits), ...optional("afterInterruption", afterInterruption) };
  return {
    worker: v.worker,
    task: v.task,
    workdir,
    commandCwd: workdir,
    ...optional("model", v.model, v.model !== ""),
    ...optional("effort", v.effort),
    ...optional("speed", v.speed),
    ...optional("approvals", v.approvals),
    ...optional("label", v.label, v.label !== ""),
    ...optional("trust", true, v.trust === true),
    ...optional("trustHooks", true, v.trust_hooks === true),
    ...optional("worktree", true, v.worktree === true),
    ...optional("retry", retry, Object.keys(retry).length > 0),
  };
}

async function launchAndReport(v: LaunchInput, c: Call, run?: { timeout?: string; keep?: boolean }) {
  const { session, new_session, block, tab, ...input } = v;
  if (session !== undefined && new_session) throw new Error("Choose either session or new_session");
  const opts = await launchOptions(c.caller, input, c.signal);
  const { ctx, close, activeSession } =
    session !== undefined || new_session || block !== undefined || tab
      ? await c.caller.openWorker(session, block, tab)
      : { ...c.caller.openCtx(), activeSession: c.caller.http?.activeSession };
  const session_ = () => sessionFields(activeSession?.());
  try {
    if (!run) {
      const r = await ops.launchJob(ctx, opts, { pruneHint: true, signal: c.signal, receipt: true });
      const fields = { job: r.job, ...optional("launch_error", r.error), ...optional("prune_hint", r.pruneHint) };
      return okResult({ ...fields, ...session_() });
    }
    return await c.heartbeat(`running ${v.worker}`, async () => {
      const timeout = run.timeout ?? DEFAULT_WAIT;
      const how = { timeout, keep: run.keep === true, signal: c.signal, pruneHint: true, receipt: true };
      const r = await ops.runJob(ctx, opts, how);
      const late = r.error !== undefined && r.stage !== undefined && r.stage !== "launch";
      const errors = { ...optional("launch_error", r.error, !late), ...optional("error", r.error, late) };
      const fields = { ...errors, ...optional("stage", r.stage, late), ...optional("prune_hint", r.pruneHint) };
      return okResult({ outcome: r.outcome, job: r.job, result: r.result, ...fields, ...session_() });
    });
  } finally {
    close();
  }
}

const respond =
  <V extends { job: string; request: string; seq?: number | undefined }>(input: (v: V) => ops.DecisionInput) =>
  (v: V, c: Call) =>
    withCtx(c.caller, async (ctx) => {
      const r = await ops.respondRequest(ctx, v.job, v.request, input(v), v.seq);
      return okResult({ request: r.request, ...optional("note", r.note) });
    });

const TOOLS: readonly ToolDef[] = [
  defineTool({
    name: "launch",
    title: "Launch a worker",
    description:
      "Open a worker pane, send the brief, and return the job without waiting. A job that failed to start still has a durable job ID.",
    input: (s) => strict(s.launch),
    run: (v, c) => launchAndReport(v, c),
  }),
  defineTool({
    name: "wait",
    title: "Wait for jobs",
    description:
      "Wait for jobs in parallel. Returns as soon as any job is blocked, waiting, or stalled (with stall_after), else when all settle or the timeout passes (status running).",
    input: () =>
      strict({
        jobs: JobIds,
        timeout: Timeout,
        stall_after: PositiveDuration.optional().describe(
          "Return early (outcome stalled) once a running pane worker shows no meaningful screen activity for this long; never cancels it",
        ),
        close: flag.describe("Close each settled pane, keeping its files"),
      }),
    run: (v, c) =>
      withCtx(c.caller, (ctx) =>
        c.heartbeat(`waiting for ${v.jobs.length} job(s)`, async () => {
          const stall = optional("stallAfter", v.stall_after);
          const how = { timeout: v.timeout ?? DEFAULT_WAIT, ...stall, close: v.close === true, signal: c.signal };
          const r = await ops.waitJobs(ctx, v.jobs, how);
          return okResult({ outcome: r.outcome, jobs: r.jobs });
        }),
      ),
  }),
  defineTool({
    name: "run",
    title: "Run a worker to completion",
    description: "Launch, wait, return the report, and close the settled pane unless keep.",
    input: (s) => strict({ ...s.launch, timeout: Timeout, keep: flag.describe("Keep the pane open") }),
    run: ({ timeout, keep, ...v }, c) =>
      launchAndReport(v, c, { ...optional("timeout", timeout), ...optional("keep", keep) }),
  }),
  defineTool({
    name: "status",
    title: "Job status",
    description: "A job's record and live status, or with events the structured worker's transcript.",
    input: () => strict({ job: text, events: flag }),
    run: (v, c) =>
      withCtx(c.caller, async (ctx) => {
        const status = await ops.jobStatus(ctx, v.job, { events: v.events === true });
        if (status.kind === "events") return okResult({ job_id: status.job_id, events: status.events }, status.events);
        const { job, pane, requests, failure, last_activity_at, quiet_ms } = status.status;
        const recorded = c.caller.http && job.parent_identity?.startsWith("session:") ? job.parent_identity : undefined;
        const fields = { pane: projectPane(pane, job.transport), requests, failure, last_activity_at, quiet_ms };
        return okResult({ job, ...fields, ...optional("session_id", recorded) });
      }),
  }),
  defineTool({
    name: "result",
    title: "Read a job's report",
    description: "The worker's complete Markdown report. Closes a finished worker's pane unless keep.",
    input: () => strict({ job: text, keep: flag }),
    run: (v, c) =>
      withCtx(c.caller, async (ctx) => {
        const r = await ops.readResult(ctx, v.job, { keep: v.keep === true });
        if (r.text === null) return errResult(`no result yet for ${v.job} (status ${r.job.status})`);
        return okResult({ job: await r.closePane(), text: r.text }, r.text);
      }),
  }),
  defineTool({
    name: "send",
    title: "Send a follow-up",
    description: "A follow-up prompt to an idle worker, or text added to a running claude/codex/muse turn (steered).",
    input: () => strict({ job: text, text }),
    run: (v, c) =>
      withCtx(c.caller, async (ctx) => {
        const { steered, ...job } = await ops.sendJob(ctx, v.job, v.text);
        return okResult({ job, ...optional("steered", true, steered === true) });
      }),
  }),
  defineTool({
    name: "resume",
    title: "Resume an interrupted worker",
    description: "Resume a claude/codex worker whose host or provider stopped mid-turn, in a new pane, then wait.",
    input: () =>
      strict({ job: text, timeout: Duration.optional().describe("Covers startup and the wait (default 540s)") }),
    run: (v, c) =>
      withCtx(c.caller, (ctx) =>
        c.heartbeat(`resuming ${v.job}`, async () => {
          const r = await ops.resumeJob(ctx, v.job, { timeout: v.timeout ?? DEFAULT_WAIT, signal: c.signal });
          const { outcome, job, action, resumed, reason } = r;
          return okResult({ outcome, job, action, resumed, reason });
        }),
      ),
  }),
  defineTool({
    name: "recover",
    title: "Recover interrupted workers",
    description: "Resume this parent's interrupted claude/codex workers that may resume by themselves.",
    input: (s) => strict({ ...s.session }),
    run: (v, c) => inSession(c.caller, v.session, async ({ ctx }) => okResult({ entries: await ops.recoverJobs(ctx) })),
  }),
  defineTool({
    name: "approve",
    title: "Approve a request",
    description: "Approve a structured worker's pending request once, or persist for session/always when offered.",
    input: () =>
      strict({
        job: text,
        request: text,
        seq: Seq,
        persist: ApprovalPersist.optional().describe("Grant scope when the request offers it: session or always"),
      }),
    run: respond((v) => ({ kind: "approve", ...optional("persist", v.persist) })),
  }),
  defineTool({
    name: "deny",
    title: "Deny a request",
    description: "Deny a structured worker's pending request, optionally with a message.",
    input: () => strict({ job: text, request: text, seq: Seq, message: str }),
    run: respond((v) => ({ kind: "deny", ...optional("message", v.message) })),
  }),
  defineTool({
    name: "answer",
    title: "Answer a question",
    description: "Answer a structured worker's question: text for a single question, or answers by question ID.",
    input: () =>
      strict({
        job: text,
        request: text,
        seq: Seq,
        text: str.describe("The answer to a request with exactly one question"),
        answers: z.record(z.string(), z.string()).optional().describe("Answers by question ID"),
      })
        .refine((v) => (v.text === undefined) !== (v.answers === undefined), {
          message: "answer takes exactly one of text or answers",
        })
        .refine((v) => v.answers === undefined || Object.keys(v.answers).length > 0, {
          message: "answers needs at least one question ID",
          path: ["answers"],
        }),
    run: respond((v) => ({ kind: "answer", ...optional("text", v.text), ...optional("answers", v.answers) })),
  }),
  defineTool({
    name: "cancel",
    title: "Cancel a job",
    description: "Close the worker pane. Files and any worktree are kept.",
    input: () => strict({ job: text }),
    run: (v, c) => withCtx(c.caller, async (ctx) => okResult({ job: await ops.cancelJob(ctx, v.job) })),
  }),
  defineTool({
    name: "cleanup",
    title: "Clean up jobs",
    description:
      "Close panes and remove the worktrees rex-pack made once their changes are in your checkout (default: this pane's jobs). done: close settled panes and keep worktrees.",
    input: (s) =>
      strict({
        jobs: JobIds.optional(),
        done: flag,
        force: flag.describe("Remove worktrees even when their changes are not integrated"),
        ...s.session,
      }).refine((v) => v.jobs === undefined || v.session === undefined, {
        message: "cleanup takes either jobs or session, not both",
      }),
    run: (v, c) =>
      inSession(c.caller, v.session, async ({ ctx, target }) => {
        const chosen = (j: Job) => ctx.owns?.(j) && (j.block_id || (v.done !== true && j.branch));
        const jobs = target
          ? ctx.store
              .list()
              .filter(chosen)
              .map((j) => j.id)
          : v.jobs;
        const how = { ...optional("jobs", jobs), done: v.done === true, force: v.force === true };
        const r = await ops.cleanupJobs(ctx, how);
        return okResult({ results: r.results, incomplete: r.incomplete });
      }),
  }),
  defineTool({
    name: "ls",
    title: "List jobs",
    description: "Jobs launched from this pane, or every job with all.",
    input: (s) =>
      strict({ all: flag, ...s.session }).refine((v) => v.all !== true || v.session === undefined, {
        message: "ls takes either all or session, not both",
      }),
    run: (v, c) =>
      inSession(c.caller, v.session, async ({ ctx, target }) => {
        const jobs = target
          ? ctx.store.list().filter((j) => ctx.owns?.(j))
          : ops.listJobs(ctx, { all: v.all === true });
        return okResult({ jobs, ...sessionFields(target ?? c.caller.http?.activeSession()) });
      }),
  }),
  defineTool({
    name: "workers",
    title: "List workers",
    description: "Workers and their models. check probes sign-in without starting a turn.",
    input: (s) =>
      strict({ check: flag, dir: str.describe(`Folder a relative configured command is found from; ${s.dirBase}`) }),
    run: async (v, c) => {
      const config = c.caller.config();
      const cwd = await resolveDir(c.caller, v.dir, c.signal);
      return okResult({ workers: await ops.inspectWorkers(config, { check: v.check === true, cwd }) });
    },
  }),
  defineTool({
    name: "config",
    title: "Show or change config",
    description:
      "Show the config (get), save one setting (set WORKER.FIELD or stack.FIELD to value), or remove one (unset WORKER[.FIELD] or stack[.FIELD]).",
    input: () =>
      strict({ action: z.enum(["get", "set", "unset"]).optional(), key: str, value: str }).superRefine((v, ctx) => {
        const action = v.action ?? "get";
        const issue = (message: string, path?: string) =>
          ctx.addIssue({ code: "custom", message, ...(path ? { path: [path] } : {}) });
        if (action === "get" && (v.key !== undefined || v.value !== undefined)) issue("get takes no key or value");
        if (action !== "get" && !v.key) issue(`${action} needs a key`, "key");
        if (action === "set" && v.value === undefined) issue("set needs a value", "value");
        if (action === "unset" && v.value !== undefined) issue("unset takes no value", "value");
      }),
    run: (v, c) => {
      if (v.action === "set" && /\.args$/.test(v.key ?? "") && !validArgsValue(v.value ?? ""))
        throw new Error("args must be a valid JSON array of strings");
      const kv = { ...optional("key", v.key), ...optional("value", v.value) };
      const r = ops.configOp(v.action ?? "get", kv, { loadConfig: c.caller.config });
      return okResult({ path: r.path, config: maskConfig(r.config) });
    },
  }),
  defineTool({
    name: "playbooks",
    title: "List or remove playbooks",
    description:
      "Every saved playbook, its repo, whether it applies and wins in dir (list), or remove the one that wins there.",
    input: () =>
      strict({
        action: z.enum(["list", "remove"]).optional(),
        dir: str.describe("The folder whose repo decides which playbooks apply"),
        name: str,
        global: flag,
      }).superRefine((v, ctx) => {
        if (v.action !== "remove" && (v.name !== undefined || v.global !== undefined))
          ctx.addIssue({ code: "custom", message: "list takes no name or global" });
        if (v.action === "remove" && !v.name)
          ctx.addIssue({ code: "custom", message: "remove needs a name", path: ["name"] });
      }),
    run: async (v, c) => {
      const cwd = await resolveDir(c.caller, v.dir, c.signal);
      const base = { cwd, ...optional("playbooksDir", c.deps.playbooksDir), loadConfig: c.caller.config };
      if (v.action !== "remove" || !v.name) return okResult({ ...ops.playbooksOp("list", base) });
      const reason = c.signal.reason;
      if (c.signal.aborted)
        throw reason instanceof Error ? reason : new Error("cancelled before the playbook was removed");
      return okResult({ ...ops.playbooksOp("remove", { ...base, name: v.name, global: v.global === true }) });
    },
  }),
  defineTool({
    name: "usage",
    title: "Worker usage",
    description: "How much each worker has left (5-hour, weekly, per model). Never starts a turn.",
    input: () =>
      strict({
        workers: z.array(text).optional(),
        timeout: str.describe("Between 100ms and 10m (default 20s)"),
        dir: str,
      }),
    run: async (v, c) => {
      const config = c.caller.config();
      const cwd = await resolveDir(c.caller, v.dir, c.signal);
      const picked = { ...optional("workers", v.workers), ...optional("timeout", v.timeout) };
      const deps = { ...optional("env", c.deps.env), ...optional("usage", c.deps.usage) };
      return okResult({ ...(await usageOp(config, { ...picked, ...deps, cwd, signal: c.signal })) });
    },
  }),
  defineTool({
    name: "wt",
    title: "Manage git worktrees",
    description:
      "List dir's repo worktrees with PRs and jobs, create one for a branch, or remove one (cleanup) or every merged one (cleanup_merged).",
    input: (s) => wtInput(s.dirBase),
    run: (v, c) => runWtTool(v, c),
  }),
  defineTool({
    name: "stack",
    title: "Manage stacked pull requests",
    description:
      "Stacked PRs, one worktree per step: status (default), list, init, add, restack, submit, cleanup merged steps, or diff and open a step beside the caller.",
    input: (s) => stackInput(s.dirBase, s.session),
    run: (v, c) => runStackTool(v, c),
  }),
  defineTool({
    name: "prune",
    title: "Prune old jobs",
    description: "Delete finished jobs older than older_than (default 30d), or list them with dry_run.",
    input: () => strict({ older_than: Duration.optional(), dry_run: flag }),
    run: async (v, c) => {
      const opts = { olderThanMs: ops.durationMs(v.older_than ?? DEFAULT_PRUNE_AGE), dryRun: v.dry_run === true };
      const http = c.caller.http;
      const local = { parentBlock: c.caller.parentBlock, loadConfig: c.caller.config };
      if (!http) return okResult({ ...(await ops.pruneOp(opts, local)) });
      const opened = http.openPruneCtx(opts.dryRun);
      if (!opened) return okResult({ ...emptyReport(Date.now() - opts.olderThanMs, opts.dryRun) });
      try {
        return okResult({ ...(await ops.pruneOp(opts, { ctx: () => opened.ctx })) });
      } finally {
        opened.close();
      }
    },
  }),
  defineTool({
    name: "help",
    title: "rex-pack guide",
    description:
      "Read the rex-pack skill guide (how to delegate tasks, pick workers and models, handle approvals, and use playbooks). Use this if your client cannot read MCP resources.",
    input: () => strict({}),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    run: (_v, c) => {
      const guide = (c.readSkill ?? (() => readFileSync(DEFAULT_SKILL_FILE, "utf8")))();
      const structuredContent = { uri: c.skillUri ?? DEFAULT_SKILL_URI, mimeType: "text/markdown", text: guide };
      return { content: [{ type: "text", text: guide }], structuredContent };
    },
  }),
];

export const TOOL_NAMES: readonly string[] = TOOLS.map((tool) => tool.name);

export function registerTools(server: McpServer, env: ToolEnv): void {
  const { caller, deps, shutdown, track } = env;
  const dirBase = caller.http?.dirDescription ?? STDIO_DIR_BASE;
  const session = (caller.http ? { session: SessionArg } : {}) as Shapes["session"];
  const shapes: Shapes = { launch: launchShape(dirBase), session, dirBase };
  const interval = optional("intervalMs", deps.progressIntervalMs);
  for (const tool of TOOLS) {
    const config = { title: tool.title, description: tool.description, inputSchema: tool.input(shapes) };
    server.registerTool(
      tool.name,
      { ...config, ...optional("annotations", tool.annotations) },
      (v: unknown, extra: ToolExtra) => {
        const signal = AbortSignal.any([extra.signal, shutdown]);
        const heartbeat = <T>(label: string, fn: () => Promise<T>) =>
          withProgressHeartbeat(extra, { ...interval, label }, fn);
        const call = (async () => {
          try {
            return await tool.run(v, { ...env, extra, signal, heartbeat });
          } catch (error) {
            return errResult(error);
          }
        })();
        track?.(call);
        return call;
      },
    );
  }
}
