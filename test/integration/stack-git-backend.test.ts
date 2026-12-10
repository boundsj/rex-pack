// `rex-pack stack restack`, `submit`, and `cleanup` on the git backend, end to end: the built CLI in a scratch repo
// with a real bare origin, a second clone standing in for GitHub merges, and a stateful fake `gh` on PATH.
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
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Job, type JobStatus, Store } from "../../src/store.ts";
import { DIST_CLI } from "../helpers/mcp-harness.ts";

// biome-ignore lint/suspicious/noExplicitAny: CLI JSON output is asserted field by field.
type Json = any;
type Run = { code: number | null; stdout: string; stderr: string; json: Json };

const GIT_ID = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
const SCRUBBED = /^(WT_HOME$|WT_PREV_DIR$|WT_NO_CD$|REX_BLOCK$|REX_SESSION|REX_PACK_|GIT_|GH_REPO$|XDG_)/;

// A GitHub stand-in: pull requests live in prs.json; create records the pushed head, edit moves the base.
const FAKE_GH = `
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const { join } = require("node:path");
const args = process.argv.slice(2);
appendFileSync(join(__dirname, "calls.log"), JSON.stringify(args) + "\\n");
const db = join(__dirname, "prs.json");
const prs = JSON.parse(readFileSync(db, "utf8"));
const save = () => writeFileSync(db, JSON.stringify(prs, null, 2));
const flag = (name) => { const a = args.find((x) => x.startsWith("--" + name + "=")); return a && a.slice(name.length + 3); };
const fail = (msg, code = 1) => { process.stderr.write(msg + "\\n"); process.exit(code); };
const [cmd, sub, target] = args;
if (cmd === "auth" && sub === "status") process.exit(0);
if (cmd !== "pr") fail("unsupported", 2);
if (sub === "view") {
  const pr = prs.filter((p) => p.headRefName === target).pop();
  if (!pr) fail("no pull requests found for branch \\"" + target + "\\"");
  process.stdout.write(JSON.stringify(pr));
} else if (sub === "create") {
  const [head, base, title] = [flag("head"), flag("base"), flag("title")];
  if (!head || !base || title === undefined || flag("body") === undefined) fail("missing flags", 2);
  const headRefOid = execFileSync("git", ["rev-parse", "refs/remotes/origin/" + head], { encoding: "utf8" }).trim();
  const number = prs.length + 1;
  const url = "https://example.com/pull/" + number;
  prs.push({ number, url, headRefName: head, baseRefName: base, title, isDraft: args.includes("--draft"), state: "OPEN", headRefOid });
  save();
  process.stdout.write(url + "\\n");
} else if (sub === "edit") {
  const pr = prs.find((p) => p.number === Number(target));
  if (!pr || !flag("base")) fail("no such pull request");
  pr.baseRefName = flag("base");
  save();
} else fail("unsupported", 2);
`;

const parseJson = (text: string): Json => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

