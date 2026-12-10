// `stack cleanup`: drop steps whose pull requests merged, reparent what survives, and retarget their PRs.
import { lstatSync } from "node:fs";
import { canonicalPath } from "../sys/fs.ts";
import * as wt from "../worktrees.ts";
import { type JobsRead, jobsProblem, readActiveJobs, stepProblem } from "./backend-git.ts";
import { editPrBase, requireGh, type StackPrLookup, stackPrs } from "./gh.ts";
import * as git from "./git.ts";
import {
  type BackendCtx,
  type StackCleanupReparent,
  type StackCleanupResult,
  type StackCleanupRetarget,
  StackError,
  type StackPr,
  type StackRecord,
  type StackRepoState,
  type StackStep,
} from "./types.ts";

export type CleanupCtx = BackendCtx & { save(apply: (state: StackRepoState) => void): Promise<void> };
export type CleanupOptions = { dryRun: boolean; deleteEmptyStack: boolean };
type Outcome = Omit<StackCleanupResult, "repo" | "main_root">;
type WorktreeAction = { mode: "remove" } | { mode: "prune"; path: string } | { mode: "missing" };
/** `head` is null when the local branch is already gone; `parentSha` is what survivors keep as their parent commit. */
type Removable = {
  step: StackStep;
  pr: StackPr;
  head: string | null;
  parentSha: string | null;
  worktree: WorktreeAction;
};
type Verdict = { remove: Removable } | { keep: string };
type Lookup = StackPrLookup | undefined;
type Registrations = () => wt.GitWorktree[];

