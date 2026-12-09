// The graphite stack backend: `gt restack` and `gt submit`, run only after a fail-closed gate proves that no
// branch outside the stack can be rewritten, pushed, or moved.
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { canonicalPath } from "../sys/fs.ts";
import { cleanGitEnv, resolveCommand, runSupervised, searchPath } from "../sys/process.ts";
import { stripTerminalEscapes } from "../ui/format.ts";
import * as wt from "../worktrees.ts";
import { assertStepsReady } from "./backend-git.ts";
import { type StackPrLookups, stackPrs } from "./gh.ts";
import * as git from "./git.ts";
import {
  type BackendCtx,
  type GtInvocation,
  type PrAction,
  type StackBackendDriver,
  StackError,
  type StackPr,
  type StackRecord,
  type StackRestackResult,
  type StackRestackStep,
  type StackStep,
  type StackSubmitResult,
} from "./types.ts";

type Env = NodeJS.ProcessEnv;
type Heads = Map<string, string>;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const GRAPHITE_REPO_FILES = [".graphite_repo_config", ".graphite_cache_persist"];
const GIT_HINT = "use the git backend (`--backend git` on `stack init`, or `rex-pack config set stack.backend git`)";

/** `gt` from PATH's absolute folders only, so a relative PATH entry never picks a binary out of a worktree. */
export function findGt(env: Env): string | null {
  return resolveCommand("gt", "/", searchPath(env.PATH).filter(isAbsolute)) ?? null;
}

const metadataRef = (branch: string) => `refs/branch-metadata/${branch}`;

export type GraphiteDetection = { gt: string | null; repo: boolean; untracked: string[] };

/** Whether gt is installed, the repo is initialized for Graphite, and which of `branches` Graphite does not track. */
export function detectGraphite(env: Env, mainRoot: string, branches: string[]): GraphiteDetection {
  const common = git.commonDir(env, mainRoot);
  const repo = !!common && GRAPHITE_REPO_FILES.some((file) => existsSync(join(common, file)));
  const untracked = branches.filter((branch) => git.blobText(env, mainRoot, metadataRef(branch)) === null);
  return { gt: findGt(env), repo, untracked };
}

/** Why graphite cannot run, or null when gt, the repo's Graphite setup, and every branch are in place. */
export function graphiteProblem(found: GraphiteDetection): string | null {
  if (!found.gt) return "gt is not installed or not on PATH";
  if (!found.repo) return "this repo is not initialized for Graphite (run `gt init`)";
  if (found.untracked.length) return `Graphite does not track ${found.untracked.join(", ")} (run \`gt track\`)`;
  return null;
}

type TrackedParent = { parent: string | null; corrupt: boolean };

/** The `parentBranchName` Graphite records for `branch`; `corrupt` when its metadata exists but is not JSON. */
function graphiteParent(env: Env, mainRoot: string, branch: string): TrackedParent {
  const text = git.blobText(env, mainRoot, metadataRef(branch));
  if (!text) return { parent: null, corrupt: false };
  try {
    const parent = (JSON.parse(text) as { parentBranchName?: unknown } | null)?.parentBranchName;
    return { parent: typeof parent === "string" && parent ? parent : null, corrupt: false };
  } catch {
    return { parent: null, corrupt: true };
  }
}

const shown = (sha: string | undefined | null) => sha ?? "(none)";

/** Every branch whose commit differs between two snapshots, as `branch: before -> after`. */
function changes(before: Heads, after: Heads): string[] {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names]
    .filter((name) => before.get(name) !== after.get(name))
    .map((name) => `${name}: ${shown(before.get(name))} -> ${shown(after.get(name))}`);
}

const without = (heads: Heads, owned: Set<string>) => new Map([...heads].filter(([name]) => !owned.has(name)));

function checkoutProblem(env: Env, dir: string, label: string): string | null {
  const op = git.operationInProgress(env, dir);
  if (op) return `${label} ${dir} is in the middle of a ${op}`;
  try {
    return wt.isWorktreeDirty(dir, env) ? `${label} ${dir} has uncommitted changes` : null;
  } catch (error) {
    return `cannot read the status of ${label} ${dir}: ${messageOf(error)}`;
  }
}