function world(t: TestContext) {
  const root = realpathSync(mkdtempSync(join("/tmp", "rpstackgit-")));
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
  writeFileSync(join(bin, "prs.json"), "[]");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (SCRUBBED.test(key)) delete env[key];
  Object.assign(env, {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    ...{ HOME: home, NO_COLOR: "1", REX_PACK_CONFIG: join(root, "config.json"), GIT_EDITOR: "true" },
    ...{ REX_PACK_WORKTREES_DIR: wts, REX_PACK_STATE_DIR: state },
  });
  const git = (dir: string, ...args: string[]) =>
    execFileSync("git", ["-C", dir, ...GIT_ID, ...args], { encoding: "utf8", env }).trim();
  const commit = (dir: string, file: string, content = `${file}\n`, message = file) => {
    writeFileSync(join(dir, file), content);
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", message);
    return git(dir, "rev-parse", "HEAD");
  };
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env });
  git(repo, "init", "-q", "-b", "main");
  commit(repo, "a.txt");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "-u", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  execFileSync("git", ["clone", "-q", origin, other], { env });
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
  const refuse = async (args: string[], pattern: RegExp) => {
    const run = await cli(args);
    assert.equal(run.code, 1, `${args.join(" ")} should be refused: ${run.stdout}${run.stderr}`);
    assert.match(run.stderr, pattern);
    return run;
  };
  /** Push a commit to origin/main from the second clone; the repo's refs stay as they were. */
  const advanceOrigin = (file = "upstream.txt") => {
    git(other, "pull", "-q", "origin", "main");
    const sha = commit(other, file);
    git(other, "push", "-q", "origin", "main");
    return sha;
  };
  /** Squash-merge `branch` into origin/main the way GitHub does, from the second clone. */
  const squashMerge = (branch: string) => {
    git(other, "pull", "-q", "origin", "main");
    git(other, "fetch", "-q", "origin", branch);
    git(other, "merge", "-q", "--squash", "FETCH_HEAD");
    git(other, "commit", "-q", "-m", `squash ${branch}`);
    git(other, "push", "-q", "origin", "main");
  };
  const prs = (): Json[] => JSON.parse(readFileSync(join(bin, "prs.json"), "utf8"));
  const editPr = (number: number, patch: Json) =>
    writeFileSync(
      join(bin, "prs.json"),
      JSON.stringify(prs().map((pr) => (pr.number === number ? { ...pr, ...patch } : pr))),
    );
  const ghCalls = (): string[][] =>
    existsSync(join(bin, "calls.log"))
      ? readFileSync(join(bin, "calls.log"), "utf8").trim().split("\n").filter(Boolean).map(parseJson)
      : [];
  const stateFile = () => {
    const dir = join(state, "stacks");
    const file = existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith(".json")) : undefined;
    return file ? join(dir, file) : null;
  };
  const stateText = () => {
    const file = stateFile();
    return file ? readFileSync(file, "utf8") : null;
  };
  const steps = (name = "demo"): Json[] => JSON.parse(stateText() ?? "{}").stacks?.[name]?.steps ?? [];
  const patchStep = (id: string, patch: Json, name = "demo") => {
    const file = stateFile();
    if (!file) throw new Error("no stack state");
    const doc = JSON.parse(readFileSync(file, "utf8"));
    for (const s of doc.stacks[name].steps) if (s.id === id) Object.assign(s, patch);
    writeFileSync(file, JSON.stringify(doc, null, 2));
  };
  const registered = () => git(repo, "worktree", "list", "--porcelain");
  /** A detached worktree deleted from disk, so git lists it as prunable next to the step under test. */
  const strayPrunable = () => {
    const stray = join(root, "stray");
    git(repo, "worktree", "add", "-q", "--detach", stray, "HEAD");
    rmSync(stray, { recursive: true, force: true });
    return stray;
  };
  const seedJob = (id: string, workdir: string, status: JobStatus) => {
    mkdirSync(state, { recursive: true });
    const store = new Store(join(state, "jobs.sqlite"));
    const now = new Date().toISOString();
    const base = { id, parent_block: "block:parent", block_id: null, provider: "claude", model: "m", label: id };
    const when = { detail: null, created_at: now, sent_at: null, finished_at: null };
    store.insert(Job.parse({ ...base, ...when, workdir, job_dir: join(root, "jobs", id), status }));
    store.close();
  };
  const head = (ref: string) => git(repo, "rev-parse", ref);
  const count = (range: string) => Number(git(repo, "rev-list", "--count", range));
  const step = async (branch: string, file?: string, stack = "demo") => {
    const added = await ok(["stack", "add", branch, "--stack", stack, "--json"]);
    if (file) commit(added.worktree, file);
    return added.worktree as string;
  };
  return {
    ...{ root, bin, repo, other, origin, state, env, git, commit, cli, ok, refuse, advanceOrigin, squashMerge },
    ...{ prs, editPr, ghCalls, stateText, steps, patchStep, registered, strayPrunable, seedJob, head, count, step },
  };
}

