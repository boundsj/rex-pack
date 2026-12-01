import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog } from "../src/host/eventlog.ts";
import { hostDirectory, stopRecordPath, writeStopIntent } from "../src/host/hoststate.ts";
import { briefPath, cancel, closeSettledPane, followUp, launch, result, resultPath, wait, type Ctx } from "../src/jobs.ts";
import { prune } from "../src/prune.ts";
import type { Job } from "../src/store.ts";
import { PI_REX_STATUS, resolveWorker } from "../src/workers.ts";
import type { Config } from "../src/config.ts";
import { Store } from "../src/store.ts";
import { FakeClock, FakeRex } from "./fake-rex.ts";

const configHome = mkdtempSync(join(tmpdir(), "rex-pack-jobs-config-"));
process.env.CLAUDE_CONFIG_DIR = configHome;
after(() => rmSync(configHome, { recursive: true, force: true }));

function setup(t: TestContext, config: Config = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-test-")));
  const stateDir = join(root, "state");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  const workdir = join(root, "work");
  mkdirSync(workdir);
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const claude = join(root, "claude");
  writeFileSync(claude, `#!/bin/sh
[ "$*" = "auth status --json" ] || exit 2
printf '%s\n' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}'
`, { mode: 0o700 });
  const paneConfig: Config = { workers: {
    codex: { transport: "pane" }, claude: { transport: "pane", command: claude }, ...config.workers,
  } };
  const store = new Store(join(stateDir, "jobs.sqlite"));
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const ctx: Ctx = { store, rex, clock, stateDir, parentBlock: "block:parent", config: paneConfig, skipInstallCheck: true, now: () => new Date(clock.t) };
  return { ctx, rex, clock, workdir, claude };
}

const argsAfter = (o: { args: string[] }) => o.args;

test("launch opens a pane beside the parent with the worker's args and sends the brief", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "neon", task: "Say hi.", workdir, model: "gemini-4-neon-medium" });

  assert.equal(job.status, "running");
  assert.equal(job.block_id, "block:w1");
  assert.equal(job.provider, "agy");
  const o = rex.opened[0]!;
  assert.deepEqual([o.command, o.dir, o.anchor], ["agy", workdir, "block:parent"]);
  assert.deepEqual(argsAfter(o), ["--model", "gemini-4-neon-medium", "--mode", "auto", "--add-dir", job.job_dir]);
  assert.equal(rex.typed, `Read ${briefPath(job)} and do what it says.`);
  assert.deepEqual(rex.calls.at(-1), ["key", "block:w1", "enter"]);
  const brief = readFileSync(briefPath(job), "utf8");
  assert.match(brief, /Say hi\./);
  assert.ok(brief.includes(resultPath(job)));
  assert.ok(brief.includes("Start the report with\na line `Model: <your exact model ID>` (the model you are actually running on)."));
});

test("layout: first worker to the right of the parent, the rest stacked below in order", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  await Promise.all(["a", "b", "c"].map((t) => launch(ctx, { worker: "codex", task: t, workdir })));
  assert.deepEqual(
    rex.opened.map((o) => [o.anchor, o.split]),
    [["block:parent", "right"], ["block:w1", "below"], ["block:w2", "below"]],
  );
});

test("layout: a closed worker pane isn't used as an anchor", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  await launch(ctx, { worker: "codex", task: "a", workdir });
  rex.present = false; // the user closed it
  await launch(ctx, { worker: "codex", task: "b", workdir });
  assert.deepEqual([rex.opened[1]!.anchor, rex.opened[1]!.split], ["block:parent", "right"]);
});

test("wait: done needs a report written during this turn", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "claude", task: "x", workdir });
  let step = 0;
  rex.onChanged = () => {
    if (step++ === 0) rex.report("working");
    else {
      writeFileSync(resultPath(job), "Model: m\n\nall good\n");
      rex.report("done");
    }
  };
  const done = await wait(ctx, job.id);
  assert.equal(done.status, "done");
  assert.equal(result(ctx, job.id).text, "Model: m\n\nall good\n");
});

