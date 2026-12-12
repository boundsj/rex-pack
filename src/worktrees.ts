// Worktrees rex-pack makes for workers, removed (only its own) once their changes are in the origin checkout.
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { canonicalPath, expandHome, inside } from "./sys/fs.ts";
import { cleanGitEnv, runSupervised } from "./sys/process.ts";
import { UNSAFE_NAME_RE } from "./ui/format.ts";

const PIPE_OUT: ("ignore" | "pipe")[] = ["ignore", "pipe", "pipe"];
const firstLine = (text: string) =>
  text
    .trim()
    .split("\n")[0]
    ?.replace(/^(fatal|error): /, "") ?? "";

/** A concise error for a failed git call: its first stderr line, not the whole command. */
function gitFailure(args: string[], error: unknown): Error {
  const { stderr, message } = error as { stderr?: unknown; message?: string };
  return new Error(
    `git ${args[0]} failed: ${firstLine(String(stderr ?? "")) || firstLine(message ?? "unknown error")}`,
  );
}

const gitIn = (env: NodeJS.ProcessEnv, dir: string, ...args: string[]) => {
  try {
    return execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      env: cleanGitEnv(env),
      stdio: PIPE_OUT,
    }).trim();
  } catch (error) {
    throw gitFailure(args, error);
  }
};
const gitTry = (env: NodeJS.ProcessEnv, dir: string, ...args: string[]) =>
  spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: cleanGitEnv(env), stdio: PIPE_OUT });
const git = (dir: string, ...args: string[]) => gitIn(process.env, dir, ...args);

export interface Worktree {
  path: string;
  branch: string;
  base: string;
  origin: string; // top of the checkout it was made from, where changes get combined
  originDirty?: boolean;
}

/** Where worktrees live: REX_PACK_WORKTREES_DIR, else WT_HOME, else <REX_PACK_STATE_DIR>/worktrees, else ~/.rex-pack/worktrees. */
export function worktreesRoot(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const set = (name: string) => {
    const value = env[name]?.trim();
    return value ? resolve(expandHome(value, home)) : null;
  };
  const state = set("REX_PACK_STATE_DIR");
  return (
    set("REX_PACK_WORKTREES_DIR") ??
    set("WT_HOME") ??
    (state ? join(state, "worktrees") : null) ??
    join(home, ".rex-pack", "worktrees")
  );
}

/** The main checkout of the repository holding `dir` and its folder name; throws unless it is a non-bare `<root>/.git` repo. */
export function repoSlug(dir: string, env: NodeJS.ProcessEnv = process.env): { mainRoot: string; repoName: string } {
  const commonDir = gitIn(env, dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const bare = gitIn(env, dir, "rev-parse", "--is-bare-repository") === "true";
  if (bare || basename(commonDir) !== ".git")
    throw new Error(`${dir} is not in a standard (non-bare, non-submodule) checkout`);
  const mainRoot = canonicalPath(dirname(commonDir));
  return { mainRoot, repoName: basename(mainRoot) };
}

const wtOriginFile = (wtPath: string, env: NodeJS.ProcessEnv) =>
  join(gitIn(env, wtPath, "rev-parse", "--path-format=absolute", "--git-dir"), "wt-origin");

/** The checkout a worktree was made from, as recorded in its git folder; null when unrecorded. */
export function readWtOrigin(wtPath: string, env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    return readFileSync(wtOriginFile(wtPath, env), "utf8").trim() || null;
  } catch {
    return null;
  }
}

export function writeWtOrigin(wtPath: string, origin: string, env: NodeJS.ProcessEnv = process.env): void {
  writeFileSync(wtOriginFile(wtPath, env), `${origin}\n`);
}

/** Job paths are canonical at launch. Do not follow a replacement link when starting or resuming. */
export function isWorktreeDir(root: string, dir: string): boolean {
  if (!inside(root, dir)) return false;
  try {
    let path = root;
    for (const part of relative(root, dir).split(sep)) {
      path = join(path, part);
      if (!lstatSync(path).isDirectory()) return false;
    }
    return realpathSync(dir) === dir;
  } catch {
    return false;
  }
}

/** Map the caller's folder into another checkout without following links supplied by that checkout. */
export function worktreeTarget(root: string, checkout: string, cwd: string): string {
  if (!isWorktreeDir(root, root)) throw new Error(`worktree path changed: ${root}`);
  if (checkout === cwd || !inside(checkout, cwd)) return root;
  const target = join(root, relative(checkout, cwd));
  return isWorktreeDir(root, target) ? target : root;
}

