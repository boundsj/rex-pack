// Stack lifecycle operations shared by `rex-pack stack` and the MCP facade. Callers pass cwd and env.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import type { Config } from "../config.ts";
import { canonicalPath, inside } from "../sys/fs.ts";
import * as wt from "../worktrees.ts";
import { resolveStateDir, type WtEnterResult, WtError, wtEnterOp } from "../wt-ops.ts";
import { gitBackend, type JobsRead, jobsIn, readActiveJobs } from "./backend-git.ts";
import { detectGraphite, graphiteBackend, graphiteProblem } from "./backend-graphite.ts";
import { cleanupStack } from "./cleanup.ts";
import { type StackPrLookups, stackPrs } from "./gh.ts";
import * as git from "./git.ts";
import { mutateState, readState, type StackStore, stackStore, withRepoLock } from "./store.ts";
import {
  type BackendCtx,
  type ResolvedBackend,
  type StackAddResult,
  type StackBackend,
  type StackBackendDriver,
  type StackCleanupResult,
  StackError,
  type StackInitResult,
  type StackListResult,
  type StackRecord,
  type StackRepoState,
  type StackRestackOpResult,
  type StackStatus,
  type StackStatusResult,
  type StackStep,
  type StackStepStatus,
  type StackSubmitOpResult,
  type WorktreeState,
} from "./types.ts";

export type StackBaseOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stateDir?: string | undefined;
  home?: string | undefined;
  config?: Config | undefined;
};
export type StackInitOptions = StackBaseOptions & {
  name: string;
  base?: string | undefined;
  remote?: string | undefined;
  backend?: StackBackend | undefined;
};
export type StackAddOptions = StackBaseOptions & {
  branch: string;
  stack?: string | undefined;
  title?: string | undefined;
  after?: string | undefined;
  from?: string | undefined;
};
export type StackStatusOptions = StackBaseOptions & {
  stack?: string | undefined;
  all?: boolean | undefined;
  noPr?: boolean | undefined;
  signal?: AbortSignal | undefined;
};
type Targeted = StackBaseOptions & {
  stack?: string | undefined;
  dryRun?: boolean | undefined;
  signal?: AbortSignal | undefined;
};
export type StackRestackOptions = Targeted & { fetch?: boolean | undefined };
export type StackSubmitOptions = Targeted & { ready?: boolean | undefined; restack?: boolean | undefined };
export type StackCleanupOptions = Targeted & { deleteEmptyStack?: boolean | undefined };

export type Repo = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  home: string;
  mainRoot: string;
  repoName: string;
  store: StackStore;
  config: Config;
};

const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const usageError = (message: string) => new StackError(message, 2);

function asUsage<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw error instanceof StackError ? error : usageError(messageOf(error));
  }
}

export function openRepo(opts: StackBaseOptions): Repo {
  const cwd = canonicalPath(opts.cwd);
  let slug: { mainRoot: string; repoName: string };
  try {
    slug = wt.repoSlug(cwd, opts.env);
  } catch (error) {
    throw usageError(`${cwd} is not in a standard git checkout: ${messageOf(error)}`);
  }
  const home = opts.home ?? homedir();
  const stateDir = resolveStateDir(opts.env, opts.stateDir, home);
  const store = stackStore(stateDir, slug.mainRoot, slug.repoName);
  return { cwd, env: opts.env, home, ...slug, store, config: opts.config ?? {} };
}

export const repoRef = (repo: Repo) => ({ repo: repo.repoName, main_root: repo.mainRoot });

type Where = { env: NodeJS.ProcessEnv; mainRoot: string };

// INVARIANT: the stack's setting, else `stack.backend` in config, else git; `auto` picks graphite only when gt is
// on PATH, the repo is initialized for Graphite, and Graphite tracks every step's branch.
export function resolvedBackend(stack: StackRecord, config: Config, where: Where): ResolvedBackend {
  const wanted = stack.backend ?? config.stack?.backend ?? "git";
  if (wanted !== "auto") return wanted;
  const branches = stack.steps.map((step) => step.branch);
  if (!branches.length) return "git";
  return graphiteProblem(detectGraphite(where.env, where.mainRoot, branches)) === null ? "graphite" : "git";
}