function assertCheckoutsClean(ctx: BackendCtx, stack: StackRecord): void {
  const caller = git.topLevel(ctx.env, ctx.cwd);
  const problems: string[] = [];
  if (!caller) problems.push(`cannot find the checkout holding ${ctx.cwd}`);
  const checkouts = new Map([[canonicalPath(ctx.mainRoot), "main checkout"]]);
  if (caller && !checkouts.has(canonicalPath(caller))) checkouts.set(canonicalPath(caller), "your checkout");
  for (const [dir, label] of checkouts) {
    const problem = checkoutProblem(ctx.env, dir, label);
    if (problem) problems.push(problem);
  }
  if (problems.length)
    throw new StackError(`gt can only run from clean checkouts; nothing was changed:\n  ${problems.join("\n  ")}`);
  assertStepsReady(ctx, stack);
}

const LINEAGE_CAP = 200;

/** Non-owned branches below the stack: the base, non-owned step parents, and their Graphite parents. */
function downstack(ctx: BackendCtx, stack: StackRecord, owned: Set<string>): string[] {
  const { env, mainRoot } = ctx;
  const problems: string[] = [];
  const queue = [stack.base];
  for (const step of stack.steps) {
    const tracked = graphiteParent(env, mainRoot, step.branch).parent;
    if (tracked === null)
      problems.push(`Graphite's metadata for ${step.branch} has no readable parentBranchName (run \`gt track\`)`);
    else if (tracked !== step.parent)
      problems.push(`Graphite has ${step.branch} on ${tracked}, but the stack has it on ${step.parent}`);
    if (!owned.has(step.parent)) queue.push(step.parent);
  }
  const found = new Set<string>();
  for (let branch = queue.shift(); branch !== undefined; branch = queue.shift()) {
    if (found.has(branch) || owned.has(branch)) continue;
    if (found.size >= LINEAGE_CAP) {
      problems.push(`the Graphite lineage below the stack is deeper than ${LINEAGE_CAP} branches`);
      break;
    }
    found.add(branch);
    const tracked = graphiteParent(env, mainRoot, branch);
    if (tracked.corrupt) problems.push(`Graphite's metadata for ${branch}, below the stack, is not valid JSON`);
    if (tracked.parent) queue.push(tracked.parent);
  }
  if (problems.length)
    throw new StackError(
      `Graphite and stack "${stack.name}" disagree; nothing was changed:\n  ${problems.join("\n  ")}`,
    );
  return [...found];
}

// SAFETY: gt treats local trunk and every downstack branch as truth, and `gt submit` pushes downstack branches,
// so each must already equal its remote copy; then nothing gt does to them can lose or publish local-only work.
function assertDownstackMatchesRemote(ctx: BackendCtx, stack: StackRecord, lineage: string[]): void {
  const { env, mainRoot } = ctx;
  const { remote, base } = stack;
  const problems: string[] = [];
  for (const branch of lineage) {
    const local = git.commitOf(env, mainRoot, `refs/heads/${branch}`);
    const tracking = git.commitOf(env, mainRoot, `refs/remotes/${remote}/${branch}`);
    if (local && tracking && local === tracking) continue;
    if (branch === base)
      problems.push(
        `gt requires local ${base} (${shown(local)}) to match ${remote}/${base} (${shown(tracking)}); update local ${base} to ${remote}/${base}, or ${GIT_HINT}, which leaves local ${base} untouched`,
      );
    else if (!local) problems.push(`${branch}, below the stack, does not exist locally`);
    else if (!tracking) problems.push(`${branch}, below the stack, is not on ${remote}; gt submit would publish it`);
    else problems.push(`${branch}, below the stack, differs from ${remote}/${branch} (${local} vs ${tracking})`);
  }
  if (problems.length) throw new StackError(`refusing to run gt; nothing was changed:\n  ${problems.join("\n  ")}`);
}

type Prepared = { gt: string; owned: Set<string>; lineage: string[]; heads: Heads; before: Heads; fetched: boolean };

async function prepare(ctx: BackendCtx, stack: StackRecord, fetch: boolean): Promise<Prepared> {
  const { env, mainRoot } = ctx;
  const owned = new Set(stack.steps.map((step) => step.branch));
  const found = detectGraphite(env, mainRoot, [...owned]);
  const problem = graphiteProblem(found);
  if (problem || !found.gt)
    throw new StackError(`stack "${stack.name}" uses the graphite backend, but ${problem}; nothing was changed`);
  assertCheckoutsClean(ctx, stack);
  let fetched = false;
  if (fetch) {
    if (!git.remoteExists(env, mainRoot, stack.remote))
      throw new StackError(`remote "${stack.remote}" does not exist; the graphite backend compares against it`);
    const start = git.localHeads(env, mainRoot);
    const result = await git.fetchRemote(env, mainRoot, stack.remote, [], ctx.signal);
    if (!result.ok) throw new StackError(`git fetch ${stack.remote} failed: ${result.message}`);
    const moved = changes(start, git.localHeads(env, mainRoot));
    if (moved.length) throw new StackError(`git fetch ${stack.remote} moved local branches: ${moved.join(", ")}`);
    fetched = true;
  }
  const lineage = downstack(ctx, stack, owned);
  assertDownstackMatchesRemote(ctx, stack, lineage);
  const heads = git.localHeads(env, mainRoot);
  return { gt: found.gt, owned, lineage, heads, before: without(heads, owned), fetched };
}

