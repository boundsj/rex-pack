// Removing old job state, only when someone asks for it. Nothing here runs on its own.
//
// Every check is read-only, so a dry run changes nothing, and anything prune can't confirm keeps
// the job. A real run checks each job again under its pane lock, deletes the row only if it still
// matches, and removes folders after that. A folder left by a failed removal has no row, so a
// later prune sweeps it as an orphan.
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { recordedSocketIdentity, socketIdentity } from "./host/control.ts";
import { readEvents } from "./host/eventlog.ts";
import { hostAlive, hostDirectory, isJobId, paneLockDirectory } from "./host/hoststate.ts";
import type { LogEvent } from "./host/protocol.ts";
import { nonTerminal, takeLock, worktreeOf, type Ctx } from "./jobs.ts";
import type { Rex } from "./rex.ts";
import type { Job, JobStatus } from "./store.ts";
import { providerExitUnconfirmed } from "./transports/host.ts";
import { integration } from "./worktrees.ts";

export const DEFAULT_PRUNE_AGE = "30d";
export const PRUNE_HINT_BYTES = 500 * 1024 * 1024;
/** An orphan job folder must be at least this old, since launch makes the folder before its row. */
const ORPHAN_JOB_MIN_AGE_MS = 10 * 60_000;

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
  /** Job folders with no job row, such as one left by an interrupted prune or launch. */
  orphan_jobs: { id: string; bytes: number }[];
  /** Folder space freed. The database shrinks separately (see `database`). */
  bytes: number;
  /** `bytes` for people, e.g. "about 12.4 MB". */
  size: string;
  /** Database size before and after VACUUM. `wal_checkpoint` is "busy" when a reader held it off. */
  database: { before: number; after: number; wal_checkpoint: "done" | "busy" } | null;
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

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

async function paneState(rex: Rex, block: string): Promise<"open" | "gone" | "unknown"> {
  try {
    // Without a three-way lookup, "not listed" can't be told apart from "Rex failed".
    if (!rex.lookup) return (await rex.exists(block)) ? "open" : "unknown";
    return await rex.lookup(block);
  } catch {
    return "unknown";
  }
}

