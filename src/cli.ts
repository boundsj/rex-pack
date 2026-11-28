#!/usr/bin/env node
// rex-pack CLI: launch workers, wait for them, read their results. Output is JSON unless noted.
import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cliRex } from "./rex.ts";
import { cancel, cleanup, defaultStateDir, followUp, launch, liveStatus, result, wait, type Ctx } from "./jobs.ts";
import { configPath, loadConfig, saveConfig, setField } from "./config.ts";
import { listWorkers } from "./workers.ts";
import { Store, type Job } from "./store.ts";

const USAGE = `rex-pack: delegate bounded tasks to other coding agents (Claude Code, Codex, agy, ...) in Rex panes.

  rex-pack workers                           Workers you can launch, whether installed, and their model
  rex-pack launch -w WORKER [-d DIR] (-t TASK | -f TASK_FILE) [-m MODEL] [-e EFFORT] [-l LABEL] [--trust] [--trust-hooks] [--worktree]
                                             Open a worker pane, send the brief, print the job (JSON).
                                             DIR defaults to the current directory; workers may share it.
                                             --worktree: run in a new worktree from DIR's checkout instead.
  rex-pack wait JOB... [--timeout 540s]      Wait for jobs in parallel; prints their jobs (JSON array)
  rex-pack run  -w WORKER [-d DIR] ...       launch + wait + print result
  rex-pack status JOB                        Job record plus the pane's live status
  rex-pack result JOB                        The worker's complete report (Markdown)
  rex-pack send JOB TEXT                     Follow-up prompt to a finished worker, then wait again
  rex-pack cancel JOB                        Close the worker pane (files and any worktree are kept)
  rex-pack cleanup [JOB...] [--force]        Close panes and remove the worktrees rex-pack made, once their
                                             changes are in your checkout (default: this pane's jobs)
  rex-pack ls [--all]                        Jobs launched from this pane (or all)
  rex-pack config                            Show the config file and its path
  rex-pack config set WORKER.FIELD VALUE     Save a setting, e.g. claude.model claude-opus-5-5
  rex-pack config unset WORKER[.FIELD]       Remove a setting (or a whole worker entry)

Workers run on their CLI's own default model unless -m or a saved default picks one.
Fields: model, effort, transport, use (built-in a wrapper is a variant of), command, modelFlag, args (JSON array).
Run inside a Rex pane (REX_BLOCK set).
Exit codes for wait/run: 0 all done, 10 any blocked, 11 any error/no_result/exited, 124 any still running.`;

function ctx(): Ctx {
  const parentBlock = process.env.REX_BLOCK;
  if (!parentBlock) throw new Error("REX_BLOCK is not set: run inside a Rex pane (or prefix with REX_BLOCK=…)");
  const stateDir = defaultStateDir();
  return { store: new Store(join(stateDir, "jobs.sqlite")), rex: cliRex(parentBlock), stateDir, parentBlock, config: loadConfig() };
}

const print = (v: unknown) => process.stdout.write(JSON.stringify(v, null, 2) + "\n");

function exitFor(jobs: Job[]): number {
  if (jobs.some((j) => j.status === "blocked")) return 10;
  if (jobs.some((j) => ["error", "no_result", "exited", "cancelled"].includes(j.status))) return 11;
  if (jobs.some((j) => j.status === "running" || j.status === "launching")) return 124;
  return 0;
}

