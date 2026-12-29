#!/usr/bin/env node
// rex-pack CLI: launch workers, wait for them, read their results. Output is JSON unless noted.
import "./sys/node-version.ts";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { z } from "zod";
import { Approvals, loadConfig } from "./config.ts";
import { consoleCommand } from "./console/open.ts";
import { doctor, formatDoctor } from "./doctor.ts";
import { SKILL, skillLinks } from "./install.ts";
import { runInstallCli } from "./install-cli.ts";
import { type McpCliDeps, runMcp } from "./mcp/cli.ts";
import { maskConfig } from "./mcp/format.ts";
import { refreshService } from "./mcp/refresh.ts";
import * as ops from "./ops.ts";
import { runPlaybooksTui, type TuiStdin } from "./playbooks-tui.ts";
import { ApprovalPersist } from "./protocol/session.ts";
import { DEFAULT_PRUNE_AGE } from "./prune.ts";
import { cliRex, inspectBlock, sessionRex, workerPlacement } from "./rex.ts";
import { runRexling } from "./rexling/cli.ts";
import { runStack } from "./stack/cli.ts";
import { Store } from "./store.ts";
import { detectRenderOptions, red } from "./ui/format.ts";
import { type HelpDoc, renderHelp } from "./ui/help.ts";
import { runUpdate, type UpdateCliDeps } from "./update/cli.ts";
import type { LiveDisplayStream } from "./update/live.ts";
import { chartOptions, renderUsageChart, UsageOpError, usage, usageOp, usageTimeoutMs } from "./usage/index.ts";
import { runWt } from "./wt/cli.ts";

const cmd = (command: string, args: string | undefined, summary: string) => ({
  prefix: "rex-pack",
  command,
  args,
  summary,
});

