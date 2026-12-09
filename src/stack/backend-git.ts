// The pure git + gh stack backend: restack with `rebase --onto`, push with an exact lease, open and retarget PRs.
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Job, type JobStatus, Store } from "../store.ts";
import { canonicalPath, inside } from "../sys/fs.ts";
import * as wt from "../worktrees.ts";
import { createPr, editPrBase, requireGh, type StackPrLookups, stackPrs } from "./gh.ts";
import * as git from "./git.ts";
import {
  type BackendCtx,
  type PrAction,
  type StackBackendDriver,
  StackError,
  type StackPr,
  type StackRecord,
  type StackRestackResult,
  type StackStep,
  type StackSubmitResult,
  type StackSubmitStep,
} from "./types.ts";

const ACTIVE_STATUSES: readonly JobStatus[] = ["launching", "running", "blocked", "waiting"];
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export type JobsRead = { jobs: Job[]; error: string | null };

// INVARIANT: never creates the state folder or database; an unreadable database is reported, never "no jobs".
export function readActiveJobs(stateDir: string): JobsRead {
  const path = join(stateDir, "jobs.sqlite");
  let store: Store | null = null;
  try {
    if (!statSync(path, { throwIfNoEntry: false })) return { jobs: [], error: null };
    store = Store.readOnly(path);
    return { jobs: store.list().filter((job) => ACTIVE_STATUSES.includes(job.status)), error: null };
  } catch (error) {
    return { jobs: [], error: `cannot read ${path} (${messageOf(error)}); active rex-pack jobs are unknown` };
  } finally {
    store?.close();
  }
}

export const jobsIn = (jobs: Job[], worktree: string) => {
  const root = canonicalPath(worktree);
  return jobs.filter((job) => inside(root, canonicalPath(job.workdir)));
};

/** Why `step` cannot be changed safely right now, or null when its worktree is clean, idle, and on its branch. */
export function stepProblem(env: NodeJS.ProcessEnv, step: StackStep, jobs: JobsRead): string | null {
  if (!existsSync(step.worktree)) return `worktree ${step.worktree} is missing`;
  const op = git.operationInProgress(env, step.worktree);
  if (op) return `a ${op} is in progress in ${step.worktree}; finish it (e.g. \`git ${op} --continue\`) first`;
  const branch = git.currentBranch(env, step.worktree);
  if (branch !== step.branch)
    return `${step.worktree} has "${branch ?? "(detached)"}" checked out, not "${step.branch}"`;
  try {
    if (wt.isWorktreeDirty(step.worktree, env)) return `${step.worktree} has uncommitted changes`;
  } catch (error) {
    return `cannot read the status of ${step.worktree}: ${messageOf(error)}`;
  }
  if (jobs.error) return jobs.error;
  const busy = jobsIn(jobs.jobs, step.worktree);
  if (busy.length) return `active rex-pack jobs in ${step.worktree}: ${busy.map((job) => job.id).join(", ")}`;
  return null;
}

/** Throws one error listing every step that is not safe to rebase or push; checks all before changing any. */
export function assertStepsReady(ctx: BackendCtx, stack: StackRecord): void {
  const jobs = readActiveJobs(ctx.stateDir);
  const problems = stack.steps.flatMap((step) => {
    const problem = stepProblem(ctx.env, step, jobs);
    return problem ? [`${step.id} ${step.branch}: ${problem}`] : [];
  });
  if (problems.length) throw new StackError(`stack "${stack.name}" is not ready:\n  ${problems.join("\n  ")}`);
}

function heads(ctx: BackendCtx, stack: StackRecord, step: StackStep) {
  const ontoRef = git.parentRef(ctx.env, ctx.mainRoot, stack, step.parent);
  const onto = git.commitOf(ctx.env, ctx.mainRoot, ontoRef);
  const head = git.commitOf(ctx.env, ctx.mainRoot, `refs/heads/${step.branch}`);
  if (!onto) throw new StackError(`${step.id}: parent ${step.parent} (${ontoRef}) does not name a commit`);
  if (!head) throw new StackError(`${step.id}: branch ${step.branch} does not exist`);
  return { ontoRef, onto, head };
}

