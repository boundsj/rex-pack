import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { HOST_PROTOCOL_VERSION, type HostSpec, LogEvent } from "../protocol/host.ts";
import { inside, syncDirectory, writeFileAtomic, writeFileExclusive } from "../sys/fs.ts";
import { hostLockKey, type LockRelease, takeLock, takeLockSync } from "../sys/locks.ts";
import { type HostLiveness, type ProcessIdentity, signalProcess as signal, verifyIdentity } from "../sys/process.ts";

type Errno = NodeJS.ErrnoException;
const code = (error: unknown) => (error as Errno).code ?? "";
function unlessMissing<T>(read: () => T, missing: T): T {
  try {
    return read();
  } catch (error) {
    if (code(error) === "ENOENT") return missing;
    throw error;
  }
}
function attempt<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch {
    return undefined;
  }
}
const positive = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0;

function linkFileExclusive(target: string, data: string | Uint8Array, onExists?: (temporary: string) => void): void {
  const temporary = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
  try {
    writeFileExclusive(temporary, data);
    try {
      fs.linkSync(temporary, target);
    } catch (error) {
      if (code(error) !== "EEXIST" || !onExists) throw error;
      onExists(temporary);
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export const isJobId = (id: string): boolean => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id);
export const isPathComponent = (name: string): boolean =>
  name !== "" && name !== "." && name !== ".." && !/[/\\\0]/.test(name);

export function hostDirectory(stateDir: string, id: string): string {
  if (!isJobId(id)) throw new Error("invalid job ID");
  return join(stateDir, "hosts", id);
}

/** The job's pane and dispatch locks: rows in the state folder's locks.sqlite, never folders. */
export const paneLockDirectory = (stateDir: string, jobId: string): string => join(stateDir, `${jobId}.pane.lock`);
export const dispatchLockDirectory = (stateDir: string, jobId: string): string =>
  join(stateDir, `${jobId}.dispatch.lock`);

export function validateState(spec: HostSpec, additionalRoots: string[] = []): void {
  const state = fs.realpathSync(spec.stateDir);
  const host = fs.realpathSync(spec.hostDir);
  if (host !== hostDirectory(state, spec.jobId)) throw new Error("hostDir must be the job's private state directory");
  if (spec.parentJobId !== undefined && !isPathComponent(spec.parentJobId))
    throw new Error("parentJobId must be a job ID");
  for (const root of [spec.workdir, spec.jobDir, ...additionalRoots]) {
    const real = fs.realpathSync(root);
    if (inside(real, state) || inside(real, host)) throw new Error(`host state is inside writable root ${real}`);
  }
}

// SAFETY: a socket path must fit sun_path (100 bytes). Each epoch past 1 gets its own path, so a dying
// older host never unlinks its replacement's socket.
export function socketFor(hostDir: string, jobId: string, epoch = 1): string {
  const suffix = epoch === 1 ? "" : `-e${epoch}`;
  const socket = join(hostDir, `host${suffix}.sock`);
  const fallback = join(tmpdir(), `rex-pack-${jobId}${suffix}.sock`);
  const hashed = join(
    "/tmp",
    `rex-pack-${createHash("sha256").update(hostDir).digest("hex").slice(0, 32)}${suffix}.sock`,
  );
  return [socket, fallback].find((path) => Buffer.byteLength(path) <= 100) ?? hashed;
}

/** The host that owns a job's folder for one epoch. `protocolVersion` is absent on pre-v3 leases. */
export interface HostLease {
  epoch: number;
  pid: number;
  startedAt: string;
  socketPath: string;
  claimedAt: string;
  protocolVersion?: number;
}

export const epochLeasePath = (hostDir: string, epoch: number): string => join(hostDir, "epochs", `${epoch}.lease`);

export class StaleEpochError extends Error {
  readonly epoch: number;
  readonly current: number | null;
  constructor(epoch: number, current: number | null) {
    super(`host epoch ${epoch} was superseded${current !== null ? ` by epoch ${current}` : ""}`);
    this.epoch = epoch;
    this.current = current;
  }
}

function readLeaseFile(path: string): HostLease | null {
  const text = unlessMissing(() => fs.readFileSync(path, "utf8"), null);
  if (text === null) return null;
  const v = attempt(() => JSON.parse(text) as Partial<HostLease> | null);
  const { epoch, pid, startedAt, socketPath, claimedAt, protocolVersion } = v ?? ({} as Partial<HostLease>);
  if (!positive(epoch) || !positive(pid) || typeof startedAt !== "string")
    throw new Error(`unreadable host lease ${path}`);
  if (typeof socketPath !== "string" || typeof claimedAt !== "string") throw new Error(`unreadable host lease ${path}`);
  return { epoch, pid, startedAt, socketPath, claimedAt, ...(positive(protocolVersion) ? { protocolVersion } : {}) };
}

export const readEpochClaim = (hostDir: string, epoch: number) => readLeaseFile(epochLeasePath(hostDir, epoch));
export const readHostLease = (hostDir: string) => readLeaseFile(join(hostDir, "lease.json"));

/** The epochs that have a claim file, lowest first. */
export function claimedEpochs(hostDir: string): number[] {
  const names = unlessMissing(() => fs.readdirSync(join(hostDir, "epochs")), []);
  return names
    .flatMap((name) => /^([1-9]\d*)\.lease$/.exec(name)?.[1] ?? [])
    .map(Number)
    .sort((a, b) => a - b);
}

type ClaimInfo = Pick<HostLease, "pid" | "startedAt" | "socketPath"> & { claimedAt?: string };

/**
 * INVARIANT: claim-before-mutate. The exclusive link of `epochs/<epoch>.lease` is the arbiter: of two
 * racing claimers exactly one wins. Epoch N > 1 also needs epoch N-1's claim, every recorded earlier
 * identity proven dead, and the last provider group proven gone. Publish with publishHostLease.
 */
export function claimHostEpoch(hostDir: string, epoch: number, info: ClaimInfo): HostLease {
  if (!positive(epoch)) throw new Error("invalid host epoch");
  return withLeaseLock(hostDir, () => {
    const current = readHostLease(hostDir);
    const claimed = claimedEpochs(hostDir);
    const newest = claimed.at(-1);
    if (newest !== undefined && newest > epoch) throw new StaleEpochError(epoch, newest);
    if (!claimed.includes(epoch) && current && current.epoch >= epoch) throw new StaleEpochError(epoch, current.epoch);
    const occupied = ["events.jsonl", "socket-identity"].find((name) => fs.existsSync(join(hostDir, name)));
    if (!claimed.includes(epoch) && epoch === 1 && occupied) {
      throw new Error(`host folder is already in use (${occupied} exists); refusing to start epoch 1 over it`);
    }
    if (!claimed.includes(epoch) && epoch > 1) assertPredecessorGone(hostDir, epoch, claimed, current);
    const dir = join(hostDir, "epochs");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { pid, startedAt, socketPath, claimedAt = new Date().toISOString() } = info;
    const lease: HostLease = { epoch, pid, startedAt, socketPath, claimedAt, protocolVersion: HOST_PROTOCOL_VERSION };
    linkFileExclusive(epochLeasePath(hostDir, epoch), `${JSON.stringify(lease)}\n`);
    syncDirectory(dir);
    syncDirectory(hostDir);
    return lease;
  });
}

function assertPredecessorGone(hostDir: string, epoch: number, claimed: number[], current: HostLease | null): void {
  assertSupportedProtocol(hostDir);
  if (!claimed.includes(epoch - 1)) {
    throw new Error(`host epoch ${epoch - 1} was never claimed; refusing to skip to epoch ${epoch}`);
  }
  const candidates: (ProcessIdentity & { epoch: number })[] = [readEpochClaim(hostDir, epoch - 1)!];
  if (current) candidates.push(current);
  const logged = looseEvents(hostDir).findLast(
    (e) => e.type === "host.started" && typeof e.pid === "number" && typeof e.startedAt === "string",
  );
  if (logged)
    candidates.push({ pid: logged.pid as number, startedAt: logged.startedAt as string, epoch: epochOf(logged) });
  for (const prev of candidates) if (prev.epoch >= epoch) throw new StaleEpochError(epoch, prev.epoch);
  for (const prev of candidates) {
    const liveness = hostLiveness(prev);
    if (liveness === "alive") throw new Error(`host epoch ${prev.epoch} is still running`);
    if (liveness === "unknown") throw new Error(`host epoch ${prev.epoch} is not proven stopped`);
  }
  const provider = lastProviderState(hostDir);
  const why = provider && `host epoch ${provider.epoch}'s provider ${provider.reason}`;
  if (why) throw new Error(`${why}; refusing to take over until it has exited`);
}

const logText = (hostDir: string) => unlessMissing(() => fs.readFileSync(join(hostDir, "events.jsonl"), "utf8"), "");
const epochOf = (event: Record<string, unknown>): number => (typeof event.epoch === "number" ? event.epoch : 1);
const looseEvents = (hostDir: string): Record<string, unknown>[] =>
  logText(hostDir)
    .split("\n")
    .flatMap((line) => attempt(() => JSON.parse(line) as unknown) ?? [])
    .filter((event): event is Record<string, unknown> => event !== null && typeof event === "object");

/** Whole, LF-terminated valid frames as log repair keeps them, and the `tail` repair would cut. */
function committedEvents(hostDir: string): { events: LogEvent[]; tail: string } {
  const text = logText(hostDir);
  const events: LogEvent[] = [];
  let [offset, valid] = [0, 0];
  for (let lf = text.indexOf("\n"); lf >= 0; lf = text.indexOf("\n", offset)) {
    const parsed = attempt(() => LogEvent.safeParse(JSON.parse(text.slice(offset, lf))));
    if (parsed?.success) {
      events.push(parsed.data);
      valid = lf + 1;
    }
    offset = lf + 1;
  }
  return { events, tail: text.slice(valid) };
}

function groupState(pgid: number, from = ""): string | null {
  try {
    return signal(-pgid, 0) ? `group ${pgid}${from} is still running` : null;
  } catch {
    return `group ${pgid}${from} can't be checked`;
  }
}

/**
 * SAFETY: why the last logged epoch's provider group can't be shown gone, or null. Only committed
 * frames count; an unverified spawn, a live or uncheckable group, or a torn frame that may record a
 * spawn all count as not gone, so a takeover never runs beside an orphaned provider.
 */
function lastProviderState(hostDir: string): { epoch: number; reason: string } | null {
  const { events, tail } = committedEvents(hostDir);
  const start = events.findLastIndex((event) => event.type === "host.started");
  const segment = events.slice(Math.max(0, start));
  const started = events[start];
  const epoch = started?.type === "host.started" ? started.epoch : 1;
  const spawns = ["provider.spawned", "provider.spawn_unverified"];
  const torn = tail.trim();
  const tornType = /"type":"([^"]*)"/.exec(torn)?.[1];
  const tornSpawn = tornType === undefined ? !segment.some((e) => spawns.includes(e.type)) : spawns.includes(tornType);
  if (torn && tornSpawn) {
    const pgid = Number(/"pgid":(\d+)/.exec(torn)?.[1]);
    if (tornType !== "provider.spawned" || !Number.isInteger(pgid) || pgid <= 1) {
      return { epoch, reason: "may have been spawned in a torn final log frame, so its exit is uncertain" };
    }
    const reason = groupState(pgid, " (from a torn final log frame)");
    if (reason) return { epoch, reason };
  }
  const last = segment.findLast((e) => e.type === "provider.spawn_unverified" || e.type === "session.exited");
  if (last?.type === "provider.spawn_unverified") {
    return { epoch, reason: "was spawned without a verified identity and its exit is unconfirmed" };
  }
  const spawned = segment.findLast((event) => event.type === "provider.spawned");
  if (spawned?.type !== "provider.spawned") return null;
  if (!Number.isInteger(spawned.pgid) || spawned.pgid <= 1) return { epoch, reason: "group can't be identified" };
  const reason = groupState(spawned.pgid);
  return reason ? { epoch, reason } : null;
}

