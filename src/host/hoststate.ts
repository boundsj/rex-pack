import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  type Dirent, closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { HOST_PROTOCOL_VERSION, LogEvent, type HostSpec } from "./protocol.ts";
import { hostLockKey, takeLock, takeLockSync, type LockKey, type LockRelease } from "./locks.ts";

/** A job ID rex-pack could have made: one plain path component. */
export const isJobId = (id: string): boolean => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id);

export function hostDirectory(stateDir: string, id: string): string {
  if (!isJobId(id)) throw new Error("invalid job ID");
  return join(stateDir, "hosts", id);
}

/** The job's pane lock: the lock "<job>.pane.lock" in the state folder's locks.sqlite (no folder is made). */
export const paneLockDirectory = (stateDir: string, jobId: string): string => join(stateDir, `${jobId}.pane.lock`);
/**
 * Held only while a stop is recorded, or around the final stop check and keystroke of a dispatch.
 * Like the pane lock, a row in the state folder's locks.sqlite.
 */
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
  /**
   * The host protocol of the rex-pack that claimed the epoch (HOST_PROTOCOL_VERSION, 3 or later).
   * Older versions wrote no such field (and ignore it), so a lease without it may be a protocol-2 host's.
   */
  protocolVersion?: number;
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
        ...(Number.isInteger(value.protocolVersion) && (value.protocolVersion as number) > 0 ? { protocolVersion: value.protocolVersion as number } : {}),
      };
    }
  } catch {}
  return null;
}

