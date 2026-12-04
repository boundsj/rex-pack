// Cross-process locks, kept as rows in one private SQLite registry (locks.sqlite) per state folder.
//
// A lock is held by exactly one committed row for its key. Taking a free lock inserts the row;
// taking over a dead holder's lock deletes that holder's exact row (by claim ID) and inserts a new
// one in the same transaction. A second contender that checked the same dead holder deletes nothing
// and has to look again, so two callers never hold one key at once. Release and held() match the
// handle's claim ID and its random token, so a late or repeated release never touches a successor,
// even in a registry that was replaced and restarted its IDs.
//
// node:sqlite is release candidate, like the job store, so all access to this file stays here.
import { randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, realpathSync, type Stats } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { processInfo } from "./hoststate.ts";

/** The registry file, in the state folder (or a lock path's own folder). Never inside a job or host folder. */
export const LOCK_REGISTRY_FILE = "locks.sqlite";

/** Where a lock's row lives (the folder that holds locks.sqlite) and its name there. */
export interface LockKey {
  readonly registry: string;
  readonly name: string;
}

/**
 * A lock: a key, or a path whose folder holds the registry and whose last component is the lock's
 * name. `<stateDir>/<job>.pane.lock` is the lock "<job>.pane.lock" in `<stateDir>/locks.sqlite`.
 */
export type LockTarget = LockKey | string;

export function lockKey(target: LockTarget): LockKey {
  return typeof target === "string" ? { registry: dirname(target), name: basename(target) } : target;
}

/**
 * A lock that belongs to a host folder. Its row lives in the state folder's registry
 * (`<stateDir>/hosts/<id>` → `<stateDir>/locks.sqlite`), outside the host folder, so prune can remove
 * the host folder while it holds the lock. A host folder elsewhere (a test's) uses its parent folder.
 */
export function hostLockKey(hostDir: string, file: string): LockKey {
  // Every spelling of one folder (`hosts/job`, `hosts/job/.`, a symlinked state folder) maps to one
  // registry and one row name, so no spelling makes a second lock or a registry inside the host folder.
  const dir = canonicalDirectory(hostDir);
  const parent = dirname(dir);
  const registry = basename(parent) === "hosts" ? dirname(parent) : parent;
  return { registry, name: join(relative(registry, dir), file) };
}

/** `path` resolved, with symlinks followed as far as it exists (its folder's real path when it doesn't). */
export function canonicalDirectory(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {}
  try {
    return join(realpathSync(dirname(absolute)), basename(absolute));
  } catch {
    return absolute;
  }
}

/** A lock that is held: the release function, plus a check that the lock is still this handle's. */
/**
 * Release the lock. Never throws. `busyTimeoutMs` (default 1s) is how long to wait for a busy
 * registry before owing the delete to the background queue: 0 never blocks.
 */
export type LockRelease = ((options?: { busyTimeoutMs?: number }) => boolean) & {
  /** Whether this handle is unreleased and its exact claim (ID and token) is still the key's row. */
  held(): boolean;
  /** The committed claim's ID. */
  readonly claimId: bigint;
};

/** One committed claim, as read from the registry. `startedAt` is diagnostic only. */
export interface LockClaim {
  claimId: bigint;
  pid: number;
  startedAt: string | null;
  acquiredAt: number;
}

/**
 * Test seams; nothing in production sets them.
 * - beforeHandoff: a dead holder's claim was proven stale and dead; the handoff transaction has not
 *   started (awaited by takeLock only).
 * - afterHandoff: whether that handoff deleted the claim it checked and committed ours.
 * - beforeCommit: inside the transaction, our row written, COMMIT not yet run.
 * - afterCommit: COMMIT returned. A throw here is handled as a COMMIT whose outcome is unknown.
 * - observedHolder: an attempt found the key held by a claim it may not take over.
 * - coldStart: this process's start time is about to be read for the first time (it may run ps).
 * - retryScheduled: a background retry of owed releases was scheduled `delayMs` from now (round from 0).
 */
