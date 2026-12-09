// Worktrees rex-pack makes for workers, removed (only its own) once their changes are in the origin checkout.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalPath, expandHome } from "./sys/fs.ts";
import { cleanGitEnv } from "./sys/process.ts";

const PIPE_OUT: ("ignore" | "pipe")[] = ["ignore", "pipe", "pipe"];
const gitIn = (env: NodeJS.ProcessEnv, dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: cleanGitEnv(env), stdio: PIPE_OUT }).trim();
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
  const [branch, path] = [`rex-pack/${id}`, join(canonicalPath(root), repoName, id)];
  const originDirty = gitIn(env, origin, "status", "--porcelain") !== "";
  gitIn(env, origin, "worktree", "add", "-q", "-b", branch, path, base);
  writeWtOrigin(path, canonicalPath(origin), env);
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
    return execFileSync("git", ["-C", dir, "show", spec], { env: cleanGitEnv(), stdio: ["ignore", "pipe", "ignore"] });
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