function checkStackName(name: string): void {
  asUsage(() => wt.checkArgText("stack name", name));
  if (RESERVED_NAMES.has(name)) throw usageError(`"${name}" is a reserved name`);
}

function defaultBase(repo: Repo, remote: string): string {
  const fromRemote = git.remoteHeadBranch(repo.env, repo.mainRoot, remote);
  if (fromRemote) return fromRemote;
  const known = (name: string) =>
    git.commitOf(repo.env, repo.mainRoot, `refs/heads/${name}`) ??
    git.commitOf(repo.env, repo.mainRoot, `refs/remotes/${remote}/${name}`);
  const found = ["main", "master"].find(known) ?? git.currentBranch(repo.env, repo.cwd);
  if (!found) throw usageError("cannot tell the base branch; pass --base");
  return found;
}

/** Start a named stack for the caller's repo and make it active. Never checks out or moves the base branch. */
export async function stackInitOp(opts: StackInitOptions): Promise<StackInitResult> {
  const { name } = opts;
  checkStackName(name);
  const repo = openRepo(opts);
  const graphite = opts.backend === "graphite" ? graphiteProblem(detectGraphite(repo.env, repo.mainRoot, [])) : null;
  if (graphite) throw new StackError(`cannot use the graphite backend: ${graphite}; use --backend git or auto`);
  const remote = opts.remote ?? "origin";
  asUsage(() => wt.checkArgText("remote", remote));
  if (!git.validRemoteName(repo.env, repo.mainRoot, remote)) throw usageError(`"${remote}" is not a valid remote name`);
  const base = opts.base ?? defaultBase(repo, remote);
  asUsage(() => wt.validateBranchName(repo.mainRoot, base, repo.env));
  if (!git.commitOf(repo.env, repo.mainRoot, git.parentRef(repo.env, repo.mainRoot, { base, remote }, base)))
    throw usageError(`base branch "${base}" exists neither locally nor as ${remote}/${base}`);
  return mutateState(repo.store, (state) => {
    if (Object.hasOwn(state.stacks, name)) throw new StackError(`stack "${name}" already exists in ${repo.repoName}`);
    const now = new Date().toISOString();
    const backend = opts.backend ?? null;
    const stack: StackRecord = { name, base, remote, backend, created_at: now, updated_at: now, steps: [] };
    state.stacks[name] = stack;
    state.active_stack = name;
    return { ...repoRef(repo), state_file: repo.store.file, stack, active: true };
  });
}

/** Every stack tracked for the caller's repo. Read-only: never creates the state folder. */
export function stackListOp(opts: StackBaseOptions): StackListResult {
  const repo = openRepo(opts);
  const state = readState(repo.store);
  const stacks = Object.values(state.stacks).map((s) => ({
    name: s.name,
    base: s.base,
    remote: s.remote,
    backend: resolvedBackend(s, repo.config, repo),
    steps: s.steps.length,
    active: s.name === state.active_stack,
    created_at: s.created_at,
    updated_at: s.updated_at,
  }));
  return { ...repoRef(repo), state_file: repo.store.file, active_stack: state.active_stack, stacks };
}

const stackNames = (stacks: StackRecord[]) => stacks.map((s) => s.name).join(", ");

/** `name`, else the stack owning the worktree holding cwd, else the active stack, else the only one. */
export function pickStack(repo: Repo, state: StackRepoState, name: string | undefined): StackRecord {
  const stacks = Object.values(state.stacks);
  const byName = (n: string | null) => (n !== null && Object.hasOwn(state.stacks, n) ? state.stacks[n] : undefined);
  if (name !== undefined) {
    const found = byName(name);
    if (!found)
      throw usageError(`no stack named "${name}" in ${repo.repoName} (stacks: ${stackNames(stacks) || "none"})`);
    return found;
  }
  const owner = stacks.find((s) => s.steps.some((step) => inside(canonicalPath(step.worktree), repo.cwd)));
  const picked = owner ?? byName(state.active_stack) ?? (stacks.length === 1 ? stacks[0] : undefined);
  if (picked) return picked;
  if (!stacks.length) throw usageError(`no stacks in ${repo.repoName}; run \`rex-pack stack init NAME\``);
  throw usageError(`${repo.repoName} has several stacks; pass --stack NAME (stacks: ${stackNames(stacks)})`);
}