export function createWorktree(dir: string, id: string, root: string, env: NodeJS.ProcessEnv = process.env): Worktree {
  let origin: string;
  try {
    origin = gitIn(env, dir, "rev-parse", "--show-toplevel");
  } catch {
    throw new Error(`--worktree needs a git checkout, and ${dir} is not in one`);
  }
  let repoName: string;
  try {
    repoName = repoSlug(origin, env).repoName;
  } catch {
    repoName = basename(canonicalPath(origin));
  }
  mkdirSync(join(root, repoName), { recursive: true });
  const base = gitIn(env, origin, "rev-parse", "HEAD");
  const parent = join(realpathSync(root), repoName);
  if (realpathSync(parent) !== parent) throw new Error(`worktree parent is a symlink: ${parent}`);
  const [branch, path] = [`rex-pack/${id}`, join(parent, id)];
  const originDirty = gitIn(env, origin, "status", "--porcelain") !== "";
  gitIn(env, origin, "worktree", "add", "-q", "-b", branch, path, base);
  writeWtOrigin(path, canonicalPath(origin), env);
  return { path, branch, base, origin, originDirty };
}

/** Whether the branch's committed changes are in the origin's files, however they got there (dirty: not yet). */
export function integration(wt: Worktree): { integrated: boolean; reason: string } {
  if (existsSync(wt.path)) {
    if (!isWorktreeDir(wt.path, wt.path)) throw new Error(`worktree path changed: ${wt.path}`);
    const dirty = git(wt.path, "status", "--porcelain");
    if (dirty) return { integrated: false, reason: `uncommitted changes in ${wt.path}:\n${dirty}` };
  } else if (!branchExists(wt.origin, wt.branch)) {
    return { integrated: true, reason: "worktree already gone" };
  }
  const ref = `refs/heads/${wt.branch}`;
  const fields = git(wt.origin, "diff", "--name-status", "--no-renames", "-z", wt.base, ref, "--").split("\0").values();
  const missing: string[] = [];
  let count = 0;
  for (const status of fields) {
    if (!status) break;
    const file = fields.next().value;
    if (!file) throw new Error("git diff returned a status without a path");
    count++;
    if (!sameAsBranch(wt.origin, ref, status, file)) missing.push(file);
  }
  if (missing.length) return { integrated: false, reason: `not yet in ${wt.origin}: ${missing.join(", ")}` };
  const reason = count ? `all ${count} changed file(s) are in ${wt.origin}` : "no changes";
  return { integrated: true, reason };
}

function pathPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

function sameAsBranch(origin: string, ref: string, status: string, file: string): boolean {
  const onDisk = join(origin, file);
  if (status.startsWith("D")) return !pathPresent(onDisk);
  if (!existsSync(onDisk)) return false;
  try {
    const expected = git(origin, "rev-parse", "--verify", "--end-of-options", `${ref}:${file}`);
    return git(origin, "hash-object", "--", onDisk) === expected;
  } catch {
    return false;
  }
}

/** Remove the worktree and its branch. Call only after integration() says so, or on --force. */
export function removeWorktree(wt: Worktree, force = false): void {
  const matches = (entry: GitWorktree) => entry.path === wt.path && entry.branch === wt.branch;
  if (existsSync(wt.path) || listGitWorktrees(wt.origin, process.env).some(matches)) {
    deleteLinkedWorktree(wt.origin, wt.path, { force }, process.env);
  }
  try {
    git(wt.origin, "branch", "-D", wt.branch);
  } catch {
    return;
  }
}

const INVISIBLE_MARK_RE = /[\u061c\u200b-\u200f\u2060-\u2065\ufeff]/;

/** Throws unless `value` is non-empty, does not start with "-", and has no control, bidi, or invisible marks. */
export function checkArgText(kind: string, value: string): void {
  if (!value) throw new Error(`${kind} is empty`);
  if (value.startsWith("-")) throw new Error(`${kind} must not start with "-"`);
  if (UNSAFE_NAME_RE.test(value) || INVISIBLE_MARK_RE.test(value))
    throw new Error(`${kind} contains control or bidi characters`);
}

/** `feat/foo` -> `feat--foo`: one flat folder per branch under `<root>/<repo>`. */
export const sanitizeDirName = (name: string): string => name.replaceAll("/", "--");

/** Throws unless `name` is a plain branch name git accepts as-is (no `@{-1}` style shorthands). */
export function validateBranchName(mainRoot: string, name: string, env: NodeJS.ProcessEnv): void {
  checkArgText("branch name", name);
  if (name === "." || name === "..") throw new Error(`"${name}" is not a valid branch name`);
  const run = gitTry(env, mainRoot, "check-ref-format", "--branch", name);
  if (run.status !== 0 || run.stdout.trim() !== name) throw new Error(`"${name}" is not a valid branch name`);
}