const HELP_DOC: HelpDoc = {
  name: "rex-pack",
  tagline: "delegate bounded tasks to coding agents (Claude Code, Codex, agy, ...) in Rex panes.",
  sections: [
    {
      title: "Workers",
      note: "launch/run: stack right of parent by default. --session ID_OR_LABEL [--block block:UUID | --tab] or --new-session",
      entries: [
        cmd("console", "[--session SESSION --block PARENT]", "Open or locate the shared worker console."),
        cmd("workers", "[--check]", "List workers and models (--check probes sign-in and Claude readiness)."),
        cmd("launch", "-w WORKER (-t TASK | -f FILE) [flags]", "Start a worker and print job JSON."),
        cmd("run", "-w WORKER (-t TASK | -f FILE) [--keep]", "Launch, wait, print report, close pane."),
        cmd(
          "wait",
          "JOB... [--timeout 540s] [--stall-after DUR] [--close]",
          "Wait in parallel and optionally close settled panes; --stall-after returns 13 when a pane worker's screen goes quiet.",
        ),
        cmd("status", "JOB [--events]", "Job record and live status, or the structured transcript."),
        cmd("result", "JOB [--keep]", "Worker's complete report (Markdown). Closes pane unless --keep."),
        cmd("send", "JOB TEXT", "Follow up with an idle worker, or steer a running claude/codex/muse turn."),
      ],
    },
    {
      title: "Approvals & Recovery",
      entries: [
        cmd("approve", "JOB REQ [--persist session|always]", "Approve a displayed request (--seq N)."),
        cmd("deny", "JOB REQ [--message TEXT]", "Deny a displayed request (--seq N)."),
        cmd("answer", "JOB REQ (TEXT | --json JSON)", "Answer a worker question (--seq N)."),
        cmd("resume", "JOB [--timeout 540s]", "Resume an interrupted claude/codex worker on the same session."),
        cmd("recover", undefined, "Resume this parent's interrupted claude/codex workers automatically."),
      ],
    },
    {
      title: "Cleanup & History",
      entries: [
        cmd("ls", "[--all]", "Jobs launched from this pane (or all panes)."),
        cmd("cancel", "JOB", "Close the worker pane (keeps files and any worktree)."),
        cmd(
          "cleanup",
          "[JOB...] [--done | --force]",
          "Close panes and remove integrated worktrees (--done keeps them).",
        ),
        cmd("prune", "[--older-than 30d] [--dry-run]", "Delete finished jobs older than cutoff and VACUUM."),
      ],
    },
    {
      title: "Worktrees & Tools",
      note: "no REX_BLOCK needed",
      entries: [
        cmd("wt", "NAME [--from REF] [--no-cd] [-- CMD...]", "Enter or create a git worktree (`rex-pack wt --help`)."),
        cmd("wt", "list | cleanup [NAME] | init zsh", "List, clean up, or install zsh auto-cd."),
        cmd("stack", "init | add | status | list", "Stacked PRs, one worktree per step (`rex-pack stack --help`)."),
        cmd("doctor", "[--json]", "Check the installation, Rex versions, pane features and Claude readiness."),
        cmd("rexling", "status | setup | start | stop | update | uninstall", "Manage the optional Rexling companion."),
        cmd("usage", "[WORKER...] [--json] [--no-color]", "Remaining quota per worker (5-hour, weekly, model)."),
        cmd("update", "[--local | --hosts LIST] [--dry-run] [--yes]", "Update agent CLIs and Rex Server."),
        cmd("update", "--only rex-pack (--yes | --dry-run) [--json]", "Update this local rex-pack installation."),
        cmd("install-skill", "[--dry-run] [--json]", "Link the bundled skill for agents and Claude."),
        cmd("install-cli", "[--dir DIR] [--force] [--dry-run] [--json]", "Install a Node-pinned rex-pack launcher."),
      ],
    },
    {
      title: "Config, Playbooks & MCP",
      entries: [
        cmd("config", "[set KEY VALUE | unset KEY]", "Set layout panes|consolidated, worker and retry defaults."),
        cmd(
          "playbooks",
          "[--json] [--no-color] [--ascii]",
          "Browse saved playbooks in a TUI (JSON when piped or --json).",
        ),
        cmd("playbook", "remove NAME [--global]", "Delete the winning (or global) playbook."),
        cmd("mcp", "[--http | service <install|status>]", "Serve MCP over stdio or HTTP (`rex-pack mcp --help`)."),
      ],
    },
  ],
  notes: [
    {
      label: "Exit codes",
      text: "wait/run: 0 done · 10 blocked · 11 failed · 12 waiting (rate limit) · 13 stalled · 124 running",
    },
    { label: "Approvals", text: "Automatic review where supported; pass --approvals ask to prompt a person." },
    {
      label: "Retries",
      text: "Auto-resumes interrupted claude/codex hosts (3x/5m); --no-retry-after-interruption disables.",
    },
    {
      label: "More help",
      text: "Run `rex-pack wt --help`, `rex-pack stack --help`, `rex-pack mcp --help`, or `rex-pack install-cli --help`.",
    },
  ],
};

function formatUsage(
  env: NodeJS.ProcessEnv | undefined,
  stream: { isTTY?: boolean | undefined; columns?: number | undefined },
): string {
  return renderHelp(HELP_DOC, detectRenderOptions(env ?? process.env, stream, undefined, { forceColor: true }));
}

interface CliDeps {
  ctx?: () => ops.Ctx;
  stdin?: TuiStdin;
  stdout?: LiveDisplayStream;
  stderr?: { write(chunk: string): unknown };
  usage?: typeof usage;
  env?: NodeJS.ProcessEnv;
  loadConfig?: typeof loadConfig;
  playbooksDir?: string;
  cwd?: string;
  update?: UpdateCliDeps;
  mcp?: McpCliDeps;
}

interface Io {
  ctx: (ids?: string[]) => ops.Ctx;
  stdout: LiveDisplayStream;
  stderr: { write(chunk: string): unknown };
  /** Print JSON to stdout; returns exit code 0. */
  print: (value: unknown) => 0;
  usageError: () => Error;
  readConfig: typeof loadConfig;
  deps: CliDeps;
}

type Opts = ParseArgsOptionsConfig;
type Parsed<O extends Opts> = ReturnType<typeof parseArgs<{ options: O; allowPositionals: true }>>;
type Run<O extends Opts> = (io: Io, parsed: Parsed<O>, raw: string[]) => number | Promise<number>;

