import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { main } from "../src/cli.ts";
import { EventLog } from "../src/host/eventlog.ts";
import { hostDirectory, processInfo } from "../src/host/hoststate.ts";
import { durationMs, type Ctx } from "../src/jobs.ts";
import { prune, pruneHint } from "../src/prune.ts";
import { Store, type Job, type JobStatus } from "../src/store.ts";
import { createWorktree } from "../src/worktrees.ts";
import { FakeClock, FakeRex } from "./fake-rex.ts";

const DAY = 86_400_000;

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-prune-")));
  const stateDir = join(root, "state");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  const clock = new FakeClock();
  clock.t = Date.parse("2026-06-01T00:00:00Z");
  const rex = new FakeRex(clock);
  const panes = new Set<string>(["parent"]);
  rex.exists = async (block?: string) => !!block && panes.has(block);
  const store = new Store(join(stateDir, "jobs.sqlite"));
  const ctx: Ctx = { store, rex, clock, stateDir, parentBlock: "parent", config: {}, now: () => new Date(clock.t) };
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  /** Host folder whose `host.started` names this test process, live or with a stale start time. */
  function hostFolder(id: string, alive: boolean) {
    const dir = hostDirectory(stateDir, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "token"), "0".repeat(64));
    const startedAt = alive ? processInfo(process.pid)!.startedAt : "Mon Jan  1 00:00:00 2001";
    new EventLog(dir).append({ type: "host.started", pid: process.pid, startedAt });
    return dir;
  }

  function add(id: string, options: {
    status?: JobStatus; daysAgo?: number; pane?: boolean; host?: "alive" | "dead"; worktree?: Partial<Job>;
    jobDir?: string;
  } = {}) {
    const status = options.status ?? "done";
    const at = new Date(clock.t - (options.daysAgo ?? 40) * DAY).toISOString();
    const jobDir = options.jobDir ?? join(stateDir, "jobs", id);
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(join(jobDir, "result.md"), `report for ${id}\n`.repeat(200));
    const job: Job = {
      id, status, job_dir: jobDir, workdir: root, block_id: options.pane ? `block:${id}` : null, parent_block: "parent",
      provider: "codex", model: "cli-default", label: id, created_at: at, sent_at: at, detail: null,
      finished_at: ["launching", "running", "blocked"].includes(status) ? null : at,
      transport: options.host ? "host" : "pane", turn: 1, command_id: null, pending_command_id: null, event_seq: 1,
      failure: null, origin_dir: null, branch: null, base_commit: null, ...options.worktree,
    };
    store.insert(job);
    if (options.pane) panes.add(job.block_id!);
    if (options.host) hostFolder(id, options.host === "alive");
    return job;
  }

  const ids = () => store.list().map((j) => j.id).sort();
  return { root, stateDir, ctx, rex, panes, store, add, hostFolder, ids };
}

const run = (ctx: Ctx, days = 30, dryRun = false) => prune(ctx, { olderThanMs: days * DAY, dryRun });

test("durationMs takes days", () => {
  assert.equal(durationMs("30d"), 30 * DAY);
  assert.equal(durationMs("1.5d"), 1.5 * DAY);
  assert.throws(() => durationMs("3w"), /30d/);
});

test("cutoff: only jobs that finished before now minus --older-than go", async (t) => {
  const f = fixture(t);
  const old = f.add("old", { daysAgo: 31 });
  f.add("edge", { daysAgo: 30 });
  f.add("new", { daysAgo: 1 });
  const cancelled = f.add("old-cancelled", { status: "cancelled", daysAgo: 60 });
  f.add("old-error", { status: "error", daysAgo: 60 });
  f.add("old-no-result", { status: "no_result", daysAgo: 60 });
  f.add("old-exited", { status: "exited", daysAgo: 60 });

  const report = await run(f.ctx);
  assert.deepEqual(report.jobs.map((j) => j.id).sort(), ["old", "old-cancelled", "old-error", "old-exited", "old-no-result"]);
  assert.deepEqual(f.ids(), ["edge", "new"]);
  assert.equal(existsSync(old.job_dir), false);
  assert.equal(existsSync(cancelled.job_dir), false);
  assert(report.bytes > 0);
  assert.equal(report.bytes, report.jobs.reduce((sum, j) => sum + j.bytes, 0));
  assert.equal(report.kept.length, 0);

  // A shorter cutoff reaches the newer jobs too.
  assert.deepEqual((await run(f.ctx, 0.5)).jobs.map((j) => j.id).sort(), ["edge", "new"]);
  assert.deepEqual(f.ids(), []);
});

test("never prunes running, blocked, or launching jobs, open panes, or a live host", async (t) => {
  const f = fixture(t);
  for (const status of ["running", "blocked", "launching"] as const) f.add(status, { status, daysAgo: 90 });
  f.add("pane-open", { pane: true });
  const closed = f.add("pane-closed", { pane: true });
  f.panes.delete(closed.block_id!);
  f.add("host-alive", { host: "alive" });
  const dead = f.add("host-dead", { host: "dead" });

  const report = await run(f.ctx);
  assert.deepEqual(report.jobs.map((j) => j.id).sort(), ["host-dead", "pane-closed"]);
  const kept = Object.fromEntries(report.kept.map((k) => [k.id, k.reason]));
  assert.equal(kept.running, "job is running");
  assert.equal(kept.blocked, "job is blocked");
  assert.equal(kept.launching, "job is launching");
  assert.equal(kept["pane-open"], "pane block:pane-open is still open");
  assert.equal(kept["host-alive"], "host process is still running");
  assert.equal(existsSync(hostDirectory(f.stateDir, dead.id)), false);
  assert(existsSync(hostDirectory(f.stateDir, "host-alive")));
  assert.deepEqual(f.ids(), ["blocked", "host-alive", "launching", "pane-open", "running"]);
});

