import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { main } from "../src/cli.ts";
import { cliRex } from "../src/rex.ts";
import { stopRecordPath } from "../src/host/hoststate.ts";
import { createWorktree } from "../src/worktrees.ts";
import type { Ctx } from "../src/jobs.ts";
import { Store, type Job, type JobStatus } from "../src/store.ts";
import { FakeClock, FakeRex } from "./fake-rex.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rex-pack-hygiene-"));
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const panes = new Set<string>();
  const ctx: Ctx = {
    clock, rex, config: {}, parentBlock: "parent", stateDir: root, store: new Store(join(root, "jobs.sqlite")),
  };
  rex.exists = async (block?: string) => !!block && panes.has(block);
  rex.close = async (block) => { if (rex.closeWorks) panes.delete(block); };
  t.after(() => {
    ctx.store.close();
    rmSync(root, { recursive: true, force: true });
  });

  function add(status: JobStatus, options: { id?: string; parent?: string; worktree?: boolean } = {}) {
    const id = options.id ?? status;
    const jobDir = join(root, id);
    mkdirSync(jobDir);
    writeFileSync(join(jobDir, "result.md"), `report for ${id}`);
    const workdir = options.worktree ? join(jobDir, "worktree") : root;
    if (options.worktree) {
      mkdirSync(workdir);
      writeFileSync(join(workdir, "work.txt"), "worker changes");
    }
    const job: Job = {
      id, status, job_dir: jobDir, workdir, block_id: `block:${id}`, parent_block: options.parent ?? "parent",
      provider: "codex", model: "cli-default", label: id, created_at: new Date().toISOString(), sent_at: null,
      detail: null, finished_at: null, transport: "pane", turn: null, command_id: null, event_seq: 1,
      failure: null, branch: options.worktree ? "worker-branch" : null, origin_dir: options.worktree ? root : null,
      base_commit: options.worktree ? "test-base" : null,
      effort: null, requested_speed: null, speed: null, speed_note: null,
    };
    ctx.store.insert(job);
    panes.add(job.block_id!);
    return job;
  }

  async function run(...args: string[]) {
    let out = "";
    let err = "";
    const code = await main(args, {
      ctx: () => ctx,
      stdout: { write: (chunk) => { out += String(chunk); return true; } },
      stderr: { write: (chunk) => { err += String(chunk); return true; } },
    });
    return { code, out, err };
  }
  return { add, run, panes, rex, ctx };
}

test("wait --close closes only done, no_result, error and exited panes", async (t) => {
  const f = fixture(t);
  const jobs = (["done", "no_result", "error", "exited", "blocked", "running", "launching", "cancelled"] as const)
    .map((status) => f.add(status, { worktree: status === "done" }));
  const result = await f.run("wait", "--close", ...jobs.map(({ id }) => id));
  assert.equal(result.code, 10, result.err);
  const rows: Job[] = JSON.parse(result.out);
  assert.deepEqual(rows.map(({ status }) => status), jobs.map(({ status }) => status));
  assert.deepEqual(rows.map(({ block_id }) => block_id), jobs.map(({ block_id }, i) => i < 4 ? null : block_id));
  assert.deepEqual([...f.panes], jobs.slice(4).map(({ block_id }) => block_id));
  assert.equal((await f.run("result", "done")).out, "report for done");
  const sent = await f.run("send", "done", "follow-up");
  assert.equal(sent.code, 2);
  assert.match(sent.err, /has a closed worker pane/);
  assert.equal(readFileSync(join(jobs[0]!.workdir, "work.txt"), "utf8"), "worker changes");
});

