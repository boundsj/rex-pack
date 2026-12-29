// The built CLI end to end: `node dist/cli.js` as a child process, with the fake `rex` CLI on PATH
// opening real panes that run the built host (dist/host/main.js), which drives the fake `claude` CLI
// through the real Claude Agent SDK. State is a real SQLite folder, the work folder a real git repo.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type FakeClaudeScript, type FakeClaudeTurn, fakeClaudeCli } from "../helpers/fake-claude-cli.ts";
import { fakeRexCli } from "../helpers/fake-rex-cli.ts";
import { DIST_CLI } from "../helpers/mcp-harness.ts";
import { until as waitUntil } from "../helpers/until.ts";

// biome-ignore lint/suspicious/noExplicitAny: CLI JSON output is asserted field by field.
type Json = any;
type Run = { code: number | null; stdout: string; stderr: string; json: Json };

const report = (text: string): FakeClaudeTurn => ({
  text,
  tool: { name: "Write", input: { file_path: "{report}", content: `${text}\n` } },
});
const bash = (command: string): FakeClaudeTurn => ({ tool: { name: "Bash", input: { command } } });
const ACCOUNT = { email: "worker@example.com", subscriptionType: "max", apiProvider: "firstParty" };
const GIT_ID = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];

// A pane worker that reports Rex status itself: idle at start, then for each prompt it reads the
// brief, writes the report the brief names, and goes idle again.
const PANE_WORKER = `
const { spawnSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const status = (state) => spawnSync("rex", ["fake", "set-status", "-b", process.env.REX_BLOCK], {
  input: JSON.stringify([{ app: "pane-worker", state, updated_at: new Date().toISOString() }]),
});
status("idle");
let buffer = "";
process.stdin.on("data", (chunk) => {
  process.stdout.write(chunk);
  buffer += chunk;
  const brief = /Read (\\S+) and do/.exec(buffer)?.[1];
  if (!brief || !buffer.includes("\\n")) return;
  buffer = "";
  status("working");
  const target = /\\/\\S*\\/result\\.md/.exec(readFileSync(brief, "utf8"))[0];
  writeFileSync(target, "PANE REPORT\\n");
  setTimeout(() => status("idle"), 50);
});
`;

const until = <T>(read: () => T | undefined | Promise<T | undefined>, what: string, ms = 10_000) =>
  waitUntil(read, what, ms);

