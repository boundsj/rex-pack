import { spawn } from "node:child_process";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EventLog } from "../src/host/eventlog.ts";
import {
  claimHostEpoch, hostDirectory, legacyLiveHost, processInfo, publishHostLease, readLockClaim, readStopIntent, snapshotPath, socketFor, stopRecordPath, takeJobLock, writeStopIntent,
} from "../src/host/hoststate.ts";
import { isUnknownDelivery, recordedSocketIdentity, RejectedOperation, socketIdentity, UnknownDelivery } from "../src/host/control.ts";
import { HostTransport, sentNothing } from "../src/transports/host.ts";
import { briefPath, cancel, cleanup, closeSettledPane, followUp, launch, recover, result, resultPath, resume, wait, type Ctx } from "../src/jobs.ts";
import { prune } from "../src/prune.ts";
import type { Job } from "../src/store.ts";
import { PI_REX_STATUS, resolveCommand, resolveWorker } from "../src/workers.ts";
import type { Config } from "../src/config.ts";
import { Store } from "../src/store.ts";
import { FakeClock, FakeRex } from "./fake-rex.ts";

const configHome = mkdtempSync(join(tmpdir(), "rex-pack-jobs-config-"));
process.env.CLAUDE_CONFIG_DIR = configHome;
after(() => rmSync(configHome, { recursive: true, force: true }));

/** A PID that is gone now (spawned, killed, and reaped): kill(pid, 0) fails with ESRCH. */
async function deadPid(): Promise<number> {
  const doomed = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  await once(doomed, "spawn");
  const pid = doomed.pid!;
  doomed.kill("SIGKILL");
  await once(doomed, "exit");
  return pid;
}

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
  new EventLog(dir).append({ type: "host.started", protocolVersion: 3, pid, startedAt: "Mon Jun  1 00:00:00 2026" }, at);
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
  new EventLog(hostDirectory(ctx.stateDir, dead.id)).append({ type: "host.started", protocolVersion: 3, pid: process.pid, startedAt: "Mon Jan  1 00:00:00 2001 UTC" }, at);
  const live = row("live-host");
  new EventLog(hostDirectory(ctx.stateDir, live.id)).append({ type: "host.started", protocolVersion: 3, pid: process.pid, startedAt: processInfo(process.pid)!.startedAt }, at);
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
  assert.equal(readLockClaim(join(ctx.stateDir, `${launched.id}.dispatch.lock`)), null, "the section was released");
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

// A host an older rex-pack started (protocol 2) takes lock folders, not registry rows.
test("a live host from before the lock registry is never driven: followUp and cancel refuse and leave no claim (R1)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "legacy-host";
  mkdirSync(join(ctx.stateDir, "jobs", id), { recursive: true });
  ctx.store.insert({
    id, status: "running", job_dir: join(ctx.stateDir, "jobs", id), workdir: ctx.stateDir, block_id: "block:w1",
    parent_block: ctx.parentBlock, provider: "codex", model: "cli-default", label: id, created_at: at, sent_at: at,
    detail: null, finished_at: null, transport: "host", turn: 1, command_id: "c1", pending_command_id: null,
    event_seq: 1, failure: null, origin_dir: null, branch: null, base_commit: null, effort: null, requested_speed: null,
    speed: null, speed_note: null, cancel_requested_at: null, host_epoch: 1,
  });
  const hostDir = hostDirectory(ctx.stateDir, id);
  mkdirSync(hostDir, { recursive: true });
  const started = (protocolVersion: number, startedAt = processInfo(process.pid)!.startedAt, pid = process.pid) =>
    writeFileSync(join(hostDir, "events.jsonl"), JSON.stringify({
      seq: 1, at, type: "host.started", pid, startedAt, protocolVersion, epoch: 1,
    }) + "\n");
  const proto = HostTransport.prototype as unknown as Record<"send" | "stop", (...args: unknown[]) => Promise<unknown>>;
  const real = { send: proto.send, stop: proto.stop };
  t.after(() => { proto.send = real.send; proto.stop = real.stop; });
  const driven: string[] = [];
  proto.send = async () => { driven.push("send"); throw new RejectedOperation("stub: not driven further"); };
  proto.stop = async () => { driven.push("stop"); return "closed"; };

  // Live (this process), protocol 2: refused before anything reaches the host.
  started(2);
  await assert.rejects(followUp(ctx, id, "more"), (error: Error) => error.name === "LegacyHostError" && /older rex-pack/.test(error.message) && error.message.includes(String(process.pid)));
  await assert.rejects(cancel(ctx, id), { name: "LegacyHostError" });
  assert.deepEqual(driven, [], "a pre-registry host was driven");
  assert.equal(readStopIntent(ctx.stateDir, id), null, "a stop was recorded beside a host that can't see the dispatch lock");
  assert.equal(readLockClaim(join(ctx.stateDir, `${id}.pane.lock`)), null, "the refused command left its pane claim");
  assert.equal(readLockClaim(join(ctx.stateDir, `${id}.dispatch.lock`)), null, "the refused command left its dispatch claim");
  // No protocolVersion at all (a protocol-1 log) is refused the same way.
  writeFileSync(join(hostDir, "events.jsonl"), JSON.stringify({ seq: 1, at, type: "host.started", pid: process.pid, startedAt: processInfo(process.pid)!.startedAt }) + "\n");
  await assert.rejects(followUp(ctx, id, "more"), { name: "LegacyHostError" });

  // A live PID whose recorded start time differs is not proof of death for fencing: still refused.
  started(2, "Mon Jan  1 00:00:00 2001 UTC");
  await assert.rejects(followUp(ctx, id, "more"), (error: Error & { host?: { verified?: boolean } }) =>
    error.name === "LegacyHostError" && error.host?.verified === false && !error.message.includes("end process"));
  // The same old host, proven dead (its PID is gone), no longer fences the job.
  started(2, "Mon Jan  1 00:00:00 2001 UTC", await deadPid());
  await assert.rejects(followUp(ctx, id, "more"), (error: Error) => error.name !== "LegacyHostError");
  // A current host (protocol 3) is driven as usual.
  started(3);
  const sends = driven.length;
  await assert.rejects(followUp(ctx, id, "more"), /stub: not driven further/);
  assert.equal(driven.length, sends + 1, "a protocol-3 host was not driven");
});

// The current epoch, not the log's last host.started, decides; and liveness is judged conservatively.
test("legacy fencing follows the current epoch's lease, never trusts a malformed start time, and covers a parent's legacy child (R1)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const row = (id: string, parent: string | null = null) => {
    mkdirSync(join(ctx.stateDir, "jobs", id), { recursive: true });
    ctx.store.insert({
      id, status: "running", job_dir: join(ctx.stateDir, "jobs", id), workdir: ctx.stateDir, block_id: `block:${id}`,
      parent_block: ctx.parentBlock, provider: "codex", model: "cli-default", label: id, created_at: at, sent_at: at,
      detail: null, finished_at: null, transport: "host", turn: 1, command_id: "c1", pending_command_id: null,
      event_seq: 1, failure: null, origin_dir: null, branch: null, base_commit: null, effort: null, requested_speed: null,
      speed: null, speed_note: null, cancel_requested_at: null, host_epoch: 1, ...(parent ? { parent_job_id: parent } : {}),
    } as Job);
    const hostDir = hostDirectory(ctx.stateDir, id);
    mkdirSync(join(hostDir, "epochs"), { recursive: true });
    // Every host folder has its spec (a missing one fences every parent's dispatch, fail closed).
    writeFileSync(join(hostDir, "spec.json"), JSON.stringify(parent ? { parentJobId: parent } : {}));
    return hostDir;
  };
  const me = processInfo(process.pid)!.startedAt;
  const gone = await deadPid(); // A PID that is gone: the only proof of death fencing accepts.
  const old = "Mon Jan  1 00:00:00 2001 UTC";
  const log = (hostDir: string, ...starts: { epoch: number; protocolVersion?: number; startedAt: string; pid?: number }[]) =>
    writeFileSync(join(hostDir, "events.jsonl"), starts.map((start, i) => JSON.stringify({
      seq: i + 1, at, type: "host.started", pid: process.pid, ...start,
    }) + "\n").join(""));
  // A lease as protocol 2 wrote it: no protocolVersion.
  const lease = (hostDir: string, epoch: number, startedAt: string, extra: Record<string, unknown> = {}) => {
    const text = JSON.stringify({ epoch, pid: process.pid, startedAt, socketPath: join(hostDir, "host.sock"), claimedAt: at, ...extra }) + "\n";
    writeFileSync(join(hostDir, "epochs", `${epoch}.lease`), text);
    writeFileSync(join(hostDir, "lease.json"), text);
  };
  const proto = HostTransport.prototype as unknown as Record<"send" | "stop", (...args: unknown[]) => Promise<unknown>>;
  const real = { send: proto.send, stop: proto.stop };
  t.after(() => { proto.send = real.send; proto.stop = real.stop; });
  const driven: string[] = [];
  proto.send = async () => { driven.push("send"); throw new RejectedOperation("stub: not driven further"); };
  proto.stop = async () => { driven.push("stop"); return "closed"; };
  const legacy = (check: (error: Error & { host?: { verified?: boolean; childJobId?: string } }) => boolean = () => true) =>
    (error: Error & { host?: { verified?: boolean; childJobId?: string } }) => error.name === "LegacyHostError" && check(error);

  // (a) Epoch 1's host (protocol 3, dead) is the log's last host.started, but a protocol-2 host has
  // claimed and published epoch 2 and is live, before logging its own start.
  const a = row("lease-first");
  log(a, { epoch: 1, protocolVersion: 3, startedAt: old, pid: gone });
  writeFileSync(join(a, "epochs", "1.lease"), JSON.stringify({ epoch: 1, pid: gone, startedAt: old, socketPath: join(a, "host.sock"), claimedAt: at }) + "\n");
  lease(a, 2, me);
  await assert.rejects(followUp(ctx, "lease-first", "more"), legacy((e) => e.host?.verified === true && e.message.includes(`end process ${process.pid}`)));
  await assert.rejects(cancel(ctx, "lease-first"), legacy());
  const respond = new HostTransport(ctx.rex, ctx.stateDir).respond(ctx.store.get("lease-first"), "r1", { kind: "approve" } as never, 1);
  await assert.rejects(respond, legacy(), "approve/deny/answer drove a live legacy host");
  assert.equal(readStopIntent(ctx.stateDir, "lease-first"), null, "a stop was recorded beside a legacy host");
  // A lease this version claimed (protocolVersion 3) is a current host starting up: not fenced.
  lease(a, 2, me, { protocolVersion: 3 });
  await assert.rejects(followUp(ctx, "lease-first", "more"), /stub: not driven further/);
  // Once epoch 2 logs a protocol-3 start, it's current too, whatever its lease says.
  lease(a, 2, me);
  log(a, { epoch: 1, protocolVersion: 3, startedAt: old, pid: gone }, { epoch: 2, protocolVersion: 3, startedAt: me });
  await assert.rejects(followUp(ctx, "lease-first", "more"), /stub: not driven further/);

  // (b) A live PID whose recorded start time is malformed ("malformed UTC") is unverifiable, not
  // dead: fenced, and the message never tells anyone to end that PID.
  const b = row("malformed");
  log(b, { epoch: 1, protocolVersion: 2, startedAt: "malformed UTC" });
  lease(b, 1, "malformed UTC");
  await assert.rejects(followUp(ctx, "malformed", "more"), legacy((e) => e.host?.verified === false && !e.message.includes("end process")));
  await assert.rejects(cancel(ctx, "malformed"), legacy());
  assert.equal(readStopIntent(ctx.stateDir, "malformed"), null);

  // (c) A live protocol-2 child (its spec names the parent) takes the parent's dispatch lock as a
  // folder: cancelling the parent is refused before any stop is recorded.
  row("parent");
  const child = row("child", "parent");
  writeFileSync(join(child, "spec.json"), JSON.stringify({ parentJobId: "parent" }));
  log(child, { epoch: 1, protocolVersion: 2, startedAt: me });
  await assert.rejects(cancel(ctx, "parent"), legacy((e) => e.host?.childJobId === "child" && /child job child/.test(e.message)));
  assert.equal(readStopIntent(ctx.stateDir, "parent"), null, "a stop was recorded while a legacy child could dispatch");
  assert.equal(readLockClaim(join(ctx.stateDir, "parent.dispatch.lock")), null, "the refused cancel left its dispatch claim");
  assert.deepEqual(driven.filter((what) => what === "stop"), [], "a host was stopped beside a legacy host");
  // Once the child is proven dead, the parent's cancel goes ahead.
  log(child, { epoch: 1, protocolVersion: 2, startedAt: old, pid: gone });
  assert.equal((await cancel(ctx, "parent")).status, "cancelled");
  assert.notEqual(readStopIntent(ctx.stateDir, "parent"), null);
});