/** One CLI command. With `options`, the dispatcher runs parseArgs; without, `run` gets the raw arguments. */
interface Command<O extends Opts = Opts> {
  aliases?: string[];
  usage?: string;
  options?: O;
  positionals?: boolean;
  negative?: boolean;
  needsRexBlock: boolean;
  run: Run<O>;
}

// biome-ignore lint/complexity/noBannedTypes: a command without options parses none.
const command = <const O extends Opts = {}>(spec: Omit<Command<O>, "run">, run: Run<O>): Command =>
  ({ ...spec, run }) as unknown as Command;
const S = { type: "string" } as const;
const B = { type: "boolean" } as const;

const LOCATION = "Run from a Rex pane or discover the caller with Rex and pass --session and --block";

function localStore() {
  const stateDir = ops.defaultStateDir();
  return { stateDir, config: loadConfig(), store: new Store(join(stateDir, "jobs.sqlite")) };
}

function ctx(ids?: string[]): ops.Ctx {
  const parentBlock = process.env.REX_BLOCK?.trim();
  if (!parentBlock && !ids?.length) throw new Error("REX_BLOCK is not set: run inside a Rex pane");
  const base = localStore();
  if (ids?.length && ids.every((id) => base.store.get(id).parent_block.startsWith("cli:"))) {
    return {
      ...base,
      rex: cliRex(""),
      parentBlock: "cli:jobs",
      parentIdentity: null,
      owns: (job) => ids.includes(job.id),
    };
  }
  if (!parentBlock) throw new Error("REX_BLOCK is not set: use job IDs from --session or --new-session");
  return { ...base, rex: cliRex(parentBlock), parentBlock };
}

async function launchCtx(io: Io, v: Parsed<typeof LAUNCH>["values"]): Promise<ops.Ctx> {
  if (v.session !== undefined && v["new-session"]) throw new Error("Choose either --session or --new-session");
  if (v.session !== undefined || v["new-session"] || v.block !== undefined || v.tab) {
    const { state, options } = await workerPlacement(v.session, v.block, v.tab);
    const rex = sessionRex(state, options);
    return { ...localStore(), rex, parentBlock: `cli:${randomUUID()}`, parentIdentity: null, keepParentIdentity: true };
  }
  const block = process.env.REX_BLOCK?.trim();
  if (!block) throw new Error(`REX_BLOCK is not set. ${LOCATION}`);
  if (!block.startsWith("block:") || (await inspectBlock(block)).status !== "open")
    throw new Error(`Cannot verify the parent pane in REX_BLOCK. ${LOCATION}`);
  return io.ctx();
}

function parseAnswers(input: string): Record<string, string> {
  try {
    return z.record(z.string(), z.string()).parse(JSON.parse(input));
  } catch {
    throw new Error("--json needs an object that maps question IDs to text answers");
  }
}

const LAUNCH = {
  session: S,
  block: S,
  tab: B,
  "new-session": B,
  ...{ worker: { ...S, short: "w" }, provider: { ...S, short: "p" }, dir: { ...S, short: "d" } },
  ...{ task: { ...S, short: "t" }, "task-file": { ...S, short: "f" }, model: { ...S, short: "m" } },
  ...{ effort: { ...S, short: "e" }, speed: S, approvals: S, label: { ...S, short: "l" }, timeout: S },
  ...{ trust: B, "trust-hooks": B, worktree: B, "retry-usage-limits": B, "retry-after-interruption": B },
} as const;