export const lockHooks: {
  beforeHandoff?: (claim: LockClaim) => void | Promise<void>;
  afterHandoff?: (claim: LockClaim, won: boolean) => void;
  beforeCommit?: (kind: "claim" | "handoff") => void;
  afterCommit?: (kind: "claim" | "handoff", claimId: bigint, token: string) => void;
  observedHolder?: (claim: LockClaim) => void;
  coldStart?: () => void;
  retryScheduled?: (delayMs: number, round: number) => void;
} = {};

const STALE_MS = 30_000;
const TIMEOUT_MS = 60_000;
const BUSY_MS = 5_000;
// A release in a `finally` waits this long for a busy registry before handing the delete to the queue.
const RELEASE_BUSY_MS = 1_000;
// Acquisition never waits inside SQLite (busy_timeout 0): each attempt is one quick try, and the
// caller's loop sleeps between tries, so a deadline is checked before every try and never spent twice.
const ACQUIRE_BUSY_MS = 0;

/** A lock wait that ended at the caller's own deadline or cancellation, not the lock's 60s bound. */
export class LockWaitEnded extends Error {
  readonly why: "deadline" | "aborted";
  constructor(why: "deadline" | "aborted") {
    super(why === "aborted" ? "cancelled while waiting for another rex-pack command on this job" : "timed out waiting for another rex-pack command on this job");
    this.name = "LockWaitEnded";
    this.why = why;
  }
}

/**
 * Take the lock, waiting up to `timeoutMs` (60s) by the monotonic clock. With `deadline` (ms since
 * the epoch) or `signal`, the wait also ends there, with a LockWaitEnded error; the lock is never
 * held after that. A claim older than `staleMs` (30s) is taken over only when its holder's PID is
 * proven gone. A live holder, or one whose liveness can't be checked, keeps the lock however long
 * it takes. A registry folder that doesn't exist yet is waited out.
 */
export async function takeLock(
  target: LockTarget,
  opts: { staleMs?: number; timeoutMs?: number; deadline?: number; signal?: AbortSignal } = {},
): Promise<LockRelease> {
  const { staleMs = STALE_MS, timeoutMs = TIMEOUT_MS } = opts;
  const key = lockKey(target);
  const hardDeadline = performance.now() + timeoutMs;
  const callerDeadline = opts.deadline !== undefined ? performance.now() + (opts.deadline - Date.now()) : Infinity;
  const deadline = Math.min(hardDeadline, callerDeadline);
  const left = () => deadline - performance.now();
  const expired = () => (callerDeadline <= hardDeadline ? new LockWaitEnded("deadline") : new Error(`could not take the pane lock ${describe(key)}`));
  for (let round = 0; ; round++) {
    if (opts.signal?.aborted) throw new LockWaitEnded("aborted");
    // The first read of this process's start time may run ps: it is done before the deadline check.
    ownStartedAt();
    // Checked before every try, including the first after a sleep: an expired waiter never enters.
    if (left() <= 0) throw expired();
    drainPendingReleases();
    const step = attempt(key, staleMs, false, deadline);
    if ("claimId" in step) {
      if (opts.signal?.aborted) { releaseExact(key, step.claimId, step.token, 0); throw new LockWaitEnded("aborted"); }
      return handle(key, step);
    }
    if ("expired" in step) throw expired();
    if ("dead" in step) {
      await lockHooks.beforeHandoff?.(step.dead);
      if (opts.signal?.aborted) throw new LockWaitEnded("aborted");
      if (left() <= 0) throw expired();
      const outcome = handoff(key, step.dead, deadline);
      if (typeof outcome === "object") {
        if (opts.signal?.aborted) { releaseExact(key, outcome.claimId, outcome.token, 0); throw new LockWaitEnded("aborted"); }
        return handle(key, outcome);
      }
      if (outcome === "expired") throw expired();
      // Lost: the row changed since it was read. Look again at once (the deadline is checked first).
      if (outcome === "lost") continue;
    }
    if (opts.signal?.aborted) throw new LockWaitEnded("aborted");
    if (left() <= 0) throw expired();
    const pause = Math.max(1, Math.min(waitStep(round, 100), left()));
    await new Promise<void>((r) => {
      const timer = setTimeout(done, pause);
      function done() {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", done);
        r();
      }
      opts.signal?.addEventListener("abort", done, { once: true });
    });
  }
}