test("result closes a settled pane after printing, and never one that is still active", async (t) => {
  const f = fixture(t);
  const done = f.add("done", { worktree: true });
  const active = (["running", "blocked", "launching"] as const).map((status) => f.add(status));
  const printed = await f.run("result", done.id);
  assert.equal(printed.code, 0, printed.err);
  assert.equal(printed.out, "report for done");
  assert.equal(f.ctx.store.get(done.id).block_id, null);
  assert.deepEqual([...f.panes], active.map(({ block_id }) => block_id));
  assert.equal(readFileSync(join(done.workdir, "work.txt"), "utf8"), "worker changes");
  assert.equal(readFileSync(join(done.job_dir, "result.md"), "utf8"), "report for done");
  assert.equal((await f.run("result", done.id)).out, "report for done");
  for (const job of active) {
    await f.run("result", job.id);
    assert.equal(f.ctx.store.get(job.id).block_id, job.block_id);
  }
  assert.equal(f.panes.size, active.length);
});

test("result --keep keeps the pane, and an unconfirmed close does not change the output or exit code", async (t) => {
  const f = fixture(t);
  const kept = f.add("done", { id: "kept" });
  const stuck = f.add("exited", { id: "stuck" });
  const keep = await f.run("result", "--keep", kept.id);
  assert.deepEqual([keep.code, keep.out, keep.err], [0, "report for kept", ""]);
  assert.equal(f.ctx.store.get(kept.id).block_id, kept.block_id);
  assert(f.panes.has(kept.block_id!));
  f.rex.closeWorks = false;
  const unconfirmed = await f.run("result", stuck.id);
  assert.deepEqual([unconfirmed.code, unconfirmed.out, unconfirmed.err], [0, "report for stuck", ""]);
  assert.equal(f.ctx.store.get(stuck.id).block_id, stuck.block_id);
  assert(f.panes.has(stuck.block_id!));
});

test("cleanup --done preserves worktrees and active panes, and keeps the parent scope", async (t) => {
  const f = fixture(t);
  const done = f.add("done", { worktree: true });
  const running = f.add("running");
  const blocked = f.add("blocked");
  const other = f.add("done", { id: "other", parent: "another-parent" });
  const result = await f.run("cleanup", "--done");
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(JSON.parse(result.out).find((row: { id: string }) => row.id === done.id),
    { id: done.id, pane: "closed", worktree: "kept", reason: null });
  assert.deepEqual([...f.panes], [running.block_id, blocked.block_id, other.block_id]);
  assert.equal(readFileSync(join(done.workdir, "work.txt"), "utf8"), "worker changes");
  assert.deepEqual(f.ctx.store.get(done.id), {
    ...done, block_id: null, pending_command_id: null, cancel_requested_at: null,
    worker_name: null, native_session_id: null, retry_usage_limits: null, retry_after_interruption: null, host_epoch: null,
    reset_at: null, wait_reason: null, interruption_reason: null, held_for_inspection: false, parent_identity: null, parent_job_id: null,
  });
  const plain = await f.run("cleanup", running.id);
  assert.equal(plain.code, 0, plain.err);
  assert.equal(f.ctx.store.get(running.id).status, "cancelled");
  assert.deepEqual([...f.panes], [blocked.block_id, other.block_id]);
});

test("an unconfirmed settled close preserves its pane ID and reports failure", async (t) => {
  const f = fixture(t);
  const job = f.add("done");
  f.rex.closeWorks = false;
  const result = await f.run("cleanup", "--done", job.id);
  assert.equal(result.code, 1, result.err);
  assert.equal(JSON.parse(result.out)[0].pane, "unconfirmed");
  assert.equal(f.ctx.store.get(job.id).block_id, job.block_id);
  assert.equal(f.ctx.store.get(job.id).status, "done");
});