// INVARIANT: only the step's own commits are replayed: `parent_sha` marks where they start, and when the new
// parent already holds commits past it (a conflict resolved by hand), the start advances to their merge base.
function rebaseUpstream(ctx: BackendCtx, step: StackStep, onto: string, head: string): string | null {
  const { env, mainRoot } = ctx;
  if (git.isAncestorOf(env, mainRoot, onto, head) === "ancestor") return null;
  const mb = git.mergeBase(env, mainRoot, onto, head);
  const recorded = step.parent_sha;
  let upstream = recorded && git.isAncestorOf(env, mainRoot, recorded, head) === "ancestor" ? recorded : mb;
  if (!upstream) throw new StackError(`${step.id}: ${step.branch} shares no history with ${step.parent}`);
  if (mb && upstream !== mb && git.isAncestorOf(env, mainRoot, upstream, mb) === "ancestor") upstream = mb;
  return upstream;
}

async function fetchBase(ctx: BackendCtx, stack: StackRecord): Promise<boolean> {
  if (!git.remoteExists(ctx.env, ctx.mainRoot, stack.remote)) return false;
  const fetched = await git.fetchRemote(ctx.env, ctx.mainRoot, stack.remote, [stack.base], ctx.signal);
  if (!fetched.ok)
    throw new StackError(
      `git fetch ${stack.remote} ${stack.base} failed: ${fetched.message}; pass --no-fetch to use the refs you have`,
    );
  return true;
}

async function restack(
  ctx: BackendCtx,
  stack: StackRecord,
  opts: { fetch: boolean; dryRun: boolean },
): Promise<StackRestackResult> {
  const { env, mainRoot } = ctx;
  const fetched = opts.fetch && !opts.dryRun ? await fetchBase(ctx, stack) : false;
  assertStepsReady(ctx, stack);
  const result: StackRestackResult = {
    ...{ stack: stack.name, backend: "git", dry_run: opts.dryRun, fetched, status: "ok" },
    base_ref: git.parentRef(env, mainRoot, stack, stack.base),
    ...{ completed: [], remaining: [], conflicting_step: null, worktree: null, conflicting_files: [] },
  };
  const moving = new Set<string>();
  for (const [i, step] of stack.steps.entries()) {
    const { onto, head } = heads(ctx, stack, step);
    const upstream = rebaseUpstream(ctx, step, onto, head);
    const entry = { id: step.id, branch: step.branch, onto, upstream, head_before: head };
    if (opts.dryRun) {
      const would = upstream !== null || moving.has(step.parent);
      if (would) moving.add(step.branch);
      result.completed.push({ ...entry, action: would ? "would_rebase" : "would_skip", head_after: null });
      continue;
    }
    if (upstream !== null) {
      const rebased = git.rebaseOnto(env, step.worktree, onto, upstream);
      if (!rebased.ok) {
        if (git.operationInProgress(env, step.worktree) !== "rebase")
          throw new StackError(`git rebase in ${step.worktree} failed: ${rebased.message}`);
        const remaining = stack.steps.slice(i + 1).map((s) => s.id);
        const conflicting_files = git.conflictedFiles(env, step.worktree);
        return {
          ...result,
          status: "conflict",
          conflicting_step: step.id,
          worktree: step.worktree,
          conflicting_files,
          remaining,
        };
      }
    }
    step.parent_sha = onto;
    await ctx.persist(stack.name, step.id, { parent_sha: onto });
    const head_after = git.commitOf(env, mainRoot, `refs/heads/${step.branch}`);
    result.completed.push({ ...entry, action: upstream === null ? "up_to_date" : "rebased", head_after });
  }
  return result;
}

type SubmitPlan = {
  step: StackStep;
  index: number;
  head: string;
  ontoRef: string;
  ahead: number;
  expected: string;
  push: boolean;
  pr: StackPr | null;
  prAction: PrAction;
};

function planSubmit(ctx: BackendCtx, stack: StackRecord, lookups: StackPrLookups, dryRun: boolean) {
  return stack.steps.map((step, index): SubmitPlan => {
    const { env, mainRoot } = ctx;
    const { ontoRef, head } = heads(ctx, stack, step);
    const ahead = git.aheadBehind(env, mainRoot, ontoRef, head)?.ahead ?? 0;
    const tracking = git.commitOf(env, mainRoot, `refs/remotes/${stack.remote}/${step.branch}`);
    const expected = typeof step.last_pushed_sha === "string" ? step.last_pushed_sha : (tracking ?? "");
    const lookup = lookups.prs.get(step.branch);
    if (lookup && "error" in lookup && !dryRun)
      throw new StackError(`${step.id}: cannot read the pull request for ${step.branch}: ${lookup.error}`);
    const pr = lookup && "pr" in lookup ? lookup.pr : null;
    let prAction: PrAction = dryRun ? "would_create" : "created";
    if (pr?.state === "MERGED") prAction = "merged";
    else if (pr && pr.state !== "OPEN") prAction = "closed";
    else if (pr) prAction = pr.base === step.parent ? "unchanged" : dryRun ? "would_retarget" : "retargeted";
    const push = tracking !== head || expected !== head;
    return { step, index, head, ontoRef, ahead, expected, push, pr, prAction };
  });
}

