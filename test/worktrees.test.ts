import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock, FakeRex } from "./fake-rex.ts";
import { briefPath, cleanup, launch, type Ctx } from "../src/jobs.ts";
import { Store } from "../src/store.ts";

const git = (dir: string, ...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" }).trim();

function repoSetup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-wt-")));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  const stateDir = join(root, "state");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const ctx: Ctx = { store: new Store(join(stateDir, "jobs.sqlite")), rex, clock, stateDir, parentBlock: "block:p", config: { workers: { codex: { transport: "pane" } } }, skipInstallCheck: true };
  return { repo, ctx, rex };
}

test("--worktree makes a branch worktree, trusts it, and tells the worker to commit there", async () => {
  const { repo, ctx, rex } = repoSetup();
  const job = await launch(ctx, { worker: "codex", task: "x", workdir: repo, worktree: true });
  assert.equal(job.branch, `rex-pack/${job.id}`);
  assert.equal(job.origin_dir, realpathSync(repo));
  assert.ok(existsSync(join(job.workdir, "a.txt")));
  assert.equal(rex.opened[0]!.dir, job.workdir);
  assert.match(readFileSync(briefPath(job), "utf8"), /commit all your changes on that branch/);
});

test("cleanup keeps a worktree whose changes aren't combined yet, removes it once they are", async () => {
  const { repo, ctx } = repoSetup();
  const job = await launch(ctx, { worker: "codex", task: "x", workdir: repo, worktree: true });
  writeFileSync(join(job.workdir, "b.txt"), "tests\n");

  let r = await cleanup(ctx, job.id);
  assert.equal(r.worktree, "kept");
  assert.match(r.reason!, /uncommitted/);

  git(job.workdir, "add", ".");
  git(job.workdir, "commit", "-qm", "worker");
  r = await cleanup(ctx, job.id);
  assert.equal(r.worktree, "kept");
  assert.equal(r.pane, "none"); // closed on the first cleanup
  assert.match(r.reason!, /not yet in .*b\.txt/);

  // Combined any way at all (here: copied, not even committed) counts.
  writeFileSync(join(repo, "b.txt"), "tests\n");
  r = await cleanup(ctx, job.id);
  assert.equal(r.worktree, "removed");
  assert.ok(!existsSync(job.workdir));
  assert.equal(git(repo, "branch", "--list", job.branch!), "");
});

test("cleanup --force removes unintegrated work; plain jobs just close", async () => {
  const { repo, ctx, rex } = repoSetup();
  const wt = await launch(ctx, { worker: "codex", task: "x", workdir: repo, worktree: true });
  writeFileSync(join(wt.workdir, "c.txt"), "draft\n");
  assert.equal((await cleanup(ctx, wt.id, true)).worktree, "removed");
  assert.ok(!existsSync(wt.workdir));

  rex.present = true; // a new pane (the fake tracks one)
  const plain = await launch(ctx, { worker: "codex", task: "x", workdir: repo });
  const r = await cleanup(ctx, plain.id);
  assert.deepEqual([r.pane, r.worktree], ["closed", "none"]);
});

test("--worktree outside a git checkout fails clearly", async () => {
  const { ctx } = repoSetup();
  const plain = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-nogit-")));
  await assert.rejects(launch(ctx, { worker: "codex", task: "x", workdir: plain, worktree: true }), /needs a git checkout/);
});

test("a worktree from a dirty checkout says the uncommitted changes aren't in it", async () => {
  const { repo, ctx } = repoSetup();
  writeFileSync(join(repo, "a.txt"), "edited\n");
  const job = await launch(ctx, { worker: "codex", task: "x", workdir: repo, worktree: true });
  assert.match(job.detail!, /uncommitted changes .* are not in it/);
});

test("launch refuses a worker whose CLI isn't installed", async () => {
  const { repo, ctx } = repoSetup();
  const c: Ctx = { ...ctx, skipInstallCheck: false, config: { workers: { ghost: { use: "pi", command: "/nonexistent/ghost-agent" } } } };
  await assert.rejects(launch(c, { worker: "ghost", task: "x", workdir: repo }), /isn't installed here/);
});
