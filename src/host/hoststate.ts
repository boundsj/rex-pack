import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { LogEvent, type HostSpec } from "./protocol.ts";

/** A job ID rex-pack could have made: one plain path component. */
export const isJobId = (id: string): boolean => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id);

export function hostDirectory(stateDir: string, id: string): string {
  if (!isJobId(id)) throw new Error("invalid job ID");
  return join(stateDir, "hosts", id);
}

export const paneLockDirectory = (stateDir: string, jobId: string): string => join(stateDir, `${jobId}.pane.lock`);
/** Held only while a stop is recorded, or around the final stop check and keystroke of a dispatch. */
export const dispatchLockDirectory = (stateDir: string, jobId: string): string => join(stateDir, `${jobId}.dispatch.lock`);

/** A name that is one path component: not empty, not "." or "..", and without "/", "\\", or NUL. */
export const isPathComponent = (name: string): boolean =>
  name !== "" && name !== "." && name !== ".." && !/[/\\\0]/.test(name);

function inside(parent: string, path: string): boolean {
  const rel = relative(parent, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}

export function validateState(spec: HostSpec, additionalRoots: string[] = []): void {
  const state = realpathSync(spec.stateDir);
  const host = realpathSync(spec.hostDir);
  if (host !== hostDirectory(state, spec.jobId)) throw new Error("hostDir must be the job's private state directory");
  if (spec.parentJobId !== undefined && !isPathComponent(spec.parentJobId)) throw new Error("parentJobId must be a job ID");
  for (const root of [spec.workdir, spec.jobDir, ...additionalRoots]) {
    const canonical = realpathSync(root);
    if (inside(canonical, state) || inside(canonical, host)) {
      throw new Error(`host state is inside writable root ${canonical}`);
    }
  }
}

/**
 * The control socket path for one host epoch. Epoch 1 keeps the path earlier versions used, so
 * existing hosts and readers agree on it. Later epochs get their own path, so a dying older host
 * never unlinks its replacement's socket.
 */
export function socketFor(hostDir: string, jobId: string, epoch = 1): string {
  const suffix = epoch === 1 ? "" : `-e${epoch}`;
  const socket = join(hostDir, `host${suffix}.sock`);
  if (Buffer.byteLength(socket) <= 100) return socket;
  const fallback = join(tmpdir(), `rex-pack-${jobId}${suffix}.sock`);
  // Some TMPDIR values on macOS are themselves long.
  return Buffer.byteLength(fallback) <= 100
    ? fallback
    : join("/tmp", `rex-pack-${createHash("sha256").update(hostDir).digest("hex").slice(0, 32)}${suffix}.sock`);
}

/** The host that owns a job's folder for one epoch. */
export interface HostLease {
  epoch: number;
  pid: number;
  startedAt: string;
  socketPath: string;
  claimedAt: string;
}

export const epochLeasePath = (hostDir: string, epoch: number): string => join(hostDir, "epochs", `${epoch}.lease`);
export const currentLeasePath = (hostDir: string): string => join(hostDir, "lease.json");

/** Thrown when an older host epoch tries to act after a newer one took over. */
export class StaleEpochError extends Error {
  readonly epoch: number;
  readonly current: number | null;
  constructor(epoch: number, current: number | null) {
    super(`host epoch ${epoch} was superseded${current !== null ? ` by epoch ${current}` : ""}`);
    this.epoch = epoch;
    this.current = current;
  }
}

function parseLease(text: string): HostLease | null {
  try {
    const value = JSON.parse(text) as Partial<HostLease> | null;
    if (value && Number.isInteger(value.epoch) && (value.epoch as number) > 0
      && Number.isInteger(value.pid) && (value.pid as number) > 0
      && typeof value.startedAt === "string" && typeof value.socketPath === "string"
      && typeof value.claimedAt === "string") {
      return {
        epoch: value.epoch as number, pid: value.pid as number, startedAt: value.startedAt,
        socketPath: value.socketPath, claimedAt: value.claimedAt,
      };
    }
  } catch {}
  return null;
}

function readLeaseFile(path: string): HostLease | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const lease = parseLease(text);
  if (!lease) throw new Error(`unreadable host lease ${path}`);
  return lease;
}