function launchOptions(v: Parsed<typeof LAUNCH>["values"]): ops.LaunchOptions {
  const worker = v.worker ?? v.provider;
  if (!worker) throw new Error("launch needs -w WORKER (see `rex-pack workers`)");
  const task = v.task ?? (v["task-file"] ? readFileSync(v["task-file"], "utf8") : undefined);
  if (!task) throw new Error("launch needs -t TASK or -f TASK_FILE");
  const approvals = Approvals.optional().safeParse(v.approvals);
  if (!approvals.success) throw new Error("--approvals must be auto or ask");
  const usageLimits = v["retry-usage-limits"];
  const afterInterruption = v["retry-after-interruption"];
  const retry = {
    ...(usageLimits !== undefined ? { usageLimits } : {}),
    ...(afterInterruption !== undefined ? { afterInterruption } : {}),
  };
  return {
    worker,
    workdir: v.dir ?? process.cwd(),
    task,
    ...(v.model ? { model: v.model } : {}),
    ...(v.effort !== undefined ? { effort: v.effort } : {}),
    ...(v.speed !== undefined ? { speed: v.speed } : {}),
    ...(approvals.data !== undefined ? { approvals: approvals.data } : {}),
    ...(v.label ? { label: v.label } : {}),
    ...(v.trust ? { trust: true } : {}),
    ...(v["trust-hooks"] ? { trustHooks: true } : {}),
    ...(v.worktree ? { worktree: true } : {}),
    ...(Object.keys(retry).length ? { retry } : {}),
    originalDiagnostics: true,
  };
}

const launch = command({ options: LAUNCH, negative: true, needsRexBlock: true }, async (io, { values }) => {
  const c = await launchCtx(io, values);
  const { job } = await ops.launchJob(c, launchOptions(values));
  io.print(job);
  const pruneHint = ops.safePruneHint(c);
  if (pruneHint) io.stderr.write(`${pruneHint}\n`);
  return ops.exitFor([job]) === 124 ? 0 : ops.exitFor([job]);
});

const run = command(
  { options: { ...LAUNCH, keep: B }, negative: true, needsRexBlock: true },
  async (io, { values: v }) => {
    const opts = { ...(v.timeout !== undefined ? { timeout: v.timeout } : {}), keep: v.keep === true };
    const r = await ops.runJob(await launchCtx(io, v), launchOptions(v), opts);
    io.print(r.job);
    if (r.result) io.stdout.write(`\n${r.result}`);
    return ops.exitFor([r.job]);
  },
);

function decision(name: "approve" | "deny" | "answer"): Command {
  const spec = { options: { seq: S, message: S, json: S, persist: S }, positionals: true, needsRexBlock: true };
  return command(spec, async (io, { values, positionals: [id, req, ...words] }) => {
    if (!id || !req) throw new Error(`${name} needs JOB and REQ`);
    const { json, message, persist: rawPersist } = values;
    if (
      (name !== "answer" && (words.length || json !== undefined)) ||
      (name !== "deny" && message !== undefined) ||
      (name !== "approve" && rawPersist !== undefined)
    ) {
      throw new Error(`invalid options for ${name}`);
    }
    const persist = rawPersist === undefined ? undefined : ApprovalPersist.safeParse(rawPersist);
    if (persist && !persist.success) throw new Error("--persist must be session or always");
    const text = words.length ? { text: words.join(" ") } : {};
    const input: ops.DecisionInput =
      name === "deny"
        ? { kind: "deny", ...(message !== undefined ? { message } : {}) }
        : name === "answer"
          ? { kind: "answer", ...text, ...(json !== undefined ? { answers: () => parseAnswers(json) } : {}) }
          : { kind: "approve", ...(persist ? { persist: persist.data } : {}) };
    const seq = values.seq === undefined ? undefined : Number(values.seq);
    return io.print(await ops.respondRequest(io.ctx([id]), id, req, input, seq));
  });
}

const USAGE_OPTIONS = { json: B, "no-color": B, ascii: B, timeout: S } as const;