test("legacy fencing: a v2 epoch published mid-followUp, a spaced parent ID, and a reworded start time (R1)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const me = processInfo(process.pid)!.startedAt;
  const row = (id: string, transport: "pane" | "host", status: Job["status"] = "running") => {
    mkdirSync(join(ctx.stateDir, "jobs", id), { recursive: true });
    ctx.store.insert({
      id, status, job_dir: join(ctx.stateDir, "jobs", id), workdir: ctx.stateDir, block_id: `block:${id}`,
      parent_block: ctx.parentBlock, provider: "codex", model: "cli-default", label: id, created_at: at, sent_at: at,
      detail: null, finished_at: null, transport, turn: 1, command_id: "c1", pending_command_id: null,
      event_seq: 1, failure: null, origin_dir: null, branch: null, base_commit: null, effort: null, requested_speed: null,
      speed: null, speed_note: null, cancel_requested_at: null, host_epoch: 1,
    });
  };
  const hostFolder = (id: string) => {
    const hostDir = hostDirectory(ctx.stateDir, id);
    mkdirSync(join(hostDir, "epochs"), { recursive: true });
    // Every host folder has its spec (a missing one fences every parent's dispatch, fail closed).
    writeFileSync(join(hostDir, "spec.json"), "{}");
    return hostDir;
  };
  const started = (hostDir: string, protocolVersion: number, startedAt = me, epoch = 1) =>
    writeFileSync(join(hostDir, "events.jsonl"), JSON.stringify({ seq: 1, at, type: "host.started", pid: process.pid, startedAt, protocolVersion, epoch }) + "\n");
  const proto = HostTransport.prototype as unknown as Record<"call" | "stop", (...args: unknown[]) => Promise<unknown>>;
  const real = { call: proto.call, stop: proto.stop };
  t.after(() => { proto.call = real.call; proto.stop = real.stop; });
  const delivered: unknown[] = [];
  proto.call = async (_job: unknown, op: unknown) => { delivered.push(op); throw new RejectedOperation("stub: delivered"); };
  proto.stop = async () => "closed";
  const isLegacy = (check: (error: Error & { host?: { verified?: boolean; childJobId?: string } }) => boolean = () => true) =>
    (error: Error & { host?: { verified?: boolean; childJobId?: string } }) => error.name === "LegacyHostError" && check(error);

  // (1a) Epoch 1 is a current host. While followUp waits on Rex for the pane's state, a protocol-2
  // rex-pack publishes epoch 2. The send pins epoch 2 and refuses it before anything reaches a socket.
  row("mid-send", "host");
  const midDir = hostFolder("mid-send");
  started(midDir, 3);
  const lookup = rex.lookup.bind(rex);
  let published = false;
  rex.lookup = async (block: string) => {
    if (!published && block === "block:mid-send") {
      published = true;
      const lease = JSON.stringify({ epoch: 2, pid: process.pid, startedAt: me, socketPath: join(midDir, "host-e2.sock"), claimedAt: at }) + "\n";
      writeFileSync(join(midDir, "epochs", "2.lease"), lease);
      writeFileSync(join(midDir, "lease.json"), lease);
    }
    return lookup(block);
  };
  await assert.rejects(followUp(ctx, "mid-send", "more"), isLegacy());
  assert.equal(published, true, "the v2 epoch was never published during the wait");
  assert.deepEqual(delivered, [], "the send reached a socket while a v2 host held the job");
  assert.equal(ctx.store.get("mid-send").pending_command_id, null, "a refused send left its command pending");
  rex.lookup = lookup;

  // (2) A pane parent whose ID (an alias) has a space, and a live protocol-2 child naming it.
  row("pane parent", "pane");
  const childDir = hostFolder("spaced-child");
  writeFileSync(join(childDir, "spec.json"), JSON.stringify({ parentJobId: "pane parent" }));
  started(childDir, 2);
  await assert.rejects(cancel(ctx, "pane parent"), isLegacy((e) => e.host?.childJobId === "spaced-child"));
  assert.equal(readStopIntent(ctx.stateDir, "pane parent"), null, "a stop was recorded while a legacy child could dispatch");

  // (3) A live v2 host whose recorded start time names the same instant with another weekday is
  // not proven dead (only a gone PID is): it is fenced, unverified.
  row("reworded", "host");
  const rewordedDir = hostFolder("reworded");
  const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const reworded = weekdays.find((day) => day !== me.slice(0, 3))! + me.slice(3);
  assert.equal(Date.parse(reworded), Date.parse(me), "the reworded start time parses to the same instant (the case under test)");
  started(rewordedDir, 2, reworded);
  assert.deepEqual(legacyLiveHost(rewordedDir), { pid: process.pid, protocolVersion: 2, verified: false });
  await assert.rejects(followUp(ctx, "reworded", "more"), isLegacy((e) => e.host?.verified === false));
  await assert.rejects(cancel(ctx, "reworded"), isLegacy());
  assert.equal(readStopIntent(ctx.stateDir, "reworded"), null);
});

test("a send whose frame went out, then a retry refused for a v2 epoch, is unknown and stays pending (R1)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "ambiguous";
  mkdirSync(join(ctx.stateDir, "jobs", id), { recursive: true });
  ctx.store.insert({
    id, status: "running", job_dir: join(ctx.stateDir, "jobs", id), workdir: ctx.stateDir, block_id: `block:${id}`,
    parent_block: ctx.parentBlock, provider: "codex", model: "cli-default", label: id, created_at: at, sent_at: at,
    detail: null, finished_at: null, transport: "host", turn: 1, command_id: "c1", pending_command_id: null,
    event_seq: 1, failure: null, origin_dir: null, branch: null, base_commit: null, effort: null, requested_speed: null,
    speed: null, speed_note: null, cancel_requested_at: null, host_epoch: 1,
  });
  const hostDir = hostDirectory(ctx.stateDir, id);
  mkdirSync(join(hostDir, "epochs"), { recursive: true });
  const me = processInfo(process.pid)!.startedAt;
  writeFileSync(join(hostDir, "token"), "secret\n");
  writeFileSync(join(hostDir, "events.jsonl"), JSON.stringify({
    seq: 1, at, type: "host.started", pid: process.pid, startedAt: me, protocolVersion: 3, epoch: 1, socketPath: socketFor(hostDir, id),
  }) + "\n");
  // The epoch-1 host's control socket: it reads one send frame, then a protocol-2 rex-pack claims
  // epoch 2, and the connection closes without a reply.
  const frames: Record<string, unknown>[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const lf = buffer.indexOf("\n");
      if (lf < 0) return;
      frames.push(JSON.parse(buffer.slice(0, lf)));
      writeFileSync(join(hostDir, "epochs", "2.lease"), JSON.stringify({
        epoch: 2, pid: process.pid, startedAt: me, socketPath: join(hostDir, "host-e2.sock"), claimedAt: at,
      }) + "\n");
      socket.destroy();
    });
  });
  await listenOn(t, server, socketFor(hostDir, id));
  t.after(() => new Promise<void>((done) => { for (const socket of sockets) socket.destroy(); server.close(() => done()); }));

  const error = await followUp(ctx, id, "more").then(() => assert.fail("the send succeeded"), (failure: Error) => failure);
  assert.ok(error instanceof UnknownDelivery, `expected UnknownDelivery, got ${error.name}: ${error.message}`);
  assert.equal(error.name === "LegacyHostError", false);
  assert.equal(frames.length, 1, "the send went out on the wire more than once");
  assert.equal(frames[0]?.op, "send");
  const pending = ctx.store.get(id).pending_command_id;
  assert.notEqual(pending, null, "an ambiguous send cleared its pending command");
  assert.equal(frames[0]?.commandId, pending, "the pending command is not the one that went out");
});

