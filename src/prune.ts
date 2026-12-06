// Removing old job state on request. Checks are read-only; anything prune can't confirm keeps the job.
import { lstatSync, readdirSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { isJobId, isPathComponent, LegacyHostError, stopRecordPath, takeJobLock, withLeaseLock } from "./host/state.ts";
import { worktreeOf } from "./jobs.ts";
import { type Ctx, nonTerminal } from "./lifecycle.ts";
import { paneState } from "./rex.ts";
import { type Job, type JobStatus, Store } from "./store.ts";
import { inside } from "./sys/fs.ts";
import type { PruneInspection } from "./transport.ts";
import { transportFor } from "./transport.ts";
import { hostEvidence, recheckHost, removeDeadSocket } from "./transports/host-prune.ts";

export const DEFAULT_PRUNE_AGE = "30d";
const PRUNE_HINT_BYTES = 500 * 1024 * 1024;

interface PrunedJob {
  id: string;
  status: JobStatus;
  finished_at: string;
  bytes: number;
}

interface KeptJob {
  id: string;
  status: JobStatus;
  reason: string;
}

export interface PruneReport {
  dry_run: boolean;
  cutoff: string;
  jobs: PrunedJob[];
  kept: KeptJob[];
  orphan_hosts: { id: string; bytes: number }[];
  /** Folder space freed (on a dry run, the space the folders use). The database shrinks separately. */
  bytes: number;
  size: string;
  /** Database size before and after VACUUM. `wal_checkpoint` is "busy" when a reader held it off. */
  database: { before: number; after: number; wal_checkpoint: "done" | "busy" } | null;
  errors: string[];
}

/** Disk use of a file or folder tree, in bytes (allocated blocks, as `du` counts them). */
function diskUsage(path: string): number {
  let entry: ReturnType<typeof lstatSync>;
  try {
    entry = lstatSync(path);
  } catch {
    return 0;
  }
  let total = entry.blocks * 512;
  if (entry.isDirectory()) {
    let names: string[];
    try {
      names = readdirSync(path);
    } catch {
      names = [];
    }
    for (const name of names) total += diskUsage(join(path, name));
  }
  return total;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const databaseFiles = (stateDir: string) =>
  ["jobs.sqlite", "jobs.sqlite-wal", "jobs.sqlite-shm"].map((f) => join(stateDir, f));
const databaseBytes = (stateDir: string) => databaseFiles(stateDir).reduce((sum, f) => sum + diskUsage(f), 0);

function prunableBytes(stateDir: string): number {
  return diskUsage(join(stateDir, "jobs")) + diskUsage(join(stateDir, "hosts")) + databaseBytes(stateDir);
}

/** One line for `launch` once the state passes the threshold, else null. */
export function pruneHint(stateDir: string, threshold = PRUNE_HINT_BYTES): string | null {
  const bytes = prunableBytes(stateDir);
  if (bytes < threshold) return null;
  return `rex-pack state is ${Math.round(bytes / (1024 * 1024))} MB; \`rex-pack prune\` frees old jobs.`;
}

export function emptyReport(cutoff: number, dryRun: boolean): PruneReport {
  return {
    dry_run: dryRun,
    cutoff: new Date(cutoff).toISOString(),
    jobs: [],
    kept: [],
    orphan_hosts: [],
    bytes: 0,
    size: "about 0 B",
    database: null,
    errors: [],
  };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

function removeTree(path: string): { freed: number; error?: string } {
  const before = diskUsage(path);
  try {
    rmSync(path, { recursive: true, force: true });
    return { freed: before };
  } catch (error) {
    return {
      freed: Math.max(0, before - diskUsage(path)),
      error: `${path} is left; remove it by hand: ${message(error)}`,
    };
  }
}

type Verdict = PruneInspection;

/** Whether prune may remove this row, and when the job last did anything. Read-only. */
async function judge(ctx: Ctx, job: Job): Promise<Verdict> {
  const keep = (reason: string, status = job.status): Verdict => ({ keep: reason, status });
  // Any single path component will do: the folder checks below still pin jobs/<id>.
  if (!isPathComponent(job.id)) return keep("job ID is not a plain folder name");
  for (const [field, value] of [
    ["created_at", job.created_at],
    ["sent_at", job.sent_at],
    ["finished_at", job.finished_at],
  ] as const) {
    if (value !== null && !Number.isFinite(Date.parse(value))) return keep(`${field} is not a valid time: ${value}`);
  }
  if (job.job_dir !== join(ctx.stateDir, "jobs", job.id))
    return keep(`job folder ${job.job_dir} is not ${join(ctx.stateDir, "jobs", job.id)}`);
  if (job.status === "launching") return keep("job is launching");
  const wt = worktreeOf(job);
  if (wt) return keep(`worktree ${wt.path} is still recorded; run \`rex-pack cleanup ${job.id}\` first`);
  const at = Math.max(...[job.created_at, job.sent_at, job.finished_at].filter((t) => t !== null).map(Date.parse));
  const verdict = transportFor(job, ctx).inspectForPrune(ctx, job, at);
  if (verdict.keep !== undefined) return verdict;
  const { status } = verdict;
  if (nonTerminal.some((s) => s === status)) return keep(`job is ${status}`, status);
  if (!Number.isFinite(verdict.at)) return keep("no valid time to compare with the cutoff", status);
  if (job.block_id) {
    const pane = await paneState(ctx.rex, job.block_id);
    if (pane === "open") return keep(`pane ${job.block_id} is still open`, status);
    if (pane === "unknown") return keep(`Rex could not confirm pane ${job.block_id} is closed`, status);
  }
  for (const dir of [job.job_dir, join(ctx.stateDir, "hosts", job.id)]) {
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) return keep(`${dir} is not a plain folder`, status);
  }
  return verdict;
}

/** The state folder must be canonical, and its jobs, hosts, and stops folders real folders, not links elsewhere. */
function checkRoots(stateDir: string): void {
  if (realpathSync(stateDir) !== stateDir)
    throw new Error(`state folder ${stateDir} is not a canonical path; nothing was pruned`);
  for (const name of ["jobs", "hosts", "stops"]) checkRoot(stateDir, name);
}

function checkRoot(stateDir: string, name: string): void {
  const entry = lstatSync(join(stateDir, name), { throwIfNoEntry: false });
  if (entry && (entry.isSymbolicLink() || !entry.isDirectory())) {
    throw new Error(`${join(stateDir, name)} is not a plain folder; nothing was pruned`);
  }
}

/** The stop record's space; only a plain file is ever removed, so only it counts. */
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

function claimedByRow(ctx: Ctx, dir: string): boolean {
  try {
    return ctx.store
      .list()
      .some((row) =>
        [resolve(row.job_dir), resolve(ctx.stateDir, "hosts", row.id)].some(
          (path) => inside(path, dir) || inside(dir, path),
        ),
      );
  } catch {
    return true;
  }
}

/** Remove finished jobs last active before the cutoff, then orphan host folders, then VACUUM. */
export async function prune(
  ctx: Ctx,
  { olderThanMs, dryRun }: { olderThanMs: number; dryRun: boolean },
): Promise<PruneReport> {
  checkRoots(ctx.stateDir);
  // SAFETY: a Rex that can't answer would make every pane look closed.
  const rexUp = ctx.rex.reachable ? await ctx.rex.reachable() : (await paneState(ctx.rex, ctx.parentBlock)) === "open";
  if (!rexUp) {
    if (ctx.rex.reachable)
      throw new Error("Rex Server did not answer, so open worker panes can't be checked; nothing was pruned");
    throw new Error(
      `Rex did not confirm this pane (${ctx.parentBlock}) exists, so open worker panes can't be checked; nothing was pruned`,
    );
  }
  const cutoff = (ctx.now?.() ?? new Date()).getTime() - olderThanMs;
  const report = emptyReport(cutoff, dryRun);

  for (const row of ctx.store.list()) {
    // A lower bound on last activity; an unparseable time is NaN, never skipped, and kept by judge.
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
      entry.bytes =
        diskUsage(row.job_dir) + diskUsage(join(ctx.stateDir, "hosts", row.id)) + stopRecordBytes(ctx.stateDir, row.id);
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
      const { events, epoch, newest, live } = hostEvidence(dir);
      if (live || report.jobs.some((j) => j.id === id) || claimedByRow(ctx, dir)) continue;
      if (dryRun) {
        const bytes = diskUsage(dir);
        report.orphan_hosts.push({ id, bytes });
        report.bytes += bytes;
        continue;
      }
      // SAFETY: final checks and removal run under the lease lock a host holds to claim or publish.
      const removed = withLeaseLock(dir, (): ReturnType<typeof removeTree> | null => {
        if (claimedByRow(ctx, dir) || recheckHost(dir, epoch, newest)) return null;
        try {
          removeDeadSocket(dir, events, epoch);
        } catch (error) {
          report.errors.push(`${dir}: its socket could not be removed, so the folder is kept: ${message(error)}`);
          return null;
        }
        return recheckHost(dir, epoch, newest) ? null : removeTree(dir);
      });
      if (!removed) continue;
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

/** Check the job again under its pane lock, delete the row if no column changed, then its folders. */
async function removeJob(
  ctx: Ctx,
  id: string,
  cutoff: number,
): Promise<{
  deleted: boolean;
  freed: number;
  errors: string[];
  kept?: string;
}> {
  const result = { deleted: false, freed: 0, errors: [] as string[] };
  let release: () => void;
  try {
    release = await takeJobLock(ctx.stateDir, id, "pane");
  } catch (error) {
    if (error instanceof LegacyHostError) return { ...result, kept: error.message };
    return { ...result, kept: `job is locked by another rex-pack command: ${message(error)}` };
  }
  try {
    const snapshot = ctx.store.snapshot(id);
    if (!snapshot) return result; // Another prune removed it.
    const job = Store.decode(snapshot);
    const verdict = await judge(ctx, job);
    if (verdict.keep !== undefined) return { ...result, kept: verdict.keep };
    if (verdict.at >= cutoff) return { ...result, kept: "became active during prune" };
    // The stop record goes after the row, so its folder must still be a real one before the row does.
    checkRoot(ctx.stateDir, "stops");
    // SAFETY: the transport's recheck runs last, inside its own lock, right before the row goes.
    const remove = (): typeof result & { kept?: string } => {
      const kept = verdict.recheck?.();
      if (kept) return { ...result, kept };
      if (!ctx.store.deleteIfUnchanged(snapshot)) return { ...result, kept: "the row changed during prune" };
      return removeFolders(ctx, job, verdict.folders?.() ?? { remove: [join(ctx.stateDir, "hosts", id)] });
    };
    return verdict.locked ? verdict.locked(remove) : remove();
  } catch (error) {
    return { ...result, errors: [`${id}: the row could not be deleted, so the job is kept: ${message(error)}`] };
  } finally {
    release();
  }
}

/** The row is gone: remove the job's folders and stop record. Anything left is reported with its path. */
function removeFolders(ctx: Ctx, job: Job, extra: { remove: string[]; error?: string }) {
  const result = { deleted: true, freed: 0, errors: extra.error ? [extra.error] : ([] as string[]) };
  for (const dir of [job.job_dir, ...extra.remove]) {
    const removed = removeTree(dir);
    result.freed += removed.freed;
    if (removed.error) result.errors.push(removed.error);
  }
  const removed = removeStopRecord(ctx.stateDir, job.id);
  result.freed += removed.freed;
  if (removed.error) result.errors.push(removed.error);
  return result;
}