// Sleep between tries: 5ms, doubling to `max`.
const waitStep = (round: number, max: number): number => Math.min(max, 5 * 2 ** Math.min(round, 10));

/**
 * The same lock, taken synchronously, for short critical sections that must not yield (the lease
 * lock). A missing registry folder is an error, not something to wait out.
 */
export function takeLockSync(target: LockTarget, { staleMs = 5_000, timeoutMs = 20_000 } = {}): LockRelease {
  const key = lockKey(target);
  const deadline = performance.now() + timeoutMs;
  const left = () => deadline - performance.now();
  const expired = () => new Error(`could not take the lock ${describe(key)}`);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let round = 0; ; round++) {
    ownStartedAt();
    if (left() <= 0) throw expired();
    drainPendingReleases();
    const step = attempt(key, staleMs, true, deadline);
    if ("claimId" in step) return handle(key, step);
    if ("expired" in step) throw expired();
    if ("dead" in step) {
      void lockHooks.beforeHandoff?.(step.dead);
      if (left() <= 0) throw expired();
      const outcome = handoff(key, step.dead, deadline);
      if (typeof outcome === "object") return handle(key, outcome);
      if (outcome === "expired") throw expired();
      if (outcome === "lost") continue;
    }
    if (left() <= 0) throw expired();
    Atomics.wait(pause, 0, 0, Math.max(1, Math.min(waitStep(round, 5), left())));
  }
}

/**
 * One nonblocking try (keyboard input in a worker pane): no waiting on a busy registry, at most one
 * takeover of a dead holder's claim. Null when the lock is held, the takeover was lost, or the
 * registry is busy.
 */
export function tryTakeLockSync(target: LockTarget, { staleMs = STALE_MS } = {}): LockRelease | null {
  const key = lockKey(target);
  drainPendingReleases();
  const step = attempt(key, staleMs, true);
  if ("claimId" in step) return handle(key, step);
  if (!("dead" in step)) return null; // Held, busy (no deadline here, so never expired).
  void lockHooks.beforeHandoff?.(step.dead);
  const outcome = handoff(key, step.dead);
  return typeof outcome === "object" ? handle(key, outcome) : null;
}

/** The key's current claim, or null when it is free. Read-only: never creates the file or its table. */
export function readLockClaim(target: LockTarget): LockClaim | null {
  const key = lockKey(target);
  const db = openForInspection(key, BUSY_MS);
  if (!db) return null;
  try {
    const claim = currentClaim(db, key);
    if (!claim) return null;
    const { token: _token, ...visible } = claim;
    return visible;
  } catch (error) {
    if (noTable(error)) return null;
    throw error;
  } finally {
    closeQuietly(db);
  }
}

/** How many releases this process still owes a registry (they are retried in the background). */
export function pendingReleaseCount(): number {
  return pending.size;
}

interface Inserted { claimId: bigint; token: string }
/** A claim as an acquirer saw it, with its token: a handoff deletes only this exact row. */
interface ObservedClaim extends LockClaim { token: string | null }
type Step = Inserted | { dead: ObservedClaim } | { busy: true } | { expired: true };

// A close that fails must never replace the caller's error or lose a committed claim.
function closeQuietly(db: DatabaseSync): void {
  try {
    db.close();
  } catch {}
}

