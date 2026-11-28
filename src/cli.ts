#!/usr/bin/env node
// rex-pack CLI: launch workers, wait for them, read their results. Output is JSON unless noted.
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeDriver } from "./driver.ts";
import { cancel, defaultStateDir, followUp, launch, liveStatus, result, wait, type Ctx } from "./jobs.ts";
import { providers } from "./providers.ts";
import { Store, type Job } from "./store.ts";

const USAGE = `rex-pack: delegate bounded tasks to Codex, Claude Code, and Google Neon workers in Rex panes.

  rex-pack providers                         Providers and default models
  rex-pack launch -p PROVIDER -d DIR (-t TASK | -f TASK_FILE) [-m MODEL] [-l LABEL] [--trust] [--tab NAME]
                                             Open a worker pane, send the brief, print the job (JSON)
  rex-pack wait JOB... [--timeout 540s]      Wait for jobs in parallel; prints their jobs (JSON array)
  rex-pack run  -p PROVIDER -d DIR ...       launch + wait + print result
  rex-pack status JOB                        Job record plus the pane's live status
  rex-pack result JOB                        The worker's complete report (Markdown)
  rex-pack send JOB TEXT                     Follow-up prompt to a finished worker, then wait again
  rex-pack cancel JOB                        Close the worker pane (files are kept)
  rex-pack ls [--all]                        Jobs launched from this pane (or all)

Providers: claude, codex, neon (agy). Run inside a Rex pane (REX_BLOCK set).
Exit codes for wait/run: 0 all done, 10 any blocked, 11 any error/no_result/exited, 124 any still running.`;

function ctx(): Ctx {
  const parentBlock = process.env.REX_BLOCK;
  if (!parentBlock) throw new Error("REX_BLOCK is not set: run inside a Rex pane (or prefix with REX_SESSION=… REX_BLOCK=…)");
  // The driver needs REX_SESSION; Rex panes may set only REX_BLOCK, so ask Rex which session holds it.
  if (!process.env.REX_SESSION) {
    const who = JSON.parse(execFileSync("rex", ["whoami", "--json"], { encoding: "utf8" })) as { session_id?: string };
    if (!who.session_id) throw new Error("could not resolve REX_SESSION from `rex whoami --json`");
    process.env.REX_SESSION = who.session_id;
  }
  const stateDir = defaultStateDir();
  return { store: new Store(join(stateDir, "jobs.sqlite")), driver: makeDriver(), stateDir, parentBlock };
}

const print = (v: unknown) => process.stdout.write(JSON.stringify(v, null, 2) + "\n");

function exitFor(jobs: Job[]): number {
  if (jobs.some((j) => j.status === "blocked")) return 10;
  if (jobs.some((j) => ["error", "no_result", "exited", "cancelled"].includes(j.status))) return 11;
  if (jobs.some((j) => j.status === "running" || j.status === "launching")) return 124;
  return 0;
}

const launchOpts = {
  provider: { type: "string", short: "p" },
  dir: { type: "string", short: "d" },
  task: { type: "string", short: "t" },
  "task-file": { type: "string", short: "f" },
  model: { type: "string", short: "m" },
  label: { type: "string", short: "l" },
  trust: { type: "boolean" },
  tab: { type: "string" },
  timeout: { type: "string" },
} as const;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "providers":
      print(Object.values(providers).map((p) => ({ id: p.id, label: p.label, defaultModel: p.defaultModel })));
      return 0;

    case "launch":
    case "run": {
      const { values: v } = parseArgs({ args: rest, options: launchOpts });
      if (!v.provider || !v.dir) throw new Error("launch needs -p PROVIDER and -d DIR");
      const task = v.task ?? (v["task-file"] ? readFileSync(v["task-file"], "utf8") : undefined);
      if (!task) throw new Error("launch needs -t TASK or -f TASK_FILE");
      const c = ctx();
      let job = await launch(c, {
        provider: v.provider,
        workdir: v.dir,
        task,
        ...(v.model ? { model: v.model } : {}),
        ...(v.label ? { label: v.label } : {}),
        ...(v.trust ? { trust: true } : {}),
        ...(v.tab ? { placement: ["--tab", v.tab] } : {}),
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
