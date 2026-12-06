import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { main } from "../src/cli.ts";
import { socketIdentity } from "../src/host/control.ts";
import { EventLog } from "../src/host/eventlog.ts";
import { claimHostEpoch, hostDirectory, leaseLock, paneLockDirectory, publishHostLease, stopRecordPath, writeStopIntent } from "../src/host/state.ts";
import { LOCK_REGISTRY_FILE, readLockClaim } from "../src/sys/locks.ts";
import { processInfo } from "../src/sys/process.ts";
import { durationMs, type Ctx } from "../src/jobs.ts";
import { diskUsage, prune, pruneHint } from "../src/prune.ts";
import { Store, type Job, type JobStatus } from "../src/store.ts";
import { createWorktree } from "../src/worktrees.ts";
import { FakeClock, FakeRex } from "./fake-rex.ts";
import { racer } from "./racer.ts";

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
  function hostFolder(id: string, alive: boolean, at = new Date(clock.t - 40 * DAY).toISOString()) {
    const dir = hostDirectory(stateDir, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "token"), "0".repeat(64));
    const startedAt = alive ? processInfo(process.pid)!.startedAt : "Mon Jan  1 00:00:00 2001 UTC";
    const log = new EventLog(dir);
    log.append({ type: "host.started", protocolVersion: 3, pid: process.pid, startedAt }, at);
    return { dir, log };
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
      failure: null, origin_dir: null, branch: null, base_commit: null,
      effort: null, requested_speed: null, speed: null, speed_note: null, ...options.worktree,
    };
    store.insert(job);
    if (options.pane) panes.add(job.block_id!);
    if (options.host) hostFolder(id, options.host === "alive", at);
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
  assert.match(kept.unmerged!, /is still recorded; run `rex-pack cleanup unmerged` first/);
  assert.match(kept["not-cleaned"]!, /is still recorded; run `rex-pack cleanup not-cleaned` first/);
  assert(existsSync(unmerged.workdir));
});

test("never removes a job folder outside the state's jobs folder", async (t) => {
  const f = fixture(t);
  const outside = join(f.root, "elsewhere");
  f.add("odd", { jobDir: outside });
  const report = await run(f.ctx);
  assert.deepEqual(report.jobs, []);
  assert.match(report.kept[0]!.reason, /is not .*jobs\/odd$/);
  assert(existsSync(outside));
});

test("dry run lists what would go and the space, and changes nothing", async (t) => {
  const f = fixture(t);
  const old = f.add("old", { host: "dead" });
  f.add("new", { daysAgo: 1 });
  f.add("open", { pane: true });
  const orphan = f.hostFolder("orphan", false).dir;

  const dry = await run(f.ctx, 30, true);
  assert.equal(dry.dry_run, true);
  assert.deepEqual(dry.jobs.map((j) => j.id), ["old"]);
  assert.deepEqual(dry.orphan_hosts.map((h) => h.id), ["orphan"]);
  assert.deepEqual(dry.kept.map((k) => k.id), ["open"]);
  assert(dry.bytes > 0 && dry.size.length > 0);
  assert.equal(dry.database, null);
  assert.deepEqual(f.ids(), ["new", "old", "open"]);
  assert(existsSync(old.job_dir) && existsSync(hostDirectory(f.stateDir, "old")) && existsSync(orphan));
  assert.equal(existsSync(join(f.stateDir, LOCK_REGISTRY_FILE)), false, "a dry run created the lock registry");
  // Nor any lock folder (the folders an older rex-pack's locks are, which this one also holds).
  const lockFolders = () => readdirSync(f.stateDir).filter((name) => /\.lock(\.|$)|\.lock\.(stale|released|reclaim)/.test(name));
  assert.deepEqual(lockFolders(), [], "a dry run made a lock folder");

  const real = await run(f.ctx);
  assert.deepEqual(real.jobs, dry.jobs);
  assert.deepEqual(real.orphan_hosts, dry.orphan_hosts);
  // The lease lock prune held while removing the host folder is not inside it, so nothing is subtracted.
  assert.equal(real.bytes, dry.bytes);
  assert.deepEqual(f.ids(), ["new", "open"]);
  // The real run took the pane and lease locks in the state folder's registry and released both.
  assert.equal(readLockClaim(paneLockDirectory(f.stateDir, "old")), null);
  assert.equal(readLockClaim(leaseLock(hostDirectory(f.stateDir, "old"))), null);
  // The real run held the pane lock's folder too, and left none behind.
  assert.deepEqual(lockFolders(), [], "a real prune left a lock folder");
});

test("removes host folders with no job whose process is gone, and keeps live ones", async (t) => {
  const f = fixture(t);
  const dead = f.hostFolder("orphan-dead", false).dir;
  const live = f.hostFolder("orphan-live", true).dir;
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

// Regression tests for the review of the first prune commits.

const ago = (clock: { t: number }, days: number) => new Date(clock.t - days * DAY).toISOString();
const ended = (turn: number, report = true) => ({
  type: "turn.ended" as const, turn, status: "completed" as const,
  report: report ? { sha256: "a".repeat(64), mtime: 1 } : null,
});

/** Every file under dir with its size and mtime, to show a dry run touched nothing. */
function inventory(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const path = join(d, name);
      const st = statSync(path, { throwIfNoEntry: false });
      if (!st) continue;
      out.push(`${path} ${st.isDirectory() ? "dir" : st.size} ${st.mtimeMs}`);
      if (st.isDirectory()) walk(path);
    }
  };
  walk(dir);
  return out.filter((line) => !/jobs\.sqlite-(wal|shm)/.test(line));
}

test("review #1: an ID with path parts never deletes outside the jobs folder", async (t) => {
  const f = fixture(t);
  const escaped = join(f.stateDir, "jobs", "../escape");
  f.add("../escape", { jobDir: escaped });
  const report = await run(f.ctx);
  assert.deepEqual(report.jobs, []);
  assert.match(report.kept[0]!.reason, /not a plain folder name/);
  assert(existsSync(join(f.stateDir, "escape")));
});

test("review #1: a symlinked hosts folder stops prune before it removes anything", async (t) => {
  const f = fixture(t);
  const elsewhere = join(f.root, "elsewhere");
  mkdirSync(join(elsewhere, "victim"), { recursive: true });
  writeFileSync(join(elsewhere, "victim", "keep.txt"), "not rex-pack's");
  symlinkSync(elsewhere, join(f.stateDir, "hosts"));
  f.add("old");
  await assert.rejects(run(f.ctx), /hosts is not a plain folder; nothing was pruned/);
  assert(existsSync(join(elsewhere, "victim", "keep.txt")));
  assert.deepEqual(f.ids(), ["old"]);
});

