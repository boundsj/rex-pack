// PROTOCOL: a lock is held by exactly one committed row in a private SQLite registry (locks.sqlite).
// A takeover deletes the dead holder's exact row (claim ID and token) and inserts ours in one
// transaction, and release/held() match ID and token, so no caller ever touches a successor's claim.
import { randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { canonicalPath } from "./fs.ts";
import { processInfo, verifyIdentity } from "./process.ts";

export const LOCK_REGISTRY_FILE = "locks.sqlite";
type LockKey = { readonly registry: string; readonly name: string };
/** A key, or a path: `<dir>/<name>` is the lock `<name>` in `<dir>/locks.sqlite`. */
export type LockTarget = LockKey | string;
/** Release never throws; false means the delete is owed and retried in the background. */
export type LockRelease = ((options?: { busyTimeoutMs?: number }) => boolean) & {
  held(): boolean;
  readonly claimId: bigint;
};
type LockClaim = { claimId: bigint; pid: number; acquiredAt: number };
type Kind = "claim" | "handoff";
/** Per-call observation points, used by tests to pause or fault a contender mid-protocol. */
export type LockHooks = {
  beforeHandoff?: (claim: LockClaim) => void | Promise<void>;
  afterHandoff?: (claim: LockClaim, won: boolean) => void;
  beforeCommit?: (kind: Kind) => void;
  afterCommit?: (kind: Kind, claimId: bigint, token: string) => void;
  observedHolder?: (claim: LockClaim) => void;
};
type TakeOptions = { staleMs?: number; timeoutMs?: number; hooks?: LockHooks | undefined };
type Opts = TakeOptions & { signal?: AbortSignal | undefined };
type Inserted = { claimId: bigint; token: string };
type Observed = LockClaim & { token: string | null; startedAt: string | null };
type Outcome = Inserted | "lost" | "busy" | "expired";
type Try = { key: LockKey; deadline: number; hooks?: LockHooks | undefined };

const STALE_MS = 30_000;
const RELEASE_BUSY_MS = 1_000;
const DELETE_EXACT = "DELETE FROM claims WHERE lock_key = ? AND claim_id = ? AND token = ?";
const SCHEMA = `CREATE TABLE IF NOT EXISTS claims (claim_id INTEGER PRIMARY KEY AUTOINCREMENT,
  lock_key TEXT NOT NULL UNIQUE, pid INTEGER NOT NULL CHECK (pid > 0), started_at TEXT,
  acquired_at INTEGER NOT NULL, token TEXT NOT NULL);`;

export function lockKey(target: LockTarget): LockKey {
  return typeof target === "string" ? { registry: dirname(target), name: basename(target) } : target;
}

/** A host folder's lock, kept in the state folder's registry so prune can remove the host folder. */
export function hostLockKey(hostDir: string, file: string): LockKey {
  const dir = canonicalPath(hostDir);
  const parent = dirname(dir);
  const registry = basename(parent) === "hosts" ? dirname(parent) : parent;
  return { registry, name: join(relative(registry, dir), file) };
}

export class LockWaitEnded extends Error {
  readonly why: "deadline" | "aborted";
  constructor(why: "deadline" | "aborted") {
    super(`${why === "aborted" ? "cancelled while" : "timed out"} waiting for another rex-pack command on this job`);
    this.name = "LockWaitEnded";
    this.why = why;
  }
}

/** Wait up to `timeoutMs` (monotonic) for the lock; the caller's `deadline` (epoch ms) or `signal`
 * end the wait with LockWaitEnded. A missing registry folder is waited out. */
export async function takeLock(target: LockTarget, opts: Opts & { deadline?: number } = {}): Promise<LockRelease> {
  const key = lockKey(target);
  const hard = performance.now() + (opts.timeoutMs ?? 60_000);
  const caller = opts.deadline !== undefined ? performance.now() + (opts.deadline - Date.now()) : Infinity;
  const expired = () =>
    caller <= hard ? new LockWaitEnded("deadline") : new Error(`could not take the pane lock ${describe(key)}`);
  const steps = acquire(key, opts.staleMs ?? STALE_MS, false, Math.min(hard, caller), expired, opts);
  for (let next = steps.next(); ; next = steps.next()) {
    if (next.done) return next.value;
    if (typeof next.value === "object") await opts.hooks?.beforeHandoff?.(next.value);
    else if (next.value > 0) await sleep(next.value, undefined, { signal: opts.signal }).catch(() => null);
  }
}

/** The same lock, taken without yielding. A missing registry folder is an error. */
export function takeLockSync(target: LockTarget, opts: TakeOptions = {}): LockRelease {
  const expired = () => new Error(`could not take the lock ${describe(lockKey(target))}`);
  return takeSync(target, opts.staleMs ?? 5_000, performance.now() + (opts.timeoutMs ?? 20_000), expired, opts)!;
}

/** One nonblocking try with at most one takeover. Null when held, busy, or the takeover was lost. */
export function tryTakeLockSync(target: LockTarget, opts: Omit<TakeOptions, "timeoutMs"> = {}): LockRelease | null {
  return takeSync(target, opts.staleMs ?? STALE_MS, Infinity, null, opts);
}

/** The key's current claim, or null when it is free. Never creates the file or its table. */
export function readLockClaim(target: LockTarget): LockClaim | null {
  const claim = readClaim(lockKey(target), 5_000);
  return claim && { claimId: claim.claimId, pid: claim.pid, acquiredAt: claim.acquiredAt };
}

export const pendingReleaseCount = (): number => pending.size;

function takeSync(target: LockTarget, staleMs: number, deadline: number, expired: (() => Error) | null, opts: Opts) {
  const steps = acquire(lockKey(target), staleMs, true, deadline, expired ?? Error, opts);
  for (let next = steps.next(); ; next = steps.next()) {
    if (next.done) return next.value;
    if (typeof next.value === "object") void opts.hooks?.beforeHandoff?.(next.value);
    else if (!expired) return null;
    else if (next.value > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, next.value);
  }
}

// INVARIANT: the abort signal and deadline are checked before every try, takeover, and sleep, so an
// expired waiter never enters; `strict` makes a missing registry folder an error, not a wait.
function* acquire(key: LockKey, staleMs: number, strict: boolean, deadline: number, expired: () => Error, opts: Opts) {
  const t: Try = { key, deadline, hooks: opts.hooks };
  const left = () => deadline - performance.now();
  const check = () => {
    if (opts.signal?.aborted) throw new LockWaitEnded("aborted");
    if (left() <= 0) throw expired();
  };
  for (let round = 0; ; round++) {
    check();
    drainPendingReleases();
    let outcome = claim(t, strict);
    if (typeof outcome === "object" && "pid" in outcome) {
      const seen = outcome;
      outcome = "busy";
      // A row without a usable token can't be deleted exactly: it is kept like a live holder's.
      if (seen.token !== null && Date.now() - seen.acquiredAt > staleMs && provenDead(seen)) {
        yield seen;
        check();
        outcome = claim(t, strict, seen) as Outcome;
      } else t.hooks?.observedHolder?.(seen);
    }
    if (outcome === "expired") throw expired();
    if (typeof outcome === "object") {
      if (!opts.signal?.aborted) return handle(key, outcome);
      releaseExact(key, outcome.claimId, outcome.token, 0);
      throw new LockWaitEnded("aborted");
    }
    if (outcome !== "lost") check();
    yield outcome === "lost" ? 0 : Math.max(1, Math.min(strict ? 5 : 100, 5 * 2 ** Math.min(round, 10), left()));
  }
}

// One try that never waits on a busy registry: claim the key if free (else return its holder), or,
// with `dead`, swap that exact claim for ours ("lost" when the row is no longer it).
function claim(t: Try, strict: boolean, dead?: Observed): Outcome | Observed {
  const token = dead?.token;
  let outcome: Outcome | Observed = token === null ? "busy" : "expired";
  try {
    if (token === null || performance.now() >= t.deadline) return outcome;
    const startedAt = ownStartTime();
    const db = openRegistry(t.key, "acquire", 0)!;
    try {
      if (performance.now() >= t.deadline) return outcome;
      let missed = false;
      const swap = () => {
        missed = Number(db.prepare(DELETE_EXACT).run(t.key.name, dead!.claimId, token!).changes) !== 1;
        return missed ? null : insert(db, t.key, startedAt);
      };
      const free = () =>
        db.prepare("SELECT 1 FROM claims WHERE lock_key = ?").get(t.key.name) ? null : insert(db, t.key, startedAt);
      const inserted = transaction(db, t, dead ? "handoff" : "claim", dead ? swap : free);
      outcome = inserted ?? (missed ? "lost" : "busy");
      if (!inserted && !dead) outcome = currentClaim(db, t.key) ?? "busy";
    } finally {
      closeQuietly(db);
    }
  } catch (error) {
    if (!((!strict && !dead && errno(error) === "ENOENT") || isBusy(error))) throw error;
    outcome = "busy";
  } finally {
    if (dead) t.hooks?.afterHandoff?.(dead, typeof outcome === "object");
  }
  return outcome;
}

// INVARIANT: a claim counts only once COMMIT returned before the deadline. A claim committed past
// it is given back; when a failure leaves it unknown whether our row committed, that exact row
// (ID and token) is deleted now or from the queue and the error is thrown, never granting the lock.
function transaction(db: DatabaseSync, t: Try, kind: Kind, work: () => Inserted | null): Inserted | null | "expired" {
  db.exec("BEGIN IMMEDIATE");
  let inserted: Inserted | null = null;
  let committed = false;
  try {
    inserted = work();
    if (inserted) t.hooks?.beforeCommit?.(kind);
    if (!inserted || performance.now() >= t.deadline) {
      db.exec("ROLLBACK");
      return inserted && "expired";
    }
    db.exec("COMMIT");
    committed = true;
    t.hooks?.afterCommit?.(kind, inserted.claimId, inserted.token);
    if (performance.now() < t.deadline) return inserted;
    releaseExact(t.key, inserted.claimId, inserted.token, 0);
    return "expired";
  } catch (error) {
    const certain = !committed && db.isTransaction && !caught(() => db.exec("ROLLBACK"));
    if (inserted && !certain) releaseExact(t.key, inserted.claimId, inserted.token, 0);
    throw error;
  }
}

let cachedStart: string | null | undefined;
function ownStartTime() {
  if (cachedStart === undefined) {
    try {
      cachedStart = processInfo(process.pid)?.startedAt ?? null;
    } catch {
      cachedStart = null;
    }
  }
  return cachedStart;
}

function insert(db: DatabaseSync, key: LockKey, startedAt: string | null): Inserted {
  const token = randomUUID();
  const sql =
    "INSERT INTO claims (lock_key, pid, started_at, acquired_at, token) VALUES (?, ?, ?, ?, ?) ON CONFLICT(lock_key) DO NOTHING";
  const result = db.prepare(sql).run(key.name, process.pid, startedAt, Date.now(), token);
  if (Number(result.changes) !== 1) throw new Error(`lock ${describe(key)} changed during its claim`);
  return { claimId: BigInt(result.lastInsertRowid), token };
}

function currentClaim(db: DatabaseSync, key: LockKey): Observed | null {
  const statement = db.prepare("SELECT claim_id, pid, started_at, acquired_at, token FROM claims WHERE lock_key = ?");
  statement.setReadBigInts(true);
  const row = statement.get(key.name);
  if (!row) return null;
  const { claim_id, pid, acquired_at, token } = row;
  return {
    claimId: claim_id as bigint,
    startedAt: typeof row.started_at === "string" ? row.started_at : null,
    pid: typeof pid === "bigint" && pid > 0n && pid <= 0x7fffffffn ? Number(pid) : -1,
    acquiredAt: typeof acquired_at === "bigint" ? Number(acquired_at) : Number.NaN,
    token: typeof token === "string" && token !== "" ? token : null,
  };
}

function readClaim(key: LockKey, busyMs: number): Observed | null {
  const db = openRegistry(key, "read", busyMs);
  if (!db) return null;
  try {
    return currentClaim(db, key);
  } catch (error) {
    if (noTable(error)) return null;
    throw error;
  } finally {
    closeQuietly(db);
  }
}

function handle(key: LockKey, claim: Inserted): LockRelease {
  let state: "held" | "releasing" | "released" = "held";
  const settled = () => {
    state = "released";
  };
  const release = ({ busyTimeoutMs = RELEASE_BUSY_MS }: { busyTimeoutMs?: number } = {}): boolean => {
    if (state === "released") return true;
    const gone = releaseExact(key, claim.claimId, claim.token, Math.max(0, busyTimeoutMs), settled);
    state = gone ? "released" : "releasing";
    return gone;
  };
  const held = (): boolean => {
    if (state !== "held") return false;
    try {
      const current = readClaim(key, RELEASE_BUSY_MS);
      return current?.claimId === claim.claimId && current.token === claim.token;
    } catch {
      return false;
    }
  };
  return Object.assign(release, { held, claimId: claim.claimId });
}

type Owed = { key: LockKey; claimId: bigint; token: string; done: (() => void)[] };
const pending = new Map<string, Owed>();
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retryRound = 0;

// Delete exactly (lock_key, claim_id, token); never throws. A missing registry or folder means gone;
// an unreadable, busy, or odd one keeps the release owed and retried in the background.
function releaseExact(key: LockKey, claimId: bigint, token: string, busyMs: number, onDone?: () => void): boolean {
  const id = `${resolve(key.registry)}\0${key.name}\0${claimId}\0${token}`;
  const queued = pending.get(id);
  let db: DatabaseSync | null = null;
  let gone: boolean;
  try {
    db = openRegistry(key, "write", busyMs);
    db?.prepare(DELETE_EXACT).run(key.name, claimId, token);
    gone = true;
  } catch (error) {
    gone = db !== null && noTable(error);
  } finally {
    if (db) closeQuietly(db);
  }
  if (gone) {
    pending.delete(id);
    for (const done of queued?.done ?? []) done();
    return true;
  }
  const entry = queued ?? { key, claimId, token, done: [] };
  if (onDone) entry.done.push(onDone);
  pending.set(id, entry);
  if (!queued) scheduleRetry(true);
  return false;
}

function drainPendingReleases(): void {
  for (const entry of [...pending.values()]) releaseExact(entry.key, entry.claimId, entry.token, 0);
}

// A long-lived host never abandons an owed release: retries back off to a 2s cap and stay there.
function scheduleRetry(fresh: boolean): void {
  const hooked = process.listeners("exit").includes(drainPendingReleases);
  if (!hooked) process.on("beforeExit", drainPendingReleases).on("exit", drainPendingReleases);
  if (fresh) {
    retryRound = 0;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  if (retryTimer || pending.size === 0) return;
  const delay = Math.min(2_000, 50 * 2 ** retryRound);
  retryRound = Math.min(retryRound + 1, 16);
  const timer = setTimeout(() => {
    if (retryTimer !== timer) return;
    retryTimer = undefined;
    drainPendingReleases();
    scheduleRetry(false);
  }, delay);
  retryTimer = timer;
  timer.unref?.();
}

// "acquire" creates a missing file 0600 without following links, plus its table; "write" and "read"
// return null when the file or its folder is missing. Writers sync fully: a returned COMMIT is on disk.
function openRegistry(key: LockKey, mode: "acquire" | "write" | "read", busyMs: number): DatabaseSync | null {
  let path: string;
  try {
    path = join(realpathSync(key.registry), LOCK_REGISTRY_FILE);
  } catch (error) {
    if (mode !== "acquire" && errno(error) === "ENOENT") return null;
    throw error;
  }
  const fail = (what: string, code: string) => Object.assign(new Error(`lock registry ${path} ${what}`), { code });
  const exclusive = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const error = mode === "acquire" ? caught(() => closeSync(openSync(path, exclusive, 0o600))) : null;
  if (error && errno(error) !== "EEXIST") throw error;
  if (mode !== "acquire" || error) {
    // SAFETY: a regular file (never a link) owned by this user and not writable by group or others;
    // every open checks it, so a file someone else can write is never read or changed.
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (!stats && mode !== "acquire") return null;
    if (!stats) throw fail("vanished", "ENOENT");
    if (!stats.isFile()) throw fail("is not a regular file", "EINVAL");
    const foreign = process.getuid && stats.uid !== process.getuid();
    if (foreign || (stats.mode & 0o022) !== 0) throw fail("is not private to this user", "EPERM");
  }
  const url = pathToFileURL(path);
  url.searchParams.set("mode", mode === "read" ? "ro" : "rw");
  const db = new DatabaseSync(url, { timeout: busyMs });
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyMs))}`);
    if (mode !== "read") db.exec(`PRAGMA synchronous = FULL;${mode === "acquire" ? SCHEMA : ""}`);
  } catch (error) {
    closeQuietly(db);
    throw error;
  }
  return db;
}

function caught(work: () => unknown): unknown {
  try {
    work();
    return undefined;
  } catch (error) {
    return error;
  }
}

const closeQuietly = (db: DatabaseSync): unknown => caught(() => db.close());
const describe = (key: LockKey): string => join(key.registry, key.name);
const errno = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
// Legacy and uninspectable claims retain the PID-only rule. Never reclaim on an unknown identity.
function provenDead({ pid, startedAt }: Observed) {
  if (pid <= 0) return false;
  if (!startedAt) return errno(caught(() => process.kill(pid, 0))) === "ESRCH";
  return verifyIdentity({ pid, startedAt }).liveness === "dead";
}
// SQLITE_BUSY (5) and SQLITE_LOCKED (6), with any extended code: another connection is mid-write.
const isBusy = (error: unknown) => [5, 6].includes(((error as { errcode?: unknown }).errcode as number) & 0xff);
const noTable = (error: unknown): boolean => /no such table: claims/.test(String((error as Error)?.message));