/** A process group still has members. EPERM means it exists but isn't ours, which still counts. */
function groupPresent(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

interface HostEvidence {
  events: LogEvent[];
  /** Why the host folder must stay, or null. */
  live: string | null;
}

/** Read-only look at a host folder: is the host, or the provider it started, possibly still running? */
function hostEvidence(hostDir: string): HostEvidence {
  let events: LogEvent[];
  try {
    events = readEvents(hostDir);
  } catch (error) {
    return { events: [], live: `host log can't be read: ${message(error)}` };
  }
  const started = events.find((event) => event.type === "host.started");
  if (started && hostAlive(started)) return { events, live: "host process is still running" };
  if (providerExitUnconfirmed(events)) return { events, live: "provider exit is unconfirmed" };
  const group = events.findLast((event) => event.type === "provider.spawned");
  if (group && groupPresent(group.pgid)) return { events, live: `provider process group ${group.pgid} is still running` };
  return { events, live: null };
}

/** The socket the host recorded, removed only if it is still the one the host made. */
function removeDeadSocket(hostDir: string, events: LogEvent[]): void {
  const started = events.find((event) => event.type === "host.started");
  if (!started) return;
  const path = started.socketPath ?? join(hostDir, "host.sock");
  const expected = recordedSocketIdentity(hostDir);
  if (expected && socketIdentity(path) === expected) rmSync(path, { force: true });
}

type Verdict =
  | { keep: string; status: JobStatus }
  | { keep?: undefined; status: JobStatus; at: number };

const time = (iso: string | null) => (iso ? Date.parse(iso) : Number.NEGATIVE_INFINITY);

/** Whether prune may remove this row, and when the job last did anything. Read-only. */
async function judge(ctx: Ctx, job: Job): Promise<Verdict> {
  const keep = (reason: string, status = job.status): Verdict => ({ keep: reason, status });
  if (!isJobId(job.id)) return keep("job ID is not a plain folder name");
  if (job.job_dir !== join(ctx.stateDir, "jobs", job.id)) return keep(`job folder ${job.job_dir} is not ${join(ctx.stateDir, "jobs", job.id)}`);
  if (job.status === "launching") return keep("job is launching");
  if (job.pending_command_id && job.transport !== "host") return keep("a send to this job is unfinished");

  let status = job.status;
  let at = Math.max(time(job.created_at), time(job.sent_at), time(job.finished_at));
  if (job.transport === "host") {
    const { events, live } = hostEvidence(hostDirectory(ctx.stateDir, job.id));
    if (live) return keep(live);
    // A turn started in the worker pane is in the log but not the row.
    const accepted = events.findLast((event) => event.type === "turn.accepted");
    const latest = Math.max(job.turn ?? 0, accepted?.type === "turn.accepted" ? accepted.turn : 0);
    const ended = events.find((event) => event.type === "turn.ended" && event.turn === latest);
    if (latest > (job.turn ?? 0) && !ended) return keep(`turn ${latest} from the worker pane has not ended`);
    // A send the log never accepted may still be on its way to the host.
    if (job.pending_command_id && latest === (job.turn ?? 0)) return keep("a send to this job is unfinished");
    if (status === "running" || status === "blocked") {
      // Nobody waited for the end, but the host logged it and has exited.
      if (ended?.type !== "turn.ended") return keep(`job is ${status}`);
      status = ended.status === "completed" ? (ended.report ? "done" : "no_result") : "error";
    }
    for (const event of events) at = Math.max(at, Date.parse(event.at));
  }
  if (nonTerminal.some((s) => s === status)) return keep(`job is ${status}`, status);

  if (job.block_id) {
    const pane = await paneState(ctx.rex, job.block_id);
    if (pane === "open") return keep(`pane ${job.block_id} is still open`, status);
    if (pane === "unknown") return keep(`Rex could not confirm pane ${job.block_id} is closed`, status);
  }
  const wt = worktreeOf(job);
  if (wt) {
    let check;
    try {
      check = integration(wt);
    } catch (error) {
      return keep(`worktree ${wt.path} could not be checked: ${message(error)}`, status);
    }
    return keep(check.integrated
      ? `worktree ${wt.path} is still recorded; run \`rex-pack cleanup ${job.id}\` first`
      : `worktree kept by cleanup: ${check.reason.split("\n")[0]}`, status);
  }
  for (const dir of [job.job_dir, hostDirectory(ctx.stateDir, job.id)]) {
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) return keep(`${dir} is not a plain folder`, status);
  }
  return { status, at };
}

/** The state folder and its jobs and hosts folders must be real folders, not links elsewhere. */
function checkRoots(stateDir: string): void {
  if (realpathSync(stateDir) !== stateDir) throw new Error(`state folder ${stateDir} is not a canonical path; nothing was pruned`);
  for (const name of ["jobs", "hosts"]) {
    const entry = lstatSync(join(stateDir, name), { throwIfNoEntry: false });
    if (entry && (entry.isSymbolicLink() || !entry.isDirectory())) {
      throw new Error(`${join(stateDir, name)} is not a plain folder; nothing was pruned`);
    }
  }
}

const folders = (root: string) => (existsSync(root) ? readdirSync(root) : []).filter(isJobId);

/**
 * Remove finished jobs last active before now minus olderThanMs: the row, then the job and host
 * folders. Then remove orphan host and job folders, and VACUUM.
 */
