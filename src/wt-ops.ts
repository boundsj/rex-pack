// Worktree operations shared by `rex-pack wt` and the MCP `wt` tool. Callers pass cwd and env; nothing here chdirs.
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { type Job, type JobStatus, Store } from "./store.ts";
import { canonicalPath, inside } from "./sys/fs.ts";
import type { CheckoutInfo, GitWorktree } from "./worktrees.ts";
import * as git from "./worktrees.ts";
import { checkGhAvailable, lookupPrs, type WtPrInfo, type WtPrLookupResult } from "./wt-pr.ts";

export type { WtPrInfo, WtPrLookupResult } from "./wt-pr.ts";

/** A worktree command failure; exitCode 2 is a usage error, 1 everything else. */
export class WtError extends Error {
  readonly exitCode: 1 | 2;
  constructor(message: string, exitCode: 1 | 2 = 1) {
    super(message);
    this.name = "WtError";
    this.exitCode = exitCode;
  }
}

type WtBaseOptions = { cwd: string; env: NodeJS.ProcessEnv; home?: string | undefined };
type WtJobsOptions = WtBaseOptions & { stateDir?: string | undefined };
type Removal = { beforeRemove?: ((mainRoot: string) => void) | undefined };
export type WtEnterOptions = WtBaseOptions & { name: string; from?: string | undefined };
export type WtListOptions = WtJobsOptions & { signal?: AbortSignal | undefined };
/** `beforeRemove` gets the main root just before removal, only when `cwd` is inside the worktree being removed. */
export type WtCleanupOptions = WtJobsOptions & Removal & { name?: string | undefined; force?: boolean | undefined };
export type WtCleanupMergedOptions = WtListOptions & Removal & { dryRun?: boolean | undefined };

export interface WtEnterResult {
  created: boolean;
  branch_existed: boolean;
  name: string;
  dir_name: string;
  branch: string | null;
  repo: string;
  main_root: string;
  path: string;
  target_dir: string;
  origin: string | null;
  base: string | null;
  origin_dirty: boolean;
}

export type WtJobRef = Pick<Job, "id" | "status" | "label" | "provider" | "branch" | "block_id" | "workdir"> & {
  active: boolean;
};

export interface WtListEntry {
  name: string;
  path: string;
  branch: string | null;
  head: string | null;
  is_main: boolean;
  is_current: boolean;
  dirty: boolean | null;
  locked: boolean;
  lock_reason: string | null;
  prunable: boolean;
  origin: string | null;
  pr: WtPrInfo | null;
  pr_error: string | null;
  jobs: WtJobRef[];
}

type WtRepoRef = { repo: string; main_root: string; root: string };
export type WtListResult = WtRepoRef & { worktrees: WtListEntry[]; warnings: string[] };

type WtTarget = { name: string; branch: string | null; path: string };
type WtAfterRemoval = { cd_target: string | null; warnings: string[] };
export type WtCleanupResult =
  | (WtTarget & WtAfterRemoval & { removed: true; forced: boolean; branch_deleted: boolean })
  | (WtTarget & { removed: false; reasons: string[] });

export type WtMergedRemoved = { name: string; path: string; branch: string; pr: number; branch_deleted: boolean };
export type WtMergedKept = WtTarget & { reason: string };
export type WtCleanupMergedResult = WtAfterRemoval & {
  dry_run: boolean;
  removed: WtMergedRemoved[];
  kept: WtMergedKept[];
};

const ACTIVE_STATUSES: readonly JobStatus[] = ["launching", "running", "blocked", "waiting"];
const isActiveJob = (job: Job) => ACTIVE_STATUSES.includes(job.status);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const short = (sha: string) => sha.slice(0, 12);
const wtName = (wt: GitWorktree) => wt.branch ?? basename(wt.path);

