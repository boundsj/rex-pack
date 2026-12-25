// `rex-pack mcp` over stdio as a real child process (the built dist/cli.js) driven by the SDK's real
// Client: the fake `rex` CLI on PATH opens real panes running the built host, which drives the fake
// `claude` CLI through the real Claude Agent SDK. State is a real SQLite folder, the work a real git repo.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema, ProgressNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { INSTRUCTIONS, SKILL_URI } from "../../src/mcp/server.ts";
import { TOOL_NAMES } from "../../src/mcp/tools.ts";
import { Store } from "../../src/store.ts";
import { readLockClaim } from "../../src/sys/locks.ts";
import { type FakeClaudeScript, type FakeClaudeTurn, fakeClaudeCli } from "../helpers/fake-claude-cli.ts";
import { fakeRexCli } from "../helpers/fake-rex-cli.ts";
import { DIST_CLI, REPO } from "../helpers/mcp-harness.ts";
import { until } from "../helpers/until.ts";

// biome-ignore lint/suspicious/noExplicitAny: tool replies are asserted field by field.
type Json = any;
type Reply = { isError?: boolean; content: Array<{ type: string; text?: string }>; structuredContent?: Json };

const ACCOUNT = { email: "worker@example.com", subscriptionType: "max", apiProvider: "firstParty" };
const GIT_ID = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
const SKILL = readFileSync(join(REPO, "skills", "rex-pack", "SKILL.md"), "utf8");
const SECRET = "sk-ant-api03-SECRETSECRETSECRETSECRET0123456789";
const report = (text: string): FakeClaudeTurn => ({
  text,
  tool: { name: "Write", input: { file_path: "{report}", content: `${text}\n` } },
});
const bash = (command: string): FakeClaudeTurn => ({ tool: { name: "Bash", input: { command } } });
const textOf = (r: Reply) => r.content.map((c) => c.text ?? "").join("\n");

