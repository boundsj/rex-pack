// Removing old job state, only when someone asks for it. Nothing here runs on its own.
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readEvents } from "./host/eventlog.ts";
import { hostAlive, hostDirectory } from "./host/hoststate.ts";
import { liveStatus, nonTerminal, worktreeOf, type Ctx } from "./jobs.ts";
import type { Job } from "./store.ts";
import { integration } from "./worktrees.ts";

export const DEFAULT_PRUNE_AGE = "30d";
export const PRUNE_HINT_BYTES = 500 * 1024 * 1024;

export interface PrunedJob {
  id: string;
  status: Job["status"];
  finished_at: string;
  bytes: number;
}

export interface KeptJob {
  id: string;
  status: Job["status"];
  reason: string;
}

export interface PruneReport {
  dry_run: boolean;
  cutoff: string;
  /** Jobs removed, or that would be removed on a dry run. */
  jobs: PrunedJob[];
  /** Jobs older than the cutoff that prune leaves alone, and why. */
  kept: KeptJob[];
  /** Host folders with no job row and no live host process. */
  orphan_hosts: { id: string; bytes: number }[];
  bytes: number;
  /** `bytes` for people, e.g. "12.4 MB". */
  size: string;
  database: { before: number; after: number } | null;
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
    for (const name of readdirSync(path)) total += diskUsage(join(path, name));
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

/** The host process recorded in the folder is still running. No `host.started` means it never ran or is gone. */
function hostRunning(hostDir: string): boolean {
  try {
    const started = readEvents(hostDir).find((event) => event.type === "host.started");
    return started !== undefined && hostAlive(started);
  } catch {
    return true; // An unreadable log is not evidence the host is gone.
  }
}

function safeHostDir(stateDir: string, id: string): string | null {
  try {
    return hostDirectory(stateDir, id);
  } catch {
    return null;
  }
}

/** Why this job must stay, or null when prune may remove it. */
async function keepReason(ctx: Ctx, job: Job): Promise<string | null> {
  if (nonTerminal.some((status) => status === job.status)) return `job is ${job.status}`;
  if (job.block_id && await ctx.rex.exists(job.block_id)) return `pane ${job.block_id} is still open`;
  const wt = worktreeOf(job);
  if (wt) {
    let check;
    try {
      check = integration(wt);
    } catch (error) {
      return `worktree ${wt.path} could not be checked: ${error instanceof Error ? error.message : String(error)}`;
    }
    return check.integrated
      ? `worktree ${wt.path} is still recorded; run \`rex-pack cleanup ${job.id}\` first`
      : `worktree kept by cleanup: ${check.reason.split("\n")[0]}`;
  }
  const hostDir = safeHostDir(ctx.stateDir, job.id);
  if (job.transport === "host" && hostDir && hostRunning(hostDir)) return "host process is still running";
  if (job.job_dir !== join(ctx.stateDir, "jobs", job.id)) return `job folder ${job.job_dir} is outside ${join(ctx.stateDir, "jobs")}`;
  return null;
}

/**
 * Remove finished jobs whose finish time is before now minus olderThanMs: the job folder, the
 * host folder, and the row. Then remove orphan host folders whose process is gone, and VACUUM.
 */
export async function prune(ctx: Ctx, { olderThanMs, dryRun }: { olderThanMs: number; dryRun: boolean }): Promise<PruneReport> {
  // A Rex that can't answer would make every pane look closed.
  if (!(await ctx.rex.exists(ctx.parentBlock))) {
    throw new Error(`Rex did not confirm this pane (${ctx.parentBlock}) exists, so open worker panes can't be checked; nothing was pruned`);
  }
  const cutoff = new Date((ctx.now?.() ?? new Date()).getTime() - olderThanMs);
  const report: PruneReport = {
    dry_run: dryRun, cutoff: cutoff.toISOString(), jobs: [], kept: [], orphan_hosts: [], bytes: 0, size: "", database: null, errors: [],
  };
  const old = (job: Job) => Date.parse(job.finished_at ?? job.created_at) < cutoff.getTime();
  const remaining = new Set<string>();

  for (const row of ctx.store.list()) {
    remaining.add(row.id);
    if (!old(row)) continue;
    let job: Job;
    let reason: string | null;
    try {
      // The status `rex-pack status` would show: host jobs reconcile with their event log.
      job = (await liveStatus(ctx, row.id)).job;
      reason = old(job) ? await keepReason(ctx, job) : "finished after the cutoff";
    } catch (error) {
      job = row;
      reason = `could not check: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (reason) {
      report.kept.push({ id: job.id, status: job.status, reason });
      continue;
    }
    const hostDir = safeHostDir(ctx.stateDir, job.id);
    const bytes = diskUsage(job.job_dir) + (hostDir ? diskUsage(hostDir) : 0);
    if (!dryRun) {
      try {
        rmSync(job.job_dir, { recursive: true, force: true });
        if (hostDir) rmSync(hostDir, { recursive: true, force: true });
        ctx.store.delete(job.id);
      } catch (error) {
        report.errors.push(`${job.id}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      remaining.delete(job.id);
    }
    report.jobs.push({ id: job.id, status: job.status, finished_at: job.finished_at ?? job.created_at, bytes });
    report.bytes += bytes;
  }

  const hosts = join(ctx.stateDir, "hosts");
  for (const name of existsSync(hosts) ? readdirSync(hosts) : []) {
    const dir = safeHostDir(ctx.stateDir, name);
    if (!dir || remaining.has(name) || report.jobs.some((j) => j.id === name) || hostRunning(dir)) continue;
    const bytes = diskUsage(dir);
    if (!dryRun) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        report.errors.push(`hosts/${name}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
    }
    report.orphan_hosts.push({ id: name, bytes });
    report.bytes += bytes;
  }

  report.size = formatBytes(report.bytes);
  if (!dryRun && report.jobs.length) {
    const before = databaseBytes(ctx.stateDir);
    try {
      ctx.store.vacuum();
    } catch (error) {
      report.errors.push(`VACUUM: ${error instanceof Error ? error.message : String(error)}`);
    }
    report.database = { before, after: databaseBytes(ctx.stateDir) };
  }
  return report;
}
