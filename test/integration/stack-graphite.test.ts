// `rex-pack stack restack` and `submit` on the graphite backend, end to end: the built CLI in a scratch repo with a
// real bare origin, a configurable fake `gt` on PATH that really rebases and pushes, and a fake `gh` reading prs.json.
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
import { readDryRun } from "../../src/stack/backend-graphite.ts";
import { DIST_CLI } from "../helpers/mcp-harness.ts";

// biome-ignore lint/suspicious/noExplicitAny: CLI JSON output is asserted field by field.
type Json = any;
type Run = { code: number | null; stdout: string; stderr: string; json: Json };

const GIT_ID = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
const SCRUBBED = /^(WT_HOME$|WT_PREV_DIR$|WT_NO_CD$|REX_BLOCK$|REX_SESSION|REX_PACK_|GIT_|GH_REPO$|XDG_)/;

const FAKE_GH = `
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const [cmd, sub, target] = process.argv.slice(2);
if (cmd === "auth" && sub === "status") process.exit(0);
const prs = JSON.parse(readFileSync(join(__dirname, "prs.json"), "utf8"));
const pr = cmd === "pr" && sub === "view" ? prs.filter((p) => p.headRefName === target).pop() : undefined;
if (!pr) { process.stderr.write("no pull requests found for branch \\"" + target + "\\"\\n"); process.exit(1); }
process.stdout.write(JSON.stringify(pr));
`;

// A Graphite stand-in driven by gt.json: restack rebases the upstack of --branch in each branch's own worktree,
// submit force-pushes the downstack of the current branch and records PRs; knobs inject misbehavior.
const FAKE_GT = `
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const { join } = require("node:path");
const args = process.argv.slice(2);
appendFileSync(join(__dirname, "gt.log"), JSON.stringify({ args, cwd: process.cwd() }) + "\\n");
const knobs = existsSync(join(__dirname, "gt.json")) ? JSON.parse(readFileSync(join(__dirname, "gt.json"), "utf8")) : {};
const ID = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
const git = (...a) => execFileSync("git", [...ID, ...a], { encoding: "utf8" }).trim();
const ok = (...a) => { try { git(...a); return true; } catch { return false; } };
const dry = args.includes("--dry-run");
if (dry && knobs.rejectDryRun) { process.stderr.write("error: unknown option '--dry-run'\\n"); process.exit(1); }
const parents = {};
for (const line of git("for-each-ref", "--format=%(refname)", "refs/branch-metadata/").split("\\n").filter(Boolean))
  parents[line.slice("refs/branch-metadata/".length)] = JSON.parse(git("cat-file", "blob", line)).parentBranchName;
const out = [];
const move = (m) => m && git("update-ref", "refs/heads/" + m.branch, m.to);
if (args[0] === "restack") {
  const order = [args[args.indexOf("--branch") + 1]];
  for (let i = 0; i < order.length; i++)
    for (const [b, p] of Object.entries(parents)) if (p === order[i]) order.push(b);
  const where = {};
  for (const block of git("worktree", "list", "--porcelain").split("\\n\\n")) {
    const path = /^worktree (.*)$/m.exec(block)?.[1], branch = /^branch refs\\/heads\\/(.*)$/m.exec(block)?.[1];
    if (path && branch) where[branch] = path;
  }
  for (const b of order) {
    if (ok("merge-base", "--is-ancestor", parents[b], b)) continue;
    out.push("restack " + b + " onto " + parents[b]);
    if (!dry) git("-C", where[b], "rebase", "-q", parents[b]);
  }
} else if (args[0] === "submit") {
  const chain = [];
  for (let b = git("branch", "--show-current"); parents[b]; b = parents[b]) chain.unshift(b);
  const prs = JSON.parse(readFileSync(PRS, "utf8"));
  for (const b of chain) {
    out.push("would push " + b);
    if (dry) continue;
    git("push", "-q", "-f", "origin", "refs/heads/" + b + ":refs/heads/" + b);
    const headRefOid = git("rev-parse", b);
    const pr = prs.find((p) => p.headRefName === b);
    if (pr) Object.assign(pr, { baseRefName: parents[b], headRefOid });
    else prs.push({ number: prs.length + 1, url: "https://example.com/pull/" + (prs.length + 1), headRefName: b,
      baseRefName: parents[b], title: b, isDraft: !args.includes("--publish"), state: "OPEN", headRefOid });
  }
  if (!dry) writeFileSync(PRS, JSON.stringify(prs));
}
if (dry) { out.push(...(knobs.extraDryRunLines ?? [])); move(knobs.mutateOnDryRun); }
else move(knobs.rogue);
process.stdout.write(out.join("\\n") + (out.length ? "\\n" : ""));
`;

const parseJson = (text: string): Json => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