/** One isolated install: state, config, home, a git repo, a fake Rex with a parent pane, and fake claude. */
function world(t: TestContext, turns: FakeClaudeTurn[] = [report("first report")], script: FakeClaudeScript = {}) {
  const root = realpathSync(mkdtempSync(join("/tmp", "rpms-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rex = fakeRexCli(t);
  const claude = fakeClaudeCli(t, { account: ACCOUNT, turns, ...script });
  const parent = rex.addSession("parent");
  const [state, home, repo, config] = ["state", "home", "repo", "config"].map((name) => join(root, name)) as [
    string,
    string,
    string,
    string,
  ];
  for (const dir of [home, repo, config]) mkdirSync(dir);
  const env = rex.env({
    PATH: `${rex.bin}:${claude.bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    XDG_CONFIG_HOME: config,
    REX_PACK_STATE_DIR: state,
    REX_PACK_CONFIG: join(config, "config.json"),
    REX_BLOCK: parent.blockId,
  });
  for (const key of Object.keys(env))
    if (/^(ANTHROPIC_|CLAUDE|REX_SESSION|REX_PACK_PARENT|REX_PACK_WORKTREES_DIR$|WT_HOME$)/.test(key)) delete env[key];
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...GIT_ID, ...args]).toString();
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "hello\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const writeConfig = (value: Json) => writeFileSync(join(config, "config.json"), JSON.stringify(value));
  /** A claude worker with its own scripted fake CLI, so jobs in one test can behave differently. */
  const workers: Record<string, Json> = {};
  const variant = (name: string, turns: FakeClaudeTurn[]) => {
    const fake = fakeClaudeCli(t, { account: ACCOUNT, turns });
    workers[name] = { use: "claude", command: fake.path };
    writeConfig({ workers });
    return fake;
  };
  /** The host pid a pane runs, from the fake Rex's supervisor record. */
  const panePid = (block: string): number =>
    JSON.parse(readFileSync(join(rex.dir, "panes", block.replaceAll(":", "_"), "pane.json"), "utf8")).child;
  /** A server entry calling runMcpServer(deps) from the built dist, for deps the CLI can't set. */
  const serverScript = (deps: string) => {
    const path = join(root, `server-${Math.random().toString(36).slice(2)}.mjs`);
    const index = pathToFileURL(join(REPO, "dist", "mcp", "index.js")).href;
    const body = `import { runMcpServer } from ${JSON.stringify(index)};\nprocess.exitCode = await runMcpServer(${deps});\n`;
    writeFileSync(path, body);
    return [path];
  };

  /** Connect a real SDK client to `node dist/cli.js mcp` (or `args`), optionally advertising roots. */
  const connect = async (
    o: { env?: NodeJS.ProcessEnv; roots?: () => string[]; args?: string[]; cwd?: string; progress?: boolean } = {},
  ) => {
    const childEnv = Object.fromEntries(Object.entries(o.env ?? env).filter(([, v]) => v !== undefined)) as Record<
      string,
      string
    >;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: o.args ?? [DIST_CLI, "mcp"],
      cwd: o.cwd ?? repo,
      env: childEnv,
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    const client = new Client({ name: "stdio-e2e", version: "0" }, { capabilities: o.roots ? { roots: {} } : {} });
    let rootsAsked = 0;
    if (o.roots) {
      const roots = o.roots;
      client.setRequestHandler(ListRootsRequestSchema, () => {
        rootsAsked++;
        return { roots: roots().map((dir) => ({ uri: pathToFileURL(dir).href })) };
      });
    }
    await client.connect(transport);
    const child = (transport as unknown as { _process: ChildProcess })._process;
    const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) await client.close();
    });
    const call = async (name: string, args: Json = {}, opts: Json = {}) =>
      (await client.callTool({ name, arguments: args }, undefined, opts)) as Reply;
    const ok = async (name: string, args: Json = {}) => {
      const r = await call(name, args);
      assert.notEqual(r.isError, true, `${name}: ${textOf(r)}\n${stderr}`);
      return r.structuredContent;
    };
    /** With o.progress, every progress notification, by a handler that replaces the SDK's per-request one. */
    const progress: Json[] = [];
    if (o.progress) client.setNotificationHandler(ProgressNotificationSchema, (n) => void progress.push(n.params));
    const statusOf = async (id: string): Promise<string> => (await ok("status", { job: id })).job.status;
    return { client, child, exited, call, ok, progress, statusOf, stderr: () => stderr, rootsAsked: () => rootsAsked };
  };
  const ws = { root, rex, claude, parent, state, home, repo, config, env, git, writeConfig, variant, panePid };
  return { ...ws, serverScript, connect };
}

test("without a Rex-confirmed REX_BLOCK the server is empty, and with no REX_BLOCK rex never runs", async (t) => {
  const w = world(t);
  const { REX_BLOCK: _, ...noBlock } = w.env;
  const bare = await w.connect({ env: noBlock });
  assert.equal(bare.client.getServerCapabilities()?.tools, undefined);
  assert.equal(bare.client.getServerCapabilities()?.resources, undefined);
  assert.equal(bare.client.getInstructions(), undefined);
  await assert.rejects(bare.client.listTools(), /Method not found/);
  assert.deepEqual(w.rex.calls(), [], "no pane to check: rex was never run");

  const gone = await w.connect({ env: { ...w.env, REX_BLOCK: "block:00000000-0000-4000-8000-999999999999" } });
  assert.equal(gone.client.getServerCapabilities()?.tools, undefined);
  assert.ok(w.rex.calls().some((c) => c.args.includes("--autostart=false") && c.args.includes("inspect")));
});

test("a confirmed pane gets every tool, and the skill resource and help are byte-identical to SKILL.md", async (t) => {
  const w = world(t);
  const s = await w.connect();
  assert.equal(s.client.getInstructions(), INSTRUCTIONS);
  const { tools } = await s.client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [...TOOL_NAMES].sort());
  assert.equal(tools.length, TOOL_NAMES.length);
  for (const tool of tools) assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} is strict`);
  assert.equal(tools.find((tool) => tool.name === "help")?.annotations?.readOnlyHint, true);
  assert.deepEqual(
    tools
      .filter((tool) => "session" in (tool.inputSchema.properties ?? {}))
      .map((tool) => tool.name)
      .sort(),
    ["launch", "run"],
  );

  const resource = await s.client.readResource({ uri: SKILL_URI });
  assert.equal((resource.contents[0] as { text: string }).text, SKILL);
  const help = await s.call("help");
  assert.equal(textOf(help), SKILL);
  assert.deepEqual(help.structuredContent, { uri: SKILL_URI, mimeType: "text/markdown", text: SKILL });

  const refused = await s.call("ls", { al: true });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /al/);
});

test("stdio worker splits stay owned by the calling pane across sessions", async (t) => {
  const w = world(t);
  const target = w.rex.addSession("workers");
  const s = await w.connect({ env: { ...w.env, REX_SESSION: w.parent.sessionId } });
  const { job, session_id } = await s.ok("launch", {
    worker: "claude",
    task: "x",
    session: "workers",
    block: target.blockId,
    trust: true,
  });
  assert.equal(session_id, target.sessionId);
  assert.equal(w.rex.read().blocks[job.block_id]?.window, target.windowId);
  assert.deepEqual(
    (await s.ok("ls")).jobs.map((j: Json) => j.id),
    [job.id],
  );
  assert.equal(job.parent_block, w.parent.blockId);
  assert.equal(job.parent_identity, w.parent.sessionId);
  assert.equal((await s.ok("wait", { jobs: [job.id], timeout: "20s" })).outcome, "done");
  assert.match((await s.ok("result", { job: job.id, keep: true })).text, /first report/);
  const local = await s.ok("launch", { worker: "claude", task: "local", trust: true });
  assert.equal(w.rex.read().blocks[local.job.block_id]?.window, w.parent.windowId);
  await s.ok("cleanup");
  assert.equal(w.rex.read().blocks[job.block_id]?.closed, true);
  assert.equal(w.rex.read().blocks[target.blockId]?.closed, false);
});

test("launch, wait, status, result, and cleanup run a real host end to end; replies are redacted", async (t) => {
  const w = world(t, [report(`done; the key was ${SECRET}`)]);
  const s = await w.connect();
  const launched = await s.ok("launch", { worker: "claude", task: "Summarize the repo.", trust: true });
  const job = launched.job;
  assert.match(job.id, /^claude-/);
  assert.equal(job.workdir, w.repo, "no roots: the parent's own folder");
  assert.equal(launched.session_id, undefined, "stdio replies carry no session fields");

  const waited = await s.ok("wait", { jobs: [job.id], timeout: "20s" });
  assert.equal(waited.outcome, "done");
  assert.equal(waited.jobs[0].status, "done");

  const status = await s.ok("status", { job: job.id });
  assert.equal(status.job.status, "done");
  const allowed = ["alive", "unreachable", "outcome"];
  assert.deepEqual(
    Object.keys(status.pane ?? {}).filter((k) => !allowed.includes(k)),
    [],
    "only public pane fields",
  );
  const events = await s.call("status", { job: job.id, events: true });
  assert.match(textOf(events), /Host started/);
  assert.doesNotMatch(textOf(events), /SECRETSECRET/);

  const result = await s.call("result", { job: job.id });
  assert.notEqual(result.isError, true, textOf(result));
  assert.match(textOf(result), /done; the key was/);
  assert.doesNotMatch(JSON.stringify(result), /SECRETSECRET/, "content and structuredContent are redacted");
  const onDisk = readFileSync(join(job.job_dir, "result.md"), "utf8");
  assert.match(onDisk, /SECRETSECRET/, "the report on disk is untouched");
  assert.equal(w.rex.read().blocks[job.block_id]?.closed, true, "result closed the settled pane");

  const cleaned = await s.ok("cleanup", { jobs: [job.id] });
  assert.equal(cleaned.incomplete, false);
  const listed = await s.ok("ls");
  assert.deepEqual(
    listed.jobs.map((j: Json) => j.id),
    [job.id],
  );
});

test("run sends progress heartbeats while it waits, then returns the report and closes the pane", async (t) => {
  const w = world(t, [{ ...report("slow report"), delayMs: 1_200 }]);
  const s = await w.connect({ args: w.serverScript("{ progressIntervalMs: 150 }") });
  const progress: Json[] = [];
  const r = await s.call(
    "run",
    { worker: "claude", task: "Summarize the repo.", trust: true, timeout: "20s" },
    { onprogress: (p: Json) => progress.push(p), resetTimeoutOnProgress: true },
  );
  assert.notEqual(r.isError, true, textOf(r));
  assert.equal(r.structuredContent.outcome, "done");
  assert.match(r.structuredContent.result, /slow report/);
  assert.equal(r.structuredContent.job.block_id, null, "run closed the settled pane");
  assert.ok(progress.length >= 2, `heartbeats: ${JSON.stringify(progress)}`);
  assert.match(progress[0].message, /^running claude \(\d+s\)$/);
  assert.deepEqual(
    progress.map((p) => p.progress),
    progress.map((_, i) => i + 1),
  );
});

test("roots/list picks the launch folder, but only the parent's own folder gets the parent-folder trust", async (t) => {
  const w = world(t);
  const main = join(w.root, "main");
  mkdirSync(main);
  w.git(main, "init", "-q", "-b", "main");
  w.git(main, "commit", "-q", "--allow-empty", "-m", "init");
  const tree = join(w.root, "tree");
  w.git(main, "worktree", "add", "-q", "-b", "side", tree);
  // Muse trusts the main checkout only; rex-pack extends that to the parent's own linked worktree.
  mkdirSync(join(w.config, "muse"));
  writeFileSync(
    join(w.config, "muse", "trust.json"),
    JSON.stringify({ projects: { [main]: { decision: "trusted" } } }),
  );
  const muse = join(w.root, "fake-muse");
  writeFileSync(muse, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  w.writeConfig({ workers: { m: { use: "muse", command: muse } } });

  const elsewhere = await w.connect({ cwd: w.repo, roots: () => [join(w.root, "missing"), tree] });
  const fromRoot = await elsewhere.ok("launch", { worker: "m", task: "x" });
  assert.equal(fromRoot.job.workdir, tree, "the first usable root");
  assert.equal(fromRoot.job.status, "blocked", "a root is not the parent's folder: no trust exception");
  assert.match(fromRoot.job.detail ?? fromRoot.launch_error ?? "", /folder is untrusted/);
  assert.ok(elsewhere.rootsAsked() >= 1);

  const inParent = await w.connect({ cwd: tree, roots: () => [tree] });
  const own = await inParent.ok("launch", { worker: "m", task: "x" });
  assert.equal(own.job.workdir, tree);
  assert.doesNotMatch(JSON.stringify(own), /folder is untrusted/, "the parent's own worktree is trusted");
  const absolute = await inParent.ok("workers", { dir: w.repo });
  assert.ok(absolute.workers.some((entry: Json) => entry.name === "m"));
});

test("a Rex error after the split still returns the durable job, and never echoes Rex's reply", async (t) => {
  const w = world(t);
  const worker = join(w.root, "pane-worker.cjs");
  writeFileSync(worker, `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  w.writeConfig({ workers: { p: { use: "pi", command: worker, transport: "pane" } } });
  const s = await w.connect();
  w.rex.update((world) => {
    world.force.push({ prefix: ["block", "call"], code: 0, stdout: "OpaqueMarkStdio not json\n" });
  });
  const r = await s.call("launch", { worker: "p", task: "x", trust: true });
  assert.notEqual(r.isError, true, textOf(r));
  assert.equal(typeof r.structuredContent.job.id, "string", "the receipt survives");
  assert.match(r.structuredContent.launch_error, /malformed/);
  assert.ok(r.structuredContent.job.block_id, "the opened pane is recorded");
  assert.doesNotMatch(JSON.stringify(r), /OpaqueMark/);
  const status = await s.call("status", { job: r.structuredContent.job.id });
  assert.doesNotMatch(JSON.stringify(status), /OpaqueMark/);
});

/** A `rex` wrapper whose `split` takes `ms`, ahead of the fake Rex on PATH. */
function slowSplit(w: ReturnType<typeof world>, ms: number): NodeJS.ProcessEnv {
  const bin = join(w.root, "slow-bin");
  mkdirSync(bin);
  const marker = join(w.root, "split-started");
  const body = `#!/bin/sh\nif [ "$1" = split ]; then : > '${marker}'; sleep ${ms / 1000}; fi\nexec '${w.rex.rexBin}' "$@"\n`;
  writeFileSync(join(bin, "rex"), body, { mode: 0o755 });
  return { ...w.env, PATH: `${bin}:${w.env.PATH}` };
}

for (const how of ["stdin EOF", "SIGTERM"] as const) {
  test(`${how} during a slow split finishes the launch, releases layout.lock, and exits 0`, async (t) => {
    const w = world(t, [{ delayMs: 30_000 }]);
    const s = await w.connect({ env: slowSplit(w, 2_500) });
    const launched = s.call("launch", { worker: "claude", task: "x", trust: true }).catch((error: Error) => error);
    await until(() => (existsSync(join(w.root, "split-started")) ? true : undefined), "the split to start");
    assert.notEqual(readLockClaim(join(w.state, "layout.lock")), null, "the launch holds the layout lock");
    const started = Date.now();
    if (how === "SIGTERM") s.child.kill("SIGTERM");
    else s.child.stdin?.end();
    const [code, signal] = await s.exited;
    assert.deepEqual({ code, signal }, { code: 0, signal: null }, s.stderr());
    assert.ok(Date.now() - started < 10_000);
    if (how === "SIGTERM") {
      const reply = (await launched) as Reply;
      assert.ok(reply.structuredContent?.job?.block_id, `the launch replied with its job: ${JSON.stringify(reply)}`);
    }
    assert.equal(readLockClaim(join(w.state, "layout.lock")), null, "layout.lock was released");
    const store = Store.readOnly(join(w.state, "jobs.sqlite"));
    const rows = store.list();
    store.close();
    assert.equal(rows.length, 1);
    assert.match(rows[0]?.block_id ?? "", /^block:/, "the opened pane is recorded");
    assert.notEqual(rows[0]?.status, "launching");
  });
}

test("send steers a running turn (steered: true), then starts a follow-up turn on the idle worker", async (t) => {
  const w = world(t, [{ delayMs: 1_500, text: "working" }, report("steered report"), report("follow-up report")]);
  const s = await w.connect();
  const job = (await s.ok("launch", { worker: "claude", task: "Summarize the repo.", trust: true })).job;
  await until(async () => ((await s.statusOf(job.id)) === "running" ? true : undefined), "the running turn");
  const steered = await s.ok("send", { job: job.id, text: "also check the tests" });
  assert.equal(steered.steered, true);
  assert.equal(steered.job.id, job.id);
  const done = await s.ok("wait", { jobs: [job.id], timeout: "20s" });
  assert.equal(done.outcome, "done");
  assert.equal(done.jobs[0].turn, 1, "the steer joined turn 1");
  assert.match(textOf(await s.call("result", { job: job.id, keep: true })), /steered report/);

  const followUp = await s.ok("send", { job: job.id, text: "now the docs" });
  assert.equal(followUp.steered, undefined, "an idle worker gets a new turn, not a steer");
  const next = await s.ok("wait", { jobs: [job.id], timeout: "20s" });
  assert.equal(next.outcome, "done");
  assert.equal(next.jobs[0].turn, 2);
  assert.match(textOf(await s.call("result", { job: job.id })), /follow-up report/);
  const prompts = w.claude.received().filter((frame) => frame.type === "user");
  assert.equal(prompts.length, 3);
  assert.match(JSON.stringify(prompts[1]), /also check the tests/);
  assert.match(JSON.stringify(prompts[2]), /now the docs/);
  assert.equal((await s.call("send", { job: "missing-id", text: "x" })).isError, true);
});

test("resume (heartbeats with progressToken 0) and recover take over hosts killed mid-turn", async (t) => {
  const w = world(t);
  const fakes = {
    first: w.variant("first", [{ delayMs: 30_000 }]),
    second: w.variant("second", [{ delayMs: 30_000 }]),
  };
  const s = await w.connect({ args: w.serverScript("{ progressIntervalMs: 150 }"), progress: true });
  assert.deepEqual(await s.ok("recover"), { entries: [] }, "nothing to recover yet");
  const launch = async (worker: string) =>
    (await s.ok("launch", { worker, task: "Summarize the repo.", trust: true })).job;
  const [first, second] = [await launch("first"), await launch("second")];
  for (const job of [first, second])
    await until(async () => ((await s.statusOf(job.id)) === "running" ? true : undefined), `${job.id} running`);
  // What Claude's own transcript shows of each running turn: the prompt arrived, no reply yet.
  const transcribe = (job: Json) => {
    const log = readFileSync(join(w.state, "hosts", job.id, "events.jsonl"), "utf8");
    const events = log
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const session = events.findLast((e: Json) => e.nativeSessionId).nativeSessionId;
    const { commandId } = events.find((e: Json) => e.type === "turn.accepted");
    const dir = join(w.home, ".claude", "projects", w.repo.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(dir, { recursive: true });
    const message = { role: "user", content: "Summarize the repo." };
    const line = { type: "user", uuid: commandId, parentUuid: null, sessionId: session, cwd: w.repo, message };
    writeFileSync(
      join(dir, `${session}.jsonl`),
      `${JSON.stringify({ ...line, timestamp: new Date().toISOString() })}\n`,
    );
  };
  for (const [name, job] of [
    ["first", first],
    ["second", second],
  ] as const) {
    // The replacement provider takes a moment, then writes its report straight to the job's result.md.
    const write = { name: "Write", input: { file_path: join(job.job_dir, "result.md"), content: `${name} resumed\n` } };
    fakes[name].setScript({ account: ACCOUNT, turns: [{ text: `${name} resumed`, tool: write, delayMs: 800 }] });
    transcribe(job);
    const host = w.panePid(job.block_id);
    process.kill(host, "SIGKILL");
    await until(() => (w.rex.exit(job.block_id) ? true : undefined), `${name} host killed`);
  }

  const r = (await s.client.callTool({
    name: "resume",
    arguments: { job: first.id, timeout: "20s" },
    _meta: { progressToken: 0 },
  })) as Reply;
  assert.notEqual(r.isError, true, textOf(r));
  const resumed = r.structuredContent;
  assert.deepEqual([resumed.outcome, resumed.action, resumed.resumed], ["done", "resume", true]);
  assert.notEqual(resumed.job.block_id, first.block_id, "the replacement host runs in a new pane");
  assert.ok(s.progress.length >= 2, `heartbeats: ${JSON.stringify(s.progress)}`);
  for (const p of s.progress) {
    assert.equal(p.progressToken, 0, "a falsy progress token still gets heartbeats");
    assert.match(p.message, new RegExp(`^resuming ${first.id} \\(\\d+s\\)$`));
  }
  assert.ok(fakes.first.launches().some((l) => l.args.some((arg) => arg.startsWith("--resume"))));
  assert.match(textOf(await s.call("result", { job: first.id })), /first resumed/);

  const recovered = await s.ok("recover");
  const entry = recovered.entries.find((e: Json) => e.id === second.id);
  assert.equal(entry?.resumed, true, JSON.stringify(recovered));
  assert.equal(
    recovered.entries.some((e: Json) => e.id === first.id),
    false,
    "the finished job is left alone",
  );
  assert.equal((await s.ok("wait", { jobs: [second.id], timeout: "20s" })).outcome, "done");
  assert.match(textOf(await s.call("result", { job: second.id })), /second resumed/);
});

test("approve, deny, and answer refuse with the pane fallback and leave each request pending", async (t) => {
  const w = world(t, [bash("ls")]);
  const question = { questions: [{ question: "Which branch?", header: "Branch", options: [{ label: "main" }] }] };
  const fakes = [
    w.variant("claude", [bash("ls")]),
    w.variant("asker", [{ tool: { name: "AskUserQuestion", input: question } }]),
  ];
  const s = await w.connect();
  const blockedOn = async (worker: string, kind: string) => {
    const job = (await s.ok("launch", { worker, task: "Summarize the repo.", trust: true })).job;
    const waited = await s.ok("wait", { jobs: [job.id], timeout: "20s" });
    assert.equal(waited.outcome, "blocked", JSON.stringify(waited));
    const [request] = waited.jobs[0].requests;
    assert.equal(request.kind, kind, JSON.stringify(request));
    return { job, request };
  };
  const stillPending = async (id: string, request: string) => {
    const status = await s.ok("status", { job: id });
    assert.equal(status.job.status, "blocked");
    assert.deepEqual(
      status.requests.map((r: Json) => r.id),
      [request],
    );
  };
  const refused = (r: Reply, secret?: string) => {
    assert.equal(r.isError, true);
    assert.match(textOf(r), /answer it in the worker pane/);
    if (secret) assert.doesNotMatch(JSON.stringify(r), new RegExp(secret));
  };

  const command = await blockedOn("claude", "command");
  const ids = { job: command.job.id, request: command.request.id };
  refused(await s.call("approve", { ...ids, seq: command.request.seq }));
  refused(await s.call("deny", { ...ids, message: "private denial" }), "private denial");
  await stillPending(command.job.id, command.request.id);

  const asked = await blockedOn("asker", "question");
  const q = { job: asked.job.id, request: asked.request.id };
  refused(await s.call("answer", { ...q, text: "private answer" }), "private answer");
  await stillPending(asked.job.id, asked.request.id);
  // The strict schema refuses before any handler runs: no pane fallback, nothing echoed.
  for (const [args, message] of [
    [{ ...q }, /exactly one of text or answers/],
    [{ ...q, text: "private answer", answers: { q1: "private answer" } }, /exactly one of text or answers/],
    [{ ...q, answers: {} }, /at least one question ID/],
  ] as const) {
    const r = await s.call("answer", args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(textOf(r), message);
    assert.doesNotMatch(textOf(r), /worker pane|private answer/);
  }
  await stillPending(asked.job.id, asked.request.id);
  for (const fake of fakes) assert.deepEqual(fake.decisions(), [], "no decision reached a provider");
});

test("cancel writes the stop record and closes the pane; the job ends cancelled", async (t) => {
  const w = world(t, [{ delayMs: 30_000 }]);
  const s = await w.connect();
  const job = (await s.ok("launch", { worker: "claude", task: "Take your time.", trust: true })).job;
  await until(async () => ((await s.statusOf(job.id)) === "running" ? true : undefined), "the running turn");
  const cancelled = await s.ok("cancel", { job: job.id });
  assert.equal(cancelled.job.status, "cancelled");
  const stop = JSON.parse(readFileSync(join(w.state, "stops", `${job.id}.json`), "utf8"));
  assert.equal(typeof stop.requestedAt, "string");
  assert.equal(w.rex.read().blocks[job.block_id]?.closed, true, "the pane was closed");
  await until(() => (w.rex.exit(job.block_id) ? true : undefined), "the host to exit");
  assert.equal((await s.ok("wait", { jobs: [job.id], timeout: "5s" })).outcome, "failed");
  assert.equal(await s.statusOf(job.id), "cancelled");
  assert.ok(existsSync(job.job_dir), "cancel keeps the job folder");
  assert.equal((await s.call("cancel", { job: "missing-id" })).isError, true);
});

test("config get, set, and unset; credential args masked in both forms but kept on disk; bad input refused", async (t) => {
  const w = world(t);
  const path = join(w.config, "config.json");
  const s = await w.connect();
  assert.deepEqual(await s.ok("config"), { path, config: {} });
  const set = await s.ok("config", { action: "set", key: "claude.model", value: "opus" });
  assert.deepEqual(set.config, { workers: { claude: { model: "opus" } } });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), set.config);

  for (const [args, message] of [
    [{ action: "set", key: "claude.args", value: "not json" }, /args must be a valid JSON array of strings/],
    [{ action: "set", key: "claude.args", value: '[1, "x"]' }, /args must be a valid JSON array of strings/],
    [{ action: "set", key: "claude.model" }, /set needs a value/],
    [{ action: "get", key: "claude.model" }, /get takes no key or value/],
    [{ action: "unset", key: "claude.model", value: "x" }, /unset takes no value/],
  ] as const) {
    const r = await s.call("config", args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(textOf(r), message);
  }
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), set.config, "no refused call wrote the config");

  const args = ["--api-key", "hunter2-private", `--token=${SECRET}`, "-c", "model_verbosity=low"];
  const saved = await s.call("config", { action: "set", key: "claude.args", value: JSON.stringify(args) });
  assert.notEqual(saved.isError, true, textOf(saved));
  const shown = await s.call("config");
  for (const r of [saved, shown]) {
    assert.doesNotMatch(JSON.stringify(r), /hunter2-private|SECRETSECRET/, "content and structuredContent are masked");
    assert.deepEqual(r.structuredContent.config.workers.claude.args, [
      "--api-key",
      "***",
      "--token=***",
      "-c",
      "model_verbosity=low",
    ]);
    assert.deepEqual(JSON.parse(textOf(r)), r.structuredContent);
  }
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).workers.claude.args, args, "the file keeps the real args");

  const unset = await s.ok("config", { action: "unset", key: "claude.model" });
  assert.equal(unset.config.workers.claude.model, undefined);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).workers.claude.model, undefined);

  // Node's JSON errors quote the rejected input; ConfigReadError names only the file.
  writeFileSync(path, `{"workers": ${SECRET}}`);
  for (const tool of ["config", "workers", "ls"]) {
    const r = await s.call(tool);
    assert.equal(r.isError, true, tool);
    assert.match(textOf(r), /invalid rex-pack config/);
    assert.ok(textOf(r).includes(path), tool);
    assert.doesNotMatch(JSON.stringify(r), /SECRETSECRET|sk-ant/, `${tool} echoed the file`);
  }
});