test("restack follows parent commits, amends, and origin/main without touching local main", async (t) => {
  const w = world(t);
  const localMain = w.head("main");
  await w.ok(["stack", "init", "demo"]);
  const wt1 = await w.step("feat/one", "one.txt");
  const wt2 = await w.step("feat/two", "two.txt");
  const wt3 = await w.step("feat/three", "three.txt");
  w.commit(wt1, "one-more.txt");

  const before = w.stateText();
  const heads = ["feat/one", "feat/two", "feat/three"].map((b) => w.head(b));
  const dry = await w.ok(["stack", "restack", "--dry-run", "--json"]);
  assert.deepEqual(
    dry.completed.map((s: Json) => [s.id, s.action]),
    [
      ["s1", "would_skip"],
      ["s2", "would_rebase"],
      ["s3", "would_rebase"],
    ],
  );
  assert.equal(w.stateText(), before, "--dry-run never writes state");
  assert.deepEqual(
    ["feat/one", "feat/two", "feat/three"].map((b) => w.head(b)),
    heads,
    "--dry-run never moves refs",
  );

  const first = await w.ok(["stack", "restack", "--json", "--no-fetch"]);
  assert.equal(first.status, "ok");
  assert.deepEqual(
    first.completed.map((s: Json) => s.action),
    ["up_to_date", "rebased", "rebased"],
  );
  assert.equal(w.count("feat/one..feat/two"), 1);
  assert.equal(w.count("feat/two..feat/three"), 1);
  assert.equal(w.count("feat/three..feat/one"), 0, "the whole stack now sits on the new step 1");
  assert.equal(w.steps()[1].parent_sha, w.head("feat/one"));

  writeFileSync(join(wt1, "one.txt"), "one, amended\n");
  w.git(wt1, "commit", "-q", "-a", "--amend", "-m", "one amended");
  const amended = await w.ok(["stack", "restack", "--json", "--no-fetch"]);
  assert.deepEqual(
    amended.completed.map((s: Json) => s.action),
    ["up_to_date", "rebased", "rebased"],
  );
  assert.equal(w.count("feat/one..feat/two"), 1, "only step 2's own commit is replayed, never the old step 1");
  assert.equal(readFileSync(join(wt3, "one.txt"), "utf8"), "one, amended\n");

  const upstream = w.advanceOrigin();
  const moved = await w.ok(["stack", "restack", "--json"]);
  assert.equal(moved.fetched, true);
  assert.equal(moved.base_ref, "refs/remotes/origin/main");
  assert.equal(moved.completed[0].onto, upstream);
  assert.equal(moved.completed[0].action, "rebased");
  assert.ok(existsSync(join(wt2, "upstream.txt")));
  assert.equal(w.count("origin/main..feat/three"), 4);
  assert.equal(w.head("main"), localMain, "local main is never moved");
  assert.equal(w.git(w.repo, "branch", "--show-current"), "main");
  assert.equal(w.git(w.repo, "status", "--porcelain"), "");

  const human = await w.cli(["stack", "restack", "--no-fetch", "--no-color"]);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /^restacked demo on origin\/main$/m);
  assert.match(human.stdout, /^ {2}s3 +feat\/three +up to date/m);
});

test("restack pauses on a conflict, resumes after it is resolved, and refuses unsafe worktrees", async (t) => {
  const w = world(t);
  await w.ok(["stack", "init", "demo"]);
  const wt1 = await w.step("feat/one");
  const oldOne = w.commit(wt1, "f.txt", "1\n");
  const wt2 = await w.step("feat/two");
  w.commit(wt2, "f.txt", "2\n");
  const wt3 = await w.step("feat/three", "g.txt");
  writeFileSync(join(wt1, "f.txt"), "1b\n");
  w.git(wt1, "commit", "-q", "-a", "--amend", "-m", "f 1b");

  const paused = await w.cli(["stack", "restack", "--json", "--no-fetch"]);
  assert.equal(paused.code, 1, paused.stderr);
  assert.deepEqual(
    [paused.json.status, paused.json.conflicting_step, paused.json.worktree, paused.json.conflicting_files],
    ["conflict", "s2", wt2, ["f.txt"]],
  );
  assert.deepEqual(paused.json.remaining, ["s3"]);
  assert.deepEqual(
    paused.json.completed.map((s: Json) => s.id),
    ["s1"],
  );
  assert.equal(w.steps()[1].parent_sha, oldOne, "the conflicting step keeps its old parent_sha");
  await w.refuse(["stack", "restack", "--no-fetch"], /a rebase is in progress/);
  const human = await w.cli(["stack", "restack", "--no-fetch", "--no-color", "--dry-run"]);
  assert.equal(human.code, 1);

  writeFileSync(join(wt2, "f.txt"), "2\n");
  w.git(wt2, "add", "f.txt");
  w.git(wt2, "-c", "core.editor=true", "rebase", "--continue");
  const resumed = await w.ok(["stack", "restack", "--json", "--no-fetch"]);
  assert.deepEqual(
    resumed.completed.map((s: Json) => s.action),
    ["up_to_date", "up_to_date", "rebased"],
  );
  assert.equal(w.count("feat/one..feat/two"), 1);
  assert.equal(w.steps()[1].parent_sha, w.head("feat/one"));

  const quiet = w.head("feat/three");
  w.commit(wt1, "h.txt");
  writeFileSync(join(wt3, "dirty.txt"), "x\n");
  await w.refuse(["stack", "restack", "--no-fetch"], /s3 feat\/three: .* has uncommitted changes/);
  rmSync(join(wt3, "dirty.txt"));
  w.seedJob("job-busy", wt2, "running");
  await w.refuse(["stack", "restack", "--no-fetch"], /active rex-pack jobs in .*: job-busy/);
  await w.refuse(["stack", "submit", "--no-restack"], /active rex-pack jobs/);
  assert.equal(w.head("feat/three"), quiet, "a refused restack changes nothing");

  await w.ok(["config", "set", "stack.backend", "graphite"]);
  await w.refuse(["stack", "restack"], /uses the graphite backend, but /);
  await w.refuse(["stack", "submit"], /uses the graphite backend, but /);
});