/** The epochs that have a claim file, lowest first. */
export function claimedEpochs(hostDir: string): number[] {
  let names: string[];
  try {
    names = readdirSync(join(hostDir, "epochs"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return names.flatMap((name) => {
    const match = /^([1-9]\d*)\.lease$/.exec(name);
    return match ? [Number(match[1])] : [];
  }).sort((a, b) => a - b);
}

/** Files a host from before leases (protocol 1) leaves in a folder it occupies. */
const LEGACY_LIVE_FILES = ["events.jsonl", "socket-identity"];

/**
 * Claim host epoch `epoch` for this process. The exclusive create of `epochs/<epoch>.lease` is the
 * kernel-atomic arbiter: of two racing claimers, exactly one wins and the other gets EEXIST.
 * Claims are ordered: a claim is refused once any later epoch has a claim or the published lease,
 * and a claim past epoch 1 needs the newest earlier claim's host, the published lease's host, and
 * the last logged host all proven dead, and the last logged provider group proven gone. Epoch 1
 * also refuses a folder an earlier host (of any protocol) already occupies.
 * The caller still has to publish the lease with publishHostLease once it is ready to own the folder.
 */
export function claimHostEpoch(hostDir: string, epoch: number, info: Omit<HostLease, "epoch" | "claimedAt"> & { claimedAt?: string }): HostLease {
  if (!Number.isInteger(epoch) || epoch < 1) throw new Error("invalid host epoch");
  // Claims and publications take turns under the lease lock, so their checks can't go stale.
  return withLeaseLock(hostDir, () => claimLocked(hostDir, epoch, info));
}

function claimLocked(hostDir: string, epoch: number, info: Omit<HostLease, "epoch" | "claimedAt"> & { claimedAt?: string }): HostLease {
  const current = readHostLease(hostDir);
  const claimed = claimedEpochs(hostDir);
  const newest = claimed.at(-1);
  if (newest !== undefined && newest > epoch) throw new StaleEpochError(epoch, newest);
  if (claimed.includes(epoch)) {
    // Someone already claimed this epoch: the exclusive create below fails with EEXIST.
  } else if (current && current.epoch >= epoch) {
    throw new StaleEpochError(epoch, current.epoch);
  } else if (epoch === 1) {
    // A protocol 1 host never wrote a lease; its log and socket identity show it occupies the folder.
    const occupied = LEGACY_LIVE_FILES.find((name) => existsSync(join(hostDir, name)));
    if (occupied) throw new Error(`host folder is already in use (${occupied} exists); refusing to start epoch 1 over it`);
  } else {
    // Epochs are claimed one at a time: epoch N needs epoch N - 1's claim. A folder from before
    // leases (no claim and no lease at all) has only epoch 1, which never wrote a claim.
    const legacy = claimed.length === 0 && !current;
    if (!claimed.includes(epoch - 1) && !(epoch === 2 && legacy)) {
      throw new Error(`host epoch ${epoch - 1} was never claimed; refusing to skip to epoch ${epoch}`);
    }
    // Every identity that may still hold the folder must be proven dead: the newest earlier claim
    // (immutable, so a slow claimant can't hide behind an older published lease), the published
    // lease, and the last host.started (a host from before leases left only that).
    const below = claimed.filter((n) => n < epoch).at(-1);
    const candidates: (ProcessIdentity & { epoch: number })[] = [];
    if (below !== undefined) {
      const lease = readLeaseFile(epochLeasePath(hostDir, below));
      if (lease) candidates.push(lease);
    }
    if (current) candidates.push(current);
    const logged = lastLoggedHost(hostDir);
    if (logged) candidates.push(logged);
    for (const prev of candidates) {
      if (prev.epoch >= epoch) throw new StaleEpochError(epoch, prev.epoch);
      const liveness = hostLiveness(prev);
      if (liveness !== "dead") throw new Error(`host epoch ${prev.epoch} is ${liveness === "alive" ? "still running" : "not proven stopped"}`);
    }
    const provider = lastProviderState(hostDir);
    if (provider) throw new Error(`host epoch ${provider.epoch}'s provider ${provider.reason}; refusing to take over until it has exited`);
  }
  const dir = join(hostDir, "epochs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lease: HostLease = {
    epoch, pid: info.pid, startedAt: info.startedAt, socketPath: info.socketPath,
    claimedAt: info.claimedAt ?? new Date().toISOString(),
  };
  // The claim is written whole to a temp file and linked into place, so a crash can never leave an
  // empty or partial claim. link fails with EEXIST if someone else claimed the epoch first.
  const temporary = join(dir, `.${epoch}.lease.${randomUUID()}.tmp`);
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(lease) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(temporary, epochLeasePath(hostDir, epoch));
  } finally {
    rmSync(temporary, { force: true });
  }
  syncDirectory(dir);
  syncDirectory(hostDir);
  return lease;
}

// The log's frames, parsed without schema checks so a torn tail can't hide what came before it.
function looseEvents(hostDir: string): Record<string, unknown>[] {
  const text = logText(hostDir);
  const events: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    try {
      const event = JSON.parse(line) as unknown;
      if (event && typeof event === "object") events.push(event as Record<string, unknown>);
    } catch {}
  }
  return events;
}

function logText(hostDir: string): string {
  try {
    return readFileSync(join(hostDir, "events.jsonl"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/**
 * The log's committed frames, as the next epoch's repair keeps them: whole, LF-terminated frames
 * up to the last valid one. `tail` is what repair would cut: a frame without its LF (even one that
 * parses) and any bad frames at the end.
 */
function committedEvents(hostDir: string): { events: LogEvent[]; tail: string } {
  const text = logText(hostDir);
  const events: LogEvent[] = [];
  let offset = 0;
  let valid = 0;
  for (let lf = text.indexOf("\n"); lf >= 0; lf = text.indexOf("\n", offset)) {
    try {
      const parsed = LogEvent.safeParse(JSON.parse(text.slice(offset, lf)));
      if (parsed.success) {
        events.push(parsed.data);
        valid = lf + 1;
      }
    } catch {}
    offset = lf + 1;
  }
  return { events, tail: text.slice(valid) };
}

/**
 * Why the last logged epoch's provider group can't be shown gone, or null when it can (or that
 * epoch never spawned a tracked group). Only committed frames count, as in log repair: an
 * unterminated `session.exited` is not an exit. An unverified spawn without a later exit record, a
 * recorded group that still has members or can't be checked, and a torn final frame that may be a
 * provider record (or can't be told apart) all count as not gone.
 */
function lastProviderState(hostDir: string): { epoch: number; reason: string } | null {
  const { events, tail } = committedEvents(hostDir);
  let start = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === "host.started") { start = i; break; }
  }
  const segment = events.slice(Math.max(0, start));
  const startedEvent = start >= 0 ? events[start] : undefined;
  const epoch = startedEvent?.type === "host.started" ? startedEvent.epoch : 1;
  const torn = tail.trim();
  if (torn) {
    // A torn frame never finished its append, but what it records (a spawn) may still have happened.
    // A torn session.exited is no evidence of an exit, so it only falls through to the committed
    // frames. A frame cut before its type could be the epoch's one spawn record, unless that record
    // is already committed.
    const type = /"type":"([^"]*)"/.exec(torn)?.[1];
    const spawnCommitted = segment.some((event) => event.type === "provider.spawned" || event.type === "provider.spawn_unverified");
    if ((type === undefined && !spawnCommitted) || type === "provider.spawned" || type === "provider.spawn_unverified") {
      const pgid = Number(/"pgid":(\d+)/.exec(torn)?.[1]);
      if (!(type === "provider.spawned" && Number.isInteger(pgid) && pgid > 1)) {
        return { epoch, reason: "may have been spawned in a torn final log frame, so its exit is uncertain" };
      }
      try {
        if (signal(-pgid, 0)) return { epoch, reason: `group ${pgid} (from a torn final log frame) is still running` };
      } catch {
        return { epoch, reason: `group ${pgid} (from a torn final log frame) can't be checked` };
      }
    }
  }
  const last = segment.findLast((event) => event.type === "provider.spawn_unverified" || event.type === "session.exited");
  if (last?.type === "provider.spawn_unverified") return { epoch, reason: "was spawned without a verified identity and its exit is unconfirmed" };
  const spawned = segment.findLast((event) => event.type === "provider.spawned");
  if (spawned?.type !== "provider.spawned") return null;
  const pgid = spawned.pgid;
  if (!Number.isInteger(pgid) || pgid <= 1) return { epoch, reason: "group can't be identified" };
  try {
    if (signal(-pgid, 0)) return { epoch, reason: `group ${pgid} is still running` };
  } catch {
    return { epoch, reason: `group ${pgid} can't be checked` };
  }
  return null;
}

// The last host.started identity in the event log, read without schema checks so a torn tail can't hide it.
function lastLoggedHost(hostDir: string): ProcessIdentity & { epoch: number } | null {
  let found: ProcessIdentity & { epoch: number } | null = null;
  for (const event of looseEvents(hostDir)) {
    if (event.type === "host.started" && typeof event.pid === "number" && typeof event.startedAt === "string") {
      found = { pid: event.pid, startedAt: event.startedAt, epoch: typeof event.epoch === "number" ? event.epoch : 1 };
    }
  }
  return found;
}

/**
 * Atomically make `lease` the job's current host lease. The lease only moves forward: publishing
 * is refused once the published lease is at or past `lease.epoch`, or a later epoch has a claim.
 */
export function publishHostLease(hostDir: string, lease: HostLease): void {
  // Under the lease lock: two claimants can't both pass the checks and then rename out of order,
  // and nobody holding the lock to check the lease sees it move under them.
  withLeaseLock(hostDir, () => publishLocked(hostDir, lease));
}

function publishLocked(hostDir: string, lease: HostLease): void {
  const current = readHostLease(hostDir);
  if (current && current.epoch >= lease.epoch) throw new StaleEpochError(lease.epoch, current.epoch);
  const newest = claimedEpochs(hostDir).at(-1);
  if (newest !== undefined && newest > lease.epoch) throw new StaleEpochError(lease.epoch, newest);
  writeFileAtomic(currentLeasePath(hostDir), JSON.stringify(lease) + "\n");
}

/** The job's current host lease, or null when none was published (an epoch-1 host from before leases). */
export function readHostLease(hostDir: string): HostLease | null {
  return readLeaseFile(currentLeasePath(hostDir));
}

/** Whether `epoch` still owns the host folder. A folder without a lease belongs to epoch 1. */
export function isCurrentEpoch(hostDir: string, epoch: number): boolean {
  const lease = readHostLease(hostDir);
  return lease ? lease.epoch === epoch : epoch === 1;
}

/**
 * The events of one host epoch: from that epoch's `host.started` up to the next `host.started`.
 * Without `epoch`, the latest epoch's events; with no `host.started` at all, every event. Readers
 * use this so they never pair one epoch's `host.started` with another's readiness or provider.
 */
export function eventsForEpoch(events: LogEvent[], epoch?: number): LogEvent[] {
  const starts: number[] = [];
  events.forEach((event, index) => { if (event.type === "host.started") starts.push(index); });
  if (starts.length === 0) return epoch === undefined || epoch === 1 ? events : [];
  let startIndex: number | undefined;
  if (epoch === undefined) startIndex = starts.at(-1);
  else {
    for (const index of starts) {
      const started = events[index];
      if (started?.type === "host.started" && started.epoch === epoch) startIndex = index;
    }
  }
  if (startIndex === undefined) return [];
  const next = starts.find((index) => index > startIndex);
  return events.slice(startIndex, next);
}

export const turnInputPath = (hostDir: string, turn: number): string => join(hostDir, "turns", String(turn), "input.txt");

/** Durably save a turn's exact input before it is accepted. Never overwrites. Returns the SHA-256 hex digest. */
export function writeTurnInput(hostDir: string, turn: number, text: string): string {
  const dir = join(hostDir, "turns", String(turn));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(turnInputPath(hostDir, turn), "wx", 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectory(dir);
  syncDirectory(join(hostDir, "turns"));
  // The first turn also created `turns` itself: its entry in the host folder must be durable too.
  syncDirectory(hostDir);
  return createHash("sha256").update(text).digest("hex");
}

/** A turn's saved input, or null when none was saved. */
export function readTurnInput(hostDir: string, turn: number): string | null {
  try {
    return readFileSync(turnInputPath(hostDir, turn), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Replace `path` with `data` atomically and durably: temp file, fsync, rename, folder fsync. */
export function writeFileAtomic(path: string, data: string, mode = 0o600): void {
  const dir = dirname(path);
  const temporary = join(dir, `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    const fd = openSync(temporary, "wx", mode);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  syncDirectory(dir);
}

export function snapshotPath(hostDir: string, turn: number): string {
  return join(hostDir, "turns", String(turn), "result.md");
}

export function snapshot(
  hostDir: string, jobDir: string, turn: number, acceptedAt: number,
): { sha256: string; mtime: number } | null {
  let fd: number;
  try {
    fd = openSync(join(jobDir, "result.md"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
  let data: Buffer;
  let mtime: number;
  try {
    const before = fstatSync(fd, { bigint: true });
    mtime = Number(before.mtimeNs) / 1e6;
    if (!before.isFile() || mtime <= acceptedAt) return null;
    data = readFileSync(fd);
    const after = fstatSync(fd, { bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) return null;
  } finally {
    closeSync(fd);
  }

  const target = snapshotPath(hostDir, turn);
  mkdirSync(join(hostDir, "turns", String(turn)), { recursive: true, mode: 0o700 });
  const temporary = target + "." + randomUUID();
  try {
    writeFileSync(temporary, data, { flag: "wx", mode: 0o600 });
    try {
      linkSync(temporary, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = readFileSync(target);
      if (!existing.equals(data)) return null;
    }
  } finally {
    rmSync(temporary, { force: true });
  }
  return { sha256: createHash("sha256").update(data).digest("hex"), mtime };
}

export interface ProcessIdentity {
  pid: number;
  startedAt: string;
}

export interface GroupIdentity extends ProcessIdentity {
  pgid: number;
}

function signal(target: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(target, sig);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/** Suffix that marks a start time read in UTC. Records without it come from earlier versions. */
export const UTC_TAG = " UTC";

/**
 * The process group and start time of pid, or null if no such process. `lstart` is read in UTC and
 * tagged with UTC_TAG, so a change to the local time zone can't make a live process look like a
 * different one. With utc = false it is read in the system zone, untagged, as earlier versions
 * recorded it. Throws when the process exists but can't be checked (EPERM, ps failure or timeout,
 * unparseable output).
 */
export function processInfo(pid: number, utc = true): { pgid: number; startedAt: string } | null {
  if (!signal(pid, 0)) return null;
  let line: string;
  try {
    line = execFileSync("/bin/ps", ["-p", String(pid), "-o", "pgid=", "-o", "lstart="], {
      encoding: "utf8", env: utc ? { LC_ALL: "C", TZ: "UTC" } : { LC_ALL: "C" }, timeout: 1000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch (error) {
    if (!signal(pid, 0)) return null;
    throw error;
  }
  const match = /^(\d+)\s+(.+)$/.exec(line);
  if (!match?.[1] || !match[2]) throw new Error(`cannot verify process ${pid}`);
  return { pgid: Number(match[1]), startedAt: utc ? match[2].trim() + UTC_TAG : match[2].trim() };
}

const normal = (s: string) => s.trim().replace(/\s+/g, " ");
const tagged = (s: string) => normal(s).endsWith(UTC_TAG);

export type HostLiveness = "alive" | "dead" | "unknown";

/**
 * Whether the recorded process is the one running now, and its group. "dead" needs proof: no such
 * PID, or a live PID whose start time differs from a UTC-tagged record. A legacy record (local
 * time, no tag) that matches neither the UTC nor the current local reading is "unknown": the
 * system zone may have changed since it was written. Anything that can't be checked is "unknown".
 */
export function verifyIdentity(identity: ProcessIdentity): { liveness: HostLiveness; pgid?: number } {
  try {
    const live = processInfo(identity.pid);
    if (!live) return { liveness: "dead" };
    const recorded = normal(identity.startedAt);
    if (tagged(recorded)) return { liveness: normal(live.startedAt) === recorded ? "alive" : "dead", pgid: live.pgid };
    // An untagged record: try the same instant read in UTC, then in the current system zone.
    if (normal(live.startedAt).slice(0, -UTC_TAG.length) === recorded) return { liveness: "alive", pgid: live.pgid };
    const local = processInfo(identity.pid, false);
    if (!local) return { liveness: "dead" };
    return normal(local.startedAt) === recorded ? { liveness: "alive", pgid: local.pgid } : { liveness: "unknown" };
  } catch {
    // EPERM, ps failure or timeout, or output that can't be read: not evidence either way.
    return { liveness: "unknown" };
  }
}

export function hostLiveness(identity: ProcessIdentity): HostLiveness {
  return verifyIdentity(identity).liveness;
}

/** Kept for callers that only need "not proven dead". */
export function hostAlive(identity: ProcessIdentity): boolean {
  return hostLiveness(identity) !== "dead";
}

/** A user's request to stop a job. Once written, nothing may dispatch new work to the job. */
export interface StopIntent {
  requestedAt: string;
  by: "cli_cancel" | "cli_cleanup" | "pane_exit";
  reason?: string;
}

/** The job's private stop record, outside its worker-writable folder and present before any host folder. */
export function stopRecordPath(stateDir: string, jobId: string): string {
  return join(stateDir, "stops", `${stopKey(jobId)}.json`);
}

/**
 * The stop record's file name for a job. A plain job ID is used as is. Any other ID (a pane worker
 * alias with a space, say) is hashed; the leading "_" can't start a plain ID, so the two never collide.
 */
export function stopKey(jobId: string): string {
  if (!jobId) throw new Error("invalid job ID");
  return isJobId(jobId) ? jobId : `_${createHash("sha256").update(jobId).digest("hex")}`;
}

/** Durably record a stop. The first stop wins: a later call leaves an existing record alone. */
export function writeStopIntent(stateDir: string, jobId: string, info: StopIntent): void {
  const target = stopRecordPath(stateDir, jobId);
  const dir = join(stateDir, "stops");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = join(dir, `.${stopKey(jobId)}.${randomUUID()}.tmp`);
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(info) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // link fails with EEXIST if a stop is already recorded, so the first one is kept.
    try {
      linkSync(temporary, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // A readable record wins. Still sync the folder below: an earlier writer may have failed
      // after linking but before its own directory sync.
      // An unreadable record still stops the job; replace it with a readable one.
      if (!readStopIntent(stateDir, jobId)?.requestedAt) renameSync(temporary, target);
    }
  } finally {
    rmSync(temporary, { force: true });
  }
  syncDirectory(dir);
}

/** Errors that mean this system can't open or fsync a folder at all, not that this sync failed. */
const UNSUPPORTED_DIRECTORY_SYNC = ["EINVAL", "EBADF", "ENOTSUP", "EOPNOTSUPP", "EISDIR"];

export function syncDirectory(dir: string): void {
  let fd: number;
  try {
    fd = openSync(dir, constants.O_RDONLY);
  } catch (error) {
    // EACCES, EIO, and the like mean the record may not be durable: say so before anything relies on it.
    if (UNSUPPORTED_DIRECTORY_SYNC.includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
  try {
    fsyncSync(fd);
  } catch (error) {
    // Some systems can't fsync a directory; the rename is still atomic.
    if (!UNSUPPORTED_DIRECTORY_SYNC.includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  } finally {
    closeSync(fd);
  }
}

/**
 * The job's stop record, or null only when there is none. A record that exists but can't be read
 * still counts as a stop, so a damaged file never lets work through.
 */
export function readStopIntent(stateDir: string, jobId: string): StopIntent | null {
  let text: string;
  try {
    text = readFileSync(stopRecordPath(stateDir, jobId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return { requestedAt: "", by: "cli_cancel", reason: "unreadable stop record" };
  }
  try {
    const parsed = JSON.parse(text) as Partial<StopIntent> | null;
    if (parsed && typeof parsed.requestedAt === "string"
      && (parsed.by === "cli_cancel" || parsed.by === "cli_cleanup" || parsed.by === "pane_exit")) {
      return {
        requestedAt: parsed.requestedAt, by: parsed.by,
        ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
      };
    }
  } catch {}
  return { requestedAt: "", by: "cli_cancel", reason: "unreadable stop record" };
}

export async function reapGroup(
  identity: GroupIdentity, waitMs = 2000, owned = false, leaderExited?: () => boolean,
): Promise<boolean> {
  const { pid, pgid, startedAt } = identity;
  if (pid !== pgid || pgid <= 1 || pid === process.pid) return false;
  try {
    if (!signal(-pgid, 0)) return true;
    const matches = () => {
      if (leaderExited?.()) return false;
      const verified = verifyIdentity({ pid, startedAt });
      return verified.liveness === "alive" && verified.pgid === pgid;
    };
    // An original parent can wait for its orphaned group to shut down.
    // Signaling requires a live leader that matches the saved identity.
    if (!matches()) return owned ? await groupGone(pgid, waitMs) : !signal(-pgid, 0);
    signal(-pgid, "SIGTERM");
    if (await groupGone(pgid, waitMs)) return true;
    if (!matches()) return !signal(-pgid, 0);
    signal(-pgid, "SIGKILL");
    return await groupGone(pgid, waitMs);
  } catch {
    return false;
  }
}

async function groupGone(pgid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  // macOS reports EPERM for a group whose members are all zombies; keep polling until ESRCH.
  const present = () => {
    try {
      return signal(-pgid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
      throw error;
    }
  };
  while (present()) {
    if (Date.now() >= deadline) return false;
    await sleep(25);
  }
  return true;
}

export async function within<T>(work: () => Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function gitBranch(workdir: string): string | null {
  try {
    const branch = execFileSync("git", ["-C", workdir, "symbolic-ref", "--short", "HEAD"], {
      encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (branch) return branch;
  } catch {
    // Detached HEAD, unborn branch, or not a git repository.
  }
  try {
    const rev = execFileSync("git", ["-C", workdir, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (rev) return rev;
  } catch {
    // Outside git, unborn HEAD, or git unavailable.
  }
  return null;
}

/** A lock that is no longer taken: the release function, plus a check that the lock is still ours. */
export type LockRelease = (() => void) & {
  /** Whether this lock's directory still holds our owner token, so no reclaimer moved it aside. */
  held(): boolean;
};

const LOCK_STALE_MS = 30_000;

/**
 * Cross-process lock. The lock directory holds an `owner` file with the owner's pid, a token, and
 * the owner's start time. A lock older than 30s is recovered only when its owner is proven dead, or
 * never wrote an owner (a CLI that died between mkdir and the write). A live owner, or one whose
 * liveness can't be checked, keeps the lock however long it takes. Release removes the directory
 * only while the token is still ours.
 */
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
 * Take a lock directory, waiting up to 60s for its holder. With `deadline` (ms since the epoch) or
 * `signal`, the wait also ends there, with a LockWaitEnded error; the lock is never held after that.
 */
export async function takeLock(dir: string, opts: { deadline?: number; signal?: AbortSignal } = {}): Promise<LockRelease> {
  const deadline = Date.now() + 60_000;
  const token = randomUUID();
  for (;;) {
    if (opts.signal?.aborted) throw new LockWaitEnded("aborted");
    if (tryLock(dir, token, false)) return lockRelease(dir, token);
    recoverIfStale(dir, LOCK_STALE_MS);
    if (Date.now() > deadline) throw new Error(`could not take the pane lock ${dir}`);
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) throw new LockWaitEnded("deadline");
    const pause = Math.max(1, Math.min(100, opts.deadline === undefined ? 100 : opts.deadline - Date.now()));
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

/**
 * The same lock, taken synchronously, for short critical sections that must not yield (the lease
 * lock). A missing parent folder is an error, not something to wait out.
 */
export function takeLockSync(dir: string, { staleMs = 5_000, timeoutMs = 20_000 } = {}): LockRelease {
  const deadline = Date.now() + timeoutMs;
  const token = randomUUID();
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    if (tryLock(dir, token, true)) return lockRelease(dir, token);
    recoverIfStale(dir, staleMs);
    if (Date.now() > deadline) throw new Error(`could not take the lock ${dir}`);
    Atomics.wait(pause, 0, 0, 5);
  }
}

function lockRelease(dir: string, token: string): LockRelease {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (readOwner(dir)?.token === token) rmSync(dir, { recursive: true, force: true });
  };
  return Object.assign(release, { held: () => !released && readOwner(dir)?.token === token });
}

// Make the lock directory and record this process as its owner. False while someone else holds it.
function tryLock(dir: string, token: string, strict: boolean): boolean {
  try {
    mkdirSync(dir);
  } catch (error) {
    // Held by someone else, or (for a lenient caller) not creatable yet.
    if (strict && (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
  try {
    const startedAt = ownStartedAt();
    writeFileSync(join(dir, "owner"), `${process.pid} ${token}\n${startedAt ? startedAt + "\n" : ""}`);
  } catch (error) {
    // Never proceed holding an ownerless lock that release cannot match.
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return true;
}

let ownStart: string | null | undefined;
// This process's start time, read once, so a reclaimer can tell this owner from a reused PID.
function ownStartedAt(): string | null {
  if (ownStart === undefined) {
    try {
      ownStart = processInfo(process.pid)?.startedAt ?? null;
    } catch {
      ownStart = null;
    }
  }
  return ownStart;
}

interface LockOwner { pid: number; token: string; startedAt?: string }

function readOwner(dir: string): LockOwner | null {
  try {
    const [first, second] = readFileSync(join(dir, "owner"), "utf8").split("\n");
    const [pid, token] = (first ?? "").trim().split(" ");
    if (!pid || !token || !Number.isInteger(Number(pid))) return null;
    const startedAt = second?.trim();
    return { pid: Number(pid), token, ...(startedAt ? { startedAt } : {}) };
  } catch {
    return null;
  }
}

/** "dead" only on proof. An owner record from before start times were recorded falls back to the PID. */
function ownerLiveness(owner: LockOwner): HostLiveness {
  if (owner.startedAt) return hostLiveness({ pid: owner.pid, startedAt: owner.startedAt });
  try {
    process.kill(owner.pid, 0);
    return "alive";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
  }
}

function recoverIfStale(dir: string, staleMs: number): void {
  try {
    if (Date.now() - statSync(dir).mtimeMs > staleMs) recoverStaleLock(dir, staleMs);
  } catch {
    // Gone already, or changing under us: try to take it again.
  }
}

/**
 * Remove an old lock whose owner is proven dead (or that never got an owner). Reclaimers take turns
 * through a gate, and each one checks the lock again inside it: a dead owner can't release, so the
 * lock it checked is the one it moves. A live or unknown owner's lock is never touched.
 */
function recoverStaleLock(dir: string, staleMs: number): void {
  const gate = `${dir}.reclaim`;
  const gateToken = randomUUID();
  if (!tryLock(gate, gateToken, false)) {
    // Another reclaimer is at work. A gate left by a dead reclaimer is cleared the same way.
    const gateOwner = readOwner(gate);
    try {
      if (Date.now() - statSync(gate).mtimeMs > staleMs && (!gateOwner || ownerLiveness(gateOwner) === "dead")) {
        moveAsideIf(gate, gateOwner);
      }
    } catch {}
    return;
  }
  try {
    if (Date.now() - statSync(dir).mtimeMs <= staleMs) return;
    const seen = readOwner(dir);
    if (seen && ownerLiveness(seen) !== "dead") return;
    moveAsideIf(dir, seen);
  } finally {
    if (readOwner(gate)?.token === gateToken) rmSync(gate, { recursive: true, force: true });
  }
}

// Move `dir` aside and remove it, unless it changed hands since `seen` was read: then put it back.
function moveAsideIf(dir: string, seen: LockOwner | null): void {
  const aside = `${dir}.stale-${randomUUID()}`;
  renameSync(dir, aside);
  if (readOwner(aside)?.token !== seen?.token) {
    try {
      renameSync(aside, dir);
      return;
    } catch {
      // A newer lock exists. Drop the moved one below.
    }
  }
  rmSync(aside, { recursive: true, force: true });
}

/** The per-host lock that orders lease publication against every check-then-write of the lease. */
export const leaseLockDirectory = (hostDir: string): string => join(hostDir, "lease.lock");

const heldLeaseLocks = new Map<string, number>();

/**
 * Run `work` holding the host's lease lock. Lease publication takes it too, so nothing published in
 * between can make a check of the lease inside `work` stale. Reentrant within this process.
 */
export function withLeaseLock<T>(hostDir: string, work: () => T): T {
  const dir = leaseLockDirectory(hostDir);
  const depth = heldLeaseLocks.get(dir) ?? 0;
  if (depth > 0) {
    heldLeaseLocks.set(dir, depth + 1);
    try {
      return work();
    } finally {
      heldLeaseLocks.set(dir, (heldLeaseLocks.get(dir) ?? 1) - 1);
    }
  }
  const release = takeLockSync(dir);
  heldLeaseLocks.set(dir, 1);
  try {
    return work();
  } finally {
    heldLeaseLocks.delete(dir);
    release();
  }
}