const GT_RUN = { timeoutMs: 600_000, output: { cap: 256 * 1024, keep: "head" as const } };

async function runGt(ctx: BackendCtx, gt: string, args: string[], cwd: string) {
  const run = await runSupervised(gt, args, { cwd, env: cleanGitEnv(ctx.env), signal: ctx.signal, ...GT_RUN });
  if (run.aborted) throw new StackError(`gt ${args[0]} was cancelled`);
  if (run.spawnError) throw new StackError(`cannot run ${gt}: ${messageOf(run.spawnError)}`);
  const text = `${run.stdout}\n${run.stderr}`;
  const last = text.trim().split("\n").filter(Boolean).pop() ?? "";
  const why = run.timedOut ? "timed out" : `exited with ${run.code ?? "a signal"}${last ? `: ${last.trim()}` : ""}`;
  return { ok: run.code === 0 && !run.timedOut, text, why };
}

const BULLET = /^[\s\u25b8\u25b6\u2022\u2192*>-]+/;
const TOKEN = /[\w./-]+/g;
const MUTATING =
  /\b(restack|rebas|push|submit|updat|creat|forc|delet|merg|sync|mov|reset|publish|track|checkout|clos)/i;
const VERB =
  "(?:restack(?:s|ed|ing)?|rebas(?:e|es|ed|ing)|push(?:es|ed|ing)?|submit(?:s|ted|ting)?|updat(?:e|es|ed|ing)|creat(?:e|es|ed|ing))";
const ACTION_LINE = new RegExp(
  `^(?:would\\s+)?${VERB}\\s+(?:branch\\s+)?(\\S+?)(?:\\s+onto\\s+(\\S+?))?(?:\\s+\\([^)]*\\))?\\.?$`,
  "i",
);
const ENTRY_LINE = new RegExp(`^(\\S+?):\\s+(?:would\\s+)?${VERB}\\b[\\w -]*\\.?$`, "i");

export type DryRunPlan = { lines: string[]; touched: Set<string>; problems: string[] };

// SAFETY: fail closed: a line that names a mutation must be a recognized action on a branch the stack owns, and
// a non-owned branch may appear only as the base (gt reads trunk, never writes it once it matches the remote).
export function readDryRun(text: string, owned: Set<string>, others: Set<string>, base: string): DryRunPlan {
  const lines = stripTerminalEscapes(text)
    .split(/\r?\n/)
    .map((line) => line.replace(BULLET, "").trim())
    .filter(Boolean);
  const plan: DryRunPlan = { lines, touched: new Set(), problems: [] };
  for (const line of lines) {
    const named = (line.match(TOKEN) ?? []).map((t) => t.replace(/[.:,]+$/, "")).filter((t) => others.has(t));
    const foreign = named.filter((name) => name !== base);
    if (!MUTATING.test(line)) {
      if (foreign.length) plan.problems.push(`mentions ${foreign.join(", ")}, outside the stack: "${line}"`);
      continue;
    }
    const match = ACTION_LINE.exec(line) ?? ENTRY_LINE.exec(line);
    const subject = match?.[1]?.replace(/[.:,]+$/, "");
    if (!match || !subject) plan.problems.push(`unrecognized action: "${line}"`);
    else if (!owned.has(subject)) plan.problems.push(`would change ${subject}, outside the stack: "${line}"`);
    else if (foreign.length || (named.includes(base) && match[2] !== base))
      plan.problems.push(`mentions ${named.join(", ")}, outside the stack: "${line}"`);
    else plan.touched.add(subject);
  }
  return plan;
}