/** The rex-pack state folder for `env`, without creating it. */
export function resolveStateDir(env: NodeJS.ProcessEnv, stateDir?: string, home: string = homedir()): string {
  if (stateDir) return stateDir;
  return env.REX_PACK_STATE_DIR ?? join(env.XDG_STATE_HOME ?? join(home, ".local", "state"), "rex-pack");
}

type Repo = { cwd: string; env: NodeJS.ProcessEnv; info: CheckoutInfo; root: string; worktrees: GitWorktree[] };

function openRepo(opts: WtBaseOptions): Repo {
  const cwd = canonicalPath(opts.cwd);
  let info: CheckoutInfo;
  try {
    info = git.inspectCheckout(cwd, opts.env);
  } catch (error) {
    throw new WtError(`${cwd} is not in a standard git checkout: ${messageOf(error)}`, 2);
  }
  const root = canonicalPath(git.worktreesRoot(opts.env, opts.home ?? homedir()));
  return { cwd, env: opts.env, info, root, worktrees: git.listGitWorktrees(info.mainRoot, opts.env) };
}

const deepestWorktree = (wts: GitWorktree[], path: string) =>
  [...wts].sort((a, b) => b.path.length - a.path.length).find((wt) => inside(wt.path, path));

const nestedWorktrees = (targetPath: string, allWorktrees: GitWorktree[]) =>
  allWorktrees.filter((wt) => wt.path !== targetPath && inside(targetPath, wt.path));

const findLinked = (wts: GitWorktree[], name: string) => {
  const linked = wts.filter((wt) => !wt.isMain);
  return linked.find((wt) => wt.branch === name) ?? linked.find((wt) => basename(wt.path) === name);
};

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

type JobsRead = { byPath: Map<string, Job[]>; error: string | null };
type JobsFile = { path: string; seen: boolean };

function jobsFile(opts: WtJobsOptions): JobsFile {
  const path = join(resolveStateDir(opts.env, opts.stateDir, opts.home), "jobs.sqlite");
  return { path, seen: existsSync(path) };
}

// INVARIANT: never creates the state folder or database and never writes; each job goes to the deepest worktree
// holding its workdir, so a worktree nested in the main checkout claims its own jobs.
function readJobs(file: JobsFile, wts: GitWorktree[]): JobsRead {
  const byPath = new Map<string, Job[]>();
  let store: Store | null = null;
  try {
    if (!file.seen && !statSync(file.path, { throwIfNoEntry: false })) return { byPath, error: null };
    file.seen = true;
    store = Store.readOnly(file.path);
    for (const job of store.list()) {
      const wt = deepestWorktree(wts, canonicalPath(job.workdir));
      if (wt) byPath.set(wt.path, [...(byPath.get(wt.path) ?? []), job]);
    }
    return { byPath, error: null };
  } catch (error) {
    return { byPath, error: `cannot read ${file.path}: ${messageOf(error)}` };
  } finally {
    store?.close();
  }
}

/** Jobs `rex-pack cleanup JOB` still has work for: the worktree's own branch, an open pane, or still active. */
const lingeringJobs = (jobs: Job[], wt: GitWorktree) =>
  jobs.filter((job) => (wt.branch !== null && job.branch === wt.branch) || job.block_id !== null || isActiveJob(job));

const lingeringWarnings = (jobs: Job[], wt: GitWorktree) =>
  lingeringJobs(jobs, wt).map(
    (job) => `job ${job.id} (${job.status}) still records ${wt.path}; see \`rex-pack cleanup ${job.id}\``,
  );

function validCdTarget(dir: string | null | undefined, removedPath: string, worktrees?: GitWorktree[]): string | null {
  const trimmed = dir?.trim();
  if (!trimmed || !isDir(trimmed)) return null;
  const real = canonicalPath(trimmed);
  if (inside(removedPath, real)) return null;
  if (worktrees && !worktrees.some((entry) => inside(entry.path, real))) return null;
  return trimmed;
}