test("submit pushes with an exact lease, opens draft PRs with chained bases, and retargets after a reparent", async (t) => {
  const w = world(t);
  await w.ok(["stack", "init", "demo"]);
  await w.ok(["stack", "add", "feat/one", "--title", "First step"]);
  w.commit(w.steps()[0].worktree, "one.txt");
  const wt2 = await w.step("feat/two");
  w.commit(wt2, "two.txt", "two\n", "--weird subject");

  const before = w.stateText();
  const dry = await w.ok(["stack", "submit", "--dry-run", "--json"]);
  assert.deepEqual(
    dry.steps.map((s: Json) => [s.id, s.push, s.pr_action]),
    [
      ["s1", "would_push", "would_create"],
      ["s2", "would_push", "would_create"],
    ],
  );
  assert.equal(w.stateText(), before);
  assert.deepEqual(w.prs(), []);
  assert.equal(w.git(w.repo, "ls-remote", "--heads", "origin", "feat/*"), "", "--dry-run pushes nothing");

  const sent = await w.ok(["stack", "submit", "--json"]);
  assert.deepEqual(
    sent.steps.map((s: Json) => [s.push, s.pr_action, s.pr.number, s.pr.base]),
    [
      ["pushed", "created", 1, "main"],
      ["pushed", "created", 2, "feat/one"],
    ],
  );
  assert.deepEqual(
    w.prs().map((pr) => [pr.number, pr.title, pr.baseRefName, pr.isDraft]),
    [
      [1, "First step", "main", true],
      [2, "--weird subject", "feat/one", true],
    ],
  );
  assert.deepEqual(
    w.steps().map((s: Json) => s.last_pushed_sha),
    [w.head("feat/one"), w.head("feat/two")],
  );
  const create = w.ghCalls().find((args) => args[1] === "create" && args.includes("--head=feat/two")) ?? [];
  assert.ok(create.includes("--title=--weird subject"), "values are joined to their flags");
  assert.ok(create.includes("--base=feat/one"));

  const again = await w.ok(["stack", "submit", "--json"]);
  assert.deepEqual(
    again.steps.map((s: Json) => [s.push, s.pr_action]),
    [
      ["up_to_date", "unchanged"],
      ["up_to_date", "unchanged"],
    ],
  );

  const mid = await w.ok(["stack", "add", "feat/mid", "--after", "s1", "--json"]);
  w.commit(mid.worktree, "mid.txt");
  const reparented = await w.ok(["stack", "submit", "--ready", "--json"]);
  assert.deepEqual(
    reparented.steps.map((s: Json) => [s.branch, s.push, s.pr_action]),
    [
      ["feat/one", "up_to_date", "unchanged"],
      ["feat/mid", "pushed", "created"],
      ["feat/two", "pushed", "retargeted"],
    ],
  );
  assert.deepEqual(
    w.prs().map((pr) => [pr.number, pr.baseRefName, pr.isDraft]),
    [
      [1, "main", true],
      [2, "feat/mid", true],
      [3, "feat/one", false],
    ],
  );
  assert.equal(w.git(w.repo, "rev-parse", "origin/feat/two"), w.head("feat/two"), "the rebased step was force-pushed");

  w.git(w.other, "fetch", "-q", "origin", "feat/one");
  w.git(w.other, "checkout", "-q", "-b", "feat/one", "FETCH_HEAD");
  const theirs = w.commit(w.other, "theirs.txt");
  w.git(w.other, "push", "-q", "origin", "feat/one");
  w.git(w.other, "checkout", "-q", "main");
  w.git(w.repo, "fetch", "-q", "origin");
  w.commit(w.steps()[0].worktree, "ours.txt");
  await w.refuse(["stack", "submit", "--no-restack"], /push of feat\/one was refused .*nothing was overwritten/);
  assert.equal(w.git(w.origin, "rev-parse", "refs/heads/feat/one"), theirs, "the remote's new commit survives");

  await w.step("feat/empty");
  await w.refuse(["stack", "submit", "--no-restack"], /no commits: s4 feat\/empty \(0 commits ahead of feat\/two\)/);
  assert.equal(w.prs().length, 3);
});

