// `rex-pack wt` end to end: the built CLI as a child process in scratch git repos, with a fake `gh` on PATH,
// a seeded jobs.sqlite, a real zsh running the init shim, and `launch --worktree` sharing the same root.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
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
import { basename, join } from "node:path";
import { type TestContext, test } from "node:test";
import { Job, type JobStatus, Store } from "../../src/store.ts";
import { fakeClaudeCli } from "../helpers/fake-claude-cli.ts";
import { fakeRexCli } from "../helpers/fake-rex-cli.ts";
import { DIST_CLI } from "../helpers/mcp-harness.ts";

// biome-ignore lint/suspicious/noExplicitAny: CLI JSON output is asserted field by field.
type Json = any;
type Run = { code: number | null; stdout: string; stderr: string; json: Json };
type Pr = { number: number; state: string; headRefOid: string; headRefName?: string; commitIn?: string };

const GIT_ID = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
const SCRUBBED =
  /^(WT_HOME$|REX_BLOCK$|REX_SESSION|REX_PACK_PARENT|REX_PACK_WT_DIRECTIVE_FILE$|GIT_|ANTHROPIC_|CLAUDE)/;

// Answers `gh auth status` and `gh pr view BRANCH --json ...` from prs.json in its own folder; FAKE_GH_STDERR
// makes every lookup fail with that text, and a PR's commitIn makes the lookup commit in that folder first.
const FAKE_GH = `
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const [cmd, sub, branch] = process.argv.slice(2);
if (cmd === "auth" && sub === "status") process.exit(0);
if (cmd !== "pr" || sub !== "view") process.exit(2);
if (process.env.FAKE_GH_STDERR) { process.stderr.write(process.env.FAKE_GH_STDERR + "\\n"); process.exit(1); }
const pr = JSON.parse(readFileSync(join(__dirname, "prs.json"), "utf8"))[branch];
if (!pr) { process.stderr.write("no pull requests found for branch " + branch + "\\n"); process.exit(1); }
const id = ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
if (pr.commitIn) execFileSync("git", ["-C", pr.commitIn, ...id, "commit", "-q", "--allow-empty", "-m", "late"]);
const out = { url: "https://example.com/pull/" + pr.number, isDraft: false, headRefName: branch, ...pr };
process.stdout.write(JSON.stringify(out));
`;