test("wait: a done from before the brief was sent doesn't count", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  rex.report("done"); // an earlier turn's
  const job = await launch(ctx, { worker: "claude", task: "x", workdir });
  rex.rec = { ...rex.rec!, state: "done" }; // same old record, same timestamp
  const after = await wait(ctx, job.id, "5s");
  assert.equal(after.status, "running");
});

test("wait: idle right after typing is not the end of the turn (agy, codex)", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  rex.report("idle", { app: "codex" });
  assert.equal((await wait(ctx, job.id, "3s")).status, "running");
  rex.onChanged = () => {
    rex.report("working", { app: "codex" });
    rex.onChanged = () => rex.report("idle", { app: "codex" });
  };
  assert.equal((await wait(ctx, job.id, "10s")).status, "no_result");
});

test("wait: blocked, error, and exit map to job states", async (t) => {
  for (const [act, status] of [
    [(r: FakeRex) => r.report("blocked", { kind: "permission", msg: "approve Bash: rm -rf x" }), "blocked"],
    [(r: FakeRex) => r.report("error", { msg: "boom" }), "error"],
    [(r: FakeRex) => (r.isAlive = false), "exited"],
  ] as const) {
    const { ctx, rex, workdir } = setup(t);
    const job = await launch(ctx, { worker: "codex", task: "x", workdir });
    rex.onChanged = () => act(rex);
    assert.equal((await wait(ctx, job.id)).status, status);
  }
});

test("cancel keeps the status and files when Rex still lists the pane", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  rex.closeWorks = false;
  const after = await cancel(ctx, job.id);
  assert.equal(after.status, "running");
  assert.equal(after.block_id, job.block_id);
  assert.match(after.detail!, /may still be running/);
  assert.ok(rex.calls.some((c) => c[0] === "close" && c[1] === "block:w1"));
  assert.ok(readFileSync(briefPath(job), "utf8").length > 0);
});

test("no model picked: the CLI's own default, no model flag", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  assert.equal(job.model, "cli-default");
  assert.deepEqual(rex.opened[0]!.args, ["-s", "workspace-write", "-a", "on-request", "--approve-for-me", "--add-dir", job.job_dir]);
});

test("model precedence: -m, then the saved default, then the CLI default", () => {
  const config: Config = { workers: { claude: { model: "claude-opus-5-5" } } };
  assert.equal(resolveWorker("claude", config).model, "claude-opus-5-5");
  assert.equal(resolveWorker("claude-code", config).model, "claude-opus-5-5");
  assert.equal(resolveWorker("claude", config, "claude-haiku-5-5").model, "claude-haiku-5-5");
  assert.equal(resolveWorker("codex", config).model, null);
});

test("config worker: a named variant of a built-in with its own command, model, and args", async (t) => {
  const config: Config = { workers: { opus: { use: "claude", transport: "pane", model: "claude-opus-5-5" }, work: { use: "codex", command: "codex-work", args: ["--search"] } } };
  const { ctx, rex, workdir, claude } = setup(t, config);
  ctx.config = { workers: { ...ctx.config.workers, opus: { ...config.workers?.opus, command: claude } } };
  const opus = await launch(ctx, { worker: "opus", task: "x", workdir });
  assert.equal(opus.provider, "claude");
  assert.ok(opus.id.startsWith("opus-"));
  assert.deepEqual(rex.opened[0]!.args.slice(-6), ["--model", "claude-opus-5-5", "--permission-mode", "auto", "--add-dir", opus.job_dir]);
  const w = resolveWorker("work", config);
  assert.equal(w.command, "codex-work");
  assert.equal(w.adapter.kind, "codex");
  assert.deepEqual(w.args("/j").at(-1), "--search");
});

test("unknown worker gives a fix, and Muse has a built-in model flag", () => {
  assert.throws(() => resolveWorker("aider", {}), /unknown worker "aider".*config set aider\.use/);
  assert.deepEqual(resolveWorker("muse", {}, "muse-wonder-1.0").args("/j"), ["--model", "muse-wonder-1.0"]);
});

test("pi: a generic agent with the Rex status extension", async (t) => {
  const { ctx, rex, workdir } = setup(t, { workers: { inkling: { use: "pi", command: "/opt/bin/pi-inkling" } } });
  const job = await launch(ctx, { worker: "inkling", task: "x", workdir });
  assert.equal(job.provider, "pi");
  assert.equal(rex.opened[0]!.command, "/opt/bin/pi-inkling");
  assert.deepEqual(rex.opened[0]!.args, ["--extension", PI_REX_STATUS]);
  assert.match(readFileSync(PI_REX_STATUS, "utf8"), /7501;state=\$\{state\}:app=pi/);
});

