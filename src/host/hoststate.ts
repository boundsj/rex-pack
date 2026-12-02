import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type { HostSpec } from "./protocol.ts";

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
  for (const root of [spec.workdir, spec.jobDir, ...additionalRoots]) {
    const canonical = realpathSync(root);
    if (inside(canonical, state) || inside(canonical, host)) {
      throw new Error(`host state is inside writable root ${canonical}`);
    }
  }
}

export function socketFor(hostDir: string, jobId: string): string {
  const socket = join(hostDir, "host.sock");
  if (Buffer.byteLength(socket) <= 100) return socket;
  const fallback = join(tmpdir(), `rex-pack-${jobId}.sock`);
  // Some TMPDIR values on macOS are themselves long.
  return Buffer.byteLength(fallback) <= 100
    ? fallback
    : join("/tmp", `rex-pack-${createHash("sha256").update(hostDir).digest("hex").slice(0, 32)}.sock`);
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

function syncDirectory(dir: string): void {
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