// Insert a claim if the key is free. Otherwise say whether its holder is stale and proven dead. The
// read finishes before the liveness check: no transaction is open while a process is probed. One
// try: a busy registry is reported, never waited on. Past `deadline` (by the monotonic clock), no
// transaction is begun: "expired".
function attempt(key: LockKey, staleMs: number, strict: boolean, deadline = Number.POSITIVE_INFINITY): Step {
  // Read before any transaction: the first call may run ps.
  const startedAt = ownStartedAt();
  if (performance.now() >= deadline) return { expired: true };
  let db: DatabaseSync;
  try {
    db = openForAcquire(key, ACQUIRE_BUSY_MS);
  } catch (error) {
    if (!strict && (error as NodeJS.ErrnoException).code === "ENOENT") return { busy: true };
    if (isBusy(error)) return { busy: true };
    throw error;
  }
  let seen: ObservedClaim | null;
  try {
    // Right before BEGIN IMMEDIATE: opening the registry took time too.
    if (performance.now() >= deadline) return { expired: true };
    const inserted = transaction(db, key, "claim", () => {
      const exists = db.prepare("SELECT 1 FROM claims WHERE lock_key = ?").get(key.name);
      return exists ? null : insertClaim(db, key, startedAt);
    }, deadline);
    if (inserted === "expired") return { expired: true };
    if (inserted) return inserted;
    seen = currentClaim(db, key);
  } catch (error) {
    if (isBusy(error)) return { busy: true };
    throw error;
  } finally {
    closeQuietly(db);
  }
  if (!seen) return { busy: true }; // Released between the insert and the read: try again shortly.
  // A claim without a usable token (damaged, or not rex-pack's) can't be deleted exactly, so it is
  // kept like a live one: the waiter backs off to its deadline instead of retrying at once.
  if (seen.token !== null && stale(seen, staleMs) && provenDead(seen)) return { dead: seen };
  lockHooks.observedHolder?.(seen);
  return { busy: true };
}

// Delete the exact dead claim that was checked (its claim ID and token) and insert ours, in one
// transaction. "lost" when the row is no longer that claim (another contender took over, its holder
// released, or the registry was replaced and its IDs restarted); "busy" when the registry could not
// be written at once. The two are retried differently. "expired" when `deadline` passed before
// BEGIN IMMEDIATE, before COMMIT, or by the time COMMIT returned (our claim is given back).
function handoff(key: LockKey, dead: ObservedClaim, deadline = Number.POSITIVE_INFINITY): Inserted | "lost" | "busy" | "expired" {
  const startedAt = ownStartedAt();
  let outcome: Inserted | "lost" | "busy" | "expired" = "busy";
  // A row without a usable token can't be matched exactly: never taken over, and never "lost"
  // (which retries at once), so a damaged row can't make a waiter spin.
  if (dead.token === null) {
    lockHooks.afterHandoff?.(dead, false);
    return "busy";
  }
  const token = dead.token;
  try {
    if (performance.now() >= deadline) {
      outcome = "expired";
      return outcome;
    }
    const db = openForAcquire(key, ACQUIRE_BUSY_MS);
    try {
      let missed = false;
      if (performance.now() >= deadline) {
        outcome = "expired";
        return outcome;
      }
      const inserted = transaction(db, key, "handoff", () => {
        const removed = db.prepare("DELETE FROM claims WHERE lock_key = ? AND claim_id = ? AND token = ?").run(key.name, dead.claimId, token);
        if (Number(removed.changes) !== 1) {
          missed = true;
          return null;
        }
        return insertClaim(db, key, startedAt);
      }, deadline);
      outcome = inserted ?? (missed ? "lost" : "busy");
    } finally {
      closeQuietly(db);
    }
  } catch (error) {
    if (!isBusy(error)) throw error;
    outcome = "busy";
  } finally {
    lockHooks.afterHandoff?.(dead, typeof outcome === "object");
  }
  return outcome;
}

