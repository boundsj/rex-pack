#!/usr/bin/env node
// rex-pack CLI: launch workers, wait for them, read their results. Output is JSON unless noted.
import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { cliRex } from "./rex.ts";
import { DEFAULT_PRUNE_AGE } from "./prune.ts";
import { cancel, defaultStateDir, durationMs, followUp, recover, type Ctx, type LaunchOptions } from "./jobs.ts";
import { Approvals, loadConfig } from "./config.ts";
import type { RetryOverrides } from "./workers.ts";
import {
  cleanupJobs, configOp, exitFor, inspectWorkers, jobStatus, launchJob, playbooksOp, pruneOp, readResult, respondRequest,
  resumeJob, runJob, safePruneHint, usageOp, usageTimeoutMs, waitJobs, UsageOpError, type DecisionInput,
} from "./ops.ts";
import { Store } from "./store.ts";
import { chartOptions, renderUsageChart, usage } from "./usage/index.ts";
import {
  DEFAULT_TARGET_TIMEOUT_MS, createLiveDisplay, executeUpdates, parseHostsFilter, parseOnlyFilter, planUpdates, renderPlan,
  resolveConfiguredTargets, resolveRenderOptions, toPublicUpdatePlan, toPublicUpdateReport, UpdateError,
  type ExecutedUpdateReport, type LiveDisplay, type RexRestartConfirmRequest, type UpdatePlan,
} from "./update/index.ts";
import { planOrReportFailed } from "./update/runner.ts";
import { redactSecrets } from "./secrets.ts";
import { redactHostText } from "./update/types.ts";
import type { McpHttpDeps, McpHttpOptions } from "./mcp/http.ts";
import type { InstallResult, ServiceDeps, ServiceStatus, TailscaleServeHint, UninstallResult } from "./mcp/service.ts";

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
  rex-pack approve JOB REQ [--seq N]         Approve the displayed request once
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

function ctx(): Ctx {
  const parentBlock = process.env.REX_BLOCK;
  if (!parentBlock) throw new Error("REX_BLOCK is not set: run inside a Rex pane (or prefix with REX_BLOCK=…)");
  const stateDir = defaultStateDir();
  return { store: new Store(join(stateDir, "jobs.sqlite")), rex: cliRex(parentBlock), stateDir, parentBlock, config: loadConfig() };
}

function parseAnswers(input: string): Record<string, string> {
  try {
    return z.record(z.string(), z.string()).parse(JSON.parse(input));
  } catch {
    throw new Error("--json needs an object that maps question IDs to text answers");
  }
}

const launchOpts = {
  worker: { type: "string", short: "w" },
  provider: { type: "string", short: "p" }, // older name for --worker
  dir: { type: "string", short: "d" },
  task: { type: "string", short: "t" },
  "task-file": { type: "string", short: "f" },
  model: { type: "string", short: "m" },
  effort: { type: "string", short: "e" },
  speed: { type: "string" },
  approvals: { type: "string" },
  label: { type: "string", short: "l" },
  trust: { type: "boolean" },
  "trust-hooks": { type: "boolean" },
  worktree: { type: "boolean" },
  timeout: { type: "string" },
  "retry-usage-limits": { type: "boolean" },
  "retry-after-interruption": { type: "boolean" },
} as const;

export interface PromptOptions {
  /** Plain output mode (--no-color, --ascii, NO_COLOR, TERM=dumb, or a pipe): no cursor control. */
  plain: boolean;
  /** Ctrl-C at the prompt: cancel the whole run (exit 130), never "declined". */
  onInterrupt: () => void;
}

/** Injectable pieces of `rex-pack update`, for tests. */
export interface UpdateCliDeps {
  planUpdates?: typeof planUpdates;
  executeUpdates?: typeof executeUpdates;
  /**
   * Ask one question and return the answer. Default: readline on stdin, prompt on stderr. `onInterrupt`
   * must be called for Ctrl-C at the prompt; `plain` asks for line I/O with no terminal escapes.
   */
  prompt?: (question: string, signal: AbortSignal, opts?: PromptOptions) => Promise<string>;
  /** Whether stdin is interactive. Default: process.stdin.isTTY. */
  stdinIsTTY?: boolean;
  /** Forwarded to the live display. */
  now?: () => number;
}

interface CliDeps {
  ctx?: () => Ctx;
  stdout?: Pick<NodeJS.WriteStream, "write"> & {
    isTTY?: boolean; columns?: number; rows?: number;
    on?: (event: "resize", listener: () => void) => unknown;
    off?: (event: "resize", listener: () => void) => unknown;
  };
  usage?: typeof usage;
  env?: NodeJS.ProcessEnv;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  loadConfig?: typeof loadConfig;
  playbooksDir?: string;
  cwd?: string;
  update?: UpdateCliDeps;
  mcp?: McpCliDeps;
}

/** Injectable pieces of `rex-pack mcp --http` and `rex-pack mcp service`, for tests. */
export interface McpCliDeps {
  runHttp?: (opts: McpHttpOptions, deps: McpHttpDeps) => Promise<number>;
  service?: Partial<ServiceDeps>;
}

