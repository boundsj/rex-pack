// `rex-pack stack` init, list, add, status, and `config set stack.*` end to end: the built CLI in a scratch repo
// with a bare origin, a fake `gh` on PATH, isolated state and worktree roots, and a seeded jobs.sqlite.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { type TestContext, test } from "node:test";
import { maskConfig } from "../../src/mcp/format.ts";
import { mutateState, stackStore, withRepoLock } from "../../src/stack/store.ts";
import { Job, type JobStatus, Store } from "../../src/store.ts";
import { DIST_CLI } from "../helpers/mcp-harness.ts";

// biome-ignore lint/suspicious/noExplicitAny: CLI JSON output is asserted field by field.
type Json = any;
type Run = { code: number | null; stdout: string; stderr: string; json: Json };

const GIT_ID = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
const SCRUBBED = /^(WT_HOME$|WT_PREV_DIR$|WT_NO_CD$|REX_BLOCK$|REX_SESSION|REX_PACK_|GIT_|GH_REPO$|XDG_)/;

// Logs each call to calls.log, answers `gh auth status`, and serves `gh pr view BRANCH` from prs.json.
const FAKE_GH = `
const { appendFileSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const [cmd, sub, branch] = process.argv.slice(2);
appendFileSync(join(__dirname, "calls.log"), process.argv.slice(2).join(" ") + "\\n");
if (cmd === "auth" && sub === "status") process.exit(0);
if (cmd !== "pr" || sub !== "view") process.exit(2);
const pr = JSON.parse(readFileSync(join(__dirname, "prs.json"), "utf8"))[branch];
if (!pr) { process.stderr.write("no pull requests found for branch " + branch + "\\n"); process.exit(1); }
const out = { url: "https://example.com/pull/" + pr.number, isDraft: false, headRefName: branch, title: "", ...pr };
process.stdout.write(JSON.stringify({ headRefOid: "a".repeat(40), ...out }));
`;

const parseJson = (text: string): Json => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

function world(t: TestContext) {
  const root = realpathSync(mkdtempSync(join("/tmp", "rpstack-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [bin, home, repo, other, origin, wts, state] = [
    "bin",
    "home",
    "repo",
    "other",
    "origin.git",
    "wts",
    "state",
  ].map((n) => join(root, n)) as [string, string, string, string, string, string, string];
  for (const dir of [bin, home, repo]) mkdirSync(dir);
  writeFileSync(join(bin, "gh"), `#!${process.execPath}\n${FAKE_GH}`, { mode: 0o755 });
  writeFileSync(join(bin, "prs.json"), "{}");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (SCRUBBED.test(key)) delete env[key];
  Object.assign(env, {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    ...{ HOME: home, NO_COLOR: "1", REX_PACK_CONFIG: join(root, "config.json") },
    ...{ REX_PACK_WORKTREES_DIR: wts, REX_PACK_STATE_DIR: state },
  });
  const git = (dir: string, ...args: string[]) =>
    execFileSync("git", ["-C", dir, ...GIT_ID, ...args], { encoding: "utf8", env }).trim();
  const commit = (dir: string, file: string) => {
    writeFileSync(join(dir, file), `${file}\n`);
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", file);
    return git(dir, "rev-parse", "HEAD");
  };
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env });
  git(repo, "init", "-q", "-b", "main");
  commit(repo, "a.txt");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "-u", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  const cli = (args: string[], cwd = repo): Promise<Run> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [DIST_CLI, ...args], { cwd, env });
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
  /** Advance origin/main from a second clone and fetch it, leaving the repo's local main behind. */
  const advanceOrigin = () => {
    execFileSync("git", ["clone", "-q", origin, other], { env });
    const sha = commit(other, "upstream.txt");
    git(other, "push", "-q", "origin", "main");
    git(repo, "fetch", "-q", "origin");
    return sha;
  };
  const prs = (value: Record<string, Json>) => writeFileSync(join(bin, "prs.json"), JSON.stringify(value));
  const ghCalls = () => (existsSync(join(bin, "calls.log")) ? readFileSync(join(bin, "calls.log"), "utf8") : "");
  const seedJob = (id: string, workdir: string, status: JobStatus) => {
    mkdirSync(state, { recursive: true });
    const store = new Store(join(state, "jobs.sqlite"));
    const now = new Date().toISOString();
    const base = { id, parent_block: "block:parent", block_id: null, provider: "claude", model: "m", label: id };
    const when = { detail: null, created_at: now, sent_at: null, finished_at: null };
    store.insert(Job.parse({ ...base, ...when, workdir, job_dir: join(root, "jobs", id), status }));
    store.close();
  };
  const wtDir = (dirName: string) => join(wts, basename(repo), dirName);
  return { root, bin, repo, state, env, git, commit, cli, ok, advanceOrigin, prs, ghCalls, seedJob, wtDir };
}