function cdTargetFor(repo: Repo, wt: GitWorktree, origin: string | null): string | null {
  if (!inside(wt.path, repo.cwd)) return null;
  return (
    validCdTarget(repo.env.WT_PREV_DIR, wt.path, repo.worktrees) ?? validCdTarget(origin, wt.path) ?? repo.info.mainRoot
  );
}

function enterResult(repo: Repo, wt: { path: string; branch: string | null }, made: Partial<WtEnterResult>) {
  const prefixed = repo.info.prefix ? resolve(wt.path, repo.info.prefix) : wt.path;
  const result: WtEnterResult = {
    created: false,
    branch_existed: true,
    name: wt.branch ?? basename(wt.path),
    dir_name: basename(wt.path),
    branch: wt.branch,
    repo: repo.info.repoName,
    main_root: repo.info.mainRoot,
    path: wt.path,
    target_dir: isDir(prefixed) ? prefixed : wt.path,
    origin: git.readWtOrigin(wt.path, repo.env),
    base: null,
    origin_dirty: repo.info.originDirty,
    ...made,
  };
  return result;
}

function checkCandidate(repo: Repo, path: string, prunable: GitWorktree | undefined): void {
  const registered = repo.worktrees.find((wt) => wt.path === path);
  if (registered && registered !== prunable)
    throw new WtError(`${path} is already the worktree for branch "${wtName(registered)}"`, 1);
  if (!existsSync(path)) return;
  let other: string | null = null;
  try {
    const found = git.inspectCheckout(path, repo.env);
    if (found.topLevel === path) other = found.mainRoot;
  } catch {
    other = null;
  }
  const what = other ? `a worktree of ${other}` : `not a worktree of ${repo.info.repoName}`;
  throw new WtError(`${path} already exists and is ${what}`, 1);
}

function createLinked(
  repo: Repo,
  name: string,
  from: string | undefined,
  prunable: GitWorktree | undefined,
): WtEnterResult {
  const { mainRoot, repoName } = repo.info;
  const path = join(canonicalPath(join(repo.root, repoName)), git.sanitizeDirName(name));
  checkCandidate(repo, path, prunable);
  const existed = git.branchExists(mainRoot, name, repo.env);
  if (existed && from !== undefined)
    throw new WtError(`branch "${name}" already exists; --from only applies to a new branch`, 2);
  let base: string;
  try {
    base = git.resolveBaseCommit(
      existed ? mainRoot : repo.cwd,
      existed ? `refs/heads/${name}` : (from ?? "HEAD"),
      repo.env,
    );
  } catch (error) {
    throw new WtError(messageOf(error), 2);
  }
  try {
    if (prunable) git.deleteLinkedWorktree(mainRoot, prunable.path, {}, repo.env);
    git.addLinkedWorktree(mainRoot, path, name, existed ? null : base, repo.env);
  } catch (error) {
    throw new WtError(messageOf(error), 1);
  }
  const origin = repo.cwd;
  git.writeWtOrigin(path, origin, repo.env);
  return enterResult(repo, { path, branch: name }, { created: true, branch_existed: existed, origin, base });
}

/** Enter the linked worktree for `name`, creating it (and its branch, from `from` or HEAD) when missing. */
export function wtEnterOp(opts: WtEnterOptions): WtEnterResult {
  const repo = openRepo(opts);
  const { name } = opts;
  try {
    git.validateBranchName(repo.info.mainRoot, name, repo.env);
  } catch (error) {
    throw new WtError(messageOf(error), 2);
  }
  const main = repo.worktrees.find((wt) => wt.isMain);
  if (main?.branch === name)
    throw new WtError(`branch "${name}" is checked out in the main worktree at ${repo.info.mainRoot}`, 2);
  const match = findLinked(repo.worktrees, name);
  if (match && !match.prunable) {
    if (opts.from !== undefined)
      throw new WtError(`worktree "${name}" already exists at ${match.path}; --from only applies when creating`, 2);
    return enterResult(repo, match, {});
  }
  if (match?.branch === null) {
    const target = /^[\w./-]+$/.test(name) ? name : `'${name.replaceAll("'", "'\\''")}'`;
    throw new WtError(
      `worktree "${name}" has a detached HEAD at ${match.head ?? "an unknown commit"}. Remove it with \`rex-pack wt cleanup -f ${target}\` first.`,
    );
  }
  return createLinked(repo, name, opts.from, match);
}