/** Epoch `epoch`'s claim file, or null when that epoch was never claimed. Throws when it can't be read. */
export function readEpochClaim(hostDir: string, epoch: number): HostLease | null {
  return readLeaseFile(epochLeasePath(hostDir, epoch));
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
export function claimHostEpoch(hostDir: string, epoch: number, info: Omit<HostLease, "epoch" | "claimedAt" | "protocolVersion"> & { claimedAt?: string }): HostLease {
  if (!Number.isInteger(epoch) || epoch < 1) throw new Error("invalid host epoch");
  // Claims and publications take turns under the lease lock, so their checks can't go stale.
  return withLeaseLock(hostDir, () => claimLocked(hostDir, epoch, info));
}

function claimLocked(hostDir: string, epoch: number, info: Omit<HostLease, "epoch" | "claimedAt" | "protocolVersion"> & { claimedAt?: string }): HostLease {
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
    for (const prev of candidates) if (prev.epoch >= epoch) throw new StaleEpochError(epoch, prev.epoch);
    // A host of an older (or not yet known) protocol is fenced unless its PID is gone (ESRCH), and
    // is refused as such ahead of the generic checks below, whether it is verified live or not:
    // hostLiveness reads a UTC start time that differs from the recorded one as proof of death, but
    // the same instant spelled another way is still that host. Never supersede what the fence keeps.
    const fenced = legacyLiveHost(hostDir);
    if (fenced) throw new LegacyHostError(basename(hostDir), fenced);
    for (const prev of candidates) {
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
    // This code's own protocol: a host that claimed with it uses the lock registry from its first step.
    protocolVersion: HOST_PROTOCOL_VERSION,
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

export {
  hostLockKey, LOCK_REGISTRY_FILE, lockKey, LockWaitEnded, pendingReleaseCount, readLockClaim, takeLock, takeLockSync, tryTakeLockSync,
  type LockKey, type LockRelease, type LockTarget,
} from "./locks.ts";

/** A live host this rex-pack must not drive: an older protocol's, or one whose protocol isn't known yet. */
export interface LegacyHost {
  pid: number;
  /** From the epoch's host.started; null when that epoch hasn't logged one (its protocol is unknown). */
  protocolVersion: number | null;
  /** Whether the PID was confirmed to be the recorded process (start times match). */
  verified: boolean;
  /** Set when the host is a child job's (a continuation that takes this job's dispatch lock). */
  childJobId?: string;
}

/**
 * Whether the recorded process may still be running, for fencing: "dead" only when kill(pid, 0)
 * fails with ESRCH for a valid positive 32-bit PID. A recorded start time never proves death here
 * (it can be malformed, or another spelling of the same instant); it only decides "alive"
 * (verified: the start times match) versus "unknown" (a live PID that couldn't be verified).
 */
function fencingLiveness(identity: { pid: unknown; startedAt: unknown }): HostLiveness {
  const pid = identity.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return "unknown";
  try {
    if (!signal(pid, 0)) return "dead";
  } catch {
    return "unknown";
  }
  if (typeof identity.startedAt !== "string") return "unknown";
  return hostLiveness({ pid, startedAt: identity.startedAt }) === "alive" ? "alive" : "unknown";
}

/**
 * The job's current host epoch, when it may be running and is not known to use the lock registry:
 * no host.started with protocol HOST_PROTOCOL_VERSION or later was logged for that epoch (nor, before
 * it logs one, did its claim record that protocol). The epoch
 * is the newest of the published lease, the claim files, and the log's host.started events (the
 * log's last host.started can be a predecessor's while a newer epoch starts up). Such a host may
 * take lock folders, not registry rows, so nothing may take the job's pane or dispatch lock to drive
 * it. Every identity recorded for that epoch (lease, claim, host.started) must be proven dead, or
 * the host is fenced. Null when the folder has no host, or the current host is current or dead.
 */
export function legacyLiveHost(hostDir: string): LegacyHost | null {
  const lease = readHostLease(hostDir);
  const claimed = claimedEpochs(hostDir);
  const starts = looseEvents(hostDir).filter((event) => event.type === "host.started");
  const epochOf = (event: Record<string, unknown>) => (typeof event.epoch === "number" ? event.epoch : 1);
  const epoch = Math.max(0, lease?.epoch ?? 0, claimed.at(-1) ?? 0, ...starts.map(epochOf));
  if (epoch === 0) return null;
  const started = starts.filter((event) => epochOf(event) === epoch).at(-1);
  const current = lease?.epoch === epoch ? lease : null;
  const claim = claimed.includes(epoch) ? readLeaseFile(epochLeasePath(hostDir, epoch)) : null;
  // The epoch's protocol: its host.started's, or before that is logged, the one its claim recorded.
  // A protocol-2 host records neither, so while it starts up its protocol is unknown and it is fenced.
  const protocolVersion = started ? (typeof started.protocolVersion === "number" ? started.protocolVersion : 1)
    : claim?.protocolVersion ?? current?.protocolVersion ?? null;
  if (protocolVersion !== null && protocolVersion >= HOST_PROTOCOL_VERSION) return null;
  const identities: { pid: unknown; startedAt: unknown }[] = [];
  if (current) identities.push(current);
  if (claim) identities.push(claim);
  if (started) identities.push({ pid: started.pid, startedAt: started.startedAt });
  for (const identity of identities) {
    const liveness = fencingLiveness(identity);
    if (liveness === "dead") continue;
    return { pid: typeof identity.pid === "number" ? identity.pid : Number.NaN, protocolVersion, verified: liveness === "alive" };
  }
  return null;
}

/** A command refused because a live host this rex-pack can't coordinate with drives the job (see legacyLiveHost). */
export class LegacyHostError extends Error {
  readonly jobId: string;
  readonly host: LegacyHost;
  constructor(jobId: string, host: LegacyHost) {
    const whose = host.childJobId ? `job ${jobId}'s child job ${host.childJobId}` : `job ${jobId}`;
    const protocol = host.protocolVersion === null ? "an unknown host protocol (it hasn't logged its start yet)" : `host protocol ${host.protocolVersion}`;
    const pid = Number.isInteger(host.pid) ? `process ${host.pid}` : "a process that can't be identified";
    super(
      `${whose}'s host (${pid}, ${protocol}) may be from an older rex-pack ` +
      `that uses lock folders this version doesn't share, so this command could run at the same time as it. ` +
      (host.verified
        ? `Let that host finish, or close its worker pane (or end process ${host.pid}), then try again.`
        : `Let that host finish or close its worker pane, then try again. Its process could not be verified, so check it before ending anything.`),
    );
    this.name = "LegacyHostError";
    this.jobId = jobId;
    this.host = host;
  }
}

/** Throw LegacyHostError when a live legacy host drives the job (see legacyLiveHost). */
export function assertNoLegacyHost(stateDir: string, jobId: string): void {
  if (!isJobId(jobId)) return;
  const legacy = legacyLiveHost(hostDirectory(stateDir, jobId));
  if (legacy) throw new LegacyHostError(jobId, legacy);
}

// A live legacy host of a child job (its spec.json names `jobId` as parentJobId): such a host takes
// the parent's dispatch lock as a folder, so a stop recorded for the parent couldn't exclude it.
// A readable spec decides first: one that names no parent, or another parent, is skipped without
// reading anything else there (an unreadable lease of an unrelated job never blocks this one). A
// spec that is missing, unreadable, or malformed can't rule this job out: a live legacy host there
// fences it (fail closed).
function legacyChildHost(stateDir: string, jobId: string): LegacyHost | null {
  let entries: Dirent[];
  try {
    entries = readdirSync(join(stateDir, "hosts"), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw error;
  }
  for (const entry of entries) {
    const name = entry.name;
    if (!isJobId(name) || name === jobId) continue;
    // A plain file or a link (a README, say) is no host's folder: no host can run there, so it
    // fences nothing. A real folder whose metadata can't be read still fails closed below.
    if (!entry.isDirectory()) continue;
    const dir = join(stateDir, "hosts", name);
    let parent: unknown;
    let known = false;
    try {
      const spec = JSON.parse(readFileSync(join(dir, "spec.json"), "utf8")) as unknown;
      if (spec !== null && typeof spec === "object" && !Array.isArray(spec)) {
        parent = (spec as { parentJobId?: unknown }).parentJobId;
        // A parent ID that isn't one path component ("", "../other") is malformed, not unrelated.
        known = parent === undefined || (typeof parent === "string" && isPathComponent(parent));
      }
    } catch {
      // Missing, unreadable, or not JSON: unknown.
    }
    if (known && parent !== jobId) continue;
    const legacy = legacyLiveHost(dir);
    if (legacy) return { ...legacy, childJobId: name };
  }
  return null;
}

/**
 * Take a job's pane or dispatch lock (its registry row; see takeLock), then refuse with
 * LegacyHostError, giving the row back first, while a live host of an older (or not yet known)
 * protocol runs the job or, for the dispatch lock, one of its child jobs: such a host takes lock
 * folders, not registry rows, so driving it from here could overlap its own sends and dispatches.
 */
export async function takeJobLock(
  stateDir: string,
  jobId: string,
  kind: "pane" | "dispatch",
  opts: { deadline?: number; signal?: AbortSignal } = {},
): Promise<LockRelease> {
  const path = kind === "pane" ? paneLockDirectory(stateDir, jobId) : dispatchLockDirectory(stateDir, jobId);
  const release = await takeLock(path, opts);
  try {
    assertNoLegacyHost(stateDir, jobId);
    // A pane job's ID (an alias) may have spaces: any one path component can be a child's parentJobId.
    if (kind === "dispatch" && isPathComponent(jobId)) {
      const child = legacyChildHost(stateDir, jobId);
      if (child) throw new LegacyHostError(jobId, child);
    }
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

/** The per-host lock that orders lease publication against every check-then-write of the lease. Its row lives outside the host folder. */
export const leaseLock = (hostDir: string): LockKey => hostLockKey(hostDir, "lease.lock");

const heldLeaseLocks = new Map<string, number>();

/**
 * Run `work` holding the host's lease lock. Lease publication takes it too, so nothing published in
 * between can make a check of the lease inside `work` stale. Reentrant within this process. The host
 * folder must be a folder once the lock is held: a prune that removed it while this caller waited
 * makes this throw ENOENT (a file in its place, ENOTDIR), so nothing recreates a pruned folder.
 */
export function withLeaseLock<T>(hostDir: string, work: () => T): T {
  const key = leaseLock(hostDir);
  const id = `${key.registry}\0${key.name}`;
  const depth = heldLeaseLocks.get(id) ?? 0;
  if (depth > 0) {
    heldLeaseLocks.set(id, depth + 1);
    try {
      return work();
    } finally {
      heldLeaseLocks.set(id, (heldLeaseLocks.get(id) ?? 1) - 1);
    }
  }
  const release = takeLockSync(key);
  // Checked under the claim. release() never throws, so the error below is the one the caller sees.
  let isDirectory: boolean;
  try {
    isDirectory = statSync(hostDir).isDirectory();
  } catch (error) {
    release();
    throw error;
  }
  if (!isDirectory) {
    release();
    throw Object.assign(new Error(`ENOTDIR: not a directory, '${hostDir}'`), { code: "ENOTDIR", syscall: "stat", path: hostDir });
  }
  heldLeaseLocks.set(id, 1);
  try {
    return work();
  } finally {
    heldLeaseLocks.delete(id);
    release();
  }
}