// Runs `work` in BEGIN IMMEDIATE. Nothing inserted: ROLLBACK. Past `deadline` (monotonic), checked
// right before COMMIT and again right after it: "expired", with no claim left behind. A claim counts only once COMMIT
// returned. When a failure leaves it unknown whether our row committed (SQLite ended the
// transaction itself), the row is deleted again by its exact claim ID and token, now or from the
// queue, and the error is thrown: an uncertain outcome never grants the lock.
function transaction(
  db: DatabaseSync, key: LockKey, kind: "claim" | "handoff", work: () => Inserted | null, deadline = Number.POSITIVE_INFINITY,
): Inserted | null | "expired" {
  db.exec("BEGIN IMMEDIATE");
  let inserted: Inserted | null = null;
  let committed = false;
  try {
    inserted = work();
    if (!inserted) {
      db.exec("ROLLBACK");
      return null;
    }
    lockHooks.beforeCommit?.(kind);
    // Right before COMMIT: an expired taker commits nothing.
    if (performance.now() >= deadline) {
      db.exec("ROLLBACK");
      return "expired";
    }
    db.exec("COMMIT");
    committed = true;
    lockHooks.afterCommit?.(kind, inserted.claimId, inserted.token);
    // Right after COMMIT: a claim that committed past the deadline is given back (exactly this
    // claim, never blocking on a busy registry; owed if it can't be deleted now) and never granted.
    if (performance.now() >= deadline) {
      releaseExact(key, inserted.claimId, inserted.token, 0);
      return "expired";
    }
    return inserted;
  } catch (error) {
    let certain = false;
    if (!committed && db.isTransaction) {
      try {
        db.exec("ROLLBACK");
        certain = true; // Our row was never committed and is gone with the rollback.
      } catch {}
    }
    if (inserted && !certain) releaseExact(key, inserted.claimId, inserted.token, 0);
    throw error;
  }
}

function insertClaim(db: DatabaseSync, key: LockKey, startedAt: string | null): Inserted {
  const token = randomUUID();
  const statement = db.prepare(
    "INSERT INTO claims (lock_key, pid, started_at, acquired_at, token) VALUES (?, ?, ?, ?, ?) ON CONFLICT(lock_key) DO NOTHING",
  );
  statement.setReadBigInts(true);
  const result = statement.run(key.name, process.pid, startedAt, Date.now(), token);
  if (Number(result.changes) !== 1) throw new Error(`lock ${describe(key)} changed during its claim`);
  return { claimId: BigInt(result.lastInsertRowid), token };
}

function currentClaim(db: DatabaseSync, key: LockKey): ObservedClaim | null {
  const row = selectClaim(db, key);
  if (!row) return null;
  const pid = typeof row.pid === "bigint" && row.pid > 0n && row.pid <= 0x7fffffffn ? Number(row.pid) : -1;
  return {
    claimId: row.claim_id as bigint,
    pid,
    startedAt: typeof row.started_at === "string" && row.started_at.trim() ? row.started_at : null,
    acquiredAt: typeof row.acquired_at === "bigint" ? Number(row.acquired_at) : Number.NaN,
    token: typeof row.token === "string" && row.token !== "" ? row.token : null,
  };
}

function selectClaim(db: DatabaseSync, key: LockKey): Record<string, unknown> | undefined {
  const statement = db.prepare("SELECT claim_id, pid, started_at, acquired_at, token FROM claims WHERE lock_key = ?");
  statement.setReadBigInts(true);
  return statement.get(key.name) as Record<string, unknown> | undefined;
}

function handle(key: LockKey, claim: Inserted): LockRelease {
  let state: "held" | "releasing" | "released" = "held";
  // Never throws: a release that can't reach the registry now is retried in the background, and a
  // later direct call retries it at once. True once the claim is confirmed gone.
  const release = ({ busyTimeoutMs = RELEASE_BUSY_MS }: { busyTimeoutMs?: number } = {}): boolean => {
    if (state === "released") return true;
    if (releaseExact(key, claim.claimId, claim.token, Math.max(0, busyTimeoutMs), () => { state = "released"; })) {
      state = "released";
      return true;
    }
    state = "releasing";
    return false;
  };
  const held = (): boolean => {
    if (state !== "held") return false;
    try {
      const db = openForInspection(key, RELEASE_BUSY_MS);
      if (!db) return false;
      try {
        const row = selectClaim(db, key);
        return row?.claim_id === claim.claimId && row?.token === claim.token;
      } finally {
        closeQuietly(db);
      }
    } catch {
      return false;
    }
  };
  return Object.assign(release, { held, claimId: claim.claimId });
}

// ---------------------------------------------------------------------------------------------
// Releases this process still owes: retried in the background, before each lock operation, and at exit
// ---------------------------------------------------------------------------------------------