/** Atomically publish `lease`. The lease only moves forward, and never behind a later claim. */
export function publishHostLease(hostDir: string, lease: HostLease): void {
  withLeaseLock(hostDir, () => {
    const current = readHostLease(hostDir)?.epoch ?? 0;
    const newest = claimedEpochs(hostDir).at(-1) ?? 0;
    if (current >= lease.epoch) throw new StaleEpochError(lease.epoch, current);
    if (newest > lease.epoch) throw new StaleEpochError(lease.epoch, newest);
    writeFileAtomic(join(hostDir, "lease.json"), `${JSON.stringify(lease)}\n`);
  });
}

/** Whether `epoch` still owns the host folder. A folder without a lease belongs to epoch 1. */
export function isCurrentEpoch(hostDir: string, epoch: number): boolean {
  return (readHostLease(hostDir)?.epoch ?? 1) === epoch;
}

/** One epoch's events: from its `host.started` to the next. Without `epoch`, the latest epoch's. */
export function eventsForEpoch(events: LogEvent[], epoch?: number): LogEvent[] {
  const starts = events.flatMap((event, index) => (event.type === "host.started" ? [index] : []));
  if (starts.length === 0) return epoch === undefined || epoch === 1 ? events : [];
  const startedAs = (index: number) => {
    const event = events[index];
    return event?.type === "host.started" && event.epoch === epoch;
  };
  const from = epoch === undefined ? starts.at(-1) : starts.findLast(startedAs);
  return from === undefined
    ? []
    : events.slice(
        from,
        starts.find((index) => index > from),
      );
}

