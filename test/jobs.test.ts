import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EventLog } from "../src/host/eventlog.ts";
import { claimHostEpoch, hostDirectory, processInfo, publishHostLease, readStopIntent, stopRecordPath, writeStopIntent } from "../src/host/hoststate.ts";
import { isUnknownDelivery, RejectedOperation } from "../src/host/control.ts";
import { HostTransport } from "../src/transports/host.ts";
import { briefPath, cancel, cleanup, closeSettledPane, followUp, launch, result, resultPath, wait, type Ctx } from "../src/jobs.ts";
import { prune } from "../src/prune.ts";
import type { Job } from "../src/store.ts";
import { PI_REX_STATUS, resolveCommand, resolveWorker } from "../src/workers.ts";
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
  // The pane runs the file launch located on PATH (R4-6), or the configured name when none is installed.
  assert.deepEqual([o.command, o.dir, o.anchor], [resolveCommand("agy") ?? "agy", workdir, "block:parent"]);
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

// PR 1 review regressions (R1, R4, R5, R6, R7, R9).

test("launch: a cancel recorded after the paste and before Enter keeps the brief unsubmitted (R1)", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const type = rex.type.bind(rex);
  rex.type = async (block, text) => {
    await type(block, text);
    const [row] = ctx.store.list();
    writeStopIntent(ctx.stateDir, row!.id, { requestedAt: new Date(rex.clock.t).toISOString(), by: "cli_cancel" });
  };
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  assert.equal(job.status, "launching", job.detail ?? "");
  assert.equal(job.sent_at, null);
  assert.ok(!rex.calls.some((c) => c[0] === "key"), "Enter was never pressed");
  assert.equal((await cancel(ctx, job.id)).status, "cancelled");
});

test("wait: a stop recorded while a write prompt is up is never approved (R1)", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "claude", task: "x", workdir });
  const keys = rex.calls.filter((c) => c[0] === "key").length;
  const path = resultPath(job);
  rex.report("blocked", { kind: "permission", msg: `approve Write: ${path}` });
  rex.screenText = `Do you want to create result.md?\n❯ 1. Yes\n  2. No`;
  writeStopIntent(ctx.stateDir, job.id, { requestedAt: new Date(rex.clock.t).toISOString(), by: "cli_cancel" });
  const observed = await wait(ctx, job.id, "2s");
  assert.equal(observed.status, "blocked");
  assert.equal(rex.calls.filter((c) => c[0] === "key").length, keys, "Yes was never pressed");
});

test("wait: a partial Rex outage keeps a blocked pane blocked with its detail (R4)", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  rex.report("blocked", { kind: "permission", msg: "approve Bash: make" });
  const blocked = await wait(ctx, job.id, "2s");
  assert.equal(blocked.status, "blocked");
  rex.queriesFail = true; // inspect still answers; process and status do not
  const again = await wait(ctx, job.id, "1s");
  assert.equal(again.status, "blocked");
  assert.equal(again.detail, blocked.detail);
  assert.equal(ctx.store.get(job.id).status, "blocked");
});

test("launch: Rex dropping after readiness and before the first write keeps the launch, and wait settles it once the pane is gone (R5)", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  let calls = 0;
  const alive = rex.alive.bind(rex);
  // start() checks the process twice before it is ready; the third check is send's.
  rex.alive = async () => (++calls >= 3 ? null : alive());
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  assert.equal(job.status, "launching", job.detail ?? "");
  assert.equal(job.block_id, "block:w1");
  assert.equal(job.sent_at, null);
  assert.equal(job.finished_at, null);
  assert.match(job.detail ?? "", /the prompt was not sent/);
  assert.ok(!rex.calls.some((c) => c[0] === "type" || c[0] === "key"));
  // Rex back and the pane open: still launching (124), never error (11).
  assert.equal((await wait(ctx, job.id, "1s")).status, "launching");
  rex.unreachable = true;
  assert.equal((await wait(ctx, job.id, "1s")).status, "launching");
  rex.unreachable = false;
  rex.present = false;
  const settled = await wait(ctx, job.id, "1s");
  assert.equal(settled.status, "exited");
  assert.match(settled.detail ?? "", /closed before its brief was sent/);
});