const toJobRef = ({ id, status, label, provider, branch, block_id, workdir }: Job): WtJobRef => {
  return { id, status, label, provider, branch, block_id, workdir, active: ACTIVE_STATUSES.includes(status) };
};

function dirtyOrNull(wt: GitWorktree, env: NodeJS.ProcessEnv): boolean | null {
  if (wt.prunable || !existsSync(wt.path)) return null;
  try {
    return git.isWorktreeDirty(wt.path, env);
  } catch {
    return null;
  }
}

async function prLookups(repo: Repo, wts: GitWorktree[], warnings: string[], signal?: AbortSignal) {
  const branches = wts.flatMap((wt) => (!wt.isMain && wt.branch ? [wt.branch] : []));
  if (!branches.length) return new Map<string, WtPrLookupResult>();
  const gh = await checkGhAvailable(repo.info.mainRoot, repo.env, signal);
  if (!gh.ok) {
    warnings.push(`pull request status unavailable: ${gh.reason}`);
    return new Map<string, WtPrLookupResult>();
  }
  const { results, warning } = await lookupPrs(repo.info.mainRoot, branches, repo.env, signal);
  if (warning) warnings.push(warning);
  return results;
}

/** Every worktree of the caller's repo (main first) with dirtiness, wt-origin, pull request, and rex-pack jobs. */
export async function wtListOp(opts: WtListOptions): Promise<WtListResult> {
  const repo = openRepo(opts);
  const warnings: string[] = [];
  const jobs = readJobs(jobsFile(opts), repo.worktrees);
  if (jobs.error) warnings.push(jobs.error);
  const prs = await prLookups(repo, repo.worktrees, warnings, opts.signal);
  const current = deepestWorktree(repo.worktrees, repo.cwd);
  const worktrees = repo.worktrees.map((wt): WtListEntry => {
    const lookup = wt.branch ? prs.get(wt.branch) : undefined;
    const shown = lingeringJobs(jobs.byPath.get(wt.path) ?? [], wt);
    return {
      name: wtName(wt),
      path: wt.path,
      branch: wt.branch,
      head: wt.head,
      is_main: wt.isMain,
      is_current: wt === current,
      dirty: dirtyOrNull(wt, repo.env),
      locked: wt.locked,
      lock_reason: wt.lockReason,
      prunable: wt.prunable,
      origin: wt.isMain || wt.prunable ? null : git.readWtOrigin(wt.path, repo.env),
      pr: lookup?.ok ? lookup.pr : null,
      pr_error: lookup && !lookup.ok ? lookup.error : null,
      jobs: shown.map(toJobRef),
    };
  });
  return { repo: repo.info.repoName, main_root: repo.info.mainRoot, root: repo.root, worktrees, warnings };
}

function cleanupTarget(repo: Repo, name: string | undefined): GitWorktree {
  const main = repo.worktrees.find((wt) => wt.isMain);
  const mainRefusal = () => new WtError(`${repo.info.mainRoot} is the main worktree and is never cleaned up`, 2);
  if (name === undefined) {
    const current = deepestWorktree(repo.worktrees, repo.cwd);
    if (!current || current.isMain) throw mainRefusal();
    return current;
  }
  const found = findLinked(repo.worktrees, name);
  if (found) return found;
  if (main && (main.branch === name || basename(main.path) === name)) throw mainRefusal();
  throw new WtError(`no worktree named "${name}" in ${repo.info.repoName}`, 1);
}

function dirtyReason(repo: Repo, wt: GitWorktree): string | null {
  if (wt.prunable) return null;
  try {
    return git.isWorktreeDirty(wt.path, repo.env) ? "uncommitted changes" : null;
  } catch (error) {
    return `cannot check for uncommitted changes: ${messageOf(error)}`;
  }
}

