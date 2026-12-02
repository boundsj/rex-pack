// Removing old job state, only when someone asks for it. Nothing here runs on its own.
//
// Every check is read-only, so a dry run changes nothing, and anything prune can't confirm keeps
// the job. A real run checks each job again under its pane lock, deletes the row only if no column
// changed, and removes the job's folders after that.
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { join, relative, resolve, isAbsolute, sep } from "node:path";
import { recordedSocketIdentity, socketIdentity } from "./host/control.ts";
import { readEvents } from "./host/eventlog.ts";
import {
  claimedEpochs, eventsForEpoch, hostLiveness, isJobId, isPathComponent, paneLockDirectory, readHostLease, stopRecordPath, withLeaseLock, leaseLockDirectory,
  type HostLease,
} from "./host/hoststate.ts";
import { PANE_SHUTDOWN_CODE, SHUTDOWN_CODE, type LogEvent } from "./host/protocol.ts";
import { nonTerminal, takeLock, worktreeOf, type Ctx } from "./jobs.ts";
import { paneState } from "./rex.ts";
import { Store, type Job, type JobStatus } from "./store.ts";
import { providerExitUnconfirmed } from "./transports/host.ts";

export const DEFAULT_PRUNE_AGE = "30d";
export const PRUNE_HINT_BYTES = 500 * 1024 * 1024;

export interface PrunedJob {
  id: string;
  status: JobStatus;
  finished_at: string;
  bytes: number;
}

export interface KeptJob {
  id: string;
  status: JobStatus;
  reason: string;
}

export interface PruneReport {
  dry_run: boolean;
  cutoff: string;
  /** Jobs removed, or that would be removed on a dry run. */
  jobs: PrunedJob[];
  /** Jobs older than the cutoff that prune leaves alone, and why. */
  kept: KeptJob[];
  /** Host folders with no job row and no live host or provider. */
  orphan_hosts: { id: string; bytes: number }[];
  /** Folder space freed (on a dry run, the space the folders use). The database shrinks separately. */
  bytes: number;
  /** `bytes` for people, e.g. "about 12.4 MB". */
  size: string;
  /** Database size before and after VACUUM. `wal_checkpoint` is "busy" when a reader held it off. */
  database: { before: number; after: number; wal_checkpoint: "done" | "busy" } | null;
  /** Anything prune tried and failed to do, with the path to remove by hand if one is left. */
  errors: string[];
}