export async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  try {
    return await dispatch(argv, deps.ctx ?? ctx, stdout, stderr, deps.loadConfig ?? loadConfig, deps);
  } catch (error) {
    stderr.write(`rex-pack: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

async function dispatch(
  argv: string[], context: () => Ctx, stdout: NonNullable<CliDeps["stdout"]>,
  stderr: NonNullable<CliDeps["stderr"]>, readConfig: typeof loadConfig, deps: CliDeps = {},
): Promise<number> {
  const print = (value: unknown) => stdout.write(JSON.stringify(value, null, 2) + "\n");
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "workers":
    case "providers": {
      const { values } = parseArgs({ args: rest, options: { check: { type: "boolean" } } });
      print(await inspectWorkers(readConfig(), { check: values.check === true }));
      return 0;
    }

    case "usage": {
      let parsed;
      try {
        parsed = parseArgs({
          args: rest, allowPositionals: true,
          options: { json: { type: "boolean" }, "no-color": { type: "boolean" }, ascii: { type: "boolean" }, timeout: { type: "string" } },
        });
      } catch {
        stderr.write("rex-pack: usage: invalid arguments\n");
        return 2;
      }
      const { values, positionals } = parsed;
      let timeoutMs: number | undefined;
      try {
        timeoutMs = usageTimeoutMs(values.timeout);
      } catch {
        stderr.write("rex-pack: usage: --timeout must be between 100ms and 10m\n");
        return 2;
      }
      let config;
      try {
        config = readConfig();
      } catch {
        stderr.write("rex-pack: usage: invalid rex-pack config\n");
        return 2;
      }
      const env = deps.env ?? process.env;
      const controller = new AbortController();
      let interrupted = 0;
      const onSigint = () => { interrupted ||= 130; controller.abort(); };
      const onSigterm = () => { interrupted ||= 143; controller.abort(); };
      process.on("SIGINT", onSigint);
      process.on("SIGTERM", onSigterm);
      try {
        const report = await usageOp(config, {
          workers: positionals,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          env,
          signal: controller.signal,
          usage: deps.usage ?? usage,
        });
        if (interrupted) return interrupted;
        if (values.json) print(report);
        else {
          const opts = chartOptions(env, stdout, { noColor: values["no-color"], ascii: values.ascii });
          stdout.write(renderUsageChart(report, { ...opts, now: Date.now() }) + "\n");
        }
        return 0;
      } catch (error) {
        if (interrupted) return interrupted;
        if (error instanceof UsageOpError && error.kind === "unknown_worker") {
          stderr.write("rex-pack: usage: unknown worker\n");
          return 2;
        }
        stderr.write("rex-pack: usage: couldn't read usage\n");
        return 1;
      } finally {
        process.off("SIGINT", onSigint);
        process.off("SIGTERM", onSigterm);
      }
    }

    case "update":
      return await runUpdate(rest, stdout, stderr, readConfig, deps);

    case "config": {
      const [sub, key, ...value] = rest;
      if (sub !== undefined && sub !== "set" && sub !== "unset") {
        throw new Error("usage: rex-pack config [set WORKER.FIELD VALUE | unset WORKER[.FIELD]]");
      }
      print(configOp(sub ?? "get", { ...(key !== undefined ? { key } : {}), ...(value.length ? { value: value.join(" ") } : {}) }, { loadConfig: readConfig }));
      return 0;
    }

    case "playbooks": {
      const { positionals } = parseArgs({ args: rest, allowPositionals: true, options: {} });
      if (positionals.length) throw new Error("usage: rex-pack playbooks");
      print(playbooksOp("list", { ...(deps.playbooksDir !== undefined ? { playbooksDir: deps.playbooksDir } : {}), cwd: deps.cwd ?? process.cwd(), loadConfig: readConfig }));
      return 0;
    }

    case "playbook": {
      const { values: v, positionals: [sub, name, ...extra] } = parseArgs({
        args: rest, allowPositionals: true, options: { global: { type: "boolean" } },
      });
      if (sub !== "remove" || !name || extra.length) throw new Error("usage: rex-pack playbook remove NAME [--global]");
      print(playbooksOp("remove", {
        ...(deps.playbooksDir !== undefined ? { playbooksDir: deps.playbooksDir } : {}), cwd: deps.cwd ?? process.cwd(), loadConfig: readConfig,
        name, global: v.global === true,
      }));
      return 0;
    }

    case "launch":
    case "run": {
      const { values: v } = parseArgs({
        args: rest,
        allowNegative: true,
        options: { ...launchOpts, ...(cmd === "run" ? { keep: { type: "boolean" } as const } : {}) },
      });
      const worker = v.worker ?? v.provider;
      if (!worker) throw new Error("launch needs -w WORKER (see `rex-pack workers`)");
      const task = v.task ?? (v["task-file"] ? readFileSync(v["task-file"], "utf8") : undefined);
      if (!task) throw new Error("launch needs -t TASK or -f TASK_FILE");
      const approvals = Approvals.optional().safeParse(v.approvals);
      if (!approvals.success) throw new Error("--approvals must be auto or ask");
      const retry: RetryOverrides = {
        ...(v["retry-usage-limits"] !== undefined ? { usageLimits: v["retry-usage-limits"] } : {}),
        ...(v["retry-after-interruption"] !== undefined ? { afterInterruption: v["retry-after-interruption"] } : {}),
      };
      const c = context();
      const opts: LaunchOptions = {
        worker,
        workdir: v.dir ?? process.cwd(),
        task,
        ...(v.model ? { model: v.model } : {}),
        ...(v.effort !== undefined ? { effort: v.effort } : {}),
        ...(v.speed !== undefined ? { speed: v.speed } : {}),
        notice: (message) => { stderr.write(`rex-pack: ${message}\n`); },
        ...(approvals.data !== undefined ? { approvals: approvals.data } : {}),
        ...(v.label ? { label: v.label } : {}),
        ...(v.trust ? { trust: true } : {}),
        ...(v["trust-hooks"] ? { trustHooks: true } : {}),
        ...(v.worktree ? { worktree: true } : {}),
        ...(Object.keys(retry).length ? { retry } : {}),
        // The CLI shows a failed launch's original diagnostic; the saved row keeps the safe text.
        originalDiagnostics: true,
      };
      // A failure after the job row exists still throws here (exit 2, nothing on stdout, the original
      // diagnostic on stderr), as the CLI always has. Only MCP asks for the durable receipt instead.
      if (cmd === "launch") {
        const { job } = await launchJob(c, opts);
        print(job);
        // The receipt comes first: the hint scans the state folder.
        const pruneHint = safePruneHint(c);
        if (pruneHint) stderr.write(pruneHint + "\n");
        return exitFor([job]) === 124 ? 0 : exitFor([job]);
      }
      const run = await runJob(c, opts, { ...(v.timeout !== undefined ? { timeout: v.timeout } : {}), keep: v.keep === true });
      print(run.job);
      if (run.result) stdout.write("\n" + run.result);
      return exitFor([run.job]);
    }

    case "wait": {
      const { values: v, positionals } = parseArgs({
        args: rest, allowPositionals: true, options: { timeout: { type: "string" }, close: { type: "boolean" } },
      });
      if (!positionals.length) throw new Error("wait needs at least one JOB");
      // As soon as one job needs attention (blocked) or is waiting out a usage limit, stop waiting
      // for the others and report every job as it stands now.
      const { jobs } = await waitJobs(context(), positionals, {
        ...(v.timeout !== undefined ? { timeout: v.timeout } : {}), close: v.close === true,
      });
      print(jobs);
      return exitFor(jobs);
    }

    case "status": {
      const { values, positionals: [id, ...extra] } = parseArgs({
        args: rest, allowPositionals: true, options: { events: { type: "boolean" } },
      });
      if (!id || extra.length) throw new Error("status needs JOB");
      const status = await jobStatus(context(), id, { events: values.events === true });
      if (status.kind === "events") {
        if (status.events) stdout.write(status.events + "\n");
      } else print(status.status);
      return 0;
    }

    case "approve":
    case "deny":
    case "answer": {
      const { values, positionals: [id, req, ...words] } = parseArgs({
        args: rest, allowPositionals: true, options: {
          seq: { type: "string" }, message: { type: "string" }, json: { type: "string" },
        },
      });
      if (!id || !req) throw new Error(`${cmd} needs JOB and REQ`);
      if ((cmd !== "answer" && (words.length || values.json !== undefined)) || (cmd !== "deny" && values.message !== undefined)) {
        throw new Error(`invalid options for ${cmd}`);
      }
      const input: DecisionInput = cmd === "deny"
        ? { kind: "deny", ...(values.message !== undefined ? { message: values.message } : {}) }
        : cmd === "answer"
          ? {
            kind: "answer",
            ...(words.length ? { text: words.join(" ") } : {}),
            ...(values.json !== undefined ? { answers: () => parseAnswers(values.json!) } : {}),
          }
          : { kind: "approve" };
      print(await respondRequest(context(), id, req, input, values.seq === undefined ? undefined : Number(values.seq)));
      return 0;
    }

    case "result": {
      const { values: v, positionals: [id] } = parseArgs({
        args: rest, allowPositionals: true, options: { keep: { type: "boolean" } },
      });
      if (!id) throw new Error("result needs JOB");
      const r = readResult(context(), id, { keep: v.keep === true });
      if (r.text === null) {
        stderr.write(`rex-pack: no result yet for ${id} (status ${r.job.status})\n`);
        return 1;
      }
      stdout.write(r.text);
      // The report is already out. A pane that will not close must not change this command's outcome.
      await r.closePane();
      return 0;
    }

    case "send": {
      const [id, ...words] = rest;
      if (!id || !words.length) throw new Error("send needs JOB and TEXT");
      print(await followUp(context(), id, words.join(" ")));
      return 0;
    }

    case "resume": {
      const { values: v, positionals: [id, ...extra] } = parseArgs({
        args: rest, allowPositionals: true, options: { timeout: { type: "string" } },
      });
      if (!id || extra.length) throw new Error("resume needs JOB");
      // One deadline covers the replacement's startup and the wait that follows it.
      const deadline = Date.now() + durationMs(v.timeout ?? "540s");
      const outcome = await resumeJob(context(), id, { deadline });
      if (!outcome.resumed) {
        // The CLI's refusal prints the stored row it was judged from, as it always has: a live
        // observation (MCP's view) must not turn a refusal into a success.
        print({ ...outcome.row, action: outcome.action, resumed: false, reason: outcome.reason });
        if (outcome.row.status === "done") return 0;
        stderr.write(`rex-pack: ${id} was not resumed: ${outcome.reason ?? outcome.action}\n`);
        return 1;
      }
      print({ ...outcome.job, action: outcome.action, resumed: true, reason: null });
      return exitFor([outcome.job]);
    }

    case "recover": {
      const { positionals } = parseArgs({ args: rest, allowPositionals: true, options: {} });
      if (positionals.length) throw new Error("usage: rex-pack recover");
      print(await recover(context()));
      return 0;
    }

    case "cancel": {
      const id = rest[0];
      if (!id) throw new Error("cancel needs JOB");
      print(await cancel(context(), id));
      return 0;
    }

    case "cleanup": {
      const { values: v, positionals } = parseArgs({
        args: rest, allowPositionals: true, options: { force: { type: "boolean" }, done: { type: "boolean" } },
      });
      const { results, incomplete } = await cleanupJobs(context(), {
        ...(positionals.length ? { jobs: positionals } : {}), done: v.done === true, force: v.force ?? false,
      });
      print(results);
      return incomplete ? 1 : 0;
    }

    case "prune": {
      const { values: v } = parseArgs({
        args: rest, options: { "older-than": { type: "string" }, "dry-run": { type: "boolean" } },
      });
      const olderThanMs = durationMs(v["older-than"] ?? DEFAULT_PRUNE_AGE);
      const dryRun = v["dry-run"] ?? false;
      // The CLI's own context would create state; prune opens a no-create one and closes it.
      const report = await pruneOp({ olderThanMs, dryRun }, context === ctx ? {} : { ctx: context });
      print(report);
      return report.errors.length ? 1 : 0;
    }

    case "mcp":
      return await runMcp(rest, stdout, stderr, readConfig, deps);

    case "ls": {
      const c = context();
      print(c.store.list(rest.includes("--all") ? undefined : c.parentBlock));
      return 0;
    }

    case undefined:
    case "help":
    case "-h":
    case "--help":
      stdout.write(USAGE + "\n");
      return 0;

    default:
      stderr.write(`rex-pack: unknown command ${cmd}\n\n${USAGE}\n`);
      return 2;
  }
}

const MCP_USAGE = `rex-pack mcp: serve rex-pack's commands as MCP tools.

  rex-pack mcp
      Serve over stdio, for an agent's MCP client in a Rex pane. Outside a Rex pane it serves no tools.

  rex-pack mcp --http [--host HOST] [--port PORT] [--path PATH] [--default-dir DIR] [--token-file FILE]
      Serve over Streamable HTTP until SIGINT/SIGTERM. Needs no REX_BLOCK: the first launch opens an
      on-demand Rex session. Each flag wins over its environment variable, which wins over the default.
        --host HOST          Bind address (REX_PACK_MCP_HOST, default 127.0.0.1). A non-loopback
                             host needs a bearer token.
        --port PORT          Port, 1-65535 (REX_PACK_MCP_PORT, default 7429).
        --path PATH          Endpoint path starting with / (REX_PACK_MCP_PATH, default /mcp).
        --default-dir DIR    Folder that tools' relative dir resolves against (REX_PACK_MCP_DEFAULT_DIR,
                             then config mcp.defaultDir, then ~/Developer if present, then ~).
        --token-file FILE    File holding the bearer token. Otherwise REX_PACK_MCP_TOKEN, then
                             REX_PACK_MCP_TOKEN_FILE. No token means loopback only, with no auth.

  rex-pack mcp service <install|uninstall|status> [...]
      Run the HTTP server as a launchd agent (macOS) or systemd --user unit (Linux).
      See rex-pack mcp service --help.

Exit 2 for bad flags or an unusable host, port, path, token, or default folder.`;

const MCP_SERVICE_USAGE = `rex-pack mcp service: run rex-pack mcp --http as a launchd agent (macOS) or systemd --user unit (Linux).

  rex-pack mcp service install [--host HOST] [--port PORT] [--path PATH] [--default-dir DIR]
                               [--token-file FILE] [--generate-token] [--no-auth] [--dry-run] [--json]
      Write the service file and start it. Defaults: 127.0.0.1, port 7429, path /mcp.
        --token-file FILE    Token file to use (default ~/.config/rex-pack/mcp-token, created 0600
                             with a new token when missing).
        --generate-token     Write a new token to the token file, replacing any old one.
        --no-auth            No token. Loopback hosts only.
        --dry-run            Print what would be written and run; change nothing.
  rex-pack mcp service uninstall [--dry-run] [--json]
      Stop the service and remove its file. The token file is kept.
  rex-pack mcp service status [--json]
      Whether the service is installed and running, where it listens, and its auth and logs.

The token itself is never printed. --json prints the full result as JSON.
Exit 0 ok, 2 bad flags or a service error.`;

const HTTP_ONLY_FLAGS = ["host", "port", "path", "default-dir", "token-file"] as const;

/** A port from a flag or environment variable: an integer from 1 to 65535. */
function parsePort(raw: string, source: string): number {
  const port = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new CliUsageError(`${source} must be an integer from 1 to 65535: ${JSON.stringify(raw)}`);
  }
  return port;
}

function checkPath(raw: string, source: string): string {
  if (raw === "" || !raw.startsWith("/")) throw new CliUsageError(`${source} must start with /: ${JSON.stringify(raw)}`);
  return raw;
}

function checkNonEmpty(raw: string, source: string): string {
  if (raw.trim() === "") throw new CliUsageError(`${source} is empty`);
  return raw;
}

class CliUsageError extends Error {}

/** Run parseArgs, turning its errors (unknown flag, missing value, stray argument) into CliUsageError. */
function strictArgs<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }
}

async function runMcp(
  rest: string[], stdout: NonNullable<CliDeps["stdout"]>, stderr: NonNullable<CliDeps["stderr"]>,
  readConfig: typeof loadConfig, deps: CliDeps,
): Promise<number> {
  if (rest[0] === "service") return await runMcpService(rest.slice(1), stdout, stderr, deps);
  let opts: McpHttpOptions;
  let http: boolean;
  try {
    const { values } = strictArgs(() => parseArgs({ args: rest, strict: true, allowPositionals: false, options: {
      help: { type: "boolean", short: "h" },
      http: { type: "boolean" },
      host: { type: "string" },
      port: { type: "string" },
      path: { type: "string" },
      "default-dir": { type: "string" },
      "token-file": { type: "string" },
    } }));
    if (values.help) {
      stdout.write(MCP_USAGE + "\n");
      return 0;
    }
    http = values.http === true;
    if (!http) {
      const given = HTTP_ONLY_FLAGS.filter((name) => values[name] !== undefined);
      if (given.length) throw new CliUsageError(`${given.map((name) => `--${name}`).join(", ")} needs --http`);
      opts = {};
    } else {
      const env = deps.env ?? process.env;
      // A flag wins over its environment variable, which wins over the server's default.
      const pick = (name: "host" | "port" | "path", envName: string): [string, string] | undefined => {
        const flagValue = values[name];
        if (flagValue !== undefined) return [flagValue, `--${name}`];
        const fromEnv = env[envName];
        return fromEnv !== undefined && fromEnv !== "" ? [fromEnv, envName] : undefined;
      };
      const host = pick("host", "REX_PACK_MCP_HOST");
      const port = pick("port", "REX_PACK_MCP_PORT");
      const path = pick("path", "REX_PACK_MCP_PATH");
      opts = {
        ...(host ? { host: checkNonEmpty(host[0], host[1]) } : {}),
        ...(port ? { port: parsePort(port[0], port[1]) } : {}),
        ...(path ? { path: checkPath(path[0], path[1]) } : {}),
        ...(values["default-dir"] !== undefined ? { defaultDir: checkNonEmpty(values["default-dir"], "--default-dir") } : {}),
        ...(values["token-file"] !== undefined ? { tokenFile: checkNonEmpty(values["token-file"], "--token-file") } : {}),
      };
    }
  } catch (error) {
    if (!(error instanceof CliUsageError)) throw error;
    stderr.write(`rex-pack mcp: ${error.message}\n\n${MCP_USAGE}\n`);
    return 2;
  }

  // Loaded only here, so other commands don't pay for the MCP SDK.
  if (!http) {
    const { runMcpServer } = await import("./mcp/index.ts");
    return await runMcpServer();
  }
  const { HttpConfigError, runMcpHttpServer } = await import("./mcp/http.ts");
  const runHttp = deps.mcp?.runHttp ?? runMcpHttpServer;
  const httpDeps: McpHttpDeps = { loadConfig: readConfig, stderr, ...(deps.env ? { env: deps.env } : {}) };
  try {
    return await runHttp(opts, httpDeps);
  } catch (error) {
    if (error instanceof HttpConfigError) {
      stderr.write(`rex-pack mcp: ${error.message}\n`); // Never holds the token.
      return 2;
    }
    throw error;
  }
}

async function runMcpService(
  rest: string[], stdout: NonNullable<CliDeps["stdout"]>, stderr: NonNullable<CliDeps["stderr"]>, deps: CliDeps,
): Promise<number> {
  const [sub, ...args] = rest;
  const usageError = (message: string) => {
    stderr.write(`rex-pack mcp service: ${message}\n\n${MCP_SERVICE_USAGE}\n`);
    return 2;
  };
  if (sub === "--help" || sub === "-h" || sub === "help") {
    stdout.write(MCP_SERVICE_USAGE + "\n");
    return 0;
  }
  if (sub === undefined) return usageError("missing subcommand (install, uninstall, or status)");
  if (sub !== "install" && sub !== "uninstall" && sub !== "status") return usageError(`unknown subcommand ${JSON.stringify(sub)}`);

  const common = { help: { type: "boolean", short: "h" }, json: { type: "boolean" } } as const;
  const dryRunOpt = { "dry-run": { type: "boolean" } } as const;
  const service = await import("./mcp/service.ts");
  const serviceDeps = deps.mcp?.service ?? {};
  const print = (value: unknown) => stdout.write(JSON.stringify(value, null, 2) + "\n");
  try {
    if (sub === "install") {
      const { values } = strictArgs(() => parseArgs({ args, strict: true, allowPositionals: false, options: {
        ...common, ...dryRunOpt,
        host: { type: "string" }, port: { type: "string" }, path: { type: "string" },
        "default-dir": { type: "string" }, "token-file": { type: "string" },
        "generate-token": { type: "boolean" }, "no-auth": { type: "boolean" },
      } }));
      if (values.help) { stdout.write(MCP_SERVICE_USAGE + "\n"); return 0; }
      const result = await service.installService({
        ...(values.host !== undefined ? { host: checkNonEmpty(values.host, "--host") } : {}),
        ...(values.port !== undefined ? { port: parsePort(values.port, "--port") } : {}),
        ...(values.path !== undefined ? { path: checkPath(values.path, "--path") } : {}),
        ...(values["default-dir"] !== undefined ? { defaultDir: checkNonEmpty(values["default-dir"], "--default-dir") } : {}),
        ...(values["token-file"] !== undefined ? { tokenFile: checkNonEmpty(values["token-file"], "--token-file") } : {}),
        ...(values["generate-token"] ? { generateToken: true } : {}),
        ...(values["no-auth"] ? { noAuth: true } : {}),
        ...(values["dry-run"] ? { dryRun: true } : {}),
      }, serviceDeps);
      if (values.json) print(result);
      else stdout.write(renderInstall(result));
      return 0;
    }
    if (sub === "uninstall") {
      const { values } = strictArgs(() => parseArgs({ args, strict: true, allowPositionals: false, options: { ...common, ...dryRunOpt } }));
      if (values.help) { stdout.write(MCP_SERVICE_USAGE + "\n"); return 0; }
      const result = await service.uninstallService({ ...(values["dry-run"] ? { dryRun: true } : {}) }, serviceDeps);
      if (values.json) print(result);
      else stdout.write(renderUninstall(result));
      return 0;
    }
    const { values } = strictArgs(() => parseArgs({ args, strict: true, allowPositionals: false, options: common }));
    if (values.help) { stdout.write(MCP_SERVICE_USAGE + "\n"); return 0; }
    const status = await service.serviceStatus({}, serviceDeps);
    if (values.json) print(status);
    else stdout.write(renderStatus(status));
    return 0;
  } catch (error) {
    if (error instanceof CliUsageError) return usageError(error.message);
    if (error instanceof service.ServiceError) {
      stderr.write(`rex-pack mcp service: ${error.message}\n`); // Never holds the token.
      return 2;
    }
    throw error;
  }
}

function bindUrl(o: { host: string; port: number; path: string }): string {
  const host = o.host.includes(":") && !o.host.startsWith("[") ? `[${o.host}]` : o.host;
  return `http://${host}:${o.port}${o.path}`;
}