function unmergedReason(repo: Repo, wt: GitWorktree, origin: string | null): string | null {
  if (!wt.head) return null;
  const { mainRoot } = repo.info;
  const targets = git.mergeTargets(mainRoot, wt.branch, origin, repo.env);
  if (targets.some((sha) => git.isAncestor(mainRoot, wt.head ?? "", sha, repo.env) === "ancestor")) return null;
  const count = targets[0] ? git.unmergedCommitCount(mainRoot, wt.head, targets[0], repo.env) : null;
  const commits = count === null ? "commits" : `${count} commit${count === 1 ? "" : "s"}`;
  return `${commits} not merged anywhere known (use --force, or \`wt cleanup --merged\` once its PR merges)`;
}

function removalBlockers(path: string, worktrees: GitWorktree[], jobs: JobsRead): string[] {
  const reasons = nestedWorktrees(path, worktrees).map((wt) => `contains nested worktree ${wt.path}; remove it first`);
  if (jobs.error) reasons.push(`${jobs.error}; cannot rule out active rex-pack jobs`);
  for (const job of (jobs.byPath.get(path) ?? []).filter(isActiveJob))
    reasons.push(`active rex-pack job (${job.id}: ${job.status})`);
  return reasons;
}

const DETACHED_REASON = "detached HEAD (no branch to protect commits; use --force to remove)";

function currentRemovalGuard(repo: Repo, wt: GitWorktree, file: JobsFile) {
  const worktrees = git.listGitWorktrees(repo.info.mainRoot, repo.env);
  const current = worktrees.find((entry) => entry.path === wt.path);
  const jobs = readJobs(file, worktrees);
  const blockers = removalBlockers(wt.path, worktrees, jobs);
  if (!current) blockers.push("worktree is no longer registered");
  else if (current.branch !== wt.branch)
    blockers.push(current.branch === null ? DETACHED_REASON : "branch changed during cleanup");
  return { blockers, jobs: jobs.byPath.get(wt.path) ?? [] };
}

function cleanupReasons(repo: Repo, wt: GitWorktree, jobs: JobsRead, origin: string | null, force: boolean) {
  const reasons: string[] = [];
  if (wt.locked) reasons.push(`worktree is locked${wt.lockReason ? ` (${wt.lockReason})` : ""}; unlock it first`);
  if (force) return reasons;
  reasons.push(...removalBlockers(wt.path, repo.worktrees, jobs));
  if (wt.branch === null) reasons.push(DETACHED_REASON);
  const dirty = dirtyReason(repo, wt);
  if (dirty) reasons.push(dirty);
  const unmerged = unmergedReason(repo, wt, origin);
  if (unmerged) reasons.push(unmerged);
  return reasons;
}

function headMoved(repo: Repo, wt: GitWorktree, verified: string): string | null {
  const now = git.currentHead(wt.path, repo.env);
  if (now === verified) return null;
  return `HEAD moved from ${short(verified)} to ${now ? short(now) : "nothing"} while checking; run it again`;
}

// INVARIANT: with a verified SHA the branch is deleted only if it still points there, so a commit made during the
// checks keeps its branch; only a forced cleanup (verified null) deletes whatever the branch holds.
function deleteBranch(repo: Repo, branch: string, verified: string | null, warnings: string[]): boolean {
  const { mainRoot } = repo.info;
  if (verified === null) {
    const deleted = git.deleteLocalBranch(mainRoot, branch, repo.env);
    if (!deleted) warnings.push(`could not delete branch ${branch}`);
    return deleted;
  }
  const state = git.deleteBranchAt(mainRoot, branch, verified, repo.env);
  if (state === "in_use") warnings.push(`branch ${branch} is checked out in another worktree; kept it`);
  if (typeof state === "object") warnings.push(`could not delete branch ${branch}: ${state.message}`);
  if (state === "moved") warnings.push(`branch ${branch} moved past ${short(verified)} during cleanup; kept it`);
  if (state === "missing") warnings.push(`branch ${branch} was already gone`);
  return state === "deleted";
}