test("playbooks lists and removes the winner; list refuses name or global, remove needs a name", async (t) => {
  const w = world(t);
  const dir = join(w.config, "playbooks");
  mkdirSync(dir);
  const roles = "roles:\n  review: { worker: claude, effort: high }\n";
  writeFileSync(join(dir, "review.md"), `---\ndescription: global review\n${roles}---\nReview it.\n`);
  writeFileSync(join(dir, "repo--review.md"), `---\nname: review\nrepo: ${w.repo}\ndescription: project\n---\nHi.\n`);
  const s = await w.connect();
  for (const args of [
    { name: "review" },
    { global: true },
    { action: "list", name: "review" },
    { action: "list", global: false },
    { action: "remove" },
    { action: "remove", name: "" },
    { action: "remove", global: true },
    { action: "show" },
  ]) {
    assert.equal((await s.call("playbooks", args)).isError, true, JSON.stringify(args));
  }
  assert.ok(existsSync(join(dir, "review.md")) && existsSync(join(dir, "repo--review.md")), "nothing was removed");

  const listed = await s.ok("playbooks");
  assert.equal(listed.dir, dir);
  assert.equal(listed.repo, w.repo);
  const entry = (scope: string) => listed.playbooks.find((p: Json) => p.name === "review" && p.scope === scope);
  assert.equal(entry("project").wins, true);
  assert.equal(entry("global").wins, false);
  const removed = await s.ok("playbooks", { action: "remove", name: "review" });
  assert.equal(removed.removed.scope, "project");
  assert.equal(existsSync(join(dir, "repo--review.md")), false);
  const global = await s.ok("playbooks", { action: "remove", name: "review", global: true });
  assert.equal(global.removed.path, join(dir, "review.md"));
  const missing = await s.call("playbooks", { action: "remove", name: "review" });
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /no playbook named "review"/);
});