test("brief tells workers they may share the folder and to leave git alone", async (t) => {
  const { ctx, workdir } = setup(t);
  const job = await launch(ctx, { worker: "claude", task: "x", workdir });
  const brief = readFileSync(briefPath(job), "utf8");
  assert.match(brief, /Other agents may be working in this directory/);
  assert.match(brief, /no commit, stash, reset/);
});

test("launch: a startup timeout with the pane open keeps the row launching with its pane and sends nothing", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  rex.rec = null;
  rex.screenText = "loading…";
  const job = await launch(ctx, { worker: "codex", task: "x", workdir, launchTimeoutMs: 3000 });
  assert.equal(job.status, "launching");
  assert.equal(job.block_id, "block:w1");
  assert.equal(job.finished_at, null);
  assert.equal(job.sent_at, null);
  assert.match(job.detail ?? "", /the prompt was not sent/);
  assert.ok(!rex.calls.some((c) => c[0] === "type" || c[0] === "key"), "the brief was never typed");
  assert.equal(ctx.store.get(job.id).status, "launching");
  await assert.rejects(followUp(ctx, job.id, "next"), /still launching; its brief has not been sent yet/);
});

test("launch: a timeout while Rex is unreachable also stays launching, never exited or error", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const open = rex.open.bind(rex);
  rex.open = async (o) => {
    const block = await open(o);
    rex.unreachable = true;
    return block;
  };
  const job = await launch(ctx, { worker: "codex", task: "x", workdir, launchTimeoutMs: 3000 });
  assert.equal(job.status, "launching");
  assert.equal(job.block_id, "block:w1");
  assert.match(job.detail ?? "", /Rex is unreachable/);
  assert.ok(!rex.calls.some((c) => c[0] === "type"));
});

test("launch: a stop recorded while the pane opens wins, so the brief is never sent", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const open = rex.open.bind(rex);
  rex.open = async (o) => {
    const block = await open(o);
    const [row] = ctx.store.list();
    assert.equal(row!.status, "launching");
    assert.equal(existsSync(hostDirectory(ctx.stateDir, row!.id)), false, "a pane job never has a host folder");
    writeStopIntent(ctx.stateDir, row!.id, { requestedAt: new Date(rex.clock.t).toISOString(), by: "cli_cancel" });
    return block;
  };
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  assert.equal(job.status, "launching");
  assert.equal(job.sent_at, null);
  assert.equal(rex.typed, "", "the brief was never typed");
  assert.ok(!rex.calls.some((c) => c[0] === "type" || c[0] === "key"));
  await assert.rejects(followUp(ctx, job.id, "next"), /was stopped; it takes no more input/);
});

test("followUp: Rex unreachable is reported as unreachable, not as a closed pane, and nothing is typed", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "claude", task: "x", workdir });
  rex.onChanged = () => {
    writeFileSync(resultPath(job), "Model: m\n\nfirst\n");
    rex.report("done");
  };
  assert.equal((await wait(ctx, job.id)).status, "done");
  rex.onChanged = undefined;
  const typed = rex.calls.filter((c) => c[0] === "type").length;
  rex.unreachable = true;
  assert.equal(await rex.alive(job.block_id!), null);
  const error = await followUp(ctx, job.id, "next").catch((e: Error) => e);
  assert(error instanceof Error);
  assert.match(error.message, /Rex is unreachable/);
  assert.doesNotMatch(error.message, /closed worker pane|exited/);
  assert.equal(rex.calls.filter((c) => c[0] === "type").length, typed);
  assert.equal(ctx.store.get(job.id).status, "done");
  rex.unreachable = false;
  const resumed = await followUp(ctx, job.id, "next");
  assert.equal(resumed.status, "running");
  assert.equal(rex.typed, "next");
});