async function runUsage(io: Io, args: string[]): Promise<number> {
  const fail = (message: string, code = 2) => {
    io.stderr.write(`rex-pack: usage: ${message}\n`);
    return code;
  };
  let parsed: Parsed<typeof USAGE_OPTIONS>;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: USAGE_OPTIONS });
  } catch {
    return fail("invalid arguments");
  }
  const { values, positionals: workers } = parsed;
  let timeoutMs: number | undefined;
  try {
    timeoutMs = usageTimeoutMs(values.timeout);
  } catch {
    return fail("--timeout must be between 100ms and 10m");
  }
  let config: ReturnType<typeof loadConfig>;
  try {
    config = io.readConfig();
  } catch {
    return fail("invalid rex-pack config");
  }
  const env = io.deps.env ?? process.env;
  const controller = new AbortController();
  let interrupted = 0;
  const onSignal = (code: number) => () => {
    interrupted ||= code;
    controller.abort();
  };
  const [onSigint, onSigterm] = [onSignal(130), onSignal(143)];
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  try {
    const opts = { workers, ...(timeoutMs !== undefined ? { timeoutMs } : {}), env, signal: controller.signal };
    const report = await usageOp(config, { ...opts, usage: io.deps.usage ?? usage });
    if (interrupted) return interrupted;
    if (values.json) io.print(report);
    else {
      const chart = chartOptions(env, io.stdout, { noColor: values["no-color"], ascii: values.ascii });
      io.stdout.write(`${renderUsageChart(report, { ...chart, now: Date.now() })}\n`);
    }
    return 0;
  } catch (error) {
    if (interrupted) return interrupted;
    if (error instanceof UsageOpError && error.kind === "unknown_worker") return fail("unknown worker");
    return fail("couldn't read usage", 1);
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }
}

const playbookOpts = (io: Io) => ({
  ...(io.deps.playbooksDir !== undefined ? { playbooksDir: io.deps.playbooksDir } : {}),
  cwd: io.deps.cwd ?? process.cwd(),
  loadConfig: io.readConfig,
});

async function resume(io: Io, id: string, timeout: string | undefined): Promise<number> {
  const deadline = Date.now() + ops.durationMs(timeout ?? "540s");
  const outcome = await ops.resumeJob(io.ctx([id]), id, { deadline });
  if (outcome.resumed) {
    io.print({ ...outcome.job, action: outcome.action, resumed: true, reason: null });
    return ops.exitFor([outcome.job]);
  }
  // A refusal prints the stored row it was judged from, never a live observation.
  io.print({ ...outcome.row, action: outcome.action, resumed: false, reason: outcome.reason });
  if (outcome.row.status === "done") return 0;
  io.stderr.write(`rex-pack: ${id} was not resumed: ${outcome.reason ?? outcome.action}\n`);
  return 1;
}

const LOCAL = { needsRexBlock: false } as const;
const JOBS = { positionals: true, needsRexBlock: true } as const;