test("never prunes a job whose worktree cleanup kept, or has not removed yet", async (t) => {
  const f = fixture(t);
  const origin = join(f.root, "origin");
  mkdirSync(origin);
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
  git(origin, "init", "-q", "-b", "main");
  git(origin, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
  const fields = (id: string) => {
    const wt = createWorktree(origin, id, join(f.stateDir, "worktrees"));
    return { workdir: wt.path, branch: wt.branch, origin_dir: wt.origin, base_commit: wt.base };
  };
  const unmerged = fields("unmerged");
  writeFileSync(join(unmerged.workdir, "work.txt"), "worker changes");
  git(unmerged.workdir, "add", "work.txt");
  git(unmerged.workdir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "work");
  f.add("unmerged", { worktree: unmerged });
  f.add("not-cleaned", { worktree: fields("not-cleaned") });
  f.add("cleaned", { worktree: { branch: null, origin_dir: null, base_commit: null } });

  const report = await run(f.ctx);
  assert.deepEqual(report.jobs.map((j) => j.id), ["cleaned"]);
  const kept = Object.fromEntries(report.kept.map((k) => [k.id, k.reason]));
  assert.match(kept.unmerged!, /^worktree kept by cleanup: not yet in .*: work\.txt$/);
  assert.match(kept["not-cleaned"]!, /is still recorded; run `rex-pack cleanup not-cleaned` first/);
  assert(existsSync(unmerged.workdir));
});

test("never removes a job folder outside the state's jobs folder", async (t) => {
  const f = fixture(t);
  const outside = join(f.root, "elsewhere");
  f.add("odd", { jobDir: outside });
  const report = await run(f.ctx);
  assert.deepEqual(report.jobs, []);
  assert.match(report.kept[0]!.reason, /is outside/);
  assert(existsSync(outside));
});

test("dry run lists what would go and the space, and changes nothing", async (t) => {
  const f = fixture(t);
  const old = f.add("old", { host: "dead" });
  f.add("new", { daysAgo: 1 });
  f.add("open", { pane: true });
  const orphan = f.hostFolder("orphan", false);

  const dry = await run(f.ctx, 30, true);
  assert.equal(dry.dry_run, true);
  assert.deepEqual(dry.jobs.map((j) => j.id), ["old"]);
  assert.deepEqual(dry.orphan_hosts.map((h) => h.id), ["orphan"]);
  assert.deepEqual(dry.kept.map((k) => k.id), ["open"]);
  assert(dry.bytes > 0 && dry.size.length > 0);
  assert.equal(dry.database, null);
  assert.deepEqual(f.ids(), ["new", "old", "open"]);
  assert(existsSync(old.job_dir) && existsSync(hostDirectory(f.stateDir, "old")) && existsSync(orphan));

  const real = await run(f.ctx);
  assert.deepEqual(real.jobs, dry.jobs);
  assert.deepEqual(real.orphan_hosts, dry.orphan_hosts);
  assert.equal(real.bytes, dry.bytes);
  assert.deepEqual(f.ids(), ["new", "open"]);
});

test("removes host folders with no job whose process is gone, and keeps live ones", async (t) => {
  const f = fixture(t);
  const dead = f.hostFolder("orphan-dead", false);
  const live = f.hostFolder("orphan-live", true);
  const never = hostDirectory(f.stateDir, "never-started");
  mkdirSync(never, { recursive: true });
  writeFileSync(join(never, "token"), "x");
  f.add("recent", { host: "dead", daysAgo: 1 });

  const report = await run(f.ctx);
  assert.deepEqual(report.orphan_hosts.map((h) => h.id).sort(), ["never-started", "orphan-dead"]);
  assert.equal(existsSync(dead), false);
  assert.equal(existsSync(never), false);
  assert(existsSync(live));
  assert(existsSync(hostDirectory(f.stateDir, "recent")), "a kept job's host folder stays");
});

test("VACUUM gives the database's space back", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 200; i++) f.store.update(f.add(`job-${i}`).id, { detail: "x".repeat(4000) });
  const report = await run(f.ctx);
  assert.equal(report.jobs.length, 200);
  assert(report.database && report.database.after < report.database.before / 4, JSON.stringify(report.database));
});

test("refuses to prune when Rex can't confirm the caller's pane", async (t) => {
  const f = fixture(t);
  f.add("old");
  f.panes.clear();
  await assert.rejects(run(f.ctx), /nothing was pruned/);
  assert.deepEqual(f.ids(), ["old"]);
});

test("launch hint appears only past the size threshold", async (t) => {
  const f = fixture(t);
  f.add("old");
  assert.equal(pruneHint(f.stateDir), null);
  assert.match(pruneHint(f.stateDir, 1)!, /^rex-pack state is \d+ MB; `rex-pack prune` frees old jobs\.$/);
});

test("cli: prune --dry-run prints the report, help lists prune", async (t) => {
  const f = fixture(t);
  f.add("old");
  let out = "";
  const stdout = { write: (s: string) => { out += s; return true; } };
  assert.equal(await main(["prune", "--dry-run", "--older-than", "30d"], { ctx: () => f.ctx, stdout }), 0);
  const report = JSON.parse(out);
  assert.equal(report.dry_run, true);
  assert.deepEqual(report.jobs.map((j: { id: string }) => j.id), ["old"]);
  assert.deepEqual(f.ids(), ["old"]);
  out = "";
  assert.equal(await main(["help"], { stdout }), 0);
  assert.match(out, /rex-pack prune \[--older-than 30d\] \[--dry-run\]/);
});