test("cleanup removes squash-merged steps, reparents survivors, and keeps unsafe ones with a reason", async (t) => {
  const w = world(t);
  await w.ok(["stack", "init", "demo"]);
  const wt1 = await w.step("feat/one", "one.txt");
  const wt2 = await w.step("feat/two", "two.txt");
  const wt3 = await w.step("feat/three", "three.txt");
  await w.step("feat/four", "four.txt");
  await w.ok(["stack", "submit"]);
  const [twoHead, threeHead] = ["feat/two", "feat/three"].map((b) => w.head(b));
  w.squashMerge("feat/one");
  w.squashMerge("feat/two");
  w.editPr(1, { state: "MERGED" });
  w.editPr(2, { state: "MERGED" });

  const before = w.stateText();
  const dry = await w.ok(["stack", "cleanup", "--dry-run", "--json"]);
  assert.deepEqual(
    dry.removed.map((r: Json) => [r.id, r.branch_deleted]),
    [
      ["s1", "would_delete"],
      ["s2", "would_delete"],
    ],
  );
  assert.deepEqual(
    dry.reparented.map((r: Json) => [r.id, r.from, r.to]),
    [["s3", "feat/two", "main"]],
  );
  assert.equal(w.stateText(), before);
  assert.ok(existsSync(wt1));
  assert.equal(w.prs()[2].baseRefName, "feat/two", "--dry-run edits no pull request");

  writeFileSync(join(w.bin, "calls.log"), "");
  const swept = await w.ok(["stack", "cleanup", "--json"]);
  assert.deepEqual(
    swept.removed.map((r: Json) => [r.id, r.pr, r.branch_deleted]),
    [
      ["s1", 1, "deleted"],
      ["s2", 2, "deleted"],
    ],
  );
  assert.equal(existsSync(wt1) || existsSync(wt2), false, "merged worktrees are removed");
  assert.equal(w.git(w.repo, "branch", "--list", "feat/one", "feat/two"), "");
  assert.deepEqual(
    w.steps().map((s: Json) => [s.id, s.parent, s.parent_sha]),
    [
      ["s3", "main", twoHead],
      ["s4", "feat/three", threeHead],
    ],
    "s3 lands on main and keeps the merged head as its parent_sha",
  );
  assert.deepEqual(
    swept.retargeted.map((r: Json) => [r.pr, r.from, r.to, r.ok]),
    [[3, "feat/two", "main", true]],
  );
  assert.deepEqual(
    w.ghCalls().filter((args) => args[1] === "edit"),
    [["pr", "edit", "3", "--base=main"]],
    "merged PR 2 and unchanged PR 4 are never edited",
  );

  const restacked = await w.ok(["stack", "restack", "--json"]);
  assert.deepEqual(
    restacked.completed.map((s: Json) => s.action),
    ["rebased", "rebased"],
  );
  assert.equal(w.count("origin/main..feat/three"), 1, "squash-merged commits are not replayed");
  assert.equal(w.count("origin/main..feat/four"), 2);

  w.editPr(3, { state: "MERGED", headRefOid: threeHead });
  const unpushed = await w.ok(["stack", "cleanup", "--json"]);
  assert.match(unpushed.kept[0].reason, /local commits that are not in it/);
  w.editPr(3, { headRefOid: w.head("feat/three") });
  writeFileSync(join(wt3, "dirty.txt"), "x\n");
  assert.match((await w.ok(["stack", "cleanup", "--json"])).kept[0].reason, /uncommitted changes/);
  rmSync(join(wt3, "dirty.txt"));
  w.editPr(3, { headRefOid: "b".repeat(40) });
  assert.match((await w.ok(["stack", "cleanup", "--json"])).kept[0].reason, /not available locally/);
  w.editPr(3, { headRefOid: w.head("feat/three") });
  w.seedJob("job-busy", wt3, "running");
  const busy = await w.ok(["stack", "cleanup", "--json"]);
  assert.match(busy.kept[0].reason, /active rex-pack jobs/);
  assert.deepEqual(busy.removed, []);
  assert.ok(existsSync(wt3));
  const human = await w.cli(["stack", "cleanup", "--no-color"]);
  assert.match(human.stdout, /^ {2}keep s3 feat\/three: PR #3 merged, but active rex-pack jobs/m);
});

test("cleanup --delete-empty-stack drops a stack whose every step merged", async (t) => {
  const w = world(t);
  await w.ok(["stack", "init", "solo"]);
  await w.step("feat/solo", "solo.txt", "solo");
  await w.ok(["stack", "submit"]);
  w.squashMerge("feat/solo");
  w.editPr(1, { state: "MERGED" });
  const dry = await w.ok(["stack", "cleanup", "--dry-run", "--delete-empty-stack", "--json"]);
  assert.equal(dry.stack_deleted, true);
  assert.equal((await w.ok(["stack", "list", "--json"])).stacks.length, 1);
  const done = await w.ok(["stack", "cleanup", "--delete-empty-stack", "--json"]);
  assert.deepEqual([done.removed.length, done.stack_deleted], [1, true]);
  const listed = await w.ok(["stack", "list", "--json"]);
  assert.deepEqual([listed.stacks, listed.active_stack], [[], null]);
});

test("the first submit refuses to overwrite a branch someone else pushed and the repo fetched", async (t) => {
  const w = world(t);
  await w.ok(["stack", "init", "demo"]);
  await w.step("feat/one", "one.txt");
  assert.equal(
    w.steps()[0].last_pushed_sha,
    "",
    "a branch not on origin yet must stay absent until rex-pack pushes it",
  );
  w.git(w.other, "checkout", "-q", "-b", "feat/one");
  const theirs = w.commit(w.other, "theirs.txt");
  w.git(w.other, "push", "-q", "origin", "feat/one");
  w.git(w.repo, "fetch", "-q", "origin");
  await w.refuse(["stack", "submit", "--no-restack"], /push of feat\/one was refused .*nothing was overwritten/);
  assert.equal(w.git(w.origin, "rev-parse", "refs/heads/feat/one"), theirs);
  assert.deepEqual(w.prs(), []);
});

test("submit fails cleanly when the stack's remote is not configured", async (t) => {
  const w = world(t);
  await w.ok(["stack", "init", "demo", "--remote", "nope"]);
  await w.step("feat/one", "one.txt");
  mkdirSync(join(w.repo, "nope"));
  w.git(join(w.repo, "nope"), "init", "-q", "--bare");
  await w.refuse(["stack", "submit"], /remote "nope" does not exist/);
  await w.refuse(["stack", "submit", "--no-restack"], /remote "nope" does not exist/);
  assert.equal(w.git(join(w.repo, "nope"), "for-each-ref"), "", "nothing was pushed into a same-named folder");
  assert.deepEqual(w.prs(), []);
});

test("a parent that drops its last commit makes the child need a restack that drops it too", async (t) => {
  const w = world(t);
  await w.ok(["stack", "init", "demo"]);
  const wt1 = await w.step("feat/one", "one.txt");
  w.commit(wt1, "dropped.txt");
  const wt2 = await w.step("feat/two", "two.txt");
  w.git(wt1, "reset", "-q", "--hard", "HEAD~1");

  const status = await w.ok(["stack", "status", "--no-pr", "--json"]);
  assert.deepEqual(
    status.stacks[0].steps.map((s: Json) => [s.id, s.needs_restack]),
    [
      ["s1", false],
      ["s2", true],
    ],
  );
  assert.equal(status.stacks[0].needs_restack, true);
  const diff = await w.ok(["stack", "diff", "s2", "--stat", "--json"]);
  assert.equal(diff.needs_restack, true);
  assert.match(diff.stat, /two\.txt/);
  assert.doesNotMatch(diff.stat, /dropped\.txt/, "the commit step 1 dropped is not shown as step 2's change");

  const restacked = await w.ok(["stack", "restack", "--no-fetch", "--json"]);
  assert.deepEqual(
    restacked.completed.map((s: Json) => s.action),
    ["up_to_date", "rebased"],
  );
  assert.equal(w.count("feat/one..feat/two"), 1);
  assert.ok(!existsSync(join(wt2, "dropped.txt")), "the dropped commit is not stranded in step 2");
  assert.equal(w.steps()[1].parent_sha, w.head("feat/one"));
  const after = await w.ok(["stack", "status", "--no-pr", "--json"]);
  assert.equal(after.stacks[0].needs_restack, false);
});

/** s1 feat/one squash-merged as PR #1 and s2 feat/two still open as PR #2, which GitHub already moved onto main. */
async function mergedPair(w: ReturnType<typeof world>) {
  await w.ok(["stack", "init", "demo"]);
  const wt1 = await w.step("feat/one", "one.txt");
  const wt2 = await w.step("feat/two", "two.txt");
  await w.ok(["stack", "submit"]);
  const oneHead = w.head("feat/one");
  w.squashMerge("feat/one");
  w.editPr(1, { state: "MERGED" });
  w.editPr(2, { baseRefName: "main" });
  return { wt1, wt2, oneHead };
}

test("cleanup prunes a merged step whose worktree and branch were already deleted", async (t) => {
  const w = world(t);
  const { wt1, oneHead } = await mergedPair(w);
  const twoParent = w.steps()[1].parent_sha;
  rmSync(wt1, { recursive: true, force: true });
  w.git(w.repo, "update-ref", "-d", "refs/heads/feat/one");
  const stray = w.strayPrunable();

  const [before, listed] = [w.stateText(), w.registered()];
  const dry = await w.ok(["stack", "cleanup", "--dry-run", "--json"]);
  assert.deepEqual(
    dry.removed.map((r: Json) => [r.id, r.branch_deleted]),
    [["s1", "already_deleted"]],
  );
  assert.deepEqual(
    dry.reparented.map((r: Json) => [r.id, r.from, r.to, r.parent_sha]),
    [["s2", "feat/one", "main", twoParent]],
  );
  assert.deepEqual(dry.retargeted, []);
  assert.equal(w.stateText(), before, "--dry-run never writes state");
  assert.equal(w.registered(), listed, "--dry-run never touches worktree registrations");
  const human = await w.cli(["stack", "cleanup", "--dry-run", "--no-color"]);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /would remove s1 feat\/one \(PR #1 merged; branch already deleted\)/);

  writeFileSync(join(w.bin, "calls.log"), "");
  const swept = await w.ok(["stack", "cleanup", "--json"]);
  assert.deepEqual(
    swept.removed.map((r: Json) => [r.id, r.pr, r.branch_deleted]),
    [["s1", 1, "already_deleted"]],
  );
  assert.deepEqual(
    swept.kept.map((k: Json) => [k.id, k.reason]),
    [["s2", "PR #2 is OPEN"]],
  );
  assert.ok(!w.registered().includes(wt1), "the stale registration of the merged step is removed");
  assert.ok(w.registered().includes(stray), "an unrelated prunable worktree is left alone");
  assert.deepEqual(
    w.steps().map((s: Json) => [s.id, s.parent, s.parent_sha, s.pr.base]),
    [["s2", "main", twoParent, "main"]],
  );
  assert.deepEqual(
    w.ghCalls().filter((args) => args[1] === "edit"),
    [],
    "a PR GitHub already retargeted is not edited",
  );
  const restacked = await w.ok(["stack", "restack", "--json"]);
  assert.deepEqual(
    restacked.completed.map((s: Json) => s.action),
    ["rebased"],
  );
  assert.equal(w.count("origin/main..feat/two"), 1, "only step 2's own commit is replayed");
  assert.notEqual(w.head("feat/two"), oneHead);
});

test("cleanup backfills a null parent_sha from the merged head, or the last push when that head is unknown", async (t) => {
  for (const headRefOid of [null, "b".repeat(40)]) {
    const w = world(t);
    const { wt1, oneHead } = await mergedPair(w);
    w.git(w.repo, "worktree", "remove", wt1);
    w.git(w.repo, "branch", "-D", "feat/one");
    w.patchStep("s2", { parent_sha: null });
    if (headRefOid) w.editPr(1, { headRefOid });
    else w.patchStep("s1", { last_pushed_sha: "" });
    const swept = await w.ok(["stack", "cleanup", "--json"]);
    assert.deepEqual(
      swept.removed.map((r: Json) => r.branch_deleted),
      ["already_deleted"],
    );
    assert.equal(w.steps()[0].parent_sha, oneHead, `backfilled with headRefOid ${headRefOid}`);
  }
});

test("cleanup --delete-empty-stack drops a stack whose merged step's worktree and branch are gone", async (t) => {
  const w = world(t);
  await w.ok(["stack", "init", "solo"]);
  const wt = await w.step("feat/solo", "solo.txt", "solo");
  await w.ok(["stack", "submit"]);
  w.squashMerge("feat/solo");
  w.editPr(1, { state: "MERGED" });
  w.git(w.repo, "worktree", "remove", wt);
  w.git(w.repo, "branch", "-D", "feat/solo");
  const done = await w.ok(["stack", "cleanup", "--delete-empty-stack", "--json"]);
  assert.deepEqual([done.removed.map((r: Json) => r.branch_deleted), done.stack_deleted], [["already_deleted"], true]);
  assert.deepEqual((await w.ok(["stack", "list", "--json"])).stacks, []);
});

test("cleanup deletes a merged branch whose worktree is gone only when the PR holds its head", async (t) => {
  const w = world(t);
  const { wt1 } = await mergedPair(w);
  const pushed = w.head("feat/one");
  const local = w.commit(wt1, "unpushed.txt");
  rmSync(wt1, { recursive: true, force: true });
  const stray = w.strayPrunable();

  const unpushed = await w.ok(["stack", "cleanup", "--json"]);
  assert.match(unpushed.kept[0]?.reason, /local commits that are not in it/);
  assert.equal(w.head("feat/one"), local);
  assert.ok(w.registered().includes(wt1));

  w.git(w.repo, "update-ref", "refs/heads/feat/one", pushed);
  w.editPr(1, { headRefOid: "b".repeat(40) });
  const unknown = await w.ok(["stack", "cleanup", "--json"]);
  assert.match(unknown.kept[0]?.reason, /not available locally/);
  assert.ok(w.registered().includes(wt1));

  w.editPr(1, { headRefOid: pushed });
  const dry = await w.ok(["stack", "cleanup", "--dry-run", "--json"]);
  assert.deepEqual(
    dry.removed.map((r: Json) => [r.id, r.branch_deleted]),
    [["s1", "would_delete"]],
  );
  const swept = await w.ok(["stack", "cleanup", "--json"]);
  assert.deepEqual(
    swept.removed.map((r: Json) => [r.id, r.branch_deleted]),
    [["s1", "deleted"]],
  );
  assert.equal(w.git(w.repo, "branch", "--list", "feat/one"), "");
  assert.ok(!w.registered().includes(wt1));
  assert.ok(w.registered().includes(stray), "an unrelated prunable worktree is left alone");
  assert.deepEqual(
    w.steps().map((s: Json) => [s.id, s.parent, s.parent_sha]),
    [["s2", "main", pushed]],
  );
});

test("cleanup keeps a merged step whose worktree exists but whose branch is gone", async (t) => {
  const w = world(t);
  const { wt1 } = await mergedPair(w);
  w.git(w.repo, "update-ref", "-d", "refs/heads/feat/one");
  const kept = await w.ok(["stack", "cleanup", "--json"]);
  assert.deepEqual(kept.removed, []);
  assert.deepEqual(
    kept.kept.map((k: Json) => k.id),
    ["s1", "s2"],
  );
  assert.match(kept.kept[0].reason, /^PR #1 merged, but .*(uncommitted changes|is unknown)/);
  assert.ok(existsSync(join(wt1, "one.txt")), "the checkout on disk is untouched");
});

test("cleanup keeps missing-worktree steps that are busy, locked, detached, or not merged", async (t) => {
  const w = world(t);
  await w.ok(["stack", "init", "demo"]);
  const wt1 = await w.step("feat/one", "one.txt");
  const wt2 = await w.step("feat/two", "two.txt");
  const wt3 = await w.step("feat/three", "three.txt");
  await w.ok(["stack", "submit"]);
  w.squashMerge("feat/one");
  w.squashMerge("feat/two");
  w.editPr(1, { state: "MERGED" });
  w.editPr(2, { state: "MERGED" });
  w.git(w.repo, "worktree", "lock", "--reason", "on a usb disk", wt1);
  w.git(wt2, "checkout", "-q", "--detach");
  for (const dir of [wt1, wt2, wt3]) rmSync(dir, { recursive: true, force: true });
  const reasons = async () => {
    const run = await w.ok(["stack", "cleanup", "--json"]);
    assert.deepEqual(run.removed, []);
    return run.kept.map((k: Json) => k.reason) as string[];
  };

  const db = join(w.state, "jobs.sqlite");
  mkdirSync(w.state, { recursive: true });
  writeFileSync(db, "not a database");
  const unreadable = await reasons();
  assert.match(unreadable[0] ?? "", /cannot read .*jobs\.sqlite/);
  assert.match(unreadable[1] ?? "", /cannot read .*jobs\.sqlite/);
  rmSync(db);
  w.seedJob("job-busy", wt1, "running");
  assert.match((await reasons())[0] ?? "", /active rex-pack jobs in .*: job-busy/);
  rmSync(db);

  const [first, second, third] = await reasons();
  assert.match(first ?? "", /worktree .* is locked \(on a usb disk\)/);
  assert.match(second ?? "", /is registered for "\(detached\)", not "feat\/two"/);
  assert.match(third ?? "", /PR #3 is OPEN/);
  assert.ok(w.registered().includes(wt1) && w.registered().includes(wt2), "registrations are untouched");
  assert.ok(w.head("feat/one") && w.head("feat/two"));
  await w.refuse(["stack", "restack", "--no-fetch"], /worktree .* is missing/);
  await w.refuse(["stack", "submit", "--no-restack"], /worktree .* is missing/);
});