test("review #2: a host folder a launch makes during prune is not swept as an orphan", async (t) => {
  const f = fixture(t);
  const old = f.add("old", { pane: true });
  f.panes.delete(old.block_id!);
  const fresh = hostDirectory(f.stateDir, "fresh");
  const exists = f.rex.exists;
  f.rex.exists = async (block?: string) => {
    // A launch lands while prune waits on Rex: row first, then its host folder, as launch does.
    if (block === old.block_id && !existsSync(fresh)) {
      f.add("fresh", { status: "launching", daysAgo: 0 });
      mkdirSync(fresh, { recursive: true });
      writeFileSync(join(fresh, "token"), "x");
    }
    return exists(block);
  };
  const report = await run(f.ctx);
  assert.deepEqual(report.jobs.map((j) => j.id), ["old"]);
  assert.deepEqual(report.orphan_hosts, []);
  assert(existsSync(join(fresh, "token")));
});

test("review #3: a worker pane Rex can't answer for keeps the job", async (t) => {
  const f = fixture(t);
  f.add("unsure", { pane: true });
  f.rex.lookup = async (block: string) => (block === "parent" ? "open" : "unknown");
  f.rex.exists = async (block?: string) => block === "parent";
  const report = await run(f.ctx);
  assert.deepEqual(report.jobs, []);
  assert.equal(report.kept[0]!.reason, "Rex could not confirm pane block:unsure is closed");
  assert.deepEqual(f.ids(), ["unsure"]);
});

test("review #4: a recent turn from the worker pane keeps an old row", async (t) => {
  const f = fixture(t);
  f.add("paned", { host: "dead", daysAgo: 300 });
  const dir = hostDirectory(f.stateDir, "paned");
  // Rewrite the log with a pane turn finished yesterday after the row's turn a year ago.
  rmSync(join(dir, "events.jsonl"));
  const events = new EventLog(dir);
  const clock = f.ctx.clock as FakeClock;
  events.append({ type: "host.started", protocolVersion: 3, pid: process.pid, startedAt: "Mon Jan  1 00:00:00 2001 UTC" }, ago(clock, 300));
  events.append({ type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" }, ago(clock, 300));
  events.append(ended(1), ago(clock, 300));
  events.append({ type: "turn.accepted", turn: 2, commandId: "c2", by: "pane" }, ago(clock, 1));
  events.append(ended(2), ago(clock, 1));
  const report = await run(f.ctx, 30, true);
  assert.deepEqual(report.jobs, []);
  assert.match(report.kept[0]!.reason, /^active after the cutoff/);

  // A pane turn that has not ended keeps it too, however old.
  const unended = f.add("unended", { host: "dead", daysAgo: 300 });
  const log2 = join(hostDirectory(f.stateDir, unended.id), "events.jsonl");
  rmSync(log2);
  const e2 = new EventLog(hostDirectory(f.stateDir, unended.id));
  e2.append({ type: "host.started", protocolVersion: 3, pid: process.pid, startedAt: "Mon Jan  1 00:00:00 2001 UTC" }, ago(clock, 300));
  e2.append({ type: "turn.accepted", turn: 2, commandId: "c2", by: "pane" }, ago(clock, 299));
  const second = await run(f.ctx, 30, true);
  assert.equal(second.kept.find((k) => k.id === "unended")?.reason, "turn 2 from the worker pane has not ended");
});

test("review #5: a dry run writes nothing, removes no socket, and reaps nothing", async (t) => {
  const f = fixture(t);
  const clock = f.ctx.clock as FakeClock;
  const job = f.add("pending", { host: "dead" });
  f.store.update(job.id, { pending_command_id: "c2" });
  const dir = hostDirectory(f.stateDir, job.id);
  rmSync(join(dir, "events.jsonl"));
  const socket = join("/tmp", `rp-prune-${process.pid}-${Date.now()}.sock`);
  const server = createServer((c) => c.destroy());
  server.listen(socket);
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  writeFileSync(join(dir, "socket-identity"), socketIdentity(socket)!);
  const events = new EventLog(dir);
  events.append({ type: "host.started", protocolVersion: 3, pid: process.pid, startedAt: "Mon Jan  1 00:00:00 2001 UTC", socketPath: socket }, ago(clock, 40));
  events.append({ type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" }, ago(clock, 40));
  events.append(ended(1), ago(clock, 40));
  events.append({ type: "turn.accepted", turn: 2, commandId: "c2", by: "cli" }, ago(clock, 40));
  events.append(ended(2), ago(clock, 40));
  f.add("plain");

  const rows = JSON.stringify(f.store.list());
  const files = inventory(f.root);
  const dry = await run(f.ctx, 30, true);
  assert.deepEqual(dry.jobs.map((j) => j.id).sort(), ["pending", "plain"]);
  assert.equal(JSON.stringify(f.store.list()), rows);
  assert.deepEqual(inventory(f.root), files);
  assert(existsSync(socket));

  // The real run removes the dead host's recorded socket with its folder.
  await run(f.ctx);
  assert.equal(existsSync(socket), false);
  assert.deepEqual(f.ids(), []);
});

test("review #6: the row goes first, so a failed delete leaves the job whole", async (t) => {
  const f = fixture(t);
  const job = f.add("stuck", { host: "dead" });
  const store = f.store as Store & { delete?: unknown };
  store.deleteIfUnchanged = () => { throw new Error("database is locked"); };
  store.delete = () => { throw new Error("database is locked"); };
  store.deleteIf = () => { throw new Error("database is locked"); };
  const report = await run(f.ctx);
  assert.deepEqual(report.jobs, []);
  assert.match(report.errors.join("\n"), /stuck: the row could not be deleted, so the job is kept: database is locked/);
  assert(existsSync(join(job.job_dir, "result.md")));
  assert(existsSync(hostDirectory(f.stateDir, job.id)));
});

test("review #7: a live or unconfirmed provider group keeps a dead host's job and folder", async (t) => {
  const f = fixture(t);
  const clock = f.ctx.clock as FakeClock;
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  t.after(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch {} });
  const info = processInfo(child.pid!)!;
  const live = f.add("group-live", { host: "dead" });
  const append = (id: string, event: Parameters<EventLog["append"]>[0]) => {
    const path = join(hostDirectory(f.stateDir, id), "events.jsonl");
    const seq = readFileSync(path, "utf8").split("\n").filter(Boolean).length + 1;
    writeFileSync(path, readFileSync(path, "utf8") + JSON.stringify({ ...event, seq, at: ago(clock, 40) }) + "\n");
  };
  append(live.id, { type: "provider.spawned", pid: child.pid!, startedAt: info.startedAt, pgid: info.pgid });
  const unverified = f.add("unverified", { host: "dead" });
  append(unverified.id, { type: "provider.spawn_unverified" });
  const orphan = f.hostFolder("orphan-group", false).dir;
  append("orphan-group", { type: "provider.spawned", pid: child.pid!, startedAt: info.startedAt, pgid: info.pgid });

  const report = await run(f.ctx);
  assert.deepEqual(report.jobs, []);
  const kept = Object.fromEntries(report.kept.map((k) => [k.id, k.reason]));
  assert.equal(kept["group-live"], `provider process group ${info.pgid} is still running`);
  assert.equal(kept.unverified, "provider exit is unconfirmed");
  assert.deepEqual(report.orphan_hosts, []);
  assert(existsSync(orphan));
});

test("review #8: a host turn that ended long ago is pruned even if nobody waited for it", async (t) => {
  const f = fixture(t);
  const clock = f.ctx.clock as FakeClock;
  const job = f.add("unwaited", { status: "running", host: "dead", daysAgo: 500 });
  const path = join(hostDirectory(f.stateDir, job.id), "events.jsonl");
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  lines.push(JSON.stringify({ type: "turn.accepted", turn: 1, commandId: "c1", by: "cli", seq: 2, at: ago(clock, 500) }));
  lines.push(JSON.stringify({ ...ended(1), seq: 3, at: ago(clock, 499) }));
  writeFileSync(path, lines.join("\n") + "\n");
  const report = await run(f.ctx);
  assert.deepEqual(report.jobs.map((j) => [j.id, j.status, j.finished_at]), [["unwaited", "done", ago(clock, 499)]]);
});

test("review #10: a checkpoint a reader blocks is reported, and a later prune retries it", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 50; i++) f.store.update(f.add(`job-${i}`).id, { detail: "x".repeat(4000) });
  const reader = new DatabaseSync(join(f.stateDir, "jobs.sqlite"));
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) FROM jobs").get();
  const blocked = await run(f.ctx);
  assert.equal(blocked.jobs.length, 50);
  assert.equal(blocked.database?.wal_checkpoint, "busy");
  reader.exec("COMMIT");
  reader.close();
  const retry = await run(f.ctx);
  assert.equal(retry.jobs.length, 0);
  assert.equal(retry.database?.wal_checkpoint, "done");
  assert(retry.database!.after < blocked.database!.after, JSON.stringify([blocked.database, retry.database]));
});