const COMMANDS: Record<string, Command> = {
  doctor: command({ ...LOCAL, options: { json: B } }, async (io, { values }) => {
    const report = await doctor(io.deps.env, refreshService, io.readConfig);
    if (values.json) io.print(report);
    else io.stdout.write(`${formatDoctor(report)}\n`);
    return report.cli && report.server ? 0 : 1;
  }),
  workers: command({ ...LOCAL, aliases: ["providers"], options: { check: B } }, async (io, { values }) =>
    io.print(await ops.inspectWorkers(io.readConfig(), { check: values.check === true })),
  ),
  usage: command(LOCAL, (io, _, raw) => runUsage(io, raw)),
  rexling: command(LOCAL, (io, _, raw) => runRexling(raw, io, io.deps.env)),
  update: command(LOCAL, (io, _, raw) =>
    runUpdate(raw, { ...io, service: refreshService, env: io.deps.env, update: io.deps.update }),
  ),
  config: command({ ...LOCAL, usage: "config [set KEY VALUE | unset KEY]" }, async (io, _, raw) => {
    const [sub, key, ...value] = raw;
    if (sub !== undefined && sub !== "set" && sub !== "unset") throw io.usageError();
    const input = { ...(key !== undefined ? { key } : {}), ...(value.length ? { value: value.join(" ") } : {}) };
    const { config, ...info } = await ops.configOp(sub ?? "get", input, { loadConfig: io.readConfig });
    return io.print({ ...info, config: maskConfig(config) });
  }),
  playbooks: command(
    {
      ...LOCAL,
      usage: "playbooks [--json] [--no-color] [--ascii]",
      options: { json: B, "no-color": B, ascii: B },
      positionals: true,
    },
    async (io, { values, positionals }) => {
      if (positionals.length) throw io.usageError();
      const listing = ops.playbooksOp("list", playbookOpts(io));
      const stdin: TuiStdin = io.deps.stdin ?? process.stdin;
      if (values.json || !io.stdout.isTTY || !stdin.isTTY) return io.print(listing);
      return await runPlaybooksTui({
        listing,
        config: io.readConfig(),
        stdin,
        stdout: io.stdout,
        env: io.deps.env,
        flags: { noColor: values["no-color"], ascii: values.ascii },
      });
    },
  ),
  playbook: command(
    { ...LOCAL, usage: "playbook remove NAME [--global]", options: { global: B }, positionals: true },
    (io, { values, positionals: [sub, name, ...extra] }) => {
      if (sub !== "remove" || !name || extra.length) throw io.usageError();
      return io.print(ops.playbooksOp("remove", { ...playbookOpts(io), name, global: values.global === true }));
    },
  ),
  console: command({ ...LOCAL, options: { session: S, block: S } }, async (io, { values }) =>
    io.print(await consoleCommand(values.session, values.block)),
  ),
  launch,
  run,
  wait: command(
    { ...JOBS, options: { timeout: S, "stall-after": S, close: B } },
    async (io, { values: v, positionals }) => {
      if (!positionals.length) throw new Error("wait needs at least one JOB");
      const stall = v["stall-after"] !== undefined ? { stallAfter: v["stall-after"] } : {};
      const opts = { ...(v.timeout !== undefined ? { timeout: v.timeout } : {}), ...stall, close: v.close === true };
      const { jobs } = await ops.waitJobs(io.ctx(positionals), positionals, opts);
      io.print(jobs);
      return ops.exitFor(jobs);
    },
  ),
  status: command({ ...JOBS, options: { events: B } }, async (io, { values, positionals: [id, ...extra] }) => {
    if (!id || extra.length) throw new Error("status needs JOB");
    const status = await ops.jobStatus(io.ctx([id]), id, { events: values.events === true });
    if (status.kind !== "events") io.print(status.status);
    else if (status.events) io.stdout.write(`${status.events}\n`);
    return 0;
  }),
  approve: decision("approve"),
  deny: decision("deny"),
  answer: decision("answer"),
  result: command({ ...JOBS, options: { keep: B } }, async (io, { values, positionals: [id] }) => {
    if (!id) throw new Error("result needs JOB");
    const r = await ops.readResult(io.ctx([id]), id, { keep: values.keep === true });
    if (r.text === null) {
      io.stderr.write(`rex-pack: no result yet for ${id} (status ${r.job.status})\n`);
      return 1;
    }
    io.stdout.write(r.text);
    await r.closePane();
    return 0;
  }),
  send: command({ needsRexBlock: true }, async (io, _, [id, ...words]) => {
    if (!id || !words.length) throw new Error("send needs JOB and TEXT");
    return io.print(await ops.sendJob(io.ctx([id]), id, words.join(" ")));
  }),
  resume: command({ ...JOBS, options: { timeout: S } }, (io, { values, positionals: [id, ...extra] }) => {
    if (!id || extra.length) throw new Error("resume needs JOB");
    return resume(io, id, values.timeout);
  }),
  recover: command({ ...JOBS, usage: "recover", options: {} }, async (io, { positionals }) => {
    if (positionals.length) throw io.usageError();
    return io.print(await ops.recoverJobs(io.ctx()));
  }),
  cancel: command({ needsRexBlock: true }, async (io, _, [id]) => {
    if (!id) throw new Error("cancel needs JOB");
    return io.print(await ops.cancelJob(io.ctx([id]), id));
  }),
  cleanup: command({ ...JOBS, options: { force: B, done: B } }, async (io, { values: v, positionals }) => {
    const opts = {
      ...(positionals.length ? { jobs: positionals } : {}),
      done: v.done === true,
      force: v.force ?? false,
    };
    const { results, incomplete } = await ops.cleanupJobs(io.ctx(positionals), opts);
    io.print(results);
    return incomplete ? 1 : 0;
  }),
  prune: command({ ...LOCAL, options: { "older-than": S, "dry-run": B } }, async (io, { values: v }) => {
    const olderThanMs = ops.durationMs(v["older-than"] ?? DEFAULT_PRUNE_AGE);
    // The CLI's own context would create state; prune opens a no-create one unless a test injects one.
    const injected = io.deps.ctx ? { ctx: io.deps.ctx } : {};
    const report = await ops.pruneOp({ olderThanMs, dryRun: v["dry-run"] ?? false }, injected);
    io.print(report);
    return report.errors.length ? 1 : 0;
  }),
  wt: command(LOCAL, (io, _, raw) =>
    runWt(raw, { stdout: io.stdout, stderr: io.stderr, cwd: io.deps.cwd, env: io.deps.env }),
  ),
  stack: command(LOCAL, (io, _, raw) =>
    runStack(raw, { stdout: io.stdout, stderr: io.stderr, cwd: io.deps.cwd, env: io.deps.env }),
  ),
  mcp: command(LOCAL, (io, _, raw) => runMcp(raw, { ...io, env: io.deps.env, mcp: io.deps.mcp })),
  "install-skill": command(
    { ...LOCAL, options: { "dry-run": B, json: B, help: { ...B, short: "h" } } },
    (io, { values }) => {
      if (values.help) {
        io.stdout.write(
          "rex-pack install-skill [--dry-run] [--json]\nLink the bundled skill in ~/.agents/skills and ~/.claude/skills without overwriting existing skills.\n",
        );
        return 0;
      }
      const links = skillLinks(io.deps.env ?? process.env, true, !!values["dry-run"]);
      if (values.json) io.print({ source: SKILL, links });
      else for (const l of links) io.stdout.write(`${l.path}  ${l.status} ${l.fix ?? ""}\n`);
      return links.some((l) => l.fix) ? 1 : 0;
    },
  ),
  "install-cli": command(LOCAL, (io, _, raw) =>
    runInstallCli(raw, { stdout: io.stdout, stderr: io.stderr, env: io.deps.env, cwd: io.deps.cwd }),
  ),
  ls: command({ needsRexBlock: true }, async (io, _, raw) =>
    io.print(await ops.listJobs(io.ctx(), { all: raw.includes("--all") })),
  ),
  help: command({ ...LOCAL, aliases: ["-h", "--help"] }, (io) => {
    io.stdout.write(`${formatUsage(io.deps.env, io.stdout)}\n`);
    return 0;
  }),
};

