import assert from "node:assert/strict";
import { fork, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  claimHostEpoch, hostDirectory, hostLiveness, leaseLock, paneLockDirectory, processInfo, publishHostLease, withLeaseLock,
} from "../src/host/hoststate.ts";
import {
  hostLockKey, LOCK_REGISTRY_FILE, lockHooks, pendingReleaseCount, readLockClaim, takeLock, takeLockSync,
  tryTakeLockSync,
} from "../src/host/locks.ts";
import { backdateClaim, dropClaim, rawClaim, registryFile, seedClaim } from "./lock-registry.ts";
import type { ChildCommand, ChildEvent } from "./lock-child.ts";

const CHILD = fileURLToPath(new URL("./lock-child.ts", import.meta.url));

function stateRoot(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-locks-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Wait for `check` to return a value, polling, but never past `timeoutMs`. */
async function until<T>(check: () => T | undefined | false, what: string, timeoutMs = 15_000): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** A real process that is dead now (spawned, then killed and reaped), with its recorded identity. */
async function deadIdentity() {
  const doomed = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  await once(doomed, "spawn");
  const identity = { pid: doomed.pid!, startedAt: processInfo(doomed.pid!)!.startedAt };
  doomed.kill("SIGKILL");
  await once(doomed, "exit");
  assert.equal(hostLiveness(identity), "dead");
  return identity;
}

/**
 * Who held the lock when, by the system-wide monotonic clock the contenders stamp their events with.
 * A holder's interval runs from just after its claim committed to just before its delete began, a
 * subset of when it really held the lock, so two intervals that overlap prove two holders at once,
 * whatever order their messages arrived in. `active` counts entries minus confirmed releases.
 */
function holderLog() {
  const intervals: { who: string; enter: bigint; leave?: bigint }[] = [];
  const state = { active: 0, max: 0 };
  return {
    state,
    enter(who: string, at: string) {
      intervals.push({ who, enter: BigInt(at) });
      state.active += 1;
      state.max = Math.max(state.max, state.active);
    },
    leave(who: string, start: string) {
      const open = intervals.findLast((interval) => interval.who === who && interval.leave === undefined);
      if (open) open.leave = BigInt(start);
      state.active -= 1;
    },
    /** Call when every release the test asked for has been reported. */
    assertNoOverlap() {
      const end = (interval: { leave?: bigint }) => interval.leave ?? BigInt(Number.MAX_SAFE_INTEGER) * 1_000_000n;
      for (const [i, a] of intervals.entries()) {
        for (const b of intervals.slice(i + 1)) {
          assert.ok(!(a.enter < end(b) && b.enter < end(a)), `${a.who} and ${b.who} held the lock at once`);
        }
      }
    },
  };
}

/** A contender in its own process. Its events are queued, so the test can wait for the next of a kind. */
interface Contender {
  child: ChildProcess;
  pid: number;
  send(command: ChildCommand): void;
  next<E extends ChildEvent["ev"]>(ev: E, timeoutMs?: number): Promise<Extract<ChildEvent, { ev: E }>>;
  seen(ev: ChildEvent["ev"]): boolean;
}

async function contender(t: TestContext, holders: ReturnType<typeof holderLog>, name: string): Promise<Contender> {
  const child = fork(CHILD, [], { execArgv: ["--experimental-strip-types", "--no-warnings"], stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let stderr = "";
  child.stderr!.on("data", (data: Buffer) => { stderr += data.toString(); });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const queue: ChildEvent[] = [];
  const waiters: (() => void)[] = [];
  const all: ChildEvent["ev"][] = [];
  child.on("message", (event: ChildEvent) => {
    if (event.ev === "entered") holders.enter(name, event.at);
    if (event.ev === "released" && event.confirmed) holders.leave(name, event.start);
    all.push(event.ev);
    queue.push(event);
    for (const wake of waiters.splice(0)) wake();
  });
  const next = async <E extends ChildEvent["ev"]>(ev: E, timeoutMs = 20_000) => {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const error = queue.find((event) => event.ev === "error");
      if (error) throw new Error(`${name} failed: ${(error as { message: string }).message}`);
      const index = queue.findIndex((event) => event.ev === ev);
      if (index >= 0) return queue.splice(index, 1)[0] as Extract<ChildEvent, { ev: E }>;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${name} exited waiting for ${ev}: ${stderr}`);
      const left = deadline - performance.now();
      if (left <= 0) throw new Error(`${name} never reported ${ev}: ${stderr}`);
      await Promise.race([new Promise<void>((done) => waiters.push(done)), sleep(Math.min(left, 200))]);
    }
  };
  const ready = await next("ready");
  return { child, pid: ready.pid, send: (command) => child.send(command), next, seen: (ev) => all.includes(ev) };
}

async function release(c: Contender): Promise<void> {
  c.send({ op: "release" });
  const released = await c.next("released");
  assert.equal(released.confirmed, true, "the release was not confirmed");
}

test("two contenders that both found the same dead claim: only the first handoff wins, the other waits its turn (ticket regression)", async (t) => {
  const root = stateRoot(t);
  const lock = paneLockDirectory(root, "job");
  const holders = holderLog();

  // D takes the lock and dies holding it. Its process is reaped, so its PID is provably gone.
  const d = await contender(t, holders, "D");
  d.send({ op: "take", target: lock, mode: "async" });
  const dClaim = BigInt((await d.next("entered")).claimId);
  const exited = once(d.child, "exit");
  d.send({ op: "exit-holding" });
  await exited;
  holders.leave("D", String(process.hrtime.bigint())); // Out of the critical section by dying.
  backdateClaim(lock, 31_000);
  assert.equal(readLockClaim(lock)?.claimId, dClaim, "the dead claim is still the row");

  // A finds D stale and dead and stops right before its handoff transaction.
  const a = await contender(t, holders, "A");
  a.send({ op: "take", target: lock, mode: "async", pauseBeforeHandoff: true });
  assert.equal(BigInt((await a.next("handoff-pending")).claimId), dClaim, "A checked D's exact claim");

  // B, checking the same dead claim, takes it over and enters while A is paused.
  const b = await contender(t, holders, "B");
  b.send({ op: "take", target: lock, mode: "async" });
  const bHandoff = await b.next("handoff");
  assert.deepEqual([BigInt(bHandoff.claimId), bHandoff.won], [dClaim, true]);
  const bClaim = BigInt((await b.next("entered")).claimId);
  assert.notEqual(bClaim, dClaim);
  assert.equal(readLockClaim(lock)?.claimId, bClaim);

  // A goes on: its conditional delete of D's claim finds nothing, and B's claim is untouched.
  a.send({ op: "resume" });
  const aHandoff = await a.next("handoff");
  assert.deepEqual([BigInt(aHandoff.claimId), aHandoff.won], [dClaim, false], "A's delete of D's claim must miss");
  const current = readLockClaim(lock);
  assert.equal(current?.claimId, bClaim, "B's claim survived A's handoff attempt");
  assert.equal(current?.pid, b.pid);
  assert.equal(a.seen("entered"), false, "A entered while B held the lock");
  assert.deepEqual(holders.state, { active: 1, max: 1 });

  // Only once B releases does A get in, with a claim of its own.
  await release(b);
  const aClaim = BigInt((await a.next("entered")).claimId);
  assert.ok(aClaim !== bClaim && aClaim !== dClaim, "A's claim is new");
  assert.ok(aClaim > bClaim, "claim IDs only grow");
  assert.equal(readLockClaim(lock)?.pid, a.pid);
  await release(a);
  assert.equal(readLockClaim(lock), null);
  holders.assertNoOverlap();
});

test("a contender killed after its handoff's delete and before COMMIT leaves the dead claim intact and recoverable", async (t) => {
  const root = stateRoot(t);
  const lock = paneLockDirectory(root, "job");
  const dead = await deadIdentity();
  const dClaim = seedClaim(lock, { ...dead, ageMs: 31_000 });
  const holders = holderLog();
  const marker = join(root, "in-commit");
  const killed = await contender(t, holders, "K");
  killed.send({ op: "take", target: lock, mode: "sync", freezeBeforeCommit: marker });
  await until(() => existsSync(marker), "the contender to reach its COMMIT");
  const exited = once(killed.child, "exit");
  killed.child.kill("SIGKILL");
  await exited;
  // The next writer rolls the hot journal back: D's row is the one there, not the killed claim.
  const row = rawClaim(lock);
  assert.equal(row?.claimId, dClaim, "an uncommitted handoff survived its process's death");
  assert.equal(readLockClaim(lock)?.claimId, dClaim);
  assert.equal(killed.seen("entered"), false);
  // And D is still recoverable.
  const taken = tryTakeLockSync(lock);
  assert.ok(taken, "the dead claim could not be taken over after the killed handoff");
  assert.ok(taken.claimId > dClaim);
  taken();
});

test("a stale release after a handoff, and a repeated release, leave the successor's claim alone, even in the same process", async (t) => {
  const lock = join(stateRoot(t), "job.pane.lock");
  const first = takeLockSync(lock);
  // The first claim goes (as a takeover would remove it), and this same process takes the lock again.
  dropClaim(lock);
  assert.equal(first.held(), false);
  const second = takeLockSync(lock);
  assert.ok(second.claimId > first.claimId, "a same-PID reacquisition gets a new claim ID");
  assert.equal(first(), true, "a claim already gone counts as released");
  assert.equal(first(), true);
  assert.equal(readLockClaim(lock)?.claimId, second.claimId, "the stale release deleted the successor");
  assert.equal(second.held(), true);
  assert.equal(second(), true);
  assert.equal(second.held(), false);
  // A release repeated after someone else took the lock does nothing either.
  const third = await takeLock(lock);
  second();
  assert.equal(readLockClaim(lock)?.claimId, third.claimId);
  assert.ok(third.claimId > second.claimId, "claim IDs are never reused after a delete");
  third();
  assert.equal(readLockClaim(lock), null);
});

test("a replaced registry that restarts claim IDs never lets an old handle match or delete the new holder", (t) => {
  const root = stateRoot(t);
  const lock = join(root, "job.pane.lock");
  const old = takeLockSync(lock);
  rmSync(join(root, LOCK_REGISTRY_FILE));
  const successor = takeLockSync(lock);
  assert.equal(successor.claimId, old.claimId, "the new registry restarted its IDs (the case under test)");
  assert.equal(old.held(), false, "the old handle matched the successor's claim");
  assert.equal(old(), true);
  assert.equal(readLockClaim(lock)?.claimId, successor.claimId);
  assert.equal(successor.held(), true, "the old handle's release deleted the successor");
  successor();
});

test("claims that are not old and proven gone are never taken over", async (t) => {
  const lock = join(stateRoot(t), "job.pane.lock");
  const dead = await deadIdentity();
  const me = { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt };
  const cases: [string, () => bigint][] = [
    ["a live holder older than 30s", () => seedClaim(lock, { ...me, ageMs: 120_000 })],
    ["a live holder without a start time", () => seedClaim(lock, { pid: process.pid, ageMs: 120_000 })],
    ["a live holder whose start time is malformed", () => seedClaim(lock, { pid: process.pid, startedAt: "malformed UTC", ageMs: 120_000 })],
    ["a live holder whose recorded UTC start time differs", () => seedClaim(lock, { pid: process.pid, startedAt: "Mon Jan  1 00:00:00 2001 UTC", ageMs: 120_000 })],
    ["a live holder with an untagged start time", () => seedClaim(lock, { pid: process.pid, startedAt: "Mon Jan  1 00:00:00 2001", ageMs: 120_000 })],
    ["a dead holder younger than 30s", () => seedClaim(lock, { ...dead, ageMs: 20_000 })],
  ];
  for (const [what, seed] of cases) {
    const claim = seed();
    assert.equal(tryTakeLockSync(lock), null, what);
    assert.throws(() => takeLockSync(lock, { staleMs: 30_000, timeoutMs: 150 }), /could not take the lock/, what);
    assert.equal(readLockClaim(lock)?.claimId, claim, `${what}: the claim was replaced`);
  }

  // Rows no rex-pack wrote: a PID that is not a usable 32-bit integer, or an unreadable acquisition time.
  const db = new DatabaseSync(registryFile(lock));
  t.after(() => db.close());
  const odd: [string, unknown, unknown][] = [
    ["a PID that is text", "not-a-pid", Date.now() - 120_000],
    ["a PID past 32 bits", 2n ** 31n, Date.now() - 120_000],
    ["a PID past the safe integer range", 2n ** 62n, Date.now() - 120_000],
    ["an acquisition time that is text", dead.pid, "long ago"],
  ];
  for (const [what, pid, acquiredAt] of odd) {
    db.prepare("DELETE FROM claims").run();
    db.prepare("INSERT INTO claims (lock_key, pid, started_at, acquired_at, token) VALUES ('job.pane.lock', ?, NULL, ?, 'odd')")
      .run(pid as never, acquiredAt as never);
    const before = readLockClaim(lock);
    assert.equal(tryTakeLockSync(lock), null, what);
    assert.deepEqual(readLockClaim(lock), before, `${what}: the claim was replaced`);
  }
  // A PID of 0 or below can't be recorded at all.
  assert.throws(() => db.prepare("INSERT INTO claims (lock_key, pid, acquired_at, token) VALUES ('other', 0, 0, 'x')").run());

  // The control: an old claim whose PID is gone is taken over, whatever its start time says.
  db.prepare("DELETE FROM claims").run();
  seedClaim(lock, { pid: dead.pid, startedAt: "malformed UTC", ageMs: 31_000 });
  const taken = tryTakeLockSync(lock);
  assert.ok(taken, "an old claim whose PID is gone must be recoverable");
  taken();
});

test("a shared reader holding the registry: the keyboard's try returns at once and waiting takers keep their deadlines", async (t) => {
  const lock = join(stateRoot(t), "job.pane.lock");
  const dead = await deadIdentity();
  seedClaim(lock, { ...dead, ageMs: 31_000 });
  // A reader in a rollback-journal database blocks every COMMIT until it ends.
  const reader = new DatabaseSync(registryFile(lock));
  t.after(() => { if (reader.isTransaction) reader.exec("ROLLBACK"); reader.close(); });
  reader.exec("BEGIN");
  reader.prepare("SELECT * FROM claims").all();

  let started = performance.now();
  assert.equal(tryTakeLockSync(lock), null, "the takeover went through under a reader");
  assert.ok(performance.now() - started < 250, `the nonblocking try took ${performance.now() - started} ms`);

  started = performance.now();
  assert.throws(() => takeLockSync(lock, { timeoutMs: 300 }), /could not take the lock/);
  const sync = performance.now() - started;
  assert.ok(sync >= 290 && sync < 1_500, `takeLockSync ran ${sync} ms on a 300 ms budget`);

  started = performance.now();
  await assert.rejects(takeLock(lock, { timeoutMs: 300 }), /could not take the pane lock/);
  const async = performance.now() - started;
  assert.ok(async >= 290 && async < 1_500, `takeLock ran ${async} ms on a 300 ms budget`);

  reader.exec("COMMIT");
  const taken = tryTakeLockSync(lock);
  assert.ok(taken, "the takeover failed once the reader was gone");
  taken();
});

test("sync and async takers in different processes exclude each other; unrelated keys go ahead", async (t) => {
  const root = stateRoot(t);
  const lock = paneLockDirectory(root, "job");
  const other = paneLockDirectory(root, "other-job");
  const holders = holderLog();

  // A synchronous holder in another process: this process's async taker waits, the other key doesn't.
  const sync = await contender(t, holders, "sync");
  sync.send({ op: "take", target: lock, mode: "sync" });
  await sync.next("entered");
  let waited: Awaited<ReturnType<typeof takeLock>> | undefined;
  const waiting = takeLock(lock).then((taken) => { waited = taken; return taken; });
  const unrelated = await takeLock(other);
  assert.equal(readLockClaim(other)?.claimId, unrelated.claimId);
  unrelated();
  await sleep(300);
  assert.equal(waited, undefined, "the async taker entered while the sync holder held the lock");
  await release(sync);
  const mine = await waiting;
  assert.equal(readLockClaim(lock)?.claimId, mine.claimId);

  // Now this process holds it: a synchronous taker elsewhere waits until it releases.
  const blocked = await contender(t, holders, "blocked");
  blocked.send({ op: "take", target: lock, mode: "sync" });
  await sleep(300);
  assert.equal(blocked.seen("entered"), false, "the sync taker entered while the async holder held the lock");
  mine();
  await blocked.next("entered");
  await release(blocked);
  assert.equal(readLockClaim(lock), null);
  holders.assertNoOverlap();
});

test("keyboard submission's single try and CLI takeLock exclude each other in both directions", async (t) => {
  // acceptFromPane is tryTakeLockSync(paneLockDirectory(stateDir, jobId)); CLI sends use takeLock on the same lock.
  const root = stateRoot(t);
  const lock = paneLockDirectory(root, "job");
  const holders = holderLog();

  // A CLI command in another process holds the pane lock: the keyboard's try is refused.
  const cli = await contender(t, holders, "cli");
  cli.send({ op: "take", target: lock, mode: "async" });
  const cliClaim = BigInt((await cli.next("entered")).claimId);
  assert.equal(tryTakeLockSync(lock), null, "keyboard input went through while a CLI send held the pane");
  assert.equal(readLockClaim(lock)?.claimId, cliClaim, "the refused keyboard try touched the CLI's claim");
  await release(cli);

  // The keyboard holds it: a CLI command waits for it, and a keyboard try elsewhere is refused.
  const keyboard = tryTakeLockSync(lock);
  assert.ok(keyboard);
  const waiter = await contender(t, holders, "waiter");
  waiter.send({ op: "take", target: lock, mode: "async" });
  const tryer = await contender(t, holders, "tryer");
  tryer.send({ op: "take", target: lock, mode: "try" });
  await tryer.next("busy");
  await sleep(300);
  assert.equal(waiter.seen("entered"), false, "a CLI send went through while keyboard input held the pane");
  keyboard();
  await waiter.next("entered");
  await release(waiter);
  holders.assertNoOverlap();
});

test("a release that meets a busy registry never throws; the same running process retries it and can take the key again", async (t) => {
  const lock = paneLockDirectory(stateRoot(t), "job");
  const holders = holderLog();
  const caller = await contender(t, holders, "caller");
  caller.send({ op: "take", target: lock, mode: "async" });
  const first = BigInt((await caller.next("entered")).claimId);

  // A shared reader holds the registry across the release: the delete can't commit.
  const reader = new DatabaseSync(registryFile(lock));
  t.after(() => { if (reader.isTransaction) reader.exec("ROLLBACK"); reader.close(); });
  reader.exec("BEGIN");
  reader.prepare("SELECT * FROM claims").all();
  caller.send({ op: "release" });
  const released = await caller.next("released");
  assert.equal(released.confirmed, false, "a release under a reader was reported done");
  caller.send({ op: "pending" });
  assert.equal((await caller.next("pending")).count, 1, "the failed release was not queued");
  assert.equal(rawClaim(lock)?.claimId, first, "the claim should still be there while the reader holds");

  // The contention clears. Without any further call, the caller's background retry deletes the claim.
  reader.exec("COMMIT");
  await until(() => readLockClaim(lock) === null, "the queued release to drain");
  caller.send({ op: "pending" });
  assert.equal((await caller.next("pending")).count, 0);
  // And the same process takes the key again.
  caller.send({ op: "take", target: lock, mode: "async" });
  assert.ok(BigInt((await caller.next("entered")).claimId) > first);
  await release(caller);
});

test("a release under contention in this process: false, queued, retried by the next direct call", (t) => {
  const lock = join(stateRoot(t), "job.pane.lock");
  const taken = takeLockSync(lock);
  const reader = new DatabaseSync(registryFile(lock));
  t.after(() => { if (reader.isTransaction) reader.exec("ROLLBACK"); reader.close(); });
  reader.exec("BEGIN");
  reader.prepare("SELECT * FROM claims").all();
  assert.equal(taken(), false);
  assert.equal(taken.held(), false, "a handle being released is not held");
  assert.equal(pendingReleaseCount(), 1);
  reader.exec("COMMIT");
  assert.equal(taken(), true);
  assert.equal(pendingReleaseCount(), 0);
  assert.equal(readLockClaim(lock), null);
});

test("a COMMIT whose outcome is unknown: our row is cleaned up by its exact claim and token, never a successor's", (t) => {
  const lock = join(stateRoot(t), "job.pane.lock");
  t.after(() => { lockHooks.afterCommit = undefined; });
  // The commit landed but reported an error: the cleanup removes our row, and nothing is granted.
  lockHooks.afterCommit = () => { lockHooks.afterCommit = undefined; throw new Error("commit outcome unknown"); };
  assert.throws(() => takeLockSync(lock), /commit outcome unknown/);
  assert.equal(readLockClaim(lock), null, "an uncertain claim was left behind");

  // Between our commit and the cleanup, the registry changed hands: our row is gone and a successor
  // holds the same claim ID with its own token. The cleanup must leave it alone.
  lockHooks.afterCommit = (_kind, claimId) => {
    lockHooks.afterCommit = undefined;
    const db = new DatabaseSync(registryFile(lock));
    try {
      db.prepare("DELETE FROM claims WHERE lock_key = 'job.pane.lock'").run();
      db.prepare("INSERT INTO claims (claim_id, lock_key, pid, acquired_at, token) VALUES (?, 'job.pane.lock', ?, ?, 'successor')")
        .run(claimId, process.pid, Date.now());
    } finally {
      db.close();
    }
    throw new Error("commit outcome unknown");
  };
  assert.throws(() => takeLockSync(lock), /commit outcome unknown/);
  const successor = rawClaim(lock);
  assert.equal(successor?.token, "successor", "the token-bound cleanup deleted the successor");
  assert.equal(pendingReleaseCount(), 0);
});

test("withLeaseLock: reentrant in one process; its row lives outside the host folder", (t) => {
  const stateDir = stateRoot(t);
  const hostDir = hostDirectory(stateDir, "job");
  mkdirSync(hostDir, { recursive: true });
  assert.deepEqual(leaseLock(hostDir), { registry: stateDir, name: join("hosts", "job", "lease.lock") });
  const value = withLeaseLock(hostDir, () => {
    const outer = readLockClaim(leaseLock(hostDir));
    assert.equal(outer?.pid, process.pid);
    return withLeaseLock(hostDir, () => {
      assert.deepEqual(readLockClaim(leaseLock(hostDir)), outer, "the inner call took a second claim");
      return 42;
    });
  });
  assert.equal(value, 42);
  assert.equal(readLockClaim(leaseLock(hostDir)), null);
  // The registry is the state folder's; nothing lock-related is in the host folder.
  const me = { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(hostDir, "host.sock") };
  publishHostLease(hostDir, claimHostEpoch(hostDir, 1, me));
  assert.ok(existsSync(join(stateDir, LOCK_REGISTRY_FILE)));
  assert.equal(statSync(join(stateDir, LOCK_REGISTRY_FILE)).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(hostDir).filter((name) => /lock|sqlite/.test(name)), []);
  // The auto-resume lock shares the state folder's registry too.
  assert.equal(hostLockKey(hostDir, "auto-resumes.lock").registry, stateDir);
});

test("withLeaseLock: a missing host folder is ENOENT, a file in its place ENOTDIR, and neither leaves a claim or runs work", (t) => {
  const stateDir = stateRoot(t);
  const missing = hostDirectory(stateDir, "never-made");
  assert.throws(() => withLeaseLock(missing, () => assert.fail("work ran without its host folder")), { code: "ENOENT" });
  assert.equal(readLockClaim(leaseLock(missing)), null);
  const file = hostDirectory(stateDir, "a-file");
  mkdirSync(join(stateDir, "hosts"), { recursive: true });
  writeFileSync(file, "not a folder");
  assert.throws(() => withLeaseLock(file, () => assert.fail("work ran on a file")), { code: "ENOTDIR" });
  assert.equal(readLockClaim(leaseLock(file)), null, "the refused call left its claim behind");
});

test("withLeaseLock: a host folder pruned while a caller waits makes it throw ENOENT, and nothing recreates it", async (t) => {
  const stateDir = stateRoot(t);
  const hostDir = hostDirectory(stateDir, "job");
  mkdirSync(hostDir, { recursive: true });
  const holding = join(stateDir, "pruning");
  const go = join(stateDir, "go");
  // A prune in another process holds the lease lock until told to go on, then removes the host
  // folder and releases. Every wait on either side is bounded.
  const script = `
    const { withLeaseLock } = await import(${JSON.stringify(new URL("../src/host/hoststate.ts", import.meta.url).href)});
    const { existsSync, rmSync, writeFileSync } = await import("node:fs");
    const pause = new Int32Array(new SharedArrayBuffer(4));
    withLeaseLock(${JSON.stringify(hostDir)}, () => {
      writeFileSync(${JSON.stringify(holding)}, "");
      const deadline = performance.now() + 15000;
      while (!existsSync(${JSON.stringify(go)})) {
        if (performance.now() > deadline) process.exit(3);
        Atomics.wait(pause, 0, 0, 5);
      }
      rmSync(${JSON.stringify(hostDir)}, { recursive: true, force: true });
    });`;
  const pruner = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], { stdio: "inherit" });
  t.after(() => { if (pruner.exitCode === null) pruner.kill("SIGKILL"); });
  const exited = once(pruner, "exit");
  await until(() => existsSync(holding), "the pruner to hold the lease lock");
  const prunerClaim = readLockClaim(leaseLock(hostDir));
  assert.equal(prunerClaim?.pid, pruner.pid, "the pruner's claim is the lease lock's row");
  // The waiter says go only from inside its own wait, once it has seen the pruner's exact claim:
  // the prune can't finish before this claimant is queued behind it.
  let acknowledged = false;
  t.after(() => { lockHooks.observedHolder = undefined; });
  lockHooks.observedHolder = (claim) => {
    if (acknowledged || claim.claimId !== prunerClaim!.claimId || claim.pid !== pruner.pid) return;
    acknowledged = true;
    writeFileSync(go, "");
  };
  // This claimant queues behind the prune (blocking: the lease lock is synchronous) and finds the folder gone.
  assert.throws(
    () => claimHostEpoch(hostDir, 1, { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(hostDir, "host.sock") }),
    { code: "ENOENT" },
  );
  lockHooks.observedHolder = undefined;
  assert.equal(acknowledged, true, "the claimant never observed the pruner's claim before the prune went on");
  assert.equal(existsSync(hostDir), false, "a queued claimant recreated the pruned host folder");
  assert.equal(readLockClaim(leaseLock(hostDir)), null);
  assert.deepEqual(await exited, [0, null]);
});

test("inspection never creates or changes the registry, and refuses a registry that isn't a regular file", (t) => {
  const root = stateRoot(t);
  const lock = join(root, "job.pane.lock");
  assert.equal(readLockClaim(lock), null);
  assert.equal(existsSync(join(root, LOCK_REGISTRY_FILE)), false, "a read created the registry");
  // An empty file stays empty: no schema is written by a read.
  writeFileSync(join(root, LOCK_REGISTRY_FILE), "", { mode: 0o600 });
  assert.equal(readLockClaim(lock), null);
  assert.equal(statSync(join(root, LOCK_REGISTRY_FILE)).size, 0, "a read initialized the registry");
  // A symlink in its place is refused by every path, and a write never follows it.
  rmSync(join(root, LOCK_REGISTRY_FILE));
  const elsewhere = join(root, "elsewhere.sqlite");
  writeFileSync(elsewhere, "", { mode: 0o600 });
  symlinkSync(elsewhere, join(root, LOCK_REGISTRY_FILE));
  assert.throws(() => readLockClaim(lock), /not a regular file/);
  assert.throws(() => takeLockSync(lock), /not a regular file/);
  assert.equal(statSync(elsewhere).size, 0, "the symlink was followed");
  // A registry others can write to is refused for taking.
  rmSync(join(root, LOCK_REGISTRY_FILE));
  writeFileSync(join(root, LOCK_REGISTRY_FILE), "", { mode: 0o666 });
  chmodSync(join(root, LOCK_REGISTRY_FILE), 0o666);
  assert.throws(() => takeLockSync(lock), /not private/);
});


test("a handoff paused across a registry replacement never deletes the new registry's holder of the same claim ID (R5a)", async (t) => {
  const root = stateRoot(t);
  const lock = paneLockDirectory(root, "job");
  const holders = holderLog();

  // D takes claim 1 in a fresh registry and dies holding it.
  const d = await contender(t, holders, "D");
  d.send({ op: "take", target: lock, mode: "async" });
  const dClaim = BigInt((await d.next("entered")).claimId);
  const exited = once(d.child, "exit");
  d.send({ op: "exit-holding" });
  await exited;
  holders.leave("D", String(process.hrtime.bigint()));
  backdateClaim(lock, 31_000);

  // A proves D's claim stale and dead, then pauses before its handoff.
  const a = await contender(t, holders, "A");
  a.send({ op: "take", target: lock, mode: "async", pauseBeforeHandoff: true });
  assert.equal(BigInt((await a.next("handoff-pending")).claimId), dClaim);

  // The registry is replaced. B takes the lock in the new one and gets the same claim ID.
  rmSync(join(root, LOCK_REGISTRY_FILE));
  const b = await contender(t, holders, "B");
  b.send({ op: "take", target: lock, mode: "async" });
  const bClaim = BigInt((await b.next("entered")).claimId);
  assert.equal(bClaim, dClaim, "the new registry restarted its IDs (the case under test)");

  // A's handoff matches D's claim ID but not its token: it deletes nothing.
  a.send({ op: "resume" });
  const aHandoff = await a.next("handoff");
  assert.deepEqual([BigInt(aHandoff.claimId), aHandoff.won], [dClaim, false], "A's handoff deleted B's row");
  assert.equal(readLockClaim(lock)?.pid, b.pid, "B's claim did not survive A's handoff");
  await sleep(200);
  assert.equal(a.seen("entered"), false, "A entered while B held the lock");
  assert.equal(readLockClaim(lock)?.pid, b.pid);

  // A gets in only after B releases.
  await release(b);
  await a.next("entered");
  assert.equal(readLockClaim(lock)?.pid, a.pid);
  await release(a);
  holders.assertNoOverlap();
});

test("a registry its group or others can write is never trusted: held() is false, release leaves it alone, reads refuse (R5b)", (t) => {
  const root = stateRoot(t);
  const lock = join(root, "job.pane.lock");
  const file = join(root, LOCK_REGISTRY_FILE);
  const taken = takeLockSync(lock);
  for (const mode of [0o666, 0o620, 0o602]) {
    chmodSync(file, mode);
    assert.equal(taken.held(), false, `held() trusted a registry with mode ${mode.toString(8)}`);
    assert.throws(() => readLockClaim(lock), /not private/);
    assert.equal(taken(), false, "a release trusted a registry others can write");
    assert.equal(pendingReleaseCount(), 1, "the untrusted release was not kept owed");
    chmodSync(file, 0o600);
    assert.equal(rawClaim(lock)?.claimId, taken.claimId, "a release changed a registry others could write");
  }
  // Private again: the owed release goes through.
  assert.equal(taken(), true);
  assert.equal(pendingReleaseCount(), 0);
  assert.equal(readLockClaim(lock), null);
});

test("withLeaseLock and the auto-resume lock: every spelling of a host folder is one key, one registry, one reentrancy (R7)", async (t) => {
  const stateDir = stateRoot(t);
  const hostDir = hostDirectory(stateDir, "job");
  mkdirSync(hostDir, { recursive: true });
  const dotted = `${hostDir}/.`;
  const alias = join(stateDir, "alias");
  symlinkSync(stateDir, alias);
  const expected = { registry: stateDir, name: join("hosts", "job", "lease.lock") };
  for (const spelling of [dotted, `${hostDir}/`, join(alias, "hosts", "job"), `${join(stateDir, "hosts", "..", "hosts", "job")}`]) {
    assert.deepEqual(leaseLock(spelling), expected, spelling);
    assert.deepEqual(hostLockKey(spelling, "auto-resumes.lock"), { registry: stateDir, name: join("hosts", "job", "auto-resumes.lock") }, spelling);
  }

  // Reentrant across spellings in one process: the inner call takes no claim of its own.
  withLeaseLock(hostDir, () => {
    const outer = readLockClaim(leaseLock(hostDir));
    assert.equal(outer?.pid, process.pid);
    withLeaseLock(dotted, () => assert.deepEqual(readLockClaim(leaseLock(dotted)), outer, "the dotted spelling took a second claim"));
  });
  assert.equal(readLockClaim(leaseLock(hostDir)), null);

  // Exclusive across processes: another process keys the dotted spelling itself.
  const holders = holderLog();
  const other = await contender(t, holders, "other");
  other.send({ op: "take", target: dotted, hostLock: "lease.lock", mode: "sync" });
  await other.next("entered");
  assert.equal(tryTakeLockSync(leaseLock(hostDir)), null, "the plain spelling was taken while the dotted one was held");
  await release(other);
  const auto = await contender(t, holders, "auto");
  auto.send({ op: "take", target: dotted, hostLock: "auto-resumes.lock", mode: "sync" });
  await auto.next("entered");
  assert.equal(tryTakeLockSync(hostLockKey(hostDir, "auto-resumes.lock")), null);
  await release(auto);

  // Nothing lock-related was ever made in the host folder.
  assert.deepEqual(readdirSync(hostDir).filter((name) => /lock|sqlite/.test(name)), []);
  assert.equal(existsSync(join(hostDir, LOCK_REGISTRY_FILE)), false);
});

test("an expired waiter never enters, even when the key frees up after its deadline (R3)", async (t) => {
  const root = stateRoot(t);
  const lock = join(root, "job.pane.lock");
  const block = (ms: number) => { const until = performance.now() + ms; while (performance.now() < until) { /* busy */ } };

  // A live holder keeps the key past the waiter's 60 ms. The waiter's next wakeup comes after the
  // deadline, when the key is free: it must throw, not enter.
  const holder = takeLockSync(lock);
  let entered = false;
  const waiting = takeLock(lock, { timeoutMs: 60 }).then((taken) => { entered = true; taken(); });
  block(150); // Event-loop delay: the waiter's timer can't run until after its deadline.
  assert.equal(holder(), true);
  await assert.rejects(waiting, /could not take the pane lock/);
  assert.equal(entered, false, "a waiter entered after its deadline");
  assert.equal(readLockClaim(lock), null);

  // A shared reader blocks a dead claim's takeover and goes away only after the deadline.
  const dead = await deadIdentity();
  const seeded = seedClaim(lock, { ...dead, ageMs: 31_000 });
  const reader = new DatabaseSync(registryFile(lock));
  t.after(() => { if (reader.isTransaction) reader.exec("ROLLBACK"); reader.close(); });
  reader.exec("BEGIN");
  reader.prepare("SELECT * FROM claims").all();
  entered = false;
  const behindReader = takeLock(lock, { timeoutMs: 60 }).then((taken) => { entered = true; taken(); });
  block(150);
  reader.exec("COMMIT");
  await assert.rejects(behindReader, /could not take the pane lock/);
  assert.equal(entered, false, "a waiter took over after its deadline");
  assert.equal(readLockClaim(lock)?.claimId, seeded, "the expired waiter replaced the dead claim");

  // The synchronous taker spends its budget once, not once per SQLite statement.
  reader.exec("BEGIN");
  reader.prepare("SELECT * FROM claims").all();
  const started = performance.now();
  assert.throws(() => takeLockSync(lock, { timeoutMs: 100 }), /could not take the lock/);
  const spent = performance.now() - started;
  assert.ok(spent >= 95 && spent < 190, `takeLockSync spent ${spent} ms on a 100 ms budget`);
  reader.exec("COMMIT");
  assert.equal(readLockClaim(lock)?.claimId, seeded);
});

test("a close that throws never escapes a release, never masks the caller's error, and never strands a committed claim (R4)", async (t) => {
  const stateDir = stateRoot(t);
  const lock = join(stateDir, "job.pane.lock");
  const hostDir = hostDirectory(stateDir, "job");
  mkdirSync(hostDir, { recursive: true });
  const proto = DatabaseSync.prototype;
  const real = proto.close;
  t.after(() => { proto.close = real; });
  let faults = 0;
  const faulty = function (this: DatabaseSync) {
    real.call(this);
    faults += 1;
    throw new Error("close fault");
  };

  // Acquire: the claim committed, so a handle comes back however the close went.
  proto.close = faulty;
  const sync = takeLockSync(lock);
  const async = await takeLock(join(stateDir, "other.pane.lock"));
  assert.equal(sync.held(), true);
  assert.equal(async.held(), true);
  // Release: no throw, and the claim is gone.
  assert.equal(sync(), true);
  assert.equal(async(), true);
  // The caller's own error is the one it sees.
  assert.throws(() => withLeaseLock(hostDir, () => { throw new Error("the caller's work failed"); }), /the caller's work failed/);
  proto.close = real;
  assert.ok(faults > 0, "the close fault never ran");
  assert.equal(readLockClaim(lock), null, "a claim was stranded");
  assert.equal(readLockClaim(join(stateDir, "other.pane.lock")), null);
  assert.equal(readLockClaim(leaseLock(hostDir)), null, "the lease lock was stranded");
  assert.equal(pendingReleaseCount(), 0);
});

test("an owed release under persistent contention backs off to a 2s cap and keeps retrying there until it drains (R4, F8)", (t) => {
  const lock = join(stateRoot(t), "job.pane.lock");
  const elsewhere = join(stateRoot(t), "elsewhere.pane.lock");
  assert.equal(pendingReleaseCount(), 0);
  const taken = takeLockSync(lock);
  const reader = new DatabaseSync(registryFile(lock));
  t.after(() => { if (reader.isTransaction) reader.exec("ROLLBACK"); reader.close(); });
  reader.exec("BEGIN");
  reader.prepare("SELECT * FROM claims").all();

  const delays: number[] = [];
  t.after(() => { lockHooks.retryScheduled = undefined; });
  lockHooks.retryScheduled = (delay) => { delays.push(delay); };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.equal(taken(), false);
  assert.deepEqual(delays, [50]);

  // Well past the 40 rounds an earlier version stopped at: the reader still blocks the delete.
  for (let round = 1; round <= 60; round++) {
    const before = delays.length;
    t.mock.timers.tick(delays.at(-1)!);
    // Lock operations drain the queue too; a still-contended item must not restart the backoff.
    if (round === 3) tryTakeLockSync(elsewhere)?.();
    assert.equal(delays.length, before + 1, `round ${round}: no retry was scheduled while a release is owed`);
  }
  assert.deepEqual(delays.slice(0, 7), [50, 100, 200, 400, 800, 1600, 2000]);
  for (let i = 1; i < delays.length; i++) assert.ok(delays[i]! >= delays[i - 1]!, `round ${i} backed off less: ${delays.join(",")}`);
  assert.ok(delays.length > 40, `only ${delays.length} rounds ran`);
  assert.deepEqual(new Set(delays.slice(6)), new Set([2_000]), "retries past the cap aren't every 2s");
  assert.equal(pendingReleaseCount(), 1, "the owed release was dropped");

  // The reader commits: the next background retry (not a direct call) deletes the claim, and the
  // schedule stops once nothing is owed.
  reader.exec("COMMIT");
  const scheduled = delays.length;
  t.mock.timers.tick(2_000);
  assert.equal(pendingReleaseCount(), 0, "the background retry didn't drain the owed release");
  assert.equal(readLockClaim(lock), null);
  assert.equal(delays.length, scheduled, "a retry was scheduled with nothing owed");
  t.mock.timers.tick(10_000);
  assert.equal(delays.length, scheduled);
  assert.equal(taken(), true);
});

test("a cold caller whose first start-time read outlasts its deadline never enters, even once the key is free (R3)", async (t) => {
  const root = stateRoot(t);
  const lock = join(root, "job.pane.lock");
  const holders = holderLog();
  for (const mode of ["async", "sync"] as const) {
    const holder = takeLockSync(lock);
    const marker = join(root, `cold-${mode}`);
    // A fresh process: its first lock call reads its start time, which the hook stretches to 200 ms.
    const cold = await contender(t, holders, `cold-${mode}`);
    cold.send({ op: "take", target: lock, mode, timeoutMs: 50, coldStart: { marker, delayMs: 200 } });
    await until(() => existsSync(marker), "the cold caller to start reading its start time");
    // The key is freed while the caller is still inside that read, before its 50 ms run out.
    assert.equal(holder(), true);
    await assert.rejects(cold.next("entered"), /could not take the (pane )?lock/, `${mode}: a cold caller entered after its deadline`);
    assert.equal(cold.seen("entered"), false);
    assert.equal(readLockClaim(lock), null, `${mode}: the expired caller left a claim`);
  }
});

test("a claim with a damaged token is kept like a live one: the waiter backs off to its deadline instead of spinning", async (t) => {
  const lock = join(stateRoot(t), "job.pane.lock");
  const dead = await deadIdentity();
  seedClaim(lock, { ...dead, ageMs: 31_000 });
  const db = new DatabaseSync(registryFile(lock));
  t.after(() => db.close());
  let looks = 0;
  let handoffs = 0;
  t.after(() => { lockHooks.observedHolder = undefined; lockHooks.afterHandoff = undefined; });
  lockHooks.observedHolder = () => { looks += 1; };
  lockHooks.afterHandoff = () => { handoffs += 1; };
  for (const [what, token] of [["a BLOB token", new Uint8Array([0, 1, 2])], ["an empty token", ""]] as const) {
    db.prepare("UPDATE claims SET token = ? WHERE lock_key = 'job.pane.lock'").run(token);
    const before = rawClaim(lock);
    looks = 0;
    let started = performance.now();
    assert.throws(() => takeLockSync(lock, { timeoutMs: 200 }), /could not take the lock/, what);
    let spent = performance.now() - started;
    assert.ok(spent >= 195 && spent < 600, `${what}: takeLockSync spent ${spent} ms on a 200 ms budget`);
    // Backing off 1, 2, 4, then 5 ms between tries: about 40 looks in 200 ms. A spin makes thousands.
    assert.ok(looks > 0 && looks < 120, `${what}: takeLockSync looked ${looks} times in 200 ms`);
    looks = 0;
    started = performance.now();
    await assert.rejects(takeLock(lock, { timeoutMs: 200 }), /could not take the pane lock/, what);
    spent = performance.now() - started;
    assert.ok(spent >= 195 && spent < 600, `${what}: takeLock spent ${spent} ms on a 200 ms budget`);
    assert.ok(looks > 0 && looks < 60, `${what}: takeLock looked ${looks} times in 200 ms`);
    assert.equal(tryTakeLockSync(lock), null, what);
    assert.equal(handoffs, 0, `${what}: a handoff was tried on a row that can't be matched exactly`);
    assert.deepEqual(rawClaim(lock), before, `${what}: the damaged claim was changed`);
  }
});

test("a take whose COMMIT runs past its deadline never returns a handle or leaves a claim: before or after COMMIT, free or handoff, sync or async (F7)", async (t) => {
  const root = stateRoot(t);
  const dead = await deadIdentity();
  t.after(() => { lockHooks.beforeCommit = undefined; lockHooks.afterCommit = undefined; });
  const stall = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  let n = 0;
  for (const hook of ["beforeCommit", "afterCommit"] as const) {
    for (const path of ["claim", "handoff"] as const) {
      for (const mode of ["async", "sync"] as const) {
        const what = `${mode} ${path}, stalled ${hook}`;
        const lock = join(root, `job-${n++}.pane.lock`);
        if (path === "handoff") seedClaim(lock, { ...dead, ageMs: 31_000 });
        let stalled = 0;
        // 120 ms inside the transaction, on a 30 ms budget.
        lockHooks[hook] = (kind: "claim" | "handoff") => {
          if (kind !== path) return;
          stalled += 1;
          stall(120);
        };
        let handle: unknown = null;
        const take = mode === "async" ? takeLock(lock, { timeoutMs: 30 }) : Promise.resolve().then(() => takeLockSync(lock, { timeoutMs: 30 }));
        await assert.rejects(take.then((h) => { handle = h; }), /could not take the (pane )?lock/, what);
        lockHooks[hook] = undefined;
        assert.equal(stalled, 1, `${what}: the stall ran ${stalled} times`);
        assert.equal(handle, null, `${what}: a handle was returned`);
        const left = readLockClaim(lock);
        assert.notEqual(left?.pid, process.pid, `${what}: our claim was left behind`);
        // A stall before COMMIT rolls the handoff back, so the dead holder's row is still there; after
        // COMMIT ours replaced it and was given back.
        if (path === "handoff" && hook === "beforeCommit") assert.equal(left?.pid, dead.pid, `${what}: the dead claim changed`);
        else assert.equal(left, null, `${what}: a claim is left`);
        assert.equal(pendingReleaseCount(), 0, `${what}: a release is still owed`);
      }
    }
  }
});