/** Remove one linked worktree and its branch, refusing (unless forced) when work or jobs would be lost. */
export function wtCleanupOp(opts: WtCleanupOptions): WtCleanupResult {
  const repo = openRepo(opts);
  const wt = cleanupTarget(repo, opts.name);
  const [name, branch, path, force] = [wtName(wt), wt.branch, wt.path, opts.force === true];
  const file = jobsFile(opts);
  const jobs = readJobs(file, repo.worktrees);
  const origin = wt.prunable ? null : git.readWtOrigin(path, repo.env);
  const reasons = cleanupReasons(repo, wt, jobs, origin, force);
  if (reasons.length) return { removed: false, name, branch, path, reasons };
  const verified = force ? null : wt.head;
  const moved = verified && !wt.prunable ? headMoved(repo, wt, verified) : null;
  if (moved) return { removed: false, name, branch, path, reasons: [moved] };
  const cdTarget = cdTargetFor(repo, wt, origin);
  if (cdTarget) opts.beforeRemove?.(repo.info.mainRoot);
  const guard = force ? null : currentRemovalGuard(repo, wt, file);
  if (guard?.blockers.length) return { removed: false, name, branch, path, reasons: guard.blockers };
  try {
    git.deleteLinkedWorktree(repo.info.mainRoot, path, { force }, repo.env);
  } catch (error) {
    throw new WtError(messageOf(error), 1);
  }
  const warnings = lingeringWarnings(guard?.jobs ?? jobs.byPath.get(path) ?? [], wt);
  const branchDeleted = branch ? deleteBranch(repo, branch, verified, warnings) : false;
  git.removeEmptyRepoDir(repo.root, repo.info.repoName);
  const after = { branch_deleted: branchDeleted, cd_target: cdTarget, warnings };
  return { removed: true, forced: force, name, branch, path, ...after };
}

function mergedKeepReason(repo: Repo, wt: GitWorktree, jobs: JobsRead, lookup: WtPrLookupResult | undefined) {
  const [blocker] = removalBlockers(wt.path, repo.worktrees, jobs);
  if (blocker) return blocker;
  if (wt.locked) return "worktree is locked";
  if (!wt.branch || !wt.head) return "detached HEAD (no branch)";
  const dirty = dirtyReason(repo, wt);
  if (dirty) return dirty;
  if (!lookup) return "pull request status unavailable";
  if (!lookup.ok) return `pull request lookup failed: ${lookup.error}`;
  const { pr } = lookup;
  if (!pr) return "no pull request";
  if (pr.state !== "MERGED") return `PR #${pr.number} is ${pr.state}`;
  const state = git.isAncestor(repo.info.mainRoot, wt.head, pr.head_ref_oid, repo.env);
  if (state === "unknown_ref") return `PR #${pr.number} head (${short(pr.head_ref_oid)}) is not available locally`;
  if (state === "not_ancestor") return `HEAD (${short(wt.head)}) is not an ancestor of merged PR #${pr.number}`;
  return null;
}

type Sweep = {
  repo: Repo;
  file: JobsFile;
  jobs: JobsRead;
  prs: Map<string, WtPrLookupResult>;
  out: WtCleanupMergedResult;
};

/** The worktree as git sees it now, or why it must be kept because it changed since the snapshot `snap`. */
function reverify(sweep: Sweep, snap: GitWorktree, fresh: GitWorktree | undefined): GitWorktree | string {
  if (!fresh) return "worktree is no longer registered";
  if (fresh.branch !== snap.branch) return "branch changed during the sweep";
  const head = fresh.prunable ? fresh.head : git.currentHead(fresh.path, sweep.repo.env);
  if (head !== snap.head) return `HEAD moved during the sweep (now ${head ? short(head) : "unreadable"})`;
  return { ...fresh, head };
}