test("usage reads a real report, gives a fixed message for a bad timeout, and never echoes an unknown worker", async (t) => {
  const usage = {
    subscription_type: "max",
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 25, resets_at: "2099-01-01T00:00:00Z" },
      seven_day: { utilization: 60, resets_at: "2099-01-01T00:00:00Z" },
      model_scoped: [],
    },
  };
  const w = world(t, [], { usage });
  const s = await w.connect();
  const read = await s.ok("usage", { workers: ["claude"], timeout: "15s" });
  assert.equal(read.version, 1);
  const claude = read.groups.find((g: Json) => g.provider === "claude");
  assert.equal(claude?.status, "ok", JSON.stringify(read));
  assert.deepEqual(
    claude.windows.map((x: Json) => [x.id, x.leftPercent]),
    [
      ["five_hour", 75],
      ["seven_day", 40],
    ],
  );
  for (const timeout of ["nope", "0", "50ms", "30d"]) {
    const r = await s.call("usage", { timeout });
    assert.equal(r.isError, true);
    assert.equal(textOf(r), "timeout must be between 100ms and 10m");
  }
  const unknown = await s.call("usage", { workers: [SECRET] });
  assert.equal(unknown.isError, true);
  assert.equal(textOf(unknown), "unknown worker");
});

test("SDK input-validation errors go through the same redaction as tool errors", async (t) => {
  const w = world(t);
  const s = await w.connect();
  for (const [tool, args] of [
    ["ls", { [SECRET]: true }],
    ["status", { job: "x", [`--token=${SECRET}`]: 1 }],
  ] as const) {
    const r = await s.call(tool, args);
    assert.equal(r.isError, true);
    assert.match(textOf(r), /Unrecognized key/, "the key-bearing SDK message reached the client");
    assert.doesNotMatch(JSON.stringify(r), /SECRETSECRET/, `${tool} leaked the secret`);
  }
});