test("a send that never reached a socket (ENOENT), then a retry refused for a v2 epoch, is final and clears its pending command (R1)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "no-socket";
  mkdirSync(join(ctx.stateDir, "jobs", id), { recursive: true });
  ctx.store.insert({
    id, status: "running", job_dir: join(ctx.stateDir, "jobs", id), workdir: ctx.stateDir, block_id: `block:${id}`,
    parent_block: ctx.parentBlock, provider: "codex", model: "cli-default", label: id, created_at: at, sent_at: at,
    detail: null, finished_at: null, transport: "host", turn: 1, command_id: "c1", pending_command_id: null,
    event_seq: 1, failure: null, origin_dir: null, branch: null, base_commit: null, effort: null, requested_speed: null,
    speed: null, speed_note: null, cancel_requested_at: null, host_epoch: 1,
  });
  const hostDir = hostDirectory(ctx.stateDir, id);
  mkdirSync(join(hostDir, "epochs"), { recursive: true });
  const me = processInfo(process.pid)!.startedAt;
  writeFileSync(join(hostDir, "token"), "secret\n");
  writeFileSync(join(hostDir, "events.jsonl"), JSON.stringify({
    seq: 1, at, type: "host.started", pid: process.pid, startedAt: me, protocolVersion: 3, epoch: 1, socketPath: socketFor(hostDir, id),
  }) + "\n");
  // Epoch 1's socket doesn't exist: the first attempt fails before anything is written. Right
  // after it, a protocol-2 rex-pack claims epoch 2.
  const proto = HostTransport.prototype as unknown as Record<"call", (...args: unknown[]) => Promise<unknown>>;
  const real = proto.call;
  t.after(() => { proto.call = real; });
  const failures: unknown[] = [];
  proto.call = async function (this: unknown, ...args: unknown[]) {
    try {
      return await real.apply(this, args);
    } catch (error) {
      failures.push(error);
      writeFileSync(join(hostDir, "epochs", "2.lease"), JSON.stringify({
        epoch: 2, pid: process.pid, startedAt: me, socketPath: join(hostDir, "host-e2.sock"), claimedAt: at,
      }) + "\n");
      throw error;
    }
  };

  const error = await followUp(ctx, id, "more").then(() => assert.fail("the send succeeded"), (failure: Error) => failure);
  assert.equal(failures.length, 1, "the send was tried on the socket more than once");
  assert.equal((failures[0] as NodeJS.ErrnoException).code, "ENOENT", `the first attempt failed with ${String(failures[0])}`);
  assert.equal(failures[0] instanceof UnknownDelivery, false);
  assert.equal(error.name, "LegacyHostError", `expected LegacyHostError, got ${error.name}: ${error.message}`);
  assert.equal(ctx.store.get(id).pending_command_id, null, "a send that never went out kept its command pending");
});

/** A running host job (epoch 1, protocol 3, this process as its live host) with a claim file. */
function liveHostJob(ctx: Ctx, at: string, id: string): string {
  mkdirSync(join(ctx.stateDir, "jobs", id), { recursive: true });
  ctx.store.insert({
    id, status: "running", job_dir: join(ctx.stateDir, "jobs", id), workdir: ctx.stateDir, block_id: `block:${id}`,
    parent_block: ctx.parentBlock, provider: "codex", model: "cli-default", label: id, created_at: at, sent_at: at,
    detail: null, finished_at: null, transport: "host", turn: 1, command_id: "c1", pending_command_id: null,
    event_seq: 1, failure: null, origin_dir: null, branch: null, base_commit: null, effort: null, requested_speed: null,
    speed: null, speed_note: null, cancel_requested_at: null, host_epoch: 1,
  });
  const hostDir = hostDirectory(ctx.stateDir, id);
  mkdirSync(join(hostDir, "epochs"), { recursive: true });
  const me = processInfo(process.pid)!.startedAt;
  writeFileSync(join(hostDir, "token"), "secret\n");
  writeFileSync(join(hostDir, "epochs", "1.lease"), JSON.stringify({
    epoch: 1, pid: process.pid, startedAt: me, socketPath: socketFor(hostDir, id), claimedAt: at, protocolVersion: 3,
  }) + "\n");
  writeFileSync(join(hostDir, "events.jsonl"), JSON.stringify({
    seq: 1, at, type: "host.started", pid: process.pid, startedAt: me, protocolVersion: 3, epoch: 1, socketPath: socketFor(hostDir, id),
  }) + "\n");
  return hostDir;
}

/**
 * Listen on the job's epoch-1 socket path, the short one a real host uses (socketFor): a long
 * TMPDIR would push hosts/<id>/host.sock past the socket path limit (listen EINVAL).
 */
async function listenOn(t: TestContext, server: ReturnType<typeof createServer>, path: string): Promise<void> {
  server.listen(path);
  await once(server, "listening");
  t.after(() => rmSync(path, { force: true }));
}

test("a v2 host published mid-cancel never gets a shutdown: cancel refuses with LegacyHostError (F5)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "mid-cancel";
  const hostDir = liveHostJob(ctx, at, id);
  const me = processInfo(process.pid)!.startedAt;
  // The epoch-1 host's real control socket: it records every frame it receives.
  const frames: Record<string, unknown>[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (let lf = buffer.indexOf("\n"); lf >= 0; lf = buffer.indexOf("\n")) {
        frames.push(JSON.parse(buffer.slice(0, lf)));
        buffer = buffer.slice(lf + 1);
      }
    });
  });
  await listenOn(t, server, socketFor(hostDir, id));
  t.after(() => new Promise<void>((done) => { for (const socket of sockets) socket.destroy(); server.close(() => done()); }));
  // Right when the stop is mirrored to the row (after the record, before the host is signalled), a
  // protocol-2 rex-pack starts a live host for epoch 2.
  const update = ctx.store.update.bind(ctx.store);
  let published = false;
  ctx.store.update = (job, fields) => {
    const row = update(job, fields);
    if (job === id && fields.cancel_requested_at && !published) {
      published = true;
      writeFileSync(join(hostDir, "events.jsonl"), JSON.stringify({
        seq: 2, at, type: "host.started", pid: process.pid, startedAt: me, protocolVersion: 2, epoch: 2,
      }) + "\n", { flag: "a" });
    }
    return row;
  };

  await assert.rejects(cancel(ctx, id), { name: "LegacyHostError" });
  assert.equal(published, true, "the v2 host was never published mid-cancel");
  assert.notEqual(readStopIntent(ctx.stateDir, id), null, "the stop was recorded before the v2 host appeared");
  assert.deepEqual(frames.filter((frame) => frame.op === "shutdown"), [], "a shutdown reached the control socket beside a v2 host");
  assert.deepEqual(frames, [], "something was delivered to the control socket");
  assert.equal(rex.calls.filter(([what]) => what === "close").length, 0, "the pane was closed beside a v2 host");
});

test("an EIO reading the epoch claim before any frame goes out clears the pending command, so the next followUp sends (F6)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "claim-eio";
  const hostDir = liveHostJob(ctx, at, id);
  const claim = join(hostDir, "epochs", "1.lease");
  // Every send that reaches the control socket is counted; the stub refuses it explicitly.
  const proto = HostTransport.prototype as unknown as Record<"call", (...args: unknown[]) => Promise<unknown>>;
  const real = proto.call;
  t.after(() => { proto.call = real; });
  let sends = 0;
  proto.call = async (_job: unknown, op: { op?: string }) => {
    if (op?.op === "send") sends += 1;
    throw new RejectedOperation("stub: delivered");
  };
  // The fault: once the command is pending (inside the send), reading epoch 1's claim fails with EIO.
  let armed = false;
  let faults = 0;
  const readFile = fs.readFileSync;
  t.after(() => { fs.readFileSync = readFile; syncBuiltinESMExports(); });
  fs.readFileSync = ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (armed && path === claim) {
      faults += 1;
      throw Object.assign(new Error(`EIO: i/o error, open '${claim}'`), { code: "EIO", errno: -5, syscall: "open", path: claim });
    }
    return (readFile as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  const updateIf = ctx.store.updateIf.bind(ctx.store);
  ctx.store.updateIf = (job, guard, fields) => {
    const row = updateIf(job, guard, fields);
    if (job === id && typeof fields.pending_command_id === "string" && row.pending_command_id === fields.pending_command_id) armed = true;
    return row;
  };

  await assert.rejects(followUp(ctx, id, "more"), (error: NodeJS.ErrnoException) => error.code === "EIO");
  assert.ok(faults > 0, "the EIO fault never ran");
  assert.equal(sends, 0, "a send reached the control socket");
  assert.equal(ctx.store.get(id).pending_command_id, null, "a send that never went out stranded its pending command");

  // The EIO clears: the next followUp is not blocked as an unresolved send, and reaches the host.
  armed = false;
  ctx.store.updateIf = updateIf;
  await assert.rejects(followUp(ctx, id, "more"), /stub: delivered/);
  assert.equal(sends, 1, "the next followUp never sent");
  assert.equal(ctx.store.get(id).pending_command_id, null);
});