/** A step by id, branch, `#PR`, 1-based position, or worktree folder name, in that order. */
export function findStep(stack: StackRecord, selector: string): number {
  const tests: Array<(step: StackStep, i: number) => boolean> = [
    (step) => step.id === selector,
    (step) => step.branch === selector,
    (step) => /^#\d+$/.test(selector) && step.pr?.number === Number(selector.slice(1)),
    (_, i) => /^\d+$/.test(selector) && Number(selector) === i + 1,
    (step) => basename(step.worktree) === selector,
  ];
  for (const test of tests) {
    const index = stack.steps.findIndex(test);
    if (index >= 0) return index;
  }
  throw usageError(`no step "${selector}" in stack "${stack.name}"`);
}

const nextStepId = (steps: StackStep[]) =>
  `s${Math.max(0, ...steps.map((step) => Number(/^s(\d+)$/.exec(step.id)?.[1] ?? 0))) + 1}`;

type Entered = { result: WtEnterResult; parentSha: string | null };

// INVARIANT: a new branch starts at the parent's commit (`<remote>/<base>` for the first step), so local base
// is never read or moved; an existing branch or worktree is attached as is and never given a start point.
function enterStep(repo: Repo, stack: StackRecord, branch: string, parent: string, from?: string): Entered {
  const { env, mainRoot } = repo;
  const existing =
    wt.branchExists(mainRoot, branch, env) || wt.listGitWorktrees(mainRoot, env).some((w) => w.branch === branch);
  if (existing && from !== undefined)
    throw usageError(`branch "${branch}" already exists; --from only applies to a new branch`);
  const parentRef = git.parentRef(env, mainRoot, stack, parent);
  let start: string | null = null;
  if (!existing) {
    start =
      from === undefined
        ? git.commitOf(env, mainRoot, parentRef)
        : asUsage(() => wt.resolveBaseCommit(repo.cwd, from, env));
    if (!start) throw new StackError(`parent "${parent}" does not name a commit in ${repo.repoName}`);
  }
  let result: WtEnterResult;
  try {
    result = wtEnterOp({ cwd: repo.cwd, env, home: repo.home, name: branch, from: start ?? undefined });
  } catch (error) {
    throw error instanceof WtError ? new StackError(error.message, error.exitCode) : error;
  }
  if (result.branch !== branch)
    throw new StackError(`${result.path} holds branch "${result.branch ?? "(detached)"}", not "${branch}"`);
  return { result, parentSha: start ?? git.mergeBase(env, mainRoot, parentRef, `refs/heads/${branch}`) };
}

/** Add a step on `branch` (top of the stack, or right after `after`) with its own linked worktree. */
export async function stackAddOp(opts: StackAddOptions): Promise<StackAddResult> {
  const repo = openRepo(opts);
  const { branch } = opts;
  asUsage(() => wt.validateBranchName(repo.mainRoot, branch, repo.env));
  return mutateState(repo.store, (state) => {
    const stack = pickStack(repo, state, opts.stack);
    if (branch === stack.base) throw usageError(`"${branch}" is the base of stack "${stack.name}"`);
    const owner = Object.values(state.stacks).find((s) => s.steps.some((step) => step.branch === branch));
    if (owner) throw usageError(`branch "${branch}" is already a step of stack "${owner.name}"`);
    const at = opts.after === undefined ? stack.steps.length : findStep(stack, opts.after) + 1;
    const parent = stack.steps[at - 1]?.branch ?? stack.base;
    const { result, parentSha } = enterStep(repo, stack, branch, parent, opts.from);
    const reparented: string[] = [];
    if (opts.after !== undefined)
      for (const child of stack.steps.filter((step) => step.parent === parent)) {
        child.parent = branch;
        reparented.push(child.id);
      }
    const now = new Date().toISOString();
    const step: StackStep = {
      id: nextStepId(stack.steps),
      branch,
      parent,
      parent_sha: parentSha,
      worktree: result.path,
      title: opts.title ?? null,
      pr: null,
      last_pushed_sha: git.commitOf(repo.env, repo.mainRoot, `refs/remotes/${stack.remote}/${branch}`) ?? "",
      created_at: now,
    };
    stack.steps.splice(at, 0, step);
    stack.updated_at = now;
    const made = { created: result.created, branch_existed: result.branch_existed, target_dir: result.target_dir };
    return { ...repoRef(repo), stack: stack.name, step, index: at + 1, worktree: result.path, ...made, reparented };
  });
}

