// Files rex-pack keeps in a job directory; screen.txt is staged outside the worker's writable job folder.
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Rex, raceRead } from "./rex.ts";
import type { Job } from "./store.ts";

type JobDir = Pick<Job, "job_dir">;
type Deadline = { deadline?: number; signal?: AbortSignal };
export const resultPath = (job: JobDir) => join(job.job_dir, "result.md");
export const briefPath = (job: JobDir) => join(job.job_dir, "brief.md");
export const screenPath = (job: JobDir) => join(job.job_dir, "screen.txt");

const CAPTURE_MS = 1500;

/** Save the pane's last 400 lines as screen.txt; true only if this call wrote it, within 1.5 s/`deadline`/`signal`. */
export async function saveScreen(rex: Rex, job: JobDir, block: string | null, opts: Deadline = {}): Promise<boolean> {
  if (!block) return false;
  try {
    const deadline = Math.min(Date.now() + CAPTURE_MS, opts.deadline ?? Number.POSITIVE_INFINITY);
    const capture = (stop: AbortSignal) =>
      rex.screen(block, { area: "scrollback", signal: stop, timeoutMs: Math.max(1, deadline - Date.now()) });
    const read = await raceRead(capture, { deadline, ...(opts.signal ? { signal: opts.signal } : {}) });
    if (read === null) return false;
    const staging = mkdtempSync(join(dirname(job.job_dir), ".screen-"));
    try {
      const file = join(staging, "screen.txt");
      writeFileSync(file, read.value.split("\n").slice(-400).join("\n"), { flag: "wx", mode: 0o600 });
      renameSync(file, screenPath(job));
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    return true;
  } catch {
    return false;
  }
}