const turnDir = (hostDir: string, turn: number) => join(hostDir, "turns", String(turn));
export const turnInputPath = (hostDir: string, turn: number): string => join(turnDir(hostDir, turn), "input.txt");
export const snapshotPath = (hostDir: string, turn: number): string => join(turnDir(hostDir, turn), "result.md");

/** Durably save a turn's exact input before it is accepted. Never overwrites. Returns its SHA-256. */
export function writeTurnInput(hostDir: string, turn: number, text: string): string {
  fs.mkdirSync(turnDir(hostDir, turn), { recursive: true, mode: 0o700 });
  writeFileExclusive(turnInputPath(hostDir, turn), text);
  for (const dir of [turnDir(hostDir, turn), join(hostDir, "turns"), hostDir]) syncDirectory(dir);
  return createHash("sha256").update(text).digest("hex");
}

export const readTurnInput = (hostDir: string, turn: number): string | null =>
  unlessMissing(() => fs.readFileSync(turnInputPath(hostDir, turn), "utf8"), null);

/** Copy the job's result.md, when newer than `acceptedAt` and unchanged while read, into the turn's folder. */
export function snapshot(hostDir: string, jobDir: string, turn: number, acceptedAt: number) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd: number;
  try {
    fd = fs.openSync(join(jobDir, "result.md"), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    if (["ENOENT", "ELOOP"].includes(code(error))) return null;
    throw error;
  }
  let data: Buffer;
  let mtime: number;
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    mtime = Number(before.mtimeNs) / 1e6;
    if (!before.isFile() || mtime <= acceptedAt) return null;
    data = fs.readFileSync(fd);
    const after = fs.fstatSync(fd, { bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) return null;
  } finally {
    fs.closeSync(fd);
  }
  const target = snapshotPath(hostDir, turn);
  fs.mkdirSync(turnDir(hostDir, turn), { recursive: true, mode: 0o700 });
  let same = true;
  linkFileExclusive(target, data, () => {
    same = fs.readFileSync(target).equals(data);
  });
  if (!same) return null;
  return { sha256: createHash("sha256").update(data).digest("hex"), mtime };
}

