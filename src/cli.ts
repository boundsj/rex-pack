#!/usr/bin/env node
// rex-pack CLI: launch workers, wait for them, read their results. Output is JSON unless noted.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { z } from "zod";
import { Approvals, loadConfig } from "./config.ts";
import { runInstallCli } from "./install-cli.ts";
import { type McpCliDeps, runMcp } from "./mcp/cli.ts";
import * as ops from "./ops.ts";
import { ApprovalPersist } from "./protocol/session.ts";
import { DEFAULT_PRUNE_AGE } from "./prune.ts";
import { cliRex } from "./rex.ts";
import { Store } from "./store.ts";
import { runUpdate, type UpdateCliDeps } from "./update/cli.ts";
import type { LiveDisplayStream } from "./update/live.ts";
import { chartOptions, renderUsageChart, UsageOpError, usage, usageOp, usageTimeoutMs } from "./usage/index.ts";
import { runWt } from "./wt/cli.ts";

const USAGE = `rex-pack: delegate bounded tasks to other coding agents (Claude Code, Codex, agy, ...) in Rex panes.

  rex-pack workers [--check]                 List workers and models. --check probes sign-in without starting a turn.
  rex-pack launch -w WORKER [-d DIR] (-t TASK | -f TASK_FILE) [-m MODEL] [-e EFFORT] [--speed SPEED] [--approvals auto|ask] [-l LABEL] [--trust] [--trust-hooks] [--worktree]
                                             [--[no-]retry-usage-limits] [--[no-]retry-after-interruption]
                                             Open a worker pane, send the brief, print the job (JSON).
                                             DIR defaults to the current directory; workers may share it.
                                             --worktree: run in a new worktree from DIR's checkout instead.
  rex-pack wait JOB... [--timeout 540s] [--close]
                                             Wait in parallel and optionally close settled panes
  rex-pack run  -w WORKER [-d DIR] ... [--approvals auto|ask] [--keep]
                                             Launch, wait, print the result, and close the settled pane
  rex-pack status JOB [--events]             Job record and live status, or the structured transcript
  rex-pack approve JOB REQ [--seq N] [--persist session|always]
                                             Approve the displayed request (once, or session/always when offered)
  rex-pack deny JOB REQ [--seq N] [--message TEXT]
  rex-pack answer JOB REQ [--seq N] (TEXT | --json '{"qid":"text"}')
  rex-pack result JOB [--keep]               The worker's complete report (Markdown). Closes a finished
                                             worker's pane; --keep leaves it open for a follow-up send.
  rex-pack send JOB TEXT                     Follow-up prompt to an idle worker, or add TEXT to a running
                                             claude/codex/muse turn
  rex-pack resume JOB [--timeout 540s]       Resume a claude/codex worker whose host or provider stopped
                                             mid-turn, in a new pane on the same session, then wait like
                                             wait. Never resumes a cancelled job or repeats input that may
                                             have been sent; such jobs are held for inspection instead.
  rex-pack recover                           Resume this parent's interrupted claude/codex workers (same pane
                                             or same REX_PACK_PARENT_ID / REX_SESSION) that may resume by
                                             themselves; print what happened to each
  rex-pack cancel JOB                        Close the worker pane (files and any worktree are kept)
  rex-pack cleanup [JOB...] [--force]        Close panes and remove the worktrees rex-pack made, once their
                                             changes are in your checkout (default: this pane's jobs)
  rex-pack cleanup [JOB...] --done           Close settled panes and keep their worktrees
  rex-pack ls [--all]                        Jobs launched from this pane (or all)
  rex-pack prune [--older-than 30d] [--dry-run]
                                             Delete finished jobs older than the cutoff (job folder, host
                                             folder, database row), then VACUUM. Keeps running, blocked, or waiting
                                             jobs, open panes, and worktrees cleanup kept. --dry-run lists them.
  rex-pack usage [WORKER...] [--json] [--no-color] [--ascii] [--timeout 20s]
                                             How much each worker has left (5-hour, weekly, per model).
                                             Reads only what each CLI reports; never starts a turn.
  rex-pack update [--local | --hosts LIST] [--only LIST] [--dry-run] [--yes] [--force] [--force-rex-restart]
                  [--json] [--no-color] [--ascii] [--timeout 180s]
                                             Update the agent CLIs (claude, codex, agy, pi, grok, muse) and
                                             Rex Server on this Mac and every reachable Rex host. Shows the
                                             plan and asks first. --local: this machine only. --hosts and
                                             --only take comma-separated names. --dry-run: show the plan
                                             and commands, change nothing. --yes: no prompts; a Rex Server
                                             with active sessions is skipped unless --force-rex-restart.
                                             --force: update agent CLIs even if they appear in use.
                                             --json needs --yes or --dry-run. Never uses sudo and never
                                             installs a missing CLI. Exit 0 ok, 1 any failure or
                                             unreachable host, 2 bad flags. Does not need REX_BLOCK.
  rex-pack install-cli [--dir DIR] [--force] [--dry-run] [--json]
                                             Install a rex-pack launcher (default ~/.local/bin) that runs
                                             this checkout with the current Node, so version-manager
                                             switches do not break it. See rex-pack install-cli --help.
  rex-pack wt NAME [--from REF] [-- CMD...]  Enter (or create) the git worktree for branch NAME; prints its folder
  rex-pack wt list | cleanup [NAME] | cleanup --merged | init zsh
                                             List, remove, or sweep merged worktrees; zsh integration.
                                             See rex-pack wt --help. Does not need REX_BLOCK.
  rex-pack config                            Show the config file and its path
  rex-pack config set WORKER.FIELD VALUE     Save a setting, e.g. claude.model claude-opus-5-5
                                             (retry.FIELD sets the default for every worker)
  rex-pack config unset WORKER[.FIELD]       Remove a setting (or a whole worker entry)
  rex-pack playbooks                         Every saved playbook, its repo, whether it applies and wins
                                             here, and any errors (dir: ~/.config/rex-pack/playbooks)
  rex-pack playbook remove NAME [--global]   Delete the playbook file that wins here (--global: the global one)
  rex-pack mcp                               Serve these commands as MCP tools over stdio (for an agent's MCP
                                             client). Outside a Rex pane it serves no tools.
  rex-pack mcp --http [--host HOST] [--port PORT] [--path PATH] [--default-dir DIR] [--token-file FILE]
                                             Serve them over Streamable HTTP (default http://127.0.0.1:7429/mcp).
                                             Works without REX_BLOCK. See rex-pack mcp --help.
  rex-pack mcp service <install|uninstall|status>
                                             Run the HTTP server as a launchd / systemd --user service.

Workers run on their CLI's own default model unless -m or a saved default picks one.
Workers use automatic approval review where supported. Use --approvals ask to ask a person first.
Grok and OpenCode use ACP. Muse uses its native MSP, with approval requests shown in the worker pane.
Fields: model, effort, speed, approvals (auto or ask), transport, use (built-in a wrapper is a variant of), command, modelFlag, args (JSON array),
usage (local), retry.usageLimits and retry.afterInterruption (true or false; default true).
Run inside a Rex pane (REX_BLOCK set).
Exit codes for wait/run: 0 all done, 10 any blocked, 11 any error/no_result/exited/cancelled,
12 any waiting (a usage limit; the worker resumes by itself at reset_at), 124 any still running.
wait returns as soon as any job is blocked or waiting, with the others' current status.
wait resumes a claude/codex worker it launched whose host or provider died mid-turn (at most 3 times
in 5 minutes; --no-retry-after-interruption turns this off). held_for_inspection: true means rex-pack
could not tell what the worker did; its pane stays open and nothing resumes it by itself.`;