function parseJson(text: string): Json {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** A scratch repo with a `sub/` folder, isolated worktree and state roots, and fake `gh` and `rex-pack` on PATH. */
function world(t: TestContext, extraPath = "") {
  const root = realpathSync(mkdtempSync(join("/tmp", "rpwt-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [bin, home, repo, wts, state, tmp] = ["bin", "home", "repo", "wts", "state", "tmp"].map((n) =>
    join(root, n),
  ) as [string, string, string, string, string, string];
  for (const dir of [bin, home, repo, tmp]) mkdirSync(dir);
  writeFileSync(join(bin, "gh"), `#!${process.execPath}\n${FAKE_GH}`, { mode: 0o755 });
  writeFileSync(join(bin, "prs.json"), "{}");
  const launcher = `#!/bin/sh\nexec "${process.execPath}" "${DIST_CLI}" "$@"\n`;
  writeFileSync(join(bin, "rex-pack"), launcher, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (SCRUBBED.test(key)) delete env[key];
  Object.assign(env, {
    PATH: `${extraPath}${bin}:${process.env.PATH ?? ""}`,
    ...{ HOME: home, TMPDIR: tmp, NO_COLOR: "1" },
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
  git(repo, "init", "-q", "-b", "main");
  mkdirSync(join(repo, "sub"));
  commit(join(repo, "sub"), "a.txt");
  const cli = (args: string[], cwd = repo, extra: NodeJS.ProcessEnv = {}): Promise<Run> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [DIST_CLI, ...args], { cwd, env: { ...env, ...extra } });
      let [stdout, stderr] = ["", ""];
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => resolve({ code, stdout, stderr, json: parseJson(stdout) }));
    });
  const enter = async (name: string, cwd = repo, ...extra: string[]): Promise<string> => {
    const run = await cli(["wt", name, ...extra], cwd);
    assert.equal(run.code, 0, run.stderr);
    return run.stdout.trim();
  };
  const prs = (value: Record<string, Pr>) => writeFileSync(join(bin, "prs.json"), JSON.stringify(value));
  const seedJob = (id: string, workdir: string, status: JobStatus, extra: Partial<Job> = {}) => {
    mkdirSync(state, { recursive: true });
    const store = new Store(join(state, "jobs.sqlite"));
    const now = new Date().toISOString();
    const base = { id, parent_block: "block:parent", block_id: null, provider: "claude", model: "m", label: id };
    const when = { detail: null, created_at: now, sent_at: null, finished_at: null };
    store.insert(Job.parse({ ...base, ...when, workdir, job_dir: join(root, "jobs", id), status, ...extra }));
    store.close();
  };
  const wtDir = (dirName: string) => join(wts, basename(repo), dirName);
  return { root, bin, home, repo, wts, state, tmp, env, git, commit, cli, enter, prs, seedJob, wtDir };
}

test("wt NAME creates or reuses a worktree, keeps the subfolder, and maps slashes to --", async (t) => {
  const w = world(t);
  const sub = join(w.repo, "sub");
  const made = await w.cli(["wt", "feat/foo"], sub);
  assert.equal(made.code, 0, made.stderr);
  assert.equal(made.stdout, `${join(w.wtDir("feat--foo"), "sub")}\n`);
  assert.match(made.stderr, /created .*feat--foo on new branch feat\/foo at [0-9a-f]{12}/);
  assert.equal(w.git(w.wtDir("feat--foo"), "branch", "--show-current"), "feat/foo");

  const again = await w.cli(["wt", "feat/foo"], sub);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.stdout, made.stdout);
  assert.equal(again.stderr, "", "reuse is quiet");
  assert.equal(await w.enter("feat/foo"), w.wtDir("feat--foo"), "from the repo root, the worktree root");
  assert.equal(await w.enter("feat--foo"), w.wtDir("feat--foo"), "the folder name finds it too");

  const json = await w.cli(["wt", "feat/foo", "--json"], sub);
  assert.equal(json.code, 0, json.stderr);
  assert.equal(json.json.created, false);
  assert.equal(json.json.dir_name, "feat--foo");
  assert.equal(json.json.branch, "feat/foo");
  assert.equal(json.json.repo, basename(w.repo));
  assert.equal(json.json.main_root, w.repo);
  assert.equal(json.json.target_dir, join(w.wtDir("feat--foo"), "sub"));
  assert.equal(json.json.origin, sub, "wt-origin records the folder it was made from");

  const created = await w.cli(["wt", "feat/json", "--json"]);
  assert.equal(created.json.created, true);
  assert.equal(created.json.branch_existed, false);
  assert.equal(created.json.base, w.git(w.repo, "rev-parse", "HEAD"));
  assert.equal(created.json.origin_dirty, false);
  assert.equal(created.stderr, "", "--json prints no creation note");
});

test("wt --from, its refusals, collisions, and bad usage", async (t) => {
  const w = world(t);
  const first = w.git(w.repo, "rev-parse", "HEAD");
  w.commit(w.repo, "b.txt");
  w.git(w.repo, "tag", "first", first);
  const fromTag = await w.cli(["wt", "feat/old", "--from", "first", "--json"]);
  assert.equal(fromTag.code, 0, fromTag.stderr);
  assert.equal(w.git(w.wtDir("feat--old"), "rev-parse", "HEAD"), first);
  assert.equal(fromTag.json.base, first);

  const existing = await w.cli(["wt", "feat/old", "--from", "main"]);
  assert.equal(existing.code, 2);
  assert.match(existing.stderr, /--from only applies when creating/);
  w.git(w.repo, "branch", "feat/branch-only");
  const branchOnly = await w.cli(["wt", "feat/branch-only", "--from=main"]);
  assert.equal(branchOnly.code, 2);
  assert.match(branchOnly.stderr, /already exists; --from only applies to a new branch/);
  assert.equal(await w.enter("feat/branch-only"), w.wtDir("feat--branch-only"), "without --from it checks it out");

  assert.equal((await w.cli(["wt", "feat/bad", "--from", "no-such-ref"])).code, 2);
  assert.equal((await w.cli(["wt", "main"])).code, 2, "the main worktree's branch");

  mkdirSync(w.wtDir("feat--taken"), { recursive: true });
  const taken = await w.cli(["wt", "feat/taken"]);
  assert.equal(taken.code, 1);
  assert.match(taken.stderr, /already exists and is not a worktree/);
  await w.enter("feat--x");
  const clash = await w.cli(["wt", "feat/x"]);
  assert.equal(clash.code, 1, "feat/x maps to the folder feat--x already holds");
  assert.match(clash.stderr, /is already the worktree for branch "feat--x"/);
  assert.equal(w.git(w.repo, "branch", "--list", "feat/x"), "", "no branch is left behind");

  for (const args of [["wt"], ["wt", "a", "b"], ["wt", "a", "--json", "--", "pwd"], ["wt", "init", "bash"]]) {
    const run = await w.cli(args);
    assert.equal(run.code, 2, `${args.join(" ")}: ${run.stderr}`);
  }
  const help = await w.cli(["wt", "--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /list, ls, cleanup, init, and help are subcommands/);
  assert.match(help.stdout, /after compinit/);
});

test("wt NAME -- CMD runs in the worktree, returns its status, and 127 when it is missing", async (t) => {
  const w = world(t);
  const directive = join(w.tmp, "directive");
  writeFileSync(directive, "");
  const sh = ["sh", "-c", 'pwd; echo "[$REX_PACK_WT_DIRECTIVE_FILE]"; exit 7'];
  const ran = await w.cli(["wt", "feat/cmd", "--", ...sh], join(w.repo, "sub"), {
    REX_PACK_WT_DIRECTIVE_FILE: directive,
  });
  assert.equal(ran.code, 7, ran.stderr);
  assert.equal(ran.stdout, `${join(w.wtDir("feat--cmd"), "sub")}\n[]\n`);
  assert.equal(readFileSync(directive, "utf8"), "", "a command run never writes the directive file");

  const missing = await w.cli(["wt", "feat/cmd", "--", "rex-pack-no-such-command"]);
  assert.equal(missing.code, 127);
  assert.match(missing.stderr, /ENOENT/);
});

test("wt NAME writes only into an existing directive file and then prints nothing", async (t) => {
  const w = world(t);
  const directive = join(w.tmp, "directive");
  writeFileSync(directive, "");
  const run = await w.cli(["wt", "feat/dir"], w.repo, { REX_PACK_WT_DIRECTIVE_FILE: directive });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, "");
  assert.equal(readFileSync(directive, "utf8"), w.wtDir("feat--dir"));
  assert.match(run.stderr, /created/);

  const stale = join(w.tmp, "gone");
  const again = await w.cli(["wt", "feat/dir"], w.repo, { REX_PACK_WT_DIRECTIVE_FILE: stale });
  assert.equal(again.stdout, `${w.wtDir("feat--dir")}\n`, "a stale variable falls back to stdout");
  assert.equal(existsSync(stale), false, "and never creates the file");
  const folder = await w.cli(["wt", "feat/dir"], w.repo, { REX_PACK_WT_DIRECTIVE_FILE: w.tmp });
  assert.equal(folder.stdout, `${w.wtDir("feat--dir")}\n`, "a folder falls back to stdout too");
});

test("wt list and ls show state, pull requests, and matching jobs without creating state", async (t) => {
  const w = world(t);
  const busy = await w.enter("feat/busy");
  const quiet = await w.enter("feat/quiet");
  w.commit(quiet, "q.txt");
  writeFileSync(join(busy, "dirty.txt"), "x\n");
  w.prs({ "feat/busy": { number: 5, state: "OPEN", headRefOid: w.git(busy, "rev-parse", "HEAD") } });

  const bare = await w.cli(["wt", "list", "--json"]);
  assert.equal(bare.code, 0, bare.stderr);
  assert.equal(existsSync(w.state), false, "list never creates the state folder");
  assert.deepEqual(
    bare.json.worktrees.map((e: Json) => [e.name, e.is_main, e.is_current]),
    [
      ["main", true, true],
      ["feat/busy", false, false],
      ["feat/quiet", false, false],
    ],
  );

  w.seedJob("job-active", join(busy, "sub"), "running");
  w.seedJob("job-same-branch", busy, "done", { branch: "feat/busy" });
  w.seedJob("job-open-pane", busy, "done", { block_id: "block:pane" });
  w.seedJob("job-hidden", busy, "done");
  w.seedJob("job-main", w.repo, "running");
  const listed = await w.cli(["wt", "ls", "--json"], join(busy, "sub"));
  assert.equal(listed.code, 0, listed.stderr);
  const [main, entry, other] = listed.json.worktrees;
  assert.deepEqual(
    entry.jobs.map((j: Json) => [j.id, j.active]),
    [
      ["job-active", true],
      ["job-same-branch", false],
      ["job-open-pane", false],
    ],
  );
  assert.deepEqual(
    main.jobs.map((j: Json) => j.id),
    ["job-main"],
  );
  assert.equal(entry.is_current, true);
  assert.equal(entry.dirty, true);
  assert.equal(entry.pr.number, 5);
  assert.equal(other.pr, null, "no PR is not an error");
  assert.equal(other.pr_error, null);

  const text = await w.cli(["wt", "list"], join(busy, "sub"));
  assert.equal(text.code, 0, text.stderr);
  const row = text.stdout.split("\n").find((line) => line.includes("feat/busy")) ?? "";
  assert.match(row, /^\*\s+feat\/busy\s+feat\/busy\s+dirty\s+#5 OPEN\s+job-active running$/);
  assert.match(text.stdout, /feat\/quiet\s+feat\/quiet\s+clean\s+-\s+-/);
  assert.match(text.stdout, /https:\/\/example\.com\/pull\/5/);
});

test("wt cleanup refuses dirty, unmerged, busy, locked, and main worktrees; -f overrides all but a lock", async (t) => {
  const w = world(t);
  const dirty = await w.enter("feat/dirty");
  writeFileSync(join(dirty, "scratch.txt"), "x\n");
  const unmerged = await w.enter("feat/unmerged");
  w.commit(unmerged, "u.txt");
  const busy = await w.enter("feat/busy");
  w.seedJob("job-busy", busy, "running");
  const locked = await w.enter("feat/locked");
  w.git(w.repo, "worktree", "lock", "--reason", "keep me", locked);

  const reasons = async (name: string, ...flags: string[]) => {
    const run = await w.cli(["wt", "cleanup", name, "--json", ...flags]);
    assert.equal(run.code, 1, run.stdout + run.stderr);
    assert.equal(run.json.removed, false);
    return run.json.reasons.join("\n");
  };
  assert.match(await reasons("feat/dirty"), /uncommitted changes/);
  assert.match(await reasons("feat/unmerged"), /1 commit not merged anywhere known/);
  assert.match(await reasons("feat/busy"), /active rex-pack job \(job-busy: running\)/);
  assert.match(await reasons("feat/locked", "-f"), /worktree is locked \(keep me\)/);
  const text = await w.cli(["wt", "cleanup", "feat/dirty"]);
  assert.equal(text.code, 1);
  assert.match(text.stderr, /refused to remove feat\/dirty .*\n {2}- uncommitted changes/);

  for (const name of ["feat/dirty", "feat/unmerged", "feat/busy"]) {
    const forced = await w.cli(["wt", "cleanup", "--force", name, "--json"]);
    assert.equal(forced.code, 0, forced.stdout + forced.stderr);
    assert.equal(forced.json.forced, true);
    assert.equal(existsSync(w.wtDir(name.replace("/", "--"))), false);
    assert.equal(w.git(w.repo, "branch", "--list", name), "");
  }
  assert.ok(existsSync(locked));

  assert.equal((await w.cli(["wt", "cleanup", "main"])).code, 2);
  assert.equal((await w.cli(["wt", "cleanup"], join(w.repo, "sub"))).code, 2, "the current worktree is main");
  assert.equal((await w.cli(["wt", "cleanup", "nope"])).code, 1);
  assert.equal((await w.cli(["wt", "cleanup", "a", "--dry-run"])).code, 2);
});

test("wt cleanup from inside the worktree returns to wt-origin and warns about lingering jobs", async (t) => {
  const w = world(t);
  const origin = join(w.repo, "sub");
  const inside = await w.enter("feat/here", origin);
  w.seedJob("job-done", inside, "done", { branch: "feat/here" });
  const directive = join(w.tmp, "directive");
  writeFileSync(directive, "");

  const run = await w.cli(["wt", "cleanup"], inside, { REX_PACK_WT_DIRECTIVE_FILE: directive });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(readFileSync(directive, "utf8"), origin);
  assert.match(run.stdout, /removed feat\/here/);
  assert.match(run.stdout, /warning: job job-done \(done\) still records .*rex-pack cleanup job-done/);
  assert.doesNotMatch(run.stdout, /run: cd/, "the directive file replaces the cd hint");
  assert.equal(existsSync(w.wtDir("feat--here")), false);

  const again = await w.enter("feat/again", origin);
  const json = await w.cli(["wt", "cleanup", "--json"], again);
  assert.equal(json.code, 0, json.stderr);
  assert.equal(json.json.cd_target, origin);
  assert.equal(json.json.branch_deleted, true);
  assert.deepEqual(json.json.warnings, []);
});

test("wt cleanup --merged removes only clean worktrees contained in a merged PR", async (t) => {
  const w = world(t);
  const head = (dir: string) => w.git(dir, "rev-parse", "HEAD");
  const merged = await w.enter("feat/merged");
  w.commit(merged, "m.txt");
  const dirty = await w.enter("feat/dirty");
  w.commit(dirty, "d.txt");
  writeFileSync(join(dirty, "scratch.txt"), "x\n");
  const open = await w.enter("feat/open");
  await w.enter("feat/nopr");
  const numeric = await w.enter("123");
  const unpushed = await w.enter("feat/unpushed");
  const pushed = w.commit(unpushed, "p1.txt");
  w.commit(unpushed, "p2.txt");
  const busy = await w.enter("feat/busy");
  w.seedJob("job-busy", busy, "waiting");
  w.prs({
    "feat/merged": { number: 1, state: "MERGED", headRefOid: head(merged) },
    "feat/dirty": { number: 2, state: "MERGED", headRefOid: head(dirty) },
    "feat/open": { number: 3, state: "OPEN", headRefOid: head(open) },
    "123": { number: 123, state: "MERGED", headRefOid: head(numeric), headRefName: "someone-else" },
    "feat/unpushed": { number: 4, state: "MERGED", headRefOid: pushed },
    "feat/busy": { number: 5, state: "MERGED", headRefOid: head(busy) },
  });
  const kept = {
    "feat/dirty": /uncommitted changes/,
    "feat/open": /PR #3 is OPEN/,
    "feat/nopr": /no pull request/,
    "123": /different branch/,
    "feat/unpushed": /is not an ancestor of merged PR #4/,
    "feat/busy": /active rex-pack job \(job-busy: waiting\)/,
  };

  const dry = await w.cli(["wt", "cleanup", "--merged", "--dry-run", "--json"]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.json.dry_run, true);
  assert.deepEqual(
    dry.json.removed.map((r: Json) => [r.name, r.pr]),
    [["feat/merged", 1]],
  );
  assert.ok(existsSync(merged), "--dry-run changes nothing");
  const keptBy = (json: Json) => new Map(json.kept.map((k: Json) => [k.name, k.reason]));
  for (const [name, reason] of Object.entries(kept)) assert.match(String(keptBy(dry.json).get(name)), reason, name);

  const text = await w.cli(["wt", "cleanup", "--merged", "--dry-run"]);
  assert.match(text.stdout, /would remove feat\/merged \(PR #1\)/);
  assert.match(text.stdout, /kept feat\/open: PR #3 is OPEN/);

  const real = await w.cli(["wt", "cleanup", "--merged", "--json"]);
  assert.equal(real.code, 0, real.stderr);
  assert.deepEqual(
    real.json.removed.map((r: Json) => [r.name, r.branch_deleted]),
    [["feat/merged", true]],
  );
  assert.equal(existsSync(merged), false);
  assert.equal(w.git(w.repo, "branch", "--list", "feat/merged"), "");
  for (const dir of [dirty, open, numeric, unpushed, busy]) assert.ok(existsSync(dir), dir);
  assert.equal(keptBy(real.json).size, Object.keys(kept).length);

  assert.equal((await w.cli(["wt", "cleanup", "--merged", "feat/open"])).code, 2);
  assert.equal((await w.cli(["wt", "cleanup", "--merged", "-f"])).code, 2);
});

test("wt cleanup --merged keeps a worktree that gains a commit while pull requests are looked up", async (t) => {
  const w = world(t);
  const race = await w.enter("feat/race");
  const before = w.commit(race, "r.txt");
  w.prs({ "feat/race": { number: 9, state: "MERGED", headRefOid: before, commitIn: race } });
  const run = await w.cli(["wt", "cleanup", "--merged", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.json.removed, []);
  assert.match(run.json.kept[0]?.reason ?? "", /HEAD moved during the sweep/);
  const after = w.git(race, "rev-parse", "HEAD");
  assert.notEqual(after, before, "the late commit landed in the kept worktree");
  assert.equal(w.git(w.repo, "rev-parse", "refs/heads/feat/race"), after, "and the branch still holds it");
});

test("wt cleanup --merged keeps unknown PR heads, locked, and detached worktrees with their reasons", async (t) => {
  const w = world(t);
  const head = (dir: string) => w.git(dir, "rev-parse", "HEAD");
  const unknown = await w.enter("feat/unknown");
  w.commit(unknown, "x.txt");
  const locked = await w.enter("feat/locked");
  w.git(w.repo, "worktree", "lock", locked);
  const detached = await w.enter("feat/det");
  w.git(detached, "checkout", "-q", "--detach");
  w.prs({
    "feat/unknown": { number: 1, state: "MERGED", headRefOid: "f".repeat(40) },
    "feat/locked": { number: 2, state: "MERGED", headRefOid: head(locked) },
  });
  const run = await w.cli(["wt", "cleanup", "--merged", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.json.removed, []);
  const kept = new Map(run.json.kept.map((k: Json) => [k.name, k.reason]));
  assert.match(String(kept.get("feat/unknown")), /PR #1 head \(f{12}\) is not available locally/);
  assert.equal(kept.get("feat/locked"), "worktree is locked");
  assert.equal(kept.get("feat--det"), "detached HEAD (no branch)");
  for (const dir of [unknown, locked, detached]) assert.ok(existsSync(dir), dir);
});

test("wt NAME from a linked worktree branches from its HEAD, and a prunable match is recreated", async (t) => {
  const w = world(t);
  const parent = await w.enter("feat/parent");
  const parentHead = w.commit(parent, "p.txt");
  const child = await w.cli(["wt", "feat/child", "--json"], parent);
  assert.equal(child.code, 0, child.stderr);
  assert.equal(child.json.base, parentHead);
  assert.equal(w.git(w.wtDir("feat--child"), "rev-parse", "HEAD"), parentHead);

  const gone = await w.enter("feat/gone");
  rmSync(gone, { recursive: true, force: true });
  const back = await w.cli(["wt", "feat/gone", "--json"]);
  assert.equal(back.code, 0, back.stderr);
  assert.equal(back.json.created, true);
  assert.equal(back.json.branch_existed, true);
  assert.ok(existsSync(join(gone, "sub", "a.txt")), "the worktree is checked out again");
});

test("wt cleanup accepts work merged into the branch upstream or the wt-origin HEAD, ahead of main", async (t) => {
  const w = world(t);
  const up = await w.enter("feat/up");
  w.git(w.repo, "branch", "integration", w.commit(up, "u.txt"));
  w.git(up, "branch", "-q", "--set-upstream-to=integration");
  const base = await w.enter("feat/base");
  w.commit(base, "b.txt");
  const leaf = await w.enter("feat/leaf", base);
  w.commit(leaf, "l.txt");
  w.git(base, "merge", "-q", "--ff-only", "feat/leaf");
  for (const name of ["feat/up", "feat/leaf"]) {
    const run = await w.cli(["wt", "cleanup", name, "--json"]);
    assert.equal(run.code, 0, `${name}: ${run.stdout}${run.stderr}`);
    assert.equal(run.json.branch_deleted, true, name);
  }
  assert.equal(existsSync(up) || existsSync(leaf), false);
});

test("wt refuses a submodule checkout with exit 2", async (t) => {
  const w = world(t);
  const lib = join(w.root, "lib");
  w.git(w.root, "init", "-q", "-b", "main", lib);
  w.commit(lib, "lib.txt");
  w.git(w.repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");
  const run = await w.cli(["wt", "feat/sub"], join(w.repo, "lib"));
  assert.equal(run.code, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /not in a standard git checkout/);
});

test("wt help flags, --from help as a ref, and a repo without a GitHub remote", async (t) => {
  const w = world(t);
  for (const args of [["list", "--help"], ["ls", "-h"], ["cleanup", "-h"], ["init", "--help"], ["help"]]) {
    const run = await w.cli(["wt", ...args]);
    assert.equal(run.code, 0, `${args.join(" ")}: ${run.stderr}`);
    assert.match(run.stdout, /^rex-pack wt: git worktrees/, args.join(" "));
  }
  const fromHelp = await w.cli(["wt", "feat/h", "--from", "help"]);
  assert.equal(fromHelp.code, 2);
  assert.match(fromHelp.stderr, /"help" does not name a commit/);
  assert.equal(fromHelp.stdout, "");

  await w.enter("feat/one");
  await w.enter("feat/two");
  const FAKE_GH_STDERR =
    "none of the git remotes configured for this repository point to a known GitHub host. " +
    "To tell gh about a new GitHub host, please use `gh auth login`";
  const listed = await w.cli(["wt", "list"], w.repo, { FAKE_GH_STDERR });
  assert.equal(listed.code, 0, listed.stderr);
  const warnings = listed.stdout.split("\n").filter((line) => line.startsWith("warning:"));
  assert.deepEqual(warnings, ["warning: pull request status unavailable: this repository has no GitHub remote"]);
  const asJson = await w.cli(["wt", "list", "--json"], w.repo, { FAKE_GH_STDERR: "no git remotes found" });
  assert.deepEqual(
    asJson.json.worktrees.map((e: Json) => e.pr_error),
    [null, "this repository has no GitHub remote", "this repository has no GitHub remote"],
  );
});

const zsh = spawnSync("zsh", ["-fc", "true"]).status === 0;

test("wt init zsh: the shell function cds, runs commands, parses shorthand, and returns on cleanup", {
  skip: zsh ? false : "zsh is not on PATH",
}, async (t) => {
  const w = world(t);
  const init = await w.cli(["wt", "init", "zsh"]);
  assert.equal(init.code, 0, init.stderr);
  assert.match(init.stdout, /after compinit/);
  assert.doesNotMatch(init.stdout, /\beval\b(?! ")/, "the shim never evals runtime output");
  const sub = join(w.repo, "sub");
  const wtSub = join(w.wtDir("feat--zsh-test"), "sub");
  const script = `
eval "$(rex-pack wt init zsh)"
cd ${sub}
wt feat/zsh-test 2>/dev/null || exit 10
print -r -- "A:$PWD"
cd ${sub}
print -r -- "B:$(wt feat/zsh-test pwd)"
wt feat/zsh-test pwd >/dev/null; print -r -- "C:$PWD"
cd ${sub}
wt feat/zsh-two --from main pwd 2>/dev/null | sed 's/^/D:/'
cd ${sub}
wt feat/zsh-test print -r -- --from x | sed 's/^/E:/'
wt feat/zsh-test sh -c 'exit 3'; print -r -- "F:$?"
wt 'bad..name' 2>/dev/null; print -r -- "G:$?"
cd ${wtSub}
wt cleanup >/dev/null; print -r -- "H:$? $PWD"
`;
  const run = spawnSync("zsh", ["-fc", script], { cwd: w.repo, env: w.env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.trim().split("\n");
  assert.deepEqual(lines, [
    `A:${wtSub}`,
    `B:${wtSub}`,
    `C:${wtSub}`,
    `D:${join(w.wtDir("feat--zsh-two"), "sub")}`,
    "E:--from x",
    "F:3",
    "G:2",
    `H:0 ${sub}`,
  ]);
  assert.equal(existsSync(w.wtDir("feat--zsh-test")), false);
  assert.deepEqual(readdirSync(w.tmp), [], "the directive temp files are removed");
});

const report = (text: string) => ({ text, tool: { name: "Write", input: { file_path: "{report}", content: text } } });

test("launch --worktree, wt list, and rex-pack cleanup share one worktree root", async (t) => {
  const rex = fakeRexCli(t);
  const claude = fakeClaudeCli(t, {
    account: { email: "worker@example.com", subscriptionType: "max", apiProvider: "firstParty" },
    turns: [report("done")],
  });
  const w = world(t, `${rex.bin}:${claude.bin}:`);
  const parent = rex.addSession("parent");
  w.env.REX_BLOCK = parent.blockId;
  const launched = await w.cli(["launch", "-w", "claude", "-t", "Summarize the repo.", "--trust", "--worktree"]);
  assert.equal(launched.code, 0, launched.stderr + launched.stdout);
  const job = launched.json;
  assert.equal(job.workdir, w.wtDir(job.id));
  assert.equal((await w.cli(["wait", job.id, "--timeout", "20s"])).code, 0);

  const listed = await w.cli(["wt", "list", "--json"]);
  assert.equal(listed.code, 0, listed.stderr);
  const entry = listed.json.worktrees.find((e: Json) => e.path === job.workdir);
  assert.equal(entry?.branch, job.branch);
  assert.deepEqual(
    entry?.jobs.map((j: Json) => j.id),
    [job.id],
  );
  assert.equal(entry?.origin, w.repo);

  const cleaned = await w.cli(["cleanup", job.id]);
  assert.equal(cleaned.code, 0, cleaned.stdout + cleaned.stderr);
  assert.equal(existsSync(job.workdir), false);
  const after = await w.cli(["wt", "list", "--json"]);
  assert.deepEqual(
    after.json.worktrees.map((e: Json) => e.name),
    ["main"],
  );
});
