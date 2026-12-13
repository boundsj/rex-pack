import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { DIST_CLI } from "./mcp-harness.ts";

// biome-ignore lint/suspicious/noExplicitAny: CLI JSON output is asserted field by field.
export type Json = any;
type Run = { code: number | null; stdout: string; stderr: string; json: Json };

const GIT_ID = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
const SCRUBBED = /^(WT_HOME$|WT_PREV_DIR$|WT_NO_CD$|REX_BLOCK$|REX_SESSION|REX_PACK_|GIT_|GH_REPO$|XDG_)/;

export function stackSandbox(t: TestContext, prefix: string, repoPath = "repo") {
  const root = realpathSync(mkdtempSync(join("/tmp", prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const repo = join(root, repoPath);
  const origin = join(root, "origin.git");
  const wts = join(root, "wts");
  const state = join(root, "state");
  mkdirSync(bin);
  mkdirSync(home);
  mkdirSync(repo, { recursive: true });

  function environment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const env = { ...source };
    for (const key of Object.keys(env)) if (SCRUBBED.test(key)) delete env[key];
    return {
      ...env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: home,
      REX_PACK_CONFIG: join(root, "config.json"),
      REX_PACK_WORKTREES_DIR: wts,
      REX_PACK_STATE_DIR: state,
    };
  }
  return { root, bin, repo, origin, wts, state, environment };
}

export function initStackRepo(repo: string, origin: string, env: NodeJS.ProcessEnv) {
  const git = (dir: string, ...args: string[]) =>
    execFileSync("git", ["-C", dir, ...GIT_ID, ...args], { encoding: "utf8", env }).trim();
  const commit = (dir: string, file: string, content = `${file}\n`, message = file, ...flags: string[]) => {
    writeFileSync(join(dir, file), content);
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", message, ...flags);
    return git(dir, "rev-parse", "HEAD");
  };
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env });
  git(repo, "init", "-q", "-b", "main");
  // The sandbox drops every GIT_* variable and points HOME at an empty directory, so a CLI
  // rebase has no committer unless this repo has one. Linked worktrees share this config.
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  commit(repo, "a.txt");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "-u", "origin", "main");
  return { git, commit };
}

export const parseJson = (text: string): Json => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

export function stackCli(repo: string, env: NodeJS.ProcessEnv) {
  const cli = (args: string[], cwd = repo, runEnv = env): Promise<Run> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [DIST_CLI, ...args], { cwd, env: runEnv });
      let [stdout, stderr] = ["", ""];
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => resolve({ code, stdout, stderr, json: parseJson(stdout) }));
    });
  const ok = async (args: string[], cwd = repo): Promise<Json> => {
    const run = await cli(args, cwd);
    assert.equal(run.code, 0, `${args.join(" ")}: ${run.stderr}`);
    return run.json;
  };
  return { cli, ok };
}