test("a frame that went out without a reply, then an EIO reading the receipt, keeps the command pending: never sent twice (F6)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "receipt-eio";
  const hostDir = liveHostJob(ctx, at, id);
  // The host's real socket reads each frame and drops the connection without a reply.
  const frames: Record<string, unknown>[] = [];
  const sockets = new Set<Socket>();
  let armed = false;
  const server = createServer((socket) => {
    sockets.add(socket);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const lf = buffer.indexOf("\n");
      if (lf < 0) return;
      const frame = JSON.parse(buffer.slice(0, lf)) as Record<string, unknown>;
      frames.push(frame);
      if (frame.op === "send") armed = true;
      socket.destroy();
    });
  });
  await listenOn(t, server, socketFor(hostDir, id));
  t.after(() => new Promise<void>((done) => { for (const socket of sockets) socket.destroy(); server.close(() => done()); }));
  // Once the send frame was written, reading the receipt (the log) fails with EIO.
  const proto = HostTransport.prototype as unknown as Record<"receipt", (...args: unknown[]) => unknown>;
  const realReceipt = proto.receipt;
  t.after(() => { proto.receipt = realReceipt; });
  proto.receipt = function (this: unknown, ...args: unknown[]) {
    if (armed) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO", errno: -5, syscall: "read" });
    return realReceipt.apply(this, args);
  };

  const error = await followUp(ctx, id, "more").then(() => assert.fail("the send succeeded"), (failure: Error) => failure);
  assert.equal((error as NodeJS.ErrnoException).code, "EIO", `expected the receipt's EIO, got ${error.message}`);
  assert.equal(sentNothing(error), false, "a send whose frame went out was tagged as undelivered");
  const sends = () => frames.filter((frame) => frame.op === "send");
  assert.equal(sends().length, 1);
  const pending = ctx.store.get(id).pending_command_id;
  assert.notEqual(pending, null, "a send whose frame went out cleared its pending command");
  assert.equal(sends()[0]?.commandId, pending);
  // A second followUp can't send the same input again.
  armed = false;
  await assert.rejects(followUp(ctx, id, "more"), /previous send has an unknown outcome/);
  assert.equal(sends().length, 1, "a duplicate send frame went out");
});

test("stop is fenced on a live legacy host before host.started, and again right before the pane close (F5)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const me = processInfo(process.pid)!.startedAt;
  const transport = new HostTransport(ctx.rex, ctx.stateDir);
  const claim = (hostDir: string, epoch: number) => {
    // A protocol-2 host records no protocol in its claim or lease, and hasn't logged host.started yet.
    const lease = JSON.stringify({ epoch, pid: process.pid, startedAt: me, socketPath: join(hostDir, `host-e${epoch}.sock`), claimedAt: at }) + "\n";
    writeFileSync(join(hostDir, "epochs", `${epoch}.lease`), lease);
    writeFileSync(join(hostDir, "lease.json"), lease);
  };

  // (a) Only a live claim and lease: stop and cancel refuse, nothing is closed.
  const startingDir = liveHostJob(ctx, at, "starting-v2");
  rmSync(join(startingDir, "events.jsonl"));
  rmSync(join(startingDir, "epochs", "1.lease"));
  claim(startingDir, 1);
  const starting = ctx.store.get("starting-v2");
  await assert.rejects(transport.stop(starting), { name: "LegacyHostError" });
  await assert.rejects(cancel(ctx, "starting-v2"), { name: "LegacyHostError" });
  assert.deepEqual(rex.calls.filter(([what]) => what === "close"), [], "a pane was closed beside a starting v2 host");

  // (b) The current host (protocol 3) is dead; while Rex is asked about the pane, a v2 host claims
  // epoch 2. The close is refused.
  const deadDir = liveHostJob(ctx, at, "dead-v3");
  const gone = await deadPid();
  writeFileSync(join(deadDir, "events.jsonl"), JSON.stringify({
    seq: 1, at, type: "host.started", pid: gone, startedAt: me, protocolVersion: 3, epoch: 1,
  }) + "\n");
  rmSync(join(deadDir, "epochs", "1.lease"));
  const lookup = rex.lookup.bind(rex);
  let published = false;
  rex.lookup = async (block: string) => {
    if (block === "block:dead-v3" && !published) {
      published = true;
      claim(deadDir, 2);
    }
    return lookup(block);
  };
  await assert.rejects(transport.stop(ctx.store.get("dead-v3")), { name: "LegacyHostError" });
  assert.equal(published, true, "Rex was never asked about the pane");
  assert.deepEqual(rex.calls.filter(([what]) => what === "close"), [], "the pane was closed after a v2 host appeared");
  assert.equal(await rex.exists("block:dead-v3"), true);
});

test("a live protocol-2 child whose spec.json can't be read fences its parent's cancel (R1)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const me = processInfo(process.pid)!.startedAt;
  mkdirSync(join(ctx.stateDir, "jobs", "eio-parent"), { recursive: true });
  ctx.store.insert({
    id: "eio-parent", status: "running", job_dir: join(ctx.stateDir, "jobs", "eio-parent"), workdir: ctx.stateDir, block_id: "block:eio-parent",
    parent_block: ctx.parentBlock, provider: "codex", model: "cli-default", label: "eio-parent", created_at: at, sent_at: at,
    detail: null, finished_at: null, transport: "pane", turn: 1, command_id: "c1", pending_command_id: null,
    event_seq: 1, failure: null, origin_dir: null, branch: null, base_commit: null, effort: null, requested_speed: null,
    speed: null, speed_note: null, cancel_requested_at: null, host_epoch: 1,
  });
  const childDir = hostDirectory(ctx.stateDir, "eio-child");
  mkdirSync(join(childDir, "epochs"), { recursive: true });
  const spec = join(childDir, "spec.json");
  writeFileSync(spec, JSON.stringify({ parentJobId: "eio-parent" }));
  writeFileSync(join(childDir, "events.jsonl"), JSON.stringify({ seq: 1, at, type: "host.started", pid: process.pid, startedAt: me, protocolVersion: 2, epoch: 1 }) + "\n");
  const readFile = fs.readFileSync;
  let faults = 0;
  t.after(() => { fs.readFileSync = readFile; syncBuiltinESMExports(); });
  fs.readFileSync = ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (path === spec) {
      faults += 1;
      throw Object.assign(new Error(`EIO: i/o error, open '${spec}'`), { code: "EIO", errno: -5, syscall: "open", path: spec });
    }
    return (readFile as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();

  await assert.rejects(cancel(ctx, "eio-parent"), (error: Error & { host?: { childJobId?: string } }) =>
    error.name === "LegacyHostError" && error.host?.childJobId === "eio-child");
  assert.ok(faults > 0, "the spec read fault never ran");
  assert.equal(readStopIntent(ctx.stateDir, "eio-parent"), null, "a stop was recorded while a legacy child could dispatch");
  assert.deepEqual(rex.calls.filter(([what]) => what === "close" || what === "key"), []);
});

test("status of a live protocol-2 host with a reworded start time never unlinks its socket (R1)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "reworded-live";
  const hostDir = liveHostJob(ctx, at, id);
  const me = processInfo(process.pid)!.startedAt;
  const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const reworded = weekdays.find((day) => day !== me.slice(0, 3))! + me.slice(3);
  rmSync(join(hostDir, "epochs", "1.lease"));
  writeFileSync(join(hostDir, "events.jsonl"), JSON.stringify({
    seq: 1, at, type: "host.started", pid: process.pid, startedAt: reworded, protocolVersion: 2, epoch: 1, socketPath: socketFor(hostDir, id),
  }) + "\n");
  // Its socket listens but drops every hello without answering.
  const path = socketFor(hostDir, id);
  const sockets = new Set<Socket>();
  const server = createServer((socket) => { sockets.add(socket); socket.on("data", () => socket.destroy()); });
  await listenOn(t, server, path);
  t.after(() => new Promise<void>((done) => { for (const socket of sockets) socket.destroy(); server.close(() => done()); }));
  writeFileSync(join(hostDir, "socket-identity"), socketIdentity(path)!);
  assert.equal(recordedSocketIdentity(hostDir), socketIdentity(path), "the socket identity isn't recorded where the cleanup reads it");

  const transport = new HostTransport(ctx.rex, ctx.stateDir);
  const live = await transport.live(ctx.store.get(id));
  assert.notEqual(live.alive, false, "a live legacy host was reported dead");
  assert.equal(existsSync(path), true, "status unlinked a live legacy host's socket");
  assert.equal(transport.hostExited(ctx.store.get(id)), false);
});