function authLine(o: { authEnabled: boolean; tokenFile?: string }): string {
  return o.authEnabled ? `on (token file ${o.tokenFile ?? "?"})` : "off (loopback only)";
}

function hintLines(hint: TailscaleServeHint | undefined): string[] {
  if (!hint) return [];
  const lines = ["Tailscale:"];
  if (hint.command) lines.push(`  ${hint.command}`);
  if (hint.url) lines.push(`  URL: ${hint.url}`);
  lines.push(`  ${hint.note}`);
  return lines;
}

function renderInstall(r: InstallResult): string {
  const tokenNote: Record<InstallResult["tokenAction"], string> = {
    generated: " (new token written)", reused: " (existing token)", none: "",
    "would-generate": " (would write a new token)", "would-reuse": " (would use the existing token)",
  };
  const lines = [
    r.dryRun ? "Dry run: nothing was written or started." : "Installed the rex-pack MCP service.",
    `  Service file: ${r.servicePath}`,
    `  URL:          ${bindUrl(r)}`,
    `  Default dir:  ${r.defaultDir ?? "(server default: ~/Developer if present, else ~)"}`,
    `  Auth:         ${authLine(r)}${r.authEnabled ? tokenNote[r.tokenAction] : ""}`,
  ];
  if (!r.dryRun) lines.push(`  Running:      ${r.running ? `yes${r.pid !== undefined ? ` (pid ${r.pid})` : ""}` : "no"}`);
  if (r.logPath) lines.push(`  Log:          ${r.logPath}`);
  if (r.errLogPath) lines.push(`  Error log:    ${r.errLogPath}`);
  if (r.dryRun && r.commands.length) lines.push("Would run:", ...r.commands.map((c) => `  ${c}`));
  lines.push(...r.warnings.map((w) => `Warning: ${w}`));
  lines.push(...r.notes.map((n) => `Note: ${n}`));
  lines.push(...hintLines(r.tailscaleServeHint));
  return lines.join("\n") + "\n";
}