const launchOpts = {
  worker: { type: "string", short: "w" },
  provider: { type: "string", short: "p" }, // older name for --worker
  dir: { type: "string", short: "d" },
  task: { type: "string", short: "t" },
  "task-file": { type: "string", short: "f" },
  model: { type: "string", short: "m" },
  effort: { type: "string", short: "e" },
  label: { type: "string", short: "l" },
  trust: { type: "boolean" },
  "trust-hooks": { type: "boolean" },
  worktree: { type: "boolean" },
  timeout: { type: "string" },
} as const;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "workers":
    case "providers":
      print(listWorkers(loadConfig()));
      return 0;

    case "config": {
      const [sub, key, ...value] = rest;
      if (sub === undefined) {
        print({ path: configPath(), config: loadConfig() });
        return 0;
      }
      if ((sub !== "set" && sub !== "unset") || !key || (sub === "set" ? !value.length : value.length)) {
        throw new Error("usage: rex-pack config [set WORKER.FIELD VALUE | unset WORKER[.FIELD]]");
      }
      const next = setField(loadConfig(), key, sub === "set" ? value.join(" ") : undefined);
      saveConfig(next);
      print({ path: configPath(), config: next });
      return 0;
    }

    case "launch":
    case "run": {
      const { values: v } = parseArgs({ args: rest, options: launchOpts });
      const worker = v.worker ?? v.provider;
      if (!worker) throw new Error("launch needs -w WORKER (see `rex-pack workers`)");
      const task = v.task ?? (v["task-file"] ? readFileSync(v["task-file"], "utf8") : undefined);
      if (!task) throw new Error("launch needs -t TASK or -f TASK_FILE");
      const c = ctx();
      let job = await launch(c, {
        worker,
        workdir: v.dir ?? process.cwd(),
        task,
        ...(v.model ? { model: v.model } : {}),
        ...(v.effort !== undefined ? { effort: v.effort } : {}),
        ...(v.label ? { label: v.label } : {}),
        ...(v.trust ? { trust: true } : {}),
        ...(v["trust-hooks"] ? { trustHooks: true } : {}),
        ...(v.worktree ? { worktree: true } : {}),
      });
      if (cmd === "launch") {
        print(job);
        return exitFor([job]) === 124 ? 0 : exitFor([job]);
      }
      if (job.status === "running") job = await wait(c, job.id, v.timeout);
      const r = result(c, job.id);
      print(r.job);
      if (r.text) process.stdout.write("\n" + r.text);
      return exitFor([r.job]);
    }

    case "wait": {
      const { values: v, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { timeout: { type: "string" } } });
      if (!positionals.length) throw new Error("wait needs at least one JOB");
      const c = ctx();
      const jobs = await Promise.all(positionals.map((id) => wait(c, id, v.timeout)));
      print(jobs);
      return exitFor(jobs);
    }

    case "status": {
      const id = rest[0];
      if (!id) throw new Error("status needs JOB");
      print(await liveStatus(ctx(), id));
      return 0;
    }

    case "result": {
      const id = rest[0];
      if (!id) throw new Error("result needs JOB");
      const r = result(ctx(), id);
      if (r.text === null) {
        process.stderr.write(`rex-pack: no result yet for ${id} (status ${r.job.status})\n`);
        return 1;
      }
      process.stdout.write(r.text);
      return 0;
    }

    case "send": {
      const [id, ...words] = rest;
      if (!id || !words.length) throw new Error("send needs JOB and TEXT");
      print(await followUp(ctx(), id, words.join(" ")));
      return 0;
    }

    case "cancel": {
      const id = rest[0];
      if (!id) throw new Error("cancel needs JOB");
      print(await cancel(ctx(), id));
      return 0;
    }

    case "cleanup": {
      const { values: v, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { force: { type: "boolean" } } });
      const c = ctx();
      const ids = positionals.length
        ? positionals
        : c.store.list(c.parentBlock).filter((j) => j.block_id || j.branch).map((j) => j.id);
      const out = [];
      for (const id of ids) out.push(await cleanup(c, id, v.force ?? false));
      print(out);
      return out.some((r) => r.worktree === "kept") ? 1 : 0;
    }

    case "ls": {
      const c = ctx();
      print(c.store.list(rest.includes("--all") ? undefined : c.parentBlock));
      return 0;
    }

    case undefined:
    case "help":
    case "-h":
    case "--help":
      process.stdout.write(USAGE + "\n");
      return 0;

    default:
      process.stderr.write(`rex-pack: unknown command ${cmd}\n\n${USAGE}\n`);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(`rex-pack: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  },
);