test("wait: a retained structured launch settles only on proof the host died (R5)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const row = (id: string): Job => {
    const job: Job = {
      id, status: "launching", job_dir: join(ctx.stateDir, "jobs", id), workdir: ctx.stateDir, block_id: `block:${id}`,
      parent_block: ctx.parentBlock, provider: "codex", model: "cli-default", label: id, created_at: at, sent_at: null,
      detail: "host session readiness timed out; the prompt was not sent", finished_at: null, transport: "host", turn: null,
      command_id: null, pending_command_id: null, event_seq: 0, failure: null, origin_dir: null, branch: null,
      base_commit: null, effort: null, requested_speed: null, speed: null, speed_note: null, cancel_requested_at: null,
    };
    mkdirSync(job.job_dir, { recursive: true });
    ctx.store.insert(job);
    mkdirSync(hostDirectory(ctx.stateDir, id), { recursive: true });
    return job;
  };
  const dead = row("dead-host");
  // This PID is alive, but a UTC-tagged start time that differs proves it is another process.
  new EventLog(hostDirectory(ctx.stateDir, dead.id)).append({ type: "host.started", pid: process.pid, startedAt: "Mon Jan  1 00:00:00 2001 UTC" }, at);
  const live = row("live-host");
  new EventLog(hostDirectory(ctx.stateDir, live.id)).append({ type: "host.started", pid: process.pid, startedAt: processInfo(process.pid)!.startedAt }, at);
  rex.present = false; // a gone pane alone is not host death when a host start is recorded
  assert.equal((await wait(ctx, live.id, "1s")).status, "launching");
  const settled = await wait(ctx, dead.id, "1s");
  assert.equal(settled.status, "exited");
  assert.match(settled.detail ?? "", /host exited before its brief was sent/);
});

test("followUp: a structured job whose brief is unsent refuses, so the brief keeps the first send (R6)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "host-launching";
  ctx.store.insert({
    id, status: "launching", job_dir: join(ctx.stateDir, "jobs", id), workdir: ctx.stateDir, block_id: "block:w1",
    parent_block: ctx.parentBlock, provider: "codex", model: "cli-default", label: id, created_at: at, sent_at: null,
    detail: null, finished_at: null, transport: "host", turn: null, command_id: null, pending_command_id: null,
    event_seq: 0, failure: null, origin_dir: null, branch: null, base_commit: null, effort: null, requested_speed: null,
    speed: null, speed_note: null, cancel_requested_at: null,
  });
  await assert.rejects(followUp(ctx, id, "replace the task"), /still launching; its brief has not been sent yet/);
  assert.equal(ctx.store.get(id).pending_command_id, null);
});

test("cleanup records a deliberate stop even after a settled close cleared the pane (R7)", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "claude", task: "x", workdir });
  rex.onChanged = () => {
    writeFileSync(resultPath(job), "Model: m\n\nreport\n");
    rex.report("done");
  };
  const done = await wait(ctx, job.id);
  assert.equal((await closeSettledPane(ctx, done)).pane, "closed");
  assert.equal(ctx.store.get(job.id).block_id, null);
  assert.equal(existsSync(stopRecordPath(ctx.stateDir, job.id)), false, "a settled close is not a deliberate stop");
  await cleanup(ctx, job.id);
  assert.equal(readStopIntent(ctx.stateDir, job.id)?.by, "cli_cleanup");
  assert.notEqual(ctx.store.get(job.id).cancel_requested_at, null);
  await assert.rejects(followUp(ctx, job.id, "more"), /was stopped/);
});

test("a pane worker alias with a space launches, cancels, and keeps a safe stop record (R9)", async (t) => {
  const { ctx, rex, workdir } = setup(t, { workers: { "night shift": { use: "codex", transport: "pane" } } });
  const job = await launch(ctx, { worker: "night shift", task: "x", workdir });
  assert.match(job.id, /^night shift-/);
  assert.equal(job.status, "running", job.detail ?? "");
  assert.match(rex.typed, /^Read /);
  const cancelled = await cancel(ctx, job.id);
  assert.equal(cancelled.status, "cancelled");
  const path = stopRecordPath(ctx.stateDir, job.id);
  assert.equal(dirname(path), join(ctx.stateDir, "stops"));
  assert.equal(readStopIntent(ctx.stateDir, job.id)?.by, "cli_cancel");
});

// PR 1 re-review regressions (R1, R4, R5, R7).

/** A launching row with an unsent brief, as a launch whose startup timed out leaves it. */
function unsentRow(ctx: Ctx, id: string, transport: "pane" | "host"): Job {
  const at = new Date(ctx.now!()).toISOString();
  const job: Job = {
    id, status: "launching", job_dir: join(ctx.stateDir, "jobs", id), workdir: ctx.stateDir, block_id: `block:${id}`,
    parent_block: ctx.parentBlock, provider: "codex", model: "cli-default", label: id, created_at: at, sent_at: null,
    detail: "not ready after 1s; the prompt was not sent", finished_at: null, transport, turn: null,
    command_id: null, pending_command_id: null, event_seq: 0, failure: null, origin_dir: null, branch: null,
    base_commit: null, effort: null, requested_speed: null, speed: null, speed_note: null, cancel_requested_at: null,
  };
  mkdirSync(job.job_dir, { recursive: true });
  ctx.store.insert(job);
  return job;
}