test("closeSettledPane: Rex unreachable leaves the pane and its block ID alone", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "claude", task: "x", workdir });
  rex.onChanged = () => {
    writeFileSync(resultPath(job), "Model: m\n\nreport\n");
    rex.report("done");
  };
  const done = await wait(ctx, job.id);
  assert.equal(done.status, "done");
  rex.unreachable = true;
  const closed = await closeSettledPane(ctx, done);
  assert.equal(closed.pane, "unconfirmed");
  assert.match(closed.reason ?? "", /Rex is unreachable/);
  assert.equal(closed.job.block_id, job.block_id);
  assert.equal(ctx.store.get(job.id).block_id, job.block_id);
  assert.ok(!rex.calls.some((c) => c[0] === "close"));
  rex.unreachable = false;
  assert.equal((await closeSettledPane(ctx, ctx.store.get(job.id))).pane, "closed");
  assert.equal(ctx.store.get(job.id).block_id, null);
});

test("cancel: the private stop record and cancel_requested_at are written before the pane is closed", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  assert.equal(job.cancel_requested_at, null);
  const close = rex.close.bind(rex);
  let seen: { record: boolean; mirrored: string | null } | undefined;
  rex.close = async (block) => {
    seen = { record: existsSync(stopRecordPath(ctx.stateDir, job.id)), mirrored: ctx.store.get(job.id).cancel_requested_at };
    await close(block);
  };
  const cancelled = await cancel(ctx, job.id);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(seen?.record, true, "the stop record existed when Rex was asked to close");
  assert.notEqual(seen?.mirrored, null, "SQLite mirrored the stop before the close");
  const record = JSON.parse(readFileSync(stopRecordPath(ctx.stateDir, job.id), "utf8"));
  assert.equal(record.by, "cli_cancel");
  assert.equal(cancelled.cancel_requested_at, record.requestedAt);
});

test("prune keeps a job whose host liveness is unknown, and removes the stop record of a pruned job", async (t) => {
  const { ctx, rex, clock } = setup(t);
  const DAY = 86_400_000;
  clock.t = Date.parse("2026-06-01T00:00:00Z");
  const at = new Date(clock.t - 40 * DAY).toISOString();
  const row = (id: string, transport: "pane" | "host"): Job => {
    const jobDir = join(ctx.stateDir, "jobs", id);
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(join(jobDir, "result.md"), "report\n");
    const job: Job = {
      id, status: "done", job_dir: jobDir, workdir: ctx.stateDir, block_id: null, parent_block: ctx.parentBlock,
      provider: "codex", model: "cli-default", label: id, created_at: at, sent_at: at, detail: null, finished_at: at,
      transport, turn: 1, command_id: null, pending_command_id: null, event_seq: 1, failure: null,
      origin_dir: null, branch: null, base_commit: null, effort: null, requested_speed: null, speed: null,
      speed_note: null, cancel_requested_at: at,
    };
    ctx.store.insert(job);
    writeStopIntent(ctx.stateDir, id, { requestedAt: at, by: "cli_cancel" });
    return job;
  };
  row("stopped", "pane");
  row("unsure", "host");
  const dir = hostDirectory(ctx.stateDir, "unsure");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A PID that answers signal 0 with EPERM exists but can't be checked: the host can't be shown dead.
  const pid = 4_000_000;
  new EventLog(dir).append({ type: "host.started", pid, startedAt: "Mon Jun  1 00:00:00 2026" }, at);
  rex.present = true;
  const kill = process.kill.bind(process);
  t.mock.method(process, "kill", (target: number, sig?: NodeJS.Signals | number) => {
    if (target === pid) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    return kill(target, sig);
  });
  const report = await prune(ctx, { olderThanMs: 30 * DAY, dryRun: false });
  t.mock.restoreAll();
  assert.deepEqual(report.jobs.map((j) => j.id), ["stopped"]);
  assert.equal(Object.fromEntries(report.kept.map((k) => [k.id, k.reason])).unsure, "host process could not be confirmed stopped");
  assert.deepEqual(ctx.store.list().map((j) => j.id), ["unsure"]);
  assert.equal(existsSync(stopRecordPath(ctx.stateDir, "stopped")), false, "the pruned job's stop record is gone");
  assert.equal(existsSync(stopRecordPath(ctx.stateDir, "unsure")), true, "a kept job keeps its stop record");
  assert(existsSync(dir));
});