interface CliDeps {
  ctx?: () => ops.Ctx;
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
  ctx: () => ops.Ctx;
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

function ctx(): ops.Ctx {
  const parentBlock = process.env.REX_BLOCK;
  if (!parentBlock) throw new Error("REX_BLOCK is not set: run inside a Rex pane (or prefix with REX_BLOCK=…)");
  const stateDir = ops.defaultStateDir();
  const store = new Store(join(stateDir, "jobs.sqlite"));
  return { store, rex: cliRex(parentBlock), stateDir, parentBlock, config: loadConfig() };
}

function parseAnswers(input: string): Record<string, string> {
  try {
    return z.record(z.string(), z.string()).parse(JSON.parse(input));
  } catch {
    throw new Error("--json needs an object that maps question IDs to text answers");
  }
}

const LAUNCH = {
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
  const c = io.ctx();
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
    const r = await ops.runJob(io.ctx(), launchOptions(v), opts);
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
    return io.print(await ops.respondRequest(io.ctx(), id, req, input, seq));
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
  const outcome = await ops.resumeJob(io.ctx(), id, { deadline });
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
  workers: command({ ...LOCAL, aliases: ["providers"], options: { check: B } }, async (io, { values }) =>
    io.print(await ops.inspectWorkers(io.readConfig(), { check: values.check === true })),
  ),
  usage: command(LOCAL, (io, _, raw) => runUsage(io, raw)),
  update: command(LOCAL, (io, _, raw) => runUpdate(raw, { ...io, env: io.deps.env, update: io.deps.update })),
  config: command({ ...LOCAL, usage: "config [set WORKER.FIELD VALUE | unset WORKER[.FIELD]]" }, (io, _, raw) => {
    const [sub, key, ...value] = raw;
    if (sub !== undefined && sub !== "set" && sub !== "unset") throw io.usageError();
    const input = { ...(key !== undefined ? { key } : {}), ...(value.length ? { value: value.join(" ") } : {}) };
    return io.print(ops.configOp(sub ?? "get", input, { loadConfig: io.readConfig }));
  }),
  playbooks: command({ ...LOCAL, usage: "playbooks", options: {}, positionals: true }, (io, { positionals }) => {
    if (positionals.length) throw io.usageError();
    return io.print(ops.playbooksOp("list", playbookOpts(io)));
  }),
  playbook: command(
    { ...LOCAL, usage: "playbook remove NAME [--global]", options: { global: B }, positionals: true },
    (io, { values, positionals: [sub, name, ...extra] }) => {
      if (sub !== "remove" || !name || extra.length) throw io.usageError();
      return io.print(ops.playbooksOp("remove", { ...playbookOpts(io), name, global: values.global === true }));
    },
  ),
  launch,
  run,
  wait: command({ ...JOBS, options: { timeout: S, close: B } }, async (io, { values: v, positionals }) => {
    if (!positionals.length) throw new Error("wait needs at least one JOB");
    const opts = { ...(v.timeout !== undefined ? { timeout: v.timeout } : {}), close: v.close === true };
    const { jobs } = await ops.waitJobs(io.ctx(), positionals, opts);
    io.print(jobs);
    return ops.exitFor(jobs);
  }),
  status: command({ ...JOBS, options: { events: B } }, async (io, { values, positionals: [id, ...extra] }) => {
    if (!id || extra.length) throw new Error("status needs JOB");
    const status = await ops.jobStatus(io.ctx(), id, { events: values.events === true });
    if (status.kind !== "events") io.print(status.status);
    else if (status.events) io.stdout.write(`${status.events}\n`);
    return 0;
  }),
  approve: decision("approve"),
  deny: decision("deny"),
  answer: decision("answer"),
  result: command({ ...JOBS, options: { keep: B } }, async (io, { values, positionals: [id] }) => {
    if (!id) throw new Error("result needs JOB");
    const r = await ops.readResult(io.ctx(), id, { keep: values.keep === true });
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
    return io.print(await ops.sendJob(io.ctx(), id, words.join(" ")));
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
    return io.print(await ops.cancelJob(io.ctx(), id));
  }),
  cleanup: command({ ...JOBS, options: { force: B, done: B } }, async (io, { values: v, positionals }) => {
    const opts = {
      ...(positionals.length ? { jobs: positionals } : {}),
      done: v.done === true,
      force: v.force ?? false,
    };
    const { results, incomplete } = await ops.cleanupJobs(io.ctx(), opts);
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
  mcp: command(LOCAL, (io, _, raw) => runMcp(raw, { ...io, env: io.deps.env, mcp: io.deps.mcp })),
  "install-cli": command(LOCAL, (io, _, raw) =>
    runInstallCli(raw, { stdout: io.stdout, stderr: io.stderr, env: io.deps.env, cwd: io.deps.cwd }),
  ),
  ls: command({ needsRexBlock: true }, (io, _, raw) =>
    io.print(ops.listJobs(io.ctx(), { all: raw.includes("--all") })),
  ),
  help: command({ ...LOCAL, aliases: ["-h", "--help"] }, (io) => {
    io.stdout.write(`${USAGE}\n`);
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
    stderr.write(`rex-pack: unknown command ${name}\n\n${USAGE}\n`);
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