async function proveDryRun(ctx: BackendCtx, prep: Prepared, stack: StackRecord, args: string[], cwd: string) {
  const command = `gt ${args.join(" ")} --dry-run`;
  const run = await runGt(ctx, prep.gt, [...args, "--dry-run"], cwd);
  const moved = changes(prep.heads, git.localHeads(ctx.env, ctx.mainRoot));
  if (moved.length)
    throw new StackError(`\`${command}\` changed local branches, so gt was not run for real:\n  ${moved.join("\n  ")}`);
  if (!run.ok)
    throw new StackError(
      `\`${command}\` failed (${run.why}); gt is never run unverified, so nothing was changed. To proceed, ${GIT_HINT}`,
    );
  const others = new Set([...prep.before.keys(), ...prep.lineage]);
  const plan = readDryRun(run.text, prep.owned, others, stack.base);
  if (plan.problems.length)
    throw new StackError(
      `\`${command}\` does not prove stack "${stack.name}" stays inside its own branches, so nothing was changed:\n  ${plan.problems.join("\n  ")}`,
    );
  return plan;
}

// SAFETY: the dry run is only evidence; after the real run every non-owned branch is compared to its snapshot,
// and any move is reported with both commits so it can be restored by hand.
async function execute(ctx: BackendCtx, prep: Prepared, args: string[], cwd: string) {
  const run = await runGt(ctx, prep.gt, args, cwd);
  const moved = changes(prep.before, without(git.localHeads(ctx.env, ctx.mainRoot), prep.owned));
  if (moved.length)
    throw new StackError(
      `gt ${args[0]} moved branches outside the stack (restore each with \`git branch -f <branch> <before>\`):\n  ${moved.join("\n  ")}`,
    );
  return run;
}

function headsOf(ctx: BackendCtx, stack: StackRecord, step: StackStep) {
  const onto = git.commitOf(ctx.env, ctx.mainRoot, git.parentRef(ctx.env, ctx.mainRoot, stack, step.parent));
  return { onto: onto ?? "", head: git.commitOf(ctx.env, ctx.mainRoot, `refs/heads/${step.branch}`) ?? "" };
}

async function refreshParents(ctx: BackendCtx, stack: StackRecord): Promise<void> {
  for (const step of stack.steps) {
    const { onto, head } = headsOf(ctx, stack, step);
    if (!onto || !head || onto === step.parent_sha) continue;
    if (git.isAncestorOf(ctx.env, ctx.mainRoot, onto, head) !== "ancestor") continue;
    step.parent_sha = onto;
    await ctx.persist(stack.name, step.id, { parent_sha: onto });
  }
}

const invocation = (args: string[], cwd: string, plan: DryRunPlan): GtInvocation => ({
  command: ["gt", ...args],
  cwd,
  dry_run_output: plan.lines,
});

async function restack(
  ctx: BackendCtx,
  stack: StackRecord,
  opts: { fetch: boolean; dryRun: boolean },
): Promise<StackRestackResult> {
  const result: StackRestackResult = {
    ...{ stack: stack.name, backend: "graphite", dry_run: opts.dryRun, fetched: false, status: "ok" },
    base_ref: git.parentRef(ctx.env, ctx.mainRoot, stack, stack.base),
    ...{ completed: [], remaining: [], conflicting_step: null, worktree: null, conflicting_files: [] },
  };
  const first = stack.steps[0];
  if (!first) return result;
  const prep = await prepare(ctx, stack, opts.fetch && !opts.dryRun);
  result.fetched = prep.fetched;
  const args = ["restack", "--branch", first.branch, "--upstack", "--no-interactive"];
  const plan = await proveDryRun(ctx, prep, stack, args, first.worktree);
  result.gt = invocation(args, first.worktree, plan);
  const before = stack.steps.map((step) => ({ step, ...headsOf(ctx, stack, step) }));
  if (opts.dryRun) {
    result.completed = before.map(({ step, onto, head }) => ({
      ...{ id: step.id, branch: step.branch, onto, upstream: null, head_before: head, head_after: null },
      action: plan.touched.has(step.branch) ? "would_rebase" : "would_skip",
    }));
    return result;
  }
  const run = await execute(ctx, prep, args, first.worktree);
  await refreshParents(ctx, stack);
  const paused = stack.steps.findIndex((step) => git.operationInProgress(ctx.env, step.worktree) === "rebase");
  const done = paused < 0 ? before : before.slice(0, paused);
  result.completed = done.map(({ step, head }): StackRestackStep => {
    const after = headsOf(ctx, stack, step);
    const action = after.head === head ? "up_to_date" : "rebased";
    const heads = { head_before: head, head_after: after.head };
    return { id: step.id, branch: step.branch, action, onto: after.onto, upstream: null, ...heads };
  });
  const stopped = stack.steps[paused];
  if (stopped) {
    const remaining = stack.steps.slice(paused + 1).map((step) => step.id);
    const conflicting_files = git.conflictedFiles(ctx.env, stopped.worktree);
    return {
      ...result,
      status: "conflict",
      conflicting_step: stopped.id,
      worktree: stopped.worktree,
      conflicting_files,
      remaining,
    };
  }
  if (!run.ok) throw new StackError(`gt restack failed (${run.why}); non-owned branches were verified untouched`);
  return result;
}