function worktreeState(repo: Repo, step: StackStep): { worktree_state: WorktreeState; dirty: boolean | null } {
  if (!existsSync(step.worktree)) return { worktree_state: "missing", dirty: null };
  if (git.currentBranch(repo.env, step.worktree) !== step.branch)
    return { worktree_state: "wrong_branch", dirty: null };
  try {
    const dirty = wt.isWorktreeDirty(step.worktree, repo.env);
    return { worktree_state: dirty ? "dirty" : "clean", dirty };
  } catch {
    return { worktree_state: "unknown", dirty: null };
  }
}

type StatusInputs = { jobs: JobsRead; prs: StackPrLookups | null };

function stepStatus(repo: Repo, stack: StackRecord, step: StackStep, index: number, inputs: StatusInputs) {
  const { env, mainRoot } = repo;
  const parentRef = git.parentRef(env, mainRoot, stack, step.parent);
  const headRef = `refs/heads/${step.branch}`;
  const head = git.commitOf(env, mainRoot, headRef);
  const counts = head ? git.aheadBehind(env, mainRoot, parentRef, headRef) : null;
  const onto = git.commitOf(env, mainRoot, parentRef);
  const needsRestack =
    head && onto
      ? git.stepForkPoint(env, mainRoot, step.parent_sha, onto, head).needsRestack
      : (counts?.behind ?? 0) > 0;
  const remoteRef = `refs/remotes/${stack.remote}/${step.branch}`;
  const pushed =
    head && git.commitOf(env, mainRoot, remoteRef) ? git.aheadBehind(env, mainRoot, remoteRef, headRef) : null;
  const lookup = inputs.prs?.prs.get(step.branch);
  const pr = lookup && "pr" in lookup ? lookup.pr : null;
  const status: StackStepStatus = {
    index,
    id: step.id,
    branch: step.branch,
    parent: step.parent,
    parent_ref: parentRef,
    parent_sha: step.parent_sha,
    title: step.title,
    worktree: step.worktree,
    ...worktreeState(repo, step),
    head,
    ahead: counts?.ahead ?? null,
    behind: counts?.behind ?? null,
    needs_restack: needsRestack,
    remote: pushed ? { ref: remoteRef, ...pushed } : null,
    pr: pr ? { ...pr, base_mismatch: pr.state === "OPEN" && pr.base !== "" && pr.base !== step.parent } : null,
    pr_error: lookup && "error" in lookup ? lookup.error : null,
    jobs: inputs.jobs.error
      ? null
      : jobsIn(inputs.jobs.jobs, step.worktree).map(({ id, status, label, provider, workdir }) => ({
          id,
          status,
          label,
          provider,
          workdir,
        })),
  };
  return status;
}

function stackStatus(repo: Repo, state: StackRepoState, stack: StackRecord, inputs: StatusInputs): StackStatus {
  const steps = stack.steps.map((step, i) => stepStatus(repo, stack, step, i + 1, inputs));
  return {
    name: stack.name,
    base: stack.base,
    base_ref: git.parentRef(repo.env, repo.mainRoot, stack, stack.base),
    remote: stack.remote,
    backend: resolvedBackend(stack, repo.config, repo),
    active: stack.name === state.active_stack,
    needs_restack: steps.some((step) => step.needs_restack),
    steps,
  };
}

/** Each step's worktree, commits against its parent and remote, pull request, and active jobs. Read-only. */
export async function stackStatusOp(opts: StackStatusOptions): Promise<StackStatusResult> {
  if (opts.all && opts.stack !== undefined) throw usageError("--all and --stack cannot be combined");
  const repo = openRepo(opts);
  const state = readState(repo.store);
  const stacks = opts.all ? Object.values(state.stacks) : [pickStack(repo, state, opts.stack)];
  const warnings: string[] = [];
  const jobs = readActiveJobs(repo.store.stateDir);
  if (jobs.error) warnings.push(jobs.error);
  const branches = stacks.flatMap((s) => s.steps.map((step) => step.branch));
  const prs = opts.noPr ? null : await stackPrs(repo.mainRoot, branches, repo.env, opts.signal);
  if (prs?.warning) warnings.push(prs.warning);
  const out = stacks.map((stack) => stackStatus(repo, state, stack, { jobs, prs }));
  return { ...repoRef(repo), active_stack: state.active_stack, stacks: out, warnings };
}

