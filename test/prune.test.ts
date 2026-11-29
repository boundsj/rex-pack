import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { main } from "../src/cli.ts";
import { socketIdentity } from "../src/host/control.ts";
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
  function hostFolder(id: string, alive: boolean, at = new Date(clock.t - 40 * DAY).toISOString()) {
    const dir = hostDirectory(stateDir, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "token"), "0".repeat(64));
    const startedAt = alive ? processInfo(process.pid)!.startedAt : "Mon Jan  1 00:00:00 2001";
    const log = new EventLog(dir);
    log.append({ type: "host.started", pid: process.pid, startedAt }, at);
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
      failure: null, origin_dir: null, branch: null, base_commit: null, ...options.worktree,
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

  const real = await run(f.ctx);
  assert.deepEqual(real.jobs, dry.jobs);
  assert.deepEqual(real.orphan_hosts, dry.orphan_hosts);
  assert.equal(real.bytes, dry.bytes);
  assert.deepEqual(f.ids(), ["new", "open"]);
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
  events.append({ type: "host.started", pid: process.pid, startedAt: "Mon Jan  1 00:00:00 2001" }, ago(clock, 300));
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
  e2.append({ type: "host.started", pid: process.pid, startedAt: "Mon Jan  1 00:00:00 2001" }, ago(clock, 300));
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
  events.append({ type: "host.started", pid: process.pid, startedAt: "Mon Jan  1 00:00:00 2001", socketPath: socket }, ago(clock, 40));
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
  store.deleteIf = () => { throw new Error("database is locked"); };
  store.delete = () => { throw new Error("database is locked"); };
  const report = await run(f.ctx);
  assert.deepEqual(report.jobs, []);
  assert.match(report.kept[0]!.reason, /could not delete the row: database is locked/);
  assert(existsSync(join(job.job_dir, "result.md")));
  assert(existsSync(hostDirectory(f.stateDir, job.id)));
});

test("review #6: folders left without a row are swept later, but not a launch in progress", async (t) => {
  const f = fixture(t);
  const clock = f.ctx.clock as FakeClock;
  const leftover = join(f.stateDir, "jobs", "leftover");
  mkdirSync(leftover);
  writeFileSync(join(leftover, "result.md"), "x");
  const then = new Date(clock.t - 40 * DAY);
  utimesSync(leftover, then, then);
  f.hostFolder("leftover", false);
  const launching = join(f.stateDir, "jobs", "launching-now");
  mkdirSync(launching);
  const nowish = new Date(clock.t);
  utimesSync(launching, nowish, nowish);
  const report = await run(f.ctx, 0);
  assert.deepEqual(report.orphan_jobs.map((o) => o.id), ["leftover"]);
  assert.deepEqual(report.orphan_hosts.map((o) => o.id), ["leftover"]);
  assert.equal(existsSync(leftover), false);
  assert(existsSync(launching));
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