function parseJson(text: string): Json {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** One isolated rex-pack install: state, config, home, a git repo, a fake Rex, and a parent pane. */
function world(t: TestContext, script: FakeClaudeScript = {}) {
  // A short /tmp root keeps host socket paths inside sun_path on macOS.
  const root = realpathSync(mkdtempSync(join("/tmp", "rpe-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rex = fakeRexCli(t);
  const claude = fakeClaudeCli(t, { account: ACCOUNT, ...script });
  const parent = rex.addSession("parent");
  const [state, home, repo] = ["state", "home", "repo"].map((name) => join(root, name)) as [string, string, string];
  const config = join(root, "config", "config.json");
  for (const dir of [home, repo]) mkdirSync(dir);
  const env = rex.env({
    PATH: `${rex.bin}:${claude.bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    XDG_CONFIG_HOME: join(root, "config"),
    REX_PACK_STATE_DIR: state,
    REX_PACK_CONFIG: config,
    REX_BLOCK: parent.blockId,
  });
  for (const key of Object.keys(env))
    if (/^(ANTHROPIC_|CLAUDE|REX_SESSION|REX_PACK_PARENT|REX_PACK_WORKTREES_DIR$|WT_HOME$)/.test(key)) delete env[key];
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...GIT_ID, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "hello\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");

  const cli = (
    args: string[],
    block = parent.blockId,
    extraEnv: Record<string, string> = {},
    cwd = repo,
  ): Promise<Run> =>
    new Promise((resolve) => {
      const childEnv = { ...env, REX_BLOCK: block, ...extraEnv };
      const child = spawn(process.execPath, [DIST_CLI, ...args], { cwd, env: childEnv });
      let [stdout, stderr] = ["", ""];
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => resolve({ code, stdout, stderr, json: parseJson(stdout) }));
    });
  const writeConfig = (value: Json) => {
    mkdirSync(join(root, "config"), { recursive: true });
    writeFileSync(config, JSON.stringify(value));
  };
  /** A claude variant with its own scripted fake CLI, so jobs in one test can behave differently. */
  const workers: Record<string, { use: string; command: string; transport?: string }> = {};
  const variant = (name: string, turns: FakeClaudeTurn[]) => {
    const fake = fakeClaudeCli(t, { account: ACCOUNT, turns });
    workers[name] = { use: "claude", command: fake.path };
    writeConfig({ workers });
    return fake;
  };
  const paneWorker = (name: string) => {
    const path = join(root, `${name}.cjs`);
    writeFileSync(path, `#!${process.execPath}\n${PANE_WORKER}`, { mode: 0o755 });
    workers[name] = { use: "pi", command: path, transport: "pane" };
    writeConfig({ workers });
  };
  const launch = async (worker: string, ...extra: string[]): Promise<Json> => {
    const run = await cli(["launch", "-w", worker, "-t", "Summarize the repo.", "--trust", ...extra]);
    assert.equal(run.code, 0, run.stderr + run.stdout);
    return run.json;
  };
  const wait = (id: string, ...extra: string[]) => cli(["wait", id, "--timeout", "20s", ...extra]);
  const block = (id: string | null) => (id ? rex.read().blocks[id] : undefined);
  /** The host pid a pane runs, from the fake Rex's supervisor record. */
  const panePid = (id: string): number =>
    JSON.parse(readFileSync(join(rex.dir, "panes", id.replaceAll(":", "_"), "pane.json"), "utf8")).child;
  const statusOf = async (id: string): Promise<string> => (await cli(["status", id])).json.job.status;
  return {
    root,
    rex,
    claude,
    parent,
    state,
    repo,
    config,
    git,
    cli,
    variant,
    paneWorker,
    launch,
    wait,
    block,
    panePid,
    statusOf,
  };
}

test("session splits stack across concurrent CLI calls without adopting the target pane", async (t) => {
  const w = world(t);
  w.paneWorker("p");
  const target = w.rex.addSession("workers");
  const launch = ["launch", "-w", "p", "-t", "x", "--trust", "--session", "workers"];
  const first = await w.cli(launch, "", { REX_SESSION: w.parent.sessionId });
  assert.equal(first.code, 0, first.stderr + first.stdout);
  assert.equal(first.json.worker_parent, target.blockId);
  assert.equal(first.json.parent_identity, null);
  assert.match(first.json.parent_block, /^cli:/);
  const ambiguous = await w.cli([...launch, "--worktree"], target.blockId);
  assert.equal(ambiguous.code, 2);
  assert.match(ambiguous.stderr, /--block/);
  assert.ok(!ambiguous.stderr.includes(target.sessionId));
  assert.equal(w.git("branch", "--list", "rex-pack/*"), "");
  const args = [...launch, "--block", target.blockId];
  const pair = await Promise.all([w.cli(args), w.cli(args)]);
  for (const r of pair) {
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(w.block(r.json.block_id)?.window, target.windowId);
    assert.notEqual(r.json.parent_block, first.json.parent_block);
  }
  const splits = w.rex.calls().filter((c) => c.args[0] === "split");
  assert.equal(splits.length, 3);
  for (const [i, { args, env }] of splits.entries()) {
    assert.deepEqual(args.slice(0, 4), ["split", "-s", target.sessionId, "-b"]);
    if (i < 2) assert.equal(args[4], i ? first.json.block_id : target.blockId);
    else assert.ok(pair.some((r) => r.json.block_id === args[4]));
    assert.equal(args[6], i ? "below" : "right");
    assert.ok(args.includes("--focus=false"));
    assert.deepEqual(env, { REX_SESSION: null, REX_BLOCK: null });
  }
  assert.deepEqual((await w.cli(["ls"], target.blockId)).json, []);
  w.rex.update((world) => {
    for (const r of pair) world.blocks[r.json.block_id]!.window = w.parent.windowId;
  });
  const moved = await w.cli(args);
  assert.equal(moved.code, 0, moved.stderr + moved.stdout);
  assert.equal(w.block(moved.json.block_id)?.window, target.windowId);
  const last = w.rex.calls().findLast((c) => c.args[0] === "split");
  assert.deepEqual(last?.args.slice(4, 7), [first.json.block_id, "--split", "below"]);
  assert.equal((await w.cli(["wait", first.json.id, "--timeout", "20s"], "")).code, 0);
  assert.match((await w.cli(["result", first.json.id], "")).stdout, /PANE REPORT/);
  assert.equal(w.block(target.blockId)?.closed, false);
});

test("missing or stale caller context stops before launch without suggesting a new session", async (t) => {
  const w = world(t);
  w.paneWorker("p");
  for (const parent of ["", "block:00000000-0000-4000-8000-999999999999"]) {
    const result = await w.cli(["launch", "-w", "p", "-t", "x"], parent);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /--session and --block/);
    assert.doesNotMatch(result.stderr, /block:|--new-session/);
  }
  assert.equal(existsSync(join(w.state, "jobs")), false);
});

test("ordinary launches split right of the parent when its only worker moved windows", async (t) => {
  const w = world(t);
  w.paneWorker("p");
  const first = await w.launch("p");
  w.rex.update((world) => {
    world.blocks[first.block_id]!.window = "window:elsewhere";
  });
  const next = await w.launch("p");
  assert.equal(w.block(next.block_id)?.window, w.parent.windowId);
  const last = w.rex.calls().findLast((c) => c.args[0] === "split");
  assert.deepEqual(last?.args.slice(1, 5), ["-b", w.parent.blockId, "--split", "right"]);
});

test("session splits reject invalid, lost and foreign parents without falling back", async (t) => {
  const w = world(t);
  w.paneWorker("p");
  const other = w.rex.addSession("other");
  const run = ["run", "-w", "p", "-t", "x", "--trust", "--worktree"];
  const block = ["--block", w.parent.blockId];
  for (const args of [
    block,
    ["--tab"],
    ["--new-session", ...block],
    ["--session", "parent", ...block, "--tab"],
    ["--session", "other", ...block],
    ["--session", "parent", "--block", "block:abc"],
  ]) {
    const r = await w.cli([...run, ...args]);
    assert.equal(r.code, 2, r.stdout);
  }
  assert.equal(existsSync(join(w.state, "jobs")), false);
  w.rex.update((world) => world.force.push({ prefix: ["split"], code: 3, stdout: "" }));
  const failed = await w.cli(["launch", "-w", "p", "-t", "x", "--session", "other", "--block", other.blockId]);
  assert.equal(failed.code, 11, failed.stderr + failed.stdout);
  assert.equal(failed.json.block_id, null);
  assert.ok(
    !w.rex.calls().some((c) => ["window", "run", "whoami"].includes(c.args[0]!) || c.args.includes("session.create")),
  );
});

test("worker tabs use the exact session, worktree and cwd without inheriting focus or ownership", async (t) => {
  const w = world(t, { turns: [report("tab report")] });
  const target = w.rex.addSession("other session");
  w.paneWorker("panes");
  const args = ["launch", "-w", "claude", "-t", "x", "--session", "other session", "--tab", "--worktree", "--trust"];
  const launched = await w.cli(args, "", { REX_SESSION: w.parent.sessionId });
  assert.equal(launched.code, 0, launched.stderr + launched.stdout);
  const job = launched.json;
  assert.equal(job.parent_identity, null);
  assert.equal(job.worker_session, target.sessionId);
  assert.equal(w.block(job.block_id)?.session, target.sessionId);
  assert.notEqual(w.block(job.block_id)?.window, target.windowId);
  assert.equal(w.block(job.block_id)?.cwd, job.workdir);
  assert.notEqual(job.workdir, w.repo);
  assert.equal((await w.cli(["wait", job.id, "--timeout", "20s"], "")).code, 0);
  assert.match((await w.cli(["result", job.id], "")).stdout, /tab report/);
  assert.equal(w.block(job.block_id)?.closed, true);
  assert.equal((await w.cli(["cleanup", job.id], "")).code, 0);
  assert.equal(existsSync(job.workdir), false);

  const dir = join(w.root, "another folder");
  mkdirSync(dir);
  const run = await w.cli(
    ["run", "-w", "panes", "-t", "x", "--trust", "-d", dir, "--session", target.sessionId, "--tab"],
    w.parent.blockId,
    { REX_SESSION: w.parent.sessionId },
  );
  assert.equal(run.code, 0, run.stderr + run.stdout);
  assert.match(run.stdout, /PANE REPORT/);
  const calls = w.rex.calls();
  const windows = calls.filter((c) => c.args[0] === "window");
  assert.equal(windows.length, 2);
  for (const { args, env } of windows) {
    assert.deepEqual(args.slice(0, 4), ["window", "new", "-s", target.sessionId]);
    assert.ok(args.includes("--focus=false") && args.includes("--json"));
    assert.equal(args.includes("--label"), false);
    assert.deepEqual(env, { REX_SESSION: null, REX_BLOCK: null });
  }
  assert.ok(windows[1]!.args.includes(dir));
  assert.ok(!calls.some((c) => ["split", "run", "whoami"].includes(c.args[0]!) || c.args.includes("session.create")));
  assert.equal(Object.keys(w.rex.read().sessions).length, 2);
  assert.equal(w.rex.read().sessions[target.sessionId]?.active, target.windowId);
  assert.equal(w.block(target.blockId)?.closed, false);
  assert.equal(w.block(w.parent.blockId)?.closed, false);
});

test("worker tabs fail closed before worktree creation or after a session disappears", async (t) => {
  const w = world(t);
  w.paneWorker("p");
  const launch = ["launch", "-w", "p", "-t", "x", "--trust"];
  for (const [block, ...args] of [
    [""],
    ["block:gone"],
    ["", "--session", " "],
    [w.parent.blockId, "--session", "missing"],
    ["", "--session", w.parent.blockId],
    ["", "--session", "parent", "--new-session"],
  ]) {
    const result = await w.cli([...launch, "--worktree", ...args], block);
    assert.equal(result.code, 2, result.stdout);
    assert.match(result.stderr, /session/i);
  }
  const partial = w.parent.sessionId.slice(-6);
  w.rex.update((world) =>
    world.force.push({
      prefix: ["session", "inspect"],
      code: 0,
      stdout: JSON.stringify({ session_id: w.parent.sessionId, label: "parent" }),
    }),
  );
  const suffix = await w.cli([...launch, "--session", partial, "--worktree"]);
  assert.equal(suffix.code, 2);
  assert.match(suffix.stderr, /full session ID/);
  assert.equal(existsSync(join(w.state, "jobs")), false);
  assert.equal(w.git("branch", "--list", "rex-pack/*"), "");
  w.rex.update((world) => world.force.push({ prefix: ["window", "new"], code: 3, stdout: "" }));
  const lost = await w.cli([...launch, "--session", "parent", "--tab"]);
  assert.equal(lost.code, 11);
  assert.match(lost.json.detail, /session .*not found/);
  assert.equal(lost.json.block_id, null);
  w.rex.update((world) =>
    world.force.unshift({
      prefix: ["window", "new"],
      code: 0,
      stdout: JSON.stringify({ block_ids: ["--help"] }),
    }),
  );
  const malformed = await w.cli([...launch, "--session", "parent", "--tab"]);
  assert.equal(malformed.code, 11);
  assert.match(malformed.json.detail, /invalid block ID/);
  assert.equal(malformed.json.block_id, null);
  assert.ok(
    !w.rex.calls().some((c) => ["split", "run", "whoami"].includes(c.args[0]!) || c.args.includes("session.create")),
  );
});

test("explicit new-session and normal parent split remain separate choices", async (t) => {
  const w = world(t);
  w.paneWorker("p");
  const fresh = await w.launch("p", "--new-session");
  assert.equal(fresh.parent_identity, null);
  assert.notEqual(fresh.worker_session, w.parent.sessionId);
  assert.equal(w.block(fresh.block_id)?.session, fresh.worker_session);
  const local = await w.launch("p");
  assert.equal(w.block(local.block_id)?.window, w.parent.windowId);
  assert.equal(Object.keys(w.rex.read().sessions).length, 2);
  assert.equal((await w.cli(["cancel", fresh.id], "")).code, 0);
  assert.equal(w.block(fresh.block_id)?.closed, true);
});

test("config keeps arguments private on creation, replacement and display", async (t) => {
  const w = world(t);
  const args = ["--token", "worker-private", "--verbose"];
  const diffArgs = ["--api-key=stack-private"];
  const first = await w.cli(["config", "set", "fast.args", JSON.stringify(args)]);
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(first.json.config.workers.fast.args, ["--token", "***", "--verbose"]);
  assert.equal(statSync(w.config).mode & 0o777, 0o600);
  chmodSync(w.config, 0o644);
  for (const command of [["set", "stack.diffArgs", JSON.stringify(diffArgs)], [], ["unset", "fast.model"]]) {
    const result = await w.cli(["config", ...command]);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /worker-private|stack-private/);
    assert.deepEqual(result.json.config.workers.fast.args, ["--token", "***", "--verbose"]);
    assert.deepEqual(result.json.config.stack.diffArgs, ["--api-key=***"]);
    assert.equal(statSync(w.config).mode & 0o777, 0o600);
  }
  const bad = await w.cli(["config", "set", "fast.args", "worker-private"]);
  assert.equal(bad.code, 2);
  assert.doesNotMatch(bad.stderr, /worker-private/);
  assert.deepEqual(JSON.parse(readFileSync(w.config, "utf8")), { workers: { fast: { args } }, stack: { diffArgs } });
});

test("workers and config set/unset read and write the config file", async (t) => {
  const w = world(t);
  const listed = await w.cli(["workers"]);
  assert.equal(listed.code, 0, listed.stderr);
  const claude = listed.json.find((entry: Json) => entry.name === "claude");
  assert.equal(claude.installed, true);
  assert.equal(claude.model, "cli-default");

  assert.equal((await w.cli(["config", "set", "claude.model", "claude-opus-5-5"])).code, 0);
  assert.equal((await w.cli(["config", "set", "fast.use", "claude"])).code, 0);
  assert.equal((await w.cli(["config", "set", "fast.args", '["--verbose"]'])).code, 0);
  assert.equal((await w.cli(["config", "set", "retry.usageLimits", "false"])).code, 0);
  assert.equal((await w.cli(["config", "set", "codex.archiveThreads", "false"])).code, 0);
  assert.deepEqual(JSON.parse(readFileSync(w.config, "utf8")), {
    workers: {
      claude: { model: "claude-opus-5-5" },
      fast: { use: "claude", args: ["--verbose"] },
      codex: { archiveThreads: false },
    },
    retry: { usageLimits: false },
  });
  const notBoolean = await w.cli(["config", "set", "codex.archiveThreads", "no"]);
  assert.equal(notBoolean.code, 2);
  assert.match(notBoolean.stderr, /codex\.archiveThreads must be true or false, got "no"/);
  const shown = await w.cli(["config"]);
  assert.equal(shown.code, 0);
  assert.match(shown.stdout, /claude-opus-5-5/);
  assert.match(shown.stdout, new RegExp(w.config.replaceAll("/", "\\/")));

  const after = (await w.cli(["workers"])).json;
  assert.equal(after.find((entry: Json) => entry.name === "claude").model, "claude-opus-5-5");
  assert.equal(after.find((entry: Json) => entry.name === "fast").label, "Claude Code");

  const bad = await w.cli(["config", "set", "claude.colour", "blue"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /unknown field "colour"/);
  assert.equal((await w.cli(["config", "unset", "claude.model"])).code, 0);
  assert.equal((await w.cli(["config", "unset", "fast"])).code, 0);
  assert.equal((await w.cli(["config", "unset", "retry.usageLimits"])).code, 0);
  assert.equal((await w.cli(["config", "unset", "codex.archiveThreads"])).code, 0);
  assert.deepEqual(JSON.parse(readFileSync(w.config, "utf8")), { workers: {} });
});

test("launch, wait, status, result --keep, a follow-up send, and result closing the pane", async (t) => {
  const w = world(t, { turns: [report("first report"), report("second report")] });
  const job = await w.launch("claude");
  assert.match(job.id, /^claude-/);
  assert.equal(job.transport, "host");
  assert.equal(job.workdir, w.repo);
  assert.equal(job.branch, null);
  assert.ok(job.job_dir.startsWith(join(w.state, "jobs")));

  const waited = await w.wait(job.id);
  assert.equal(waited.code, 0, waited.stdout);
  assert.equal(waited.json[0].status, "done");
  const status = await w.cli(["status", job.id]);
  assert.equal(status.json.job.status, "done");
  assert.equal(status.json.job.native_session_id, waited.json[0].native_session_id);
  const events = await w.cli(["status", job.id, "--events"]);
  assert.equal(events.code, 0);
  assert.match(events.stdout, /Host started/);
  assert.match(events.stdout, /first report/);

  const kept = await w.cli(["result", job.id, "--keep"]);
  assert.equal(kept.code, 0, kept.stderr);
  assert.match(kept.stdout, /first report/);
  assert.equal(w.block(job.block_id)?.closed, false);

  const sent = await w.cli(["send", job.id, "now", "the", "follow-up"]);
  assert.equal(sent.code, 0, sent.stderr);
  assert.equal((await w.wait(job.id)).code, 0);
  const prompts = w.claude.received().filter((frame) => frame.type === "user");
  assert.equal(prompts.length, 2);
  assert.match(JSON.stringify(prompts[1]), /now the follow-up/);
  assert.equal(w.claude.launches().filter((l) => l.args.includes("--input-format")).length, 1, "one session");

  const final = await w.cli(["result", job.id]);
  assert.match(final.stdout, /second report/);
  assert.equal(w.block(job.block_id)?.closed, true);
  await until(() => (processGone(w.panePid(job.block_id)) ? true : undefined), "host exit");
});

test("wait exit codes: 11 failed, 12 waiting on a usage limit, 124 still running, and --close", async (t) => {
  const w = world(t);
  w.variant("boom", [{ error: "the tool crashed" }]);
  w.variant("limited", [{ error: "You've hit your limit · resets in 2 hours", errorStatus: 429, echo: true }]);
  w.variant("slow", [{ delayMs: 30_000 }]);
  const [boom, limited, slow] = [await w.launch("boom"), await w.launch("limited"), await w.launch("slow")];

  const failed = await w.wait(boom.id);
  assert.equal(failed.code, 11, failed.stdout);
  assert.equal(failed.json[0].status, "error");
  assert.equal(w.block(boom.block_id)?.closed, false);

  const waiting = await w.wait(limited.id);
  assert.equal(waiting.code, 12, waiting.stdout);
  assert.equal(waiting.json[0].status, "waiting");
  assert.equal(waiting.json[0].failure.class, "usage_limit");
  const resetIn = Date.parse(waiting.json[0].reset_at) - Date.now();
  assert.ok(resetIn > 60 * 60_000 && resetIn <= 2 * 60 * 60_000 + 60_000, waiting.json[0].reset_at);

  const started = Date.now();
  const running = await w.cli(["wait", slow.id, "--timeout", "1s"]);
  assert.equal(running.code, 124, running.stdout);
  assert.equal(running.json[0].status, "running");
  assert.ok(Date.now() - started < 8_000);

  // Several jobs at once: the waiting one ends the wait, reporting the others as they stand.
  const both = await w.cli(["wait", slow.id, limited.id, "--timeout", "20s"]);
  assert.equal(both.code, 12);
  assert.deepEqual(both.json.map((job: Json) => job.status).sort(), ["running", "waiting"]);

  const closed = await w.cli(["wait", boom.id, "--close"]);
  assert.equal(closed.code, 11);
  assert.equal(w.block(boom.block_id)?.closed, true);
  await until(() => (processGone(w.panePid(boom.block_id)) ? true : undefined), "closed host exit");
});

test("approve, deny, and answer refuse with the pane fallback, which resolves requests (wait exits 10)", async (t) => {
  const question = { questions: [{ question: "Which branch?", header: "Branch", options: [{ label: "main" }] }] };
  const w = world(t, {
    turns: [bash("ls"), bash("rm -rf build"), { tool: { name: "AskUserQuestion", input: question } }],
  });
  const job = await w.launch("claude");
  const pending = async (kind: string): Promise<Json> => {
    const blocked = await w.wait(job.id);
    assert.equal(blocked.code, 10, blocked.stdout);
    assert.equal(blocked.json[0].status, "blocked");
    const [request] = blocked.json[0].requests;
    assert.equal(request.kind, kind, JSON.stringify(request));
    assert.equal((await w.cli(["status", job.id])).json.requests[0].id, request.id);
    return request;
  };
  // No provider takes decisions over the host socket: each command names the pane instead.
  const refused = async (args: string[]) => {
    const run = await w.cli(args);
    assert.equal(run.code, 2, run.stdout);
    assert.match(run.stderr, /answer it in the worker pane/);
  };
  const inPane = (line: string) => execFileSync(w.rex.rexBin, ["send", "-b", job.block_id], { input: `${line}\n` });

  const command = await pending("command");
  assert.equal(command.command, "ls");
  await refused(["approve", job.id, command.id]);
  const badPersist = await w.cli(["approve", job.id, command.id, "--persist", "forever"]);
  assert.equal(badPersist.code, 2, badPersist.stdout);
  assert.match(badPersist.stderr, /--persist must be session or always/);
  const wrongPersist = await w.cli(["deny", job.id, command.id, "--persist", "session"]);
  assert.equal(wrongPersist.code, 2, wrongPersist.stdout);
  assert.match(wrongPersist.stderr, /invalid options for deny/);
  inPane("y");
  assert.equal((await w.wait(job.id)).json[0].status, "no_result");

  await w.cli(["send", job.id, "clean up"]);
  const second = await pending("command");
  await refused(["deny", job.id, second.id, "--message", "not that"]);
  inPane("n not that");
  await w.wait(job.id);

  await w.cli(["send", job.id, "ask me"]);
  const asked = await pending("question");
  assert.equal(asked.questions[0].text, "Which branch?");
  await refused(["answer", job.id, asked.id, "main"]);
  const misuse = await w.cli(["answer", job.id, asked.id, "--message", "x"]);
  assert.match(misuse.stderr, /invalid options for answer/);
  inPane("main please");
  await w.wait(job.id);

  const decisions = w.claude.decisions().map((d: Json) => d.decision.response);
  assert.deepEqual(
    decisions.map((d: Json) => d.behavior),
    ["allow", "deny", "allow"],
  );
  assert.equal(decisions[1].message, "not that");
  assert.equal(decisions[2].updatedInput.answers["Which branch?"], "main please");
});

test("send steers a running structured turn", async (t) => {
  const w = world(t, { turns: [{ waitForNextUserMs: 15_000, text: "working" }, report("steered report")] });
  const job = await w.launch("claude");
  await until(async () => ((await w.statusOf(job.id)) === "running" ? true : undefined), "running turn");
  const steered = await w.cli(["send", job.id, "also check the tests"]);
  assert.equal(steered.code, 0, steered.stderr);
  const done = await w.wait(job.id);
  assert.equal(done.code, 0, done.stdout);
  assert.equal(done.json[0].turn, 1, "the steer joined turn 1");
  const prompts = w.claude.received().filter((frame) => frame.type === "user");
  assert.equal(prompts.length, 2);
  assert.match(JSON.stringify(prompts[1]), /also check the tests/);
  assert.match((await w.cli(["result", job.id])).stdout, /steered report/);
});

test("cancel writes the stop record before the pane closes, and the job ends cancelled", async (t) => {
  const w = world(t, { turns: [{ delayMs: 30_000 }] });
  const job = await w.launch("claude");
  await until(async () => ((await w.statusOf(job.id)) === "running" ? true : undefined), "running turn");
  const host = w.panePid(job.block_id);
  const cancelled = await w.cli(["cancel", job.id]);
  assert.equal(cancelled.code, 0, cancelled.stderr);
  assert.equal(cancelled.json.status, "cancelled");

  const stop = JSON.parse(readFileSync(join(w.state, "stops", `${job.id}.json`), "utf8"));
  assert.equal(stop.by, "cli_cancel");
  const closedAt = w.rex.events().find((e) => e.type === "block_closed" && e.block_id === job.block_id)?.at;
  assert.ok(typeof closedAt === "string", "the pane was closed");
  assert.ok(Date.parse(stop.requestedAt) <= Date.parse(closedAt), `${stop.requestedAt} before ${closedAt}`);
  await until(() => (processGone(host) ? true : undefined), "host exit");
  assert.equal(await w.statusOf(job.id), "cancelled");
  assert.equal((await w.wait(job.id)).code, 11);
  assert.ok(existsSync(job.job_dir), "cancel keeps the job folder");
});

test("worktrees: launch --worktree, cleanup --done, unintegrated commits block cleanup, --force", async (t) => {
  const w = world(t, { turns: [report("done")] });
  const clean = await w.launch("claude", "--worktree");
  const dirty = await w.launch("claude", "--worktree");
  for (const job of [clean, dirty]) {
    assert.equal(job.branch, `rex-pack/${job.id}`);
    assert.equal(job.workdir, join(w.state, "worktrees", basename(w.repo), job.id));
    assert.equal(job.origin_dir, w.repo);
    assert.equal(
      execFileSync("git", ["-C", job.workdir, "branch", "--show-current"], { encoding: "utf8" }).trim(),
      job.branch,
    );
  }
  assert.equal((await w.cli(["wait", clean.id, dirty.id, "--timeout", "20s"])).code, 0);
  writeFileSync(join(dirty.workdir, "feature.txt"), "new\n");
  execFileSync("git", ["-C", dirty.workdir, ...GIT_ID, "add", "."]);
  execFileSync("git", ["-C", dirty.workdir, ...GIT_ID, "commit", "-q", "-m", "feature"]);

  const done = await w.cli(["cleanup", "--done"]);
  assert.equal(done.code, 0, done.stderr);
  for (const job of [clean, dirty]) {
    assert.equal(w.block(job.block_id)?.closed, true);
    assert.ok(existsSync(job.workdir), "--done keeps worktrees");
  }

  const refused = await w.cli(["cleanup"]);
  assert.equal(refused.code, 1, refused.stdout);
  const byId = (id: string) => refused.json.find((r: Json) => r.id === id);
  assert.equal(existsSync(clean.workdir), false, JSON.stringify(byId(clean.id)));
  assert.equal(w.git("branch", "--list", clean.branch), "");
  assert.ok(existsSync(dirty.workdir));
  assert.match(JSON.stringify(byId(dirty.id)), /feature\.txt/);

  const forced = await w.cli(["cleanup", dirty.id, "--force"]);
  assert.equal(forced.code, 0, forced.stdout);
  assert.equal(existsSync(dirty.workdir), false);
  assert.equal(w.git("branch", "--list", dirty.branch), "");
  assert.equal(w.git("status", "--porcelain"), "", "the origin checkout is untouched");
});

test("ls lists this pane's jobs and --all every pane's, with a pane-transport worker", async (t) => {
  const w = world(t, { turns: [report("structured")] });
  w.paneWorker("panes");
  const other = w.rex.addSession("other parent");
  const mine = await w.launch("panes");
  assert.equal(mine.transport, "pane");
  const theirs = await w.cli(["launch", "-w", "claude", "-t", "Other task.", "--trust"], other.blockId);
  assert.equal(theirs.code, 0, theirs.stderr);

  const waited = await w.wait(mine.id);
  assert.equal(waited.code, 0, w.rex.screen(mine.block_id));
  assert.equal((await w.cli(["wait", theirs.json.id], other.blockId)).code, 0);
  assert.match((await w.cli(["result", mine.id])).stdout, /PANE REPORT/);
  assert.equal(w.block(mine.block_id)?.closed, true);

  const ids = (run: Run) => run.json.map((job: Json) => job.id).sort();
  assert.deepEqual(ids(await w.cli(["ls"])), [mine.id]);
  assert.deepEqual(ids(await w.cli(["ls"], other.blockId)), [theirs.json.id]);
  assert.deepEqual(ids(await w.cli(["ls", "--all"])), [mine.id, theirs.json.id].sort());
});

test("playbooks lists global and project playbooks and playbook remove deletes the winner", async (t) => {
  const w = world(t);
  const dir = join(w.root, "config", "playbooks");
  mkdirSync(dir, { recursive: true });
  const roles = "roles:\n  review: { worker: claude, effort: high }\n";
  writeFileSync(join(dir, "review.md"), `---\ndescription: global review\n${roles}---\nReview it.\n`);
  writeFileSync(
    join(dir, "repo--review.md"),
    `---\nname: review\nrepo: ${w.repo}\ndescription: project review\n---\nHi.\n`,
  );
  writeFileSync(join(dir, "broken.md"), "---\nroles: [nope\n---\n");

  const listed = await w.cli(["playbooks"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listed.json.dir, dir);
  assert.equal(listed.json.repo, w.repo);
  const entry = (scope: string) => listed.json.playbooks.find((p: Json) => p.name === "review" && p.scope === scope);
  assert.equal(entry("project").wins, true);
  assert.equal(entry("global").wins, false);
  assert.equal(entry("global").roles.review.worker, "claude");
  assert.ok(listed.json.playbooks.find((p: Json) => p.name === "broken").errors.length > 0);

  const removed = await w.cli(["playbook", "remove", "review"]);
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(removed.json.removed.scope, "project");
  assert.equal(existsSync(join(dir, "repo--review.md")), false);
  const global = await w.cli(["playbook", "remove", "review", "--global"]);
  assert.equal(global.json.removed.path, join(dir, "review.md"));
  assert.equal(existsSync(join(dir, "review.md")), false);
  assert.notEqual((await w.cli(["playbook", "remove", "review"])).code, 0);
});

test("prune: dry run, removal with VACUUM, orphan host folders, and a running job kept", async (t) => {
  const w = world(t);
  w.variant("quick", [report("old work")]);
  w.variant("slow", [{ delayMs: 30_000 }]);
  const old = await w.launch("quick");
  const live = await w.launch("slow");
  assert.equal((await w.wait(old.id)).code, 0);
  assert.equal((await w.cli(["result", old.id])).code, 0);
  await until(async () => ((await w.statusOf(live.id)) === "running" ? true : undefined), "running turn");
  const orphan = join(w.state, "hosts", "orphan-job");
  mkdirSync(orphan, { recursive: true });
  writeFileSync(join(orphan, "events.jsonl"), "");
  await sleep(50);

  const dry = await w.cli(["prune", "--older-than", "10ms", "--dry-run"]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.json.dry_run, true);
  assert.deepEqual(
    dry.json.jobs.map((j: Json) => j.id),
    [old.id],
  );
  assert.deepEqual(
    dry.json.orphan_hosts.map((h: Json) => h.id),
    ["orphan-job"],
  );
  assert.equal(dry.json.database, null);
  assert.ok(existsSync(old.job_dir) && existsSync(orphan), "a dry run removes nothing");

  const db = join(w.state, "jobs.sqlite");
  const before = statSync(db).size;
  const pruned = await w.cli(["prune", "--older-than", "10ms"]);
  assert.equal(pruned.code, 0, pruned.stdout);
  assert.deepEqual(
    pruned.json.jobs.map((j: Json) => j.id),
    [old.id],
  );
  assert.equal(pruned.json.database.wal_checkpoint, "done");
  assert.ok(pruned.json.database.after <= pruned.json.database.before, JSON.stringify(pruned.json.database));
  assert.ok(statSync(db).size <= before);
  assert.equal(existsSync(old.job_dir), false);
  assert.equal(existsSync(join(w.state, "hosts", old.id)), false);
  assert.equal(existsSync(orphan), false);
  const kept = pruned.json.kept.find((k: Json) => k.id === live.id);
  assert.ok(kept, JSON.stringify(pruned.json.kept));

  assert.deepEqual(
    (await w.cli(["ls", "--all"])).json.map((job: Json) => job.id),
    [live.id],
  );
  assert.equal(await w.statusOf(live.id), "running");
  assert.ok(existsSync(join(w.state, "hosts", live.id)));
});

test("run launches, waits, prints the report, and closes the pane; --keep leaves it open", async (t) => {
  const w = world(t, { turns: [report("run report")] });
  const workerPanes = () =>
    Object.entries(w.rex.read().blocks)
      .filter(([id, block]) => !block.closed && id !== w.parent.blockId)
      .map(([id]) => id);
  const run = async (...extra: string[]) => {
    const ran = await w.cli(["run", "-w", "claude", "-t", "Summarize the repo.", "--trust", ...extra]);
    assert.equal(ran.code, 0, ran.stderr + ran.stdout);
    const end = ran.stdout.indexOf("\n}\n") + 2;
    assert.match(ran.stdout.slice(end), /run report/);
    return JSON.parse(ran.stdout.slice(0, end));
  };
  const closed = await run();
  assert.equal(closed.status, "done");
  assert.equal(closed.block_id, null);
  assert.deepEqual(workerPanes(), [], "run closed the settled pane");

  const kept = await run("--keep");
  assert.equal(kept.status, "done");
  assert.deepEqual(workerPanes(), [kept.block_id]);
  assert.match((await w.cli(["result", kept.id])).stdout, /run report/);
  assert.deepEqual(workerPanes(), []);
});

async function killForResume(
  w: ReturnType<typeof world>,
  job: Json,
  fake: ReturnType<typeof fakeClaudeCli>,
  name: string,
) {
  // What Claude's own transcript shows of each running turn: the prompt arrived, no reply yet.
  const events = await until(() => {
    const log = readFileSync(join(w.state, "hosts", job.id, "events.jsonl"), "utf8");
    const rows = log
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line));
    return rows.some((e) => e.effectiveModel) && rows.some((e) => e.type === "turn.accepted") ? rows : undefined;
  }, `${name} model and turn recorded`);
  const session = events.findLast((e: Json) => e.nativeSessionId).nativeSessionId;
  const { commandId } = events.find((e: Json) => e.type === "turn.accepted");
  const dir = join(w.root, "home", ".claude", "projects", w.repo.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const message = { role: "user", content: "Summarize the repo." };
  const line = { type: "user", uuid: commandId, parentUuid: null, sessionId: session, cwd: w.repo, message };
  writeFileSync(join(dir, `${session}.jsonl`), `${JSON.stringify({ ...line, timestamp: new Date().toISOString() })}\n`);
  // The replacement provider writes its report straight to the job's result.md.
  const text = `${name} resumed`;
  fake.setScript({
    account: ACCOUNT,
    turns: [
      { text, tool: { name: "Write", input: { file_path: join(job.job_dir, "result.md"), content: `${text}\n` } } },
    ],
  });
  const host = w.panePid(job.block_id);
  process.kill(host, "SIGKILL");
  await until(() => (processGone(host) ? true : undefined), `${name} host killed`);
}

for (const explicit of [true, false]) {
  test(`resume returns a moved worker to its ${explicit ? "explicit" : "ordinary"} parent window`, async (t) => {
    const w = world(t);
    const fake = w.variant("moving", [{ delayMs: 30_000 }]);
    w.paneWorker("p");
    const parent = explicit ? w.rex.addSession("workers") : w.parent;
    const args = explicit ? ["--session", parent.sessionId, "--block", parent.blockId] : [];
    const job = await w.launch("moving", ...args);
    const sibling = explicit ? await w.launch("p", ...args) : null;
    w.rex.update((world) => {
      world.blocks[job.block_id]!.window = "window:elsewhere";
    });
    await killForResume(w, job, fake, "moving");
    assert.equal(w.block(job.block_id)?.closed, false);

    const result = await w.cli(["resume", job.id, "--timeout", "20s"], explicit ? "" : parent.blockId);
    assert.equal(result.code, 0, result.stderr + result.stdout);
    const replacement = result.json;
    assert.equal(replacement.resumed, true);
    assert.equal(w.block(replacement.block_id)?.window, parent.windowId);
    const split = () => w.rex.calls().findLast((c) => c.args[0] === "split")?.args;
    const offset = explicit ? 4 : 2;
    assert.deepEqual(split()?.slice(offset, offset + 3), [
      sibling?.block_id ?? parent.blockId,
      "--split",
      sibling ? "below" : "right",
    ]);
    assert.ok(replacement.opened_at > (sibling ?? job).opened_at);
    assert.equal(w.block(job.block_id)?.closed, true);
    const next = await w.launch("p", ...args);
    assert.deepEqual(split()?.slice(offset, offset + 3), [replacement.block_id, "--split", "below"]);
    const ids = [replacement.id, next.id, ...(sibling ? [sibling.id] : [])];
    const closed = await w.cli(["wait", ...ids, "--close", "--timeout", "20s"], explicit ? "" : parent.blockId);
    assert.equal(closed.code, 0, closed.stderr + closed.stdout);
  });
}

test("pane fallback checks folder trust before starting a worker with saved args", async (t) => {
  const w = world(t);
  const fake = w.variant("custom", []);
  const custom = { use: "claude", command: fake.path, args: ["--verbose"] };
  writeFileSync(w.config, JSON.stringify({ workers: { custom } }));
  const run = await w.cli(["launch", "-w", "custom", "-t", "x", "--trust-hooks"]);
  assert.equal(run.json.transport, "pane");
  assert.equal(run.json.status, "blocked");
  assert.equal(run.json.block_id, null);
  assert.match(run.json.detail, /folder is untrusted/);
});

test("resume trust: a revoked folder decision blocks replacement even with hook approval", async (t) => {
  const w = world(t);
  const fake = w.variant("saved", [{ delayMs: 30_000 }]);
  const settings = join(w.root, "home", ".claude.json");
  writeFileSync(settings, JSON.stringify({ projects: { [w.repo]: { hasTrustDialogAccepted: true } } }));
  const run = await w.cli(["launch", "-w", "saved", "-t", "x", "--trust-hooks"]);
  assert.equal(run.code, 0, run.stderr + run.stdout);
  const job = run.json;
  await killForResume(w, job, fake, "saved");
  writeFileSync(settings, "{}");
  const resumed = await w.cli(["resume", job.id, "--timeout", "20s"]);
  assert.equal(resumed.json.action, "hold", resumed.stdout);
  assert.match(resumed.json.reason, /untrusted/);
  assert.equal(resumed.json.host_epoch, 1);
  assert.equal(resumed.json.held_for_inspection, true);
  assert.equal(w.block(job.block_id)?.closed, false);
});

test("resume trust: only explicit hook approval allows new Claude project hooks", async (t) => {
  const w = world(t);
  const first = w.variant("plain", [{ delayMs: 30_000 }]);
  const second = w.variant("approved", [{ delayMs: 30_000 }]);
  const plain = await w.launch("plain");
  const approved = await w.launch("approved", "--trust-hooks", "--approvals", "ask");
  await killForResume(w, plain, first, "plain");
  await killForResume(w, approved, second, "approved");
  mkdirSync(join(w.repo, ".claude"));
  writeFileSync(join(w.repo, ".claude", "settings.local.json"), JSON.stringify({ hooks: { Stop: [] } }));
  const held = await w.cli(["resume", plain.id, "--timeout", "20s"]);
  assert.equal(held.json.action, "hold", held.stdout);
  assert.match(held.json.reason, /--trust-hooks/);
  assert.equal(held.json.host_epoch, 1);
  const allowed = await w.cli(["resume", approved.id, "--timeout", "20s"]);
  assert.equal(allowed.json.resumed, true, allowed.stdout + allowed.stderr);
  const spec = JSON.parse(readFileSync(join(w.state, "hosts", approved.id, "spec.json"), "utf8"));
  assert.equal(spec.trust.explicitHooks, true);
  assert.equal(spec.approvals, "ask");
});

test("resume and recover take over a host killed mid-turn; resume refuses a cancelled job", async (t) => {
  const w = world(t);
  const fakes = {
    first: w.variant("first", [{ delayMs: 30_000 }]),
    orphan: w.variant("orphan", [{ delayMs: 30_000 }]),
    second: w.variant("second", [{ delayMs: 30_000 }]),
    tab: w.variant("tab", [{ delayMs: 30_000 }]),
  };
  w.variant("third", [{ delayMs: 30_000 }]);
  const target = w.rex.addSession("recovery");
  const tab = await w.launch("tab", "--session", target.sessionId, "--tab");
  const orphan = await w.launch("orphan", "--session", target.sessionId, "--block", target.blockId);
  const [first, second, third] = [
    await w.launch("first", "--session", target.sessionId, "--block", target.blockId),
    await w.launch("second"),
    await w.launch("third"),
  ];
  for (const job of [first, second, third, tab, orphan]) {
    await until(async () => ((await w.statusOf(job.id)) === "running" ? true : undefined), `${job.id} running`);
  }
  for (const [name, job] of [
    ["first", first],
    ["orphan", orphan],
    ["second", second],
    ["tab", tab],
  ] as const) {
    await killForResume(w, job, fakes[name], name);
  }

  const manual = await w.cli(["resume", first.id, "--timeout", "20s"], "");
  assert.equal(manual.code, 0, manual.stderr + manual.stdout);
  assert.equal(manual.json.resumed, true);
  assert.equal(w.block(manual.json.block_id)?.session, target.sessionId);
  assert.equal(w.block(manual.json.block_id)?.window, target.windowId);
  assert.ok(first.opened_at);
  assert.equal(manual.json.opened_at, first.opened_at);
  assert.equal((await w.cli(["status", first.id], "")).json.job.parent_identity, null);
  assert.equal(manual.json.status, "done");
  assert.notEqual(manual.json.block_id, first.block_id, "the replacement host runs in a new pane");
  assert.ok(
    fakes.first.launches().some((l) => l.args.some((arg) => arg.startsWith("--resume"))),
    "the provider session was resumed",
  );
  assert.match((await w.cli(["result", first.id])).stdout, /first resumed/);

  w.rex.update((world) => {
    world.blocks[target.blockId]!.closed = true;
  });
  const restored = await w.cli(["resume", orphan.id, "--timeout", "20s"], "");
  assert.equal(restored.code, 0, restored.stderr + restored.stdout);
  assert.equal(restored.json.resumed, true);
  assert.equal(w.block(restored.json.block_id)?.session, target.sessionId);
  assert.notEqual(w.block(restored.json.block_id)?.window, target.windowId);

  const resumedTab = await w.cli(["resume", tab.id, "--timeout", "20s"], "");
  assert.equal(resumedTab.code, 0, resumedTab.stderr + resumedTab.stdout);
  assert.equal(w.block(resumedTab.json.block_id)?.session, target.sessionId);
  assert.notEqual(w.block(resumedTab.json.block_id)?.window, w.block(tab.block_id)?.window);
  assert.notEqual(w.block(resumedTab.json.block_id)?.window, target.windowId);

  const recovered = await w.cli(["recover"]);
  assert.equal(recovered.code, 0, recovered.stderr);
  const entry = recovered.json.find((e: Json) => e.id === second.id);
  assert.equal(entry?.resumed, true, JSON.stringify(recovered.json));
  assert.equal((await w.wait(second.id)).code, 0);
  assert.match((await w.cli(["result", second.id])).stdout, /second resumed/);

  assert.equal((await w.cli(["cancel", third.id])).code, 0);
  const refused = await w.cli(["resume", third.id]);
  assert.equal(refused.code, 1, refused.stdout);
  assert.equal(refused.json.resumed, false);
  assert.equal(refused.json.status, "cancelled");
  assert.match(refused.stderr, /was not resumed/);
});

test("prune keeps an old done job while its pane is open or its worktree is still recorded", async (t) => {
  const w = world(t, { turns: [report("kept work")] });
  const open = await w.launch("claude");
  const tree = await w.launch("claude", "--worktree");
  assert.equal((await w.cli(["wait", open.id, tree.id, "--timeout", "20s"])).code, 0);
  assert.equal((await w.cli(["cleanup", tree.id, "--done"])).code, 0);
  // The host stops by itself and leaves its pane open, so only the pane holds the job.
  const host = w.panePid(open.block_id);
  process.kill(host, "SIGTERM");
  await until(() => (processGone(host) ? true : undefined), "host exit");
  assert.equal(w.block(open.block_id)?.closed, false);
  assert.equal(w.block(tree.block_id)?.closed, true);
  await sleep(50);

  const pruned = await w.cli(["prune", "--older-than", "10ms"]);
  assert.equal(pruned.code, 0, pruned.stdout);
  assert.deepEqual(pruned.json.jobs, []);
  const reason = (id: string) => pruned.json.kept.find((k: Json) => k.id === id)?.reason;
  assert.match(reason(open.id), /pane \S+ is still open/);
  assert.match(reason(tree.id), /worktree \S+ is still recorded/);
  for (const dir of [open.job_dir, tree.job_dir, tree.workdir]) assert.ok(existsSync(dir), dir);
  assert.equal(await w.statusOf(open.id), "done");
});

test("prune refuses linked state folders, never follows a row out of jobs/, and a dry run creates no state", async (t) => {
  const w = world(t, { turns: [report("old work")] });
  const none = join(w.root, "no-state");
  const dry = await w.cli(["prune", "--older-than", "10ms", "--dry-run"], undefined, { REX_PACK_STATE_DIR: none });
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual(dry.json.jobs, []);
  assert.equal(existsSync(none), false, "a dry run on missing state creates no folder or jobs.sqlite");

  const old = await w.launch("claude");
  assert.equal((await w.wait(old.id)).code, 0);
  assert.equal((await w.cli(["result", old.id])).code, 0);
  const hostDir = join(w.state, "hosts", old.id);
  assert.ok(existsSync(old.job_dir) && existsSync(hostDir));
  await sleep(50);

  // (a) A linked state folder, hosts folder, or stops folder is refused before anything is removed.
  const stateLink = join(w.root, "state-link");
  symlinkSync(w.state, stateLink);
  const linkedState = await w.cli(["prune", "--older-than", "10ms"], undefined, { REX_PACK_STATE_DIR: stateLink });
  assert.notEqual(linkedState.code, 0, linkedState.stdout);
  assert.match(linkedState.stderr, /not a plain folder; nothing was pruned/);
  for (const name of ["hosts", "stops"]) {
    const root = join(w.state, name);
    const real = join(w.root, `${name}-real`);
    if (existsSync(root)) renameSync(root, real);
    else mkdirSync(real);
    const sentinel = join(real, "sentinel");
    writeFileSync(sentinel, "keep\n");
    symlinkSync(real, root);
    const linked = await w.cli(["prune", "--older-than", "10ms"]);
    assert.notEqual(linked.code, 0, linked.stdout);
    assert.match(linked.stderr, new RegExp(`${name} is not a plain folder; nothing was pruned`));
    assert.ok(existsSync(sentinel), `${name}: the link's target is intact`);
    assert.ok(existsSync(old.job_dir), `${name}: the job folder is intact`);
    rmSync(root);
    renameSync(real, root);
  }
  assert.ok(existsSync(hostDir), "the host folder survived every refused prune");
  assert.equal(await w.statusOf(old.id), "done");

  // (b) Rows whose folder leaves jobs/, or whose ID is ".." or holds a separator, never delete outside.
  const outside = join(w.root, "outside-dir");
  const traversed = join(w.root, "outside-trav");
  for (const dir of [outside, traversed]) {
    mkdirSync(dir);
    writeFileSync(join(dir, "precious"), "keep\n");
  }
  const outsideFile = join(w.root, "outside-file");
  writeFileSync(outsideFile, "keep\n");
  const db = new DatabaseSync(join(w.state, "jobs.sqlite"), { timeout: 5000 });
  const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(old.id) as Record<string, string | null>;
  const forge = (id: string, jobDir: string) => {
    const values = { ...row, id, job_dir: jobDir, block_id: null };
    const cols = Object.keys(values);
    db.prepare(`INSERT INTO jobs (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(
      ...Object.values(values),
    );
  };
  const travId = "../../outside-trav";
  forge("escape-dir", outside);
  forge("escape-file", outsideFile);
  forge(travId, join(w.state, "jobs", travId));
  forge("..", join(w.state, "jobs", ".."));
  db.close();
  assert.equal(join(w.state, "jobs", travId), traversed, "the traversal ID's folder resolves outside jobs/");

  const pruned = await w.cli(["prune", "--older-than", "10ms"]);
  assert.equal(pruned.code, 0, pruned.stderr + pruned.stdout);
  assert.deepEqual(
    pruned.json.jobs.map((j: Json) => j.id),
    [old.id],
  );
  assert.equal(existsSync(old.job_dir), false, "the real old job is still pruned");
  const reason = (id: string) => pruned.json.kept.find((k: Json) => k.id === id)?.reason;
  assert.match(reason("escape-dir"), /is not .*jobs/);
  assert.match(reason("escape-file"), /is not .*jobs/);
  assert.match(reason(travId), /not a plain folder name/);
  assert.match(reason(".."), /not a plain folder name/);
  for (const path of [join(outside, "precious"), join(traversed, "precious"), outsideFile, w.state])
    assert.ok(existsSync(path), `${path} is intact`);
  assert.ok(existsSync(join(w.state, "jobs.sqlite")));
});

/** The host's events for a job, without asking the host or touching the row. */
const hostEvents = (w: { state: string }, id: string): Json[] => {
  const path = join(w.state, "hosts", id, "events.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
};
/** Wait for a turn to end in the host's log; nothing reconciles the row meanwhile. */
const turnEnded = (w: { state: string }, id: string, turn = 1) =>
  until(
    () => (hostEvents(w, id).some((e) => e.type === "turn.ended" && e.turn === turn) ? true : undefined),
    `turn ${turn} end`,
  );
/** Read SQLite directly so the observation cannot settle the job being tested. */
function rowOf(w: { state: string }, id: string): Json {
  const db = new DatabaseSync(join(w.state, "jobs.sqlite"), { readOnly: true, timeout: 5000 });
  try {
    return db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
  } finally {
    db.close();
  }
}

test("ls settles a completed worker without closing its pane", async (t) => {
  const w = world(t, { turns: [report("listed")] });
  const job = await w.launch("claude");
  await turnEnded(w, job.id);
  const before = rowOf(w, job.id);
  assert.equal(before.status, "running");
  const [fresh] = (await w.cli(["ls"])).json;
  assert.equal(fresh.status, "done");
  assert.ok(fresh.event_seq > before.event_seq);
  assert.equal(rowOf(w, job.id).event_seq, fresh.event_seq);
  assert.equal(fresh.block_id, job.block_id);
});

test("result without a wait settles a finished structured turn to done and closes its pane", async (t) => {
  const w = world(t, { turns: [report("unwaited report")] });
  const job = await w.launch("claude");
  await turnEnded(w, job.id);
  assert.equal(rowOf(w, job.id).status, "running", "no wait has reconciled the row");

  const read = await w.cli(["result", job.id]);
  assert.equal(read.code, 0, read.stderr);
  assert.match(read.stdout, /unwaited report/);
  const row = rowOf(w, job.id);
  assert.equal(row.status, "done");
  assert.equal(row.block_id, null);
  assert.notEqual(row.finished_at, null);
  assert.notEqual(row.native_session_id, null);
  assert.equal(w.block(job.block_id)?.closed, true);
  await until(() => (processGone(w.panePid(job.block_id)) ? true : undefined), "host exit");
});

test("result --keep without a wait settles the turn, keeps the pane, and a follow-up still works", async (t) => {
  const w = world(t, { turns: [report("kept report"), report("follow-up report")] });
  const job = await w.launch("claude");
  await turnEnded(w, job.id);
  const kept = await w.cli(["result", job.id, "--keep"]);
  assert.equal(kept.code, 0, kept.stderr);
  assert.match(kept.stdout, /kept report/);
  const row = rowOf(w, job.id);
  assert.equal(row.status, "done");
  assert.equal(row.block_id, job.block_id);
  assert.equal(w.block(job.block_id)?.closed, false);
  assert.equal(processGone(w.panePid(job.block_id)), false, "the host stays up for a follow-up");

  const sent = await w.cli(["send", job.id, "one more thing"]);
  assert.equal(sent.code, 0, sent.stderr);
  await turnEnded(w, job.id, 2);
  const final = await w.cli(["result", job.id]);
  assert.equal(final.code, 0, final.stderr);
  assert.match(final.stdout, /follow-up report/);
  assert.equal(rowOf(w, job.id).status, "done");
  assert.equal(w.block(job.block_id)?.closed, true);
});

test("result mid-turn: a running structured turn has no result, and a pane report leaves the row running", async (t) => {
  const w = world(t);
  w.variant("slow", [{ delayMs: 30_000 }]);
  w.paneWorker("panes");
  const slow = await w.launch("slow");
  await until(() => (hostEvents(w, slow.id).some((e) => e.type === "turn.accepted") ? true : undefined), "turn 1");
  const none = await w.cli(["result", slow.id]);
  assert.equal(none.code, 1, none.stdout);
  assert.match(none.stderr, /no result yet for \S+ \(status running\)/);
  assert.equal(rowOf(w, slow.id).status, "running");
  assert.equal(w.block(slow.block_id)?.closed, false);

  const pane = await w.launch("panes");
  await until(() => (existsSync(join(pane.job_dir, "result.md")) ? true : undefined), "the pane report");
  const read = await w.cli(["result", pane.id]);
  assert.equal(read.code, 0, read.stderr);
  assert.match(read.stdout, /PANE REPORT/);
  assert.equal(rowOf(w, pane.id).status, "running");
  assert.equal(w.block(pane.block_id)?.closed, false, "a running row's pane stays open");
});

test("cleanup without a wait keeps a finished turn done and removes its worktree; a running one is cancelled", async (t) => {
  const w = world(t);
  w.variant("quick", [report("cleanup report")]);
  w.variant("slow", [{ delayMs: 30_000 }]);
  const quick = await w.launch("quick", "--worktree");
  const slow = await w.launch("slow");
  await turnEnded(w, quick.id);
  await until(async () => (rowOf(w, slow.id).status === "running" ? true : undefined), "running row");
  assert.equal(rowOf(w, quick.id).status, "running", "no wait has reconciled the row");

  const quickHost = w.panePid(quick.block_id);
  const cleaned = await w.cli(["cleanup", quick.id]);
  assert.equal(cleaned.code, 0, cleaned.stderr + cleaned.stdout);
  assert.equal(w.block(quick.block_id)?.closed, true);
  await until(() => (processGone(quickHost) ? true : undefined), "host exit");
  assert.equal(existsSync(quick.workdir), false);
  const row = rowOf(w, quick.id);
  assert.equal(row.status, "done", "a finished turn is not recorded as cancelled");
  assert.equal(row.block_id, null);

  const stopped = await w.cli(["cleanup", slow.id]);
  assert.equal(stopped.code, 0, stopped.stderr + stopped.stdout);
  assert.equal(w.block(slow.block_id)?.closed, true);
  assert.equal(rowOf(w, slow.id).status, "cancelled");
});

test("result after a pane-typed turn reports and settles turn 1 but leaves the pane to the newer turn", async (t) => {
  const w = world(t, { turns: [report("turn one report"), { delayMs: 30_000 }] });
  const job = await w.launch("claude");
  await turnEnded(w, job.id);
  execFileSync(w.rex.rexBin, ["send", "-b", job.block_id], { input: "keep going\n" });
  await until(
    () =>
      hostEvents(w, job.id).some((e) => e.type === "turn.accepted" && e.turn === 2 && e.by === "pane")
        ? true
        : undefined,
    "the pane-typed turn",
  );

  const read = await w.cli(["result", job.id]);
  assert.equal(read.code, 0, read.stderr);
  assert.match(read.stdout, /turn one report/);
  const row = rowOf(w, job.id);
  assert.equal(row.status, "done");
  assert.equal(row.turn, 1, "result follows the row's own turn, not the pane's");
  assert.equal(row.block_id, job.block_id);
  assert.equal(w.block(job.block_id)?.closed, false, "the newer turn keeps the pane open");
});

test("result on a host killed mid-turn has no result and leaves the row running for resume", async (t) => {
  const w = world(t, { turns: [{ delayMs: 30_000 }] });
  const job = await w.launch("claude");
  await until(() => (hostEvents(w, job.id).some((e) => e.type === "turn.accepted") ? true : undefined), "turn 1");
  const host = w.panePid(job.block_id);
  process.kill(host, "SIGKILL");
  await until(() => (processGone(host) ? true : undefined), "host killed");

  const read = await w.cli(["result", job.id]);
  assert.equal(read.code, 1, read.stdout);
  assert.match(read.stderr, /no result yet/);
  assert.equal(rowOf(w, job.id).status, "running");
});

test("worktree subfolder: -d sets the worker cwd, cleanup owns the whole checkout", async (t) => {
  const w = world(t, { turns: [report("done")] });
  mkdirSync(join(w.repo, "app"));
  writeFileSync(join(w.repo, "app", "AGENTS.md"), "local");
  w.git("add", ".");
  w.git("commit", "-qm", "app");
  const run = await w.cli(["launch", "-w", "claude", "-t", "x", "--worktree", "-d", "app"]);
  assert.equal(run.code, 0, run.stderr + run.stdout);
  const job = run.json;
  const root = join(w.state, "worktrees", basename(w.repo), job.id);
  assert.equal(job.workdir, join(root, "app"));
  assert.equal(w.block(job.block_id)?.cwd, job.workdir);
  assert.equal(job.origin_dir, w.repo);
  assert.equal((await w.wait(job.id)).code, 0);
  rmSync(job.workdir, { recursive: true });
  symlinkSync(w.repo, job.workdir);
  writeFileSync(join(w.rex.bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const listed = await w.cli(["wt", "list", "--json"]);
  assert.ok(listed.json.worktrees.find((wt: Json) => wt.path === root).jobs.some((j: Json) => j.id === job.id));
  const kept = await w.cli(["cleanup", job.id]);
  assert.equal(kept.code, 1, kept.stdout);
  assert.match(kept.stdout, /uncommitted changes/);
  assert.equal((await w.cli(["cleanup", job.id, "--force"])).code, 0);
  assert.equal(existsSync(root), false);
  assert.equal(w.git("status", "--porcelain"), "");
});

test("worktree subfolder: root and nested Claude hooks both require approval", async (t) => {
  const w = world(t);
  mkdirSync(join(w.repo, "app"));
  writeFileSync(join(w.repo, "app", "file"), "");
  for (const layer of ["app", ""]) {
    const dir = join(w.repo, layer, ".claude");
    mkdirSync(dir);
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ hooks: { Stop: [] } }));
    w.git("add", ".");
    w.git("commit", "-qm", "hooks");
    const run = await w.cli(
      ["launch", "-w", "claude", "-t", "x", "--worktree"],
      w.parent.blockId,
      {},
      join(w.repo, "app"),
    );
    assert.equal(run.json.workdir, join(run.json.worktree_root, "app"));
    assert.equal(run.json.status, "blocked", run.stdout);
    assert.match(run.json.detail, /trust-hooks/);
    rmSync(dir, { recursive: true });
  }
});

test("worktree subfolder: missing and symlinked base folders fall back to root", async (t) => {
  const w = world(t, { turns: [report("done")] });
  mkdirSync(join(w.root, "outside", "app"), { recursive: true });
  symlinkSync(join(w.root, "outside"), join(w.repo, "link"));
  w.git("add", ".");
  w.git("commit", "-qm", "link");
  rmSync(join(w.repo, "link"));
  for (const dir of ["link/app", "untracked"]) {
    mkdirSync(join(w.repo, dir), { recursive: true });
    const job = await w.launch("claude", "--worktree", "-d", dir);
    assert.equal(job.workdir, join(w.state, "worktrees", basename(w.repo), job.id));
    assert.equal((await w.wait(job.id)).code, 0);
    assert.equal((await w.cli(["cleanup", job.id])).code, 0);
  }
});

test("worktree subfolder: a linked repository folder cannot redirect worktree creation", async (t) => {
  const w = world(t);
  const trees = join(w.state, "worktrees");
  mkdirSync(trees, { recursive: true });
  symlinkSync(w.repo, join(trees, basename(w.repo)));
  const run = await w.cli(["launch", "-w", "claude", "-t", "x", "--worktree"]);
  assert.notEqual(run.code, 0);
  assert.match(run.stderr + run.stdout, /worktree parent is a symlink/);
  assert.equal(w.git("branch", "--list", "rex-pack/*"), "");
  assert.equal(w.git("status", "--porcelain"), "");
});
