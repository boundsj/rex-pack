// Files rex-pack keeps in a job directory.
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { raceRead, type Rex } from "./rex.ts";
import type { Job } from "./store.ts";

export const resultPath = (job: Pick<Job, "job_dir">) => join(job.job_dir, "result.md");
export const briefPath = (job: Pick<Job, "job_dir">) => join(job.job_dir, "brief.md");
export const screenPath = (job: Pick<Job, "job_dir">) => join(job.job_dir, "screen.txt");

/** The longest a diagnostic screen capture may take. */
const CAPTURE_MS = 1500;

/**
 * Save the last 400 lines of the pane as screen.txt. True only when this call wrote it. The pane
 * may already be gone, so errors are swallowed and give false. The capture ends after 1.5 s, or
 * earlier at `deadline` or when `signal` aborts; a capture that loses is cancelled and its `rex`
 * child reaped before this returns.
 */
export async function saveScreen(
  rex: Rex, job: Pick<Job, "job_dir">, block: string | null, opts: { deadline?: number; signal?: AbortSignal } = {},
): Promise<boolean> {
  if (!block) return false;
  try {
    const deadline = Math.min(Date.now() + CAPTURE_MS, opts.deadline ?? Number.POSITIVE_INFINITY);
    const read = await raceRead((stop) => rex.screen(block, { signal: stop, timeoutMs: Math.max(1, deadline - Date.now()) }), {
      deadline, ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (read === null) return false;
    const screen = read.value;
    // Stage on the same filesystem, outside the worker's writable job directory.
    const staging = mkdtempSync(join(dirname(job.job_dir), ".screen-"));
    try {
      const file = join(staging, "screen.txt");
      writeFileSync(file, screen.split("\n").slice(-400).join("\n"), { flag: "wx", mode: 0o600 });
      renameSync(file, screenPath(job));
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    return true;
  } catch {
    return false;
  }
}