/** The commit `ref` names, resolved in `cwd` (the caller's checkout, so relative refs mean what they expect). */
export function resolveBaseCommit(cwd: string, ref: string, env: NodeJS.ProcessEnv): string {
  checkArgText("ref", ref);
  const run = gitTry(env, cwd, "rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`);
  if (run.status !== 0 || !run.stdout.trim()) throw new Error(`"${ref}" does not name a commit in ${cwd}`);
  return run.stdout.trim();
}

export interface CheckoutInfo {
  mainRoot: string;
  repoName: string;
  topLevel: string;
  originDirty: boolean;
}

/** The checkout holding `cwd`: its repo's main root, its own top level, and dirtiness. */
export function inspectCheckout(cwd: string, env: NodeJS.ProcessEnv): CheckoutInfo {
  const { mainRoot, repoName } = repoSlug(cwd, env);
  const topLevel = canonicalPath(gitIn(env, cwd, "rev-parse", "--show-toplevel"));
  const originDirty = gitIn(env, cwd, "status", "--porcelain") !== "";
  return { mainRoot, repoName, topLevel, originDirty };
}

export interface GitWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  isMain: boolean;
  locked: boolean;
  lockReason: string | null;
  prunable: boolean;
  pruneReason: string | null;
}

const realIfExists = (path: string) => (existsSync(path) ? realpathSync(path) : path);