test("result, result keep, and cleanup settle a finished turn no wait has seen", async (t) => {
  const w = world(t, [report("unwaited report")]);
  const s = await w.connect();
  const launch = async () => (await s.ok("launch", { worker: "claude", task: "Summarize the repo.", trust: true })).job;
  const [read, kept, cleaned] = [await launch(), await launch(), await launch()];
  const ended = (id: string) => {
    const path = join(w.state, "hosts", id, "events.jsonl");
    return existsSync(path) && readFileSync(path, "utf8").includes('"type":"turn.ended"') ? true : undefined;
  };
  for (const job of [read, kept, cleaned]) await until(() => ended(job.id), `${job.id} turn end`);
  // Read directly to avoid reconciling through ls before the operation under test.
  const rowOf = (id: string) => {
    const store = Store.readOnly(join(w.state, "jobs.sqlite"));
    try {
      return store.get(id);
    } finally {
      store.close();
    }
  };
  for (const job of [read, kept, cleaned]) assert.equal(rowOf(job.id).status, "running");

  const r = await s.call("result", { job: read.id });
  assert.notEqual(r.isError, true, textOf(r));
  assert.match(textOf(r), /unwaited report/);
  assert.equal(r.structuredContent.job.status, "done");
  assert.equal(r.structuredContent.job.block_id, null);
  assert.equal(w.rex.read().blocks[read.block_id]?.closed, true);
  await until(() => (w.rex.exit(read.block_id) ? true : undefined), "the host to exit");

  const k = await s.call("result", { job: kept.id, keep: true });
  assert.notEqual(k.isError, true, textOf(k));
  assert.match(textOf(k), /unwaited report/);
  assert.equal(k.structuredContent.job.status, "done");
  assert.equal(k.structuredContent.job.block_id, kept.block_id);
  assert.equal(w.rex.read().blocks[kept.block_id]?.closed, false);

  const c = await s.ok("cleanup", { jobs: [cleaned.id] });
  assert.equal(c.incomplete, false, JSON.stringify(c));
  assert.equal(w.rex.read().blocks[cleaned.block_id]?.closed, true);
  const row = rowOf(cleaned.id);
  assert.equal(row.status, "done", "a finished turn is not recorded as cancelled");
  assert.equal(row.block_id, null);
  const listed = await launch();
  await until(() => ended(listed.id), "listed turn end");
  assert.equal(rowOf(listed.id).status, "running");
  const fresh = (await s.ok("ls", { all: true })).jobs.find((j: Json) => j.id === listed.id);
  assert.equal(fresh.status, "done");
  assert.equal(rowOf(listed.id).event_seq, fresh.event_seq);
});