interface PendingRelease { key: LockKey; claimId: bigint; token: string; done: (() => void)[] }

const pending = new Map<string, PendingRelease>();

let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retryRound = 0;
let exitHooked = false;
// Background retries back off 50, 100, 200, ... ms up to a 2s cap, and keep running at the cap for
// as long as a release is owed: a long-lived host never abandons a claim it still owes. The timer is
// unref'd, so it never keeps a process alive on its own (exit drains once more).
const retryDelay = (round: number): number => Math.min(2_000, 50 * 2 ** round);

const pendingId = (key: LockKey, claimId: bigint, token: string): string =>
  `${resolve(key.registry)}\0${key.name}\0${claimId}\0${token}`;

/**
 * Delete exactly (lock_key, claim_id, token). True when it is gone (deleted now, or confirmed absent);
 * otherwise the delete is queued and false is returned. Never throws.
 */
function releaseExact(key: LockKey, claimId: bigint, token: string, busyMs: number, onDone?: () => void): boolean {
  const id = pendingId(key, claimId, token);
  if (deleteExact(key, claimId, token, busyMs)) {
    const entry = pending.get(id);
    pending.delete(id);
    for (const done of entry?.done ?? []) done();
    return true;
  }
  const queued = pending.get(id);
  const entry = queued ?? { key, claimId, token, done: [] };
  if (onDone) entry.done.push(onDone);
  pending.set(id, entry);
  // Only a newly owed release starts (or restarts) the background retries. A queued one that is
  // still contended leaves the schedule to the retry timer, which backs off round by round.
  if (!queued) scheduleRetry(true);
  return false;
}

// True when the exact claim is gone afterwards. ENOENT (no registry or folder) means gone; an
// unreadable, busy, or odd registry means not known, so the claim is kept owed.
function deleteExact(key: LockKey, claimId: bigint, token: string, busyMs: number): boolean {
  let db: DatabaseSync | null;
  try {
    db = openExistingForWrite(key, busyMs);
  } catch {
    return false;
  }
  if (!db) return true;
  try {
    db.prepare("DELETE FROM claims WHERE lock_key = ? AND claim_id = ? AND token = ?").run(key.name, claimId, token);
    return true;
  } catch (error) {
    return noTable(error);
  } finally {
    closeQuietly(db);
  }
}

function drainPendingReleases(): void {
  for (const entry of [...pending.values()]) releaseExact(entry.key, entry.claimId, entry.token, 0);
}