test("child fence: a missing or null spec.json on a live protocol-2 host fences the parent; a readable spec naming another parent skips even an unreadable lease (R1)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const me = processInfo(process.pid)!.startedAt;
  const paneRow = (id: string) => {
    mkdirSync(join(ctx.stateDir, "jobs", id), { recursive: true });
    ctx.store.insert({
      id, status: "running", job_dir: join(ctx.stateDir, "jobs", id), workdir: ctx.stateDir, block_id: `block:${id}`,
      parent_block: ctx.parentBlock, provider: "codex", model: "cli-default", label: id, created_at: at, sent_at: at,
      detail: null, finished_at: null, transport: "pane", turn: 1, command_id: "c1", pending_command_id: null,
      event_seq: 1, failure: null, origin_dir: null, branch: null, base_commit: null, effort: null, requested_speed: null,
      speed: null, speed_note: null, cancel_requested_at: null, host_epoch: 1,
    });
  };
  const liveV2 = (id: string) => {
    const dir = hostDirectory(ctx.stateDir, id);
    mkdirSync(join(dir, "epochs"), { recursive: true });
    writeFileSync(join(dir, "events.jsonl"), JSON.stringify({ seq: 1, at, type: "host.started", pid: process.pid, startedAt: me, protocolVersion: 2, epoch: 1 }) + "\n");
    return dir;
  };
  const isChildFence = (child: string) => (error: Error & { host?: { childJobId?: string } }) =>
    error.name === "LegacyHostError" && error.host?.childJobId === child;

  // (a) No spec at all, then a spec that is JSON null: nothing rules this parent out, so it is fenced.
  paneRow("fenced-parent");
  const orphan = liveV2("no-spec-child");
  await assert.rejects(cancel(ctx, "fenced-parent"), isChildFence("no-spec-child"));
  assert.equal(readStopIntent(ctx.stateDir, "fenced-parent"), null, "a stop was recorded beside a child with no spec");
  writeFileSync(join(orphan, "spec.json"), "null");
  await assert.rejects(cancel(ctx, "fenced-parent"), isChildFence("no-spec-child"));
  assert.equal(readStopIntent(ctx.stateDir, "fenced-parent"), null, "a stop was recorded beside a child with a null spec");
  rmSync(orphan, { recursive: true, force: true });

  // (b) An unrelated child (its readable spec names another parent) whose lease reads fail with EIO.
  paneRow("free-parent");
  const other = liveV2("other-child");
  writeFileSync(join(other, "spec.json"), JSON.stringify({ parentJobId: "someone-else" }));
  const lease = JSON.stringify({ epoch: 1, pid: process.pid, startedAt: me, socketPath: join(other, "host.sock"), claimedAt: at }) + "\n";
  writeFileSync(join(other, "lease.json"), lease);
  writeFileSync(join(other, "epochs", "1.lease"), lease);
  const readFile = fs.readFileSync;
  let faults = 0;
  t.after(() => { fs.readFileSync = readFile; syncBuiltinESMExports(); });
  fs.readFileSync = ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (typeof path === "string" && path.startsWith(other) && path.endsWith(".lease") || path === join(other, "lease.json")) {
      faults += 1;
      throw Object.assign(new Error(`EIO: i/o error, open '${String(path)}'`), { code: "EIO", errno: -5, syscall: "open", path });
    }
    return (readFile as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  assert.throws(() => legacyLiveHost(other), /EIO/, "the lease fault isn't in place");
  faults = 0;
  const done = await cancel(ctx, "free-parent");
  assert.equal(faults, 0, "the unrelated child's lease was read");
  assert.notEqual(readStopIntent(ctx.stateDir, "free-parent"), null, "the parent's stop was not recorded");
  assert.equal(done.status, "cancelled");
});

test("wait never reaps the provider group or reports exited once a live legacy host claims the job after the probe (R1)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "wait-legacy";
  const hostDir = liveHostJob(ctx, at, id);
  const me = processInfo(process.pid)!.startedAt;
  // Epoch 1's host (protocol 3) is dead; its provider group is still running.
  const group = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  await once(group, "spawn");
  t.after(() => { try { process.kill(-group.pid!, "SIGKILL"); } catch {} });
  const groupInfo = processInfo(group.pid!)!;
  const gone = await deadPid();
  rmSync(join(hostDir, "epochs", "1.lease"));
  writeFileSync(join(hostDir, "events.jsonl"), [
    { seq: 1, at, type: "host.started", pid: gone, startedAt: me, protocolVersion: 3, epoch: 1 },
    { seq: 2, at, type: "provider.spawned", pid: group.pid, startedAt: groupInfo.startedAt, pgid: groupInfo.pgid },
    { seq: 3, at, type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" },
  ].map((event) => JSON.stringify(event)).join("\n") + "\n");
  // Right after the first liveness probe (which finds epoch 1 dead), a protocol-2 host claims epoch 2.
  const proto = HostTransport.prototype as unknown as Record<"liveness", (...args: unknown[]) => Promise<unknown>>;
  const realLiveness = proto.liveness;
  t.after(() => { proto.liveness = realLiveness; });
  let probes = 0;
  const seen: unknown[] = [];
  proto.liveness = async function (this: unknown, ...args: unknown[]) {
    const result = await realLiveness.apply(this, args);
    seen.push(result);
    if (probes++ === 0) {
      writeFileSync(join(hostDir, "epochs", "2.lease"), JSON.stringify({
        epoch: 2, pid: process.pid, startedAt: me, socketPath: join(hostDir, "host-e2.sock"), claimedAt: at,
      }) + "\n");
    }
    return result;
  };
  const transport = new HostTransport(ctx.rex, ctx.stateDir);
  const outcome = await transport.wait(ctx.store.get(id), { timeoutMs: 500 });
  assert.equal(seen[0], "dead", "the first probe didn't find epoch 1 dead (the case under test)");
  assert.ok(probes > 1, "wait didn't look again after the legacy claim appeared");
  assert.equal(outcome.status, "running", `wait settled ${outcome.status}: ${outcome.detail}`);
  assert.doesNotThrow(() => process.kill(-groupInfo.pgid, 0), "the provider group was reaped beside a live legacy host");
});

test("child fence: a live protocol-2 child whose parentJobId is not one path component (\"\", \"../other\") fences the parent (R1)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const me = processInfo(process.pid)!.startedAt;
  mkdirSync(join(ctx.stateDir, "jobs", "odd-parent"), { recursive: true });
  ctx.store.insert({
    id: "odd-parent", status: "running", job_dir: join(ctx.stateDir, "jobs", "odd-parent"), workdir: ctx.stateDir, block_id: "block:odd-parent",
    parent_block: ctx.parentBlock, provider: "codex", model: "cli-default", label: "odd-parent", created_at: at, sent_at: at,
    detail: null, finished_at: null, transport: "pane", turn: 1, command_id: "c1", pending_command_id: null,
    event_seq: 1, failure: null, origin_dir: null, branch: null, base_commit: null, effort: null, requested_speed: null,
    speed: null, speed_note: null, cancel_requested_at: null, host_epoch: 1,
  });
  const child = hostDirectory(ctx.stateDir, "odd-child");
  mkdirSync(join(child, "epochs"), { recursive: true });
  writeFileSync(join(child, "events.jsonl"), JSON.stringify({ seq: 1, at, type: "host.started", pid: process.pid, startedAt: me, protocolVersion: 2, epoch: 1 }) + "\n");
  for (const parentJobId of ["", "../other"]) {
    writeFileSync(join(child, "spec.json"), JSON.stringify({ parentJobId }));
    await assert.rejects(cancel(ctx, "odd-parent"), (error: Error & { host?: { childJobId?: string } }) =>
      error.name === "LegacyHostError" && error.host?.childJobId === "odd-child", `parentJobId ${JSON.stringify(parentJobId)} didn't fence`);
    assert.equal(readStopIntent(ctx.stateDir, "odd-parent"), null, `a stop was recorded beside a child naming ${JSON.stringify(parentJobId)}`);
  }
});