// Answers `gh auth status` and `gh pr view BRANCH --json ...` from prs.json beside it.
const FAKE_GH = `
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const [cmd, sub, branch] = process.argv.slice(2);
if (cmd === "auth" && sub === "status") process.exit(0);
if (cmd !== "pr" || sub !== "view") process.exit(2);
const pr = JSON.parse(readFileSync(join(__dirname, "prs.json"), "utf8"))[branch];
if (!pr) { process.stderr.write("no pull requests found for branch " + branch + "\\n"); process.exit(1); }
process.stdout.write(JSON.stringify({ url: "https://example.com/pull/" + pr.number, isDraft: false, headRefName: branch, ...pr }));
`;

test("wt creates, lists, refuses then forces cleanup, dry-runs cleanup_merged, and refuses bad flag sets", async (t) => {
  const w = world(t);
  const bin = join(w.root, "gh-bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!${process.execPath}\n${FAKE_GH}`, { mode: 0o755 });
  writeFileSync(join(bin, "prs.json"), "{}");
  const s = await w.connect({ env: { ...w.env, PATH: `${bin}:${w.env.PATH}` } });
  const wts = join(w.state, "worktrees", "repo");

  for (const args of [
    { action: "cleanup" },
    { action: "create" },
    { action: "create", name: "  " },
    { action: "create", name: "x", force: true },
    { action: "create", name: "x", dry_run: true },
    { force: true },
    { action: "list", name: "x" },
    { action: "cleanup", name: "x", from: "main" },
    { action: "cleanup", name: "x", dry_run: true },
    { action: "cleanup_merged", name: "x" },
    { action: "cleanup_merged", force: true },
    { action: "nope" },
  ]) {
    assert.equal((await s.call("wt", args)).isError, true, JSON.stringify(args));
  }

  const made = await s.ok("wt", { action: "create", name: "feat/x", from: "main" });
  assert.equal(made.created, true);
  assert.equal(made.branch, "feat/x");
  assert.equal(made.dir_name, "feat--x");
  assert.equal(made.path, join(wts, "feat--x"));
  assert.equal(made.main_root, w.repo);
  assert.equal((await s.ok("wt", { action: "create", name: "feat/x" })).created, false, "reused");

  const listed = await s.ok("wt");
  assert.equal(listed.repo, "repo");
  const [main, linked] = listed.worktrees;
  assert.equal(main.is_main, true);
  assert.equal(main.path, w.repo);
  assert.equal(linked.branch, "feat/x");
  assert.equal(linked.path, made.path);
  assert.equal(linked.dirty, false);
  assert.equal(linked.pr, null);
  assert.deepEqual(linked.jobs, []);

  writeFileSync(join(made.path, "wip.txt"), "wip\n");
  const refused = await s.ok("wt", { action: "cleanup", name: "feat/x" });
  assert.equal(refused.removed, false);
  assert.equal(refused.path, made.path);
  assert.ok(
    refused.reasons.some((r: string) => /uncommitted/.test(r)),
    JSON.stringify(refused.reasons),
  );
  assert.ok(existsSync(made.path), "a refusal removes nothing");
  const forced = await s.ok("wt", { action: "cleanup", name: "feat/x", force: true });
  assert.equal(forced.removed, true);
  assert.equal(forced.forced, true);
  assert.equal(forced.branch_deleted, true);
  assert.equal(existsSync(made.path), false);
  const unknown = await s.call("wt", { action: "cleanup", name: "feat/x" });
  assert.equal(unknown.isError, true, "an unknown worktree is an error");

  const done = await s.ok("wt", { action: "create", name: "done" });
  writeFileSync(join(done.path, "done.txt"), "done\n");
  w.git(done.path, "add", ".");
  w.git(done.path, "commit", "-q", "-m", "done");
  const head = w.git(done.path, "rev-parse", "HEAD").trim();
  writeFileSync(join(bin, "prs.json"), JSON.stringify({ done: { number: 7, state: "MERGED", headRefOid: head } }));
  const dry = await s.ok("wt", { action: "cleanup_merged", dry_run: true });
  assert.equal(dry.dry_run, true);
  assert.deepEqual(
    dry.removed.map((r: Json) => [r.name, r.pr]),
    [["done", 7]],
  );
  assert.ok(existsSync(done.path), "dry_run removes nothing");
  const swept = await s.ok("wt", { action: "cleanup_merged" });
  assert.deepEqual(
    swept.removed.map((r: Json) => r.name),
    ["done"],
  );
  assert.equal(existsSync(done.path), false);

  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const signedOut = await s.call("wt", { action: "cleanup_merged", dry_run: true });
  assert.equal(signedOut.isError, true);
  assert.match(textOf(signedOut), /needs the GitHub CLI: gh is not signed in/);
});