export const hostLiveness = (identity: ProcessIdentity): HostLiveness => verifyIdentity(identity).liveness;
export const hostAlive = (identity: ProcessIdentity): boolean => hostLiveness(identity) !== "dead";

/** A user's request to stop a job. Once written, nothing may dispatch new work to the job. */
export interface StopIntent {
  requestedAt: string;
  by: "cli_cancel" | "cli_cleanup" | "pane_exit";
  reason?: string;
}

/** A plain job ID names its stop record as is; any other is hashed behind a "_" no plain ID starts with. */
export function stopKey(jobId: string): string {
  if (!jobId) throw new Error("invalid job ID");
  return isJobId(jobId) ? jobId : `_${createHash("sha256").update(jobId).digest("hex")}`;
}

export const stopRecordPath = (stateDir: string, jobId: string) => join(stateDir, "stops", `${stopKey(jobId)}.json`);

/** INVARIANT: the first readable stop wins and is durable; an unreadable record is replaced. */
export function writeStopIntent(stateDir: string, jobId: string, info: StopIntent): void {
  const target = stopRecordPath(stateDir, jobId);
  const dir = join(stateDir, "stops");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  linkFileExclusive(target, `${JSON.stringify(info)}\n`, (temporary) => {
    if (!readStopIntent(stateDir, jobId)?.requestedAt) fs.renameSync(temporary, target);
  });
  syncDirectory(dir);
}