const prBody = (stack: StackRecord, plan: SubmitPlan) =>
  `Part ${plan.index + 1} of ${stack.steps.length} in stack \`${stack.name}\`, based on \`${plan.step.parent}\`.`;

async function submitStep(ctx: BackendCtx, stack: StackRecord, plan: SubmitPlan, ready: boolean) {
  const { env, mainRoot } = ctx;
  const { step, head } = plan;
  if (plan.push) {
    const pushed = await git.pushWithLease(
      env,
      mainRoot,
      { remote: stack.remote, branch: step.branch, expected: plan.expected },
      ctx.signal,
    );
    if (!pushed.ok)
      throw new StackError(
        `${step.id}: push of ${step.branch} was refused (${pushed.message}); ${stack.remote}/${step.branch} changed since rex-pack last pushed it, so nothing was overwritten`,
      );
  }
  if (plan.push || step.last_pushed_sha !== head) await ctx.persist(stack.name, step.id, { last_pushed_sha: head });
  step.last_pushed_sha = head;
  let pr = plan.pr;
  if (plan.prAction === "created") {
    const title = step.title ?? git.firstSubject(env, mainRoot, plan.ontoRef, head) ?? step.branch;
    const body = prBody(stack, plan);
    pr = await createPr(
      mainRoot,
      env,
      { title, body, base: step.parent, head: step.branch, draft: !ready },
      ctx.signal,
    );
  } else if (plan.prAction === "retargeted" && pr) {
    const failed = await editPrBase(mainRoot, env, pr.number, step.parent, ctx.signal);
    if (failed) throw new StackError(`${step.id}: cannot move PR #${pr.number} onto ${step.parent}: ${failed}`);
    pr = { ...pr, base: step.parent };
  }
  if (pr) await ctx.persist(stack.name, step.id, { pr });
  return pr;
}

async function submit(
  ctx: BackendCtx,
  stack: StackRecord,
  opts: { ready: boolean; restack: boolean; dryRun: boolean },
): Promise<StackSubmitResult> {
  const result: StackSubmitResult = {
    ...{ stack: stack.name, backend: "git", dry_run: opts.dryRun, status: "ok", restack: null },
    ...{ steps: [], warnings: [] },
  };
  if (opts.restack) {
    result.restack = await restack(ctx, stack, { fetch: true, dryRun: opts.dryRun });
    if (result.restack.status === "conflict") return { ...result, status: "conflict" };
  } else assertStepsReady(ctx, stack);
  if (!opts.dryRun) await requireGh(ctx.mainRoot, ctx.env, ctx.signal);
  const branches = stack.steps.map((step) => step.branch);
  const lookups = await stackPrs(ctx.mainRoot, branches, ctx.env, ctx.signal);
  if (lookups.warning) {
    if (!opts.dryRun) throw new StackError(lookups.warning);
    result.warnings.push(lookups.warning);
  }
  const plans = planSubmit(ctx, stack, lookups, opts.dryRun);
  const empty = plans.filter((p) => (p.prAction === "created" || p.prAction === "would_create") && p.ahead === 0);
  if (empty.length && !opts.dryRun)
    throw new StackError(
      `cannot open a pull request with no commits: ${empty.map((p) => `${p.step.id} ${p.step.branch} (0 commits ahead of ${p.step.parent})`).join(", ")}`,
    );
  for (const plan of empty) result.warnings.push(`${plan.step.id} has no commits ahead of ${plan.step.parent}`);
  for (const plan of plans) {
    const pr = opts.dryRun ? plan.pr : await submitStep(ctx, stack, plan, opts.ready);
    const push = !plan.push ? "up_to_date" : opts.dryRun ? "would_push" : "pushed";
    const { id, branch, parent } = plan.step;
    const entry: StackSubmitStep = { id, branch, parent, head: plan.head, push, pr_action: plan.prAction, pr };
    result.steps.push(entry);
  }
  return result;
}

export const gitBackend: StackBackendDriver = { name: "git", restack, submit };
