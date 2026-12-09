// Pull request lookups for worktree branches through the GitHub CLI, bounded in time and concurrency.
import { cleanGitEnv, runSupervised } from "./sys/process.ts";

export interface WtPrInfo {
  number: number;
  state: string;
  is_draft: boolean;
  url: string;
  head_ref_oid: string;
  base: string;
  title: string;
}

export type WtPrLookupResult = { ok: true; pr: WtPrInfo | null } | { ok: false; error: string };

const GH_TIMEOUT_MS = 10_000;
const CONCURRENCY = 6;
const OUTPUT = { cap: 256 * 1024, keep: "stop" as const };
const PR_FIELDS = "state,number,url,headRefOid,headRefName,isDraft,baseRefName,title";

const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";
const NOT_AUTHED_RE = /not logged in|please run:?\s+gh auth login|authentication required|bad credentials|HTTP 401/i;
const NO_GITHUB_RE = /no git remotes|known GitHub host/i;
const NO_GITHUB = "this repository has no GitHub remote";
const SHA_RE = /^[0-9a-f]{40,}$/i;
const NO_PR_RE = /no pull requests? found/i;

export function ghEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child = cleanGitEnv(env);
  delete child.GH_REPO;
  child.GH_PROMPT_DISABLED = "1";
  child.NO_COLOR = "1";
  return child;
}

/** One bounded `gh` call in `mainRoot` with a scrubbed, non-interactive environment. */
export function ghRun(mainRoot: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  return runSupervised("gh", args, {
    cwd: mainRoot,
    env: ghEnv(env),
    timeoutMs: GH_TIMEOUT_MS,
    signal,
    output: OUTPUT,
  });
}

// The supervisor runs gh through /bin/sh, so a missing binary shows up as exit 127 rather than ENOENT.
function startFailure(run: { spawnError: unknown; code: number | null }): string | null {
  if (run.code === 127 || (run.spawnError as NodeJS.ErrnoException | null)?.code === "ENOENT")
    return "gh is not installed";
  return run.spawnError ? "gh failed to start" : null;
}

const cancelled = () => new Error("pull request lookup was cancelled");

/** Whether `gh` is installed and signed in, so PR state can be trusted. */
export async function checkGhAvailable(
  mainRoot: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const run = await ghRun(mainRoot, ["auth", "status"], env, signal);
  if (run.aborted) throw cancelled();
  const failed = startFailure(run);
  if (failed) return { ok: false, reason: failed };
  if (run.timedOut) return { ok: false, reason: "gh auth status timed out" };
  if (run.code !== 0) return { ok: false, reason: "gh is not signed in (run `gh auth login`)" };
  return { ok: true };
}

type Lookup = WtPrLookupResult & { fatal?: string };

function parsePr(branch: string, stdout: string): WtPrLookupResult {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return { ok: false, error: "gh returned unreadable JSON" };
  }
  const { number, state, url, headRefOid, headRefName, isDraft, baseRefName, title } = parsed;
  if (headRefName !== branch) return { ok: false, error: `gh matched a pull request for a different branch` };
  if (
    typeof number !== "number" ||
    typeof state !== "string" ||
    typeof headRefOid !== "string" ||
    !SHA_RE.test(headRefOid)
  )
    return { ok: false, error: "gh returned an incomplete pull request" };
  const pr = {
    number,
    state,
    is_draft: isDraft === true,
    url: typeof url === "string" ? url : "",
    head_ref_oid: headRefOid,
    base: typeof baseRefName === "string" ? baseRefName : "",
    title: typeof title === "string" ? title : "",
  };
  return { ok: true, pr };
}

async function lookupOne(
  mainRoot: string,
  branch: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<Lookup> {
  const run = await ghRun(mainRoot, ["pr", "view", branch, "--json", PR_FIELDS], env, signal);
  if (run.aborted) throw cancelled();
  const fatal = startFailure(run);
  if (fatal) return { ok: false, error: fatal, fatal };
  if (run.timedOut) return { ok: false, error: "gh pr view timed out" };
  if (run.code === 0) return parsePr(branch, run.stdout);
  if (NO_PR_RE.test(run.stderr)) return { ok: true, pr: null };
  if (NO_GITHUB_RE.test(run.stderr)) return { ok: false, error: NO_GITHUB, fatal: NO_GITHUB };
  if (NOT_AUTHED_RE.test(run.stderr)) {
    const fatal = "gh is not signed in (run `gh auth login`)";
    return { ok: false, error: fatal, fatal };
  }
  return { ok: false, error: firstLine(run.stderr) || `gh pr view exited with ${run.code}` };
}

/** The pull request for each branch, six at a time; a repo-wide failure becomes one warning and every branch's error. */
export async function lookupPrs(
  mainRoot: string,
  branches: string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ results: Map<string, WtPrLookupResult>; warning: string | null }> {
  const results = new Map<string, WtPrLookupResult>();
  const queue = [...new Set(branches)];
  let fatal = null as string | null;
  const worker = async () => {
    for (let branch = queue.shift(); branch !== undefined && !fatal; branch = queue.shift()) {
      const { fatal: failed, ...result } = await lookupOne(mainRoot, branch, env, signal);
      fatal ??= failed ?? null;
      results.set(branch, result);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  if (!fatal) return { results, warning: null };
  for (const branch of new Set(branches))
    if (!results.get(branch)?.ok) results.set(branch, { ok: false, error: fatal });
  return { results, warning: `pull request status unavailable: ${fatal}` };
}
