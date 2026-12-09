// Read-only git queries for stacks, run with a clean git environment and never through a shell.
import { spawnSync } from "node:child_process";
import { cleanGitEnv } from "../sys/process.ts";

type Env = NodeJS.ProcessEnv;

const run = (env: Env, dir: string, args: string[]) =>
  spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: cleanGitEnv(env),
    stdio: ["ignore", "pipe", "pipe"],
  });

const output = (env: Env, dir: string, args: string[]): string | null => {
  const result = run(env, dir, args);
  return result.status === 0 ? result.stdout.trim() || null : null;
};

export const commitOf = (env: Env, dir: string, ref: string): string | null =>
  output(env, dir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);

export const currentBranch = (env: Env, dir: string): string | null => output(env, dir, ["branch", "--show-current"]);

export const mergeBase = (env: Env, dir: string, a: string, b: string): string | null =>
  output(env, dir, ["merge-base", "--end-of-options", a, b]);

/** The branch `refs/remotes/<remote>/HEAD` points at, or null when unset. */
export function remoteHeadBranch(env: Env, mainRoot: string, remote: string): string | null {
  const ref = output(env, mainRoot, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`]);
  const prefix = `refs/remotes/${remote}/`;
  return ref?.startsWith(prefix) ? ref.slice(prefix.length) : null;
}

export const validRemoteName = (env: Env, mainRoot: string, remote: string): boolean =>
  run(env, mainRoot, ["check-ref-format", `refs/remotes/${remote}/HEAD`]).status === 0;

export function aheadBehind(env: Env, dir: string, base: string, head: string) {
  const text = output(env, dir, ["rev-list", "--left-right", "--count", `${base}...${head}`, "--"]);
  const [behind, ahead] = (text ?? "").split(/\s+/).map(Number);
  if (!Number.isInteger(ahead) || !Number.isInteger(behind)) return null;
  return { ahead: ahead as number, behind: behind as number };
}

/** The ref a step compares against: `<remote>/<base>` for the stack base when it exists, else the local branch. */
export function parentRef(env: Env, mainRoot: string, stack: { base: string; remote: string }, parent: string) {
  const remoteRef = `refs/remotes/${stack.remote}/${parent}`;
  if (parent === stack.base && commitOf(env, mainRoot, remoteRef)) return remoteRef;
  return `refs/heads/${parent}`;
}