test("stack init and list: defaults, validation, and read-only listing", async (t) => {
  const w = world(t);
  const empty = await w.ok(["stack", "list", "--json"]);
  assert.deepEqual(empty.stacks, []);
  assert.equal(existsSync(w.state), false, "list never creates the state folder");
  assert.equal((await w.cli(["stack", "status"])).code, 2, "status without a stack is bad usage");
  assert.equal(existsSync(w.state), false, "nor does status");

  const made = await w.ok(["stack", "init", "demo", "--json"]);
  assert.deepEqual(
    [made.stack.base, made.stack.remote, made.stack.backend, made.active],
    ["main", "origin", null, true],
  );
  assert.equal(statSync(join(w.state, "stacks")).mode & 0o777, 0o700);
  const [file] = readdirSync(join(w.state, "stacks")).filter((f) => f.endsWith(".json"));
  assert.match(file ?? "", new RegExp(`^${basename(w.repo)}-[0-9a-f]{12}\\.json$`));
  assert.equal(made.state_file, join(w.state, "stacks", file ?? ""));

  const dup = await w.cli(["stack", "init", "demo"]);
  assert.equal(dup.code, 1);
  assert.match(dup.stderr, /already exists/);
  for (const [args, code] of [
    [["stack", "init", "__proto__"], 2],
    [["stack", "init", "x", "--remote", "bad..remote"], 2],
    [["stack", "init", "x", "--base", "no-such-branch"], 2],
    [["stack", "init", "x", "--backend", "svn"], 2],
    [["stack", "init", "x", "--backend", "graphite"], 1],
    [["stack", "init"], 2],
    [["stack", "frobnicate"], 2],
  ] as const) {
    const run = await w.cli([...args]);
    assert.equal(run.code, code, `${args.join(" ")}: ${run.stderr}`);
  }
  await w.ok(["stack", "init", "second", "--backend", "auto", "--base", "main"]);
  const listed = await w.ok(["stack", "ls", "--json"]);
  assert.equal(listed.active_stack, "second");
  assert.deepEqual(
    listed.stacks.map((s: Json) => [s.name, s.active, s.steps, s.backend]),
    [
      ["demo", false, 0, "git"],
      ["second", true, 0, "git"],
    ],
  );
  const human = await w.cli(["stack", "list", "--ascii", "--no-color"]);
  assert.match(human.stdout, /^\s+NAME\s+BASE\s+STEPS\s+BACKEND$/m);
  assert.match(human.stdout, /^\* +second +origin\/main +0 +git$/m);
  const help = await w.ok(["stack", "--help"]);
  assert.equal(help, null);
});

test("stack add branches off origin/main, chains steps, inserts with --after, and refuses bad branches", async (t) => {
  const w = world(t);
  const localMain = w.git(w.repo, "rev-parse", "main");
  const upstream = w.advanceOrigin();
  await w.ok(["stack", "init", "demo"]);

  const one = await w.ok(["stack", "add", "feat/one", "--title", "First", "--json"]);
  assert.equal(one.worktree, w.wtDir("feat--one"));
  assert.deepEqual(
    [one.step.id, one.step.parent, one.step.parent_sha, one.step.title],
    ["s1", "main", upstream, "First"],
  );
  assert.equal(w.git(one.worktree, "rev-parse", "HEAD"), upstream, "the first step starts at origin/main");
  assert.equal(w.git(w.repo, "rev-parse", "main"), localMain, "local main is never moved");
  assert.equal(w.git(w.repo, "branch", "--show-current"), "main");
  const oneHead = w.commit(one.worktree, "one.txt");

  const two = await w.ok(["stack", "add", "feat/two", "--json"]);
  assert.deepEqual([two.step.id, two.step.parent, two.step.parent_sha, two.index], ["s2", "feat/one", oneHead, 2]);
  assert.equal(w.git(two.worktree, "rev-parse", "HEAD"), oneHead);

  const mid = await w.ok(["stack", "add", "feat/mid", "--after", "s1", "--json"], two.worktree);
  assert.deepEqual([mid.step.id, mid.step.parent, mid.index, mid.reparented], ["s3", "feat/one", 2, ["s2"]]);
  assert.equal(w.git(mid.worktree, "rev-parse", "HEAD"), oneHead);
  const status = await w.ok(["stack", "status", "--json", "--no-pr"]);
  const steps = status.stacks[0].steps;
  assert.deepEqual(
    steps.map((s: Json) => [s.id, s.branch, s.parent, s.parent_sha]),
    [
      ["s1", "feat/one", "main", upstream],
      ["s3", "feat/mid", "feat/one", oneHead],
      ["s2", "feat/two", "feat/mid", oneHead],
    ],
    "the old child moves onto the new step and keeps its parent_sha",
  );

  w.git(w.repo, "branch", "feat/exists");
  for (const [args, pattern] of [
    [["feat/one"], /already a step of stack "demo"/],
    [["main"], /is the base of stack "demo"/],
    [["feat/exists", "--from", "main"], /--from only applies to a new branch/],
    [["feat/x", "--after", "s9"], /no step "s9"/],
    [["feat/x", "--stack", "nope"], /no stack named "nope"/],
    [["-bad"], /./],
  ] as const) {
    const run = await w.cli(["stack", "add", ...args]);
    assert.equal(run.code, 2, `${args.join(" ")}: ${run.stderr}`);
    assert.match(run.stderr, pattern);
  }
  const attached = await w.ok(["stack", "add", "feat/exists", "--json"]);
  assert.deepEqual([attached.step.id, attached.branch_existed, attached.step.parent], ["s4", true, "feat/two"]);
  assert.equal(attached.step.parent_sha, localMain, "an attached branch records its merge base with the parent");
  const human = await w.cli(["stack", "add", "feat/five", "--no-color"]);
  assert.match(human.stdout, /^added s5 feat\/five on feat\/exists \(new branch\)$/m);
});