test("automatic close keeps live panes with active work, a newer completion, or no status", async (t) => {
  const f = fixture(t);
  const job = f.add("done");
  f.ctx.store.update(job.id, { finished_at: "2026-01-01T00:00:00.001Z" });
  for (const state of ["working", "done"]) {
    f.rex.report(state);
    assert.equal((await f.run("cleanup", "--done", job.id)).code, 0);
    assert(f.panes.has(job.block_id!));
  }
  f.rex.rec = null;
  const result = await f.run("cleanup", "--done", job.id);
  assert.equal(result.code, 0, result.err);
  assert.equal(JSON.parse(result.out)[0].pane, "none");
  assert.equal(f.ctx.store.get(job.id).block_id, job.block_id);
  assert(f.panes.has(job.block_id!));
  f.rex.isAlive = false;
  assert.equal(JSON.parse((await f.run("cleanup", "--done", job.id)).out)[0].pane, "closed");
});

test("automatic close keeps a working pane when the Rex process query fails", async (t) => {
  const f = fixture(t);
  const job = f.add("done");
  const fakeRex = join(f.ctx.stateDir, "rex");
  writeFileSync(fakeRex, `#!/bin/sh
case "$2:$5" in
  inspect:) exit 0 ;;
  call:program_status) echo '{"records":[{"app":"codex","state":"working"}]}' ;;
  call:process) exit 1 ;;
  close:) echo close >> "$0.calls" ;;
esac
`, { mode: 0o700 });
  const path = process.env.PATH;
  process.env.PATH = `${f.ctx.stateDir}:${path ?? ""}`;
  t.after(() => { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; });
  f.ctx.rex = cliRex("parent");

  const result = await f.run("cleanup", "--done", job.id);
  assert.equal(result.code, 0, result.err);
  assert.equal(JSON.parse(result.out)[0].pane, "none");
  assert.equal(f.ctx.store.get(job.id).block_id, job.block_id);
  assert.throws(() => readFileSync(`${fakeRex}.calls`), { code: "ENOENT" });
  const status = await f.run("status", job.id);
  assert.equal(JSON.parse(status.out).pane.alive, null);
});

test("bulk cleanup preserves a worktree while its pane is still opening, even with force", async (t) => {
  const f = fixture(t);
  const job = f.add("launching");
  const git = (args: string[]) => execFileSync("git", args, { cwd: f.ctx.stateDir, stdio: "ignore" });
  git(["init", "-q"]);
  git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "base"]);
  const wt = createWorktree(f.ctx.stateDir, job.id, join(f.ctx.stateDir, "worktrees"));
  f.ctx.store.update(job.id, {
    block_id: null, workdir: wt.path, origin_dir: wt.origin, branch: wt.branch, base_commit: wt.base,
  });
  const result = await f.run("cleanup", "--force");
  assert.equal(result.code, 1, result.err);
  assert.deepEqual(JSON.parse(result.out), [{
    id: job.id, pane: "unconfirmed", worktree: "kept", reason: "the worker pane is still opening; closure is unconfirmed",
  }]);
  assert.equal(f.ctx.store.get(job.id).branch, wt.branch);
});

test("cleanup --done and wait --close leave panes and block IDs alone while Rex is unreachable", async (t) => {
  const f = fixture(t);
  const done = f.add("done", { worktree: true });
  f.rex.unreachable = true;
  const result = await f.run("cleanup", "--done");
  const row = JSON.parse(result.out).find((r: { id: string }) => r.id === done.id);
  assert.equal(row.pane, "unconfirmed", result.out);
  assert.match(row.reason, /Rex is unreachable/);
  assert.equal(f.ctx.store.get(done.id).block_id, done.block_id);
  assert(f.panes.has(done.block_id!));
  const waited = await f.run("wait", "--close", done.id);
  assert.equal(waited.code, 0, waited.err);
  assert.equal(JSON.parse(waited.out)[0].block_id, done.block_id);
  assert.equal(f.ctx.store.get(done.id).block_id, done.block_id);
  assert.equal(existsSync(stopRecordPath(f.ctx.stateDir, done.id)), false, "closing a settled pane is not a deliberate stop");
  assert.equal(f.ctx.store.get(done.id).cancel_requested_at, null);
  f.rex.unreachable = false;
  const later = await f.run("cleanup", "--done");
  assert.equal(JSON.parse(later.out).find((r: { id: string }) => r.id === done.id).pane, "closed");
  assert.equal(f.ctx.store.get(done.id).block_id, null);
});