function world(t: TestContext) {
  const root = realpathSync(mkdtempSync(join("/tmp", "rpstackgt-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [bin, gtBin, home, repo, origin, wts, state] = [
    "bin",
    "gtbin",
    "home",
    "repo",
    "origin.git",
    "wts",
    "state",
  ].map((n) => join(root, n)) as [string, string, string, string, string, string, string];
  for (const dir of [bin, gtBin, home, repo]) mkdirSync(dir);
  writeFileSync(join(bin, "gh"), `#!${process.execPath}\n${FAKE_GH}`, { mode: 0o755 });
  writeFileSync(join(bin, "prs.json"), "[]");
  const prsFile = `const PRS = ${JSON.stringify(join(bin, "prs.json"))};`;
  writeFileSync(join(gtBin, "gt"), `#!${process.execPath}\n${prsFile}\n${FAKE_GT}`, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (SCRUBBED.test(key)) delete env[key];
  Object.assign(env, {
    PATH: `${gtBin}:${bin}:${process.env.PATH ?? ""}`,
    ...{ HOME: home, NO_COLOR: "1", REX_PACK_CONFIG: join(root, "config.json"), GIT_EDITOR: "true" },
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
  git(repo, "branch", "other", "main");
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
    assert.equal(run.code, 0, `${args.join(" ")}: ${run.stdout}${run.stderr}`);
    return run.json;
  };
  const refuse = async (args: string[], pattern: RegExp, cwd = repo) => {
    const run = await cli(args, cwd);
    assert.equal(run.code, 1, `${args.join(" ")} should be refused: ${run.stdout}${run.stderr}`);
    assert.match(run.stderr, pattern);
    return run;
  };
  const graphiteInit = () => writeFileSync(join(repo, ".git", ".graphite_repo_config"), '{"trunk":"main"}');
  const metadata = (branch: string, text: string) => {
    const blob = execFileSync("git", ["-C", repo, "hash-object", "-w", "--stdin"], {
      input: text,
      encoding: "utf8",
      env,
    });
    git(repo, "update-ref", `refs/branch-metadata/${branch}`, blob.trim());
  };
  const track = (branch: string, parent: string) => metadata(branch, JSON.stringify({ parentBranchName: parent }));
  const knobs = (value: Json) => writeFileSync(join(gtBin, "gt.json"), JSON.stringify(value));
  const gtCalls = (): Array<{ args: string[]; cwd: string }> =>
    existsSync(join(gtBin, "gt.log"))
      ? readFileSync(join(gtBin, "gt.log"), "utf8").trim().split("\n").filter(Boolean).map(parseJson)
      : [];
  const clearCalls = () => rmSync(join(gtBin, "gt.log"), { force: true });
  const prs = (): Json[] => JSON.parse(readFileSync(join(bin, "prs.json"), "utf8"));
  const steps = (name = "demo"): Json[] => {
    const dir = join(state, "stacks");
    const file = existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith(".json")) : undefined;
    return file ? (JSON.parse(readFileSync(join(dir, file), "utf8")).stacks?.[name]?.steps ?? []) : [];
  };
  const head = (ref: string) => git(repo, "rev-parse", ref);
  const step = async (branch: string, file: string, parent: string | null, stack = "demo") => {
    const added = await ok(["stack", "add", branch, "--stack", stack, "--json"]);
    commit(added.worktree, file);
    if (parent) track(branch, parent);
    return realpathSync(added.worktree as string);
  };
  /** A graphite stack `demo` with two tracked steps, feat/one on main and feat/two on feat/one. */
  const graphiteStack = async () => {
    graphiteInit();
    await ok(["stack", "init", "demo", "--backend", "graphite"]);
    const wt1 = await step("feat/one", "one.txt", "main");
    const wt2 = await step("feat/two", "two.txt", "feat/one");
    return { wt1, wt2 };
  };
  return {
    ...{ root, repo, env, gtBin, git, commit, cli, ok, refuse, graphiteInit, track, metadata, knobs, gtCalls },
    clearCalls,
    ...{ prs, steps, head, step, graphiteStack },
  };
}

test("auto picks graphite only when gt, Graphite repo metadata, and branch tracking are all present", async (t) => {
  const w = world(t);
  const noGt = { ...w.env, PATH: (w.env.PATH ?? "").replace(`${w.gtBin}:`, "") };
  const missing = await w.cli(["stack", "init", "x", "--backend", "graphite"], w.repo, noGt);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /gt is not installed or not on PATH/);
  await w.refuse(["stack", "init", "x", "--backend", "graphite"], /not initialized for Graphite/);

  await w.ok(["stack", "init", "demo", "--backend", "auto"]);
  await w.step("feat/one", "one.txt", null);
  const backend = async () => (await w.ok(["stack", "list", "--json"])).stacks[0].backend;
  assert.equal(await backend(), "git", "a plain repo stays on git");
  assert.equal((await w.ok(["stack", "restack", "--no-fetch", "--json"])).backend, "git");

  w.graphiteInit();
  assert.equal(await backend(), "git", "untracked stack branches stay on git");
  assert.equal((await w.ok(["stack", "restack", "--no-fetch", "--json"])).backend, "git");
  assert.deepEqual(w.gtCalls(), [], "the git backend never runs gt");

  w.track("feat/one", "main");
  assert.equal(await backend(), "graphite");
  assert.equal((await w.ok(["stack", "status", "--no-pr", "--json"])).stacks[0].backend, "graphite");
  const run = await w.ok(["stack", "restack", "--no-fetch", "--json"]);
  assert.equal(run.backend, "graphite");
  assert.deepEqual(
    w.gtCalls().map((c) => c.args.at(-1)),
    ["--dry-run", "--no-interactive"],
  );
  assert.equal((await w.cli(["stack", "list", "--json"], w.repo, noGt)).json.stacks[0].backend, "git");

  await w.ok(["stack", "init", "pinned", "--backend", "graphite"]);
  await w.step("feat/x", "x.txt", null, "pinned");
  await w.refuse(
    ["stack", "restack", "--stack", "pinned"],
    /uses the graphite backend, but Graphite does not track feat\/x/,
  );
});

test("the gate refuses dirty checkouts, a local base off its remote, and unproven dry runs", async (t) => {
  const w = world(t);
  const { wt1 } = await w.graphiteStack();
  const other = w.head("other");

  w.git(w.repo, "worktree", "add", "-q", join(w.root, "scratch"), "-b", "scratch");
  writeFileSync(join(w.root, "scratch", "dirty.txt"), "x\n");
  await w.refuse(
    ["stack", "restack", "--stack", "demo", "--no-fetch"],
    /your checkout .*scratch has uncommitted changes/,
    join(w.root, "scratch"),
  );
  writeFileSync(join(w.repo, "dirty.txt"), "x\n");
  await w.refuse(["stack", "submit"], /main checkout .* has uncommitted changes/, wt1);
  rmSync(join(w.repo, "dirty.txt"));
  assert.deepEqual(w.gtCalls(), [], "refused before gt ran at all");

  w.commit(w.repo, "local-only.txt");
  await w.refuse(["stack", "restack"], /gt requires local main .* to match origin\/main .*--backend git/);
  w.git(w.repo, "reset", "-q", "--hard", "HEAD~1");
  assert.deepEqual(w.gtCalls(), []);

  w.commit(wt1, "more.txt");
  w.knobs({ extraDryRunLines: ["restack other onto main"] });
  await w.refuse(["stack", "restack"], /would change other, outside the stack/);
  w.knobs({ extraDryRunLines: ["Force-pushing everything"] });
  await w.refuse(["stack", "restack"], /unrecognized action: "Force-pushing everything"/);
  w.knobs({ extraDryRunLines: ["Note: other looks stale"] });
  await w.refuse(["stack", "submit", "--dry-run"], /mentions other, outside the stack/);
  w.knobs({ rejectDryRun: true });
  await w.refuse(["stack", "restack"], /--dry-run` failed .*never run unverified/);
  assert.ok(
    w.gtCalls().every((c) => c.args.includes("--dry-run")),
    "gt never ran for real",
  );

  w.knobs({ mutateOnDryRun: { branch: "other", to: w.head("feat/one") } });
  await w.refuse(["stack", "restack"], /--dry-run` changed local branches, so gt was not run for real:\n {2}other: /);
  assert.ok(w.gtCalls().every((c) => c.args.includes("--dry-run")));
  w.git(w.repo, "update-ref", "refs/heads/other", other);
});

test("restack and submit run the scoped gt commands, leave non-owned refs alone, and refresh state", async (t) => {
  const w = world(t);
  const { wt1, wt2 } = await w.graphiteStack();
  const [main, other] = [w.head("main"), w.head("other")];
  w.commit(wt1, "one-more.txt");

  const dry = await w.ok(["stack", "restack", "--dry-run", "--json"]);
  assert.deepEqual(
    dry.completed.map((s: Json) => [s.id, s.action]),
    [
      ["s1", "would_skip"],
      ["s2", "would_rebase"],
    ],
  );
  assert.deepEqual(dry.gt.dry_run_output, ["restack feat/two onto feat/one"]);
  assert.equal(w.gtCalls().length, 1, "--dry-run runs only gt's dry run");
  w.clearCalls();

  const restack = ["restack", "--branch", "feat/one", "--upstack", "--no-interactive"];
  const run = await w.ok(["stack", "restack", "--json"]);
  assert.deepEqual(w.gtCalls(), [
    { args: [...restack, "--dry-run"], cwd: wt1 },
    { args: restack, cwd: wt1 },
  ]);
  assert.equal(run.fetched, true);
  assert.deepEqual(
    run.completed.map((s: Json) => [s.id, s.action]),
    [
      ["s1", "up_to_date"],
      ["s2", "rebased"],
    ],
  );
  assert.deepEqual(run.gt, {
    command: ["gt", ...restack],
    cwd: wt1,
    dry_run_output: ["restack feat/two onto feat/one"],
  });
  assert.equal(w.steps()[1].parent_sha, w.head("feat/one"), "parent_sha follows gt's rebase");
  assert.equal(w.git(w.repo, "merge-base", "--is-ancestor", "feat/one", "feat/two"), "");
  assert.deepEqual([w.head("main"), w.head("other")], [main, other]);
  w.clearCalls();

  const submitted = await w.ok(["stack", "submit", "--json"]);
  const submit = ["submit", "--no-interactive", "--draft"];
  assert.deepEqual(w.gtCalls(), [
    { args: [...submit, "--dry-run"], cwd: wt2 },
    { args: submit, cwd: wt2 },
  ]);
  assert.deepEqual(
    submitted.steps.map((s: Json) => [s.id, s.push, s.pr_action, s.pr?.number, s.pr?.base, s.pr?.is_draft]),
    [
      ["s1", "pushed", "created", 1, "main", true],
      ["s2", "pushed", "created", 2, "feat/one", true],
    ],
  );
  const saved = w.steps();
  assert.deepEqual(
    saved.map((s: Json) => [s.pr?.number, s.last_pushed_sha]),
    [
      [1, w.head("feat/one")],
      [2, w.head("feat/two")],
    ],
  );
  assert.deepEqual([w.head("main"), w.head("other")], [main, other]);
  w.clearCalls();

  const human = await w.cli(["stack", "submit", "--ready", "--no-restack", "--no-color"]);
  assert.equal(human.code, 0, human.stderr);
  assert.deepEqual(w.gtCalls().at(-1)?.args, ["submit", "--no-interactive", "--publish", "--no-restack"]);
  assert.match(human.stdout, /^ {2}gt: gt submit --no-interactive --publish --no-restack \(in .*feat--two\)$/m);
  assert.match(human.stdout, /^ {2}s2 +feat\/two +up to date +unchanged/m);
});

test("a gt that moves a non-owned branch during the real run raises an alarm with both commits", async (t) => {
  const w = world(t);
  const { wt1 } = await w.graphiteStack();
  const other = w.head("other");
  w.commit(wt1, "one-more.txt");
  const rogue = w.head("feat/one");
  w.knobs({ rogue: { branch: "other", to: rogue } });
  const run = await w.refuse(["stack", "restack", "--no-fetch"], /gt restack moved branches outside the stack/);
  assert.match(run.stderr, new RegExp(`other: ${other} -> ${rogue}`));
  assert.equal(w.gtCalls().length, 2, "the dry run passed and the real run happened");
});

test("the gate refuses missing, unreadable, or corrupt Graphite parent metadata before gt runs", async (t) => {
  const w = world(t);
  const { wt1 } = await w.graphiteStack();
  w.commit(wt1, "more.txt");
  w.metadata("feat/two", "{}");
  await w.refuse(["stack", "restack", "--no-fetch"], /metadata for feat\/two has no readable parentBranchName/);
  w.metadata("feat/two", "{not json");
  await w.refuse(["stack", "submit", "--dry-run"], /metadata for feat\/two has no readable parentBranchName/);
  w.track("feat/two", "feat/one");
  w.metadata("main", "{not json");
  await w.refuse(["stack", "restack", "--no-fetch"], /metadata for main, below the stack, is not valid JSON/);
  assert.deepEqual(w.gtCalls(), [], "gt never ran, not even its dry run");
});

test("dry-run lines in progressive and past tense are read as actions on owned branches", () => {
  const owned = new Set(["feat/one", "feat/two"]);
  const others = new Set(["main", "other"]);
  const lines = [
    "Rebasing feat/two onto feat/one",
    "Submitting feat/one",
    "Updating feat/two",
    "Pushed feat/one",
    "Restacked feat/two.",
    "Creates feat/one",
    "feat/two: submitted",
  ];
  const plan = readDryRun(lines.join("\n"), owned, others, "main");
  assert.deepEqual(plan.problems, []);
  assert.deepEqual([...plan.touched].sort(), ["feat/one", "feat/two"]);
  const foreign = readDryRun("Rebasing other onto main\nSubmiting feat/one", owned, others, "main");
  assert.deepEqual(foreign.problems, [
    'would change other, outside the stack: "Rebasing other onto main"',
    'unrecognized action: "Submiting feat/one"',
  ]);
});