/** Only a definite ENOENT counts as missing; permission or I/O errors leave the step on the existing-worktree path. */
function worktreeMissing(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function ancestorProblem(
  ctx: CleanupCtx,
  stack: StackRecord,
  step: StackStep,
  pr: StackPr,
  head: string,
  headRefOid: string | null,
): string | null {
  if (!headRefOid) return `PR #${pr.number} merged, but its head or ${step.branch} is unknown`;
  const contained = git.isAncestorOf(ctx.env, ctx.mainRoot, head, headRefOid);
  if (contained === "not_ancestor")
    return `PR #${pr.number} merged, but ${step.branch} has local commits that are not in it`;
  if (contained === "unknown_ref")
    return `PR #${pr.number} merged at ${headRefOid.slice(0, 12)}, which is not available locally; fetch ${stack.remote} and retry`;
  return null;
}

function missingWorktreeVerdict(
  ctx: CleanupCtx,
  stack: StackRecord,
  step: StackStep,
  pr: StackPr,
  headRefOid: string | null,
  jobs: JobsRead,
  registrations: Registrations,
): Verdict {
  const busy = jobsProblem(step, jobs);
  if (busy) return { keep: `PR #${pr.number} merged, but ${busy}` };
  const target = canonicalPath(step.worktree);
  const reg = registrations().find((entry) => !entry.isMain && canonicalPath(entry.path) === target);
  if (reg?.locked)
    return {
      keep: `PR #${pr.number} merged, but worktree ${step.worktree} is locked${reg.lockReason ? ` (${reg.lockReason})` : ""}`,
    };
  if (reg && reg.branch !== step.branch)
    return {
      keep: `PR #${pr.number} merged, but ${step.worktree} is registered for "${reg.branch ?? "(detached)"}", not "${step.branch}"`,
    };
  if (reg && !reg.prunable)
    return { keep: `PR #${pr.number} merged, but worktree ${step.worktree} changed during cleanup` };
  const worktree: WorktreeAction = reg ? { mode: "prune", path: reg.path } : { mode: "missing" };
  const head = git.commitOf(ctx.env, ctx.mainRoot, `refs/heads/${step.branch}`);
  if (!head) {
    const known = (sha: string | null | undefined) => (sha ? git.commitOf(ctx.env, ctx.mainRoot, sha) : null);
    const parentSha = known(headRefOid) ?? known(step.last_pushed_sha) ?? (headRefOid || step.last_pushed_sha || null);
    return { remove: { step, pr, head: null, parentSha, worktree } };
  }
  const problem = ancestorProblem(ctx, stack, step, pr, head, headRefOid);
  return problem ? { keep: problem } : { remove: { step, pr, head, parentSha: head, worktree } };
}

function verdict(
  ctx: CleanupCtx,
  stack: StackRecord,
  step: StackStep,
  lookup: Lookup,
  jobs: JobsRead,
  registrations: Registrations,
): Verdict {
  if (!lookup) return { keep: "pull request was not looked up" };
  if ("error" in lookup) return { keep: `pull request lookup failed: ${lookup.error}` };
  const { pr, head_ref_oid } = lookup;
  if (!pr) return { keep: "no pull request" };
  if (pr.state !== "MERGED") return { keep: `PR #${pr.number} is ${pr.state}` };
  if (worktreeMissing(step.worktree))
    return missingWorktreeVerdict(ctx, stack, step, pr, head_ref_oid, jobs, registrations);
  const problem = stepProblem(ctx.env, step, jobs);
  if (problem) return { keep: `PR #${pr.number} merged, but ${problem}` };
  const head = git.commitOf(ctx.env, ctx.mainRoot, `refs/heads/${step.branch}`);
  if (!head) return { keep: `PR #${pr.number} merged, but its head or ${step.branch} is unknown` };
  const unsafe = ancestorProblem(ctx, stack, step, pr, head, head_ref_oid);
  return unsafe ? { keep: unsafe } : { remove: { step, pr, head, parentSha: head, worktree: { mode: "remove" } } };
}

// INVARIANT: the worktree (or its stale registration) goes first, so the branch is no longer checked out, then the
// branch is deleted only while it still points at the commit verified to be inside the merged pull request.
function removeStep(ctx: CleanupCtx, item: Removable): string | { error: string } {
  const action = item.worktree;
  const path = action.mode === "prune" ? action.path : item.step.worktree;
  try {
    if (action.mode !== "missing") wt.deleteLinkedWorktree(ctx.mainRoot, path, {}, ctx.env);
  } catch (error) {
    return { error: `cannot remove worktree ${path}: ${(error as Error).message}` };
  }
  if (item.head === null) return "already_deleted";
  const deleted = wt.deleteBranchAt(ctx.mainRoot, item.step.branch, item.head, ctx.env);
  return typeof deleted === "string" ? deleted : `error: ${deleted.message}`;
}

/** Each survivor's new parent, walking past every removed step; a null `parent_sha` takes the removed parent commit. */
function reparent(stack: StackRecord, removed: Map<string, Removable>): StackCleanupReparent[] {
  const out: StackCleanupReparent[] = [];
  for (const step of stack.steps) {
    if (removed.has(step.branch) || !removed.has(step.parent)) continue;
    let parent = step.parent;
    let parentSha = step.parent_sha;
    const seen = new Set<string>();
    for (let gone = removed.get(parent); gone && !seen.has(parent); gone = removed.get(parent)) {
      seen.add(parent);
      parentSha ??= gone.parentSha;
      parent = gone.step.parent;
    }
    out.push({ id: step.id, branch: step.branch, from: step.parent, to: parent, parent_sha: parentSha });
  }
  return out;
}

async function retarget(ctx: CleanupCtx, stack: StackRecord, lookups: Map<string, StackPrLookup>, out: Outcome) {
  const moved = new Map(out.reparented.map((r) => [r.id, r.to]));
  const prs = new Map<string, StackPr>();
  for (const step of stack.steps) {
    const lookup = lookups.get(step.branch);
    const pr = lookup && "pr" in lookup ? lookup.pr : null;
    if (!pr || out.removed.some((r) => r.id === step.id)) continue;
    const to = moved.get(step.id) ?? step.parent;
    prs.set(step.id, pr);
    if (pr.state !== "OPEN" || pr.base === to) continue;
    const error = out.dry_run ? null : await editPrBase(ctx.mainRoot, ctx.env, pr.number, to, ctx.signal);
    const entry: StackCleanupRetarget = { id: step.id, pr: pr.number, from: pr.base, to, ok: !error, error };
    out.retargeted.push(entry);
    if (error) out.warnings.push(`${step.id}: cannot move PR #${pr.number} onto ${to}: ${error}`);
    else prs.set(step.id, { ...pr, base: to });
  }
  return prs;
}

function persist(ctx: CleanupCtx, stack: StackRecord, out: Outcome, prs: Map<string, StackPr>, opts: CleanupOptions) {
  const removedIds = new Set(out.removed.map((r) => r.id));
  return ctx.save((state) => {
    const live = Object.hasOwn(state.stacks, stack.name) ? state.stacks[stack.name] : undefined;
    if (!live) throw new StackError(`stack "${stack.name}" disappeared during cleanup`);
    live.steps = live.steps.filter((step) => !removedIds.has(step.id));
    for (const step of live.steps) {
      const moved = out.reparented.find((r) => r.id === step.id);
      if (moved) Object.assign(step, { parent: moved.to, parent_sha: moved.parent_sha });
      step.pr = prs.get(step.id) ?? step.pr;
    }
    live.updated_at = new Date().toISOString();
    if (!opts.deleteEmptyStack || live.steps.length) return;
    delete state.stacks[stack.name];
    if (state.active_stack === stack.name) state.active_stack = null;
    out.stack_deleted = true;
  });
}

/** Remove clean steps whose merged PR holds their local head; keep everything else with the reason. */
export async function cleanupStack(ctx: CleanupCtx, stack: StackRecord, opts: CleanupOptions): Promise<Outcome> {
  const out: Outcome = {
    ...{ stack: stack.name, dry_run: opts.dryRun, fetched: false, removed: [], kept: [] },
    ...{ reparented: [], retargeted: [], stack_deleted: false, warnings: [] },
  };
  if (!opts.dryRun && git.remoteExists(ctx.env, ctx.mainRoot, stack.remote)) {
    const fetched = await git.fetchRemote(ctx.env, ctx.mainRoot, stack.remote, [], ctx.signal);
    out.fetched = fetched.ok;
    if (!fetched.ok) out.warnings.push(`git fetch ${stack.remote} failed: ${fetched.message}`);
  }
  await requireGh(ctx.mainRoot, ctx.env, ctx.signal);
  const lookups = await stackPrs(
    ctx.mainRoot,
    stack.steps.map((s) => s.branch),
    ctx.env,
    ctx.signal,
  );
  if (lookups.warning) throw new StackError(lookups.warning);
  const removed = new Map<string, Removable>();
  const keep = (step: StackStep, reason: string) => out.kept.push({ id: step.id, branch: step.branch, reason });
  const jobs = readActiveJobs(ctx.stateDir);
  let listed: wt.GitWorktree[] | null = null;
  const registrations = () => (listed ??= wt.listGitWorktrees(ctx.mainRoot, ctx.env));
  for (const step of stack.steps) {
    const decided = verdict(ctx, stack, step, lookups.prs.get(step.branch), jobs, registrations);
    if ("keep" in decided) keep(step, decided.keep);
    else removed.set(step.branch, decided.remove);
  }
  for (const item of removed.values()) {
    const dryStatus = item.head === null ? "already_deleted" : "would_delete";
    const deleted = opts.dryRun ? dryStatus : removeStep(ctx, item);
    if (typeof deleted !== "string") {
      removed.delete(item.step.branch);
      keep(item.step, deleted.error);
      continue;
    }
    const { id, branch, worktree } = item.step;
    out.removed.push({ id, branch, pr: item.pr.number, worktree, branch_deleted: deleted });
  }
  out.reparented = reparent(stack, removed);
  const prs = await retarget(ctx, stack, lookups.prs, out);
  if (opts.dryRun) out.stack_deleted = opts.deleteEmptyStack && removed.size === stack.steps.length;
  else await persist(ctx, stack, out, prs, opts);
  return out;
}