/** INVARIANT: a stop record that exists but can't be read still counts as a stop. */
export function readStopIntent(stateDir: string, jobId: string): StopIntent | null {
  const unreadable: StopIntent = { requestedAt: "", by: "cli_cancel", reason: "unreadable stop record" };
  let text: string;
  try {
    text = fs.readFileSync(stopRecordPath(stateDir, jobId), "utf8");
  } catch (error) {
    return code(error) === "ENOENT" ? null : unreadable;
  }
  const p = attempt(() => JSON.parse(text) as Partial<StopIntent> | null);
  if (!p || typeof p.requestedAt !== "string" || !["cli_cancel", "cli_cleanup", "pane_exit"].includes(p.by ?? "")) {
    return unreadable;
  }
  return { requestedAt: p.requestedAt, by: p.by!, ...(typeof p.reason === "string" ? { reason: p.reason } : {}) };
}

/** A live host of an older (or not yet known) protocol, which this rex-pack must not drive. */
export interface LegacyHost {
  pid: number;
  protocolVersion: number | null;
  verified: boolean;
}

/** SAFETY: for fencing, "dead" only on ESRCH; a start time decides "alive" versus "unknown", never death. */
function fencingLiveness(pid: unknown, startedAt: unknown): HostLiveness {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return "unknown";
  const exists = attempt(() => signal(pid, 0));
  if (exists === false) return "dead";
  const verified = exists && typeof startedAt === "string" && hostLiveness({ pid, startedAt }) === "alive";
  return verified ? "alive" : "unknown";
}

/**
 * PROTOCOL: the folder's newest epoch (from lease, claims, and log) when it may be running and has not
 * shown protocol >= HOST_PROTOCOL_VERSION in its host.started or, before that, its claim. Such a host
 * takes lock folders rather than registry rows, so it is fenced until every recorded identity is ESRCH.
 */
export function legacyLiveHost(hostDir: string): LegacyHost | null {
  const lease = readHostLease(hostDir);
  const claimed = claimedEpochs(hostDir);
  const starts = looseEvents(hostDir).filter((event) => event.type === "host.started");
  const epoch = Math.max(0, lease?.epoch ?? 0, claimed.at(-1) ?? 0, ...starts.map(epochOf));
  const started = starts.findLast((event) => epochOf(event) === epoch);
  const claim = claimed.includes(epoch) ? readEpochClaim(hostDir, epoch) : null;
  const current = lease?.epoch === epoch ? lease : null;
  const logged = started && (typeof started.protocolVersion === "number" ? started.protocolVersion : 1);
  const protocolVersion = logged ?? claim?.protocolVersion ?? current?.protocolVersion ?? null;
  if (epoch === 0 || (protocolVersion !== null && protocolVersion >= HOST_PROTOCOL_VERSION)) return null;
  for (const identity of [current, claim, started]) {
    const liveness = identity ? fencingLiveness(identity.pid, identity.startedAt) : "dead";
    const pid = typeof identity?.pid === "number" ? identity.pid : Number.NaN;
    if (liveness !== "dead") return { pid, protocolVersion, verified: liveness === "alive" };
  }
  return null;
}