test("cancel records the stop privately first; an unconfirmed close keeps the pane ID and worktree, and send refuses", async (t) => {
  const f = fixture(t);
  const running = f.add("running", { worktree: true });
  const close = f.rex.close;
  let before: { record: boolean; mirrored: string | null } | undefined;
  f.rex.closeWorks = false;
  f.rex.close = async (block) => {
    before = { record: existsSync(stopRecordPath(f.ctx.stateDir, running.id)), mirrored: f.ctx.store.get(running.id).cancel_requested_at };
    await close(block);
  };
  const cancelled = await f.run("cancel", running.id);
  assert.equal(before?.record, true, "the stop record was written before Rex was asked to close");
  assert.notEqual(before?.mirrored, null, "cancel_requested_at was set before Rex was asked to close");
  const record = JSON.parse(readFileSync(stopRecordPath(f.ctx.stateDir, running.id), "utf8"));
  assert.equal(record.by, "cli_cancel");
  const row = f.ctx.store.get(running.id);
  assert.equal(row.cancel_requested_at, record.requestedAt);
  assert.equal(row.block_id, running.block_id, `${cancelled.out}${cancelled.err}`);
  assert.equal(row.status, "running");
  assert(f.panes.has(running.block_id!));
  assert.equal(readFileSync(join(running.workdir, "work.txt"), "utf8"), "worker changes");
  const typed = f.rex.calls.filter((c) => c[0] === "type").length;
  const sent = await f.run("send", running.id, "more work");
  assert.notEqual(sent.code, 0);
  assert.match(sent.err, /was stopped; it takes no more input/);
  assert.equal(f.rex.calls.filter((c) => c[0] === "type").length, typed);

  // While Rex is unreachable the close can't be confirmed either, and the record still holds.
  const other = f.add("blocked", { worktree: true });
  f.rex.closeWorks = true;
  f.rex.unreachable = true;
  await f.run("cancel", other.id);
  assert.equal(f.ctx.store.get(other.id).block_id, other.block_id);
  assert.notEqual(f.ctx.store.get(other.id).cancel_requested_at, null);
  assert(existsSync(stopRecordPath(f.ctx.stateDir, other.id)));
  assert(existsSync(join(other.workdir, "work.txt")));
});

test("wait --close and cleanup --done keep a waiting job's pane open, and wait exits 12 for it", async (t) => {
  const f = fixture(t);
  const done = f.add("done");
  const waiting = f.add("waiting");
  const resetAt = "2026-12-01T21:30:00.000Z";
  f.ctx.store.update(waiting.id, { reset_at: resetAt, wait_reason: "usage_limit" });
  const waited = await f.run("wait", "--close", waiting.id);
  assert.equal(waited.code, 12, waited.err);
  const [row] = JSON.parse(waited.out) as Job[];
  assert.deepEqual([row?.status, row?.block_id, row?.reset_at, row?.wait_reason], ["waiting", waiting.block_id, resetAt, "usage_limit"]);
  // A done job beside it is closed and drops to exit 12, not 0.
  const both = await f.run("wait", "--close", done.id, waiting.id);
  assert.equal(both.code, 12, both.err);
  assert.deepEqual([...f.panes], [waiting.block_id]);
  const cleaned = await f.run("cleanup", "--done");
  assert.equal(cleaned.code, 0, cleaned.err);
  assert.deepEqual([...f.panes], [waiting.block_id]);
  assert.equal(f.ctx.store.get(waiting.id).block_id, waiting.block_id);
  assert.equal(f.ctx.store.get(waiting.id).status, "waiting");
  // result does not close it either.
  await f.run("result", waiting.id);
  assert.deepEqual([...f.panes], [waiting.block_id]);
});
