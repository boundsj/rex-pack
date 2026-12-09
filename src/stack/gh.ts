// Pull request state and changes for stack branches through the shared, bounded GitHub CLI helpers.
import { checkGhAvailable, ghRun, lookupPrs, type WtPrInfo } from "../wt-pr.ts";
import { StackError, type StackPr } from "./types.ts";

export type StackPrLookup = { pr: StackPr | null; head_ref_oid: string | null } | { error: string };
export type StackPrLookups = { prs: Map<string, StackPrLookup>; warning: string | null };
type Env = NodeJS.ProcessEnv;

const toStackPr = (pr: WtPrInfo): StackPr => ({
  number: pr.number,
  url: pr.url,
  title: pr.title,
  state: pr.state,
  is_draft: pr.is_draft,
  base: pr.base,
});

/** Each branch's pull request; a missing or signed-out `gh` becomes one warning and no lookups. */
export async function stackPrs(
  mainRoot: string,
  branches: string[],
  env: Env,
  signal?: AbortSignal,
): Promise<StackPrLookups> {
  const prs = new Map<string, StackPrLookup>();
  if (!branches.length) return { prs, warning: null };
  const gh = await checkGhAvailable(mainRoot, env, signal);
  if (!gh.ok) return { prs, warning: `pull request status unavailable: ${gh.reason}` };
  const { results, warning } = await lookupPrs(mainRoot, branches, env, signal);
  for (const [branch, result] of results)
    prs.set(
      branch,
      result.ok
        ? { pr: result.pr ? toStackPr(result.pr) : null, head_ref_oid: result.pr?.head_ref_oid ?? null }
        : { error: result.error },
    );
  return { prs, warning };
}

/** Throws unless `gh` is installed and signed in; used before any change on GitHub. */
export async function requireGh(mainRoot: string, env: Env, signal?: AbortSignal): Promise<void> {
  const gh = await checkGhAvailable(mainRoot, env, signal);
  if (!gh.ok) throw new StackError(`cannot reach GitHub: ${gh.reason}`);
}

const ghFailure = (what: string, run: { stderr: string; code: number | null; timedOut: boolean }) =>
  run.timedOut ? `${what} timed out` : run.stderr.trim().split("\n")[0] || `${what} exited with ${run.code}`;

export type NewPr = { title: string; body: string; base: string; head: string; draft: boolean };

// SAFETY: every value is passed as one `--flag=value` argument, so a title starting with "-" is never a flag.
export async function createPr(mainRoot: string, env: Env, pr: NewPr, signal?: AbortSignal): Promise<StackPr> {
  const args = ["pr", "create", `--title=${pr.title}`, `--body=${pr.body}`, `--base=${pr.base}`, `--head=${pr.head}`];
  const run = await ghRun(mainRoot, pr.draft ? [...args, "--draft"] : args, env, signal);
  if (run.aborted) throw new StackError("gh pr create was cancelled");
  if (run.code !== 0) throw new StackError(`gh pr create for ${pr.head} failed: ${ghFailure("gh pr create", run)}`);
  const url =
    run.stdout
      .trim()
      .split("\n")
      .reverse()
      .find((line) => /\/pull\/\d+/.test(line)) ?? "";
  const number = Number(/\/pull\/(\d+)/.exec(url)?.[1]);
  if (!Number.isInteger(number)) throw new StackError(`gh pr create for ${pr.head} printed no pull request URL`);
  return { number, url: url.trim(), title: pr.title, state: "OPEN", is_draft: pr.draft, base: pr.base };
}

/** Point pull request `number` at `base`; returns null on success, else why it failed. */
export async function editPrBase(
  mainRoot: string,
  env: Env,
  number: number,
  base: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const run = await ghRun(mainRoot, ["pr", "edit", String(number), `--base=${base}`], env, signal);
  if (run.aborted) throw new StackError("gh pr edit was cancelled");
  return run.code === 0 ? null : ghFailure("gh pr edit", run);
}
