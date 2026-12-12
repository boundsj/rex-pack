// `rex-pack stack diff` and `stack open` end to end: the built CLI in a scratch repo with a two-step stack, the
// stateful fake `rex` CLI on PATH, and a fake `rexdiff` that records the argv and folder it ran with.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fakeRexCli } from "../helpers/fake-rex-cli.ts";
import { initStackRepo, type Json, stackCli, stackSandbox } from "../helpers/stack.ts";

// An executable that appends {argv, cwd} as one JSON line to `log`, then exits.
const recorder = (log: string) =>
  `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + "\\n");\n`;

const records = (log: string): Json[] =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

async function waitFor<T>(read: () => T | undefined, what: string): Promise<T> {
  for (let i = 0; i < 250; i++) {
    const value = read();
    if (value !== undefined) return value;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function world(t: TestContext) {
  const { root, bin, repo, origin, environment } = stackSandbox(t, "rpdiff-");
  const viewerBin = join(root, "viewer-bin");
  mkdirSync(viewerBin);
  const rexdiff = join(viewerBin, "rexdiff");
  const viewerLog = join(root, "rexdiff.jsonl");
  writeFileSync(rexdiff, recorder(viewerLog), { mode: 0o755 });
  const shell = join(bin, "fake-shell");
  const shellLog = join(root, "shell.jsonl");
  writeFileSync(shell, recorder(shellLog), { mode: 0o755 });
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const fake = fakeRexCli(t);
  const parent = fake.addSession("orchestrator");
  const env = environment();
  env.NO_COLOR = "1";
  env.PATH = `${fake.bin}:${viewerBin}:${env.PATH}`;
  delete env.SHELL;
  env.SHELL = shell;
  const inRex = { REX_BLOCK: parent.blockId, REX_SESSION: parent.sessionId };
  const { git, commit: commitFile } = initStackRepo(repo, origin, env);
  const commit = (dir: string, file: string, body = `${file}\n`, ...flags: string[]) =>
    commitFile(dir, file, body, file, ...flags);
  const { cli: runCli } = stackCli(repo, env);
  const cli = (args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
    runCli(args, opts.cwd, { ...env, ...opts.env });
  const ok = async (args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<Json> => {
    const run = await cli(args, opts);
    assert.equal(run.code, 0, `${args.join(" ")}: ${run.stderr}`);
    return run.json;
  };
  await ok(["stack", "init", "demo", "--json"]);
  const wt1 = (await ok(["stack", "add", "feat/a", "--json"])).worktree as string;
  const s1Head = commit(wt1, "one.txt");
  const wt2 = (await ok(["stack", "add", "feat/b", "--json"])).worktree as string;
  commit(wt2, "two.txt");
  const config = (value: Json) => writeFileSync(join(root, "config.json"), JSON.stringify(value));
  const splits = () => fake.calls().filter((call) => call.args[0] === "split");
  return { root, bin, repo, env, fake, parent, inRex, git, commit, cli, ok, wt1, wt2, s1Head, config, splits };
}

const afterDash = (args: string[]) => args.slice(args.indexOf("--") + 1);
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

test("stack diff opens rexdiff beside the Rex pane with the default argv and split", async (t) => {
  const w = await world(t);
  const opened = await w.ok(["stack", "diff", "2", "--json"], { env: w.inRex });
  assert.equal(opened.mode, "pane");
  assert.equal(opened.fallback_reason, null);
  assert.deepEqual([opened.step_id, opened.branch, opened.base, opened.worktree], ["s2", "feat/b", "feat/a", w.wt2]);
  const expected = ["-scope", "branch", "-base", "feat/a", "-agent", w.parent.blockId, w.wt2];
  assert.deepEqual(opened.viewer.args, expected);
  assert.equal(opened.needs_restack, false);
  const [split] = w.splits();
  assert.ok(split);
  assert.deepEqual(
    [flag(split.args, "-b"), flag(split.args, "--split"), flag(split.args, "--cwd"), flag(split.args, "--label")],
    [w.parent.blockId, "right", w.wt2, "diff:feat/b"],
  );
  assert.deepEqual(afterDash(split.args), [opened.viewer.command, ...expected]);
  assert.equal(opened.viewer.command, join(w.root, "viewer-bin", "rexdiff"));
  assert.ok(opened.block_id.startsWith("block:"));
  const ran = await waitFor(() => records(join(w.root, "rexdiff.jsonl"))[0], "rexdiff to run in the pane");
  assert.deepEqual(ran, { argv: expected, cwd: w.wt2 });

  w.fake.clearCalls();
  const below = await w.ok(["stack", "diff", "--split", "below", "--json"], { cwd: w.wt1, env: w.inRex });
  assert.deepEqual([below.mode, below.step_id, below.base], ["pane", "s1", "origin/main"]);
  assert.equal(flag(w.splits()[0]?.args ?? [], "--split"), "below");
  const human = await w.cli(["stack", "diff", "s2"], { env: w.inRex });
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /^opened diff of s2 feat\/b against feat\/a in block:/);

  const outside = await w.cli(["stack", "diff"], { env: w.inRex });
  assert.equal(outside.code, 2, "outside every step worktree STEP is required");
  assert.match(outside.stderr, /not inside a step worktree/);
  assert.equal((await w.cli(["stack", "diff", "2", "--split", "left"], { env: w.inRex })).code, 2);
});

test("stack diff expands stack.diffCommand and stack.diffArgs, dropping the agent without a real block", async (t) => {
  const w = await world(t);
  const custom = join(w.root, "custom-viewer");
  writeFileSync(custom, recorder(join(w.root, "custom.jsonl")), { mode: 0o755 });
  const template = ["--base={base}", "-agent", "{agent}", "--agent={agent}", "{worktree}", "x{branch}{base}"];
  w.config({ stack: { diffCommand: custom, diffArgs: template } });
  const opened = await w.ok(["stack", "diff", "2", "--json"], { env: w.inRex });
  const block = w.parent.blockId;
  const filled = ["--base=feat/a", "-agent", block, `--agent=${block}`, w.wt2, "xfeat/bfeat/a"];
  assert.deepEqual([opened.mode, opened.viewer.command, opened.viewer.args], ["pane", custom, filled]);
  assert.deepEqual(afterDash(w.splits()[0]?.args ?? []), [custom, ...filled]);

  w.config({ stack: { diffArgs: ["{base}", "-agent", "{agent}", "-agent={agent}", "{agent}", "{worktree}"] } });
  for (const env of [{}, { REX_BLOCK: "mcp:0000-1111" }]) {
    const run = await w.ok(["stack", "diff", "2", "--json"], { env });
    assert.equal(run.mode, "fallback");
    assert.match(run.fallback_reason, /not running inside a Rex pane/);
    assert.deepEqual(run.viewer.args, ["feat/a", w.wt2], "no agent flags without a block: ID");
  }
  w.config({ stack: { diffArgs: ["{agent}{base}{branch}", "{{base}}"] } });
  const once = await w.ok(["stack", "diff", "2", "--json", "--no-pane"]);
  assert.deepEqual(once.viewer.args, ["feat/afeat/b", "{feat/a}"], "placeholders expand in a single pass");
});

test("stack diff never runs a rexdiff from the worktree or a relative PATH entry", async (t) => {
  const w = await world(t);
  const marker = join(w.root, "planted-ran");
  const planted = `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`;
  mkdirSync(join(w.wt2, "bin"));
  for (const file of [join(w.wt2, "rexdiff"), join(w.wt2, "bin", "rexdiff")])
    writeFileSync(file, planted, { mode: 0o755 });
  const path = `${w.fake.bin}:.:bin:${w.bin}:/usr/bin:/bin`;
  const run = await w.ok(["stack", "diff", "--json"], { cwd: w.wt2, env: { ...w.inRex, PATH: path } });
  assert.deepEqual([run.mode, run.fallback_reason], ["fallback", "rexdiff is not installed or not on PATH"]);
  w.config({ stack: { diffCommand: "./rexdiff" } });
  const relative = await w.ok(["stack", "diff", "--json"], { cwd: w.wt2, env: w.inRex });
  assert.equal(relative.mode, "fallback");
  assert.match(relative.fallback_reason, /neither a name nor absolute/);
  assert.deepEqual(w.splits(), []);
  assert.equal(existsSync(marker), false);
});

test("stack diff falls back with exit 0 when rexdiff, REX_BLOCK, or rex split is missing", async (t) => {
  const w = await world(t);
  const path = `${w.fake.bin}:${w.bin}:/usr/bin:/bin`;
  const missing = await w.cli(["stack", "diff", "2"], { env: { ...w.inRex, PATH: path } });
  assert.equal(missing.code, 0, missing.stderr);
  assert.match(missing.stdout, /no diff pane: rexdiff is not installed or not on PATH/);
  assert.match(missing.stdout, /two\.txt \| 1 \+/);
  assert.doesNotMatch(missing.stdout, /one\.txt/);
  assert.match(missing.stdout, new RegExp(`run: git -C ${w.wt2} diff --stat ${w.s1Head}`));

  const noBlock = await w.ok(["stack", "diff", "2", "--json"]);
  assert.deepEqual(
    [noBlock.mode, noBlock.block_id, noBlock.fallback_reason],
    ["fallback", null, "not running inside a Rex pane (REX_BLOCK is not set)"],
  );
  assert.match(noBlock.stat, /two\.txt/);
  assert.deepEqual([noBlock.patch, noBlock.patch_truncated], [null, false]);

  w.fake.update((world) => world.force.push({ prefix: ["split"], code: 1, stdout: "", stderr: "split refused\n" }));
  const failed = await w.ok(["stack", "diff", "2", "--json"], { env: w.inRex });
  assert.equal(failed.mode, "fallback");
  assert.match(failed.fallback_reason, /^could not open Rex split pane: .*split refused/);
  assert.equal(w.splits().length, 1);
});

test("stack diff --stat and --patch cap the patch and stay accurate before a restack", async (t) => {
  const w = await world(t);
  const big = Array.from({ length: 12_000 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n");
  w.commit(w.wt2, "big.txt", big);
  const stat = await w.cli(["stack", "diff", "2", "--stat"], { env: w.inRex });
  assert.equal(stat.code, 0, stat.stderr);
  assert.match(stat.stdout, /big\.txt/);
  assert.deepEqual(w.splits(), [], "--stat never opens a pane");
  const patch = await w.ok(["stack", "diff", "2", "--patch", "--json"], { env: w.inRex });
  assert.equal(patch.patch_truncated, true);
  assert.ok(Buffer.byteLength(patch.patch) <= 256 * 1024);
  assert.match(patch.patch, /^diff --git a\/big\.txt/m);
  assert.match(patch.git_command, new RegExp(`^git -C ${w.wt2} diff ${w.s1Head}$`));
  const human = await w.cli(["stack", "diff", "2", "--patch", "--no-pane"]);
  assert.match(human.stdout, /patch cut at 256 KiB/);

  writeFileSync(join(w.wt1, "one.txt"), "amended\n");
  w.git(w.wt1, "commit", "-q", "-a", "--amend", "-m", "one amended");
  const stale = await w.ok(["stack", "diff", "2", "--patch", "--json"]);
  assert.equal(stale.needs_restack, true);
  assert.equal(stale.fork_point, w.s1Head, "the diff starts at the recorded parent_sha, not the merge base");
  assert.doesNotMatch(stale.stat, /one\.txt/);
  assert.match(stale.stat, /two\.txt/);
  const shown = await w.cli(["stack", "diff", "2", "--stat"]);
  assert.match(shown.stdout, /needs a restack onto feat\/a/);
});

test("stack open opens a shell pane in Rex, prints the path outside, and runs --shell inline", async (t) => {
  const w = await world(t);
  const shell = join(w.bin, "fake-shell");
  const opened = await w.ok(["stack", "open", "1", "--split", "below", "--json"], { env: w.inRex });
  assert.deepEqual([opened.mode, opened.step_id, opened.worktree], ["pane", "s1", w.wt1]);
  const [split] = w.splits();
  assert.ok(split);
  assert.deepEqual(afterDash(split.args), [shell]);
  assert.deepEqual([flag(split.args, "--split"), flag(split.args, "--cwd")], ["below", w.wt1]);
  await waitFor(() => records(join(w.root, "shell.jsonl"))[0], "the shell pane to start");

  const outside = await w.cli(["stack", "open", "2"]);
  assert.equal(outside.code, 0, outside.stderr);
  assert.match(outside.stdout, new RegExp(`^s2 feat/b: ${w.wt2}$`, "m"));
  assert.match(outside.stdout, new RegExp(`^  cd ${w.wt2}$`, "m"));
  assert.match(outside.stdout, /no shell pane: not running inside a Rex pane/);
  w.fake.clearCalls();
  const noPane = await w.ok(["stack", "open", "--no-pane", "--json"], { cwd: w.wt2, env: w.inRex });
  assert.deepEqual([noPane.mode, noPane.block_id, noPane.cd_command], ["path", null, `cd ${w.wt2}`]);
  assert.deepEqual(w.splits(), []);

  const both = await w.cli(["stack", "open", "2", "--shell", "--json"]);
  assert.equal(both.code, 2);
  assert.match(both.stderr, /--shell and --json cannot be combined/);
  const inline = await w.cli(["stack", "open", "2", "--shell"], { env: w.inRex });
  assert.equal(inline.code, 0, inline.stderr);
  assert.deepEqual(records(join(w.root, "shell.jsonl")).at(-1), { argv: [], cwd: w.wt2 });
  assert.deepEqual(w.splits(), [], "--shell never opens a pane");
});

test("stack diff and open fall back without starting a dormant Rex Server, and a pane notes a needed restack", async (t) => {
  const w = await world(t);
  w.fake.update((world) => {
    world.up = false;
  });
  const diff = await w.ok(["stack", "diff", "2", "--json"], { env: w.inRex });
  assert.deepEqual([diff.mode, diff.fallback_reason], ["fallback", "Rex is not reachable"]);
  const open = await w.ok(["stack", "open", "2", "--json"], { env: w.inRex });
  assert.deepEqual([open.mode, open.fallback_reason], ["path", "Rex is not reachable"]);
  const probes = w.fake.calls().map((call) => call.args.slice(0, 3).join(" "));
  assert.deepEqual(probes, ["api call server.status", "api call server.status"], "only the no-autostart probe ran");
  assert.ok(w.fake.calls().every((call) => call.args.includes("--autostart=false")));

  w.fake.update((world) => {
    world.up = true;
  });
  writeFileSync(join(w.wt1, "one.txt"), "amended\n");
  w.git(w.wt1, "commit", "-q", "-a", "--amend", "-m", "one amended");
  const pane = await w.cli(["stack", "diff", "2"], { env: w.inRex });
  assert.equal(pane.code, 0, pane.stderr);
  assert.match(pane.stdout, /^opened diff of s2 feat\/b against feat\/a in block:/);
  assert.match(pane.stdout, /needs a restack onto feat\/a; showing only this step's own changes/);
});

test("worktree subfolder: stack add and open preserve the linked checkout prefix", async (t) => {
  const w = await world(t);
  const cwd = join(w.wt2, "my app");
  mkdirSync(cwd);
  w.commit(w.wt2, "my app/file");
  const added = await w.ok(["stack", "add", "feat/c", "--json"], { cwd });
  const target = join(added.worktree, "my app");
  assert.equal(added.target_dir, target);
  assert.equal(added.step.worktree, added.worktree);
  const open = ["stack", "open", "3"];
  const path = await w.ok([...open, "--no-pane", "--json"], { cwd });
  assert.deepEqual([path.worktree, path.target_dir, path.cd_command], [added.worktree, target, `cd '${target}'`]);
  const pane = await w.ok([...open, "--json"], { cwd, env: w.inRex });
  assert.equal(pane.target_dir, target);
  assert.equal(flag(w.splits()[0]!.args, "--cwd"), target);
  const inline = await w.cli([...open, "--shell"], { cwd });
  assert.equal(inline.code, 0, inline.stderr);
  assert.equal(records(join(w.root, "shell.jsonl")).at(-1).cwd, target);
  const fallback = await w.ok(["stack", "open", "1", "--no-pane", "--json"], { cwd });
  assert.equal(fallback.target_dir, w.wt1);
  symlinkSync(w.repo, join(w.wt1, "my app"));
  const unsafe = await w.ok(["stack", "open", "1", "--no-pane", "--json"], { cwd });
  assert.equal(unsafe.target_dir, w.wt1);
  assert.equal(unsafe.cd_command, `cd ${w.wt1}`);
});
