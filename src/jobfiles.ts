// Files rex-pack keeps in a job directory.
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { within } from "./host/hoststate.ts";
import type { Rex } from "./rex.ts";
import type { Job } from "./store.ts";

export const resultPath = (job: Pick<Job, "job_dir">) => join(job.job_dir, "result.md");
export const briefPath = (job: Pick<Job, "job_dir">) => join(job.job_dir, "brief.md");
export const screenPath = (job: Pick<Job, "job_dir">) => join(job.job_dir, "screen.txt");

/**
 * Save the last 400 lines of the pane as screen.txt. True only when this call wrote it. The pane
 * may already be gone, so errors are swallowed and give false.
 */
export async function saveScreen(rex: Rex, job: Pick<Job, "job_dir">, block: string | null): Promise<boolean> {
  if (!block) return false;
  try {
    const screen = await within(() => rex.screen(block), 1500, "screen capture timed out");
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