test("stack status reports worktrees, commits, pull requests, and active jobs", async (t) => {
  const w = world(t);
  await w.ok(["stack", "init", "demo"]);
  const one = await w.ok(["stack", "add", "feat/one", "--json"]);
  w.commit(one.worktree, "one.txt");
  const two = await w.ok(["stack", "add", "feat/two", "--json"]);
  w.commit(two.worktree, "two.txt");
  w.commit(one.worktree, "one-more.txt");
  w.git(one.worktree, "push", "-q", "-u", "origin", "feat/one");
  writeFileSync(join(two.worktree, "dirty.txt"), "x\n");
  w.prs({
    "feat/one": { number: 7, state: "OPEN", isDraft: true, baseRefName: "main", title: "One" },
    "feat/two": { number: 8, state: "OPEN", baseRefName: "main", title: "Two" },
  });
  w.seedJob("job-busy", join(two.worktree, "sub"), "running");
  w.seedJob("job-done", two.worktree, "done");
  w.seedJob("job-elsewhere", w.repo, "running");

  const json = await w.ok(["stack", "status", "--json"]);
  assert.deepEqual(json.warnings, []);
  const [s1, s2] = json.stacks[0].steps;
  assert.equal(json.stacks[0].base_ref, "refs/remotes/origin/main");
  assert.equal(json.stacks[0].needs_restack, true);
  assert.deepEqual([s1.worktree_state, s1.ahead, s1.behind, s1.needs_restack], ["clean", 2, 0, false]);
  assert.deepEqual(s1.remote, { ref: "refs/remotes/origin/feat/one", ahead: 0, behind: 0 });
  assert.deepEqual(
    [s1.pr.number, s1.pr.is_draft, s1.pr.base, s1.pr.title, s1.pr.base_mismatch],
    [7, true, "main", "One", false],
  );
  assert.deepEqual([s2.worktree_state, s2.ahead, s2.behind, s2.needs_restack, s2.remote], ["dirty", 1, 1, true, null]);
  assert.equal(s2.pr.base_mismatch, true, "PR 8 targets main, but the step sits on feat/one");
  assert.deepEqual(
    s2.jobs.map((j: Json) => j.id),
    ["job-busy"],
  );
  assert.deepEqual(s1.jobs, []);

  const human = await w.cli(["stack", "status", "--ascii", "--no-color"]);
  assert.equal(human.code, 0, human.stderr);
  assert.equal(human.stdout.includes("\x1b"), false, "--no-color prints no escapes");
  assert.match(human.stdout, /^demo \(active, backend git\)$/m);
  assert.match(human.stdout, /^ {2}o origin\/main$/m);
  assert.match(human.stdout, /^ {2}\|- +s1 +feat\/one +clean +\+2 +pushed +#7 DRAFT +-$/m);
  assert.match(
    human.stdout,
    /^ {2}`- +s2 +feat\/two +dirty +\+1 -1 restack +unpushed +#8 OPEN base! +job-busy running$/m,
  );
  assert.match(human.stdout, /s1 https:\/\/example\.com\/pull\/7/);

  writeFileSync(join(w.bin, "calls.log"), "");
  const noPr = await w.ok(["stack", "status", "--json", "--no-pr"]);
  assert.equal(w.ghCalls(), "", "--no-pr never runs gh");
  assert.equal(noPr.stacks[0].steps[0].pr, null);

  writeFileSync(join(w.bin, "gh"), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
  const missing = await w.cli(["stack", "status", "--no-color"]);
  assert.equal(missing.code, 0, missing.stderr);
  assert.match(missing.stdout, /warning: pull request status unavailable: gh is not installed/);

  rmSync(join(w.state, "jobs.sqlite-wal"), { force: true });
  rmSync(join(w.state, "jobs.sqlite-shm"), { force: true });
  writeFileSync(join(w.state, "jobs.sqlite"), "not a database");
  const broken = await w.ok(["stack", "status", "--json", "--no-pr"]);
  assert.equal(broken.stacks[0].steps[1].jobs, null, "an unreadable jobs database never reads as no jobs");
  assert.match(broken.warnings[0], /active rex-pack jobs are unknown/);

  rmSync(two.worktree, { recursive: true, force: true });
  const gone = await w.ok(["stack", "status", "--json", "--no-pr", "--all"]);
  assert.equal(gone.stacks[0].steps[1].worktree_state, "missing");
});

test("config set and unset stack.* validate fields and values and never touch workers", async (t) => {
  const w = world(t);
  const config = () => JSON.parse(readFileSync(w.env.REX_PACK_CONFIG ?? "", "utf8"));
  await w.ok(["config", "set", "stack.backend", "auto"]);
  await w.ok(["config", "set", "stack.diffCommand", "/opt/bin/rexdiff"]);
  await w.ok(["config", "set", "stack.diffArgs", '["-scope","branch","-base","{base}"]']);
  assert.deepEqual(config(), {
    stack: { backend: "auto", diffCommand: "/opt/bin/rexdiff", diffArgs: ["-scope", "branch", "-base", "{base}"] },
  });
  for (const [args, pattern] of [
    [["set", "stack.command", "x"], /unknown stack field "command"/],
    [["set", "stack.diffArgs.extra", "x"], /unknown stack field "diffArgs\.extra"/],
    [["set", "stack.backend", "svn"], /stack\.backend/],
    [["set", "stack.diffArgs", "not json"], /stack\.diffArgs must be a JSON array of strings/],
    [["set", "stack.diffArgs", "[1]"], /stack\.diffArgs must be a JSON array of strings/],
    [["set", "stack.diffCommand", ""], /usage|stack\.diffCommand/],
    [["set", "stack", "x"], /set needs stack\.FIELD/],
  ] as const) {
    const run = await w.cli(["config", ...args]);
    assert.notEqual(run.code, 0, `${args.join(" ")} should fail`);
    assert.match(run.stderr, pattern);
  }
  assert.equal(config().workers, undefined, "a stack key never creates a worker named stack");

  await w.ok(["stack", "init", "demo"]);
  await w.ok(["config", "set", "stack.backend", "graphite"]);
  assert.equal((await w.ok(["stack", "list", "--json"])).stacks[0].backend, "graphite");

  await w.ok(["config", "unset", "stack.diffArgs"]);
  await w.ok(["config", "unset", "stack.diffCommand"]);
  await w.ok(["config", "unset", "stack.backend"]);
  assert.deepEqual(config(), {}, "the empty stack object is dropped");
  await w.ok(["config", "set", "stack.backend", "git"]);
  await w.ok(["config", "unset", "stack"]);
  assert.deepEqual(config(), {});

  const masked = maskConfig({ stack: { diffArgs: ["-agent", "x", "--token", "sekrit"] } });
  assert.deepEqual(masked.stack?.diffArgs?.slice(0, 3), ["-agent", "x", "--token"]);
  assert.notEqual(masked.stack?.diffArgs?.[3], "sekrit", "stack.diffArgs is masked even without workers");
});

test("a held repo lock spans the whole mutation, saves without re-locking, and makes other writers wait", async (t) => {
  const root = realpathSync(mkdtempSync(join("/tmp", "rpstacklock-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = stackStore(join(root, "state"), "/repo/proj", "proj");
  const order: string[] = [];
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  const held = withRepoLock(store, undefined, async ({ state, save }) => {
    assert.equal(state.active_stack, null);
    save((s) => {
      s.active_stack = "first";
    });
    await gate;
    save((s) => void order.push(`held saw ${s.active_stack}`));
    order.push("held done");
  });
  const waiter = mutateState(store, (s) => {
    order.push(`waiter saw ${s.active_stack}`);
    s.active_stack = "second";
  });
  const aborted = AbortSignal.timeout(300);
  await assert.rejects(mutateState(store, () => order.push("never"), aborted));
  assert.deepEqual(order, [], "nobody else writes while the lock is held");
  release();
  await Promise.all([held, waiter]);
  assert.deepEqual(order, ["held saw first", "held done", "waiter saw first"]);
  assert.equal(JSON.parse(readFileSync(store.file, "utf8")).active_stack, "second");
});