test("wait rechecks the legacy fence right before reaping and after the screen capture: a claim arriving at either point is never reported exited (R1)", async (t) => {
  for (const arrival of ["socket cleanup", "screen capture"] as const) {
    const { ctx, rex } = setup(t);
    const at = new Date(rex.clock.t).toISOString();
    const id = `wait-${arrival === "socket cleanup" ? "socket" : "screen"}`;
    const hostDir = liveHostJob(ctx, at, id);
    const me = processInfo(process.pid)!.startedAt;
    const group = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    await once(group, "spawn");
    t.after(() => { try { process.kill(-group.pid!, "SIGKILL"); } catch {} });
    const groupInfo = processInfo(group.pid!)!;
    const gone = await deadPid();
    rmSync(join(hostDir, "epochs", "1.lease"));
    writeFileSync(join(hostDir, "events.jsonl"), [
      { seq: 1, at, type: "host.started", pid: gone, startedAt: me, protocolVersion: 3, epoch: 1 },
      { seq: 2, at, type: "provider.spawned", pid: group.pid, startedAt: groupInfo.startedAt, pgid: groupInfo.pgid },
      { seq: 3, at, type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n");
    // A protocol-2 host claims epoch 2 (a claim only: lease.json still names nothing newer).
    let claimed = false;
    const claim = () => {
      if (claimed) return;
      claimed = true;
      writeFileSync(join(hostDir, "epochs", "2.lease"), JSON.stringify({
        epoch: 2, pid: process.pid, startedAt: me, socketPath: join(hostDir, "host-e2.sock"), claimedAt: at,
      }) + "\n");
    };
    const proto = HostTransport.prototype as unknown as Record<"removeDeadSocket", (...args: unknown[]) => unknown>;
    const realRemove = proto.removeDeadSocket;
    t.after(() => { proto.removeDeadSocket = realRemove; });
    if (arrival === "socket cleanup") {
      proto.removeDeadSocket = function (this: unknown, ...args: unknown[]) { claim(); return realRemove.apply(this, args); };
    } else {
      proto.removeDeadSocket = realRemove;
      const screen = rex.screen.bind(rex);
      rex.screen = async (block: string) => { claim(); return screen(block); };
    }
    const outcome = await new HostTransport(ctx.rex, ctx.stateDir).wait(ctx.store.get(id), { timeoutMs: 500 });
    assert.equal(claimed, true, `${arrival}: the claim was never injected`);
    assert.equal(outcome.status, "running", `${arrival}: wait settled ${outcome.status}: ${outcome.detail}`);
    if (arrival === "socket cleanup") {
      assert.doesNotThrow(() => process.kill(-groupInfo.pgid, 0), "the provider group was reaped after a legacy claim appeared");
    }
    proto.removeDeadSocket = realRemove;
  }
});

test("host startup can't claim an epoch over a live protocol-2 host whose start time is spelled differently (R-02)", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-r02-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  await once(child, "spawn");
  t.after(() => { child.kill("SIGKILL"); });
  const hostDir = join(root, "state", "hosts", "reworded-claim");
  mkdirSync(hostDir, { recursive: true });
  const startedAt = processInfo(child.pid!)!.startedAt;
  const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const reworded = weekdays.find((day) => day !== startedAt.slice(0, 3))! + startedAt.slice(3);
  assert.equal(Date.parse(reworded), Date.parse(startedAt), "the reworded start time parses to the same instant (the case under test)");
  // A protocol-2 host (no claim, no lease) logged its start with the same instant in another spelling.
  writeFileSync(join(hostDir, "events.jsonl"), JSON.stringify({
    seq: 1, at: new Date().toISOString(), type: "host.started", pid: child.pid, startedAt: reworded, protocolVersion: 2, epoch: 1,
  }) + "\n");
  assert.deepEqual(legacyLiveHost(hostDir), { pid: child.pid, protocolVersion: 2, verified: false });
  const me = { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(hostDir, "host-e2.sock") };
  assert.throws(() => claimHostEpoch(hostDir, 2, me), (error: Error) => error.name === "LegacyHostError");
  assert.equal(existsSync(join(hostDir, "epochs", "2.lease")), false, "epoch 2 was claimed over a live legacy host");
  assert.equal(existsSync(join(hostDir, "lease.json")), false);
  // A verified predecessor (the start time matches exactly) is refused as a legacy host too (R-09),
  // not with the generic "still running" error.
  writeFileSync(join(hostDir, "events.jsonl"), JSON.stringify({
    seq: 1, at: new Date().toISOString(), type: "host.started", pid: child.pid, startedAt, protocolVersion: 2, epoch: 1,
  }) + "\n");
  assert.deepEqual(legacyLiveHost(hostDir), { pid: child.pid, protocolVersion: 2, verified: true });
  assert.throws(() => claimHostEpoch(hostDir, 2, me), (error: Error) => error.name === "LegacyHostError");
  assert.equal(existsSync(join(hostDir, "epochs", "2.lease")), false, "epoch 2 was claimed over a verified legacy host");
});

/** A running host job row in `ctx`, with a host folder that has its spec and token but no host yet. */
function hostRow(ctx: Ctx, id: string, at: string) {
  mkdirSync(join(ctx.stateDir, "jobs", id), { recursive: true });
  ctx.store.insert({
    id, status: "running", job_dir: join(ctx.stateDir, "jobs", id), workdir: ctx.stateDir, block_id: `block:${id}`,
    parent_block: ctx.parentBlock, provider: "codex", model: "cli-default", label: id, created_at: at, sent_at: at,
    detail: null, finished_at: null, transport: "host", turn: 1, command_id: "c1", pending_command_id: null,
    event_seq: 1, failure: null, origin_dir: null, branch: null, base_commit: null, effort: null, requested_speed: null,
    speed: null, speed_note: null, cancel_requested_at: null, host_epoch: 1,
  });
  const hostDir = hostDirectory(ctx.stateDir, id);
  mkdirSync(hostDir, { recursive: true });
  writeFileSync(join(hostDir, "spec.json"), "{}");
  writeFileSync(join(hostDir, "token"), "0".repeat(64) + "\n");
  return hostDir;
}

/** Write a pre-upgrade (no protocol recorded) epoch claim naming this live test process, unpublished. */
function legacyClaim(hostDir: string, epoch: number, at: string) {
  mkdirSync(join(hostDir, "epochs"), { recursive: true });
  writeFileSync(join(hostDir, "epochs", `${epoch}.lease`), JSON.stringify({
    epoch, pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(hostDir, `host-e${epoch}.sock`), claimedAt: at,
  }) + "\n");
}

test("cancel refuses, and records no cancelled status, when a legacy epoch-1 claim appears during stop's pane lookup (R-03)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "late-claim";
  const hostDir = hostRow(ctx, id, at);
  rex.present = false; // The pane is gone.
  const lookup = rex.lookup.bind(rex);
  let claimed = false;
  rex.lookup = async (block: string) => {
    if (!claimed && block === `block:${id}`) {
      claimed = true;
      legacyClaim(hostDir, 1, at);
    }
    return lookup(block);
  };
  await assert.rejects(cancel(ctx, id), (error: Error) => error.name === "LegacyHostError");
  assert.equal(claimed, true, "stop never looked the pane up");
  const row = ctx.store.get(id);
  assert.equal(row.status, "running", "cancel persisted a closure while a legacy claimant ran");
  assert.equal(row.finished_at, null);
  assert.equal(existsSync(join(hostDir, "epochs", "1.lease")), true);
});

/**
 * A detached process group leader that stands in for a dead host's provider. On SIGTERM (a reap) it
 * runs `onTerm`'s writes first, then exits: [path, text] pairs written in order.
 */
async function providerGroup(t: TestContext, onTerm: [string, string][] = [], { survivor = false } = {}) {
  // With `survivor`, the group also holds a member that ignores SIGTERM: once the leader exits, a
  // reap can't prove the group is its own to SIGKILL, so the reap fails and the group stays.
  const script = `
    const fs = require("node:fs");
    const writes = JSON.parse(process.argv[1]);
    process.on("SIGTERM", () => {
      for (const [path, text] of writes) { fs.mkdirSync(require("node:path").dirname(path), { recursive: true }); fs.writeFileSync(path, text); }
      process.exit(0);
    });
    setInterval(() => {}, 1000);
    const ready = () => process.stdout.write("ready\\n");
    if (process.argv[2] === "survivor") {
      const member = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.stdout.write('up')"], { stdio: ["ignore", "pipe", "ignore"] });
      member.stdout.once("data", ready);
    } else ready();`;
  const child = spawn(process.execPath, ["-e", script, JSON.stringify(onTerm), survivor ? "survivor" : ""], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  await once(child.stdout!, "data");
  t.after(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch {} });
  const alive = () => { try { process.kill(-child.pid!, 0); return true; } catch { return false; } };
  const exited = once(child, "exit");
  return { pid: child.pid!, startedAt: processInfo(child.pid!)!.startedAt, alive, exited };
}

for (const variant of [
  "claimed at the old-pane lookup", "published at the old-pane lookup", "published while the old provider group is reaped",
  "published while a reap that fails runs", "claimed at the old-pane lookup, its claim unreadable (EIO)",
] as const) {
  test(`a manual resume refused for a legacy epoch-2 host ${variant} leaves the row running (R-04)`, async (t) => {
    const { ctx, rex } = setup(t);
    const at = new Date(rex.clock.t).toISOString();
    const id = "resume-fenced";
    const hostDir = hostRow(ctx, id, at);
    writeFileSync(join(hostDir, "spec.json"), JSON.stringify({ jobId: id }));
    // A protocol-2 rex-pack's epoch-2 lease: it records no protocol, and names this live test process.
    const lease = JSON.stringify({
      epoch: 2, pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(hostDir, "host-e2.sock"), claimedAt: at,
    }) + "\n";
    const publish = () => {
      mkdirSync(join(hostDir, "epochs"), { recursive: true });
      writeFileSync(join(hostDir, "epochs", "2.lease"), lease);
      writeFileSync(join(hostDir, "lease.json"), lease);
    };
    // The reaped variant: epoch 1's provider group is still running and publishes epoch 2 as it is reaped.
    const reaped = variant === "published while the old provider group is reaped";
    const failedReap = variant === "published while a reap that fails runs";
    const group = reaped || failedReap
      ? await providerGroup(t, [[join(hostDir, "epochs", "2.lease"), lease], [join(hostDir, "lease.json"), lease]], { survivor: failedReap })
      : null;
    // The EIO variant: once the claim exists, reading it fails.
    const eio = variant === "claimed at the old-pane lookup, its claim unreadable (EIO)";
    const claimPath = join(hostDir, "epochs", "2.lease");
    let faults = 0;
    if (eio) {
      const readFile = fs.readFileSync;
      t.after(() => { fs.readFileSync = readFile; syncBuiltinESMExports(); });
      fs.readFileSync = ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (path === claimPath && existsSync(claimPath)) {
          faults += 1;
          throw Object.assign(new Error(`EIO: i/o error, open '${claimPath}'`), { code: "EIO", errno: -5, syscall: "open", path: claimPath });
        }
        return (readFile as (...args: unknown[]) => unknown)(path, ...rest);
      }) as typeof fs.readFileSync;
      syncBuiltinESMExports();
    }
    // Epoch 1 (a current host) is dead; its turn 1 was dispatched and confirmed, then the host died.
    const gone = await deadPid();
    const events = [
      { type: "host.started", pid: gone, startedAt: "Mon Jan  1 00:00:00 2001 UTC", protocolVersion: 3, epoch: 1 },
      ...(group ? [{ type: "provider.spawned", pid: group.pid, startedAt: group.startedAt, pgid: group.pid }] : []),
      { type: "session.ready", model: "m", account: null, effective: {}, nativeSessionId: "thread-1", accountFingerprint: "acct-1", effectiveModel: "gpt-x" },
      { type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" },
      { type: "turn.dispatching", turn: 1, commandId: "c1", epoch: 1 },
      { type: "turn.confirmed", turn: 1, commandId: "c1", nativeTurnId: "native-1", evidence: "provider_turn_id" },
    ];
    writeFileSync(join(hostDir, "events.jsonl"), events.map((event, index) => JSON.stringify({ seq: index + 1, at, ...event }) + "\n").join(""));
    rex.present = true; // The dead host's pane is still listed.
    const lookups: string[] = [];
    const lookup = rex.lookup.bind(rex);
    rex.lookup = async (block: string) => {
      lookups.push(block);
      // A manual resume's only lookup of this pane is the old-pane one, made after it decided to take over.
      if (lookups.length === 1 && block === `block:${id}`) {
        if (variant === "claimed at the old-pane lookup" || eio) legacyClaim(hostDir, 2, at);
        if (variant === "published at the old-pane lookup") publish();
      }
      return lookup(block);
    };
    const opens = rex.opened.length;
    await assert.rejects(resume(ctx, id), (error: Error & { code?: string }) => (eio ? error.code === "EIO" : error.name === "LegacyHostError"));
    assert.deepEqual(lookups, [`block:${id}`], "resume looked panes up more than once; the host may not have landed in the old-pane lookup");
    assert.equal(existsSync(join(hostDir, "epochs", "2.lease")), true, "the legacy host never claimed");
    if (eio) assert.ok(faults > 0, "the claim was never read");
    if (reaped) assert.equal(group!.alive(), false, "the old provider group was never reaped");
    if (failedReap) assert.equal(group!.alive(), true, "the reap was meant to fail (the group's survivor is gone)");
    assert.equal(rex.opened.length, opens, "a replacement pane was opened beside a legacy host");
    const row = ctx.store.get(id);
    assert.equal(row.status, "running", "a refused resume settled the job");
    assert.equal(row.finished_at, null);
    assert.equal(row.host_epoch, 1);
    assert.equal(JSON.parse(readFileSync(join(hostDir, "spec.json"), "utf8")).epoch, undefined, "the spec was rewritten for a new epoch");
  });
}