test("cancel during the final Enter waits for it, then stops the job; it never lands between check and Enter (R1)", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  let cancelling: Promise<Job> | undefined;
  let recordedDuringEnter: boolean | undefined;
  const key = rex.key.bind(rex);
  rex.key = async (block, k) => {
    if (!cancelling) {
      // The sender has passed its last stop check. A second CLI cancels now.
      const [row] = ctx.store.list();
      cancelling = cancel(ctx, row!.id);
      await new Promise((r) => setTimeout(r, 300));
      recordedDuringEnter = readStopIntent(ctx.stateDir, row!.id) !== null;
    }
    await key(block, k);
  };
  const launched = await launch(ctx, { worker: "codex", task: "x", workdir });
  assert.equal(recordedDuringEnter, false, "the stop waited for the dispatch section");
  assert.equal(launched.status, "running", "Enter went out before the stop, so the launch is sent");
  const cancelled = await cancelling!;
  assert.equal(cancelled.status, "cancelled");
  assert.notEqual(cancelled.cancel_requested_at, null);
  assert.ok(rex.calls.some((c) => c[0] === "close"), "the cancel closed the pane after Enter");
  assert.equal(existsSync(join(ctx.stateDir, `${launched.id}.dispatch.lock`)), false, "the section was released");
});

test("wait: a live process whose status query fails keeps a blocked row blocked (R4)", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  rex.report("blocked", { kind: "permission", msg: "approve Bash: make" });
  const blocked = await wait(ctx, job.id, "2s");
  assert.equal(blocked.status, "blocked");
  rex.status = async () => null; // the process answers, the status query does not
  const again = await wait(ctx, job.id, "2s");
  assert.equal(again.status, "blocked");
  assert.equal(again.detail, blocked.detail);
  assert.equal(ctx.store.get(job.id).status, "blocked");
});

test("wait: an older waiter with no fresh status never overwrites a newer waiter's blocked row (R4)", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  assert.equal(job.status, "running");
  rex.status = async () => null; // this waiter is cut off from status
  let once = false;
  rex.onChanged = () => {
    if (once) return;
    once = true;
    // Meanwhile a newer waiter confirmed a pending approval.
    ctx.store.update(job.id, { status: "blocked", detail: "permission: approve Bash: make" });
  };
  const observed = await wait(ctx, job.id, "3s");
  assert.equal(observed.status, "blocked");
  assert.equal(observed.detail, "permission: approve Bash: make");
  assert.equal(ctx.store.get(job.id).status, "blocked");
});

test("launch: codex's busy-screen capture failing before the first write keeps the launch, never error (R5)", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  rex.report("working", { app: "codex" }); // codex reports working from its start until its first turn
  let calls = 0;
  const alive = rex.alive.bind(rex);
  const screen = rex.screen.bind(rex);
  // start() checks the process twice before it is ready; the third check is send's.
  rex.alive = async (block) => { ++calls; return alive(block); };
  rex.screen = async (block) => {
    if (calls >= 3) throw new Error("rex capture failed: timeout");
    return screen(block);
  };
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  assert.equal(job.status, "launching", job.detail ?? "");
  assert.equal(job.sent_at, null);
  assert.equal(job.finished_at, null);
  assert.match(job.detail ?? "", /the prompt was not sent \(rex capture failed/);
  assert.ok(!rex.calls.some((c) => c[0] === "type" || c[0] === "key"), "nothing was typed");
  rex.screen = screen;
  assert.equal((await wait(ctx, job.id, "1s")).status, "launching");
});

test("wait: a retained structured launch with no recorded host start stays launching when its pane is gone (R5)", async (t) => {
  const { ctx, rex } = setup(t);
  const job = unsentRow(ctx, "host-unstarted", "host");
  mkdirSync(hostDirectory(ctx.stateDir, job.id), { recursive: true });
  rex.present = false;
  const observed = await wait(ctx, job.id, "1s");
  assert.equal(observed.status, "launching");
  assert.equal(observed.finished_at, null);
});

test("wait: a retained pane launch settles on a confirmed dead process even while its pane is listed (R5)", async (t) => {
  const { ctx, rex } = setup(t);
  const job = unsentRow(ctx, "pane-dead", "pane");
  rex.present = true;
  rex.queriesFail = true; // the process can't be checked: no proof, keep it
  assert.equal((await wait(ctx, job.id, "1s")).status, "launching");
  rex.queriesFail = false;
  rex.isAlive = false;
  const settled = await wait(ctx, job.id, "1s");
  assert.equal(settled.status, "exited");
  assert.match(settled.detail ?? "", /closed before its brief was sent/);
});