function renderUninstall(r: UninstallResult): string {
  const lines = [
    r.dryRun
      ? `Dry run: would remove ${r.servicePath}${r.removed ? "" : " (not installed)"}.`
      : r.removed ? `Removed ${r.servicePath}.` : `Not installed (${r.servicePath} did not exist).`,
  ];
  if (r.dryRun && r.commands.length) lines.push("Would run:", ...r.commands.map((c) => `  ${c}`));
  if (r.tokenFile) lines.push(`Kept the token file ${r.tokenFile}.`);
  lines.push(...r.warnings.map((w) => `Warning: ${w}`));
  return lines.join("\n") + "\n";
}

function renderStatus(s: ServiceStatus): string {
  const lines = [
    `Installed: ${s.installed ? `yes (${s.servicePath})` : `no (${s.servicePath})`}`,
    `Running:   ${s.running ? `yes${s.pid !== undefined ? ` (pid ${s.pid})` : ""}` : "no"}${s.state ? ` [${s.state}]` : ""}`,
  ];
  if (s.installed) {
    lines.push(
      `URL:       ${bindUrl(s)}`,
      `Default:   ${s.defaultDir ?? "(server default: ~/Developer if present, else ~)"}`,
      `Auth:      ${authLine(s)}`,
    );
    if (s.logPath) lines.push(`Log:       ${s.logPath}`);
    if (s.errLogPath) lines.push(`Error log: ${s.errLogPath}`);
  }
  lines.push(...hintLines(s.tailscaleServeHint));
  return lines.join("\n") + "\n";
}

