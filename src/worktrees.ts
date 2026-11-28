// Worktrees rex-pack makes for a worker on request, and their safe removal once the worker's
// changes are in the checkout it came from. rex-pack only removes worktrees it created itself.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export interface Worktree {
  path: string;
  branch: string;
  base: string;
  /** Top of the checkout the worktree was made from (where changes get combined). */
  origin: string;
  /** The origin had uncommitted changes, which the worktree does not include. */
  originDirty?: boolean;
}

/** Make a worktree on a new branch from the current commit of the checkout that holds `dir`. */
export function createWorktree(dir: string, id: string, root: string): Worktree {
  let origin: string;
  try {
    origin = git(dir, "rev-parse", "--show-toplevel");
  } catch {
    throw new Error(`--worktree needs a git checkout, and ${dir} is not in one`);
  }
  const base = git(origin, "rev-parse", "HEAD");
  const branch = `rex-pack/${id}`;
  const path = join(root, id);
  const originDirty = git(origin, "status", "--porcelain") !== "";
  git(origin, "worktree", "add", "-q", "-b", branch, path, base);
  return { path, branch, base, origin, originDirty };
}

/**
 * Whether every change the worker committed on its branch is now in the origin checkout's files
 * (committed or not, however it got there: merge, cherry-pick, squash, or copy). Uncommitted work
 * in the worktree counts as not integrated.
 */
export function integration(wt: Worktree): { integrated: boolean; reason: string } {
  if (!existsSync(wt.path)) return { integrated: true, reason: "worktree already gone" };
  const dirty = git(wt.path, "status", "--porcelain");
  if (dirty) return { integrated: false, reason: `uncommitted changes in ${wt.path}:\n${dirty}` };
  const changed = git(wt.origin, "diff", "--name-only", "--no-renames", wt.base, wt.branch).split("\n").filter(Boolean);
  const missing = changed.filter((f) => !sameAsBranch(wt, f));
  return missing.length
    ? { integrated: false, reason: `not yet in ${wt.origin}: ${missing.join(", ")}` }
    : { integrated: true, reason: changed.length ? `all ${changed.length} changed file(s) are in ${wt.origin}` : "no changes" };
}

function sameAsBranch(wt: Worktree, file: string): boolean {
  const onDisk = join(wt.origin, file);
  let want: Buffer | null;
  try {
    want = execFileSync("git", ["-C", wt.origin, "show", `${wt.branch}:${file}`], { stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    want = null; // the worker deleted it
  }
  if (want === null) return !existsSync(onDisk);
  return existsSync(onDisk) && readFileSync(onDisk).equals(want);
}

/** Remove the worktree and its branch. Call only after integration() says so, or on --force. */
export function removeWorktree(wt: Worktree, force = false): void {
  if (existsSync(wt.path)) git(wt.origin, "worktree", "remove", ...(force ? ["--force"] : []), wt.path);
  else git(wt.origin, "worktree", "prune");
  try {
    git(wt.origin, "branch", "-D", wt.branch);
  } catch {
    // already deleted
  }
}