function sweepOne(sweep: Sweep, snap: GitWorktree, fresh: GitWorktree | undefined, opts: WtCleanupMergedOptions) {
  const { repo, out } = sweep;
  const { mainRoot } = repo.info;
  const [name, path, branch] = [wtName(snap), snap.path, snap.branch];
  const lookup = branch ? sweep.prs.get(branch) : undefined;
  const wt = reverify(sweep, snap, fresh);
  const reason = typeof wt === "string" ? wt : mergedKeepReason(repo, wt, sweep.jobs, lookup);
  const pr = lookup?.ok ? lookup.pr : null;
  if (reason || typeof wt === "string" || !branch || !pr || !wt.head) {
    out.kept.push({ name, path, branch, reason: reason ?? "no pull request" });
    return;
  }
  if (out.dry_run) {
    out.removed.push({ name, path, branch, pr: pr.number, branch_deleted: false });
    return;
  }
  const cdTarget = cdTargetFor(repo, wt, wt.prunable ? null : git.readWtOrigin(path, repo.env));
  if (cdTarget) opts.beforeRemove?.(mainRoot);
  const guard = currentRemovalGuard(repo, wt, sweep.file);
  const [blocker] = guard.blockers;
  if (blocker) {
    out.kept.push({ name, path, branch, reason: blocker });
    return;
  }
  try {
    git.deleteLinkedWorktree(mainRoot, path, {}, repo.env);
  } catch (error) {
    out.kept.push({ name, path, branch, reason: `git refused to remove it: ${messageOf(error)}` });
    return;
  }
  out.cd_target = cdTarget ?? out.cd_target;
  const branchDeleted = deleteBranch(repo, branch, wt.head, out.warnings);
  out.removed.push({ name, path, branch, pr: pr.number, branch_deleted: branchDeleted });
  out.warnings.push(...lingeringWarnings(guard.jobs, wt));
}

/** Remove every linked worktree whose clean HEAD is contained in its branch's merged pull request. */
export async function wtCleanupMergedOp(opts: WtCleanupMergedOptions): Promise<WtCleanupMergedResult> {
  const repo = openRepo(opts);
  const { mainRoot } = repo.info;
  const file = jobsFile(opts);
  const gh = await checkGhAvailable(mainRoot, repo.env, opts.signal);
  if (!gh.ok) throw new WtError(`wt cleanup --merged needs the GitHub CLI: ${gh.reason}`, 1);
  const out: WtCleanupMergedResult = {
    dry_run: opts.dryRun ?? false,
    removed: [],
    kept: [],
    cd_target: null,
    warnings: [],
  };
  const fetched = await git.fetchOriginAsync(mainRoot, repo.env, opts.signal);
  if (fetched.warning) out.warnings.push(fetched.warning);
  const linked = repo.worktrees.filter((wt) => !wt.isMain);
  const branches = linked.flatMap((wt) => (wt.branch ? [wt.branch] : []));
  const lookups = branches.length ? await lookupPrs(mainRoot, branches, repo.env, opts.signal) : null;
  if (lookups?.warning) out.warnings.push(lookups.warning);
  repo.worktrees = git.listGitWorktrees(mainRoot, repo.env);
  const jobs = readJobs(file, repo.worktrees);
  const sweep: Sweep = { repo, file, jobs, prs: lookups?.results ?? new Map(), out };
  const fresh = new Map(repo.worktrees.map((wt) => [wt.path, wt]));
  for (const snap of linked) {
    if (opts.signal?.aborted) throw new WtError("wt cleanup --merged was cancelled", 1);
    sweepOne(sweep, snap, fresh.get(snap.path), opts);
  }
  if (!out.dry_run && out.removed.length) git.removeEmptyRepoDir(repo.root, repo.info.repoName);
  const target = out.cd_target;
  if (target && (!isDir(target) || out.removed.some(({ path }) => inside(path, canonicalPath(target)))))
    out.cd_target = mainRoot;
  return out;
}
