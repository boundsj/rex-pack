// Pull request state for stack branches through the shared, bounded GitHub CLI helpers.
import { checkGhAvailable, lookupPrs, type WtPrInfo } from "../wt-pr.ts";
import type { StackPr } from "./types.ts";

export type StackPrLookup = { pr: StackPr | null } | { error: string };
export type StackPrLookups = { prs: Map<string, StackPrLookup>; warning: string | null };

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
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<StackPrLookups> {
  const prs = new Map<string, StackPrLookup>();
  if (!branches.length) return { prs, warning: null };
  const gh = await checkGhAvailable(mainRoot, env, signal);
  if (!gh.ok) return { prs, warning: `pull request status unavailable: ${gh.reason}` };
  const { results, warning } = await lookupPrs(mainRoot, branches, env, signal);
  for (const [branch, result] of results)
    prs.set(branch, result.ok ? { pr: result.pr ? toStackPr(result.pr) : null } : { error: result.error });
  return { prs, warning };
}