const MIN_UPDATE_TIMEOUT_MS = 5_000;
const MAX_UPDATE_TIMEOUT_MS = 30 * 60_000;

async function defaultPrompt(question: string, signal: AbortSignal, opts?: PromptOptions): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  // In plain mode readline must not drive the terminal: no raw mode, no cursor or line-clearing escapes.
  // Ctrl-C then reaches the process as SIGINT, which the CLI's own handler turns into an abort.
  const plain = opts?.plain ?? false;
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: !plain && Boolean(process.stdin.isTTY) });
  // In terminal mode readline reads Ctrl-C itself and emits SIGINT on the interface.
  rl.on("SIGINT", () => opts?.onInterrupt());
  try {
    return await rl.question(question, { signal });
  } finally {
    rl.close();
  }
}

/** Terminal-safe, credential-free text for errors and prompts. Endpoint-shaped words lose credentials and queries. */
function safeText(text: string): string {
  const words = text.replace(/[^\s"'`]+/g, (word) => (/:\/\/|^[^\s/@]+@[^\s/@]|[?#][^\s?#]/.test(word) ? redactHostText(word) : word));
  return redactSecrets(words).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "?");
}

/** `rex-pack update`: plan, confirm, run, and report. Works with or without REX_BLOCK. */
async function runUpdate(
  rest: string[], stdout: NonNullable<CliDeps["stdout"]>, stderr: NonNullable<CliDeps["stderr"]>,
  readConfig: typeof loadConfig, deps: CliDeps,
): Promise<number> {
  const fail = (message: string, code = 2): number => {
    stderr.write(`rex-pack: update: ${safeText(message)}\n`);
    return code;
  };
  let values;
  try {
    ({ values } = parseArgs({
      args: rest, allowPositionals: false, strict: true,
      options: {
        local: { type: "boolean" },
        hosts: { type: "string", multiple: true },
        only: { type: "string", multiple: true },
        "dry-run": { type: "boolean" },
        yes: { type: "boolean", short: "y" },
        force: { type: "boolean" },
        "force-rex-restart": { type: "boolean" },
        json: { type: "boolean" },
        "no-color": { type: "boolean" },
        ascii: { type: "boolean" },
        timeout: { type: "string" },
      },
    }));
  } catch (error) {
    return fail(error instanceof Error ? error.message : "invalid arguments");
  }
  const dryRun = values["dry-run"] === true;
  const yes = values.yes === true;
  const force = values.force === true;
  const forceRexRestart = values["force-rex-restart"] === true;
  const json = values.json === true;
  if (values.local && values.hosts !== undefined) return fail("--local and --hosts can't be used together");
  if (forceRexRestart && !yes) return fail("--force-rex-restart requires --yes");
  if (json && !yes && !dryRun) return fail("--json requires --yes or --dry-run");

  let timeoutMs = DEFAULT_TARGET_TIMEOUT_MS;
  if (values.timeout !== undefined) {
    try {
      timeoutMs = durationMs(values.timeout);
    } catch {
      timeoutMs = Number.NaN;
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs < MIN_UPDATE_TIMEOUT_MS || timeoutMs > MAX_UPDATE_TIMEOUT_MS) {
      return fail("--timeout must be between 5s and 30m");
    }
  }

  let config;
  try {
    config = readConfig();
  } catch {
    return fail("invalid rex-pack config");
  }
  try {
    if (values.hosts !== undefined) parseHostsFilter(values.hosts);
    if (values.only !== undefined) {
      if (values.only.every((v) => v.trim() === "")) throw new UpdateError("--only needs at least one target name", 2);
      parseOnlyFilter(values.only, resolveConfiguredTargets(config));
    }
  } catch (error) {
    if (error instanceof UpdateError) return fail(error.message, error.exitCode);
    throw error;
  }

  const u = deps.update ?? {};
  const stdinIsTTY = u.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  if (!stdinIsTTY && !yes && !dryRun) return fail("non-interactive mode requires --yes or --dry-run");

  const plan$ = u.planUpdates ?? planUpdates;
  const execute$ = u.executeUpdates ?? executeUpdates;
  const prompt = u.prompt ?? defaultPrompt;
  const env = deps.env ?? process.env;

  const controller = new AbortController();
  const onSigint = () => controller.abort("SIGINT");
  const onSigterm = () => controller.abort("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  const abortCode = (): number => (controller.signal.reason === "SIGTERM" ? 143 : 130);

  const planOpts = {
    ...(values.local ? { localOnly: true } : {}),
    ...(values.hosts !== undefined ? { hosts: values.hosts } : {}),
    ...(values.only !== undefined ? { only: values.only } : {}),
    ...(force ? { force: true } : {}),
    timeoutMs, dryRun, signal: controller.signal,
  };
  const runnerDeps = { config };
  let display: LiveDisplay | null = null;
  try {
    if (json) {
      const plan = await plan$(planOpts, runnerDeps);
      if (controller.signal.aborted) return abortCode();
      if (dryRun) {
        stdout.write(JSON.stringify(toPublicUpdatePlan(plan), null, 2) + "\n");
        return planOrReportFailed(plan) ? 1 : 0;
      }
      const report = await execute$(plan, { yes: true, ...(force ? { force: true } : {}), forceRexRestart, timeoutMs, signal: controller.signal }, runnerDeps);
      stdout.write(JSON.stringify(toPublicUpdateReport(report), null, 2) + "\n");
      return report.exitCode;
    }

    const renderOpts = resolveRenderOptions({ noColor: values["no-color"], ascii: values.ascii, stdout, env });
    const liveDisplay = createLiveDisplay(stdout, renderOpts, u.now ? { now: u.now } : {});
    display = liveDisplay;
    const plan = await plan$({ ...planOpts, onEvent: (e) => liveDisplay.onEvent(e) }, runnerDeps);
    if (controller.signal.aborted) return abortCode();
    liveDisplay.pause();
    if (dryRun) {
      liveDisplay.stop();
      stdout.write(renderPlan(plan, { ...renderOpts, showCommands: true }) + "\n");
      return planOrReportFailed(plan) ? 1 : 0;
    }
    liveDisplay.print(renderPlan(plan, renderOpts) + "\n\n");

    const promptOpts: PromptOptions = {
      plain: !renderOpts.color || !renderOpts.utf8,
      onInterrupt: () => controller.abort("SIGINT"),
    };
    const ask = async (question: string): Promise<boolean> => {
      try {
        return /^y(es)?$/i.test((await prompt(question, controller.signal, promptOpts)).trim());
      } catch {
        // Closed input is a "no"; an interrupt is reported by the abort check after the run.
        return false;
      }
    };
    let declined = false;
    const confirmPlan = async (): Promise<boolean> => {
      const ok = await ask("Proceed with updates? [y/N] ");
      if (ok) liveDisplay.resume();
      else declined = true;
      return ok;
    };
    const confirmRexRestart = async (req: RexRestartConfirmRequest): Promise<boolean> => {
      liveDisplay.pause();
      const count = req.activeSessions === null || req.sessionStateUnknown ? "unknown" : String(req.activeSessions);
      const ok = await ask(`Rex Server on ${safeText(redactHostText(req.hostLabel))} has ${count} active session(s). Restart Rex Server anyway? [y/N] `);
      liveDisplay.resume();
      return ok;
    };
    if (yes) liveDisplay.resume();
    const report: ExecutedUpdateReport = await execute$(plan, {
      yes, ...(force ? { force: true } : {}), forceRexRestart, timeoutMs, signal: controller.signal, onEvent: (e) => liveDisplay.onEvent(e),
    }, { ...runnerDeps, confirmPlan, confirmRexRestart });
    if (declined) {
      liveDisplay.stop();
      // Ctrl-C at the prompt cancels the run; it is not a "no".
      if (controller.signal.aborted) return abortCode();
      stdout.write("No changes made.\n");
      return report.exitCode;
    }
    liveDisplay.finish(report);
    return report.exitCode;
  } catch (error) {
    display?.stop();
    if (controller.signal.aborted) return abortCode();
    if (error instanceof UpdateError) return fail(error.message, error.exitCode);
    return fail(error instanceof Error ? error.message : String(error), 1);
  } finally {
    display?.stop();
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
