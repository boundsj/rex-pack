// Git queries and the few mutations stacks make (fetch, rebase, push), with a clean environment and argv only.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cleanGitEnv, runSupervised } from "../sys/process.ts";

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

const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

export const remoteExists = (env: Env, mainRoot: string, remote: string): boolean =>
  run(env, mainRoot, ["remote", "get-url", "--", remote]).status === 0;

/** Whether `ancestor` is reachable from `commit`, or "unknown_ref" when either cannot be read. */
export function isAncestorOf(env: Env, dir: string, ancestor: string, commit: string) {
  const status = run(env, dir, ["merge-base", "--is-ancestor", "--end-of-options", ancestor, commit]).status;
  return status === 0 ? "ancestor" : status === 1 ? "not_ancestor" : "unknown_ref";
}

/** Where a step's own commits start: `parent_sha` (or the merge base), never before commits `onto` holds; a parent
 * that moved back behind `parent_sha` still needs a restack so the commits it dropped leave the step too. */
export function stepForkPoint(env: Env, dir: string, recorded: string | null, onto: string, head: string) {
  if (isAncestorOf(env, dir, onto, head) === "ancestor") {
    const rewound =
      recorded !== null &&
      recorded !== onto &&
      isAncestorOf(env, dir, recorded, head) === "ancestor" &&
      isAncestorOf(env, dir, onto, recorded) === "ancestor";
    return rewound ? { start: recorded, needsRestack: true } : { start: onto, needsRestack: false };
  }
  const mb = mergeBase(env, dir, onto, head);
  let start = recorded && isAncestorOf(env, dir, recorded, head) === "ancestor" ? recorded : mb;
  if (mb && start && start !== mb && isAncestorOf(env, dir, start, mb) === "ancestor") start = mb;
  return { start, needsRestack: true };
}

/** `git diff` output in `dir` (no color, external diff, or textconv), cut at `cap` bytes; null when git fails. */
export function diffOutput(env: Env, dir: string, args: string[], cap: number) {
  const flags = ["--no-color", "--no-ext-diff", "--no-textconv"];
  const result = spawnSync("git", ["-C", dir, "-c", "core.quotePath=false", "diff", ...flags, ...args], {
    env: cleanGitEnv(env),
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: cap + 1,
    timeout: 60_000,
  });
  const overflow = (result.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS";
  if (!overflow && result.status !== 0) return null;
  const out = result.stdout ?? Buffer.alloc(0);
  const truncated = overflow || out.length > cap;
  return { text: out.subarray(0, cap).toString("utf8"), truncated };
}

/** The rebase, merge, cherry-pick, or revert a worktree is in the middle of, or null. */
export function operationInProgress(env: Env, dir: string): string | null {
  const markers = [
    ["rebase-merge", "rebase"],
    ["rebase-apply", "rebase"],
    ["MERGE_HEAD", "merge"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
  ] as const;
  for (const [marker, name] of markers) {
    const path = output(env, dir, ["rev-parse", "--path-format=absolute", "--git-path", marker]);
    if (path && existsSync(path)) return name;
  }
  return null;
}

/** Every local branch and its commit (`refs/heads/*`). */
export function localHeads(env: Env, dir: string): Map<string, string> {
  const result = run(env, dir, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads/"]);
  if (result.status !== 0) throw new Error(`git for-each-ref failed: ${firstLine(result.stderr)}`);
  const heads = new Map<string, string>();
  for (const line of result.stdout.split("\n")) {
    const [sha, ref] = [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)];
    if (sha && ref.startsWith("refs/heads/")) heads.set(ref.slice("refs/heads/".length), sha);
  }
  return heads;
}

export const topLevel = (env: Env, dir: string): string | null => output(env, dir, ["rev-parse", "--show-toplevel"]);

export const commonDir = (env: Env, dir: string): string | null =>
  output(env, dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);

/** The text of the blob `ref` names, or null when it does not name one. */
export const blobText = (env: Env, dir: string, ref: string): string | null =>
  output(env, dir, ["cat-file", "blob", "--end-of-options", ref]);

export const conflictedFiles = (env: Env, dir: string): string[] =>
  (output(env, dir, ["diff", "--name-only", "--diff-filter=U"]) ?? "").split("\n").filter(Boolean);

/** The subject of the first commit in `base..head`, or null when there is none. */
export const firstSubject = (env: Env, dir: string, base: string, head: string): string | null =>
  output(env, dir, ["log", "--reverse", "--format=%s", `${base}..${head}`, "--"])
    ?.split("\n")[0]
    ?.trim() || null;

/** `git rebase --onto onto upstream` of the branch checked out in `dir`; never stashes or moves other refs. */
export function rebaseOnto(env: Env, dir: string, onto: string, upstream: string) {
  const config = ["-c", "rebase.updateRefs=false", "-c", "rebase.autoStash=false", "-c", "core.editor=true"];
  const result = spawnSync("git", ["-C", dir, ...config, "rebase", "--onto", onto, upstream], {
    encoding: "utf8",
    env: { ...cleanGitEnv(env), GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 300_000,
  });
  return { ok: result.status === 0, message: firstLine(result.stderr) || firstLine(result.stdout) };
}

const NETWORK = { timeoutMs: 120_000, output: { cap: 64 * 1024, keep: "head" as const } };

async function networkGit(env: Env, mainRoot: string, args: string[], signal: AbortSignal | undefined) {
  const result = await runSupervised("git", ["-C", mainRoot, ...args], {
    cwd: mainRoot,
    env: cleanGitEnv(env),
    signal,
    ...NETWORK,
  });
  if (result.aborted) throw new Error(`git ${args[0]} was cancelled`);
  if (result.code === 0) return { ok: true as const, message: "" };
  const why = result.timedOut ? "timed out" : firstLine(result.stderr) || `exited with ${result.code ?? "a signal"}`;
  return { ok: false as const, message: why };
}

/** `git fetch <remote> [refs...]`, which also moves the matching `refs/remotes/<remote>/*` refs. */
export const fetchRemote = (env: Env, mainRoot: string, remote: string, refs: string[], signal?: AbortSignal) =>
  networkGit(env, mainRoot, ["fetch", "--quiet", "--end-of-options", remote, ...refs], signal);

// SAFETY: the lease names the exact commit this tool last pushed ("" means the branch must not exist yet), so a
// push never overwrites remote work it has not seen, even after a fetch moved the remote-tracking ref.
export const pushWithLease = (
  env: Env,
  mainRoot: string,
  push: { remote: string; branch: string; expected: string },
  signal?: AbortSignal,
) =>
  networkGit(
    env,
    mainRoot,
    [
      "push",
      "--quiet",
      "--set-upstream",
      `--force-with-lease=refs/heads/${push.branch}:${push.expected}`,
      "--end-of-options",
      push.remote,
      `refs/heads/${push.branch}:refs/heads/${push.branch}`,
    ],
    signal,
  );