type Change = (state: StackRepoState) => void;
type Save = (change: Change) => unknown;

function backendCtx(repo: Repo, signal: AbortSignal | undefined, save: Save): BackendCtx {
  return {
    env: repo.env,
    cwd: repo.cwd,
    mainRoot: repo.mainRoot,
    stateDir: repo.store.stateDir,
    signal,
    persist: async (stack, stepId, patch) => {
      await save((state) => {
        const live = Object.hasOwn(state.stacks, stack) ? state.stacks[stack] : undefined;
        const step = live?.steps.find((s) => s.id === stepId);
        if (!live || !step) throw new StackError(`step ${stepId} of stack "${stack}" disappeared while it was updated`);
        Object.assign(step, patch);
        live.updated_at = new Date().toISOString();
      });
    },
  };
}

// SAFETY: an explicit graphite stack always gets the graphite driver, whose gate fails closed when gt, the
// repo's Graphite setup, or branch tracking is missing; it never quietly falls back to plain git.
function driverFor(repo: Repo, stack: StackRecord): StackBackendDriver {
  return resolvedBackend(stack, repo.config, repo) === "graphite" ? graphiteBackend : gitBackend;
}

type Target = { repo: Repo; stack: StackRecord; ctx: BackendCtx; save: (change: Change) => Promise<void> };

// INVARIANT: a missing stack is reported from a plain read, so it never creates the state folder; a real run then
// holds the repo's lock for the whole mutation and works on the stack as re-read inside it.
async function withTarget<T>(opts: Targeted, work: (target: Target) => Promise<T>): Promise<T> {
  const repo = openRepo(opts);
  const picked = pickStack(repo, readState(repo.store), opts.stack);
  if (opts.dryRun) {
    const save = (change: Change) => mutateState(repo.store, change, opts.signal);
    return work({ repo, stack: picked, ctx: backendCtx(repo, opts.signal, save), save });
  }
  return withRepoLock(repo.store, opts.signal, (held) => {
    const stack = Object.hasOwn(held.state.stacks, picked.name) ? held.state.stacks[picked.name] : undefined;
    if (!stack) throw new StackError(`stack "${picked.name}" disappeared before it could be changed`);
    const save = async (change: Change) => held.save(change);
    return work({ repo, stack, ctx: backendCtx(repo, opts.signal, held.save), save });
  });
}

/** Rebase each step onto its parent, bottom to top; stops at the first conflict. Never touches local base. */
export function stackRestackOp(opts: StackRestackOptions): Promise<StackRestackOpResult> {
  return withTarget(opts, async ({ repo, stack, ctx }) => {
    const restackOpts = { fetch: opts.fetch ?? true, dryRun: opts.dryRun ?? false };
    return { ...repoRef(repo), ...(await driverFor(repo, stack).restack(ctx, stack, restackOpts)) };
  });
}

/** Restack (unless told not to), push each step with an exact lease, and open or retarget its pull request. */
export function stackSubmitOp(opts: StackSubmitOptions): Promise<StackSubmitOpResult> {
  return withTarget(opts, async ({ repo, stack, ctx }) => {
    const submitOpts = { ready: opts.ready ?? false, restack: opts.restack ?? true, dryRun: opts.dryRun ?? false };
    return { ...repoRef(repo), ...(await driverFor(repo, stack).submit(ctx, stack, submitOpts)) };
  });
}

/** Remove steps whose pull requests merged and hold their local head, then reparent and retarget the rest. */
export function stackCleanupOp(opts: StackCleanupOptions): Promise<StackCleanupResult> {
  return withTarget(opts, async ({ repo, stack, ctx, save }) => {
    const cleanupOpts = { dryRun: opts.dryRun ?? false, deleteEmptyStack: !!opts.deleteEmptyStack };
    return { ...repoRef(repo), ...(await cleanupStack({ ...ctx, save }, stack, cleanupOpts)) };
  });
}