// Round-2 review regressions.

test("round 2 A: no orphan job folder sweep, and the host sweep skips folders a row overlaps", async (t) => {
  const f = fixture(t);
  const clock = f.ctx.clock as FakeClock;
  const strayJob = join(f.stateDir, "jobs", "stray");
  mkdirSync(strayJob);
  const then = new Date(clock.t - 40 * DAY);
  utimesSync(strayJob, then, then);
  // A kept row whose stored folder sits inside a host folder with no row of its own name.
  f.hostFolder("claimed", false);
  f.add("odd", { status: "running", jobDir: join(f.stateDir, "hosts", "claimed", "inner") });
  // A kept row with a nested ID, whose host folder is inside hosts/nest.
  const nested = join(f.stateDir, "hosts", "nest", "child");
  mkdirSync(nested, { recursive: true });
  f.add("nest/child", { status: "running", jobDir: join(f.stateDir, "jobs", "nest", "child") });
  f.hostFolder("free", false);

  const report = await run(f.ctx, 0);
  assert.deepEqual(report.orphan_hosts.map((h) => h.id), ["free"]);
  assert(existsSync(strayJob), "out-of-scope orphan job folder was removed");
  assert(existsSync(join(f.stateDir, "hosts", "claimed", "inner")));
  assert(existsSync(nested));
});

test("round 2 B: an unparseable timestamp keeps the row", async (t) => {
  const f = fixture(t);
  const job = f.add("bad-time", { daysAgo: 1 });
  f.store.update(job.id, { sent_at: "not a date", created_at: "also bad" });
  const report = await run(f.ctx, 0.5);
  assert.deepEqual(report.jobs, []);
  assert.equal(report.kept[0]!.reason, "created_at is not a valid time: also bad");
  assert(existsSync(job.job_dir));
  assert.deepEqual(f.ids(), ["bad-time"]);
});

test("round 2 D: dry run on missing state creates nothing, a linked root is refused, preview opens read-only", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-prune-cli-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const saved = { state: process.env.REX_PACK_STATE_DIR, block: process.env.REX_BLOCK };
  t.after(() => {
    if (saved.state === undefined) delete process.env.REX_PACK_STATE_DIR; else process.env.REX_PACK_STATE_DIR = saved.state;
    if (saved.block === undefined) delete process.env.REX_BLOCK; else process.env.REX_BLOCK = saved.block;
  });
  process.env.REX_BLOCK = "block:test";
  let out = "";
  let err = "";
  const stdout = { write: (s: string) => { out += s; return true; } };
  const stderr = { write: (s: string) => { err += s; return true; } };
  process.env.REX_PACK_STATE_DIR = join(root, "missing");
  assert.equal(await main(["prune", "--dry-run"], { stdout, stderr }), 0, err);
  assert.deepEqual(JSON.parse(out).jobs, []);
  assert.equal(existsSync(join(root, "missing")), false);

  const real = join(root, "real");
  mkdirSync(join(real, "jobs"), { recursive: true });
  symlinkSync(real, join(root, "link"));
  process.env.REX_PACK_STATE_DIR = join(root, "link");
  assert.equal(await main(["prune", "--dry-run"], { stdout, stderr }), 2);
  assert.match(err, /link is not a plain folder; nothing was pruned/);
  // A trailing separator would make lstat follow the link.
  for (const suffix of ["/", "//"]) {
    err = "";
    process.env.REX_PACK_STATE_DIR = join(root, "link") + suffix;
    assert.equal(await main(["prune", "--dry-run"], { stdout, stderr }), 2, suffix);
    assert.match(err, /link is not a plain folder; nothing was pruned/);
  }

  // An older database without the added columns: a read-only preview reads it and changes nothing.
  const old = join(real, "jobs.sqlite");
  const db = new DatabaseSync(old);
  db.exec(`CREATE TABLE jobs (id TEXT PRIMARY KEY, parent_block TEXT NOT NULL, block_id TEXT, provider TEXT NOT NULL,
    model TEXT NOT NULL, label TEXT NOT NULL, workdir TEXT NOT NULL, job_dir TEXT NOT NULL, status TEXT NOT NULL,
    detail TEXT, created_at TEXT NOT NULL, sent_at TEXT, finished_at TEXT)`);
  db.exec(`INSERT INTO jobs VALUES ('a', 'p', NULL, 'codex', 'm', 'a', '/w', '/j', 'done', NULL, '2020-01-01T00:00:00.000Z', NULL, '2020-01-01T00:00:00.000Z')`);
  const columns = () => db.prepare("PRAGMA table_info(jobs)").all().length;
  const before = columns();
  const store = Store.readOnly(old);
  assert.equal(store.list()[0]!.transport, "pane");
  store.close();
  assert.equal(columns(), before);
  db.close();
});