function dryPrAction(pr: StackPr | null, step: StackStep): PrAction {
  if (pr?.state === "MERGED") return "merged";
  if (pr && pr.state !== "OPEN") return "closed";
  if (!pr) return "would_create";
  return pr.base === step.parent ? "unchanged" : "would_retarget";
}

function prAction(before: StackPr | null, after: StackPr | null): PrAction {
  if (after?.state === "MERGED") return "merged";
  if (after && after.state !== "OPEN") return "closed";
  if (after && !before) return "created";
  return after && before && after.base !== before.base ? "retargeted" : "unchanged";
}

const prOf = (lookups: StackPrLookups, branch: string): StackPr | null => {
  const lookup = lookups.prs.get(branch);
  return lookup && "pr" in lookup ? lookup.pr : null;
};

async function submit(
  ctx: BackendCtx,
  stack: StackRecord,
  opts: { ready: boolean; restack: boolean; dryRun: boolean },
): Promise<StackSubmitResult> {
  const { env, mainRoot } = ctx;
  const result: StackSubmitResult = {
    ...{ stack: stack.name, backend: "graphite", dry_run: opts.dryRun, status: "ok", restack: null },
    ...{ steps: [], warnings: [] },
  };
  const top = stack.steps.at(-1);
  if (!top) return result;
  const prep = await prepare(ctx, stack, !opts.dryRun);
  const args = ["submit", "--no-interactive", opts.ready ? "--publish" : "--draft"];
  if (!opts.restack) args.push("--no-restack");
  const plan = await proveDryRun(ctx, prep, stack, args, top.worktree);
  result.gt = invocation(args, top.worktree, plan);
  const branches = stack.steps.map((step) => step.branch);
  const tracking = (branch: string) => git.commitOf(env, mainRoot, `refs/remotes/${stack.remote}/${branch}`);
  const prsBefore = await stackPrs(mainRoot, branches, env, ctx.signal);
  if (prsBefore.warning) result.warnings.push(prsBefore.warning);
  if (opts.dryRun) {
    result.steps = stack.steps.map((step) => {
      const pr = prOf(prsBefore, step.branch);
      const push = plan.touched.has(step.branch) ? "would_push" : "up_to_date";
      const { id, branch, parent } = step;
      return { id, branch, parent, head: headsOf(ctx, stack, step).head, push, pr_action: dryPrAction(pr, step), pr };
    });
    return result;
  }
  const pushedBefore = new Map(branches.map((branch) => [branch, tracking(branch)]));
  const run = await execute(ctx, prep, args, top.worktree);
  await refreshParents(ctx, stack);
  const prsAfter = await stackPrs(mainRoot, branches, env, ctx.signal);
  if (prsAfter.warning && !result.warnings.includes(prsAfter.warning)) result.warnings.push(prsAfter.warning);
  for (const step of stack.steps) {
    const { head } = headsOf(ctx, stack, step);
    const remote = tracking(step.branch);
    if (remote && remote === head && step.last_pushed_sha !== remote) {
      step.last_pushed_sha = remote;
      await ctx.persist(stack.name, step.id, { last_pushed_sha: remote });
    }
    const pr = prOf(prsAfter, step.branch) ?? (prsAfter.warning ? step.pr : null);
    if (pr) await ctx.persist(stack.name, step.id, { pr });
    const push = remote !== pushedBefore.get(step.branch) ? "pushed" : "up_to_date";
    const pr_action = prAction(prOf(prsBefore, step.branch), pr);
    result.steps.push({ id: step.id, branch: step.branch, parent: step.parent, head, push, pr_action, pr });
  }
  if (!run.ok) throw new StackError(`gt submit failed (${run.why}); non-owned branches were verified untouched`);
  return result;
}

export const graphiteBackend: StackBackendDriver = { name: "graphite", restack, submit };