async function dispatch(argv: string[], deps: CliDeps): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const [name = "help", ...rest] = argv;
  const entry = Object.hasOwn(COMMANDS, name)
    ? COMMANDS[name]
    : Object.values(COMMANDS).find((c) => c.aliases?.includes(name));
  if (!entry) {
    const errOpts = detectRenderOptions(deps.env ?? process.env, stderr as { isTTY?: boolean; columns?: number });
    stderr.write(
      `${red(`rex-pack: unknown command ${name}`, errOpts.color)}\n\n${formatUsage(deps.env, stderr as { isTTY?: boolean; columns?: number })}\n`,
    );
    return 2;
  }
  const noCtx = (): ops.Ctx => {
    throw new Error(`${name} does not use a Rex pane`);
  };
  const io: Io = {
    ctx: entry.needsRexBlock ? (deps.ctx ?? ctx) : noCtx,
    stdout,
    stderr,
    print: (value) => {
      stdout.write(`${JSON.stringify(value, null, 2)}\n`);
      return 0;
    },
    usageError: () => new Error(`usage: rex-pack ${entry.usage ?? name}`),
    readConfig: deps.loadConfig ?? loadConfig,
    deps,
  };
  const { options, positionals, negative } = entry;
  const parsed = options
    ? parseArgs({ args: rest, options, allowPositionals: positionals === true, allowNegative: negative === true })
    : { values: {}, positionals: [] };
  return await entry.run(io, parsed as Parsed<Opts>, rest);
}

async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  try {
    return await dispatch(argv, deps);
  } catch (error) {
    (deps.stderr ?? process.stderr).write(`rex-pack: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
