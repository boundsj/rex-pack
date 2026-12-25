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

export function renderBrief(
  task: string,
  job: Pick<Job, "id" | "workdir" | "job_dir" | "branch">,
  includeModelLine: boolean,
  boardQuestions = false,
) {
  const modelInstruction = includeModelLine
    ? ` Start the report with
a line \`Model: <your exact model ID>\` (the model you are actually running on).`
    : "";
  const place = job.branch
    ? `- This directory is in a git worktree made for you alone, on branch \`${job.branch}\`. When you are
  done, commit all your changes on that branch (do not push, merge, or switch branches). The
  requesting agent combines your commits.`
    : `- Other agents may be working in this directory at the same time. Change only the files your task
  covers, and if a file you need looks like it is changing under you, say so in your report.
- Leave git state alone unless the task says otherwise: no commit, stash, reset, checkout, branch
  switch, or rebase. The requesting agent reviews and integrates your changes.`;
  return `# rex-pack task ${job.id}

You are a worker launched by another coding agent through rex-pack. Do the task below in
\`${job.workdir}\`, then write your report.

## Task

${task.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd()}

## Report (required)

When you are finished, or if you cannot finish, write your complete final report as Markdown to
this exact absolute path:

    ${resultPath(job)}

Put everything the requesting agent needs in that file: the answer or summary of what you did,
files you changed, commands you ran and their outcomes, and anything left unresolved. The file
is the only thing returned to the requester; your terminal screen is not.${modelInstruction}

## Rules

- Stay within the task and the directory above. Do not touch other repositories.
${place}
- Do not rename the Rex session or tab.${
    boardQuestions
      ? `
- If the task needs human input, use your structured question tool (request_user_input or
  AskUserQuestion when available). Ask one question at a time with short distinct option labels.
  If unavailable, ask directly in a separate message starting with "Question:" and list the
  choices. Never ask for secrets in chat. Do not poll or simulate a reply.`
      : ""
  }
- Write the report file last, then end your turn without asking follow-up questions.
`;
}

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
