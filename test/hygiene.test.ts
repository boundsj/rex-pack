import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { main } from "../src/cli.ts";
import { cliRex } from "../src/rex.ts";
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
  assert.deepEqual(f.ctx.store.get(done.id), { ...done, block_id: null, pending_command_id: null });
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

test("automatic close keeps native panes with active work or a newer completion", async (t) => {
  const f = fixture(t);
  const job = f.add("done");
  f.ctx.store.update(job.id, { finished_at: "2026-01-01T00:00:00.001Z" });
  for (const state of ["working", "done"]) {
    f.rex.report(state);
    assert.equal((await f.run("cleanup", "--done", job.id)).code, 0);
    assert(f.panes.has(job.block_id!));
  }
});

test("automatic close keeps live panes whose status is missing", async (t) => {
  const f = fixture(t);
  const job = f.add("done");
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