export class LegacyHostError extends Error {
  readonly jobId: string;
  readonly host: LegacyHost;
  constructor(jobId: string, host: LegacyHost) {
    const { pid, protocolVersion: v, verified } = host;
    const protocol = v === null ? "an unknown host protocol (it hasn't logged its start yet)" : `host protocol ${v}`;
    const proc = Number.isInteger(pid) ? `process ${pid}` : "a process that can't be identified";
    const next = verified
      ? `Let that host finish, or close its worker pane (or end process ${pid}), then try again.`
      : "Let that host finish or close its worker pane, then try again. Its process could not be verified, so check it before ending anything.";
    super(
      `job ${jobId}'s host (${proc}, ${protocol}) may be from an older rex-pack that uses lock folders this version doesn't share, so this command could run at the same time as it. ${next}`,
    );
    this.name = "LegacyHostError";
    this.jobId = jobId;
    this.host = host;
  }
}

/** PROTOCOL: the one boundary gate. Throws LegacyHostError while a live pre-v3 host drives the job. */
export function assertSupportedProtocol(stateOrHostDir: string, jobId?: string): void {
  if (jobId !== undefined && !isJobId(jobId)) return;
  const hostDir = jobId === undefined ? stateOrHostDir : hostDirectory(stateOrHostDir, jobId);
  const legacy = legacyLiveHost(hostDir);
  if (legacy) throw new LegacyHostError(jobId ?? basename(hostDir), legacy);
}

/** Take a job's pane or dispatch lock; give it back and refuse while a live pre-v3 host drives the job. */
export async function takeJobLock(
  stateDir: string,
  jobId: string,
  kind: "pane" | "dispatch",
  opts: { deadline?: number; signal?: AbortSignal } = {},
): Promise<LockRelease> {
  const lockPath = kind === "pane" ? paneLockDirectory : dispatchLockDirectory;
  const release = await takeLock(lockPath(stateDir, jobId), opts);
  try {
    assertSupportedProtocol(stateDir, jobId);
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

export const leaseLock = (hostDir: string) => hostLockKey(hostDir, "lease.lock");
const heldLeaseLocks = new Map<string, number>();

/**
 * INVARIANT: lease publication and every check-then-write of the lease run under this lock, reentrant
 * per process. The host folder must still be a folder once it is held, so nothing recreates a pruned folder.
 */
export function withLeaseLock<T>(hostDir: string, work: () => T): T {
  const key = leaseLock(hostDir);
  const id = `${key.registry}\0${key.name}`;
  const depth = heldLeaseLocks.get(id) ?? 0;
  const release = depth > 0 ? () => true : takeLockSync(key);
  try {
    if (depth === 0 && !fs.statSync(hostDir).isDirectory()) {
      const error = new Error(`ENOTDIR: not a directory, '${hostDir}'`);
      throw Object.assign(error, { code: "ENOTDIR", syscall: "stat", path: hostDir });
    }
  } catch (error) {
    release();
    throw error;
  }
  heldLeaseLocks.set(id, depth + 1);
  try {
    return work();
  } finally {
    if (depth === 0) heldLeaseLocks.delete(id);
    else heldLeaseLocks.set(id, depth);
    release();
  }
}

/** Whether the worker wrote result.md after `sentAt`: the turn's work may be done. */
export function freshReport(jobDir: string, sentAt: number): boolean {
  const stat = attempt(() => fs.statSync(join(jobDir, "result.md")));
  return !!stat && stat.isFile() && stat.mtimeMs > sentAt;
}