/** Every worktree of the repo, main first, from `worktree list --porcelain -z`. */
export function listGitWorktrees(mainRoot: string, env: NodeJS.ProcessEnv): GitWorktree[] {
  const out: GitWorktree[] = [];
  let cur: GitWorktree | null = null;
  for (const field of gitIn(env, mainRoot, "worktree", "list", "--porcelain", "-z").split("\0")) {
    const space = field.indexOf(" ");
    const [key, value] = space < 0 ? [field, null] : [field.slice(0, space), field.slice(space + 1)];
    if (key === "worktree" && value !== null) {
      const flags = { locked: false, lockReason: null, prunable: false, pruneReason: null };
      cur = { path: realIfExists(value), head: null, branch: null, isMain: out.length === 0, ...flags };
      out.push(cur);
    } else if (!field) cur = null;
    else if (cur && key === "HEAD") cur.head = value;
    else if (cur && key === "branch") cur.branch = value?.replace(/^refs\/heads\//, "") ?? null;
    else if (cur && key === "locked") [cur.locked, cur.lockReason] = [true, value || null];
    else if (cur && key === "prunable") [cur.prunable, cur.pruneReason] = [true, value || null];
  }
  return out;
}

export function branchExists(mainRoot: string, branch: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const run = gitTry(env, mainRoot, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`);
  if (run.status === 1) return false;
  if (run.status !== 0) throw gitFailure(["show-ref"], run.error ?? run);
  return true;
}

export const isWorktreeDirty = (wtPath: string, env: NodeJS.ProcessEnv): boolean =>
  gitIn(env, wtPath, "status", "--porcelain") !== "";

export type AncestorState = "ancestor" | "not_ancestor" | "unknown_ref";

export function isAncestor(mainRoot: string, commit: string, targetRef: string, env: NodeJS.ProcessEnv): AncestorState {
  const status = gitTry(env, mainRoot, "merge-base", "--is-ancestor", commit, targetRef).status;
  return status === 0 ? "ancestor" : status === 1 ? "not_ancestor" : "unknown_ref";
}

function commitOf(env: NodeJS.ProcessEnv, dir: string, ref: string): string | null {
  const run = gitTry(env, dir, "rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`);
  return run.status === 0 && run.stdout.trim() ? run.stdout.trim() : null;
}

/** Commits a worktree's work may have landed in: main HEAD, default branch, the branch upstream, the origin HEAD. */
export function mergeTargets(
  mainRoot: string,
  branch: string | null,
  originDir: string | null,
  env: NodeJS.ProcessEnv,
): string[] {
  const shas = [commitOf(env, mainRoot, "HEAD")];
  const remoteHead = gitTry(env, mainRoot, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD").stdout.trim();
  if (remoteHead) shas.push(commitOf(env, mainRoot, remoteHead));
  else shas.push(commitOf(env, mainRoot, "refs/heads/main") ?? commitOf(env, mainRoot, "refs/heads/master"));
  if (branch) shas.push(commitOf(env, mainRoot, `${branch}@{upstream}`));
  if (originDir && existsSync(originDir) && gitTry(env, originDir, "rev-parse", "--git-dir").status === 0)
    shas.push(commitOf(env, originDir, "HEAD"));
  return [...new Set(shas.filter((sha): sha is string => sha !== null))];
}

export function unmergedCommitCount(
  mainRoot: string,
  headSha: string,
  mainHead: string,
  env: NodeJS.ProcessEnv,
): number | null {
  const run = gitTry(env, mainRoot, "rev-list", "--count", `${mainHead}..${headSha}`);
  const count = Number(run.stdout.trim());
  return run.status === 0 && Number.isInteger(count) ? count : null;
}

/** `baseSha` null checks out the existing `branch`; otherwise creates `branch` at `baseSha`. */
export function addLinkedWorktree(
  mainRoot: string,
  wtPath: string,
  branch: string,
  baseSha: string | null,
  env: NodeJS.ProcessEnv,
): void {
  mkdirSync(dirname(wtPath), { recursive: true });
  if (baseSha === null) gitIn(env, mainRoot, "worktree", "add", "-q", wtPath, branch);
  else gitIn(env, mainRoot, "worktree", "add", "-q", "-b", branch, wtPath, baseSha);
}

export function deleteLinkedWorktree(
  mainRoot: string,
  wtPath: string,
  opts: { force?: boolean; prunable?: boolean },
  env: NodeJS.ProcessEnv,
): void {
  gitIn(env, mainRoot, "worktree", "remove", ...(opts.force ? ["--force"] : []), wtPath);
}

export function deleteLocalBranch(mainRoot: string, branch: string, env: NodeJS.ProcessEnv): boolean {
  return gitTry(env, mainRoot, "branch", "-D", branch).status === 0;
}

/** The commit checked out in `wtPath`, or null when it has none or cannot be read. */
export function currentHead(wtPath: string, env: NodeJS.ProcessEnv): string | null {
  const run = gitTry(env, wtPath, "rev-parse", "--verify", "--quiet", "HEAD");
  return run.status === 0 && run.stdout.trim() ? run.stdout.trim() : null;
}

function gitDirUsesBranch(gitDir: string, branch: string): boolean {
  const markerMatches = (file: string, expected: string) => {
    try {
      return readFileSync(join(gitDir, file), "utf8").replace(/\r?\n$/, "") === expected;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  };
  const ref = `refs/heads/${branch}`;
  return (
    markerMatches("BISECT_START", branch) ||
    markerMatches("rebase-merge/head-name", ref) ||
    markerMatches("rebase-apply/head-name", ref)
  );
}

function branchReservedInRepo(mainRoot: string, branch: string, env: NodeJS.ProcessEnv): boolean {
  if (listGitWorktrees(mainRoot, env).some((wt) => wt.branch === branch)) return true;
  const commonDir = gitIn(env, mainRoot, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (gitDirUsesBranch(commonDir, branch)) return true;
  const linkedRoot = join(commonDir, "worktrees");
  let entries: string[] = [];
  try {
    entries = readdirSync(linkedRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return entries.some((entry) => gitDirUsesBranch(join(linkedRoot, entry), branch));
}

/** Delete `branch` only while it still points at `expectedSha`, as one compare-and-delete in git. */
export function deleteBranchAt(
  mainRoot: string,
  branch: string,
  expectedSha: string,
  env: NodeJS.ProcessEnv,
): "deleted" | "moved" | "missing" | "in_use" | { status: "error"; message: string } {
  try {
    if (branchReservedInRepo(mainRoot, branch, env)) return "in_use";
    const ref = `refs/heads/${branch}`;
    const run = gitTry(env, mainRoot, "update-ref", "-d", ref, expectedSha);
    if (run.status !== 0) {
      if (!branchExists(mainRoot, branch, env)) return "missing";
      if (gitIn(env, mainRoot, "rev-parse", "--verify", ref) !== expectedSha) return "moved";
      return { status: "error", message: gitFailure(["update-ref"], run.error ?? run).message };
    }
    gitTry(env, mainRoot, "config", "--remove-section", `branch.${branch}`);
    return "deleted";
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

/** Best effort: drop `<root>/<repo>` once its last worktree is gone; a non-empty or missing folder is left alone. */
export function removeEmptyRepoDir(root: string, repoName: string): void {
  try {
    rmdirSync(join(root, repoName));
  } catch {
    return;
  }
}

/** `git fetch origin` when the repo has one, bounded to 30s; a failed fetch is a warning, an abort throws. */
export async function fetchOriginAsync(
  mainRoot: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ fetched: boolean; warning?: string }> {
  if (gitTry(env, mainRoot, "remote", "get-url", "origin").status !== 0) return { fetched: false };
  const args = ["-C", mainRoot, "fetch", "--quiet", "origin"];
  const output = { cap: 64 * 1024, keep: "head" as const };
  const run = await runSupervised("git", args, {
    cwd: mainRoot,
    env: cleanGitEnv(env),
    timeoutMs: 30_000,
    signal,
    output,
  });
  if (run.aborted) throw new Error("git fetch origin was cancelled");
  if (run.code === 0) return { fetched: true };
  const why = run.timedOut ? "timed out after 30s" : firstLine(run.stderr) || `exited with ${run.code ?? "a signal"}`;
  return { fetched: false, warning: `git fetch origin failed: ${why}` };
}