function scheduleRetry(fresh: boolean): void {
  if (!exitHooked) {
    exitHooked = true;
    process.on("beforeExit", drainPendingReleases);
    process.on("exit", drainPendingReleases);
  }
  if (fresh) {
    retryRound = 0;
    // A new release is owed: retry it soon, not after the backoff an older one has reached.
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  if (retryTimer || pending.size === 0) return;
  const delay = retryDelay(retryRound);
  lockHooks.retryScheduled?.(delay, retryRound);
  // Capped: past the 2s step the round stops growing (and 2 ** round never overflows).
  retryRound = Math.min(retryRound + 1, 16);
  const timer = setTimeout(() => {
    // Only the current schedule's timer advances the rounds; a replaced one does nothing.
    if (retryTimer !== timer) return;
    retryTimer = undefined;
    drainPendingReleases();
    scheduleRetry(false);
  }, delay);
  retryTimer = timer;
  timer.unref?.();
}

// ---------------------------------------------------------------------------------------------
// Liveness
// ---------------------------------------------------------------------------------------------

const stale = (claim: LockClaim, staleMs: number): boolean =>
  Number.isFinite(claim.acquiredAt) && Date.now() - claim.acquiredAt > staleMs;

/**
 * Dead only on proof: kill(pid, 0) fails with ESRCH for a valid PID. A live PID, EPERM, or a PID
 * that isn't a positive 32-bit integer keeps the claim. The recorded start time is not consulted.
 */
function provenDead(claim: LockClaim): boolean {
  if (!Number.isInteger(claim.pid) || claim.pid <= 0 || claim.pid > 0x7fffffff) return false;
  try {
    process.kill(claim.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

let ownStart: string | null | undefined;
/** This process's start time, read once (it may run ps) and recorded in its claims. */
export function ownStartedAt(): string | null {
  if (ownStart === undefined) {
    lockHooks.coldStart?.();
    try {
      ownStart = processInfo(process.pid)?.startedAt ?? null;
    } catch {
      ownStart = null;
    }
  }
  return ownStart;
}

// ---------------------------------------------------------------------------------------------
// Opening the registry
// ---------------------------------------------------------------------------------------------

const describe = (key: LockKey): string => join(key.registry, key.name);

// The registry's folder is resolved, so two spellings of one folder share one file.
const registryPath = (key: LockKey): string => join(realpathSync(key.registry), LOCK_REGISTRY_FILE);

function fileUrl(path: string, mode: "ro" | "rw"): URL {
  const url = pathToFileURL(path);
  url.searchParams.set("mode", mode);
  return url;
}

// The registry must be a regular file (never a link), owned by this user, and not writable by its
// group or others. Every open (acquire, release, inspection) checks the same: a file someone else
// can write is never trusted, read, or changed. Null when it doesn't exist.
function trustedFile(path: string): Stats | null {
  let stats: Stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!stats.isFile()) throw Object.assign(new Error(`lock registry ${path} is not a regular file`), { code: "EINVAL" });
  if ((process.getuid && stats.uid !== process.getuid()) || (stats.mode & 0o022) !== 0) {
    throw Object.assign(new Error(`lock registry ${path} is not private to this user`), { code: "EPERM" });
  }
  return stats;
}

/** Acquire: make a missing file private (0600) without following links; an existing one must be our private regular file. */
function openForAcquire(key: LockKey, busyMs: number): DatabaseSync {
  const path = registryPath(key);
  try {
    closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!trustedFile(path)) throw Object.assign(new Error(`lock registry ${path} vanished`), { code: "ENOENT" });
  }
  const db = connect(fileUrl(path, "rw"), busyMs);
  try {
    // Rollback journal (the default) with full syncs: a returned COMMIT is on disk. SQLite gives its
    // journal the database file's mode.
    db.exec(`
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS claims (
        claim_id INTEGER PRIMARY KEY AUTOINCREMENT,
        lock_key TEXT NOT NULL UNIQUE,
        pid INTEGER NOT NULL CHECK (pid > 0),
        started_at TEXT,
        acquired_at INTEGER NOT NULL,
        token TEXT NOT NULL
      );
    `);
  } catch (error) {
    closeQuietly(db);
    throw error;
  }
  return db;
}

/** Release: the file must already exist (null when it, or its folder, doesn't). Never creates a file or a table. */
function openExistingForWrite(key: LockKey, busyMs: number): DatabaseSync | null {
  let path: string;
  try {
    path = registryPath(key);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!trustedFile(path)) return null;
  const db = connect(fileUrl(path, "rw"), busyMs);
  try {
    db.exec("PRAGMA synchronous = FULL");
  } catch (error) {
    closeQuietly(db);
    throw error;
  }
  return db;
}

/** Inspection: read-only, null when the file or its folder doesn't exist. Never creates or writes anything. */
function openForInspection(key: LockKey, busyMs: number): DatabaseSync | null {
  let path: string;
  try {
    path = registryPath(key);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!trustedFile(path)) return null;
  return connect(fileUrl(path, "ro"), busyMs);
}

function connect(location: URL, busyMs: number): DatabaseSync {
  const db = new DatabaseSync(location, { timeout: busyMs });
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyMs))}`);
  } catch (error) {
    closeQuietly(db);
    throw error;
  }
  return db;
}

// SQLITE_BUSY (5) and SQLITE_LOCKED (6), with any extended code: another connection is mid-write.
function isBusy(error: unknown): boolean {
  const code = (error as { errcode?: unknown }).errcode;
  return typeof code === "number" && ((code & 0xff) === 5 || (code & 0xff) === 6);
}

const noTable = (error: unknown): boolean => /no such table: claims/.test(String((error as Error)?.message));