test("cancel never reaps a legacy host's provider group that it published while the pane closed (R-08)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "close-race";
  const hostDir = hostRow(ctx, id, at);
  // A protocol-2 host (a live process whose start time is logged as the same instant, reworded) and its provider group.
  const host = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  await once(host, "spawn");
  t.after(() => { host.kill("SIGKILL"); });
  const startedAt = processInfo(host.pid!)!.startedAt;
  const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const reworded = weekdays.find((day) => day !== startedAt.slice(0, 3))! + startedAt.slice(3);
  const provider = await providerGroup(t);
  rex.present = true;
  const close = rex.close.bind(rex);
  let published = false;
  rex.close = async (block: string) => {
    // While Rex closes the pane, the legacy host publishes epoch 1 and logs its start and its provider.
    published = true;
    const lease = JSON.stringify({ epoch: 1, pid: host.pid, startedAt: reworded, socketPath: join(hostDir, "host.sock"), claimedAt: at }) + "\n";
    mkdirSync(join(hostDir, "epochs"), { recursive: true });
    writeFileSync(join(hostDir, "epochs", "1.lease"), lease);
    writeFileSync(join(hostDir, "lease.json"), lease);
    writeFileSync(join(hostDir, "events.jsonl"), [
      { seq: 1, at, type: "host.started", pid: host.pid, startedAt: reworded, protocolVersion: 2, epoch: 1 },
      { seq: 2, at, type: "provider.spawned", pid: provider.pid, startedAt: provider.startedAt, pgid: provider.pid },
    ].map((event) => JSON.stringify(event) + "\n").join(""));
    return close(block);
  };
  await assert.rejects(cancel(ctx, id), (error: Error) => error.name === "LegacyHostError");
  assert.equal(published, true, "the pane was never closed");
  assert.equal(provider.alive(), true, "cancel reaped a legacy host's provider group");
  const row = ctx.store.get(id);
  assert.equal(row.status, "running");
  assert.equal(row.finished_at, null);
});

test("wait doesn't settle a shutdown as cancelled when a legacy epoch-2 claim appears while the provider group is reaped (R-10)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "shutdown-race";
  const hostDir = hostRow(ctx, id, at);
  // As the dead epoch-1 host's provider group is reaped, a protocol-2 rex-pack claims epoch 2
  // (no protocol recorded, this live test process as its host). Nothing is published.
  const claim = JSON.stringify({
    epoch: 2, pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(hostDir, "host-e2.sock"), claimedAt: at,
  }) + "\n";
  const group = await providerGroup(t, [[join(hostDir, "epochs", "2.lease"), claim]]);
  const gone = await deadPid();
  const events = [
    { type: "host.started", pid: gone, startedAt: "Mon Jan  1 00:00:00 2001 UTC", protocolVersion: 3, epoch: 1 },
    { type: "provider.spawned", pid: group.pid, startedAt: group.startedAt, pgid: group.pid },
    { type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" },
    { type: "turn.ended", turn: 1, status: "interrupted", report: null,
      failure: { class: "transport", message: "interrupted by CLI shutdown", code: "host_shutdown", retryable: true } },
  ];
  writeFileSync(join(hostDir, "events.jsonl"), events.map((event, index) => JSON.stringify({ seq: index + 1, at, ...event }) + "\n").join(""));
  rex.present = false;
  const observed = await wait(ctx, id, "0ms");
  assert.equal(existsSync(join(hostDir, "epochs", "2.lease")), true, "the provider group was never reaped, so nothing claimed");
  assert.equal(observed.status, "running", "wait settled the job beside a legacy host's claim");
  const row = ctx.store.get(id);
  assert.equal(row.status, "running");
  assert.equal(row.finished_at, null);
});

test("recover never collects a report after a legacy epoch 2 claims and publishes during its pane lookup (R-11)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "collect-race";
  const hostDir = hostRow(ctx, id, at);
  // A crash-recoverable row: the epoch-1 host stopped (not a machine restart) after accepting turn 1.
  const old = "2026-01-01T00:00:00.000Z";
  ctx.store.update(id, { status: "exited", interruption_reason: "host_stopped", sent_at: old, finished_at: old });
  const gone = await deadPid();
  const events = [
    { type: "host.started", pid: gone, startedAt: processInfo(process.pid)!.startedAt, protocolVersion: 3, epoch: 1 },
    { type: "session.ready", model: "m", account: null, effective: {}, nativeSessionId: "thread-1", accountFingerprint: "acct-1", effectiveModel: "gpt-x" },
    { type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" },
  ];
  writeFileSync(join(hostDir, "events.jsonl"), events.map((event, index) => JSON.stringify({ seq: index + 1, at: old, ...event }) + "\n").join(""));
  // The worker wrote its report after the turn was accepted: a fresh report recover would collect.
  writeFileSync(resultPath(ctx.store.get(id)), "the report\n");
  const jobFiles = () => fs.readdirSync(join(ctx.stateDir, "jobs", id)).sort();
  const before = jobFiles();
  assert.equal(existsSync(snapshotPath(hostDir, 1)), false);
  rex.present = true;
  const lookup = rex.lookup.bind(rex);
  let published = false;
  rex.lookup = async (block: string) => {
    if (!published && block === `block:${id}`) {
      // A protocol-2 rex-pack claims and publishes epoch 2 (no protocol recorded) during the lookup.
      published = true;
      legacyClaim(hostDir, 2, at);
      fs.copyFileSync(join(hostDir, "epochs", "2.lease"), join(hostDir, "lease.json"));
    }
    return lookup(block);
  };
  const entries = await recover(ctx);
  assert.equal(published, true, "recover never looked the pane up");
  const entry = entries.find((e) => e.id === id);
  assert.ok(entry, "recover skipped the job before judging it");
  assert.notEqual(entry.action, "collect_report");
  assert.match(entry.reason ?? "", /older rex-pack/);
  const row = ctx.store.get(id);
  assert.equal(row.status, "exited", "recover settled the job beside a legacy host");
  assert.equal(row.finished_at, old);
  assert.equal(row.held_for_inspection, false);
  assert.deepEqual(jobFiles(), before, "recover wrote into the job folder");
  assert.equal(existsSync(snapshotPath(hostDir, 1)), false, "recover wrote a turn snapshot");
});

test("wait doesn't settle a shutdown as cancelled when a current host claims epoch 2 (unpublished) as the provider group exits (R-10)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "shutdown-claim";
  const hostDir = hostRow(ctx, id, at);
  const group = await providerGroup(t);
  const gone = await deadPid();
  const events = [
    { type: "host.started", pid: gone, startedAt: "Mon Jan  1 00:00:00 2001 UTC", protocolVersion: 3, epoch: 1 },
    { type: "provider.spawned", pid: group.pid, startedAt: group.startedAt, pgid: group.pid },
    { type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" },
    { type: "turn.ended", turn: 1, status: "interrupted", report: null,
      failure: { class: "transport", message: "interrupted by CLI shutdown", code: "host_shutdown", retryable: true } },
  ];
  writeFileSync(join(hostDir, "events.jsonl"), events.map((event, index) => JSON.stringify({ seq: index + 1, at, ...event }) + "\n").join(""));
  // As the reap ends epoch 1's provider group, a current (protocol 3) host claims epoch 2 and hasn't published yet.
  let claimed = false;
  void group.exited.then(() => {
    claimHostEpoch(hostDir, 2, { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(hostDir, "host-e2.sock") });
    claimed = true;
  });
  rex.present = false;
  const observed = await wait(ctx, id, "0ms");
  assert.equal(claimed, true, "the provider group was never reaped, so nothing claimed");
  assert.equal(existsSync(join(hostDir, "lease.json")), false, "the claim was meant to stay unpublished");
  assert.equal(observed.status, "running", "wait settled the job beside a newer epoch's live claim");
  const row = ctx.store.get(id);
  assert.equal(row.status, "running");
  assert.equal(row.finished_at, null);
});

