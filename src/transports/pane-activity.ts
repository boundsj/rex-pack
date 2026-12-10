// A pane worker's last meaningful screen change, kept per turn in <job_dir>/activity.json.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { type Rex, raceRead } from "../rex.ts";
import type { Job } from "../store.ts";
import { paneScreenFingerprint } from "../ui/screen-activity.ts";

export const PaneActivityRecord = z.strictObject({
  seq: z.int().nonnegative(),
  commandId: z.string().nullable(),
  screenHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  lastActivityAt: z.iso.datetime(),
  lastCheckedAt: z.iso.datetime(),
});
export type PaneActivityRecord = z.infer<typeof PaneActivityRecord>;

type ActivityJob = Pick<Job, "job_dir" | "block_id" | "event_seq" | "command_id">;
/** `timeoutMs`: the capture's own bound. `rebaseline`: restart the quiet clock at this capture. */
type Capture = { timeoutMs?: number; signal?: AbortSignal; rebaseline?: boolean };
export type PaneActivityProbe =
  | { ok: false; lastActivityAt: string | null }
  | { ok: true; changed: boolean; baselineReady: boolean; lastActivityAt: string; quietMs: number };

const CAPTURE_MS = 1500;
const MAX_RECORD_BYTES = 4096;
const activityPath = (job: Pick<Job, "job_dir">) => join(job.job_dir, "activity.json");
const quiet = (nowMs: number, at: string) => Math.max(0, nowMs - Date.parse(at));

/** The stored record, or null when it is missing, oversized, not a plain file, or doesn't parse. */
export function readPaneActivity(job: Pick<Job, "job_dir">): PaneActivityRecord | null {
  let fd: number | undefined;
  try {
    fd = openSync(activityPath(job), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return null;
    return PaneActivityRecord.parse(JSON.parse(readFileSync(fd, "utf8")));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The record's last activity, only when it belongs to the job's current turn. */
export function turnActivityAt(job: ActivityJob): string | null {
  const record = readPaneActivity(job);
  return record && record.seq === job.event_seq && record.commandId === job.command_id ? record.lastActivityAt : null;
}

// SAFETY: the worker can write inside job_dir, so the record is staged beside it and renamed in.
function writePaneActivity(job: Pick<Job, "job_dir">, record: PaneActivityRecord): boolean {
  let staging: string | undefined;
  try {
    if (!lstatSync(job.job_dir).isDirectory()) return false;
    staging = mkdtempSync(join(dirname(job.job_dir), ".activity-"));
    const file = join(staging, "activity.json");
    writeFileSync(file, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    renameSync(file, activityPath(job));
    return true;
  } catch {
    return false;
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true });
  }
}

async function captureHash(rex: Rex, block: string, opts: Capture): Promise<string | null> {
  try {
    const deadline = Date.now() + Math.min(CAPTURE_MS, opts.timeoutMs ?? CAPTURE_MS);
    const capture = (stop: AbortSignal) =>
      rex.screen(block, { signal: stop, timeoutMs: Math.max(1, deadline - Date.now()) });
    const read = await raceRead(capture, { deadline, ...(opts.signal ? { signal: opts.signal } : {}) });
    return read === null ? null : paneScreenFingerprint(read.value);
  } catch {
    return null;
  }
}

/** Record the screen right after a prompt was sent as the new turn's baseline. */
export async function seedPaneActivity(rex: Rex, job: ActivityJob & Pick<Job, "sent_at">, nowMs: () => number) {
  if (!job.block_id || !job.sent_at) return;
  const screenHash = await captureHash(rex, job.block_id, {});
  const current = readPaneActivity(job);
  if (current && current.seq >= job.event_seq) return;
  const lastCheckedAt = new Date(nowMs()).toISOString();
  const lastActivityAt = new Date(job.sent_at).toISOString();
  writePaneActivity(job, { seq: job.event_seq, commandId: job.command_id, screenHash, lastActivityAt, lastCheckedAt });
}

/**
 * INVARIANT: a probe only advances the record of the turn it was started for, and never overwrites
 * a record another probe checked after this one began, so concurrent status and wait calls agree.
 */
export async function probePaneActivity(
  rex: Rex,
  job: ActivityJob,
  now: () => number,
  opts: Capture = {},
): Promise<PaneActivityProbe> {
  if (!job.block_id) return { ok: false, lastActivityAt: turnActivityAt(job) };
  const probeStartedAtMs = now();
  const hash = await captureHash(rex, job.block_id, opts);
  const current = readPaneActivity(job);
  const nowMs = now();
  const nowIso = new Date(nowMs).toISOString();
  if (
    current &&
    (current.seq > job.event_seq || (current.seq === job.event_seq && current.commandId !== job.command_id))
  )
    return { ok: false, lastActivityAt: null };
  const mine = current && current.seq === job.event_seq ? current : null;
  if (hash === null) return { ok: false, lastActivityAt: mine?.lastActivityAt ?? null };
  const record = { seq: job.event_seq, commandId: job.command_id, screenHash: hash, lastCheckedAt: nowIso };
  if (opts.rebaseline) {
    writePaneActivity(job, { ...record, lastActivityAt: nowIso });
    return { ok: true, changed: false, baselineReady: true, lastActivityAt: nowIso, quietMs: 0 };
  }
  if (mine && Date.parse(mine.lastCheckedAt) > probeStartedAtMs) {
    const at = mine.lastActivityAt;
    return {
      ok: true,
      changed: false,
      baselineReady: mine.screenHash !== null,
      lastActivityAt: at,
      quietMs: quiet(nowMs, at),
    };
  }
  if (!mine || mine.screenHash === null) {
    writePaneActivity(job, { ...record, lastActivityAt: nowIso });
    return { ok: true, changed: false, baselineReady: false, lastActivityAt: nowIso, quietMs: 0 };
  }
  const changed = hash !== mine.screenHash;
  const lastActivityAt = changed ? nowIso : mine.lastActivityAt;
  writePaneActivity(job, { ...record, lastActivityAt });
  return { ok: true, changed, baselineReady: true, lastActivityAt, quietMs: quiet(nowMs, lastActivityAt) };
}
