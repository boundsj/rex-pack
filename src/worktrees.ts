// Worktrees rex-pack makes for workers, removed (only its own) once their changes are in the origin checkout.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const PIPE_OUT: ("ignore" | "pipe")[] = ["ignore", "pipe", "pipe"];
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: PIPE_OUT }).trim();

export interface Worktree {
  path: string;
  branch: string;
  base: string;
  origin: string; // top of the checkout it was made from, where changes get combined
  originDirty?: boolean;
}

export function createWorktree(dir: string, id: string, root: string): Worktree {
  let origin: string;
  try {
    origin = git(dir, "rev-parse", "--show-toplevel");
  } catch {
    throw new Error(`--worktree needs a git checkout, and ${dir} is not in one`);
  }
  const base = git(origin, "rev-parse", "HEAD");
  const [branch, path] = [`rex-pack/${id}`, join(root, id)];
  const originDirty = git(origin, "status", "--porcelain") !== "";
  git(origin, "worktree", "add", "-q", "-b", branch, path, base);
  return { path, branch, base, origin, originDirty };
}

/** Whether the branch's committed changes are in the origin's files, however they got there (dirty: not yet). */
export function integration(wt: Worktree): { integrated: boolean; reason: string } {
  if (!existsSync(wt.path)) return { integrated: true, reason: "worktree already gone" };
  const dirty = git(wt.path, "status", "--porcelain");
  if (dirty) return { integrated: false, reason: `uncommitted changes in ${wt.path}:\n${dirty}` };
  const changed = git(wt.origin, "diff", "--name-only", "--no-renames", wt.base, wt.branch).split("\n").filter(Boolean);
  const missing = changed.filter((f) => !sameAsBranch(wt, f));
  if (missing.length) return { integrated: false, reason: `not yet in ${wt.origin}: ${missing.join(", ")}` };
  const reason = changed.length ? `all ${changed.length} changed file(s) are in ${wt.origin}` : "no changes";
  return { integrated: true, reason };
}

function sameAsBranch(wt: Worktree, file: string): boolean {
  const onDisk = join(wt.origin, file);
  const want = gitShow(wt.origin, `${wt.branch}:${file}`);
  if (want === null) return !existsSync(onDisk);
  return existsSync(onDisk) && readFileSync(onDisk).equals(want);
}

function gitShow(dir: string, spec: string): Buffer | null {
  try {
    return execFileSync("git", ["-C", dir, "show", spec], { stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

/** Remove the worktree and its branch. Call only after integration() says so, or on --force. */
export function removeWorktree(wt: Worktree, force = false): void {
  if (existsSync(wt.path)) git(wt.origin, "worktree", "remove", ...(force ? ["--force"] : []), wt.path);
  else git(wt.origin, "worktree", "prune");
  try {
    git(wt.origin, "branch", "-D", wt.branch);
  } catch {
    return;
  }
}