test("round 2 D: a recorded worktree is kept without running git", async (t) => {
  const f = fixture(t);
  const notGit = join(f.root, "not-git");
  mkdirSync(notGit);
  f.add("wt", { worktree: { workdir: notGit, branch: "rex-pack/wt", origin_dir: notGit, base_commit: "abc" } });
  const report = await run(f.ctx, 30, true);
  assert.equal(report.kept[0]!.reason, `worktree ${notGit} is still recorded; run \`rex-pack cleanup wt\` first`);
});

test("round 2 E: a column change during the final check stops the delete", async (t) => {
  const f = fixture(t);
  const job = f.add("racy", { pane: true });
  f.panes.delete(job.block_id!);
  let calls = 0;
  const exists = f.rex.exists;
  f.rex.exists = async (block?: string) => {
    if (block === job.block_id && ++calls === 2) f.store.update(job.id, { sent_at: new Date((f.ctx.clock as FakeClock).t - DAY).toISOString() });
    return exists(block);
  };
  const report = await run(f.ctx);
  assert.deepEqual(report.jobs, []);
  assert(existsSync(job.job_dir));
  assert.deepEqual(f.ids(), ["racy"]);
});

test("round 2 F: a failed DELETE exits 1, failed removals name the path and credit only freed bytes", async (t) => {
  const f = fixture(t);
  f.add("stuck");
  const store = f.store as Store & Record<string, unknown>;
  const original = store.deleteIfUnchanged.bind(store);
  store.deleteIfUnchanged = () => { throw new Error("constraint failed"); };
  let out = "";
  const stdout = { write: (s: string) => { out += s; return true; } };
  assert.equal(await main(["prune"], { ctx: () => f.ctx, stdout }), 1);
  assert.match(JSON.parse(out).errors[0], /stuck: the row could not be deleted/);
  store.deleteIfUnchanged = original;

  // A job folder that can't be fully removed after its row is deleted.
  const job = f.add("sticky");
  const locked = join(job.job_dir, "locked");
  mkdirSync(locked);
  writeFileSync(join(locked, "file"), "x".repeat(50_000));
  chmodSync(locked, 0o500);
  const full = diskUsage(job.job_dir);
  const report = await run(f.ctx);
  chmodSync(locked, 0o700);
  const sticky = report.jobs.find((j) => j.id === "sticky")!;
  assert(sticky, JSON.stringify(report));
  assert(report.errors.some((e) => e.startsWith(`${job.job_dir} is left; remove it by hand`)), JSON.stringify(report.errors));
  assert(sticky.bytes < full, `credited ${sticky.bytes} of ${full}`);
  assert.equal(report.bytes, report.jobs.reduce((sum, j) => sum + j.bytes, 0));
  assert(existsSync(join(locked, "file")));
  assert(!f.ids().includes("sticky"));
});

test("round 2 F: a socket that can't be unlinked keeps its host folder and identity", async (t) => {
  const f = fixture(t);
  const clock = f.ctx.clock as FakeClock;
  const sockDir = realpathSync(mkdtempSync("/tmp/rp-sock-"));
  t.after(() => { chmodSync(sockDir, 0o700); rmSync(sockDir, { recursive: true, force: true }); });
  const socket = join(sockDir, "s.sock");
  const server = createServer();
  server.listen(socket);
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const dir = hostDirectory(f.stateDir, "orphan-sock");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "socket-identity"), socketIdentity(socket)!);
  new EventLog(dir).append({ type: "host.started", protocolVersion: 3, pid: process.pid, startedAt: "Mon Jan  1 00:00:00 2001 UTC", socketPath: socket }, ago(clock, 40));
  chmodSync(sockDir, 0o500);
  const report = await run(f.ctx);
  assert.deepEqual(report.orphan_hosts, []);
  assert.match(report.errors.join("\n"), /orphan-sock: its socket could not be removed, so the folder is kept/);
  assert(existsSync(join(dir, "socket-identity")));
});

test("round 2 F: two prunes at once don't trip over each other", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 5; i++) f.add(`job-${i}`, { host: "dead" });
  for (let i = 0; i < 5; i++) f.hostFolder(`orphan-${i}`, false);
  const [a, b] = await Promise.all([run(f.ctx), run(f.ctx)]);
  assert.deepEqual([...a.errors, ...b.errors], []);
  assert.equal(a.jobs.length + b.jobs.length, 5);
  assert.deepEqual(f.ids(), []);
  assert.deepEqual(readdirSync(join(f.stateDir, "hosts")), []);
});