test("wait never snapshots a newer epoch's turn-2 report as turn 1's after the epoch-1 provider is reaped (R-13)", async (t) => {
  const { ctx, rex } = setup(t);
  const old = "2026-01-01T00:00:00.000Z";
  const at = new Date(rex.clock.t).toISOString();
  const id = "snapshot-race";
  const hostDir = hostRow(ctx, id, at);
  const me = processInfo(process.pid)!.startedAt;
  const gone = await deadPid();
  const line = (event: Record<string, unknown>, seq: number) => JSON.stringify({ seq, at: old, ...event }) + "\n";
  const before = [
    { type: "host.started", pid: gone, startedAt: "Mon Jan  1 00:00:00 2001 UTC", protocolVersion: 3, epoch: 1 },
    { type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" },
  ];
  // As epoch 1's provider group is reaped, a live epoch 2 (protocol 3, this process) claims and
  // publishes, logs its start and turn 2, and its worker writes turn 2's report.
  const lease = JSON.stringify({ epoch: 2, pid: process.pid, startedAt: me, socketPath: join(hostDir, "host-e2.sock"), claimedAt: at, protocolVersion: 3 }) + "\n";
  const after = [
    ...before,
    { type: "host.started", pid: process.pid, startedAt: me, protocolVersion: 3, epoch: 2 },
    { type: "turn.accepted", turn: 2, commandId: "c2", by: "cli" },
  ];
  const resultFile = join(ctx.stateDir, "jobs", id, "result.md");
  const group = await providerGroup(t, [
    [join(hostDir, "epochs", "2.lease"), lease], [join(hostDir, "lease.json"), lease],
    [join(hostDir, "events.jsonl"), after.map((event, index) => line(event, index + 1)).join("")],
    [resultFile, "turn 2 text\n"],
  ]);
  const spawned = { type: "provider.spawned", pid: group.pid, startedAt: group.startedAt, pgid: group.pid };
  writeFileSync(join(hostDir, "events.jsonl"), [...before, spawned].map((event, index) => line(event, index + 1)).join(""));
  rex.present = false;
  assert.equal(existsSync(snapshotPath(hostDir, 1)), false);
  const observed = await wait(ctx, id, "500ms");
  assert.equal(group.alive(), false, "the epoch-1 provider group was never reaped");
  assert.equal(readFileSync(resultFile, "utf8"), "turn 2 text\n");
  assert.equal(existsSync(snapshotPath(hostDir, 1)), false, "turn 2's report was saved as turn 1's");
  assert.equal(observed.status, "running");
  const row = ctx.store.get(id);
  assert.equal(row.status, "running");
  assert.equal(row.finished_at, null);
});

/** A crash-recoverable host row (exited, host_stopped) whose dead epoch 1 accepted turn 1, with a fresh report. */
async function recoverableRow(ctx: Ctx, id: string, at: string, extra: Record<string, unknown>[] = [], status: Job["status"] = "exited") {
  const hostDir = hostRow(ctx, id, at);
  const old = "2026-01-01T00:00:00.000Z";
  ctx.store.update(id, { status, interruption_reason: status === "exited" ? "host_stopped" : null, sent_at: old, finished_at: status === "exited" ? old : null });
  const gone = await deadPid();
  const events = [
    { type: "host.started", pid: gone, startedAt: processInfo(process.pid)!.startedAt, protocolVersion: 3, epoch: 1 },
    ...extra,
    { type: "session.ready", model: "m", account: null, effective: {}, nativeSessionId: "thread-1", accountFingerprint: "acct-1", effectiveModel: "gpt-x" },
    { type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" },
  ];
  return { hostDir, old, write: (more: Record<string, unknown>[] = []) => {
    writeFileSync(join(hostDir, "events.jsonl"), [...events, ...more].map((event, index) => JSON.stringify({ seq: index + 1, at: old, ...event }) + "\n").join(""));
    writeFileSync(resultPath(ctx.store.get(id)), "the report\n");
  } };
}

test("recover never collects a report when a live epoch-2 claimant publishes during its pane lookup (R-11 a)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "collect-claimed";
  const { hostDir, old, write } = await recoverableRow(ctx, id, at);
  write();
  // Epoch 1's lease is published (its host is dead); a current host has already claimed epoch 2.
  const stale = "Mon Jan  1 00:00:00 2001 UTC";
  mkdirSync(join(hostDir, "epochs"), { recursive: true });
  const one = JSON.stringify({ epoch: 1, pid: process.pid, startedAt: stale, socketPath: join(hostDir, "host.sock"), claimedAt: old, protocolVersion: 3 }) + "\n";
  writeFileSync(join(hostDir, "epochs", "1.lease"), one);
  writeFileSync(join(hostDir, "lease.json"), one);
  const claim = claimHostEpoch(hostDir, 2, { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(hostDir, "host-e2.sock") });
  rex.present = true;
  const lookup = rex.lookup.bind(rex);
  let published = false;
  rex.lookup = async (block: string) => {
    if (!published && block === `block:${id}`) {
      published = true; // Epoch 2 publishes during the lookup: the newest epoch is still 2.
      publishHostLease(hostDir, claim);
    }
    return lookup(block);
  };
  const entries = await recover(ctx);
  assert.equal(published, true, "recover never looked the pane up");
  const entry = entries.find((e) => e.id === id);
  assert.ok(entry);
  assert.notEqual(entry.action, "collect_report");
  const row = ctx.store.get(id);
  assert.equal(row.status, "exited");
  assert.equal(row.finished_at, old);
  assert.equal(existsSync(snapshotPath(hostDir, 1)), false, "recover wrote a turn snapshot");
});

test("a manual resume never collects a report when a legacy epoch 2 publishes while live() reaps epoch 1's provider (R-11 b)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "collect-live";
  const hostDir = join(ctx.stateDir, "hosts", id);
  const lease = JSON.stringify({ epoch: 2, pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(hostDir, "host-e2.sock"), claimedAt: at }) + "\n";
  // Epoch 1's provider group, still running after a pane shutdown: reaping it lets a protocol-2
  // rex-pack claim and publish epoch 2 (no protocol recorded, this live process).
  const group = await providerGroup(t, [[join(hostDir, "epochs", "2.lease"), lease], [join(hostDir, "lease.json"), lease]]);
  const { write } = await recoverableRow(ctx, id, at, [
    { type: "provider.spawned", pid: group.pid, startedAt: group.startedAt, pgid: group.pid },
  ], "running");
  write([{ type: "turn.ended", turn: 1, status: "interrupted", report: null,
    failure: { class: "transport", message: "interrupted by pane shutdown", code: "host_pane_shutdown", retryable: true } }]);
  rex.present = false;
  await assert.rejects(resume(ctx, id), (error: Error) => error.name === "LegacyHostError");
  assert.equal(group.alive(), false, "live() never reaped epoch 1's provider group");
  const row = ctx.store.get(id);
  assert.notEqual(row.status, "done", "the report was collected beside a legacy host");
  assert.equal(row.finished_at, null);
  assert.equal(existsSync(snapshotPath(hostDir, 1)), false, "a turn snapshot was written beside a legacy host");
});

test("a plain file in the hosts folder doesn't fence any job's dispatch lock or cancel (R-05)", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "codex", task: "Say hi.", workdir });
  mkdirSync(join(ctx.stateDir, "hosts"), { recursive: true });
  writeFileSync(join(ctx.stateDir, "hosts", "README"), "notes about this folder\n");
  const release = await takeJobLock(ctx.stateDir, job.id, "dispatch");
  release();
  rex.closeWorks = true;
  const cancelled = await cancel(ctx, job.id);
  assert.equal(cancelled.status, "cancelled");
  assert.notEqual(readStopIntent(ctx.stateDir, job.id), null);
});

test("wait: a timed-out ownership recheck leaves a waiting row alone (R-16)", async (t) => {
  const { ctx, rex } = setup(t);
  const at = new Date(rex.clock.t).toISOString();
  const id = "waiting-claim";
  const hostDir = hostRow(ctx, id, at);
  const gone = await deadPid();
  const events = [
    { type: "host.started", pid: gone, startedAt: "Mon Jan  1 00:00:00 2001 UTC", protocolVersion: 3, epoch: 1 },
    { type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" },
  ];
  writeFileSync(join(hostDir, "events.jsonl"), events.map((event, index) => JSON.stringify({ seq: index + 1, at, ...event }) + "\n").join(""));
  const resetAt = "2030-01-01T00:00:00.000Z";
  ctx.store.update(id, { status: "waiting", host_epoch: 2, reset_at: resetAt, wait_reason: "usage_limit", detail: "resumed in host epoch 2" });
  claimHostEpoch(hostDir, 2, { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(hostDir, "host-e2.sock") });
  assert.equal(existsSync(join(hostDir, "lease.json")), false);
  rex.present = false;
  const observed = await wait(ctx, id, "0ms");
  const row = ctx.store.get(id);
  assert.equal(row.status, "waiting", `row became ${row.status}`);
  assert.equal(row.reset_at, resetAt);
  assert.equal(observed.status, "waiting");
});