/** Disk use of a file or folder tree, in bytes (allocated blocks, as `du` counts them). */
export function diskUsage(path: string): number {
  let entry;
  try {
    entry = lstatSync(path);
  } catch {
    return 0;
  }
  let total = entry.blocks * 512;
  if (entry.isDirectory()) {
    let names: string[] = [];
    try {
      names = readdirSync(path);
    } catch {}
    for (const name of names) total += diskUsage(join(path, name));
  }
  return total;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const databaseFiles = (stateDir: string) => ["jobs.sqlite", "jobs.sqlite-wal", "jobs.sqlite-shm"].map((f) => join(stateDir, f));
const databaseBytes = (stateDir: string) => databaseFiles(stateDir).reduce((sum, f) => sum + diskUsage(f), 0);

/** The state prune can shrink: job and host folders and the database. Worktrees are left out. */
export function prunableBytes(stateDir: string): number {
  return diskUsage(join(stateDir, "jobs")) + diskUsage(join(stateDir, "hosts")) + databaseBytes(stateDir);
}

/** One line for `launch` once the state passes the threshold, else null. */
export function pruneHint(stateDir: string, threshold = PRUNE_HINT_BYTES): string | null {
  const bytes = prunableBytes(stateDir);
  if (bytes < threshold) return null;
  return `rex-pack state is ${Math.round(bytes / (1024 * 1024))} MB; \`rex-pack prune\` frees old jobs.`;
}

/** The report when there is no state to look at. */
export function emptyReport(cutoff: number, dryRun: boolean): PruneReport {
  return {
    dry_run: dryRun, cutoff: new Date(cutoff).toISOString(), jobs: [], kept: [], orphan_hosts: [],
    bytes: 0, size: "about 0 B", database: null, errors: [],
  };
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const inside = (parent: string, path: string) => {
  const rel = relative(parent, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
};

type Spawned = Extract<LogEvent, { type: "provider.spawned" }>;

/**
 * Whether the provider's process group may still be running: any group that answers signal 0
 * (or EPERM) counts. Start times recorded by earlier versions are local wall-clock strings, so
 * they can't prove the number was reused. A reused number keeps an old job until that group exits.
 */
function groupLive(group: Spawned): boolean {
  try {
    process.kill(-group.pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

interface HostEvidence {
  events: LogEvent[];
  /** The epoch the lease named when the folder was judged (1 for a folder from before leases). */
  epoch: number;
  live: string | null;
}

/**
 * Read-only look at a host folder: the log, and why the folder must stay, if it must. Removing the
 * folder ends every epoch, so each epoch's host and provider group is judged, each from its own
 * events only, plus a claimed epoch that has not logged its start yet.
 */
function hostEvidence(hostDir: string): HostEvidence {
  let events: LogEvent[];
  let lease: HostLease | null;
  try {
    lease = readHostLease(hostDir);
  } catch (error) {
    return { events: [], epoch: 1, live: `host lease can't be read: ${message(error)}` };
  }
  const epoch = lease?.epoch ?? 1;
  try {
    events = readEvents(hostDir);
  } catch (error) {
    return { events: [], epoch, live: `host log can't be read: ${message(error)}` };
  }
  const epochs = new Set<number>([1]);
  for (const event of events) if (event.type === "host.started") epochs.add(event.epoch);
  if (lease && !events.some((event) => event.type === "host.started" && event.epoch === lease.epoch)) {
    const liveness = hostLiveness(lease);
    if (liveness === "alive") return { events, epoch, live: `host epoch ${lease.epoch} is still running` };
    if (liveness === "unknown") return { events, epoch, live: `host epoch ${lease.epoch} could not be confirmed stopped` };
  }
  for (const n of [...epochs].sort((a, b) => b - a)) {
    const scoped = eventsForEpoch(events, n);
    const started = scoped.find((event) => event.type === "host.started");
    const liveness = started ? hostLiveness(started) : "dead";
    if (liveness === "alive") return { events, epoch, live: "host process is still running" };
    if (liveness === "unknown") return { events, epoch, live: "host process could not be confirmed stopped" };
    if (providerExitUnconfirmed(scoped)) return { events, epoch, live: "provider exit is unconfirmed" };
    const group = scoped.findLast((event) => event.type === "provider.spawned");
    if (group && groupLive(group)) return { events, epoch, live: `provider process group ${group.pgid} is still running` };
  }
  return { events, epoch, live: null };
}

/**
 * Remove the socket the observed epoch's dead host recorded, if it is still that socket and no newer
 * epoch claimed the folder since. Throws if the unlink fails.
 */
function removeDeadSocket(hostDir: string, events: LogEvent[], epoch: number): void {
  if ((readHostLease(hostDir)?.epoch ?? 1) !== epoch) throw new Error(`a newer host epoch claimed ${hostDir}`);
  const started = eventsForEpoch(events, epoch).find((event) => event.type === "host.started");
  if (!started) return;
  const path = started.socketPath ?? join(hostDir, "host.sock");
  const expected = recordedSocketIdentity(hostDir);
  if (expected && socketIdentity(path) === expected) rmSync(path, { force: true });
}

/** Remove a folder tree and report the space actually freed. */
function removeTree(path: string): { freed: number; error?: string } {
  const before = diskUsage(path);
  try {
    rmSync(path, { recursive: true, force: true });
    return { freed: before };
  } catch (error) {
    return { freed: Math.max(0, before - diskUsage(path)), error: `${path} is left; remove it by hand: ${message(error)}` };
  }
}

/** A turn's job status from its end event, the way the host transport maps it. */
function endStatus(ended: Extract<LogEvent, { type: "turn.ended" }>): JobStatus {
  if (ended.status === "completed") return ended.report ? "done" : "no_result";
  if (ended.failure?.code === SHUTDOWN_CODE) return "cancelled";
  if (ended.failure?.code === PANE_SHUTDOWN_CODE) return "exited";
  return "error";
}

type Verdict =
  | { keep: string; status: JobStatus }
  | { keep?: undefined; status: JobStatus; at: number; epoch?: number };

/** Whether prune may remove this row, and when the job last did anything. Read-only. */
async function judge(ctx: Ctx, job: Job): Promise<Verdict> {
  const keep = (reason: string, status = job.status): Verdict => ({ keep: reason, status });
  // A pane worker's alias can hold spaces; any single path component is fine, since the folder
  // checks below still require the job folder to be exactly jobs/<id> inside the state folder.
  if (!isPathComponent(job.id)) return keep("job ID is not a plain folder name");
  for (const [field, value] of [["created_at", job.created_at], ["sent_at", job.sent_at], ["finished_at", job.finished_at]] as const) {
    if (value !== null && !Number.isFinite(Date.parse(value))) return keep(`${field} is not a valid time: ${value}`);
  }
  if (job.job_dir !== join(ctx.stateDir, "jobs", job.id)) return keep(`job folder ${job.job_dir} is not ${join(ctx.stateDir, "jobs", job.id)}`);
  if (job.status === "launching") return keep("job is launching");
  const wt = worktreeOf(job);
  if (wt) return keep(`worktree ${wt.path} is still recorded; run \`rex-pack cleanup ${job.id}\` first`);

  let status: JobStatus = job.status;
  let epoch: number | undefined;
  let at = Math.max(...[job.created_at, job.sent_at, job.finished_at].filter((t) => t !== null).map(Date.parse));
  if (job.transport === "pane" && job.pending_command_id) return keep("a send to this job is unfinished");
  if (job.transport === "host") {
    const evidence = hostEvidence(join(ctx.stateDir, "hosts", job.id));
    const { events, live } = evidence;
    if (live) return keep(live);
    epoch = evidence.epoch;
    const accepted = events.filter((event) => event.type === "turn.accepted");
    const endOf = (turn: number) => events.find((event) => event.type === "turn.ended" && event.turn === turn);
    let latest = Math.max(job.turn ?? 0, ...accepted.map((event) => event.turn));
    if (job.pending_command_id) {
      // Only the CLI acceptance of this exact command, or its steer into a turn, and that turn's end, settle a pending send.
      const mine = accepted.find((event) => event.by === "cli" && event.commandId === job.pending_command_id);
      const steered = mine ? undefined : events.find((event) => event.type === "turn.steered" && event.commandId === job.pending_command_id);
      const turn = mine?.turn ?? (steered?.type === "turn.steered" ? steered.turn : undefined);
      if (turn === undefined || !endOf(turn)) return keep("a send to this job is unfinished");
      latest = Math.max(latest, turn);
    }
    // A usage-limit or backoff wait the host logged and never followed with an end or a continuation
    // is still waiting (a later host may restore it): never prune it.
    const waited = events.findLast((event) => event.type === "turn.waiting");
    if (waited?.type === "turn.waiting" && !endOf(waited.turn) && !accepted.some((event) => event.turn > waited.turn)) {
      return keep(`turn ${waited.turn} is waiting to retry`, "waiting");
    }
    const ended = endOf(latest);
    if (latest > (job.turn ?? 0) || status === "running" || status === "blocked" || status === "waiting") {
      if (ended?.type !== "turn.ended") {
        return keep(latest > (job.turn ?? 0) ? `turn ${latest} from the worker pane has not ended` : `job is ${status}`);
      }
      status = endStatus(ended);
    }
    for (const event of events) at = Math.max(at, Date.parse(event.at));
  }
  if (nonTerminal.some((s) => s === status)) return keep(`job is ${status}`, status);
  if (!Number.isFinite(at)) return keep("no valid time to compare with the cutoff", status);

  if (job.block_id) {
    const pane = await paneState(ctx.rex, job.block_id);
    if (pane === "open") return keep(`pane ${job.block_id} is still open`, status);
    if (pane === "unknown") return keep(`Rex could not confirm pane ${job.block_id} is closed`, status);
  }
  for (const dir of [job.job_dir, join(ctx.stateDir, "hosts", job.id)]) {
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) return keep(`${dir} is not a plain folder`, status);
  }
  return { status, at, ...(epoch !== undefined ? { epoch } : {}) };
}

/** The state folder must be canonical, and its jobs, hosts, and stops folders real folders, not links elsewhere. */
function checkRoots(stateDir: string): void {
  if (realpathSync(stateDir) !== stateDir) throw new Error(`state folder ${stateDir} is not a canonical path; nothing was pruned`);
  for (const name of ["jobs", "hosts", "stops"]) checkRoot(stateDir, name);
}

function checkRoot(stateDir: string, name: string): void {
  const entry = lstatSync(join(stateDir, name), { throwIfNoEntry: false });
  if (entry && (entry.isSymbolicLink() || !entry.isDirectory())) {
    throw new Error(`${join(stateDir, name)} is not a plain folder; nothing was pruned`);
  }
}

/** The space the job's stop record uses, counted like diskUsage. Only a plain file is ever removed, so only it counts. */
function stopRecordBytes(stateDir: string, id: string): number {
  try {
    const entry = lstatSync(stopRecordPath(stateDir, id), { throwIfNoEntry: false });
    return entry?.isFile() ? entry.blocks * 512 : 0;
  } catch {
    return 0;
  }
}

/** Unlink the job's one stop record. Never recursive: anything but a plain file is reported and left. */
function removeStopRecord(stateDir: string, id: string): { freed: number; error?: string } {
  const path = stopRecordPath(stateDir, id);
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return { freed: 0 };
    if (!entry.isFile()) return { freed: 0, error: `${path} is not a plain file, so it is left; remove it by hand` };
    unlinkSync(path);
    return { freed: entry.blocks * 512 };
  } catch (error) {
    if (missing(error)) return { freed: 0 };
    return { freed: 0, error: `${path} is left; remove it by hand: ${message(error)}` };
  }
}

/** A host folder that any current row's job or host folder overlaps is not an orphan. */
function claimedByRow(ctx: Ctx, dir: string): boolean {
  try {
    return ctx.store.list().some((row) =>
      [resolve(row.job_dir), resolve(ctx.stateDir, "hosts", row.id)].some((path) => inside(path, dir) || inside(dir, path)));
  } catch {
    return true;
  }
}

/**
 * Remove finished jobs last active before now minus olderThanMs: the row, then the job and host
 * folders. Then remove host folders no row claims whose process is gone, and VACUUM.
 */
export async function prune(ctx: Ctx, { olderThanMs, dryRun }: { olderThanMs: number; dryRun: boolean }): Promise<PruneReport> {
  checkRoots(ctx.stateDir);
  // A Rex that can't answer would make every pane look closed.
  if (await paneState(ctx.rex, ctx.parentBlock) !== "open") {
    throw new Error(`Rex did not confirm this pane (${ctx.parentBlock}) exists, so open worker panes can't be checked; nothing was pruned`);
  }
  const cutoff = (ctx.now?.() ?? new Date()).getTime() - olderThanMs;
  const report = emptyReport(cutoff, dryRun);

  for (const row of ctx.store.list()) {
    // The row's own times are a lower bound on its last activity, so newer rows can be skipped.
    // An unparseable time makes this NaN, which is never skipped here and is kept by judge.
    const own = Math.max(...[row.created_at, row.sent_at, row.finished_at].filter((t) => t !== null).map(Date.parse));
    if (own >= cutoff) continue;
    let verdict: Verdict;
    try {
      verdict = await judge(ctx, row);
    } catch (error) {
      verdict = { keep: `could not check: ${message(error)}`, status: row.status };
    }
    if (verdict.keep === undefined && verdict.at >= cutoff) {
      verdict = { keep: `active after the cutoff, at ${new Date(verdict.at).toISOString()}`, status: verdict.status };
    }
    if (verdict.keep !== undefined) {
      report.kept.push({ id: row.id, status: verdict.status, reason: verdict.keep });
      continue;
    }
    const entry = { id: row.id, status: verdict.status, finished_at: new Date(verdict.at).toISOString(), bytes: 0 };
    if (dryRun) {
      entry.bytes = diskUsage(row.job_dir) + diskUsage(join(ctx.stateDir, "hosts", row.id)) + stopRecordBytes(ctx.stateDir, row.id);
    } else {
      const outcome = await removeJob(ctx, row.id, cutoff);
      report.errors.push(...outcome.errors);
      if (outcome.kept) report.kept.push({ id: row.id, status: row.status, reason: outcome.kept });
      if (!outcome.deleted) continue;
      entry.bytes = outcome.freed;
    }
    report.jobs.push(entry);
    report.bytes += entry.bytes;
  }

  const hosts = join(ctx.stateDir, "hosts");
  let names: string[] = [];
  try {
    names = readdirSync(hosts);
  } catch (error) {
    if (!missing(error)) report.errors.push(`${hosts}: ${message(error)}`);
  }
  for (const id of names.filter(isJobId)) {
    const dir = join(hosts, id);
    try {
      if (!lstatSync(dir).isDirectory()) continue;
      const { events, epoch, live } = hostEvidence(dir);
      // Asked again for each folder: launch writes the row before it makes the host folder.
      if (live || report.jobs.some((j) => j.id === id) || claimedByRow(ctx, dir)) continue;
      if (dryRun) {
        const bytes = diskUsage(dir);
        report.orphan_hosts.push({ id, bytes });
        report.bytes += bytes;
        continue;
      }
      try {
        removeDeadSocket(dir, events, epoch);
      } catch (error) {
        // Keep the folder, and with it the socket identity, so a later prune can retry.
        report.errors.push(`${dir}: its socket could not be removed, so the folder is kept: ${message(error)}`);
        continue;
      }
      const removed = removeTree(dir);
      if (removed.error) report.errors.push(removed.error);
      report.orphan_hosts.push({ id, bytes: removed.freed });
      report.bytes += removed.freed;
    } catch (error) {
      if (!missing(error)) report.errors.push(`${dir}: ${message(error)}`); // ENOENT: another prune got there first.
    }
  }

  report.size = `about ${formatBytes(report.bytes)}`;
  if (!dryRun) {
    const before = databaseBytes(ctx.stateDir);
    let checkpoint: "done" | "busy" = "busy";
    try {
      checkpoint = ctx.store.vacuum() ? "done" : "busy";
    } catch (error) {
      report.errors.push(`VACUUM: ${message(error)}`);
    }
    report.database = { before, after: databaseBytes(ctx.stateDir), wal_checkpoint: checkpoint };
  }
  return report;
}

/** Why a host folder judged at `epoch` now belongs to a newer epoch, or null when it does not. */
function newerEpoch(hostDir: string, epoch: number): string | null {
  try {
    const lease = readHostLease(hostDir)?.epoch ?? 1;
    if (lease !== epoch) return `host epoch ${lease} took over during prune`;
    const claimed = claimedEpochs(hostDir).at(-1);
    if (claimed !== undefined && claimed > epoch) return `host epoch ${claimed} claimed the job during prune`;
  } catch (error) {
    return `host lease can't be read: ${message(error)}`;
  }
  return null;
}

/** Check the job again under its pane lock, delete the row if no column changed, then its folders. */
async function removeJob(ctx: Ctx, id: string, cutoff: number): Promise<{
  deleted: boolean; freed: number; errors: string[]; kept?: string;
}> {
  const result = { deleted: false, freed: 0, errors: [] as string[] };
  let release: () => void;
  try {
    release = await takeLock(paneLockDirectory(ctx.stateDir, id));
  } catch (error) {
    return { ...result, kept: `job is locked by another rex-pack command: ${message(error)}` };
  }
  let job: Job;
  let epoch = 1;
  try {
    const snapshot = ctx.store.snapshot(id);
    if (!snapshot) return result; // Another prune removed it.
    job = Store.decode(snapshot);
    const verdict = await judge(ctx, job);
    if (verdict.keep !== undefined) return { ...result, kept: verdict.keep };
    if (verdict.at >= cutoff) return { ...result, kept: "became active during prune" };
    epoch = verdict.epoch ?? 1;
    // The stop record goes after the row, so its folder must still be a real one before the row does.
    checkRoot(ctx.stateDir, "stops");
    const hostDir = join(ctx.stateDir, "hosts", id);
    // Judging awaited Rex. A newer epoch that claimed or took over the folder meanwhile owns the
    // job now: checked last, right before the row goes, so a takeover keeps the whole job. The check,
    // the row delete, and the folder removal all happen under the host's lease lock, which a takeover
    // holds to claim or publish, so no takeover lands between the check and the removal.
    const remove = (): typeof result & { kept?: string } => {
      if (job.transport === "host") {
        const takeover = newerEpoch(hostDir, epoch);
        if (takeover) return { ...result, kept: takeover };
      }
      if (!ctx.store.deleteIfUnchanged(snapshot)) return { ...result, kept: "the row changed during prune" };
      return removeFolders(ctx, job, hostDir, epoch);
    };
    return job.transport === "host" && existsSync(hostDir) ? withLeaseLock(hostDir, remove) : remove();
  } catch (error) {
    return { ...result, errors: [`${id}: the row could not be deleted, so the job is kept: ${message(error)}`] };
  } finally {
    release();
  }
}

/** The row is gone: remove the job's folders and stop record. Anything left is reported with its path, so it can be removed by hand. */
function removeFolders(ctx: Ctx, job: Job, hostDir: string, epoch: number): { deleted: boolean; freed: number; errors: string[] } {
  const result = { deleted: true, freed: 0, errors: [] as string[] };
  let removeHost = true;
  try {
    // Fails, keeping the folder, if a newer epoch claimed it after the job was judged.
    removeDeadSocket(hostDir, readEvents(hostDir), epoch);
  } catch (error) {
    if (!missing(error)) {
      removeHost = false;
      result.errors.push(`${hostDir}: its socket could not be removed, so the folder is kept for a later prune: ${message(error)}`);
    }
  }
  // The lease lock this prune holds lives in the host folder; it is not the job's space.
  const lock = removeHost ? diskUsage(leaseLockDirectory(hostDir)) : 0;
  result.freed -= lock;
  for (const dir of removeHost ? [job.job_dir, hostDir] : [job.job_dir]) {
    const removed = removeTree(dir);
    result.freed += removed.freed;
    if (removed.error) result.errors.push(removed.error);
  }
  // The stop record only matters while the row exists.
  const removed = removeStopRecord(ctx.stateDir, job.id);
  result.freed += removed.freed;
  if (removed.error) result.errors.push(removed.error);
  return result;
}