test("round 2 G: a pending send needs its own CLI acceptance, and status comes from the latest end", async (t) => {
  const f = fixture(t);
  const clock = f.ctx.clock as FakeClock;
  const write = (id: string, events: object[]) => {
    const path = join(hostDirectory(f.stateDir, id), "events.jsonl");
    const head = readFileSync(path, "utf8").split("\n").filter(Boolean);
    writeFileSync(path, [...head, ...events.map((e, i) => JSON.stringify({ ...e, seq: head.length + i + 1, at: ago(clock, 40) }))].join("\n") + "\n");
  };
  const pending = f.add("pending", { host: "dead" });
  f.store.update(pending.id, { pending_command_id: "c2" });
  write(pending.id, [
    { type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" }, ended(1),
    { type: "turn.accepted", turn: 2, commandId: "p2", by: "pane" }, ended(2),
  ]);
  const failed = f.add("failed-pane-turn", { host: "dead" });
  write(failed.id, [
    { type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" }, ended(1),
    { type: "turn.accepted", turn: 2, commandId: "p2", by: "pane" },
    { type: "turn.ended", turn: 2, status: "failed", report: null, failure: { class: "transport", code: null, message: "boom", retryable: false } },
  ]);
  const report = await run(f.ctx, 30, true);
  assert.equal(report.kept.find((k) => k.id === "pending")?.reason, "a send to this job is unfinished");
  assert.deepEqual(report.jobs.map((j) => [j.id, j.status]), [["failed-pane-turn", "error"]]);
});

test("steer: a pending send is settled by a turn.steered whose turn ended", async (t) => {
  const f = fixture(t);
  const clock = f.ctx.clock as FakeClock;
  const write = (id: string, events: object[]) => {
    const path = join(hostDirectory(f.stateDir, id), "events.jsonl");
    const head = readFileSync(path, "utf8").split("\n").filter(Boolean);
    writeFileSync(path, [...head, ...events.map((e, i) => JSON.stringify({ ...e, seq: head.length + i + 1, at: ago(clock, 40) }))].join("\n") + "\n");
  };
  const steered = { type: "turn.steered", turn: 1, commandId: "c2", nativeTurnId: "n1" };
  const ended1 = { type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" };
  const done = f.add("steered-ended", { host: "dead" });
  f.store.update(done.id, { pending_command_id: "c2" });
  write(done.id, [ended1, steered, ended(1)]);
  const open = f.add("steered-running", { host: "dead" });
  f.store.update(open.id, { pending_command_id: "c2" });
  write(open.id, [ended1, steered]);
  const none = f.add("no-receipt", { host: "dead" });
  f.store.update(none.id, { pending_command_id: "c2" });
  write(none.id, [ended1, ended(1)]);
  const report = await run(f.ctx, 30, true);
  assert.deepEqual(report.jobs.map((j) => j.id), ["steered-ended"]);
  assert.equal(report.kept.find((k) => k.id === "steered-running")?.reason, "a send to this job is unfinished");
  assert.equal(report.kept.find((k) => k.id === "no-receipt")?.reason, "a send to this job is unfinished");
});

test("round 3 I: a live group is kept even when its recorded start time doesn't match", async (t) => {
  const f = fixture(t);
  const clock = f.ctx.clock as FakeClock;
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  t.after(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch {} });
  await new Promise((r) => setTimeout(r, 50));
  const job = f.add("reused", { host: "dead" });
  const path = join(hostDirectory(f.stateDir, job.id), "events.jsonl");
  // Start times are local wall-clock strings (a time-zone change alters them), so a mismatch proves nothing.
  writeFileSync(path, readFileSync(path, "utf8") + JSON.stringify({
    type: "provider.spawned", pid: child.pid, pgid: child.pid, startedAt: "Mon Jan  1 00:00:00 2001 UTC", seq: 2, at: ago(clock, 40),
  }) + "\n");
  for (const dryRun of [true, false]) {
    const report = await run(f.ctx, 30, dryRun);
    assert.deepEqual(report.jobs, []);
    assert.equal(report.kept[0]!.reason, `provider process group ${child.pid} is still running`);
  }
  assert.deepEqual(f.ids(), ["reused"]);
});

test("round 3 D: prune itself refuses a context whose state folder is a link", async (t) => {
  const f = fixture(t);
  f.add("old");
  const link = join(f.root, "state-link");
  symlinkSync(f.stateDir, link);
  await assert.rejects(prune({ ...f.ctx, stateDir: link }, { olderThanMs: 30 * DAY, dryRun: false }), /is not a canonical path; nothing was pruned/);
  await assert.rejects(prune({ ...f.ctx, stateDir: f.stateDir + "/" }, { olderThanMs: 30 * DAY, dryRun: false }), /is not a canonical path/);
  assert.deepEqual(f.ids(), ["old"]);
});

test("prune refuses a stops folder that links elsewhere and never removes a stop path recursively (R8)", async (t) => {
  const f = fixture(t);
  const elsewhere = join(f.root, "elsewhere");
  mkdirSync(join(elsewhere, "old.json"), { recursive: true });
  writeFileSync(join(elsewhere, "old.json", "keep.txt"), "not rex-pack's");
  symlinkSync(elsewhere, join(f.stateDir, "stops"));
  f.add("old");
  await assert.rejects(run(f.ctx), /stops is not a plain folder; nothing was pruned/);
  assert(existsSync(join(elsewhere, "old.json", "keep.txt")));
  assert.deepEqual(f.ids(), ["old"]);

  rmSync(join(f.stateDir, "stops"));
  mkdirSync(join(f.stateDir, "stops", "old.json"), { recursive: true });
  writeFileSync(join(f.stateDir, "stops", "old.json", "keep.txt"), "a folder where a stop file belongs");
  const report = await run(f.ctx);
  assert.deepEqual(report.jobs.map((j) => j.id), ["old"]);
  assert.match(report.errors.join("\n"), /old\.json is not a plain file, so it is left/);
  assert(existsSync(join(f.stateDir, "stops", "old.json", "keep.txt")), "never removed recursively");
});

// PR 1 re-review: R9 (alias IDs with spaces) and the stop-file byte accounting nit.

test("an alias job ID with a space is pruned with its stop record; unsafe IDs are still kept (R9)", async (t) => {
  const f = fixture(t);
  const id = "night shift-20260101T000000-abc123";
  const job = f.add(id);
  writeStopIntent(f.stateDir, id, { requestedAt: new Date(f.rex.clock.t - 40 * DAY).toISOString(), by: "cli_cancel" });
  for (const unsafe of [".", "..", "a\\b", "nul\0id"]) f.add(unsafe, { jobDir: join(f.stateDir, "jobs", `x${f.ids().length}`) });
  const dry = await run(f.ctx, 30, true);
  assert.deepEqual(dry.jobs.map((j) => j.id), [id]);
  for (const kept of dry.kept) assert.match(kept.reason, /not a plain folder name/, JSON.stringify(kept.id));
  const real = await run(f.ctx);
  assert.deepEqual(real.jobs.map((j) => j.id), [id]);
  assert.deepEqual(real.errors, []);
  assert.equal(existsSync(job.job_dir), false);
  assert.equal(existsSync(stopRecordPath(f.stateDir, id)), false, "its stop record went with it");
  assert.equal(f.ids().includes(id), false);
});

test("a job folder that doesn't match its ID is kept even when the ID is a safe component (R9)", async (t) => {
  const f = fixture(t);
  f.add("night shift-1", { jobDir: join(f.stateDir, "jobs", "night shift-2") });
  const report = await run(f.ctx);
  assert.deepEqual(report.jobs, []);
  assert.match(report.kept[0]!.reason, /is not .*night shift-1/);
});

test("prune's preview counts the stop file the way removal does, so the totals match", async (t) => {
  const f = fixture(t);
  f.add("old");
  writeStopIntent(f.stateDir, "old", { requestedAt: new Date(f.rex.clock.t - 40 * DAY).toISOString(), by: "cli_cancel" });
  const stop = lstatSync(stopRecordPath(f.stateDir, "old"));
  assert(stop.blocks * 512 > stop.size, "the fixture's stop file uses more space than its length");
  const dry = await run(f.ctx, 30, true);
  const real = await run(f.ctx);
  assert.deepEqual(real.jobs.map((j) => j.id), ["old"]);
  assert.equal(real.jobs[0]!.bytes, dry.jobs[0]!.bytes);
  assert.equal(real.bytes, dry.bytes);
  assert.equal(dry.jobs[0]!.bytes % 512, 0, "allocated blocks, not a logical length");
});

test("a host epoch that takes over during prune's final pane check keeps the whole job (D10)", async (t) => {
  const f = fixture(t);
  const job = f.add("takeover", { pane: true, host: "dead" });
  f.panes.delete(job.block_id!);
  writeStopIntent(f.stateDir, job.id, { requestedAt: new Date().toISOString(), by: "cli_cancel" });
  const hostDir = hostDirectory(f.stateDir, job.id);
  // Epoch 1's claim, as every protocol 3 host writes before logging.
  const first = { epoch: 1, pid: process.pid, startedAt: "Mon Jan  1 00:00:00 2001 UTC", socketPath: join(hostDir, "host.sock") };
  mkdirSync(join(hostDir, "epochs"), { recursive: true, mode: 0o700 });
  writeFileSync(join(hostDir, "epochs", "1.lease"), JSON.stringify({ ...first, claimedAt: new Date().toISOString(), protocolVersion: 3 }) + "\n");
  let calls = 0;
  const exists = f.rex.exists;
  f.rex.exists = async (block?: string) => {
    // The second check is removeJob's final one, under the pane lock. A replacement claims and publishes now.
    if (block === job.block_id && ++calls === 2) {
      const me = { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(hostDir, "host-e2.sock") };
      publishHostLease(hostDir, claimHostEpoch(hostDir, 2, me));
    }
    return exists(block);
  };
  const report = await run(f.ctx);
  assert.equal(calls, 2);
  assert.deepEqual(report.jobs, []);
  assert.match(report.kept.find((entry) => entry.id === job.id)?.reason ?? "", /host epoch 2 took over during prune/);
  assert.deepEqual(f.ids(), ["takeover"], "the row was deleted");
  assert(existsSync(job.job_dir), "the job folder was deleted");
  assert(existsSync(hostDir));
  assert(existsSync(stopRecordPath(f.stateDir, job.id)), "the stop record was deleted");
});

test("D10 re-review: a takeover can't publish between prune's final lease check and the job's removal", async (t) => {
  const f = fixture(t);
  const job = f.add("racing", { host: "dead" });
  writeStopIntent(f.stateDir, job.id, { requestedAt: new Date().toISOString(), by: "cli_cancel" });
  const hostDir = hostDirectory(f.stateDir, job.id);
  const takeover = racer(t, hostDir, 2);
  const realDelete = f.store.deleteIfUnchanged.bind(f.store);
  let raced = false;
  f.store.deleteIfUnchanged = (snapshot) => {
    if (!raced) {
      raced = true;
      // Epoch 2 tries to claim and publish now, after prune's final lease check.
      takeover.blocked();
      assert.equal(takeover.published(), false, "epoch 2 published between prune's lease check and its delete");
    }
    return realDelete(snapshot);
  };
  const report = await run(f.ctx);
  assert.equal(raced, true);
  assert.deepEqual(report.jobs.map((entry) => entry.id), [job.id]);
  // Prune finished the whole removal first: the takeover found no folder to claim, and left no live lease behind.
  const { code } = await takeover.result();
  assert.notEqual(code, 0, "epoch 2 took over a job prune had deleted");
  assert.deepEqual(f.ids(), []);
  assert.ok(!existsSync(job.job_dir) && !existsSync(hostDir) && !existsSync(stopRecordPath(f.stateDir, job.id)));
});


test("prune keeps waiting jobs, and a dead host's logged usage-limit wait, until the wait ends or continues", async (t) => {
  const f = fixture(t);
  const clock = f.ctx.clock as FakeClock;
  f.add("waiting-row", { status: "waiting", daysAgo: 90 });
  const failure = { class: "usage_limit", code: null, message: "out of turns", retryable: true };
  const waiting = (turn: number, seq: number) => JSON.stringify({
    type: "turn.waiting", turn, rootTurn: 1, reason: "usage_limit", resetAt: ago(clock, 89), attempt: 1,
    continuationId: `k${turn}`, failure, seq, at: ago(clock, 90),
  });
  const accepted = (turn: number, seq: number, by = "cli") => JSON.stringify({
    type: "turn.accepted", turn, commandId: `c${turn}`, by, seq, at: ago(clock, 90),
    ...(by === "retry" ? { rootTurn: 1, sourceTurn: turn - 1, continuationId: `k${turn - 1}` } : {}),
  });
  const write = (id: string, lines: string[]) => {
    const path = join(hostDirectory(f.stateDir, id), "events.jsonl");
    writeFileSync(path, readFileSync(path, "utf8") + lines.join("\n") + "\n");
  };
  // The row says done, but the dead host's log still has an open wait: a later host may restore it.
  const open = f.add("host-waiting", { status: "done", host: "dead", daysAgo: 90 });
  write(open.id, [accepted(1, 2), waiting(1, 3)]);
  // A wait that ended (a stop, or a refused wakeup) is finished.
  const stopped = f.add("host-wait-ended", { status: "waiting", host: "dead", daysAgo: 90 });
  write(stopped.id, [accepted(1, 2), waiting(1, 3), JSON.stringify({ ...ended(1), status: "interrupted", seq: 4, at: ago(clock, 89) })]);
  // A wait the host continued, whose continuation ended, is finished too.
  const continued = f.add("host-wait-continued", { status: "waiting", host: "dead", daysAgo: 90 });
  write(continued.id, [accepted(1, 2), waiting(1, 3), accepted(2, 4, "retry"), JSON.stringify({ ...ended(2), seq: 5, at: ago(clock, 89) })]);

  const report = await run(f.ctx);
  assert.deepEqual(report.jobs.map((j) => j.id).sort(), ["host-wait-continued", "host-wait-ended"]);
  const kept = Object.fromEntries(report.kept.map((k) => [k.id, [k.reason, k.status]]));
  assert.deepEqual(kept["waiting-row"], ["job is waiting", "waiting"]);
  assert.deepEqual(kept["host-waiting"], ["turn 1 is waiting to retry", "waiting"]);
  assert.deepEqual(f.ids(), ["host-waiting", "waiting-row"]);
  assert(existsSync(hostDirectory(f.stateDir, open.id)));
});

test("an orphan host folder whose only record is a pre-upgrade host's live epoch claim is never listed or removed (R1)", async (t) => {
  const f = fixture(t);
  const dir = hostDirectory(f.stateDir, "pre-upgrade");
  mkdirSync(join(dir, "epochs"), { recursive: true, mode: 0o700 });
  // A protocol-2 host has claimed epoch 1 (no protocol recorded) and published nothing else yet.
  writeFileSync(join(dir, "epochs", "1.lease"), JSON.stringify({
    epoch: 1, pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(dir, "host.sock"),
    claimedAt: new Date(f.rex.clock.t - 40 * DAY).toISOString(),
  }) + "\n");
  assert.equal(existsSync(join(dir, "lease.json")), false);
  assert.equal(existsSync(join(dir, "events.jsonl")), false);
  const dry = await prune(f.ctx, { olderThanMs: 7 * DAY, dryRun: true });
  assert.deepEqual(dry.orphan_hosts, [], "a dry run listed a live pre-upgrade host's folder");
  const real = await prune(f.ctx, { olderThanMs: 7 * DAY, dryRun: false });
  assert.deepEqual(real.orphan_hosts, [], "prune listed a live pre-upgrade host's folder");
  assert.equal(existsSync(join(dir, "epochs", "1.lease")), true, "prune removed a live pre-upgrade host's folder");
});

test("a pre-upgrade host's first epoch claim that appears during prune's final pane check keeps the whole job (R-01)", async (t) => {
  const f = fixture(t);
  const job = f.add("late-legacy", { status: "cancelled", pane: true, host: "dead" });
  f.panes.delete(job.block_id!);
  writeStopIntent(f.stateDir, job.id, { requestedAt: new Date().toISOString(), by: "cli_cancel" });
  const hostDir = hostDirectory(f.stateDir, job.id);
  // No host ever started here: no log, no lease, no claim. Prune's old default judged this as epoch 1.
  rmSync(join(hostDir, "events.jsonl"));
  let calls = 0;
  const exists = f.rex.exists;
  f.rex.exists = async (block?: string) => {
    // The second check is removeJob's final one. A protocol-2 host writes its immutable epoch-1 claim now.
    if (block === job.block_id && ++calls === 2) {
      mkdirSync(join(hostDir, "epochs"), { recursive: true, mode: 0o700 });
      writeFileSync(join(hostDir, "epochs", "1.lease"), JSON.stringify({
        epoch: 1, pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(hostDir, "host.sock"),
        claimedAt: new Date().toISOString(),
      }) + "\n");
    }
    return exists(block);
  };
  const report = await run(f.ctx);
  assert.equal(calls, 2);
  assert.deepEqual(report.jobs, []);
  assert.ok(report.kept.some((entry) => entry.id === job.id), "the job was not kept");
  assert.deepEqual(f.ids(), [job.id], "the row was deleted");
  assert(existsSync(job.job_dir), "the job folder was deleted");
  assert(existsSync(join(hostDir, "epochs", "1.lease")), "the live host's folder was deleted");
  assert(existsSync(stopRecordPath(f.stateDir, job.id)), "the stop record was deleted");
});

test("a current host's epoch-1 claim in the first pane check, published in the second, keeps the whole job (R-07)", async (t) => {
  const f = fixture(t);
  const job = f.add("late-claim", { status: "cancelled", pane: true, host: "dead" });
  f.panes.delete(job.block_id!);
  writeStopIntent(f.stateDir, job.id, { requestedAt: new Date().toISOString(), by: "cli_cancel" });
  const hostDir = hostDirectory(f.stateDir, job.id);
  rmSync(join(hostDir, "events.jsonl")); // No host has started here yet.
  const me = { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(hostDir, "host.sock") };
  let claim: ReturnType<typeof claimHostEpoch> | undefined;
  let calls = 0;
  const exists = f.rex.exists;
  f.rex.exists = async (block?: string) => {
    if (block === job.block_id) {
      calls++;
      // A protocol-3 host claims epoch 1 during the first check and publishes it during the second.
      if (calls === 1) claim = claimHostEpoch(hostDir, 1, me);
      if (calls === 2) publishHostLease(hostDir, claim!);
    }
    return exists(block);
  };
  const report = await run(f.ctx);
  // Prune now sees the live claim when it judges the job again, before the second check is reached;
  // if it were reached, the publication there is caught under the lease lock right before the delete.
  assert.ok(calls >= 1, "prune never checked the pane");
  assert.deepEqual(report.jobs, []);
  assert.match(report.kept.find((entry) => entry.id === job.id)?.reason ?? "", /host epoch 1 is still running/);
  assert.deepEqual(f.ids(), [job.id], "the row was deleted");
  assert(existsSync(job.job_dir), "the job folder was deleted");
  assert(existsSync(join(hostDir, "epochs", "1.lease")), "the live host's folder was deleted");
  assert(existsSync(stopRecordPath(f.stateDir, job.id)), "the stop record was deleted");
});

test("an orphan host folder whose only record is a live, unpublished protocol-3 claim is never listed or removed (R-07)", async (t) => {
  const f = fixture(t);
  const dir = hostDirectory(f.stateDir, "claiming");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  claimHostEpoch(dir, 1, { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(dir, "host.sock") });
  assert.equal(existsSync(join(dir, "lease.json")), false);
  const dry = await prune(f.ctx, { olderThanMs: 7 * DAY, dryRun: true });
  assert.deepEqual(dry.orphan_hosts, [], "a dry run listed a live claimant's folder");
  const real = await prune(f.ctx, { olderThanMs: 7 * DAY, dryRun: false });
  assert.deepEqual(real.orphan_hosts, [], "prune listed a live claimant's folder");
  assert.equal(existsSync(join(dir, "epochs", "1.lease")), true, "prune removed a live claimant's folder");
});

test("an orphan sweep holds the lease lock from its final checks through removal: a racing claimant never loses a published host (R-07)", async (t) => {
  const f = fixture(t);
  const { dir } = f.hostFolder("orphan-race", false);
  let takeover: ReturnType<typeof racer> | undefined;
  const list = f.store.list.bind(f.store);
  f.store.list = ((...args: Parameters<typeof list>) => {
    // The sweep's row check inside the lease lock: only now does a current host start, and try to
    // claim and publish epoch 2. It can't get the lock until the sweep is done (R-14).
    if (!takeover && new Error().stack!.includes("withLeaseLock")) {
      takeover = racer(t, dir, 2);
      takeover.blocked();
      assert.equal(takeover.published(), false, "epoch 2 published inside the orphan sweep's critical section");
    }
    return list(...args);
  }) as typeof f.store.list;
  const report = await run(f.ctx);
  assert.ok(takeover, "the sweep's final checks didn't run under the lease lock");
  assert.deepEqual(report.orphan_hosts.map((entry) => entry.id), ["orphan-race"]);
  // The claimant waited on the lock and then found no folder: nothing live was deleted.
  const { code } = await takeover.result();
  assert.notEqual(code, 0, "epoch 2 claimed a folder the sweep removed");
  assert.equal(takeover.published(), false);
  assert.equal(existsSync(dir), false);
});

test("an orphan folder whose pre-upgrade lease.lock has a live or missing owner is never listed or removed (R-07)", async (t) => {
  const f = fixture(t);
  const live = f.hostFolder("locked-live", false).dir;
  mkdirSync(join(live, "lease.lock"));
  writeFileSync(join(live, "lease.lock", "owner"), `${process.pid} token\n${processInfo(process.pid)!.startedAt}\n`);
  const ownerless = f.hostFolder("locked-ownerless", false).dir;
  mkdirSync(join(ownerless, "lease.lock"));
  const gone = f.hostFolder("locked-dead", false).dir;
  mkdirSync(join(gone, "lease.lock"));
  const doomed = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  await once(doomed, "spawn");
  const deadPid = doomed.pid!;
  doomed.kill("SIGKILL");
  await once(doomed, "exit");
  writeFileSync(join(gone, "lease.lock", "owner"), `${deadPid} token\n`);
  const dry = await run(f.ctx, 30, true);
  assert.deepEqual(dry.orphan_hosts.map((entry) => entry.id), ["locked-dead"]);
  const real = await run(f.ctx);
  assert.deepEqual(real.orphan_hosts.map((entry) => entry.id), ["locked-dead"]);
  assert(existsSync(join(live, "lease.lock", "owner")), "a live pre-upgrade lock holder's folder was removed");
  assert(existsSync(join(ownerless, "lease.lock")), "an ownerless pre-upgrade lock's folder was removed");
  assert.equal(existsSync(gone), false);
});

test("a pre-upgrade host that publishes while the orphan sweep removes its socket keeps its folder (R-07)", async (t) => {
  const f = fixture(t);
  const clock = f.ctx.clock as FakeClock;
  const sockDir = realpathSync(mkdtempSync("/tmp/rp-sock-"));
  t.after(() => rmSync(sockDir, { recursive: true, force: true }));
  const socket = join(sockDir, "s.sock");
  const server = createServer();
  server.listen(socket);
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const dir = hostDirectory(f.stateDir, "orphan-publish");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "socket-identity"), socketIdentity(socket)!);
  new EventLog(dir).append({ type: "host.started", protocolVersion: 3, pid: process.pid, startedAt: "Mon Jan  1 00:00:00 2001 UTC", socketPath: socket }, ago(clock, 40));
  // As the sweep unlinks the dead host's socket, a protocol-2 rex-pack (which doesn't take the
  // registry's lease lock) claims and publishes epoch 2: no protocol recorded, this live process.
  const realRm = fs.rmSync;
  let published = false;
  t.after(() => { fs.rmSync = realRm; syncBuiltinESMExports(); });
  fs.rmSync = ((path: fs.PathLike, ...rest: unknown[]) => {
    if (path === socket && !published) {
      published = true;
      const lease = JSON.stringify({
        epoch: 2, pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(dir, "host-e2.sock"), claimedAt: new Date().toISOString(),
      }) + "\n";
      mkdirSync(join(dir, "epochs"), { recursive: true });
      writeFileSync(join(dir, "epochs", "2.lease"), lease);
      writeFileSync(join(dir, "lease.json"), lease);
    }
    return (realRm as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.rmSync;
  syncBuiltinESMExports();
  const report = await run(f.ctx);
  assert.equal(published, true, "the sweep never removed the dead host's socket");
  assert.deepEqual(report.orphan_hosts, [], "the sweep removed a folder a pre-upgrade host published into");
  assert(existsSync(join(dir, "lease.json")));
});

test("an orphan with a dead published epoch 1 and a dead unpublished epoch-2 claim is listed and removed (R-12)", async (t) => {
  const f = fixture(t);
  const { dir } = f.hostFolder("dead-claim", false);
  const stale = "Mon Jan  1 00:00:00 2001 UTC";
  const lease = (epoch: number) => JSON.stringify({
    epoch, pid: process.pid, startedAt: stale, socketPath: join(dir, epoch === 1 ? "host.sock" : `host-e${epoch}.sock`),
    claimedAt: new Date(f.rex.clock.t - 40 * DAY).toISOString(), protocolVersion: 3,
  }) + "\n";
  mkdirSync(join(dir, "epochs"), { recursive: true });
  writeFileSync(join(dir, "epochs", "1.lease"), lease(1));
  writeFileSync(join(dir, "lease.json"), lease(1));
  writeFileSync(join(dir, "epochs", "2.lease"), lease(2));
  const dry = await run(f.ctx, 30, true);
  assert.deepEqual(dry.orphan_hosts.map((entry) => entry.id), ["dead-claim"]);
  const real = await run(f.ctx);
  assert.deepEqual(real.orphan_hosts.map((entry) => entry.id), ["dead-claim"], "real prune skipped what the dry run listed");
  assert.equal(existsSync(dir), false);
});