export async function prune(ctx: Ctx, { olderThanMs, dryRun }: { olderThanMs: number; dryRun: boolean }): Promise<PruneReport> {
  checkRoots(ctx.stateDir);
  // A Rex that can't answer would make every pane look closed.
  if (await paneState(ctx.rex, ctx.parentBlock) !== "open") {
    throw new Error(`Rex did not confirm this pane (${ctx.parentBlock}) exists, so open worker panes can't be checked; nothing was pruned`);
  }
  const now = (ctx.now?.() ?? new Date()).getTime();
  const cutoff = now - olderThanMs;
  const report: PruneReport = {
    dry_run: dryRun, cutoff: new Date(cutoff).toISOString(), jobs: [], kept: [], orphan_hosts: [], orphan_jobs: [],
    bytes: 0, size: "", database: null, errors: [],
  };

  for (const row of ctx.store.list()) {
    // The row's own times are a lower bound on its last activity, so newer rows can be skipped.
    if (Math.max(time(row.created_at), time(row.sent_at), time(row.finished_at)) >= cutoff) continue;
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
    const hostDir = hostDirectory(ctx.stateDir, row.id);
    const bytes = diskUsage(row.job_dir) + diskUsage(hostDir);
    if (!dryRun) {
      const outcome = await removeJob(ctx, row, cutoff, hostDir);
      if (outcome.kept) {
        report.kept.push({ id: row.id, status: row.status, reason: outcome.kept });
        continue;
      }
      if (outcome.error) report.errors.push(`${row.id}: ${outcome.error}`);
    }
    report.jobs.push({ id: row.id, status: verdict.status, finished_at: new Date(verdict.at).toISOString(), bytes });
    report.bytes += bytes;
  }

  const listed = new Set(report.jobs.map((j) => j.id));
  const orphan = (id: string) => {
    if (listed.has(id)) return false;
    // Ask the database again right before acting: launch writes the row before either folder.
    try {
      return ctx.store.find(id) === null;
    } catch {
      return false;
    }
  };
  for (const id of folders(join(ctx.stateDir, "hosts"))) {
    const dir = hostDirectory(ctx.stateDir, id);
    if (!lstatSync(dir).isDirectory()) continue;
    const { events, live } = hostEvidence(dir);
    if (live || !orphan(id)) continue;
    const bytes = diskUsage(dir);
    if (!dryRun) {
      try {
        removeDeadSocket(dir, events);
        rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        report.errors.push(`hosts/${id}: ${message(error)}`);
        continue;
      }
    }
    report.orphan_hosts.push({ id, bytes });
    report.bytes += bytes;
  }
  for (const id of folders(join(ctx.stateDir, "jobs"))) {
    const dir = join(ctx.stateDir, "jobs", id);
    const entry = lstatSync(dir);
    if (!entry.isDirectory() || entry.mtimeMs >= Math.min(cutoff, now - ORPHAN_JOB_MIN_AGE_MS) || !orphan(id)) continue;
    const bytes = diskUsage(dir);
    if (!dryRun) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        report.errors.push(`jobs/${id}: ${message(error)}`);
        continue;
      }
    }
    report.orphan_jobs.push({ id, bytes });
    report.bytes += bytes;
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

/** Check the job again under its pane lock, delete the row if unchanged, then its folders. */
async function removeJob(ctx: Ctx, row: Job, cutoff: number, hostDir: string): Promise<{ kept?: string; error?: string }> {
  let release: () => void;
  try {
    release = await takeLock(paneLockDirectory(ctx.stateDir, row.id));
  } catch (error) {
    return { kept: `could not lock the job: ${message(error)}` };
  }
  try {
    const current = ctx.store.find(row.id);
    if (!current) return { kept: "the row disappeared during prune" };
    const verdict = await judge(ctx, current);
    if (verdict.keep !== undefined) return { kept: verdict.keep };
    if (verdict.at >= cutoff) return { kept: "became active during prune" };
    if (!ctx.store.deleteIf(current)) return { kept: "the row changed during prune" };
  } catch (error) {
    return { kept: `could not delete the row: ${message(error)}` };
  } finally {
    release();
  }
  // The row is gone. Anything left below has no row and is swept by a later prune.
  try {
    removeDeadSocket(hostDir, readEvents(hostDir));
  } catch {}
  try {
    rmSync(row.job_dir, { recursive: true, force: true });
    rmSync(hostDir, { recursive: true, force: true });
  } catch (error) {
    return { error: `row deleted, but a folder remains for the next prune: ${message(error)}` };
  }
  return {};
}