test("cancel fails before closing the pane when the stops folder can't be opened for sync (R7)", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  const stops = join(ctx.stateDir, "stops");
  mkdirSync(stops, { recursive: true });
  chmodSync(stops, 0o300); // write and search, but no read: the folder can't be opened to sync
  try {
    await assert.rejects(cancel(ctx, job.id), /EACCES/);
  } finally {
    chmodSync(stops, 0o700);
  }
  assert.ok(!rex.calls.some((c) => c[0] === "close"), "the pane stays open");
  assert.equal(ctx.store.get(job.id).status, "running");
});

// PR 1 third review: R5 follow-up (inspect unknown, process exit confirmed).

test("wait: a retained pane launch settles on a confirmed dead process even when inspect can't answer (R5)", async (t) => {
  const { ctx, rex } = setup(t);
  const job = unsentRow(ctx, "pane-dead-unknown", "pane");
  rex.lookup = async () => "unknown";
  let asked = 0;
  rex.alive = async () => {
    asked++;
    return null; // no proof either way: keep it
  };
  assert.equal((await wait(ctx, job.id, "1s")).status, "launching");
  assert.ok(asked > 0, "the process was asked although inspect failed");
  rex.alive = async () => false;
  const settled = await wait(ctx, job.id, "1s");
  assert.equal(settled.status, "exited");
  assert.match(settled.detail ?? "", /closed before its brief was sent/);
});

// PR 2 review fixes (D04, D07).

test("wait: an unsent structured launch whose host died before logging its start settles by its lease (D04)", async (t) => {
  const { ctx } = setup(t);
  const job = unsentRow(ctx, "lease-only", "host");
  const hostDir = hostDirectory(ctx.stateDir, job.id);
  mkdirSync(hostDir, { recursive: true });
  // The host published its lease, then died before it created its log.
  const dead = { pid: process.pid, startedAt: "Mon Jan  1 00:00:00 2001 UTC", socketPath: join(hostDir, "host.sock") };
  publishHostLease(hostDir, claimHostEpoch(hostDir, 1, dead));
  const settled = await wait(ctx, job.id, "1s");
  assert.equal(settled.status, "exited");
  assert.match(settled.detail ?? "", /host exited before its brief was sent/);
  // A live lease holder keeps the launch open.
  const live = unsentRow(ctx, "lease-live", "host");
  const liveDir = hostDirectory(ctx.stateDir, live.id);
  mkdirSync(liveDir, { recursive: true });
  publishHostLease(liveDir, claimHostEpoch(liveDir, 1, {
    pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(liveDir, "host.sock"),
  }));
  assert.equal((await wait(ctx, live.id, "1s")).status, "launching");
});

test("followUp: an outcome-unknown reply keeps the pending command ID; an explicit refusal clears it (D07)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "host-steer";
  mkdirSync(join(ctx.stateDir, "jobs", id), { recursive: true });
  ctx.store.insert({
    id, status: "running", job_dir: join(ctx.stateDir, "jobs", id), workdir: ctx.stateDir, block_id: "block:w1",
    parent_block: ctx.parentBlock, provider: "codex", model: "cli-default", label: id, created_at: at, sent_at: at,
    detail: null, finished_at: null, transport: "host", turn: 1, command_id: "c1", pending_command_id: null,
    event_seq: 3, failure: null, origin_dir: null, branch: null, base_commit: null, effort: null, requested_speed: null,
    speed: null, speed_note: null, cancel_requested_at: null, host_epoch: 1,
  });
  const proto = HostTransport.prototype as unknown as { send: (...args: unknown[]) => Promise<unknown> };
  const real = proto.send;
  t.after(() => { proto.send = real; });
  proto.send = async () => { throw new RejectedOperation("rex-pack can't tell whether turn 1 got this input", true); };
  await assert.rejects(followUp(ctx, id, "more"), (error: unknown) => isUnknownDelivery(error));
  const pending = ctx.store.get(id).pending_command_id;
  assert.notEqual(pending, null, "an unresolved command must stay pending");

  // An explicit refusal of the next send is final and clears its own pending ID only.
  ctx.store.update(id, { pending_command_id: null });
  proto.send = async () => { throw new RejectedOperation("turn 1 is being interrupted"); };
  await assert.rejects(followUp(ctx, id, "more"), /being interrupted/);
  assert.equal(ctx.store.get(id).pending_command_id, null);
});
