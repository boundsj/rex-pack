// The rex-pack MCP server: the pane gate, strict inputs, redaction, folders and trust, store
// lifetime, progress heartbeats, CLI parity for all 19 tools, and the real stdio subprocess.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { syncBuiltinESMExports } from "node:module";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema, ProgressNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { main } from "../src/cli.ts";
import type { Config } from "../src/config.ts";
import { hostDirectory, paneLockDirectory, socketFor, stopRecordPath } from "../src/host/state.ts";
import { readLockClaim, takeLock } from "../src/sys/locks.ts";
import type { LogEvent } from "../src/protocol/host.ts";
import { briefPath, resultPath, resume, transportFor, type Ctx, type ObservedJob } from "../src/jobs.ts";
import { SUPERSEDED } from "../src/ops.ts";
import { firstRootDir, type McpDeps } from "../src/mcp/context.ts";
import { maskArgs, maskArgText, projectPane, sanitizeText } from "../src/mcp/format.ts";
import { checkWorker, stateEntry } from "../src/ops.ts";
import { resolveCommand, resolveWorker } from "../src/workers.ts";
import { withProgressHeartbeat } from "../src/mcp/progress.ts";
import { createRexPackMcpServer, INSTRUCTIONS, SKILL_URI } from "../src/mcp/server.ts";
import { TOOL_NAMES } from "../src/mcp/tools.ts";
import { buildVerifyBlockArgs, classifyVerifyBlockResult, cliRex, verifyBlock, type OpenPane } from "../src/rex.ts";
import { Store, type Job } from "../src/store.ts";
import { HostTransport } from "../src/transports/host.ts";
import { redactSecrets } from "../src/update/types.ts";
import { UsageSelectionError } from "../src/usage/accounts.ts";
import type { UsageReport } from "../src/usage/types.ts";
import { FakeClock, FakeRex } from "./fake-rex.ts";
import { fakeHostArgs } from "./helpers/fake-host.ts";

const REPO = fileURLToPath(new URL("../", import.meta.url));
const SKILL_TEXT = () => readFileSync(join(REPO, "skills", "rex-pack", "SKILL.md"), "utf8");
const SECRETS = ["sk-secret-token-1234567890", "hunter2", "ghp_1234567890abcdef"];

const command = {
  nativeId: "command", method: "item/commandExecution/requestApproval", kind: "command",
  blocking: true, title: "Run command", command: "pwd",
};
const question = {
  nativeId: "question", method: "item/tool/requestUserInput", kind: "question",
  blocking: false, title: "Ask questions", questions: [{ id: "q1", text: "Which option?", secret: true }],
};
const failure = { class: "usage_limit", code: "fixture-limit", message: "out of turns", retryable: true };

interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  // Tool payloads are free-form JSON; tests read them by key.
  structuredContent?: any;
}
interface Progress { progressToken: string | number; progress: number; message?: string; at: number }

const textOf = (r: ToolResult) => r.content.map((c) => c.text ?? "").join("\n");
const everything = (r: ToolResult) => JSON.stringify(r);
const noSecrets = (r: ToolResult | string, what = "") => {
  const all = typeof r === "string" ? r : everything(r);
  for (const secret of SECRETS) assert.doesNotMatch(all, new RegExp(secret), `${what} leaked ${secret}: ${all}`);
};

async function until<T>(probe: () => T | Promise<T>, what: string, ms = 8000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** Only system tools on PATH, so `workers --check` never probes the agent CLIs installed on this machine. */
function systemPath(t: TestContext) {
  saveEnv(t, "PATH");
  process.env.PATH = "/usr/bin:/bin";
}

function saveEnv(t: TestContext, ...keys: string[]) {
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

/** A client connected in memory to a server built from `deps`, collecting progress notifications. */
async function connect(t: TestContext, deps: McpDeps, opts: { roots?: () => unknown[] | Promise<unknown[]> } = {}) {
  const made = await createRexPackMcpServer(deps);
  const client = new Client({ name: "mcp-test", version: "0.0.0" }, { capabilities: opts.roots ? { roots: {} } : {} });
  if (opts.roots) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: await opts.roots!() }) as never);
  const progress: Progress[] = [];
  client.setNotificationHandler(ProgressNotificationSchema, (n) => {
    progress.push({ ...(n.params as Omit<Progress, "at">), at: Date.now() });
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([made.server.connect(serverSide), client.connect(clientSide)]);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    made.abortAll();
    await client.close();
    await made.server.close();
  };
  t.after(close);
  const call = async (name: string, args: Record<string, unknown> = {}, o: { token?: string | number; signal?: AbortSignal } = {}) =>
    (await client.callTool({ name, arguments: args, ...(o.token !== undefined ? { _meta: { progressToken: o.token } } : {}) }, undefined,
      o.signal ? { signal: o.signal } : undefined)) as ToolResult;
  return { made, client, call, progress, close };
}

interface FixtureOptions {
  /** Track each pane on its own (needed for more than one job, and for resume). */
  perBlock?: boolean;
  config?: Config;
  /** The server's own folder (default: the work folder). */
  parentCwd?: string;
  roots?: () => unknown[] | Promise<unknown[]>;
  progressIntervalMs?: number;
  /** Read the real config file (REX_PACK_CONFIG) instead of ctx.config. */
  realConfig?: boolean;
  playbooksDir?: string;
  usage?: McpDeps["usage"];
}

/** The CLI test fixture (fake Rex + scripted structured host), plus an MCP server over the same state. */
async function fixture(t: TestContext, script?: unknown, cliDecisions?: boolean, options: FixtureOptions = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-mcp-")));
  const stateDir = join(root, "state");
  const workdir = join(root, "work");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  mkdirSync(workdir);
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const hostOptions = cliDecisions === undefined ? {} : { hostOptions: { cliDecisions: () => cliDecisions } };
  const ctx: Ctx = {
    rex, clock, stateDir, parentBlock: "parent", store: new Store(join(stateDir, "jobs.sqlite")), parentIdentity: null,
    config: options.config ?? { workers: { codex: script ? { transport: "structured", command: process.execPath } : { transport: "pane" } } },
    skipInstallCheck: true, cwd: options.parentCwd ?? workdir,
    ...hostOptions,
  };

  let host: ChildProcessWithoutNullStreams | undefined;
  const hosts = new Map<string, ChildProcessWithoutNullStreams>();
  const running = (child: ChildProcess | undefined) => !!child && child.exitCode === null && child.signalCode === null;
  const scriptPath = join(root, "fake.json");
  const openBlocks = new Set<string>();
  if (script) {
    writeFileSync(scriptPath, JSON.stringify(script));
    const open = rex.open.bind(rex);
    const close = rex.close.bind(rex);
    rex.open = async (opts: OpenPane) => {
      const block = await open(opts);
      rex.screenText = "";
      host = spawn(opts.command, fakeHostArgs(opts.args, scriptPath), { cwd: opts.dir, env: { PATH: process.env.PATH ?? "" } });
      hosts.set(block, host);
      openBlocks.add(block);
      host.stdout.on("data", (data: Buffer) => { rex.screenText += data.toString(); });
      host.stderr.on("data", (data: Buffer) => { rex.screenText += data.toString(); });
      return block;
    };
    rex.alive = async (block?: string) => running(block === undefined ? host : hosts.get(block) ?? host);
    rex.close = async (block) => {
      await close(block);
      if (!rex.present) host?.kill("SIGHUP");
    };
    if (options.perBlock) {
      rex.close = async (block) => {
        rex.calls.push(["close", block]);
        if (rex.unreachable) throw new Error("rex block close failed: no server");
        if (!rex.closeWorks) return;
        openBlocks.delete(block);
        hosts.get(block)?.kill("SIGHUP");
      };
      rex.exists = async (block?: string) => !rex.unreachable && block !== undefined && openBlocks.has(block);
      rex.alive = async (block?: string) => {
        if (rex.unreachable || rex.queriesFail) return null;
        return running(block === undefined ? host : hosts.get(block));
      };
    }
  }

  const deps: McpDeps = {
    env: {}, parentBlock: "parent", parentCwd: options.parentCwd ?? workdir, verifyBlock: async () => "open",
    rexFactory: () => rex, stateDir: () => stateDir,
    ...(options.realConfig ? {} : { loadConfig: () => ctx.config }),
    ctxExtras: { clock, skipInstallCheck: true, ...hostOptions },
    ...(options.progressIntervalMs !== undefined ? { progressIntervalMs: options.progressIntervalMs } : {}),
    ...(options.playbooksDir !== undefined ? { playbooksDir: options.playbooksDir } : {}),
    ...(options.usage ? { usage: options.usage } : {}),
  };
  const mcp = await connect(t, deps, options.roots ? { roots: options.roots } : {});

  t.after(async () => {
    await mcp.close();
    for (const job of ctx.store.list()) {
      if (script && running(job.block_id ? hosts.get(job.block_id) : host)) await transportFor(job, ctx).stop(job).catch(() => undefined);
      rmSync(socketFor(hostDirectory(stateDir, job.id), job.id), { force: true });
    }
    for (const child of new Set([...hosts.values(), ...(host ? [host] : [])])) {
      if (!running(child)) continue;
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    ctx.store.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function cli(argv: string[], config?: Config) {
    let out = "";
    let err = "";
    const code = await main(argv, {
      ctx: () => ctx,
      loadConfig: () => config ?? ctx.config,
      stdout: { write: (chunk) => { out += String(chunk); return true; } },
      stderr: { write: (chunk) => { err += String(chunk); return true; } },
    });
    return { code, out, err };
  }
  const launchArgs = (extra: Record<string, unknown> = {}) => ({ worker: "codex", task: "test task", dir: workdir, trust: true, ...extra });
  /** Launch through MCP and return the job row. */
  const launch = async (extra: Record<string, unknown> = {}) => {
    const r = await mcp.call("launch", launchArgs(extra));
    assert.equal(r.isError, undefined, textOf(r));
    return r.structuredContent.job as Job;
  };
  const events = (id: string): LogEvent[] => {
    const job = ctx.store.get(id);
    const transport = transportFor(job, ctx);
    assert(transport instanceof HostTransport);
    return transport.events(job);
  };
  const untilEvent = (id: string, match: (event: LogEvent) => boolean) => until(() => events(id).find(match), "a host event");
  return {
    root, stateDir, workdir, ctx, rex, cli, ...mcp, launch, launchArgs, events, untilEvent, openBlocks, scriptPath,
    setScript: (next: unknown) => writeFileSync(scriptPath, JSON.stringify(next)),
    hostOf: (block: string) => hosts.get(block),
    killHost: async () => {
      assert(host && running(host));
      const exited = once(host, "exit");
      host.kill("SIGKILL");
      await exited;
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A fake `rex` on disk: logs each call's argv, lists `open` blocks, and answers the queries a pane wait makes. */
function fakeRexBin(dir: string, open: string[]): { bin: string; log: string; calls: () => string[] } {
  const bin = join(dir, "fake-rex-bin");
  mkdirSync(bin, { recursive: true });
  const log = join(dir, "fake-rex.log");
  writeFileSync(log, "");
  const listed = open.map((b) => `"${b}"`).join("|");
  writeFileSync(join(bin, "rex"), `#!/bin/sh
for a in "$@"; do printf '[%s]' "$a"; done >> '${log}'
echo >> '${log}'
for last in "$@"; do :; done
case "$1 $2" in
  "block inspect")
    case "$last" in
      ${listed || '""'}) printf '{"block":{"block_id":"%s"}}\\n' "$last"; exit 0;;
    esac
    exit 3;;
  "block call")
    case "$last" in
      program_status) printf '{"records":[{"state":"busy","app":"codex","updated_at":"2026-01-01T00:00:00Z"}]}\\n'; exit 0;;
      process) printf '{"child":{"pid":1}}\\n'; exit 0;;
    esac
    exit 4;;
esac
case "$1" in
  events) sleep 1; exit 0;;
  capture) echo "working"; exit 0;;
esac
exit 4
`, { mode: 0o755 });
  return { bin, log, calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

function insertJob(store: Store, root: string, id: string, extra: Partial<Job> = {}): Job {
  const at = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const jobDir = extra.job_dir ?? join(root, "jobs-" + id);
  mkdirSync(jobDir, { recursive: true });
  const status = extra.status ?? "done";
  const job: Job = {
    id, status, job_dir: jobDir, workdir: root, block_id: null, parent_block: "parent",
    provider: "codex", model: "cli-default", label: id, created_at: at, sent_at: at, detail: null,
    finished_at: ["launching", "running", "blocked"].includes(status) ? null : at,
    transport: "pane", turn: 1, command_id: null, pending_command_id: null, event_seq: 1,
    failure: null, origin_dir: null, branch: null, base_commit: null,
    effort: null, requested_speed: null, speed: null, speed_note: null, ...extra,
  } as Job;
  store.insert(job);
  return job;
}

// ---------------------------------------------------------------------------------------------
// 1. Block verification

test("verifyBlock arguments put the block after --, so an option-shaped block is never a flag", () => {
  const args = buildVerifyBlockArgs("--help");
  assert.deepEqual(args, ["block", "inspect", "--autostart=false", "--json", "--", "--help"]);
  assert.equal(args.indexOf("--help"), args.indexOf("--") + 1);
  assert.equal(args.lastIndexOf("--help"), args.length - 1);
});

test("classifyVerifyBlockResult: open only for exit 0 naming this block; 3 is gone; anything else unknown", () => {
  const block = "block:abc";
  const run = (stdout: string, status: number | null = 0, extra: { signal?: NodeJS.Signals; error?: Error } = {}) =>
    classifyVerifyBlockResult(block, { status, signal: extra.signal ?? null, stdout, ...(extra.error ? { error: extra.error } : {}) });
  const match = JSON.stringify({ block: { block_id: block } });
  assert.equal(run(match), "open");
  assert.equal(run(JSON.stringify({ block: { block_id: "block:other" } })), "unknown");
  assert.equal(run(JSON.stringify({ block_id: block })), "unknown");
  assert.equal(run("Usage: rex block inspect [OPTIONS] <BLOCK>\n"), "unknown");
  assert.equal(run("null"), "unknown");
  assert.equal(run(""), "unknown");
  assert.equal(run("", 3), "gone");
  assert.equal(run(match, 3), "gone");
  assert.equal(run(match, 4), "unknown");
  assert.equal(run(match, 1), "unknown");
  assert.equal(run(match, null, { signal: "SIGKILL" }), "unknown");
  assert.equal(run(match, 0, { error: new Error("spawn rex ENOENT") }), "unknown");
});

test("verifyBlock runs rex once with --autostart=false and the block after --", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-verify-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rex = fakeRexBin(root, ["block:real"]);
  const rexBin = join(rex.bin, "rex");
  assert.equal(await verifyBlock("block:real", { rexBin }), "open");
  assert.equal(await verifyBlock("--help", { rexBin }), "gone");
  assert.equal(await verifyBlock("block:x", { rexBin: join(root, "missing-rex") }), "unknown");
  assert.deepEqual(rex.calls(), [
    "[block][inspect][--autostart=false][--json][--][block:real]",
    "[block][inspect][--autostart=false][--json][--][--help]",
  ]);
});

// ---------------------------------------------------------------------------------------------
// 2. The empty-server gate

test("no REX_BLOCK: rex is never run, and the server has no instructions, tools, or resources", async (t) => {
  for (const env of [{}, { REX_BLOCK: "" }, { REX_BLOCK: "   " }]) {
    let calls = 0;
    const { made, client } = await connect(t, { env, verifyBlock: async () => { calls++; return "open"; } });
    assert.equal(calls, 0, JSON.stringify(env));
    assert.equal(made.verified, false);
    assert.equal(client.getInstructions(), undefined);
    assert.deepEqual(client.getServerCapabilities(), {});
    await assert.rejects(client.listTools(), /Method not found/);
    await assert.rejects(client.listResources(), /Method not found/);
  }
});

test("a pane Rex calls gone or can't answer for gets the same empty server", async (t) => {
  for (const answer of ["gone", "unknown"] as const) {
    const asked: string[] = [];
    const { made, client } = await connect(t, { env: { REX_BLOCK: " block:stale " }, verifyBlock: async (b) => { asked.push(b); return answer; } });
    assert.deepEqual(asked, ["block:stale"]);
    assert.equal(made.verified, false);
    assert.equal(made.caller, null);
    assert.equal(client.getInstructions(), undefined);
    assert.deepEqual(client.getServerCapabilities(), {});
    await assert.rejects(client.listTools(), /Method not found/);
  }
});

test("a confirmed pane gets exactly the 20 tools, one-line instructions, and the skill resource", async (t) => {
  const { made, client } = await connect(t, { env: { REX_BLOCK: "block:ok" }, verifyBlock: async () => "open" });
  assert.equal(made.verified, true);
  assert.equal(made.caller?.parentBlock, "block:ok");
  const listed = (await client.listTools()).tools;
  const names = listed.map((tool) => tool.name);
  assert.equal(names.length, 20);
  assert.deepEqual([...names].sort(), [...TOOL_NAMES].sort());
  assert.deepEqual([...names].sort(), [
    "answer", "approve", "cancel", "cleanup", "config", "deny", "help", "launch", "ls", "playbooks", "prune", "recover", "result", "resume",
    "run", "send", "status", "usage", "wait", "workers",
  ]);
  const helpTool = listed.find((tool) => tool.name === "help");
  assert.equal(helpTool?.annotations?.readOnlyHint, true);
  const helpRes = await client.callTool({ name: "help", arguments: {} });
  assert.notEqual(helpRes.isError, true);
  assert.equal((helpRes.content as { text: string }[])[0]!.text, SKILL_TEXT());
  assert.deepEqual(helpRes.structuredContent, { uri: SKILL_URI, mimeType: "text/markdown", text: SKILL_TEXT() });
  const badHelp = await client.callTool({ name: "help", arguments: { extra: true } });
  assert.equal(badHelp.isError, true);
  const instructions = client.getInstructions();
  assert.equal(instructions, INSTRUCTIONS);
  assert.doesNotMatch(instructions!, /\n/);
  assert.match(instructions!, /skill:\/\/rex-pack\/SKILL\.md/);
  const resources = (await client.listResources()).resources;
  assert.deepEqual(resources.map((r) => [r.uri, r.mimeType]), [[SKILL_URI, "text/markdown"]]);
  const read = await client.readResource({ uri: SKILL_URI });
  assert.equal(read.contents.length, 1);
  assert.equal((read.contents[0] as { text: string }).text, SKILL_TEXT());
  assert.equal(read.contents[0]!.mimeType, "text/markdown");
});

// ---------------------------------------------------------------------------------------------
// 3. Strict input validation

test("unknown or misspelled keys are refused before any handler runs", async (t) => {
  const f = await fixture(t);
  const pane = await f.launch();
  assert.equal(f.ctx.store.list().length, 1);
  const closes = () => f.rex.calls.filter((c) => c[0] === "close").length;

  const cleanup = await f.call("cleanup", { job: pane.id });
  assert.equal(cleanup.isError, true);
  assert.match(textOf(cleanup), /Unrecognized key|unrecognized/i);
  assert.equal(closes(), 0);
  assert.equal((await f.call("cleanup", { jobs: [] })).isError, true);
  assert.equal(closes(), 0);

  for (const args of [
    { worker: "", task: "hi" }, { worker: "codex", task: "" }, { worker: "codex" }, { task: "hi" },
    { worker: "codex", task: "hi", dry_run: true }, { worker: "codex", task: "hi", approvals: "never" },
  ]) {
    const r = await f.call("launch", args);
    assert.equal(r.isError, true, JSON.stringify(args));
  }
  for (const args of [
    { worker: "codex", task: "hi", timeout: "bogus" }, { worker: "codex", task: "hi", timeout: "" }, { worker: "codex", task: "hi", keep: "yes" },
  ]) {
    const r = await f.call("run", args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(textOf(r), /timeout|keep/);
  }
  assert.equal(f.ctx.store.list().length, 1, "no job was created");
  for (const [tool, args] of [
    ["wait", { jobs: [] }], ["wait", { job: pane.id }], ["wait", { jobs: [pane.id], timeout: "soon" }], ["status", { id: pane.id }],
    ["resume", { job: pane.id, timeout: "nope" }], ["recover", { all: true }], ["ls", { everything: true }],
    ["approve", { job: pane.id, request: "r1", seq: 0 }], ["approve", { job: pane.id, request: "r1", seq: 1.5 }],
    ["prune", { older_than: "forever" }], ["workers", { check: "yes" }], ["usage", { worker: ["codex"] }],
  ] as const) {
    assert.equal((await f.call(tool, args)).isError, true, `${tool} ${JSON.stringify(args)}`);
  }
  // The handler does run for the correctly spelled key.
  const cleaned = await f.call("cleanup", { jobs: [pane.id] });
  assert.equal(cleaned.isError, undefined, textOf(cleaned));
  assert.equal(closes(), 1);
});

test("config refuses bad action, key, and value combinations without writing the config", async (t) => {
  saveEnv(t, "REX_PACK_CONFIG");
  const f = await fixture(t, undefined, undefined, { realConfig: true });
  const path = join(f.root, "config.json");
  process.env.REX_PACK_CONFIG = path;
  for (const args of [
    { key: "codex.model" }, { value: "x" }, { action: "get", key: "codex.model" }, { action: "set", key: "codex.model" },
    { action: "set", value: "x" }, { action: "unset" }, { action: "unset", key: "codex.model", value: "x" }, { action: "delete", key: "codex" },
    { action: "set", key: "codex.model", value: "x", force: true },
  ]) {
    const r = await f.call("config", args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.equal(existsSync(path), false, `${JSON.stringify(args)} wrote the config`);
  }
  const set = await f.call("config", { action: "set", key: "codex.model", value: "gpt-x" });
  assert.equal(set.isError, undefined, textOf(set));
  assert.equal(JSON.parse(readFileSync(path, "utf8")).workers.codex.model, "gpt-x");
});

test("playbooks refuses name or global on list, and remove without a name", async (t) => {
  const f = await fixture(t);
  const dir = join(f.root, "playbooks");
  mkdirSync(dir);
  for (const args of [
    { name: "default" }, { global: true }, { action: "list", name: "default" }, { action: "list", global: false },
    { action: "remove" }, { action: "remove", name: "" }, { action: "remove", global: true }, { action: "show" }, { folder: "x" },
  ]) {
    assert.equal((await f.call("playbooks", args)).isError, true, JSON.stringify(args));
  }
});

test("answer takes exactly one of text or answers, and answers is never empty", async (t) => {
  const f = await fixture(t);
  for (const args of [
    { job: "j", request: "r1" }, { job: "j", request: "r1", text: "a", answers: { q1: "a" } }, { job: "j", request: "r1", answers: {} },
    { job: "j", request: "r1", answers: { q1: 1 } }, { job: "", request: "r1", text: "a" }, { job: "j", request: "", text: "a" },
  ]) {
    const r = await f.call("answer", args);
    assert.equal(r.isError, true, JSON.stringify(args));
    // The handler never ran: an unknown job would have said so.
    assert.doesNotMatch(textOf(r), /no job|unknown job/i);
  }
});

// ---------------------------------------------------------------------------------------------
// 4. Secret redaction

test("config output masks credential args in content and structuredContent; the file keeps them", async (t) => {
  saveEnv(t, "REX_PACK_CONFIG");
  const f = await fixture(t, undefined, undefined, { realConfig: true });
  const path = join(f.root, "config.json");
  process.env.REX_PACK_CONFIG = path;
  const args = ["--api-key", "hunter2", "--token=sk-secret-token-1234567890", "GITHUB_TOKEN=ghp_1234567890abcdef", "-c", "model_verbosity=low"];
  const saved = JSON.stringify({ workers: { codex: { transport: "pane", args } } });
  writeFileSync(path, saved);
  const r = await f.call("config");
  assert.equal(r.isError, undefined, textOf(r));
  noSecrets(r, "config");
  const masked = r.structuredContent.config.workers.codex.args;
  assert.deepEqual(masked, ["--api-key", "***", "--token=***", "GITHUB_TOKEN=***", "-c", "model_verbosity=low"]);
  assert.deepEqual(JSON.parse(textOf(r)), r.structuredContent);
  assert.equal(r.structuredContent.path, path);
  assert.equal(readFileSync(path, "utf8"), saved);
  // The CLI prints the config as saved: MCP is the surface that masks.
  const cli = await f.cli(["config"], JSON.parse(saved));
  assert.match(cli.out, /hunter2/);
});

test("launch migration notices are masked", async (t) => {
  const f = await fixture(t);
  f.ctx.config = { workers: { codex: { transport: "pane", args: ["-c", "service_tier=priority", "--api-key", "hunter2", "--token", "sk-secret-token-1234567890"] } } };
  const r = await f.call("launch", f.launchArgs());
  assert.equal(r.isError, undefined, textOf(r));
  const notices: string[] = r.structuredContent.notices;
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /were read as speed priority/);
  assert.match(notices[0]!, /rex-pack config set codex\.speed priority/);
  noSecrets(r, "launch notices");
  // The CLI's stderr advice carries the same notice unmasked, so the fixture really had secrets in it.
  const cli = await f.cli(["launch", "-w", "codex", "-d", f.workdir, "-t", "x", "--trust"]);
  assert.match(cli.err, /hunter2/);
});

test("status projects pane records to public fields and redacts what it keeps", async (t) => {
  const f = await fixture(t);
  const job = await f.launch();
  f.rex.rec = {
    state: "busy", app: "codex", updated_at: "2026-01-01T00:00:01Z",
    msg: "calling with --api-key hunter2 and Authorization: Bearer sk-secret-token-1234567890",
    opaque_env: "GITHUB_TOKEN=ghp_1234567890abcdef", nested: { token: "hunter2" },
  } as never;
  const r = await f.call("status", { job: job.id });
  assert.equal(r.isError, undefined, textOf(r));
  noSecrets(r, "status");
  const pane = r.structuredContent.pane;
  assert.equal(pane.state, "busy");
  assert.equal(pane.app, "codex");
  assert.equal(pane.alive, true);
  assert.equal("opaque_env" in pane, false);
  assert.equal("nested" in pane, false);
  assert.match(pane.msg, /calling with --api-key \*\*\*/);
  assert.deepEqual(r.structuredContent.requests, []);
  const cli = JSON.parse((await f.cli(["status", job.id])).out);
  assert.equal(cli.pane.opaque_env, "GITHUB_TOKEN=ghp_1234567890abcdef");
  assert.equal(cli.job.id, r.structuredContent.job.id);
});

test("status events, result, and errors are redacted; the report on disk and clean reports are untouched", async (t) => {
  const dirty = "Found sk-secret-token-1234567890 and GITHUB_TOKEN=ghp_1234567890abcdef, then ran tool --api-key hunter2\n";
  const f = await fixture(t, { turns: [{ messages: ["note: --api-key hunter2 sk-secret-token-1234567890"], report: dirty }, { report: "All good: 3 files changed.\n" }] });
  const job = await f.launch();
  assert.equal((await f.call("wait", { jobs: [job.id] })).structuredContent.outcome, "done");

  const events = await f.call("status", { job: job.id, events: true });
  assert.equal(events.isError, undefined, textOf(events));
  noSecrets(events, "events");
  assert.equal(events.structuredContent.job_id, job.id);
  assert.equal(textOf(events), events.structuredContent.events);
  assert.match((await f.cli(["status", "--events", job.id])).out, /hunter2/, "the transcript really carried the secret");

  const result = await f.call("result", { job: job.id, keep: true });
  assert.equal(result.isError, undefined);
  noSecrets(result, "result");
  assert.match(textOf(result), /^Model: fake-model\n\nFound \*\*\* and GITHUB_TOKEN=\*\*\*, then ran tool --api-key \*\*\*\n$/);
  assert.equal(result.structuredContent.text, textOf(result));
  assert.equal(readFileSync(resultPath(f.ctx.store.get(job.id)), "utf8"), dirty);

  assert.equal((await f.call("send", { job: job.id, text: "next" })).isError, undefined);
  await f.call("wait", { jobs: [job.id] });
  const clean = await f.call("result", { job: job.id });
  assert.equal(textOf(clean), "Model: fake-model\n\nAll good: 3 files changed.\n");
  assert.equal(textOf(clean), (await f.cli(["result", job.id])).out);

  // Errors: a handler error that names caller text, and a validation error naming an unknown key.
  const unknown = await f.call("launch", f.launchArgs({ worker: "sk-secret-token-1234567890" }));
  assert.equal(unknown.isError, true);
  noSecrets(unknown, "launch error");
  const missing = await f.call("status", { job: "GITHUB_TOKEN=ghp_1234567890abcdef" });
  assert.equal(missing.isError, true);
  noSecrets(missing, "status error");
  const key = await f.call("ls", { "sk-secret-token-1234567890": true });
  assert.equal(key.isError, true);
  assert.match(textOf(key), /Unrecognized key/i);
  noSecrets(key, "validation error");
  const flag = await f.call("config", { "--api-key=hunter2": "x" });
  assert.equal(flag.isError, true);
  noSecrets(flag, "validation error");
});

// ---------------------------------------------------------------------------------------------
// 5. Working folder, client roots, and the parent-folder trust boundary

test("roots/list: skips non-file, malformed, missing, and file roots; picks the first local folder", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-roots-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const good = join(root, "good");
  const later = join(root, "later");
  mkdirSync(good);
  mkdirSync(later);
  writeFileSync(join(root, "file.txt"), "x");
  let roots: unknown[] = [
    { uri: "https://example.com/repo" }, { uri: "file://remote-host/tmp" }, { uri: "file:///a%2Fb" }, { uri: 42 },
    { uri: pathToFileURL(join(root, "missing")).href }, { uri: pathToFileURL(join(root, "file.txt")).href },
    { uri: pathToFileURL(good).href, name: "good" }, { uri: pathToFileURL(later).href },
  ];
  const { made } = await connect(t, { env: {}, parentBlock: "parent", verifyBlock: async () => "open", parentCwd: root }, { roots: () => roots });
  assert.equal(await firstRootDir(made.server), good);
  assert.equal(await made.caller!.resolveDefaultDir(), good);
  roots = [{ uri: "https://example.com" }];
  assert.equal(await firstRootDir(made.server), null);
  assert.equal(await made.caller!.resolveDefaultDir(), root, "no usable root: the server's folder");

  // A client without the roots capability is never asked.
  const plain = await connect(t, { env: {}, parentBlock: "parent", verifyBlock: async () => "open", parentCwd: root });
  assert.equal(await firstRootDir(plain.made.server), null);
  assert.equal(await plain.made.caller!.resolveDefaultDir(), root);
});

test("multi-root A/B: a launch without dir runs in root B, but only the parent's own folder A gets the parent-folder trust exception", async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-ab-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const a = join(base, "A");
  const b = join(base, "B");
  mkdirSync(join(b, "sub"), { recursive: true });
  mkdirSync(a);
  const f = await fixture(t, { turns: [{ ending: "hold" }] }, undefined, {
    perBlock: true, parentCwd: a, roots: () => [{ uri: pathToFileURL(b).href }, { uri: pathToFileURL(a).href }],
  });
  const seen: Array<{ workdir: string; inParentFolder: boolean | undefined }> = [];
  const original = HostTransport.prototype.launch;
  t.mock.method(HostTransport.prototype, "launch", function (this: HostTransport, job: Job, spec: { inParentFolder?: boolean }) {
    seen.push({ workdir: job.workdir, inParentFolder: spec.inParentFolder });
    return original.call(this, job, spec as never);
  });
  const omitted = await f.launch({ dir: undefined });
  assert.equal(omitted.workdir, b);
  const relative = await f.launch({ dir: "sub" });
  assert.equal(relative.workdir, join(b, "sub"));
  const explicit = await f.launch({ dir: a });
  assert.equal(explicit.workdir, a);
  assert.deepEqual(seen, [
    { workdir: b, inParentFolder: false }, { workdir: join(b, "sub"), inParentFolder: false }, { workdir: a, inParentFolder: true },
  ]);
  assert.equal(f.made.caller!.parentCwd, a, "ctx.cwd stays pinned to the server's folder");
});

test("playbooks maps dir to the repo folder, never to the saved playbooks folder", async (t) => {
  const f = await fixture(t, undefined, undefined, { playbooksDir: "" });
  const saved = join(f.root, "saved-playbooks");
  const project = join(f.root, "project");
  mkdirSync(saved);
  mkdirSync(project);
  const VALID = "---\ndescription: Default orchestration\nroles:\n  plan: { worker: claude, effort: high }\n---\nBody.\n";
  writeFileSync(join(project, "default.md"), VALID);
  const g = await connect(t, {
    env: {}, parentBlock: "parent", verifyBlock: async () => "open", parentCwd: f.root, playbooksDir: saved, loadConfig: () => ({}),
  });
  const empty = await g.call("playbooks", { dir: project });
  assert.equal(empty.isError, undefined, textOf(empty));
  assert.deepEqual(empty.structuredContent, { dir: saved, repo: null, warnings: [], playbooks: [] });
  writeFileSync(join(saved, "default.md"), VALID);
  const listed = await g.call("playbooks", { action: "list", dir: project });
  assert.deepEqual(listed.structuredContent.playbooks.map((p: { path: string }) => p.path), [join(saved, "default.md")]);
  const removed = await g.call("playbooks", { action: "remove", name: "default", dir: "project" });
  assert.equal(removed.isError, undefined, textOf(removed));
  assert.deepEqual(removed.structuredContent, { removed: { name: "default", scope: "global", path: join(saved, "default.md") } });
  assert.equal(existsSync(join(saved, "default.md")), false);
  assert.equal(readFileSync(join(project, "default.md"), "utf8"), VALID, "the project's file is not a saved playbook");
});

test("workers dir resolves a relative configured command against dir without chdir", async (t) => {
  const f = await fixture(t);
  const project = join(f.root, "project");
  mkdirSync(join(project, "tools"), { recursive: true });
  writeFileSync(join(project, "tools", "codex"), '#!/bin/sh\n[ "$*" = "login status" ] || exit 2\necho "person@example.test" >&2\n', { mode: 0o755 });
  f.ctx.config = { workers: { codex: { command: "./tools/codex" } } };
  systemPath(t);
  const chdir = t.mock.method(process, "chdir", () => { throw new Error("chdir must not be called"); });
  const cwd = process.cwd();
  const codex = (r: ToolResult) => r.structuredContent.workers.find((w: { name: string }) => w.name === "codex");
  const elsewhere = await f.call("workers", { check: true });
  assert.equal(elsewhere.isError, undefined, textOf(elsewhere));
  assert.equal(codex(elsewhere).installed, false);
  assert.deepEqual(codex(elsewhere).check, { status: "not_installed" });
  for (const dir of [project, "../project"]) {
    const r = await f.call("workers", { check: true, dir });
    assert.equal(r.isError, undefined, textOf(r));
    assert.equal(codex(r).installed, true, dir);
    assert.deepEqual(codex(r).check, { status: "signed_in" });
    assert.doesNotMatch(everything(r), /person@example/);
  }
  assert.equal(chdir.mock.callCount(), 0);
  assert.equal(process.cwd(), cwd);
});

// ---------------------------------------------------------------------------------------------
// 6. Store lifetime and a shared event loop

test("wait with a missing ID stops and drains its sibling wait before the store closes, then the next call works", async (t) => {
  const f = await fixture(t, { turns: [{ ending: "hold" }] });
  const job = await f.launch();
  let inflight = 0;
  const closedWhileWaiting: number[] = [];
  const wait = HostTransport.prototype.wait;
  t.mock.method(HostTransport.prototype, "wait", async function (this: HostTransport, ...args: Parameters<typeof wait>) {
    inflight++;
    try {
      return await wait.apply(this, args);
    } finally {
      inflight--;
    }
  });
  const close = Store.prototype.close;
  t.mock.method(Store.prototype, "close", function (this: Store) {
    closedWhileWaiting.push(inflight);
    return close.call(this);
  });
  const started = Date.now();
  const r = await f.call("wait", { jobs: [job.id, "missing-id"], timeout: "30s" });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /missing-id/);
  assert(Date.now() - started < 5000, "the sibling stopped waiting");
  assert.deepEqual(closedWhileWaiting, [0], "the store closed once, after every wait drained");
  const status = await f.call("status", { job: job.id });
  assert.equal(status.isError, undefined, textOf(status));
  assert.equal(status.structuredContent.job.status, "running");
  assert.equal((await f.call("ls")).structuredContent.jobs.length, 1);
});

test("workers check runs without blocking: heartbeats keep coming during a slow probe", async (t) => {
  const f = await fixture(t, { turns: [{ ending: "hold" }] }, undefined, { progressIntervalMs: 50 });
  const slow = join(f.root, "slow-claude");
  writeFileSync(slow, '#!/bin/sh\nsleep 1\necho \'{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"pro","email":"person@example.test"}\'\n', { mode: 0o755 });
  const job = await f.launch();
  systemPath(t);
  f.ctx.config = { workers: { ...f.ctx.config.workers, claude: { command: slow } } };
  const waiting = f.call("wait", { jobs: [job.id], timeout: "1800ms" }, { token: 0 });
  await sleep(150);
  const before = Date.now();
  const workers = await f.call("workers", { check: true });
  const after = Date.now();
  assert.equal(workers.isError, undefined, textOf(workers));
  assert(after - before >= 900, `the probe really was slow (${after - before}ms)`);
  assert.equal(workers.structuredContent.workers.find((w: { name: string }) => w.name === "claude").check.status, "signed_in");
  const during = f.progress.filter((p) => p.at > before && p.at < after);
  assert(during.length >= 8, `heartbeats during the probe: ${during.length}`);
  const done = await waiting;
  assert.equal(done.structuredContent.outcome, "running");
});

// ---------------------------------------------------------------------------------------------
// 7. Progress heartbeats and cancellation

function assertHeartbeats(progress: Progress[], token: string | number, min: number) {
  assert(progress.length >= min, `expected at least ${min} heartbeats, got ${progress.length}`);
  assert(progress.every((p) => p.progressToken === token), JSON.stringify(progress));
  for (let i = 1; i < progress.length; i++) assert(progress[i]!.progress > progress[i - 1]!.progress, "progress increases");
  assert.equal(progress[0]!.progress, 1);
}

async function assertQuiet(progress: Progress[], ms = 250) {
  const count = progress.length;
  await sleep(ms);
  assert.equal(progress.length, count, "no heartbeat after the call ended");
}

test("withProgressHeartbeat: token 0 still beats, no token never does, and the timer stops on return and throw", async () => {
  const sent: unknown[] = [];
  const extra = (token?: string | number) => ({
    ...(token !== undefined ? { _meta: { progressToken: token } } : {}),
    sendNotification: async (n: unknown) => { sent.push(n); },
  });
  assert.equal(await withProgressHeartbeat(extra(0), { intervalMs: 20, label: "x" }, async () => { await sleep(110); return 7; }), 7);
  const beats = sent.length;
  assert(beats >= 3, String(beats));
  assert.deepEqual((sent[0] as { params: { progressToken: number } }).params.progressToken, 0);
  await sleep(80);
  assert.equal(sent.length, beats);
  sent.length = 0;
  await withProgressHeartbeat(extra(), { intervalMs: 20, label: "x" }, async () => sleep(80));
  assert.equal(sent.length, 0);
  await assert.rejects(withProgressHeartbeat(extra(""), { intervalMs: 20, label: "x" }, async () => {
    await sleep(70);
    throw new Error("boom");
  }), /boom/);
  const failed = sent.length;
  assert(failed >= 2);
  await sleep(80);
  assert.equal(sent.length, failed);
  // A transport that is closing doesn't break the call.
  const broken = { _meta: { progressToken: 1 }, sendNotification: async () => { throw new Error("closed"); } };
  assert.equal(await withProgressHeartbeat(broken, { intervalMs: 10, label: "x" }, async () => { await sleep(40); return "ok"; }), "ok");
});

test("wait heartbeats with progressToken 0, stays silent without a token, and stops on return, error, and cancel", async (t) => {
  const f = await fixture(t, { turns: [{ ending: "hold" }] }, undefined, { progressIntervalMs: 50 });
  const job = await f.launch();

  const timedOut = await f.call("wait", { jobs: [job.id], timeout: "400ms" }, { token: 0 });
  assert.equal(timedOut.isError, undefined, textOf(timedOut));
  assert.equal(timedOut.structuredContent.outcome, "running");
  assert.equal(timedOut.structuredContent.jobs[0].status, "running");
  assertHeartbeats(f.progress, 0, 4);
  assert.match(f.progress[0]!.message!, /waiting for 1 job/);
  await assertQuiet(f.progress);

  f.progress.length = 0;
  await f.call("wait", { jobs: [job.id], timeout: "300ms" });
  await sleep(100);
  assert.equal(f.progress.length, 0, "no token, no heartbeats");

  const failed = await f.call("wait", { jobs: ["missing-id"] }, { token: 0 });
  assert.equal(failed.isError, true);
  await assertQuiet(f.progress);
  assert.equal(f.progress.length, 0);

  // The client cancels: observation stops, nothing records a stop, and the worker keeps running.
  const cancel = new AbortController();
  const pending = f.call("wait", { jobs: [job.id], timeout: "30s" }, { token: "cancel-me", signal: cancel.signal });
  await until(() => f.progress.length >= 3, "heartbeats before cancel");
  cancel.abort();
  await assert.rejects(pending, /abort/i);
  await sleep(60);
  await assertQuiet(f.progress, 300);
  assert.equal(existsSync(stopRecordPath(f.stateDir, job.id)), false, "cancelling the call is not cancelling the job");
  const status = await f.call("status", { job: job.id });
  assert.equal(status.structuredContent.job.status, "running");
  assert.equal(f.ctx.store.get(job.id).cancel_requested_at ?? null, null);
  assert.equal(await (f.rex.alive as (block?: string) => Promise<boolean | null>)(job.block_id!), true, "the worker is still alive");
});

test("run heartbeats with progressToken 0 until the report, and not at all without a token", async (t) => {
  const f = await fixture(t, { turns: [{ delayMs: 400, report: "slow report" }] }, undefined, { progressIntervalMs: 50 });
  const r = await f.call("run", f.launchArgs(), { token: 0 });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(r.structuredContent.outcome, "done");
  assert.equal(r.structuredContent.result, "Model: fake-model\n\nslow report");
  assertHeartbeats(f.progress, 0, 4);
  assert.match(f.progress[0]!.message!, /running codex/);
  await assertQuiet(f.progress);
  f.progress.length = 0;
  const quiet = await f.call("run", f.launchArgs());
  assert.equal(quiet.structuredContent.outcome, "done");
  assert.equal(f.progress.length, 0);

  // A cancelled run stops observing; the worker it launched is not stopped.
  f.setScript({ turns: [{ ending: "hold" }] });
  const cancel = new AbortController();
  const pending = f.call("run", f.launchArgs(), { token: 5, signal: cancel.signal });
  await until(() => f.progress.length >= 2, "run heartbeats");
  cancel.abort();
  await assert.rejects(pending, /abort/i);
  await sleep(60);
  await assertQuiet(f.progress, 300);
  const held = f.ctx.store.list().find((j) => j.status === "running");
  assert(held, "the launched job keeps running");
  assert.equal(existsSync(stopRecordPath(f.stateDir, held.id)), false);
});

const RESUME_NUDGE_TEXT = "The previous run was interrupted before finishing. Inspect the workspace and any partial changes before repeating anything, then finish and write your report.";
const resumableScript = (extra: Record<string, unknown> = {}) => ({
  nativeSessionId: "thread-r", accountFingerprint: "b".repeat(64), effectiveModel: "fake-model-1",
  confirmTurn: "immediate", turns: [{ ending: "hold" }],
  inspectResult: { state: "interrupted" }, resumeTurns: [{ report: "resumed: {text}" }],
  ...extra,
});

async function interrupted(f: Fixture, extra: Record<string, unknown> = {}): Promise<string> {
  const job = await f.launch({ retry_after_interruption: false, ...extra });
  await f.untilEvent(job.id, (event) => event.type === "turn.confirmed" && event.turn === 1);
  await f.killHost();
  const waited = await f.call("wait", { jobs: [job.id], timeout: "10s" });
  assert.equal(waited.structuredContent.outcome, "failed", textOf(waited));
  assert.equal(waited.structuredContent.jobs[0].status, "exited");
  return job.id;
}

test("resume heartbeats with progressToken 0, resumes in a new pane, and stops beating when done", async (t) => {
  const f = await fixture(t, resumableScript({ resumeTurns: [{ delayMs: 400, report: "resumed: {text}" }] }), undefined,
    { perBlock: true, progressIntervalMs: 50 });
  const id = await interrupted(f);
  f.progress.length = 0;
  const r = await f.call("resume", { job: id, timeout: "20s" }, { token: 0 });
  assert.equal(r.isError, undefined, textOf(r));
  assert.deepEqual([r.structuredContent.outcome, r.structuredContent.action, r.structuredContent.resumed, r.structuredContent.reason],
    ["done", "resume", true, null]);
  assert.deepEqual([r.structuredContent.job.status, r.structuredContent.job.turn, r.structuredContent.job.host_epoch], ["done", 2, 2]);
  assertHeartbeats(f.progress, 0, 4);
  assert.match(f.progress[0]!.message!, new RegExp(`resuming ${id}`));
  await assertQuiet(f.progress);
  assert.equal(textOf(await f.call("result", { job: id, keep: true })), `Model: fake-model\n\nresumed: ${RESUME_NUDGE_TEXT}`);
});

test("resume: client cancellation stops observing without a stop record; no token means no heartbeats", async (t) => {
  const f = await fixture(t, resumableScript({ resumeTurns: [{ ending: "hold" }] }), undefined, { perBlock: true, progressIntervalMs: 50 });
  const id = await interrupted(f);
  f.progress.length = 0;
  const cancel = new AbortController();
  const pending = f.call("resume", { job: id, timeout: "30s" }, { token: 0, signal: cancel.signal });
  await until(() => f.progress.length >= 3, "resume heartbeats");
  cancel.abort();
  await assert.rejects(pending, /abort/i);
  await sleep(60);
  await assertQuiet(f.progress, 300);
  assert.equal(existsSync(stopRecordPath(f.stateDir, id)), false);
  const status = await until(async () => {
    const s = await f.call("status", { job: id });
    return s.structuredContent.job.host_epoch === 2 && s.structuredContent.job.status === "running" ? s : null;
  }, "the resumed worker running");
  assert.equal(status.structuredContent.job.turn, 2);

  // The resumed worker is live, so another resume is refused as a state, not an error.
  f.progress.length = 0;
  const refused = await f.call("resume", { job: id, timeout: "2s" });
  assert.equal(refused.isError, undefined, textOf(refused));
  assert.equal(refused.structuredContent.resumed, false);
  assert.equal(typeof refused.structuredContent.reason, "string");
  assert.equal(refused.structuredContent.outcome, "running");
  assert.equal(f.progress.length, 0);
});

// ---------------------------------------------------------------------------------------------
// 8. CLI and MCP parity, tool by tool

test("launch: a job that failed to start is a durable row, not an error; a bad precondition is an error with no job", async (t) => {
  const f = await fixture(t, { openFailure: failure });
  const r = await f.call("launch", f.launchArgs());
  assert.equal(r.isError, undefined, textOf(r));
  const job = r.structuredContent.job;
  assert.equal(job.status, "error");
  assert.deepEqual(job.failure, failure);
  assert.equal(f.ctx.store.get(job.id).status, "error", "the ID is durable");
  const cli = await f.cli(["launch", "-w", "codex", "-d", f.workdir, "-t", "x", "--trust"]);
  // The CLI exits 11 for the same row; MCP reports it as state, with the ID, so callers don't launch twice.
  assert.equal(cli.code, 11);
  assert.equal(JSON.parse(cli.out).status, "error");
  const count = f.ctx.store.list().length;
  for (const [args, pattern] of [
    [{ worker: "nope" }, /unknown worker|nope/],
    [{ worker: "agy", effort: "high", trust_hooks: true }, /doesn't know how .* selects effort/],
    [{ worker: "codex", speed: "" }, /speed must not be empty/],
    [{ worker: "codex", dir: join(f.root, "missing") }, /missing|not a directory|no such/i],
  ] as const) {
    const bad = await f.call("launch", f.launchArgs(args));
    assert.equal(bad.isError, true, JSON.stringify(args));
    assert.match(textOf(bad), pattern);
  }
  assert.equal((await f.cli(["launch", "-w", "agy", "-t", "x", "-e", "high", "--trust-hooks"])).code, 2);
  assert.equal(f.ctx.store.list().length, count, "a refused launch creates no job");
});

test("wait: blocked stops sibling waits at once, a timeout is running, and close closes settled panes", async (t) => {
  const f = await fixture(t, { turns: [{ requests: [command], report: "later" }] }, undefined, { perBlock: true });
  const blocked = await f.launch();
  f.setScript({ turns: [{ ending: "hold" }] });
  const held = await f.launch();
  const started = Date.now();
  const r = await f.call("wait", { jobs: [held.id, blocked.id], timeout: "30s" });
  assert(Date.now() - started < 8000);
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(r.structuredContent.outcome, "blocked");
  const [first, second] = r.structuredContent.jobs;
  assert.deepEqual([first.id, first.status, first.requests], [held.id, "running", []]);
  assert.deepEqual([second.id, second.status, second.requests[0].id, second.requests[0].command], [blocked.id, "blocked", "r1", "pwd"]);
  const cli = await f.cli(["wait", held.id, blocked.id]);
  assert.equal(cli.code, 10);
  assert.deepEqual(JSON.parse(cli.out)[1].requests, second.requests);

  const timeout = await f.call("wait", { jobs: [held.id], timeout: "100ms" });
  assert.equal(timeout.isError, undefined);
  assert.equal(timeout.structuredContent.outcome, "running");
  assert.equal((await f.cli(["wait", held.id, "--timeout", "100ms"])).code, 124);

  f.setScript({ turns: [{ report: "done report" }] });
  const done = await f.launch();
  const closed = await f.call("wait", { jobs: [done.id], close: true });
  assert.deepEqual([closed.structuredContent.outcome, closed.structuredContent.jobs[0].block_id], ["done", null]);
  assert.equal(f.openBlocks.has(done.block_id!), false);
  // close never closes a blocked pane.
  const kept = await f.call("wait", { jobs: [blocked.id], close: true });
  assert.equal(kept.structuredContent.jobs[0].block_id, blocked.block_id);
  assert.equal(f.openBlocks.has(blocked.block_id!), true);
  const unknown = await f.call("wait", { jobs: ["missing-id"] });
  assert.equal(unknown.isError, true);
});

test("run: report and closed pane by default, keep leaves it open, a failed start is failed, and a racing follow-up is safe", async (t) => {
  const f = await fixture(t, { turns: [{ report: "first" }, { report: "next" }] });
  const r = await f.call("run", f.launchArgs());
  assert.equal(r.isError, undefined, textOf(r));
  assert.deepEqual([r.structuredContent.outcome, r.structuredContent.result, r.structuredContent.job.block_id], ["done", "Model: fake-model\n\nfirst", null]);
  assert.equal(f.rex.present, false);
  const refused = await f.call("send", { job: r.structuredContent.job.id, text: "next" });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /cannot resume because its worker pane is closed/);

  const kept = await fixture(t, { turns: [{ report: "first" }, { report: "next" }] });
  const open = await kept.call("run", kept.launchArgs({ keep: true }));
  assert.equal(open.structuredContent.outcome, "done");
  assert(open.structuredContent.job.block_id);
  assert.equal(kept.rex.present, true);

  const failed = await fixture(t, { openFailure: failure });
  const bad = await failed.call("run", failed.launchArgs());
  assert.equal(bad.isError, undefined, textOf(bad));
  assert.deepEqual([bad.structuredContent.outcome, bad.structuredContent.result, bad.structuredContent.job.status], ["failed", null, "error"]);
  assert.deepEqual(bad.structuredContent.job.failure, failure);
  assert.equal((await failed.cli(["run", "-w", "codex", "-d", failed.workdir, "-t", "x", "--trust"])).code, 11);

  const race = await fixture(t, { turns: [{ model: "first-model", report: "first snapshot" }, { model: "second-model", report: "second snapshot" }] });
  const screen = race.rex.screen.bind(race.rex);
  race.rex.screen = async () => {
    race.rex.screen = screen;
    const [first] = race.ctx.store.list();
    assert.equal(first?.turn, 1);
    assert.equal((await race.cli(["send", first.id, "next"])).code, 0);
    assert.equal((await race.cli(["wait", first.id])).code, 0);
    return screen();
  };
  const raced = await race.call("run", race.launchArgs());
  assert.equal(raced.isError, undefined, textOf(raced));
  assert.equal(raced.structuredContent.job.turn, 1);
  assert.equal(raced.structuredContent.result, "Model: first-model\n\nfirst snapshot");
  const [current] = race.ctx.store.list();
  assert.equal(current?.turn, 2);
  assert(current.block_id, "the follow-up's pane stays open");
  assert.equal(race.rex.present, true);
});

test("status: live state with requests and failure, events transcript, and an error for a pane worker's events", async (t) => {
  const f = await fixture(t, { turns: [{ requests: [command], report: "later" }] });
  const r = await f.call("run", f.launchArgs());
  assert.equal(r.structuredContent.outcome, "blocked");
  const id = r.structuredContent.job.id;
  const live = await f.call("status", { job: id });
  assert.equal(live.isError, undefined, textOf(live));
  const cli = JSON.parse((await f.cli(["status", id])).out);
  assert.deepEqual(live.structuredContent.requests, cli.requests);
  assert.equal(live.structuredContent.failure, null);
  assert.equal(live.structuredContent.job.status, "blocked");
  assert.deepEqual(Object.keys(live.structuredContent).sort(), ["failure", "job", "pane", "requests"]);
  const events = await f.call("status", { job: id, events: true });
  assert.match(textOf(events), /Turn 1 accepted \(cli\)/);
  assert.match(textOf(events), /r1 Run command/);
  assert.equal(textOf(events), (await f.cli(["status", "--events", id])).out.replace(/\n$/, ""));

  const pane = await fixture(t);
  const job = await pane.launch();
  const refused = await pane.call("status", { job: job.id, events: true });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /no structured events/);
  assert.equal((await pane.call("status", { job: "missing-id" })).isError, true);
});

test("result: the Markdown report closes a settled pane, keep leaves it, and no report yet is an error that keeps the pane", async (t) => {
  const f = await fixture(t, { turns: [{ report: "first" }, { report: "next" }] });
  const job = await f.launch();
  await f.call("wait", { jobs: [job.id] });
  const kept = await f.call("result", { job: job.id, keep: true });
  assert.equal(textOf(kept), "Model: fake-model\n\nfirst");
  assert.deepEqual(Object.keys(kept.structuredContent).sort(), ["job", "text"]);
  assert(f.ctx.store.get(job.id).block_id);
  assert.equal(f.rex.present, true);
  const sent = await f.call("send", { job: job.id, text: "next" });
  assert.equal(sent.isError, undefined, textOf(sent));
  assert.equal(sent.structuredContent.job.turn, 2);
  assert.equal("steered" in sent.structuredContent, false);
  await f.call("wait", { jobs: [job.id] });
  const closed = await f.call("result", { job: job.id });
  assert.equal(textOf(closed), "Model: fake-model\n\nnext");
  assert.equal(f.ctx.store.get(job.id).block_id, null);
  assert.equal(f.rex.present, false);
  assert.equal(textOf(await f.call("result", { job: job.id })), (await f.cli(["result", job.id])).out);

  const blocked = await fixture(t, { turns: [{ requests: [command], report: "later" }] });
  const run = await blocked.call("run", blocked.launchArgs());
  const id = run.structuredContent.job.id;
  const none = await blocked.call("result", { job: id });
  assert.equal(none.isError, true);
  assert.match(textOf(none), /no result yet for .* \(status blocked\)/);
  assert.equal(blocked.ctx.store.get(id).block_id, run.structuredContent.job.block_id);
  assert.equal(blocked.rex.present, true);
  assert.equal((await blocked.call("result", { job: "missing-id" })).isError, true);
});

test("send: text for a running claude/codex turn is steered and says so", async (t) => {
  const f = await fixture(t, { steer: "accept", confirmTurn: "immediate", turns: [{ ending: "steer", report: "steered: {steers}" }] });
  const job = await f.launch();
  await f.untilEvent(job.id, (event) => event.type === "turn.confirmed" && event.turn === 1);
  const sent = await f.call("send", { job: job.id, text: "also check the tests" });
  assert.equal(sent.isError, undefined, textOf(sent));
  assert.equal(sent.structuredContent.steered, true);
  assert.equal(sent.structuredContent.job.turn, 1);
  const done = await f.call("wait", { jobs: [job.id] });
  assert.equal(done.structuredContent.outcome, "done");
  assert.match(textOf(await f.call("result", { job: job.id })), /steered: also check the tests/);
  assert.equal((await f.call("send", { job: "missing-id", text: "x" })).isError, true);
});

test("resume: a report written after the crash is collected (resumed false), a stopped job is refused, and bad input is an error", async (t) => {
  const f = await fixture(t, resumableScript(), undefined, { perBlock: true });
  const late = await interrupted(f);
  writeFileSync(resultPath(f.ctx.store.get(late)), "written after the crash");
  const opened = f.rex.opened.length;
  const collected = await f.call("resume", { job: late });
  assert.equal(collected.isError, undefined, textOf(collected));
  assert.deepEqual([collected.structuredContent.action, collected.structuredContent.resumed, collected.structuredContent.outcome,
    collected.structuredContent.job.status], ["collect_report", false, "done", "done"]);
  assert.equal(f.rex.opened.length, opened, "no replacement host was opened");

  f.setScript(resumableScript());
  const stopped = await interrupted(f);
  assert.equal((await f.call("cancel", { job: stopped })).isError, undefined);
  const refused = await f.call("resume", { job: stopped });
  assert.equal(refused.isError, undefined, textOf(refused));
  assert.deepEqual([refused.structuredContent.action, refused.structuredContent.resumed, refused.structuredContent.outcome],
    ["keep_stopped", false, "failed"]);
  assert.match(refused.structuredContent.reason, /a stopped job is never resumed/);
  const cli = await f.cli(["resume", stopped]);
  assert.equal(cli.code, 1);
  assert.equal(JSON.parse(cli.out).action, refused.structuredContent.action);
  assert.equal((await f.call("resume", { job: "missing-id" })).isError, true);
});

test("resume: one deadline covers startup and the wait", async (t) => {
  const f = await fixture(t, resumableScript({ resumeTurns: [{ ending: "hold" }] }), undefined, { perBlock: true });
  const id = await interrupted(f);
  const started = Date.now();
  const r = await f.call("resume", { job: id, timeout: "1500ms" });
  const took = Date.now() - started;
  assert.equal(r.isError, undefined, textOf(r));
  assert.deepEqual([r.structuredContent.resumed, r.structuredContent.outcome], [true, "running"]);
  assert(took < 4000, `resume took ${took}ms with a 1.5s deadline`);
});

test("recover: matches the CLI and resumes this parent's interrupted worker", async (t) => {
  const f = await fixture(t, resumableScript(), undefined, { perBlock: true });
  const empty = await f.call("recover");
  assert.equal(empty.isError, undefined, textOf(empty));
  assert.deepEqual(empty.structuredContent, { entries: JSON.parse((await f.cli(["recover"])).out) });
  const job = await f.launch();
  await f.untilEvent(job.id, (event) => event.type === "turn.confirmed" && event.turn === 1);
  await f.killHost();
  const r = await f.call("recover");
  assert.equal(r.isError, undefined, textOf(r));
  const entries = r.structuredContent.entries;
  assert.equal(entries.length, 1, JSON.stringify(entries));
  assert.deepEqual([entries[0].id, entries[0].resumed], [job.id, true]);
});

test("approve, deny, answer: the production gate refuses and leaves the request pending", async (t) => {
  const f = await fixture(t, { turns: [{ requests: [command], report: "{decisions}" }] });
  const run = await f.call("run", f.launchArgs());
  assert.equal(run.structuredContent.outcome, "blocked");
  const { id } = run.structuredContent.job;
  const request = run.structuredContent.job.requests[0];
  for (const [tool, args] of [["approve", {}], ["deny", { message: "no" }]] as const) {
    const r = await f.call(tool, { job: id, request: request.id, seq: request.seq, ...args });
    assert.equal(r.isError, true, tool);
    assert.match(textOf(r), /answer it in the worker pane/);
  }
  const status = await f.call("status", { job: id });
  assert.equal(status.structuredContent.job.status, "blocked");
  assert.deepEqual(status.structuredContent.requests.map((r: { id: string }) => r.id), [request.id]);
  assert.equal((await f.cli(["approve", id, request.id])).code, 2);

  const q = await fixture(t, { turns: [{ requests: [question], report: "{decisions}" }] });
  const asked = await q.call("run", q.launchArgs({ timeout: "100ms" }));
  const pending = asked.structuredContent.job.requests[0];
  const answer = await q.call("answer", { job: asked.structuredContent.job.id, request: pending.id, text: "private answer" });
  assert.equal(answer.isError, true);
  assert.match(textOf(answer), /answer it in the worker pane/);
  assert.doesNotMatch(everything(answer), /private answer/);
  const still = await q.call("status", { job: asked.structuredContent.job.id });
  assert.deepEqual(still.structuredContent.requests.map((r: { id: string }) => r.id), [pending.id]);

  const pane = await fixture(t);
  const paneJob = await pane.launch();
  const refused = await pane.call("approve", { job: paneJob.id, request: "r1" });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /answer it in the worker pane/);
});

test("approve, deny, answer: with decisions enabled, stale seq fails, Codex denial gets a note, answers stay out of output", async (t) => {
  const f = await fixture(t, { turns: [{ requests: [command], report: "{decisions}" }] }, true);
  const run = await f.call("run", f.launchArgs());
  const { id } = run.structuredContent.job;
  const request = run.structuredContent.job.requests[0];
  const stale = await f.call("approve", { job: id, request: request.id, seq: request.seq + 1 });
  assert.equal(stale.isError, true);
  assert.match(textOf(stale), /sequence mismatch/);
  const denied = await f.call("deny", { job: id, request: request.id, seq: request.seq, message: "test denial" });
  assert.equal(denied.isError, undefined, textOf(denied));
  assert.match(denied.structuredContent.note, /does not carry denial text/);
  assert.doesNotMatch(everything(denied), /test denial/);
  assert.equal((await f.call("wait", { jobs: [id] })).structuredContent.outcome, "done");
  assert.equal(textOf(await f.call("result", { job: id, keep: true })), "Model: fake-model\n\ndeny");
  const duplicate = await f.call("approve", { job: id, request: request.id });
  assert.equal(duplicate.isError, true);
  assert.match(textOf(duplicate), /already resolved by cli/);
  assert.equal((await f.call("approve", { job: id, request: "r99" })).isError, true);

  const ok = await fixture(t, { turns: [{ requests: [command], report: "{decisions}" }] }, true);
  const blocked = await ok.call("run", ok.launchArgs());
  const approved = await ok.call("approve", { job: blocked.structuredContent.job.id, request: "r1" });
  assert.equal(approved.isError, undefined, textOf(approved));
  assert.equal(approved.structuredContent.request.id, "r1");
  assert.equal("note" in approved.structuredContent, false);
  await ok.call("wait", { jobs: [blocked.structuredContent.job.id] });
  assert.equal(textOf(await ok.call("result", { job: blocked.structuredContent.job.id })), "Model: fake-model\n\napprove");

  const multi = { ...question, nativeId: "multi", blocking: true, questions: [...question.questions, { id: "q2", text: "Which size?", secret: false }] };
  const q = await fixture(t, { turns: [{ requests: [question], report: "{decisions}" }, { requests: [multi], report: "{decisions}" }] }, true);
  const first = await q.call("run", q.launchArgs({ timeout: "100ms" }));
  assert.equal(first.structuredContent.outcome, "running");
  const qid = first.structuredContent.job.id;
  const single = first.structuredContent.job.requests[0];
  const answered = await q.call("answer", { job: qid, request: single.id, seq: single.seq, text: "private answer" });
  assert.equal(answered.isError, undefined, textOf(answered));
  assert.doesNotMatch(everything(answered), /private answer/);
  await q.call("wait", { jobs: [qid] });
  await q.call("send", { job: qid, text: "next" });
  const next = await q.call("wait", { jobs: [qid] });
  assert.equal(next.structuredContent.outcome, "blocked");
  const many = next.structuredContent.jobs[0].requests[0];
  const wrong = await q.call("answer", { job: qid, request: many.id, text: "private answer" });
  assert.equal(wrong.isError, true);
  assert.doesNotMatch(everything(wrong), /private answer/);
  const both = await q.call("answer", { job: qid, request: many.id, answers: { q1: "private answer", q2: "large" } });
  assert.equal(both.isError, undefined, textOf(both));
  assert.doesNotMatch(everything(both), /private answer|large/);
  await q.call("wait", { jobs: [qid] });
  assert.equal(textOf(await q.call("result", { job: qid })), "Model: fake-model\n\nanswer");
  assert.doesNotMatch(textOf(await q.call("status", { job: qid, events: true })), /private answer|large/);
});

test("cancel: closes the pane and records the stop, like the CLI", async (t) => {
  const f = await fixture(t, { turns: [{ ending: "hold" }] });
  const job = await f.launch();
  const r = await f.call("cancel", { job: job.id });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(r.structuredContent.job.status, "cancelled");
  assert(existsSync(stopRecordPath(f.stateDir, job.id)));
  assert.equal((await f.call("wait", { jobs: [job.id] })).structuredContent.outcome, "failed");
  assert.equal((await f.cli(["wait", job.id])).code, 11);
  assert.equal((await f.call("cancel", { job: "missing-id" })).isError, true);
});

test("cleanup: default selection is this pane's jobs, explicit jobs, and done keeps worktrees even with force", async (t) => {
  const f = await fixture(t, { turns: [{ report: "done" }] }, undefined, { perBlock: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.workdir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "-b", "main");
  git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  const tree = await f.launch({ worktree: true });
  assert(tree.branch, "a worktree job");
  const plain = await f.launch();
  insertJob(f.ctx.store, f.root, "other-parent", { parent_block: "someone-else", block_id: "block:other", status: "running" });
  await f.call("wait", { jobs: [tree.id, plain.id] });

  const done = await f.call("cleanup", { done: true, force: true });
  assert.equal(done.isError, undefined, textOf(done));
  const byId = Object.fromEntries(done.structuredContent.results.map((r: { id: string }) => [r.id, r]));
  assert.deepEqual(Object.keys(byId).sort(), [plain.id, tree.id].sort(), "another parent's job is not selected");
  assert.equal(byId[tree.id].pane, "closed");
  assert.notEqual(byId[tree.id].worktree, "removed");
  assert(existsSync(tree.workdir), "done keeps the worktree, even with force");
  assert.equal(done.structuredContent.incomplete, false);

  const explicit = await f.call("cleanup", { jobs: [tree.id] });
  assert.equal(explicit.isError, undefined, textOf(explicit));
  assert.deepEqual(explicit.structuredContent.results.map((r: { id: string; worktree: string }) => [r.id, r.worktree]), [[tree.id, "removed"]]);
  assert.equal(existsSync(tree.workdir), false);
  assert.equal(f.ctx.store.get("other-parent").block_id, "block:other");
  assert.equal((await f.call("cleanup", { jobs: ["missing-id"] })).isError, true);
  assert.deepEqual(JSON.parse((await f.cli(["cleanup", "--done"])).out), (await f.call("cleanup", { done: true })).structuredContent.results);
});

test("ls: this pane's jobs, or every job with all, matching the CLI", async (t) => {
  const f = await fixture(t);
  await f.launch();
  insertJob(f.ctx.store, f.root, "elsewhere", { parent_block: "someone-else" });
  const mine = await f.call("ls");
  assert.equal(mine.isError, undefined);
  assert.deepEqual(mine.structuredContent.jobs.map((j: Job) => j.parent_block), ["parent"]);
  assert.deepEqual(mine.structuredContent.jobs, JSON.parse((await f.cli(["ls"])).out));
  const all = await f.call("ls", { all: true });
  assert.equal(all.structuredContent.jobs.length, 2);
  assert.deepEqual(all.structuredContent.jobs, JSON.parse((await f.cli(["ls", "--all"])).out));
});

test("workers: the list matches the CLI, and check reports sign-in without account details", async (t) => {
  const f = await fixture(t);
  saveEnv(t, "CLAUDE_CONFIG_DIR");
  delete process.env.CLAUDE_CONFIG_DIR;
  const codex = join(f.root, "codex");
  const claude = join(f.root, "claude");
  writeFileSync(codex, '#!/bin/sh\n[ "$*" = "login status" ] || exit 2\necho "person@example.test" >&2\n', { mode: 0o700 });
  writeFileSync(claude, '#!/bin/sh\n[ "$*" = "auth status --json" ] || exit 2\n' +
    `echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"pro","email":"person@example.test"}'\n`, { mode: 0o700 });
  f.ctx.config = { workers: { codex: { command: codex }, claude: { command: claude } } };
  systemPath(t);
  const listed = await f.call("workers");
  assert.equal(listed.isError, undefined);
  assert.deepEqual(listed.structuredContent.workers, JSON.parse((await f.cli(["workers"])).out));
  const checked = await f.call("workers", { check: true });
  assert.doesNotMatch(everything(checked), /person@example/);
  const cli = JSON.parse((await f.cli(["workers", "--check"])).out);
  assert.deepEqual(checked.structuredContent.workers, cli);
  for (const name of ["claude", "codex"]) {
    assert.equal(checked.structuredContent.workers.find((w: { name: string }) => w.name === name).check.status, "signed_in");
  }
});

test("config: get, set, and unset match the CLI and write the same file", async (t) => {
  saveEnv(t, "REX_PACK_CONFIG");
  const f = await fixture(t, undefined, undefined, { realConfig: true });
  const path = join(f.root, "config.json");
  process.env.REX_PACK_CONFIG = path;
  const cli = async (...argv: string[]) => {
    let out = "";
    const code = await main(argv, { stdout: { write: (c) => { out += String(c); return true; } }, stderr: { write: () => true } });
    return { code, out };
  };
  const empty = await f.call("config");
  assert.deepEqual(empty.structuredContent, { path, config: {} });
  const set = await f.call("config", { action: "set", key: "codex.model", value: "gpt-x" });
  assert.equal(set.isError, undefined, textOf(set));
  assert.deepEqual(set.structuredContent.config, { workers: { codex: { model: "gpt-x" } } });
  assert.deepEqual(JSON.parse((await cli("config")).out), set.structuredContent);
  assert.equal((await cli("config", "set", "codex.effort", "high")).code, 0);
  assert.deepEqual((await f.call("config", { action: "get" })).structuredContent.config, { workers: { codex: { model: "gpt-x", effort: "high" } } });
  const unset = await f.call("config", { action: "unset", key: "codex.model" });
  assert.deepEqual(unset.structuredContent.config, { workers: { codex: { effort: "high" } } });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), unset.structuredContent.config);
  const bad = await f.call("config", { action: "set", key: "codex.nonsense", value: "x" });
  assert.equal(bad.isError, true);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), unset.structuredContent.config);
});

test("playbooks: list and remove match the CLI", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-mcp-pb-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "playbooks");
  const cwd = join(root, "cwd");
  mkdirSync(dir);
  mkdirSync(cwd);
  const VALID = "---\ndescription: Default orchestration\nroles:\n  plan: { worker: claude, effort: high }\n---\nBody.\n";
  writeFileSync(join(dir, "default.md"), VALID);
  writeFileSync(join(dir, "broken.md"), "no front matter\n");
  const { call } = await connect(t, { env: {}, parentBlock: "parent", verifyBlock: async () => "open", parentCwd: cwd, playbooksDir: dir, loadConfig: () => ({}) });
  const cli = async (...argv: string[]) => {
    let out = "";
    let err = "";
    const code = await main(argv, {
      playbooksDir: dir, cwd, loadConfig: () => ({}), ctx: () => { throw new Error("no ctx"); },
      stdout: { write: (c) => { out += String(c); return true; } }, stderr: { write: (c) => { err += String(c); return true; } },
    });
    return { code, out, err };
  };
  const listed = await call("playbooks");
  assert.equal(listed.isError, undefined, textOf(listed));
  assert.deepEqual(listed.structuredContent, JSON.parse((await cli("playbooks")).out));
  assert.equal(listed.structuredContent.playbooks.length, 2);
  const removed = await call("playbooks", { action: "remove", name: "default" });
  assert.deepEqual(removed.structuredContent, { removed: { name: "default", scope: "global", path: join(dir, "default.md") } });
  const missing = await call("playbooks", { action: "remove", name: "default" });
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /no playbook named "default"/);
  assert.match((await cli("playbook", "remove", "default")).err, /no playbook named "default"/);
  const global = await call("playbooks", { action: "remove", name: "nope", global: true });
  assert.match(textOf(global), /no global playbook named "nope"/);
});

const usageReport: UsageReport = {
  version: 1,
  generatedAt: "2026-11-29T12:00:00.000Z",
  groups: [{
    title: "claude", provider: "claude", workers: [{ name: "claude", model: "cli-default" }],
    status: "ok", plan: "Max", reason: null, source: "claude sdk",
    readAt: "2026-11-29T12:00:00.000Z", asOf: null, flags: [], minLeftPercent: 42,
    windows: [{
      id: "five_hour", label: "5-hour", kind: "5h", durationMins: 300, scope: null,
      usedPercent: 58, leftPercent: 42, resetsAt: "2026-11-29T15:00:00.000Z",
    }],
  }],
};

test("usage: a valid report, a fixed message for a bad timeout, and an unknown worker that isn't echoed", async (t) => {
  const calls: Array<{ names?: string[]; timeoutMs?: number; cwd?: string; signal?: AbortSignal }> = [];
  let fail: Error | null = null;
  const fake = (async (_config: Config, o: (typeof calls)[number]) => {
    calls.push(o);
    if (fail) throw fail;
    return usageReport;
  }) as never;
  const f = await fixture(t, undefined, undefined, { usage: fake });
  const ok = await f.call("usage", { workers: ["claude", "codex"], timeout: "5s" });
  assert.equal(ok.isError, undefined, textOf(ok));
  assert.deepEqual(ok.structuredContent, usageReport);
  assert.deepEqual([calls[0]!.names, calls[0]!.timeoutMs, calls[0]!.cwd], [["claude", "codex"], 5000, f.workdir]);
  assert(calls[0]!.signal instanceof AbortSignal);
  for (const bad of ["nope", "0", "30d", "50ms"]) {
    const r = await f.call("usage", { timeout: bad });
    assert.equal(r.isError, true);
    assert.equal(textOf(r), "timeout must be between 100ms and 10m");
  }
  assert.equal(calls.length, 1, "a bad timeout never reads usage");
  fail = new UsageSelectionError();
  const unknown = await f.call("usage", { workers: ["sk-secret-worker"] });
  assert.equal(unknown.isError, true);
  assert.equal(textOf(unknown), "unknown worker");
  fail = new Error("sk-secret-token-1234567890 person@example.test");
  const hidden = await f.call("usage");
  assert.equal(textOf(hidden), "couldn't read usage");
});

test("prune: missing state reports nothing and creates nothing; dry run is read-only; a linked state folder is refused", async (t) => {
  saveEnv(t, "REX_PACK_STATE_DIR", "PATH");
  const f = await fixture(t);
  const rex = fakeRexBin(f.root, ["parent"]);
  process.env.PATH = `${rex.bin}:${process.env.PATH}`;

  process.env.REX_PACK_STATE_DIR = join(f.root, "missing");
  const none = await f.call("prune", { dry_run: true });
  assert.equal(none.isError, undefined, textOf(none));
  assert.deepEqual([none.structuredContent.jobs, none.structuredContent.dryRun ?? none.structuredContent.dry_run], [[], true]);
  assert.equal((await f.call("prune")).isError, undefined);
  assert.equal(existsSync(join(f.root, "missing")), false);

  const state = join(f.root, "prune-state");
  mkdirSync(join(state, "jobs"), { recursive: true });
  const store = new Store(join(state, "jobs.sqlite"));
  insertJob(store, f.root, "old", { job_dir: join(state, "jobs", "old") });
  store.close();
  process.env.REX_PACK_STATE_DIR = state;
  const ids = () => {
    const s = Store.readOnly(join(state, "jobs.sqlite"));
    try { return s.list().map((j) => j.id); } finally { s.close(); }
  };
  const misspelled = await f.call("prune", { dryRun: true });
  assert.equal(misspelled.isError, true);
  assert.deepEqual(ids(), ["old"], "a misspelled dry run deletes nothing");
  const readOnly = t.mock.method(Store, "readOnly");
  const preview = await f.call("prune", { dry_run: true });
  assert.equal(preview.isError, undefined, textOf(preview));
  assert.equal(readOnly.mock.callCount(), 1, "the preview opened the database read-only");
  readOnly.mock.restore();
  assert.deepEqual(preview.structuredContent.jobs.map((j: { id: string }) => j.id), ["old"]);
  assert.deepEqual(ids(), ["old"]);
  const pruned = await f.call("prune", { older_than: "30d" });
  assert.equal(pruned.isError, undefined, textOf(pruned));
  assert.deepEqual(ids(), []);
  assert(rex.calls().some((c) => c === "[block][inspect][parent]"), rex.calls().join("\n"));

  symlinkSync(state, join(f.root, "link"));
  process.env.REX_PACK_STATE_DIR = join(f.root, "link");
  const linked = await f.call("prune", { dry_run: true });
  assert.equal(linked.isError, true);
  assert.match(textOf(linked), /link is not a plain folder; nothing was pruned/);
});

// ---------------------------------------------------------------------------------------------
// 9. The real stdio server: `node dist/cli.js mcp`

const CLI = join(REPO, "dist", "cli.js");
const VALID_BLOCK = "block:stdio-parent";

function stdioRoot(t: TestContext) {
  assert(existsSync(CLI), "build first: npm run build");
  assert(statSync(CLI).mtimeMs >= statSync(join(REPO, "src", "mcp", "tools.ts")).mtimeMs, "dist is older than src/mcp: npm run build");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-stdio-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rex = fakeRexBin(root, [VALID_BLOCK, "block:child"]);
  // Explicit: StdioClientTransport passes only a few variables through by default, never REX_BLOCK.
  const env: Record<string, string> = {
    PATH: `${rex.bin}:/usr/bin:/bin`, HOME: root, REX_PACK_STATE_DIR: join(root, "state"),
    REX_PACK_CONFIG: join(root, "config.json"), XDG_CONFIG_HOME: join(root, "xdg"),
  };
  return { root, rex, env };
}

/** Connect over stdio, recording any protocol error and every signal the transport sends the child. */
async function stdioClient(t: TestContext, env: Record<string, string>, cwd: string) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], env, cwd, stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
  const client = new Client({ name: "stdio-test", version: "0.0.0" });
  const errors: Error[] = [];
  client.onerror = (e) => errors.push(e);
  await client.connect(transport);
  const child = (transport as unknown as { _process: ChildProcess })._process;
  const signals: unknown[] = [];
  const kill = child.kill.bind(child);
  child.kill = (signal?: NodeJS.Signals | number) => { signals.push(signal); return kill(signal); };
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  let closed = false;
  /** Close stdin the way a client does and check the server exited by itself, with code 0. */
  const shutdown = async () => {
    closed = true;
    const started = Date.now();
    await client.close();
    const [code, signal] = await exited;
    assert.deepEqual({ code, signal, signals }, { code: 0, signal: null, signals: [] }, stderr);
    assert(Date.now() - started < 2000, "exited before the transport would escalate to SIGTERM");
  };
  t.after(async () => { if (!closed) await client.close(); });
  return { client, errors, shutdown, stderr: () => stderr };
}

test("stdio: no REX_BLOCK serves an empty server and never runs rex", async (t) => {
  const s = stdioRoot(t);
  const { client, shutdown } = await stdioClient(t, s.env, s.root);
  assert.equal(client.getInstructions(), undefined);
  assert.deepEqual(client.getServerCapabilities(), {});
  await assert.rejects(client.listTools(), /Method not found/);
  await shutdown();
  assert.deepEqual(s.rex.calls(), []);
});

test("stdio: a bogus REX_BLOCK runs rex once, literally after --, and serves an empty server", async (t) => {
  const s = stdioRoot(t);
  const { client, shutdown } = await stdioClient(t, { ...s.env, REX_BLOCK: "block:bogus-id" }, s.root);
  assert.equal(client.getInstructions(), undefined);
  assert.deepEqual(client.getServerCapabilities(), {});
  await assert.rejects(client.listTools(), /Method not found/);
  await shutdown();
  assert.deepEqual(s.rex.calls(), ["[block][inspect][--autostart=false][--json][--][block:bogus-id]"]);
});

test("stdio: a confirmed REX_BLOCK serves 20 tools and the skill, with clean protocol frames through tool calls", async (t) => {
  const s = stdioRoot(t);
  const { client, errors, shutdown, stderr } = await stdioClient(t, { ...s.env, REX_BLOCK: VALID_BLOCK }, s.root);
  assert.equal(client.getInstructions(), INSTRUCTIONS);
  const tools = (await client.listTools()).tools.map((tool) => tool.name);
  assert.deepEqual([...tools].sort(), [...TOOL_NAMES].sort());
  assert.equal(tools.length, 20);
  const read = await client.readResource({ uri: SKILL_URI });
  assert.equal((read.contents[0] as { text: string }).text, SKILL_TEXT());
  const ls = (await client.callTool({ name: "ls", arguments: { all: true } })) as ToolResult;
  assert.equal(ls.isError, undefined, textOf(ls));
  assert.deepEqual(ls.structuredContent, { jobs: [] });
  const workers = (await client.callTool({ name: "workers", arguments: { check: true } })) as ToolResult;
  assert.equal(workers.isError, undefined, textOf(workers));
  const config = (await client.callTool({ name: "config", arguments: {} })) as ToolResult;
  assert.deepEqual(config.structuredContent, { path: s.env.REX_PACK_CONFIG, config: {} });
  const bad = (await client.callTool({ name: "status", arguments: { job: "missing-id" } })) as ToolResult;
  assert.equal(bad.isError, true);
  assert.deepEqual(errors, [], `stdout carried something other than protocol frames: ${stderr()}`);
  await shutdown();
  assert.deepEqual(s.rex.calls()[0], `[block][inspect][--autostart=false][--json][--][${VALID_BLOCK}]`);
});

test("stdio: stdin EOF during an active wait aborts the wait and exits 0 with no signal", async (t) => {
  const s = stdioRoot(t);
  mkdirSync(join(s.root, "state", "jobs"), { recursive: true });
  const store = new Store(join(s.root, "state", "jobs.sqlite"));
  insertJob(store, s.root, "held", {
    status: "running", block_id: "block:child", parent_block: VALID_BLOCK, finished_at: null, job_dir: join(s.root, "state", "jobs", "held"),
  });
  store.close();
  const child = spawn(process.execPath, [CLI, "mcp"], { env: { ...s.env, REX_BLOCK: VALID_BLOCK }, cwd: s.root, stdio: ["pipe", "pipe", "pipe"] });
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
  const frames: Array<Record<string, unknown>> = [];
  const garbage: string[] = [];
  let buffer = "";
  child.stdout.on("data", (d: Buffer) => {
    buffer += d.toString();
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      try {
        const frame = JSON.parse(line);
        if (frame.jsonrpc !== "2.0") garbage.push(line);
        frames.push(frame);
      } catch {
        garbage.push(line);
      }
    }
  });
  const send = (frame: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "eof", version: "0" } } });
  await until(() => frames.find((f) => f.id === 1), "initialize reply");
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "wait", arguments: { jobs: ["held"], timeout: "60s" }, _meta: { progressToken: "eof" } } });
  // The wait is live once it is asking Rex about the worker's pane.
  await until(() => s.rex.calls().some((c) => c.includes("[block:child]")), "the wait polling the pane");
  await sleep(200);
  assert.equal(frames.some((f) => f.id === 2), false, "the wait is still running");
  const started = Date.now();
  child.stdin.end();
  const [code, signal] = await Promise.race([
    exited, sleep(8000).then(() => { throw new Error(`no exit after stdin EOF: ${stderr}`); }),
  ]);
  assert.deepEqual({ code, signal }, { code: 0, signal: null }, stderr);
  assert(Date.now() - started < 5000, `took ${Date.now() - started}ms`);
  assert.deepEqual(garbage, [], "stdout carried only protocol frames");
  // Ending the session is not cancelling the job.
  const after = Store.readOnly(join(s.root, "state", "jobs.sqlite"));
  try {
    assert.equal(after.get("held").status, "running");
  } finally {
    after.close();
  }
  assert.equal(existsSync(stopRecordPath(join(s.root, "state"), "held")), false);
});

// ---------------------------------------------------------------------------------------------
// 10. Round 1 review regressions

test("R1-1: argv masking keeps ordinary flags and masks credential values, quoted or dash-prefixed", () => {
  assert.deepEqual(
    maskArgs(["--verbose", "--api-key", "v1", "--password", "-dash-secret", "--max-tokens", "4096", "--author", "alice",
      "--auth-mode", "oauth", "OPENAI_API_KEY=v2", "MAX_TOKENS=5", "-c", "api_key=v3", "--token=v4"]),
    ["--verbose", "--api-key", "***", "--password", "***", "--max-tokens", "4096", "--author", "alice",
      "--auth-mode", "oauth", "OPENAI_API_KEY=***", "MAX_TOKENS=5", "-c", "api_key=***", "--token=***"],
  );
  assert.equal(maskArgText('args ["--verbose","--api-key","hunter2"] were read'), 'args ["--verbose","--api-key","***"] were read');
  assert.equal(maskArgText(`'["--password","-dash-secret"]'`), `'["--password","***"]'`);
  const text = sanitizeText(`ran --api-key "hunter2 two" --token='hunter2' --verbose --access-token hunter2 --password -dash-secret`);
  assert.equal(text, `ran --api-key "***" --token='***' --verbose --access-token *** --password ***`);
});

test("R1-1: launch advice after an ordinary flag is masked in notices, the job detail, status, and ls", async (t) => {
  const f = await fixture(t);
  f.ctx.config = {
    workers: { codex: { transport: "pane", args: ["-c", "service_tier=priority", "--verbose", "--api-key", "hunter2", "--password", "-dash-secret"] } },
  };
  const leaks = (r: ToolResult, what: string) => {
    noSecrets(r, what);
    assert.doesNotMatch(everything(r), /dash-secret/, `${what} leaked the dash-prefixed value`);
  };
  const r = await f.call("launch", f.launchArgs());
  assert.equal(r.isError, undefined, textOf(r));
  leaks(r, "launch");
  assert.match(r.structuredContent.notices[0], /\["--verbose","--api-key","\*\*\*","--password","\*\*\*"\]/);
  const id = r.structuredContent.job.id;
  assert.match(r.structuredContent.job.detail, /were read as speed priority/);
  assert.doesNotMatch(f.ctx.store.get(id).detail ?? "", /hunter2|dash-secret/, "the stored detail is masked at the source");
  leaks(await f.call("status", { job: id }), "status");
  leaks(await f.call("ls", { all: true }), "ls");
  // The terminal still gets advice it can run.
  assert.match((await f.cli(["launch", "-w", "codex", "-d", f.workdir, "-t", "x", "--trust"])).err, /hunter2/);
});

test("R1-2: a pane status file's outcome is never projected; a host failure keeps only its typed fields", async (t) => {
  const f = await fixture(t);
  const job = await f.launch();
  f.rex.rec = {
    state: "idle", app: "codex", updated_at: "2026-01-01T00:00:01Z",
    outcome: { status: "error", failure: { class: "provider", message: "m", secret: "opaque-pw" }, extra: "opaque-pw" },
  } as never;
  const r = await f.call("status", { job: job.id });
  assert.equal(r.isError, undefined, textOf(r));
  assert.doesNotMatch(everything(r), /opaque-pw/);
  assert.equal("outcome" in r.structuredContent.pane, false);
  assert.deepEqual(projectPane({
    alive: true, extra: "opaque-pw", requests: [{ id: "r" }],
    outcome: {
      status: "error", detail: "d", turn: 1, nested: { a: "opaque-pw" }, model: { value: "opaque-pw" },
      failure: { class: "provider", message: "m", code: null, retryable: false, secret: "opaque-pw", resetAt: { x: "opaque-pw" } },
    },
  }, "host"), { alive: true, outcome: { status: "error", detail: "d", turn: 1, failure: { class: "provider", message: "m", code: null, retryable: false } } });
});

test("R1-3: an error after the split returns the durable job and its pane instead of a bare error", async (t) => {
  const f = await fixture(t);
  f.rex.status = async () => JSON.parse("not a status record");
  for (const tool of ["launch", "run"] as const) {
    const before = f.ctx.store.list().length;
    const r = await f.call(tool, f.launchArgs(tool === "run" ? { timeout: "1s" } : {}));
    assert.equal(r.isError, undefined, textOf(r));
    const job = r.structuredContent.job;
    assert.match(r.structuredContent.launch_error, /JSON/);
    assert.equal(f.ctx.store.list().length, before + 1);
    const stored = f.ctx.store.get(job.id);
    assert.equal(stored.status, "launching", "delivery is unknown, so the row stays launching");
    assert(stored.block_id, "the pane that opened is recorded");
    assert.equal(job.block_id, stored.block_id);
    if (tool === "run") assert.equal(r.structuredContent.outcome, "running");
  }
  // The CLI keeps its contract: exit 2, nothing on stdout, the original diagnostic on stderr.
  for (const cmd of ["launch", "run"] as const) {
    const cli = await f.cli([cmd, "-w", "codex", "-d", f.workdir, "-t", "x", "--trust", ...(cmd === "run" ? ["--timeout", "1s"] : [])]);
    assert.equal(cli.code, 2, cmd);
    assert.equal(cli.out, "", cmd);
    assert.match(cli.err, /^rex-pack: .*is not valid JSON\n$/, cmd);
  }
});

test("R1-4: cancelling run or launch while roots/list is pending starts nothing; after the launch began, the worker keeps running", async (t) => {
  let roots: () => unknown[] | Promise<unknown[]> = () => [];
  const f = await fixture(t, undefined, undefined, { roots: () => roots() });
  for (const tool of ["run", "launch"] as const) {
    const asked = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<unknown[]>();
    roots = () => { asked.resolve(); return reply.promise; };
    const cancel = new AbortController();
    const pending = f.call(tool, { worker: "codex", task: "x", trust: true, ...(tool === "run" ? { timeout: "0ms", keep: true } : {}) },
      { signal: cancel.signal });
    await asked.promise;
    cancel.abort();
    await assert.rejects(pending, /abort/i);
    reply.resolve([{ uri: pathToFileURL(f.workdir).href }]);
    await f.made.drain();
    assert.equal(f.ctx.store.list().length, 0, `${tool}: no job after a cancelled call`);
  }

  // Cancelled once the launch has begun: the launch completes and the worker is left running.
  const opening = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const open = f.rex.open.bind(f.rex);
  f.rex.open = async (o) => { opening.resolve(); await gate.promise; return await open(o); };
  const cancel = new AbortController();
  const pending = f.call("run", f.launchArgs({ timeout: "30s" }), { signal: cancel.signal });
  await opening.promise;
  cancel.abort();
  await assert.rejects(pending, /abort/i);
  gate.resolve();
  await f.made.drain();
  const [job] = f.ctx.store.list();
  assert(job && job.block_id, "the launched job keeps its pane");
  assert.notEqual(job.status, "cancelled");
  assert.equal(existsSync(stopRecordPath(f.stateDir, job.id)), false);
});

test("R1-5: stdin EOF during a delayed split finishes the launch, releases layout.lock, aborts observation, and exits 0", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-drain-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "work"));
  mkdirSync(join(root, "state", "jobs"), { recursive: true });
  const script = join(root, "server.ts");
  const src = (path: string) => JSON.stringify(pathToFileURL(join(REPO, path)).href);
  writeFileSync(script, `
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { runMcpServer } from ${src("src/mcp/index.ts")};
import { FakeClock, FakeRex } from ${src("test/fake-rex.ts")};
const root = process.argv[2];
const clock = new FakeClock();
const rex = new FakeRex(clock);
const open = rex.open.bind(rex);
rex.open = async (o) => { writeFileSync(root + "/split-started", ""); await sleep(1500); return await open(o); };
const usage = (_config, o) => new Promise((_, reject) => o.signal.addEventListener("abort", () => reject(new Error("aborted"))));
process.exitCode = await runMcpServer({
  env: {}, parentBlock: "parent", parentCwd: root + "/work", stateDir: () => root + "/state", verifyBlock: async () => "open",
  rexFactory: () => rex, loadConfig: () => ({ workers: { codex: { transport: "pane" } } }), usage,
  ctxExtras: { clock, skipInstallCheck: true },
});
`);
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", script, root], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
  const frames: Array<Record<string, any>> = [];
  let buffer = "";
  child.stdout.on("data", (d: Buffer) => {
    buffer += d.toString();
    for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
      frames.push(JSON.parse(buffer.slice(0, i)));
      buffer = buffer.slice(i + 1);
    }
  });
  const send = (frame: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "drain", version: "0" } } });
  await until(() => frames.find((f) => f.id === 1), "initialize reply", 15_000);
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "usage", arguments: {} } });
  send({ id: 3, method: "tools/call", params: { name: "launch", arguments: { worker: "codex", task: "x", dir: join(root, "work"), trust: true } } });
  await until(() => existsSync(join(root, "split-started")), "the split to start", 15_000);
  assert.notEqual(readLockClaim(join(root, "state", "layout.lock")), null, "the launch holds the layout lock during the split");
  child.stdin.end();
  const [code, signal] = await Promise.race([exited, sleep(15_000).then(() => { throw new Error(`no exit: ${stderr}`); })]);
  assert.deepEqual({ code, signal }, { code: 0, signal: null }, stderr);
  const usageReply = frames.find((f) => f.id === 2);
  assert.equal(usageReply?.result?.isError, true, "the usage call was aborted, not left hanging");
  const launched = frames.find((f) => f.id === 3)?.result?.structuredContent?.job;
  assert(launched, `the launch replied with its job: ${JSON.stringify(frames)}`);
  assert.equal(readLockClaim(join(root, "state", "layout.lock")), null, "layout.lock was released");
  const store = Store.readOnly(join(root, "state", "jobs.sqlite"));
  try {
    const row = store.get(launched.id);
    assert.equal(row.block_id, "block:w1", "the opened pane is recorded");
    assert.notEqual(row.status, "launching");
  } finally {
    store.close();
  }
});

test("R1-6: a relative wrapper under the first root is found the same way by workers and by a launch without dir", async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-wrapper-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const project = join(base, "project");
  const parent = join(base, "parent");
  mkdirSync(join(project, "tools"), { recursive: true });
  mkdirSync(parent);
  const wrapper = join(project, "tools", "codex");
  writeFileSync(wrapper, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const rex = new FakeRex(new FakeClock());
  let config: Config = { workers: { codex: { command: "./tools/codex", transport: "pane" } } };
  const stateDir = join(base, "state");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  // No skipInstallCheck: the pane launch's own install check runs.
  const { call } = await connect(t, {
    env: {}, parentBlock: "parent", parentCwd: parent, verifyBlock: async () => "open", rexFactory: () => rex,
    stateDir: () => stateDir, loadConfig: () => config, ctxExtras: { clock: rex.clock },
  }, { roots: () => [{ uri: pathToFileURL(project).href }] });
  const codex = (r: ToolResult) => r.structuredContent.workers.find((w: { name: string }) => w.name === "codex");
  assert.equal(codex(await call("workers")).installed, true);
  const pane = await call("launch", { worker: "codex", task: "x", trust: true });
  assert.equal(pane.isError, undefined, textOf(pane));
  assert.equal(rex.opened[0]!.command, wrapper, "the pane runs the file the check found");
  // From the parent's folder neither finds it.
  assert.equal(codex(await call("workers", { dir: parent })).installed, false);
  const elsewhere = await call("launch", { worker: "codex", task: "x", trust: true, dir: parent });
  assert.equal(elsewhere.isError, true);
  assert.match(textOf(elsewhere), /isn't installed here/);

  // A structured launch gets the same resolved file.
  config = { workers: { codex: { command: "./tools/codex" } } };
  const seen: string[] = [];
  t.mock.method(HostTransport.prototype, "launch", async (_job: Job, spec: { worker: { command: string } }) => {
    seen.push(spec.worker.command);
    return { ok: false, block: null, status: "error", detail: "stopped by the test" };
  });
  const host = await call("launch", { worker: "codex", task: "x", trust: true });
  assert.equal(host.isError, undefined, textOf(host));
  assert.deepEqual(seen, [wrapper]);
});

test("R1-7: a manual resume ends at its deadline or cancellation while the job's lock is held, and while a provider exits", async (t) => {
  const f = await fixture(t);
  const job = await f.launch();
  const lock = paneLockDirectory(f.stateDir, job.id);
  const release = await takeLock(lock);
  try {
    let started = Date.now();
    const timed = await f.call("resume", { job: job.id, timeout: "100ms" });
    assert(Date.now() - started < 1000, `took ${Date.now() - started}ms`);
    assert.equal(timed.isError, undefined, textOf(timed));
    assert.equal(timed.structuredContent.resumed, false);
    assert.match(timed.structuredContent.reason, /ran out of time/);

    const cancel = new AbortController();
    const pending = f.call("resume", { job: job.id, timeout: "30s" }, { signal: cancel.signal });
    await sleep(100);
    cancel.abort();
    await assert.rejects(pending, /abort/i);
    started = Date.now();
    await f.made.drain();
    assert(Date.now() - started < 1000, "the server stopped waiting for the lock once the client cancelled");
  } finally {
    release();
  }
  assert.equal(readLockClaim(lock), null, "no resume took the lock after it gave up");

  // A host whose provider exited but which still answers alive: the grace period ends at the deadline.
  const host = insertJob(f.ctx.store, f.root, "exiting-host", {
    transport: "host", status: "running", turn: 1, host_epoch: 1, finished_at: null, job_dir: join(f.stateDir, "jobs", "exiting-host"),
  });
  let polls = 0;
  t.mock.method(HostTransport.prototype, "events", () => [{ type: "turn.ended", turn: 1, interruptionReason: "provider_exited" }]);
  t.mock.method(HostTransport.prototype, "live", async () => { polls++; return { alive: true, requests: [] }; });
  const started = Date.now();
  const exiting = await f.call("resume", { job: host.id, timeout: "150ms" });
  assert.equal(exiting.isError, undefined, textOf(exiting));
  assert(Date.now() - started < 1500, `took ${Date.now() - started}ms with a 150ms deadline (${polls} polls)`);
  assert.equal(exiting.structuredContent.resumed, false);
});

test("R1-8: a resume refused by a live host reports its blocked status and pending requests, like status", async (t) => {
  const f = await fixture(t);
  const host = insertJob(f.ctx.store, f.root, "live-host", {
    transport: "host", status: "running", turn: 1, host_epoch: 1, finished_at: null, job_dir: join(f.stateDir, "jobs", "live-host"),
  });
  const request = { id: "r1", seq: 1, turn: 1, blocking: true, kind: "command", title: "Continue?" };
  t.mock.method(HostTransport.prototype, "events", () => []);
  t.mock.method(HostTransport.prototype, "live", async () => ({ alive: true, requests: [request] }));
  const status = await f.call("status", { job: host.id });
  assert.equal(status.structuredContent.job.status, "blocked");
  const refused = await f.call("resume", { job: host.id });
  assert.equal(refused.isError, undefined, textOf(refused));
  assert.equal(refused.structuredContent.resumed, false);
  assert.equal(refused.structuredContent.outcome, "blocked");
  assert.equal(refused.structuredContent.job.status, "blocked");
  assert.deepEqual(refused.structuredContent.job.requests.map((r: { id: string }) => r.id), ["r1"]);
  // The CLI's refusal keeps its shape: no requests list.
  const cli = await f.cli(["resume", host.id]);
  assert.equal(cli.code, 1);
  assert.equal("requests" in JSON.parse(cli.out), false);
});

test("R1-9: a clean report keeps prose, ordinary flags, and Markdown links; credentials are still masked", async (t) => {
  const f = await fixture(t);
  const job = await f.launch();
  f.ctx.store.update(job.id, { status: "done", finished_at: new Date().toISOString() });
  const clean = [
    "Basic checks passed.",
    "Basic JavaScript and internationalization work.",
    "Use --max-tokens 4096 with --author alice and --auth-mode oauth.",
    "See [tests](https://example.com/page#tests).",
    "And (https://example.com/a/b), then [L10](https://example.com/f.ts#L10-L20).",
  ].join("\n") + "\n";
  writeFileSync(resultPath(f.ctx.store.get(job.id)), clean);
  const r = await f.call("result", { job: job.id, keep: true });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(textOf(r), clean);
  assert.equal(r.structuredContent.text, clean);
  assert.equal(sanitizeText("[x](https://h.example/p?sig=abc). And https://h.example/#access_token=abc"), "[x](https://h.example/p). And https://h.example/");
  assert.equal(sanitizeText("Authorization: Basic dXNlcjpwYXNz"), "Authorization: ***");
  assert.equal(sanitizeText("curl with Basic dXNlcjpwYXNz now"), "curl with Basic *** now");
  assert.equal(sanitizeText("Basic YWxhZGRpbjpvcGVuc2VzYW1l"), "Basic ***");
});

test("R1-10: an unparseable config file never reaches a tool result", async (t) => {
  saveEnv(t, "REX_PACK_CONFIG");
  const f = await fixture(t, undefined, undefined, { realConfig: true });
  const path = join(f.root, "config.json");
  process.env.REX_PACK_CONFIG = path;
  writeFileSync(path, '{"workers": PlainMarkerValue_R1, "x": 1}');
  for (const [tool, args] of [["usage", {}], ["config", {}], ["workers", {}], ["launch", f.launchArgs()], ["ls", {}], ["playbooks", {}]] as const) {
    const r = await f.call(tool, args);
    assert.equal(r.isError, true, tool);
    assert.doesNotMatch(everything(r), /PlainMarker/, `${tool} echoed the file`);
    assert.match(textOf(r), /invalid rex-pack config/, tool);
    assert(textOf(r).includes(path), tool);
  }
});

test("R1-11/R1-17: prune opens no database when the config can't load, and refuses a linked state folder spelled with /.", async (t) => {
  saveEnv(t, "REX_PACK_STATE_DIR");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-prune-r1-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  mkdirSync(join(state, "jobs"), { recursive: true });
  new Store(join(state, "jobs.sqlite")).close();
  process.env.REX_PACK_STATE_DIR = state;
  const { call } = await connect(t, {
    env: {}, parentBlock: "parent", parentCwd: root, verifyBlock: async () => "open",
    loadConfig: () => { throw new Error("broken config"); },
  });
  const readOnly = t.mock.method(Store, "readOnly");
  const failed = await call("prune", { dry_run: true });
  assert.equal(failed.isError, true);
  assert.match(textOf(failed), /invalid rex-pack config/);
  assert.equal(readOnly.mock.callCount(), 0, "the database was never opened");
  readOnly.mock.restore();

  assert.equal(stateEntry("/a/link/."), "/a/link");
  assert.equal(stateEntry("/a/link/./"), "/a/link");
  assert.equal(stateEntry("/a/link//"), "/a/link");
  assert.equal(stateEntry("/"), "/");
  symlinkSync(state, join(root, "link"));
  for (const spelling of ["link/.", "link/./", "link/"]) {
    process.env.REX_PACK_STATE_DIR = join(root, spelling);
    const linked = await call("prune", { dry_run: true });
    assert.equal(linked.isError, true, spelling);
    assert.match(textOf(linked), /is not a plain folder; nothing was pruned/, spelling);
  }
});

test("R1-12: a malformed roots entry is skipped, not a reason to ignore the valid ones after it", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-roots-r1-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const valid = join(root, "valid");
  mkdirSync(valid);
  const { made } = await connect(t, { env: {}, parentBlock: "parent", verifyBlock: async () => "open", parentCwd: root }, {
    roots: () => [null, "file:///", 7, { name: "no uri" }, { uri: pathToFileURL(valid).href }],
  });
  assert.equal(await firstRootDir(made.server), valid);
  assert.equal(await made.caller!.resolveDefaultDir(), valid);
});

test("R1-13: result returns the job with no pane once it closed the pane", async (t) => {
  const f = await fixture(t, { turns: [{ report: "done" }] });
  const job = await f.launch();
  await f.call("wait", { jobs: [job.id] });
  const r = await f.call("result", { job: job.id });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(f.ctx.store.get(job.id).block_id, null);
  assert.equal(r.structuredContent.job.block_id, null);
});

test("R1-14: a blank task or worker is refused before anything launches", async (t) => {
  const f = await fixture(t);
  for (const tool of ["launch", "run"] as const) {
    for (const args of [{ task: " \n\t" }, { worker: "  " }]) {
      const r = await f.call(tool, f.launchArgs(args));
      assert.equal(r.isError, true, `${tool} ${JSON.stringify(args)}`);
    }
  }
  assert.equal(f.ctx.store.list().length, 0);
  const kept = await f.call("launch", f.launchArgs({ task: "  indented\n\ttask  " }));
  assert.equal(kept.isError, undefined, textOf(kept));
});

test("R1-15: a sign-in check ends at its timeout even when a helper keeps the output pipe open", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-probe-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wrapper = join(root, "codex");
  // Exits at once and succeeds, but leaves a helper holding stdout for 4 seconds.
  writeFileSync(wrapper, "#!/bin/sh\n/bin/sleep 4 &\nexit 0\n", { mode: 0o755 });
  const worker = resolveWorker("codex", { workers: { codex: { command: wrapper } } });
  const started = Date.now();
  const check = await checkWorker(worker, { installed: true, timeoutMs: 300 });
  const took = Date.now() - started;
  assert.deepEqual(check, { status: "unverified" });
  assert(took < 2000, `took ${took}ms with a 300ms timeout`);
});

// ---------------------------------------------------------------------------------------------
// 11. Round 2 review regressions

/** A stdio server script whose fake Rex split takes `splitMs`, recording its exit code when it exits normally. */
function slowSplitServer(t: TestContext, splitMs: number): { root: string; script: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-close-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "work"));
  mkdirSync(join(root, "state", "jobs"), { recursive: true });
  const script = join(root, "server.ts");
  const src = (path: string) => JSON.stringify(pathToFileURL(join(REPO, path)).href);
  writeFileSync(script, `
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { runMcpServer } from ${src("src/mcp/index.ts")};
import { FakeClock, FakeRex } from ${src("test/fake-rex.ts")};
const root = process.argv[2];
process.on("exit", (code) => writeFileSync(root + "/exit-code", String(code)));
const clock = new FakeClock();
const rex = new FakeRex(clock);
const open = rex.open.bind(rex);
rex.open = async (o) => { writeFileSync(root + "/split-started", ""); await sleep(${splitMs}); return await open(o); };
process.exitCode = await runMcpServer({
  env: {}, parentBlock: "parent", parentCwd: root + "/work", stateDir: () => root + "/state", verifyBlock: async () => "open",
  rexFactory: () => rex, loadConfig: () => ({ workers: { codex: { transport: "pane" } } }),
  ctxExtras: { clock, skipInstallCheck: true },
});
`);
  return { root, script };
}

test("R2-1: SDK client.close() during a split longer than its 2s SIGTERM grace still finishes the launch and exits 0", async (t) => {
  const { root, script } = slowSplitServer(t, 2500);
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["--experimental-strip-types", "--no-warnings", script, root], cwd: root, stderr: "pipe",
  });
  const client = new Client({ name: "close-test", version: "0" });
  await client.connect(transport);
  const launched = client.callTool({ name: "launch", arguments: { worker: "codex", task: "x", dir: join(root, "work"), trust: true } })
    .then(() => undefined, () => undefined);
  await until(() => existsSync(join(root, "split-started")), "the split to start", 15_000);
  assert.notEqual(readLockClaim(join(root, "state", "layout.lock")), null, "the launch holds the layout lock during the split");
  const started = Date.now();
  // Ends stdin, sends SIGTERM after 2s, and SIGKILL after 4s: the split ends at about 2.5s.
  await client.close();
  await launched;
  const took = Date.now() - started;
  assert(took >= 2000 && took < 4000, `closed after ${took}ms`);
  assert.equal(readFileSync(join(root, "exit-code"), "utf8"), "0", "the server exited by itself, not by SIGTERM");
  assert.equal(readLockClaim(join(root, "state", "layout.lock")), null, "layout.lock was released");
  const store = Store.readOnly(join(root, "state", "jobs.sqlite"));
  try {
    const [row] = store.list();
    assert(row, "the launch recorded its job");
    assert.equal(row.block_id, "block:w1", "the opened pane is recorded");
    assert.notEqual(row.status, "launching");
  } finally {
    store.close();
  }
});

test("R2-2: a manual resume that ends at the layout lock opens no pane and keeps the epoch, by deadline or cancellation", async (t) => {
  const f = await fixture(t, resumableScript(), undefined, { perBlock: true });
  const id = await interrupted(f);
  const specEpoch = () => JSON.parse(readFileSync(join(hostDirectory(f.stateDir, id), "spec.json"), "utf8")).epoch;
  const snapshot = () => ({ opens: f.rex.opened.length, epoch: f.ctx.store.get(id).host_epoch, spec: specEpoch(), status: f.ctx.store.get(id).status });
  const before = snapshot();
  const release = await takeLock(join(f.stateDir, "layout.lock"));
  try {
    const started = Date.now();
    const timed = await f.call("resume", { job: id, timeout: "300ms" });
    assert(Date.now() - started < 1500, `took ${Date.now() - started}ms`);
    assert.equal(timed.isError, undefined, textOf(timed));
    assert.equal(timed.structuredContent.resumed, false);
    assert.match(timed.structuredContent.reason, /ran out of time.*layout lock/);
    assert.deepEqual(snapshot(), before);

    const cancel = new AbortController();
    const pending = f.call("resume", { job: id, timeout: "30s" }, { signal: cancel.signal });
    await sleep(150);
    cancel.abort();
    await assert.rejects(pending, /abort/i);
    await f.made.drain();
    assert.deepEqual(snapshot(), before, "a cancelled resume opened nothing and wrote no new epoch");
  } finally {
    release();
  }
  await sleep(200);
  assert.deepEqual(snapshot(), before, "nothing opened once the lock was free either");
  // With the lock free the same job does resume: the lock was the only thing in the way.
  const resumed = await f.call("resume", { job: id, timeout: "20s" });
  assert.equal(resumed.structuredContent.resumed, true, textOf(resumed));
  assert.equal(specEpoch(), before.spec + 1);
});

test("R2-2: a resume refused at the job's lock answers from the stored row, with no extra liveness read", async (t) => {
  const f = await fixture(t);
  const host = insertJob(f.ctx.store, f.root, "locked-host", {
    transport: "host", status: "running", turn: 1, host_epoch: 1, finished_at: null, job_dir: join(f.stateDir, "jobs", "locked-host"),
  });
  const live = t.mock.method(HostTransport.prototype, "live", async () => {
    await sleep(300);
    return { alive: true, requests: [] };
  });
  const release = await takeLock(paneLockDirectory(f.stateDir, host.id));
  try {
    const started = Date.now();
    const r = await f.call("resume", { job: host.id, timeout: "25ms" });
    const took = Date.now() - started;
    assert.equal(r.isError, undefined, textOf(r));
    assert.equal(r.structuredContent.resumed, false);
    assert.equal(r.structuredContent.job.status, "running");
    assert.equal(live.mock.callCount(), 0, "no liveness read after the lock wait ended");
    assert(took < 250, `took ${took}ms with a 25ms deadline`);
  } finally {
    release();
  }
});

test("R2-3: --authorization in saved args is masked in config, launch, status, and the stored detail", async (t) => {
  saveEnv(t, "REX_PACK_CONFIG");
  const f = await fixture(t);
  process.env.REX_PACK_CONFIG = join(f.root, "config.json");
  const MARK = "OpaqueAuthR23";
  f.ctx.config = {
    workers: { codex: { transport: "pane", args: ["-c", "service_tier=priority", "--authorization", MARK, "--verbose"] } },
  };
  const clean = (r: ToolResult, what: string) => {
    assert.equal(r.isError, undefined, `${what}: ${textOf(r)}`);
    assert.doesNotMatch(everything(r), new RegExp(MARK), `${what} leaked the credential`);
  };
  const config = await f.call("config");
  clean(config, "config");
  assert.deepEqual(config.structuredContent.config.workers.codex.args, ["-c", "service_tier=priority", "--authorization", "***", "--verbose"]);
  const launched = await f.call("launch", f.launchArgs());
  clean(launched, "launch");
  assert.match(launched.structuredContent.notices[0], /--authorization","\*\*\*"/);
  const id = launched.structuredContent.job.id;
  assert.doesNotMatch(f.ctx.store.get(id).detail ?? "", new RegExp(MARK), "the stored migration detail is masked");
  clean(await f.call("status", { job: id }), "status");
  assert.equal(sanitizeText("--authorization Bearer OpaqueAuthR23"), "--authorization Bearer ***");
});

test("R2-3: a credential flag inside a Markdown code span is masked in both result forms; the markup is kept", async (t) => {
  const f = await fixture(t);
  const job = await f.launch();
  f.ctx.store.update(job.id, { status: "done", finished_at: new Date().toISOString() });
  writeFileSync(resultPath(f.ctx.store.get(job.id)), "Run `--api-key secret-val` and (`--token=secret-val2`) then `API_KEY=secret-val3`.\n");
  const r = await f.call("result", { job: job.id, keep: true });
  const expected = "Run `--api-key ***` and (`--token=***`) then `API_KEY=***`.\n";
  assert.equal(textOf(r), expected);
  assert.equal(r.structuredContent.text, expected);
});

test("R2-4: cancelling playbooks remove while roots/list is pending keeps the file", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-pb-cancel-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "playbooks");
  mkdirSync(dir);
  const book = join(dir, "fixture.md");
  writeFileSync(book, "---\ndescription: Fixture\nroles:\n  plan: { worker: claude, effort: high }\n---\nBody.\n");
  const asked = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<unknown[]>();
  const { call, made } = await connect(t, {
    env: {}, parentBlock: "parent", verifyBlock: async () => "open", parentCwd: root, playbooksDir: dir, loadConfig: () => ({}),
  }, { roots: () => { asked.resolve(); return reply.promise; } });
  const cancel = new AbortController();
  const pending = call("playbooks", { action: "remove", name: "fixture" }, { signal: cancel.signal });
  await asked.promise;
  cancel.abort();
  await assert.rejects(pending, /abort/i);
  reply.resolve([{ uri: pathToFileURL(root).href }]);
  await made.drain();
  assert.equal(existsSync(book), true, "the cancelled removal deleted nothing");
});

test("R2-5: a run whose report can't be read returns its durable job ID and the failed stage", async (t) => {
  const f = await fixture(t);
  f.rex.onChanged = () => {
    const target = f.ctx.store.list()[0];
    if (target?.sent_at && !existsSync(resultPath(target))) {
      mkdirSync(resultPath(target), { recursive: true });
      f.rex.report("done");
    }
  };
  const r = await f.call("run", f.launchArgs({ timeout: "5s" }));
  f.rex.onChanged = undefined;
  assert.equal(r.isError, undefined, textOf(r));
  const [row] = f.ctx.store.list();
  assert(row);
  assert.equal(r.structuredContent.job.id, row.id);
  assert.equal(r.structuredContent.stage, "result");
  assert.match(r.structuredContent.error, /EISDIR/);
  assert.equal(r.structuredContent.launch_error, undefined);
  assert.equal(r.structuredContent.job.status, "done");
  assert.equal(r.structuredContent.result, null);
  assert.equal(f.ctx.store.list().length, 1, "nothing was launched twice");
});

test("R2-6: malformed Rex status and config args never echo their input; the post-split receipt survives", async (t) => {
  saveEnv(t, "REX_PACK_CONFIG");
  const f = await fixture(t);
  process.env.REX_PACK_CONFIG = join(f.root, "config.json");
  f.rex.status = async () => JSON.parse("OpaqueMarkR26 not json");
  const r = await f.call("launch", f.launchArgs());
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(typeof r.structuredContent.job.id, "string", "the receipt survives");
  assert.match(r.structuredContent.launch_error, /malformed JSON/);
  assert.doesNotMatch(everything(r), /OpaqueMark/);
  const status = await f.call("status", { job: r.structuredContent.job.id });
  assert.doesNotMatch(everything(status), /OpaqueMark/);
  const set = await f.call("config", { action: "set", key: "codex.args", value: "OpaqueMarkR26" });
  assert.equal(set.isError, true);
  assert.match(textOf(set), /args must be a valid JSON array of strings/);
  assert.doesNotMatch(everything(set), /OpaqueMark/);
  assert.equal(existsSync(process.env.REX_PACK_CONFIG), false, "nothing was saved");
});

test("R2-7/R2-11: short Basic credentials, quoted passwords with spaces, and adjacent Markdown links", async (t) => {
  // `ZGVtbzph` is base64 for the synthetic pair demo:a.
  for (const redact of [redactSecrets, sanitizeText]) {
    assert.equal(redact("curl -H 'Basic ZGVtbzph'"), "curl -H 'Basic ***'");
    assert.equal(redact("Authorization: Basic ZGVtbzph"), "Authorization: ***");
    assert.equal(redact("Basic checks passed."), "Basic checks passed.");
    assert.equal(redact("Basic auth and Basic JavaScript work."), "Basic auth and Basic JavaScript work.");
    assert.equal(redact('{"password": "two words", "user": "x"}'), '{"password": "***", "user": "x"}');
    assert.equal(redact("password='two words' ok"), "password='***' ok");
  }
  const links = "[a](https://example.com/1#a) [b](https://example.com/2#b)";
  const glued = "[a](https://example.com/1#a)[b](https://example.com/2#b), done.";
  assert.equal(sanitizeText(links), links);
  assert.equal(sanitizeText(glued), glued);
  assert.equal(redactSecrets(glued), "[a](https://example.com/1)[b](https://example.com/2), done.");
  // A query after a parenthesis that doesn't close a link is still dropped.
  assert.equal(sanitizeText("(https://h.example/p)?sig=abc"), "(https://h.example/p)");

  const f = await fixture(t);
  const job = await f.launch();
  f.ctx.store.update(job.id, { status: "done", finished_at: new Date().toISOString() });
  writeFileSync(resultPath(f.ctx.store.get(job.id)), `Basic ZGVtbzph\n{"password": "two words"}\n${links}\nBasic checks passed.\n`);
  const r = await f.call("result", { job: job.id, keep: true });
  const expected = `Basic ***\n{"password": "***"}\n${links}\nBasic checks passed.\n`;
  assert.equal(textOf(r), expected);
  assert.equal(r.structuredContent.text, expected);
});

test("R2-8: a bare command in a relative PATH entry under the first root is found the same way by workers and launch", async (t) => {
  saveEnv(t, "PATH");
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-relpath-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const project = join(base, "project");
  const parent = join(base, "parent");
  mkdirSync(join(project, "bin"), { recursive: true });
  mkdirSync(parent);
  const wrapper = join(project, "bin", "r2-local-cli");
  writeFileSync(wrapper, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env.PATH = `bin:${process.env.PATH}`;
  const rex = new FakeRex(new FakeClock());
  let config: Config = { workers: { codex: { command: "r2-local-cli", transport: "pane" } } };
  const stateDir = join(base, "state");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  const { call } = await connect(t, {
    env: {}, parentBlock: "parent", parentCwd: parent, verifyBlock: async () => "open", rexFactory: () => rex,
    stateDir: () => stateDir, loadConfig: () => config, ctxExtras: { clock: rex.clock },
  }, { roots: () => [{ uri: pathToFileURL(project).href }] });
  const codex = (r: ToolResult) => r.structuredContent.workers.find((w: { name: string }) => w.name === "codex");
  assert.equal(codex(await call("workers")).installed, true);
  const pane = await call("launch", { worker: "codex", task: "x", trust: true });
  assert.equal(pane.isError, undefined, textOf(pane));
  assert.equal(rex.opened[0]!.command, wrapper, "the pane runs the file workers found");

  config = { workers: { codex: { command: "r2-local-cli" } } };
  const seen: string[] = [];
  t.mock.method(HostTransport.prototype, "launch", async (_job: Job, spec: { worker: { command: string } }) => {
    seen.push(spec.worker.command);
    return { ok: false, block: null, status: "error", detail: "stopped by the test" };
  });
  const host = await call("launch", { worker: "codex", task: "x", trust: true });
  assert.equal(host.isError, undefined, textOf(host));
  assert.deepEqual(seen, [wrapper]);
});

test("R2-9/R2-5: the CLI run still throws a collection failure (exit 2, no stdout)", async (t) => {
  const f = await fixture(t);
  f.rex.onChanged = () => {
    const target = f.ctx.store.list()[0];
    if (target?.sent_at && !existsSync(resultPath(target))) {
      mkdirSync(resultPath(target), { recursive: true });
      f.rex.report("done");
    }
  };
  const cli = await f.cli(["run", "-w", "codex", "-d", f.workdir, "-t", "x", "--trust", "--timeout", "5s"]);
  f.rex.onChanged = undefined;
  assert.equal(cli.code, 2);
  assert.equal(cli.out, "");
  assert.match(cli.err, /EISDIR/);
});

test("R2-10: a refused resume keeps the CLI's stored-row contract while MCP reports the live status", async (t) => {
  const f = await fixture(t);
  const host = insertJob(f.ctx.store, f.root, "finished-live", {
    transport: "host", status: "running", turn: 1, host_epoch: 1, finished_at: null, job_dir: join(f.stateDir, "jobs", "finished-live"),
  });
  t.mock.method(HostTransport.prototype, "events", () => []);
  t.mock.method(HostTransport.prototype, "live", async () => ({
    alive: true, requests: [], outcome: { status: "done", detail: "turn finished", turn: 1, seq: 5 },
  }));
  const cli = await f.cli(["resume", host.id]);
  assert.equal(cli.code, 1, cli.err);
  const printed = JSON.parse(cli.out);
  assert.equal(printed.status, "running", "the CLI prints the stored row it judged");
  assert.equal(printed.resumed, false);
  assert.equal("requests" in printed, false);
  assert.match(cli.err, /was not resumed: the worker's host is still running/);
  const mcp = await f.call("resume", { job: host.id });
  assert.equal(mcp.isError, undefined, textOf(mcp));
  assert.equal(mcp.structuredContent.resumed, false);
  assert.equal(mcp.structuredContent.job.status, "done", "MCP shows the live status");
  assert.deepEqual(mcp.structuredContent.job.requests, []);
  assert.equal(f.ctx.store.get(host.id).status, "running", "a refusal never changes the row");
});

test("R2-12: a task's first-line indentation survives into brief.md", async (t) => {
  const f = await fixture(t);
  const task = "    first line\n    second line\n";
  const job = await f.launch({ task });
  const brief = readFileSync(briefPath(f.ctx.store.get(job.id)), "utf8");
  const section = brief.split("## Task\n\n")[1]!.split("\n\n## Report")[0];
  assert.equal(section, "    first line\n    second line");
});

test("R2-13: the sign-in probe's 128 KiB bound counts bytes of multibyte output", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-probe-bytes-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const output = join(root, "output.txt");
  // 96 Ki characters, 192 KiB of UTF-8: under the bound in characters, over it in bytes.
  writeFileSync(output, "é".repeat(96 * 1024));
  const wrapper = join(root, "codex");
  writeFileSync(wrapper, `#!/bin/sh\n/bin/cat '${output}'\nexit 0\n`, { mode: 0o755 });
  const worker = resolveWorker("codex", { workers: { codex: { command: wrapper } } });
  assert.deepEqual(await checkWorker(worker, { installed: true, timeoutMs: 5000 }), { status: "unverified" });
  // The same wrapper with small output is signed in, so the bound is what decided.
  writeFileSync(output, "é".repeat(1024));
  assert.deepEqual(await checkWorker(worker, { installed: true, timeoutMs: 5000 }), { status: "signed_in" });
});

test("R2-14: a resumed replacement still starting at the deadline keeps its startup reason", async (t) => {
  const f = await fixture(t, resumableScript(), undefined, { perBlock: true });
  const id = await interrupted(f);
  f.setScript(resumableScript({ openDelayMs: 5000 }));
  const r = await f.call("resume", { job: id, timeout: "1500ms" });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(r.structuredContent.resumed, true);
  assert.equal(typeof r.structuredContent.reason, "string");
  assert.match(r.structuredContent.reason, /replacement host/);
});

test("R2-14: MCP prune dry run refuses a linked state folder spelled with a literal terminal dot", async (t) => {
  saveEnv(t, "REX_PACK_STATE_DIR");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-prune-dot-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  mkdirSync(join(state, "jobs"), { recursive: true });
  new Store(join(state, "jobs.sqlite")).close();
  const link = join(root, "link");
  symlinkSync(state, link);
  const { call } = await connect(t, { env: {}, parentBlock: "parent", parentCwd: root, verifyBlock: async () => "open", loadConfig: () => ({}) });
  // Concatenated, not path.join: join would drop the dot before the server ever saw it.
  for (const suffix of ["/.", "/./", "/./."]) {
    process.env.REX_PACK_STATE_DIR = link + suffix;
    assert.equal(process.env.REX_PACK_STATE_DIR.endsWith(suffix), true);
    const r = await call("prune", { dry_run: true });
    assert.equal(r.isError, true, suffix);
    assert.match(textOf(r), /is not a plain folder; nothing was pruned/, suffix);
  }
});

test("R2-14: CLI run never scans state for a prune hint; CLI launch prints its receipt before scanning", async (t) => {
  const f = await fixture(t);
  const order: string[] = [];
  // The hosts folder is read only by the prune scan's size count: a pane launch never touches it.
  const scanned = join(f.stateDir, "hosts");
  const lstat = fs.lstatSync;
  fs.lstatSync = ((path: fs.PathLike, ...rest: unknown[]) => {
    if (String(path) === scanned) order.push("scan");
    return (lstat as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.lstatSync;
  syncBuiltinESMExports();
  t.after(() => {
    fs.lstatSync = lstat;
    syncBuiltinESMExports();
  });
  const cli = async (argv: string[]) => {
    order.length = 0;
    const code = await main(argv, {
      ctx: () => f.ctx, loadConfig: () => f.ctx.config,
      stdout: { write: () => { order.push("receipt"); return true; } }, stderr: { write: () => true },
    });
    return code;
  };
  f.rex.report("idle", { app: "codex" });
  await cli(["launch", "-w", "codex", "-d", f.workdir, "-t", "x", "--trust"]);
  // R3-12: the whole trace, so a scan before the receipt fails too.
  assert.deepEqual(order, ["receipt", "scan"], `launch: ${order.join(",")}`);
  await cli(["run", "-w", "codex", "-d", f.workdir, "-t", "x", "--trust", "--timeout", "0ms", "--keep"]);
  assert(order.includes("receipt"), `run printed: ${order.join(",")}`);
  assert.equal(order.includes("scan"), false, `run scanned: ${order.join(",")}`);
});

// ---------------------------------------------------------------------------------------------
// Round 3 review findings

test("R3-1: an auth scheme word before a separate --password never takes the password flag as its value", async (t) => {
  assert.deepEqual(maskArgs(["--auth", "basic", "--password", "my-secret"]), ["--auth", "***", "--password", "***"]);
  assert.deepEqual(maskArgs(["--auth-method", "basic", "--password", "my-secret"]), ["--auth-method", "basic", "--password", "***"]);
  assert.deepEqual(maskArgs(["--auth", "basic", "-p", "x"]), ["--auth", "***", "-p", "x"], "a short flag that names no credential is kept");
  assert.deepEqual(maskArgs(["--authorization", "Bearer", "v"]), ["--authorization", "***", "***"]);
  assert.equal(maskArgText(JSON.stringify(["--auth", "basic", "--password", "my-secret"])), JSON.stringify(["--auth", "***", "--password", "***"]));

  saveEnv(t, "REX_PACK_CONFIG");
  const f = await fixture(t);
  process.env.REX_PACK_CONFIG = join(f.root, "config.json");
  const MARK = "RoundThreeFixtureR31";
  for (const flag of ["--auth", "--auth-method"]) {
    f.ctx.config = { workers: { codex: { transport: "pane", args: ["-c", "service_tier=priority", flag, "basic", "--password", MARK] } } };
    const clean = (r: ToolResult, what: string) => {
      assert.equal(r.isError, undefined, `${flag} ${what}: ${textOf(r)}`);
      assert.doesNotMatch(everything(r), new RegExp(MARK), `${flag} ${what} leaked the password`);
    };
    clean(await f.call("config"), "config");
    const launched = await f.call("launch", f.launchArgs());
    clean(launched, "launch");
    const id = launched.structuredContent.job.id;
    assert.doesNotMatch(f.ctx.store.get(id).detail ?? "", new RegExp(MARK), `${flag}: the stored migration detail is masked`);
    clean(await f.call("status", { job: id }), "status");
  }
});

test("R3-2: a manual resume stalled in Rex pane lookups ends at its deadline or cancellation and releases both locks", async (t) => {
  const f = await fixture(t, resumableScript(), undefined, { perBlock: true });
  const id = await interrupted(f);
  const oldBlock = f.ctx.store.get(id).block_id!;
  const sibling = insertJob(f.ctx.store, f.root, "sibling", { block_id: "block:sibling", status: "running", finished_at: null });
  const specEpoch = () => JSON.parse(readFileSync(join(hostDirectory(f.stateDir, id), "spec.json"), "utf8")).epoch;
  const snapshot = () => ({ opens: f.rex.opened.length, epoch: f.ctx.store.get(id).host_epoch, spec: specEpoch() });
  const before = snapshot();
  const jobLock = paneLockDirectory(f.stateDir, id);
  const layoutLock = join(f.stateDir, "layout.lock");
  const stalls: Array<() => void> = [];
  t.after(() => { for (const release of stalls) release(); });
  const stall = () => new Promise<"open">((resolve) => stalls.push(() => resolve("open")));
  const lookup = f.rex.lookup.bind(f.rex);

  // The old pane's lookup stalls (the job lock is held).
  f.rex.lookup = async (block) => (block === oldBlock ? await stall() : await lookup(block));
  let started = Date.now();
  const old = await f.call("resume", { job: id, timeout: "150ms" });
  assert(Date.now() - started < 1000, `old-pane lookup: took ${Date.now() - started}ms`);
  assert.equal(old.structuredContent.resumed, false, textOf(old));
  assert.match(old.structuredContent.reason, /ran out of time/);
  assert.equal(readLockClaim(jobLock), null, "the job lock is released while the lookup is still stalled");
  assert.equal(readLockClaim(layoutLock), null);
  assert.deepEqual(snapshot(), before);

  // The old pane is gone and a sibling's lookup stalls (the job and layout locks are held).
  f.rex.lookup = async (block) => (block === oldBlock ? "gone" : block === sibling.block_id ? await stall() : await lookup(block));
  started = Date.now();
  const sib = await f.call("resume", { job: id, timeout: "150ms" });
  assert(Date.now() - started < 1000, `sibling lookup: took ${Date.now() - started}ms`);
  assert.equal(sib.structuredContent.resumed, false, textOf(sib));
  assert.match(sib.structuredContent.reason, /ran out of time/);
  assert.equal(readLockClaim(jobLock), null, "the job lock is released while the sibling lookup is still stalled");
  assert.equal(readLockClaim(layoutLock), null, "the layout lock is released too");
  assert.deepEqual(snapshot(), before);

  // Cancelling during the stalled sibling lookup releases both locks as well.
  const cancel = new AbortController();
  const pending = f.call("resume", { job: id, timeout: "30s" }, { signal: cancel.signal });
  await until(() => stalls.length === 3, "the third stalled lookup");
  cancel.abort();
  await assert.rejects(pending, /abort/i);
  started = Date.now();
  await f.made.drain();
  assert(Date.now() - started < 1000, "the server stopped once the client cancelled");
  assert.equal(readLockClaim(jobLock), null);
  assert.equal(readLockClaim(layoutLock), null);
  assert.deepEqual(snapshot(), before);
});

test("R3-2: a resume whose deadline passes while it reads the spec opens no pane and keeps the epoch", async (t) => {
  const f = await fixture(t, resumableScript(), undefined, { perBlock: true });
  const id = await interrupted(f);
  const spec = join(hostDirectory(f.stateDir, id), "spec.json");
  const read = fs.readFileSync;
  const deadline = Date.now() + 1500;
  let readAt: number | null = null;
  fs.readFileSync = ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    const value = (read as (...args: unknown[]) => unknown)(path, ...rest);
    if (readAt === null && String(path) === spec) {
      readAt = Date.now();
      // Hold the read past the deadline, however long the resume took to get here.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, deadline - Date.now()) + 50);
    }
    return value;
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  t.after(() => {
    fs.readFileSync = read;
    syncBuiltinESMExports();
  });
  const opens = f.rex.opened.length;
  const r = await resume(f.ctx, id, { mode: "manual", deadline });
  fs.readFileSync = read;
  syncBuiltinESMExports();
  assert(readAt !== null && readAt < deadline, "the spec was read before the deadline");
  assert.equal(r.resumed, false);
  assert.match(r.reason ?? "", /ran out of time/);
  assert.equal(f.rex.opened.length, opens, "no pane opened");
  assert.equal(JSON.parse(read(spec, "utf8")).epoch, 1, "the spec keeps its epoch");
  assert.equal(f.ctx.store.get(id).host_epoch, 1, "the row keeps its epoch");
});

test("R3-3: launch and workers keep the executable found from the client folder, or its absence", async (t) => {
  saveEnv(t, "PATH");
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-which-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const server = join(base, "server");
  const shared = join(base, "shared");
  const project = join(base, "project");
  const name = "r3-which-fixture";
  for (const dir of [join(server, "bin"), shared, project]) mkdirSync(dir, { recursive: true });
  for (const path of [join(server, "bin", name), join(shared, name)]) writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const cwd = process.cwd();
  process.chdir(server);
  t.after(() => process.chdir(cwd));
  process.env.PATH = ["bin", shared, process.env.PATH].join(":");

  const rex = new FakeRex(new FakeClock());
  rex.open = async () => { throw new Error("the test stops after the host spec"); };
  let config: Config = { workers: { codex: { command: name } } };
  const stateDir = join(base, "state");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  const { call } = await connect(t, {
    env: {}, parentBlock: "parent", parentCwd: server, verifyBlock: async () => "open", rexFactory: () => rex,
    stateDir: () => stateDir, loadConfig: () => config, ctxExtras: { clock: rex.clock },
  }, { roots: () => [{ uri: pathToFileURL(project).href }] });
  const installed = async () => (await call("workers", { dir: project })).structuredContent.workers
    .find((w: { name: string }) => w.name === "codex").installed;
  const launch = async () => {
    const r = await call("launch", { worker: "codex", task: "x", trust: true, dir: project });
    assert.equal(r.isError, undefined, textOf(r));
    const specFile = join(stateDir, "hosts", r.structuredContent.job.id, "spec.json");
    return { job: r.structuredContent.job, command: existsSync(specFile) ? JSON.parse(readFileSync(specFile, "utf8")).command : null };
  };

  // (a) The client folder has no bin: the shared copy is the one PATH finds, not the server's bin.
  assert.equal(await installed(), true);
  assert.equal((await launch()).command, join(shared, name));

  // (b) Without the shared copy nothing is found from the client folder: both say so.
  rmSync(join(shared, name));
  assert.equal(await installed(), false);
  const missing = await launch();
  assert.equal(missing.command, null, "no host spec names the server's copy");
  assert.equal(missing.job.status, "error");
  assert.match(missing.job.detail ?? "", /not installed/);
  config = { workers: { codex: { command: name, transport: "pane" } } };
  const pane = await call("launch", { worker: "codex", task: "x", trust: true, dir: project });
  assert.equal(pane.isError, true);
  assert.match(textOf(pane), /isn't installed here/);
  assert.equal(rex.opened.length, 0);
});

test("R3-4/R3-6: a standalone URL with parenthesized segments loses its query; an empty Basic user name is masked", async (t) => {
  const label = Buffer.from(":x").toString("base64");
  const links = "[a](https://example.com/1#a) [b](https://example.com/2#b)";
  for (const redact of [redactSecrets, sanitizeText]) {
    assert.equal(redact("https://example.com/a(1)(2)?page=2"), "https://example.com/a(1)(2)");
    assert.equal(redact("see https://example.com/topics/(alpha)(beta)?sig=abc now"), "see https://example.com/topics/(alpha)(beta) now");
    assert.equal(redact(`Basic ${label}`), "Basic ***");
    assert.equal(redact("Basic checks passed."), "Basic checks passed.");
    assert.equal(redact("[w](https://h.example/Foo_(bar)?sig=1) x"), "[w](https://h.example/Foo_(bar)) x");
  }
  assert.equal(sanitizeText(links), links);
  assert.equal(sanitizeText("[a](https://example.com/1#a)[b](https://example.com/2#b)."), "[a](https://example.com/1#a)[b](https://example.com/2#b).");

  const f = await fixture(t);
  const job = await f.launch();
  f.ctx.store.update(job.id, { status: "done", finished_at: new Date().toISOString() });
  writeFileSync(resultPath(f.ctx.store.get(job.id)), `Basic ${label}\nhttps://example.com/a(1)(2)?page=2\n${links}\n`);
  const r = await f.call("result", { job: job.id, keep: true });
  const expected = `Basic ***\nhttps://example.com/a(1)(2)\n${links}\n`;
  assert.equal(textOf(r), expected);
  assert.equal(r.structuredContent.text, expected);
});

test("R3-5: an expired resume starts no liveness read, and a late rejection is never unhandled", async (t) => {
  const f = await fixture(t);
  const host = insertJob(f.ctx.store, f.root, "expired-host", {
    transport: "host", status: "running", turn: 1, host_epoch: 1, finished_at: null, job_dir: join(f.stateDir, "jobs", "expired-host"),
  });
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", listener);
  t.after(() => { process.off("unhandledRejection", listener); });
  t.mock.method(HostTransport.prototype, "events", () => []);
  const live = t.mock.method(HostTransport.prototype, "live", async () => {
    await sleep(50);
    throw new Error("late liveness failure");
  });
  const r = await f.call("resume", { job: host.id, timeout: "0ms" });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(r.structuredContent.resumed, false);
  assert.match(r.structuredContent.reason, /ran out of time/);
  assert.equal(live.mock.callCount(), 0, "no read starts once the deadline has passed");

  // A read that loses its race to the deadline and rejects later is still handled.
  const raced = await f.call("resume", { job: host.id, timeout: "10ms" });
  assert.match(raced.structuredContent.reason, /ran out of time/);
  await sleep(150);
  assert.deepEqual(unhandled, []);
});

test("R3-7: a failed run wait keeps its launch observation when the row moved on to a follow-up", async (t) => {
  const f = await fixture(t);
  const changed = f.rex.changed.bind(f.rex);
  let original: string | null = null;
  let follow: string | null = null;
  f.rex.changed = async (block, ms) => {
    const [first] = f.ctx.store.list();
    if (!first?.sent_at) return await changed(block, ms);
    f.rex.changed = changed;
    original = first.command_id;
    const sent = await f.call("send", { job: first.id, text: "fixture follow-up" });
    assert.equal(sent.isError, undefined, textOf(sent));
    follow = sent.structuredContent.job.command_id;
    writeFileSync(resultPath(first), "follow-up report");
    f.rex.report("done", { app: "codex" });
    const waited = await f.call("wait", { jobs: [first.id], timeout: "1s" });
    assert.equal(waited.structuredContent.jobs[0].status, "done");
    throw new Error("fixture observation failed for the first command");
  };
  const run = await f.call("run", f.launchArgs({ timeout: "2s" }));
  assert.equal(run.isError, undefined, textOf(run));
  assert(original && follow && original !== follow, "the follow-up was a different command");
  assert.equal(run.structuredContent.stage, "wait");
  assert.equal(run.structuredContent.job.command_id, original, "the run reports its own command");
  assert.notEqual(run.structuredContent.outcome, "done", "not the follow-up's outcome");
  assert.equal(run.structuredContent.result, null);
});

test("R3-8: a resume refused for unknown liveness keeps the pending requests status reports; the CLI keeps its row", async (t) => {
  const f = await fixture(t);
  const host = insertJob(f.ctx.store, f.root, "unknown-host", {
    transport: "host", status: "running", turn: 1, host_epoch: 1, finished_at: null, job_dir: join(f.stateDir, "jobs", "unknown-host"),
  });
  const request = { id: "pending-1", seq: 1, turn: 1, blocking: false, kind: "question", title: "Which?" };
  t.mock.method(HostTransport.prototype, "events", () => []);
  t.mock.method(HostTransport.prototype, "live", async () => ({ alive: null, requests: [request] }));
  const ids = (r: ToolResult) => r.structuredContent.job.requests.map((q: { id: string }) => q.id);
  const status = await f.call("status", { job: host.id });
  assert.deepEqual(status.structuredContent.requests.map((q: { id: string }) => q.id), ["pending-1"]);
  const refused = await f.call("resume", { job: host.id });
  assert.equal(refused.isError, undefined, textOf(refused));
  assert.equal(refused.structuredContent.resumed, false);
  assert.match(refused.structuredContent.reason, /could not be checked/);
  assert.deepEqual(ids(refused), ["pending-1"]);
  const cli = await f.cli(["resume", host.id]);
  assert.equal(cli.code, 1, cli.err);
  const printed = JSON.parse(cli.out);
  assert.equal(printed.status, "running");
  assert.equal("requests" in printed, false);
});

test("R3-9: a 30d resume budget waits for a slow liveness read instead of overflowing the timer", async (t) => {
  const f = await fixture(t);
  const host = insertJob(f.ctx.store, f.root, "slow-live", {
    transport: "host", status: "running", turn: 1, host_epoch: 1, finished_at: null, job_dir: join(f.stateDir, "jobs", "slow-live"),
  });
  const warnings: string[] = [];
  const listener = (warning: Error) => warnings.push(warning.name);
  process.on("warning", listener);
  t.after(() => { process.off("warning", listener); });
  t.mock.method(HostTransport.prototype, "events", () => []);
  t.mock.method(HostTransport.prototype, "live", async () => {
    await sleep(30);
    return { alive: true, requests: [] };
  });
  const r = await f.call("resume", { job: host.id, timeout: "30d" });
  assert.equal(r.isError, undefined, textOf(r));
  assert.equal(r.structuredContent.reason, "the worker's host is still running");
  await sleep(10);
  assert.equal(warnings.includes("TimeoutOverflowWarning"), false, warnings.join(","));
});

test("R3-10: the CLI prints the parser's own diagnostics while MCP never echoes the input (production Rex adapter)", async (t) => {
  saveEnv(t, "PATH", "REX_PACK_CONFIG");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-parity-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, "work");
  const bin = join(root, "bin");
  mkdirSync(work);
  mkdirSync(bin);
  writeFileSync(join(bin, "rex"), `#!/bin/sh
case "$*" in
  split*) echo '{"block_ids":["block:fixture"]}' ;;
  *--autostart=false*) echo '{"block":{"block_id":"fixture-parent"}}' ;;
  *program_status) echo 'FixtureReply' ;;
  *process) echo '{"child":321}' ;;
  *inspect*) exit 3 ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });
  const config = join(root, "config.json");
  writeFileSync(config, JSON.stringify({ workers: { codex: { command: process.execPath, transport: "pane" } } }));
  const parserMessage = (text: string) => {
    try {
      JSON.parse(text);
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error("unreachable");
  };
  const path = `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`;
  const runCli = (args: string[], state: string) => new Promise<{ code: number | null; out: string; err: string }>((done) => {
    const child = spawn(process.execPath, [join(REPO, "src", "cli.ts"), ...args], {
      cwd: work, env: { HOME: root, PATH: path, REX_BLOCK: "fixture-parent", REX_PACK_CONFIG: config, REX_PACK_STATE_DIR: join(root, state) },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    child.on("close", (code) => done({ code, out, err }));
  });
  for (const operation of ["launch", "run"]) {
    const r = await runCli([operation, "-w", "codex", "-d", work, "-t", "fixture", "--trust"], `state-${operation}`);
    assert.deepEqual(r, { code: 2, out: "", err: `rex-pack: ${parserMessage("FixtureReply\n")}\n` }, operation);
  }
  const set = await runCli(["config", "set", "codex.args", "FixtureReply"], "state-config");
  assert.deepEqual(set, { code: 2, out: "", err: `rex-pack: ${parserMessage("FixtureReply")}\n` });

  // MCP over the same production adapter (cliRex, the stub on PATH): the receipt and no echo.
  process.env.PATH = path;
  process.env.REX_PACK_CONFIG = config;
  const stateDir = join(root, "state-mcp");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  const { call } = await connect(t, {
    env: {}, parentBlock: "fixture-parent", parentCwd: work, verifyBlock: async () => "open", stateDir: () => stateDir,
  });
  const launched = await call("launch", { worker: "codex", task: "fixture", dir: work, trust: true });
  assert.equal(launched.isError, undefined, textOf(launched));
  assert.equal(typeof launched.structuredContent.job.id, "string");
  assert.equal(launched.structuredContent.launch_error, "Rex returned malformed status JSON");
  assert.doesNotMatch(everything(launched), /FixtureReply/);
  assert.doesNotMatch(everything(await call("status", { job: launched.structuredContent.job.id })), /FixtureReply/);
  const refused = await call("config", { action: "set", key: "codex.args", value: "FixtureReply" });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /args must be a valid JSON array of strings/);
  assert.doesNotMatch(everything(refused), /FixtureReply/);
});

test("R3-11: the sign-in probe's 128 KiB bound counts stdout and stderr together", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-probe-both-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wrapper = join(root, "codex");
  const check = (bytes: number) => {
    writeFileSync(wrapper, `#!${process.execPath}\nprocess.stdout.write(Buffer.alloc(${bytes}));\nprocess.stderr.write(Buffer.alloc(${bytes}));\n`, { mode: 0o755 });
    return checkWorker(resolveWorker("codex", { workers: { codex: { command: wrapper } } }), { installed: true, timeoutMs: 5000 });
  };
  assert.deepEqual(await check(80 * 1024), { status: "unverified" }, "80 KiB on each pipe is over the shared bound");
  assert.deepEqual(await check(64 * 1024), { status: "signed_in" }, "64 KiB on each pipe is exactly the bound");
});

// ---------------------------------------------------------------------------------------------
// Round 4 review findings

/** Node's own diagnostic for a reply it can't parse, as the CLI has always printed it. */
const parserMessage = (text: string): string => {
  try {
    JSON.parse(text);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("unreachable");
};

/**
 * A stub `rex` on PATH whose replies follow FIXTURE_MODE: "split" answers the split with
 * FixtureReply, "process" answers it with a block but the process query with FixtureReply, and
 * "send" lists the pane with a running child and a malformed status record.
 */
function malformedRex(root: string): string {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "rex"), `#!/bin/sh
case "$*" in
  split*) if [ "$FIXTURE_MODE" = "split" ]; then echo FixtureReply; else echo '{"block_ids":["block:r4"]}'; fi ;;
  *--autostart=false*) echo '{"block":{"block_id":"fixture-parent"}}' ;;
  *process) if [ "$FIXTURE_MODE" = "send" ]; then echo '{"child":321}'; else echo FixtureReply; fi ;;
  *program_status) echo FixtureReply ;;
  *inspect*) if [ "$FIXTURE_MODE" = "send" ]; then exit 0; else exit 3; fi ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });
  return bin;
}

test("R4-1: a structured launch never returns or saves a malformed Rex split or process reply (stdio MCP)", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-r41-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = malformedRex(root);
  const work = join(root, "work");
  mkdirSync(work);
  for (const mode of ["split", "process"]) {
    const config = join(root, `${mode}.json`);
    const stateDir = join(root, `${mode}-state`);
    writeFileSync(config, JSON.stringify({ workers: { codex: { command: process.execPath } } }));
    const server = new StdioClientTransport({
      command: process.execPath, args: [join(REPO, "src", "cli.ts"), "mcp"], cwd: work, stderr: "pipe",
      env: {
        HOME: root, PATH: `${bin}:/usr/bin:/bin`, REX_BLOCK: "fixture-parent", REX_PACK_CONFIG: config,
        REX_PACK_STATE_DIR: stateDir, FIXTURE_MODE: mode,
      },
    });
    server.stderr?.resume();
    const client = new Client({ name: "r4-1", version: "1" });
    await client.connect(server);
    try {
      const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as ToolResult;
      const launched = await call("launch", { worker: "codex", task: "fixture", dir: work, trust: true });
      assert.equal(launched.isError, undefined, textOf(launched));
      const job = launched.structuredContent.job;
      assert.equal(job.transport, "host", mode);
      assert.equal(job.status, "error", mode);
      assert.match(job.detail, new RegExp(`Rex returned malformed ${mode} JSON`), mode);
      assert.doesNotMatch(textOf(launched), /FixtureReply/, `${mode}: launch text`);
      assert.doesNotMatch(JSON.stringify(launched.structuredContent), /FixtureReply/, `${mode}: launch structured`);
      const status = await call("status", { job: job.id });
      assert.equal(status.isError, undefined, textOf(status));
      assert.doesNotMatch(textOf(status), /FixtureReply/, `${mode}: status text`);
      assert.doesNotMatch(JSON.stringify(status.structuredContent), /FixtureReply/, `${mode}: status structured`);
      const store = new Store(join(stateDir, "jobs.sqlite"));
      try {
        const saved = store.get(job.id);
        assert.doesNotMatch(saved.detail ?? "", /FixtureReply/, `${mode}: saved detail`);
        assert.doesNotMatch(saved.failure?.message ?? "", /FixtureReply/, `${mode}: saved failure`);
        assert.match(saved.failure?.message ?? "", new RegExp(`Rex returned malformed ${mode} JSON`));
      } finally {
        store.close();
      }
    } finally {
      await client.close();
    }
  }
});

test("R4-2: a dash-prefixed credential after an auth scheme word is masked; a separate --password still is too", async (t) => {
  assert.deepEqual(maskArgs(["--authorization", "Bearer", "-dash-bearer-token"]), ["--authorization", "***", "***"]);
  assert.deepEqual(maskArgs(["--auth", "basic", "--password", "pw-secret"]), ["--auth", "***", "--password", "***"]);
  // `--auth-method` names a setting, not a credential (as `--auth-mode` does): only the password is.
  assert.deepEqual(maskArgs(["--auth-method", "basic", "--password", "pw-secret"]), ["--auth-method", "basic", "--password", "***"]);
  assert.deepEqual(maskArgs(["--authorization", "Bearer", "-FixtureValue"]), ["--authorization", "***", "***"]);
  assert.deepEqual(maskArgs(["--authorization", "Bearer", "--password"]), ["--authorization", "***", "***"], "a bare credential flag with no value is the credential");
  assert.deepEqual(maskArgs(["--auth", "basic", "--password=pw-secret"]), ["--auth", "***", "--password=***"]);
  assert.deepEqual(maskArgs(["--auth", "basic", "-p", "x"]), ["--auth", "***", "-p", "x"]);
  // A dash-prefixed bearer value that is not itself a credential option name, with text after it.
  assert.equal(maskArgText("run --authorization Bearer -Zm9vYmFyYmF6 now"), "run --authorization Bearer *** now");
  // A dash-prefixed bearer value that ends in a credential word, with text after it, is still the credential.
  assert.equal(maskArgText("run --authorization Bearer -dash-bearer-token now"), "run --authorization Bearer *** now");
  assert.equal(maskArgText("--auth basic --password pw-secret"), "--auth *** --password ***");

  const f = await fixture(t);
  for (const args of [["--authorization", "Bearer", "-dash-bearer-token"], ["--auth-method", "basic", "--password", "pw-secret"]]) {
    f.ctx.config = { workers: { codex: { transport: "pane", args } } };
    const r = await f.call("config");
    assert.equal(r.isError, undefined, textOf(r));
    assert.doesNotMatch(textOf(r), /dash-bearer-token|pw-secret/, `${args.join(" ")}: text`);
    assert.doesNotMatch(JSON.stringify(r.structuredContent), /dash-bearer-token|pw-secret/, `${args.join(" ")}: structured`);
  }
});

test("R4-3: an escaped parenthesis inside a Markdown link destination never keeps its query", async (t) => {
  const escaped = "[link](https://example.com/foo\\)bar?page=2)";
  const links = "[a](https://example.com/1#a) [b](https://example.com/2#b)";
  for (const redact of [redactSecrets, sanitizeText]) {
    assert.equal(redact(escaped), "[link](https://example.com/foo\\)bar)");
    assert.equal(redact("[guide](https://example.org/section\\)?page=2)"), "[guide](https://example.org/section\\))");
    assert.equal(redact("[w](https://h.example/a\\(b?sig=1) x"), "[w](https://h.example/a\\(b) x");
    assert.equal(redact("https://example.com/a(1)(2)?page=2"), "https://example.com/a(1)(2)");
  }
  assert.equal(sanitizeText(links), links);

  const f = await fixture(t);
  const job = await f.launch();
  f.ctx.store.update(job.id, { status: "done", finished_at: new Date().toISOString() });
  writeFileSync(resultPath(f.ctx.store.get(job.id)), `${escaped}\n${links}\nhttps://example.com/a(1)(2)?page=2\n`);
  const r = await f.call("result", { job: job.id, keep: true });
  const expected = `[link](https://example.com/foo\\)bar)\n${links}\nhttps://example.com/a(1)(2)\n`;
  assert.equal(textOf(r), expected);
  assert.equal(r.structuredContent.text, expected);
});

test("R4-4: a pane run whose wait ends after a follow-up took over returns no report and keeps the pane", async (t) => {
  const f = await fixture(t);
  const changed = f.rex.changed.bind(f.rex);
  let original: string | null = null;
  let follow: string | null = null;
  f.rex.changed = async (block, ms) => {
    const [first] = f.ctx.store.list();
    if (!first?.sent_at) return await changed(block, ms);
    f.rex.changed = changed;
    original = first.command_id;
    const sent = await f.call("send", { job: first.id, text: "fixture follow-up" });
    assert.equal(sent.isError, undefined, textOf(sent));
    follow = sent.structuredContent.job.command_id;
    writeFileSync(resultPath(first), "follow-up report");
    f.rex.report("done", { app: "codex" });
    const waited = await f.call("wait", { jobs: [first.id], timeout: "1s" });
    assert.equal(waited.structuredContent.jobs[0].status, "done");
  };
  const run = await f.call("run", f.launchArgs({ timeout: "2s" }));
  assert.equal(run.isError, undefined, textOf(run));
  assert(original && follow && original !== follow, "the follow-up was a different command");
  const r = run.structuredContent;
  assert.equal(r.job.command_id, original, "the run reports its own command");
  assert.equal(r.result, null, "never the follow-up's report");
  assert.doesNotMatch(everything(run), /follow-up report/);
  assert.equal(r.stage, "result");
  assert.match(r.error, /follow-up turn superseded this run/);
  assert.equal(f.rex.calls.some((call) => call[0] === "close"), false, "the follow-up's pane is not closed");
  assert.equal(f.rex.present, true);
  assert.notEqual(f.ctx.store.get(r.job.id).block_id, null, "the stored pane is kept");
});

/** A host job whose host is proven dead (its PID is gone), ready for a manual resume. */
function deadHostJob(store: Store, stateDir: string, work: string, id: string): string {
  const jobDir = join(stateDir, "jobs", id);
  const hostDir = join(stateDir, "hosts", id);
  mkdirSync(jobDir, { recursive: true });
  mkdirSync(hostDir, { recursive: true });
  const at = new Date(Date.now() - 60_000).toISOString();
  const dead = spawnSyncTrue();
  insertJob(store, stateDir, id, {
    block_id: "block:old", status: "exited", finished_at: null, transport: "host", turn: 1, host_epoch: 1,
    event_seq: 3, command_id: "fixture", job_dir: jobDir, workdir: work, sent_at: at, created_at: at, retry_after_interruption: false,
  } as Partial<Job>);
  const events = [
    { type: "host.started", pid: dead, startedAt: at, protocolVersion: 2, epoch: 1 },
    { type: "session.ready", model: "m", account: null, effective: {}, nativeSessionId: "fixture", accountFingerprint: "a".repeat(64) },
    { type: "turn.accepted", turn: 1, commandId: "fixture", by: "cli" },
  ].map((event, i) => JSON.stringify({ ...event, seq: i + 1, at }));
  writeFileSync(join(hostDir, "events.jsonl"), events.join("\n") + "\n");
  writeFileSync(join(hostDir, "spec.json"), JSON.stringify({
    version: 1, epoch: 1, provider: "codex", command: process.execPath, jobId: id, stateDir, hostDir,
    workdir: work, jobDir, configHome: join(stateDir, "home"), configDirEnv: null, model: "m", effort: null,
    trust: { folder: true, hooks: true, reason: "fixture" }, cliDecisions: false,
  }));
  return hostDir;
}

/** The PID of a process that has already exited. */
function spawnSyncTrue(): number {
  const child = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(child);
}

test("R4-5: a status read that stalls after the replacement opens releases the job lock at the deadline or cancellation", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-r45-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const work = join(root, "work");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  mkdirSync(work);
  const rex = new FakeRex(new FakeClock());
  const { call, made } = await connect(t, {
    env: {}, parentBlock: "parent", parentCwd: work, verifyBlock: async () => "open", rexFactory: () => rex,
    stateDir: () => stateDir, loadConfig: () => ({}), ctxExtras: { clock: rex.clock },
  });
  const store = new Store(join(stateDir, "jobs.sqlite"));
  t.after(() => store.close());
  const releases: Array<() => void> = [];
  t.after(() => { for (const release of releases) release(); });
  const previous = rex.alive.bind(rex);
  for (const cancel of [false, true]) {
    const id = cancel ? "cancel-after-open" : "deadline-after-open";
    const hostDir = deadHostJob(store, stateDir, work, id);
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    rex.alive = async (block?: string) => {
      if (block === "block:old") return await previous();
      entered();
      await new Promise<void>((resolve) => releases.push(resolve));
      return true;
    };
    const controller = new AbortController();
    const started = Date.now();
    const pending = call("resume", { job: id, timeout: cancel ? "30s" : "160ms" }, { signal: controller.signal })
      .then((r) => ({ r }), (error: unknown) => ({ error }));
    await Promise.race([reached, sleep(5000).then(() => { throw new Error("never reached the post-open read"); })]);
    if (cancel) controller.abort();
    const outcome = await pending;
    if (cancel) {
      assert.ok("error" in outcome, "the client call was cancelled");
      await made.drain();
    } else {
      assert.ok("r" in outcome);
      const r = outcome.r;
      assert.equal(r.isError, undefined, textOf(r));
      assert.equal(r.structuredContent.resumed, true, "the replacement opened: the resume went ahead");
      assert.match(r.structuredContent.reason, /replacement host readiness timed out \(Rex did not answer\)/);
    }
    assert(Date.now() - started < 1500, `${id}: took ${Date.now() - started}ms`);
    assert.equal(releases.length, cancel ? 2 : 1, "the read is still stalled");
    assert.equal(readLockClaim(paneLockDirectory(stateDir, id)), null, `${id}: the job lock is released`);
    assert.equal(readLockClaim(join(stateDir, "layout.lock")), null, `${id}: the layout lock is released`);
    const row = store.get(id);
    assert.equal(row.host_epoch, 2, `${id}: epoch 2 is kept`);
    assert.notEqual(row.block_id, "block:old", `${id}: the new pane is recorded`);
    assert.equal(JSON.parse(readFileSync(join(hostDir, "spec.json"), "utf8")).epoch, 2);
  }
  rex.alive = previous;
});

test("R4-7: pane lookups that lose to the resume deadline kill and reap their rex child", async (t) => {
  saveEnv(t, "PATH");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-r47-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const work = join(root, "work");
  const bin = join(root, "bin");
  for (const dir of [join(stateDir, "jobs"), work, bin]) mkdirSync(dir, { recursive: true });
  const pids = join(root, "pids");
  writeFileSync(join(bin, "rex"), [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    'if (process.argv.slice(2).join(" ") !== "block inspect block:old") process.exit(3);',
    `fs.appendFileSync(${JSON.stringify(pids)}, process.pid + "\\n");`,
    "setTimeout(() => process.exit(3), 5000);",
  ].join("\n"), { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  const { call, made } = await connect(t, {
    env: {}, parentBlock: "parent", parentCwd: work, verifyBlock: async () => "open",
    stateDir: () => stateDir, loadConfig: () => ({}),
  });
  const store = new Store(join(stateDir, "jobs.sqlite"));
  t.after(() => store.close());
  const id = "timed-lookups";
  deadHostJob(store, stateDir, work, id);
  for (let i = 0; i < 2; i++) {
    const started = Date.now();
    // Long enough to reach the old pane's lookup every time; the lookup itself takes 5 s.
    const r = await call("resume", { job: id, timeout: "600ms" });
    assert.match(r.structuredContent?.reason ?? textOf(r), /ran out of time/);
    assert(Date.now() - started < 2500, `resume ${i}: took ${Date.now() - started}ms`);
  }
  await made.drain();
  const probes = readFileSync(pids, "utf8").trim().split(/\s+/).map(Number);
  assert.equal(probes.length, 2, "each resume started one lookup");
  const alive = probes.filter((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
  assert.deepEqual(alive, [], "no rex child (not even an unreaped one) outlives its resume");
  assert.equal(readLockClaim(paneLockDirectory(stateDir, id)), null);
});

test("R4-6: discovery, the sign-in probe, and both transports use one executable lookup", async (t) => {
  saveEnv(t, "PATH");
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-r46-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const server = join(base, "server");
  const shared = join(base, "shared");
  const project = join(base, "project");
  const name = "r4-which-fixture";
  for (const dir of [join(server, "bin"), join(project, "bin"), shared]) mkdirSync(dir, { recursive: true });
  for (const path of [join(server, "bin", name), join(project, "bin", name), join(shared, name)]) {
    writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  const cwd = process.cwd();
  process.chdir(server);
  t.after(() => process.chdir(cwd));
  // The client folder (base) has no bin: the shared copy is what its lookup finds.
  process.env.PATH = ["bin", shared, "/usr/bin", "/bin"].join(":");

  const rex = new FakeRex(new FakeClock());
  const opened: OpenPane[] = [];
  rex.open = async (o) => {
    opened.push(o);
    throw new Error("the test stops once the pane command is known");
  };
  let config: Config = { workers: { codex: { command: name, transport: "pane" } } };
  const stateDir = join(base, "state");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  const { call } = await connect(t, {
    env: {}, parentBlock: "parent", parentCwd: server, verifyBlock: async () => "open", rexFactory: () => rex,
    stateDir: () => stateDir, loadConfig: () => config, ctxExtras: { clock: rex.clock },
  }, { roots: () => [{ uri: pathToFileURL(base).href }] });

  // (a) CLI: the caller's folder (base, no bin) finds the shared copy. The pane runs that file, not
  // a bare name the pane's own folder (`project`, with its own bin) would resolve to another file.
  const cliCtx: Ctx = {
    rex, clock: rex.clock, stateDir, parentBlock: "parent", store: new Store(join(stateDir, "cli.sqlite")), parentIdentity: null,
    config, cwd: base,
  };
  t.after(() => cliCtx.store.close());
  process.chdir(base);
  let err = "";
  const code = await main(["launch", "-w", "codex", "-d", project, "-t", "x", "--trust"], {
    ctx: () => cliCtx, loadConfig: () => config,
    stdout: { write: () => true }, stderr: { write: (chunk) => { err += String(chunk); return true; } },
  });
  process.chdir(server);
  assert.notEqual(code, 2, err);
  assert.equal(opened.length, 1, err);
  assert.equal(opened[0]!.command, join(shared, name));
  assert.equal(opened[0]!.dir, project);
  // MCP looks the command up from the launch folder, and the pane gets that file too.
  const pane = await call("launch", { worker: "codex", task: "x", trust: true, dir: project });
  assert.equal(pane.isError, undefined, textOf(pane));
  assert.equal(opened[1]!.command, join(project, "bin", name));

  // (b) A restricted PATH with no shell on it: workers, its check, and a structured launch agree.
  process.env.PATH = shared;
  config = { workers: { codex: { command: name } } };
  const workers = await call("workers", { dir: project, check: true });
  assert.equal(workers.isError, undefined, textOf(workers));
  const summary = workers.structuredContent.workers.find((w: { name: string }) => w.name === "codex");
  assert.equal(summary.installed, true);
  assert.notEqual(summary.check?.status, "not_installed");
  const launched = await call("launch", { worker: "codex", task: "x", trust: true, dir: project });
  assert.equal(launched.isError, undefined, textOf(launched));
  const spec = JSON.parse(readFileSync(join(stateDir, "hosts", launched.structuredContent.job.id, "spec.json"), "utf8"));
  assert.equal(spec.command, join(shared, name));
});

test("R4-8: the CLI keeps the parser's diagnostic for a malformed split and a malformed status on send; MCP and SQLite never do", async (t) => {
  saveEnv(t, "PATH", "REX_PACK_CONFIG", "FIXTURE_MODE");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-r48-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = malformedRex(root);
  const work = join(root, "work");
  mkdirSync(work);
  const config = join(root, "config.json");
  writeFileSync(config, JSON.stringify({ workers: { codex: { command: process.execPath, transport: "pane" } } }));
  const path = `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`;
  const stateDir = join(root, "state");
  const runCli = (args: string[], mode: string) => new Promise<{ code: number | null; out: string; err: string }>((done) => {
    const child = spawn(process.execPath, [join(REPO, "src", "cli.ts"), ...args], {
      cwd: work, env: { HOME: root, PATH: path, REX_BLOCK: "fixture-parent", REX_PACK_CONFIG: config, REX_PACK_STATE_DIR: stateDir, FIXTURE_MODE: mode },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    child.on("close", (code) => done({ code, out, err }));
  });

  // Pane split: the CLI's JSON row keeps the parser's diagnostic; the saved row has the safe text.
  const cli = await runCli(["launch", "-w", "codex", "-d", work, "-t", "fixture", "--trust"], "split");
  assert.equal(cli.code, 11, cli.err);
  const row = JSON.parse(cli.out);
  assert.equal(row.status, "error");
  assert(row.detail.startsWith(parserMessage("FixtureReply\n")), row.detail);
  const store = new Store(join(stateDir, "jobs.sqlite"));
  t.after(() => store.close());
  assert.doesNotMatch(store.get(row.id).detail ?? "", /FixtureReply/);
  assert.match(store.get(row.id).detail ?? "", /Rex returned malformed split JSON/);
  assert.doesNotMatch(readFileSync(join(row.job_dir, "launch.log"), "utf8"), /FixtureReply/, "the launch log keeps the safe text");

  // Send with a malformed status: the CLI prints the parser's diagnostic.
  store.update(row.id, { block_id: "block:r4", status: "done", sent_at: new Date().toISOString() });
  const sent = await runCli(["send", row.id, "fixture follow-up"], "send");
  assert.equal(sent.code, 2);
  assert.equal(sent.out, "");
  assert(sent.err.includes(`the prompt was not sent (${parserMessage("FixtureReply\n")})`), sent.err);

  // MCP over the same production adapter (cliRex, the stub on PATH): never the reply's text.
  process.env.PATH = path;
  process.env.REX_PACK_CONFIG = config;
  process.env.FIXTURE_MODE = "send";
  const { call } = await connect(t, {
    env: {}, parentBlock: "fixture-parent", parentCwd: work, verifyBlock: async () => "open", stateDir: () => stateDir,
  });
  const mcpSend = await call("send", { job: row.id, text: "fixture follow-up" });
  assert.equal(mcpSend.isError, true);
  assert.match(textOf(mcpSend), /the prompt was not sent \(Rex returned malformed status JSON\)/);
  assert.doesNotMatch(everything(mcpSend), /FixtureReply/);
  process.env.FIXTURE_MODE = "split";
  const launched = await call("launch", { worker: "codex", task: "fixture", dir: work, trust: true });
  assert.equal(launched.isError, undefined, textOf(launched));
  assert.match(launched.structuredContent.job.detail, /Rex returned malformed split JSON/);
  assert.doesNotMatch(everything(launched), /FixtureReply/);
  assert.doesNotMatch(everything(await call("status", { job: launched.structuredContent.job.id })), /FixtureReply/);
  assert.doesNotMatch(store.get(launched.structuredContent.job.id).detail ?? "", /FixtureReply/);
});


// ---------------------------------------------------------------------------------------------
// Round 5 review findings

test("R5 (R4-2): a single-dash credential option and a terminal short bearer value never show in config", async (t) => {
  // The lookahead uses the shared one-or-two-dash flag rule: `-password` with a value is a flag of
  // its own, whose value is masked in turn.
  assert.deepEqual(maskArgs(["--auth", "basic", "-password", "pw-secret"]), ["--auth", "***", "-password", "***"]);
  assert.deepEqual(maskArgs(["--auth", "basic", "-password=pw-secret"]), ["--auth", "***", "-password=***"]);
  assert.deepEqual(maskArgs(["--auth", "basic", "--password", "pw-secret"]), ["--auth", "***", "--password", "***"]);
  assert.deepEqual(maskArgs(["--auth", "basic", "--password=pw-secret"]), ["--auth", "***", "--password=***"]);
  // A terminal two-character dash argument has no value of its own: it is the credential.
  assert.deepEqual(maskArgs(["--authorization", "Bearer", "-x"]), ["--authorization", "***", "***"]);
  assert.equal(maskArgText("--auth basic -password pw-secret"), "--auth *** -password ***");
  assert.equal(maskArgText("--authorization Bearer -x"), "--authorization Bearer ***");
  assert.equal(maskArgText('["--authorization","Bearer","-x"]'), '["--authorization","***","***"]');

  const f = await fixture(t);
  for (const [args, sample] of [
    [["--auth", "basic", "-password", "pw-secret"], /pw-secret/],
    [["--authorization", "Bearer", "-x"], /"-x"|Bearer -x/],
  ] as const) {
    f.ctx.config = { workers: { codex: { transport: "pane", args: [...args] } } };
    const r = await f.call("config");
    assert.equal(r.isError, undefined, textOf(r));
    assert.doesNotMatch(textOf(r), sample, `${args.join(" ")}: content`);
    assert.doesNotMatch(JSON.stringify(r.structuredContent), sample, `${args.join(" ")}: structuredContent`);
  }
});

for (const [keep, settles] of [[true, "done"], [false, "done"], [true, "blocked"], [false, "blocked"]] as const) {
  test(`R5 (R4-4): a pane run never reads a report while a follow-up send is in flight (keep: ${keep}, follow-up ${settles})`, async (t) => {
    const f = await fixture(t);
    const actualKey = f.rex.key.bind(f.rex);
    const changed = f.rex.changed.bind(f.rex);
    let original: string | null = null;
    let follow: Promise<ToolResult> | null = null;
    let acknowledged = false;
    const delivered = Promise.withResolvers<void>();
    f.rex.changed = async (block, ms) => {
      const [first] = f.ctx.store.list();
      if (!first?.sent_at) return await changed(block, ms);
      f.rex.changed = changed;
      original = first.command_id;
      writeFileSync(resultPath(first), "original report");
      f.rex.report("done", { app: "codex" });
      // The follow-up's Enter reaches the pane, which writes the follow-up report and settles,
      // before Rex acknowledges the key: the follow-up still holds the job lock, its ID unsaved.
      f.rex.key = async (b, key) => {
        await actualKey(b, key);
        f.rex.key = actualKey;
        if (settles === "done") {
          writeFileSync(resultPath(first), "follow-up report");
          f.rex.report("done", { app: "codex" });
        } else {
          // R7-1: the follow-up stops on a question before its acknowledgment arrives.
          f.rex.report("blocked", { app: "codex", msg: "follow-up question" });
        }
        delivered.resolve();
        await sleep(300);
        acknowledged = true;
      };
      follow = f.call("send", { job: first.id, text: "fixture follow-up" });
      await delivered.promise;
    };
    const run = await f.call("run", f.launchArgs({ timeout: "2s", keep }));
    // Captured when the run returns: after the follow-up settles it is always true.
    const acknowledgedAtReturn = acknowledged;
    assert(follow, "the follow-up was sent");
    const sent = await follow;
    assert.equal(run.isError, undefined, textOf(run));
    assert.equal(sent.isError, undefined, textOf(sent));
    // A settled follow-up means a report to read, which waits for the send's lock. A blocked one
    // has nothing to read or close, so the run answers at once, from the pending command ID.
    assert.equal(acknowledgedAtReturn, settles === "done", settles === "done"
      ? "the run answered only after the follow-up released its lock"
      : "the run answered at once, without the job lock");
    const r = run.structuredContent;
    assert.doesNotMatch(everything(run), /follow-up question/);
    assert.notEqual(r.outcome, "blocked", "never the follow-up's blocked question");
    assert.equal(r.job.command_id, original, "the run reports its own command");
    assert.notEqual(sent.structuredContent.job.command_id, original);
    assert.equal(r.result, null, "never the follow-up's report");
    assert.doesNotMatch(everything(run), /follow-up report|original report/);
    assert.equal(r.stage, "result");
    assert.equal(r.error, SUPERSEDED);
    assert.equal(f.rex.calls.some((call) => call[0] === "close"), false, "the follow-up's pane is left open");
    assert.equal(f.rex.present, true);
    assert.notEqual(f.ctx.store.get(r.job.id).block_id, null, "the stored pane is kept");
  });
}

test("R5-1: a diagnostic capture after a failed replacement process query ends at the resume deadline and is reaped", async (t) => {
  saveEnv(t, "PATH");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-r51-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const work = join(root, "work");
  const bin = join(root, "bin");
  for (const dir of [join(stateDir, "jobs"), work, bin]) mkdirSync(dir, { recursive: true });
  const pids = join(root, "capture-pids");
  writeFileSync(join(bin, "rex"), [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    "const a = process.argv.slice(2);",
    `if (a[0] === "capture") { fs.appendFileSync(${JSON.stringify(pids)}, process.pid + "\\n"); setTimeout(() => process.exit(0), 5000); }`,
    'else if (a[a.length - 1] === "process") console.log("FixtureReply");',
    "else process.exitCode = 3;",
  ].join("\n"), { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  const rex = new FakeRex(new FakeClock());
  const real = cliRex("parent");
  rex.alive = (block, opts) => real.alive(block, opts);
  rex.screen = (block, opts) => real.screen(block, opts);
  const { call, made } = await connect(t, {
    env: {}, parentBlock: "parent", parentCwd: work, verifyBlock: async () => "open", rexFactory: () => rex,
    stateDir: () => stateDir, loadConfig: () => ({}), ctxExtras: { clock: rex.clock },
  });
  const store = new Store(join(stateDir, "jobs.sqlite"));
  t.after(() => store.close());
  const id = "capture-after-process-failure";
  deadHostJob(store, stateDir, work, id);
  const started = Date.now();
  const r = await call("resume", { job: id, timeout: "500ms" });
  const took = Date.now() - started;
  await made.drain();
  assert.equal(r.isError, undefined, textOf(r));
  assert(took < 1500, `the resume answered at ${took}ms, not after the 5 s capture`);
  assert.doesNotMatch(everything(r), /FixtureReply/);
  assert.equal(readLockClaim(paneLockDirectory(stateDir, id)), null, "the job lock is released");
  // The replacement failed on the malformed process reply, and the diagnostic capture really ran.
  assert.match(r.structuredContent.reason ?? "", /malformed process JSON/, "the expected replacement failure");
  assert.match(store.get(id).detail ?? "", /malformed process JSON/);
  assert(existsSync(pids), "the stub capture started and recorded its PID");
  const captures = readFileSync(pids, "utf8").trim().split(/\s+/).filter(Boolean).map(Number);
  assert(captures.length >= 1 && captures.every((pid) => Number.isSafeInteger(pid) && pid > 0), `recorded capture PIDs: ${captures.join(",")}`);
  const alive = captures.filter((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
  assert.deepEqual(alive, [], "no capture child outlives the resume");
  assert.doesNotMatch(store.get(id).detail ?? "", /FixtureReply/);
});

test("R5-4: an ordinary replacement startup timeout with a responsive Rex does not blame Rex", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-r54-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const work = join(root, "work");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  mkdirSync(work);
  const rex = new FakeRex(new FakeClock());
  let asked = 0;
  rex.alive = async () => {
    asked++;
    return true;
  };
  const { call } = await connect(t, {
    env: {}, parentBlock: "parent", parentCwd: work, verifyBlock: async () => "open", rexFactory: () => rex,
    stateDir: () => stateDir, loadConfig: () => ({}), ctxExtras: { clock: rex.clock },
  });
  const store = new Store(join(stateDir, "jobs.sqlite"));
  t.after(() => store.close());
  const id = "responsive-late-start";
  deadHostJob(store, stateDir, work, id);
  const r = await call("resume", { job: id, timeout: "200ms" });
  assert.equal(r.isError, undefined, textOf(r));
  assert(asked >= 1, "the process query answered");
  assert.equal(r.structuredContent.resumed, true);
  assert.doesNotMatch(r.structuredContent.reason ?? "", /Rex did not answer/);
  assert.match(r.structuredContent.reason ?? "", /did not become ready before the deadline/);
  assert.doesNotMatch(store.get(id).detail ?? "", /Rex did not answer/);
});

test("R5-2: the CLI shows the parser's diagnostic for a malformed structured split or process reply; SQLite and MCP keep the safe text", async (t) => {
  saveEnv(t, "PATH", "REX_PACK_CONFIG", "FIXTURE_MODE");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-r52-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = malformedRex(root);
  const work = join(root, "work");
  mkdirSync(work);
  const config = join(root, "config.json");
  writeFileSync(config, JSON.stringify({ workers: { codex: { command: process.execPath } } }));
  const path = `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`;
  const stateDir = join(root, "state");
  const store = () => new Store(join(stateDir, "jobs.sqlite"));
  for (const mode of ["split", "process"]) {
    const cli = await new Promise<{ code: number | null; out: string; err: string }>((done) => {
      const child = spawn(process.execPath, [join(REPO, "src", "cli.ts"), "launch", "-w", "codex", "-d", work, "-t", "fixture", "--trust"], {
        cwd: work, env: { HOME: root, PATH: path, REX_BLOCK: "fixture-parent", REX_PACK_CONFIG: config, REX_PACK_STATE_DIR: stateDir, FIXTURE_MODE: mode },
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
      child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
      child.on("close", (code) => done({ code, out, err }));
    });
    assert.equal(cli.code, 11, cli.err);
    const row = JSON.parse(cli.out);
    assert.equal(row.transport, "host", mode);
    assert.equal(row.status, "error", mode);
    const diagnostic = parserMessage("FixtureReply\n");
    assert.equal(row.detail, diagnostic, `${mode}: CLI detail`);
    assert.equal(row.failure?.message, diagnostic, `${mode}: CLI failure`);
    const db = store();
    try {
      const saved = db.get(row.id);
      assert.equal(saved.detail, `Rex returned malformed ${mode} JSON`, `${mode}: saved detail`);
      assert.equal(saved.failure?.message, `Rex returned malformed ${mode} JSON`, `${mode}: saved failure`);
    } finally {
      db.close();
    }
  }

  process.env.PATH = path;
  process.env.REX_PACK_CONFIG = config;
  const { call } = await connect(t, {
    env: {}, parentBlock: "fixture-parent", parentCwd: work, verifyBlock: async () => "open", stateDir: () => stateDir,
  });
  for (const mode of ["split", "process"]) {
    process.env.FIXTURE_MODE = mode;
    const launched = await call("launch", { worker: "codex", task: "fixture", dir: work, trust: true });
    assert.equal(launched.isError, undefined, textOf(launched));
    const job = launched.structuredContent.job;
    assert.equal(job.detail, `Rex returned malformed ${mode} JSON`);
    assert.equal(job.failure?.message, `Rex returned malformed ${mode} JSON`);
    assert.doesNotMatch(everything(launched), /FixtureReply|Unexpected token/);
  }
});

test("R5-3: an absent PATH searches the platform default; an empty PATH searches nothing; an empty entry is the folder", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-r53-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, "config.json");
  writeFileSync(config, JSON.stringify({ workers: { codex: { command: "uname" } } }));
  const installed = (path: string | undefined): boolean => {
    const env: NodeJS.ProcessEnv = { HOME: root, REX_PACK_CONFIG: config, REX_PACK_STATE_DIR: join(root, "state") };
    if (path !== undefined) env.PATH = path;
    const out = execFileSync(process.execPath, [join(REPO, "src", "cli.ts"), "workers"], { cwd: root, env, encoding: "utf8" });
    return JSON.parse(out).find((w: { name: string }) => w.name === "codex").installed;
  };
  assert.equal(installed(undefined), true, "absent PATH: the default search path finds uname");
  assert.equal(installed(""), false, "explicitly empty PATH: nothing is searched");

  saveEnv(t, "PATH");
  const tool = "r5-path-fixture";
  writeFileSync(join(root, tool), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  for (const path of [":/usr/bin", "/usr/bin:", "/usr/bin::/bin"]) {
    process.env.PATH = path;
    assert.equal(resolveCommand(tool, root), join(root, tool), `${JSON.stringify(path)}: the empty entry is the folder`);
  }
  process.env.PATH = "";
  assert.equal(resolveCommand(tool, root), undefined, "an empty PATH is not the folder");
  delete process.env.PATH;
  assert.equal(resolveCommand("uname", root), "/usr/bin/uname");
});


// ---------------------------------------------------------------------------------------------
// Round 6 review findings

test("R6 (R4-2): the credential after Bearer, Token, or Digest is always masked; after basic a separate credential option is too", async (t) => {
  // After Bearer, Token, or Digest the next word is the credential, even one that looks like a credential option.
  for (const scheme of ["Bearer", "Token", "Digest"]) {
    assert.deepEqual(maskArgs(["--authorization", scheme, "-dash-bearer-token", "now"]), ["--authorization", "***", "***", "now"], scheme);
    // R7 (R4-2): a separate password option after the scheme word is masked, and so is its value.
    assert.deepEqual(maskArgs(["--authorization", scheme, "--password", "now"]), ["--authorization", "***", "***", "***"], scheme);
    assert.deepEqual(maskArgs(["--auth", scheme, "--password", "pw", "next"]), ["--auth", "***", "***", "***", "next"], scheme);
    assert.equal(maskArgText(`run --auth ${scheme} --password pw next`), `run --auth ${scheme} *** *** next`);
    assert.equal(maskArgText(`run --authorization ${scheme} -dash-bearer-token now`), `run --authorization ${scheme} *** now`);
  }
  assert.equal(maskArgText("run --authorization Bearer -dash-bearer-token now"), "run --authorization Bearer *** now");
  assert.equal(maskArgText('["--authorization","Bearer","-dash-bearer-token","now"]'), '["--authorization","***","***","now"]');
  // After basic, a separate credential option with a value is a flag of its own, whose value is masked.
  assert.deepEqual(maskArgs(["--auth", "basic", "-password", "pw-secret"]), ["--auth", "***", "-password", "***"]);
  assert.deepEqual(maskArgs(["--auth", "basic", "--password", "pw-secret"]), ["--auth", "***", "--password", "***"]);
  assert.equal(maskArgText("--auth basic -password pw-secret"), "--auth *** -password ***");
  // Otherwise the word after basic is its credential.
  assert.deepEqual(maskArgs(["--auth", "basic", "-dXNlcjpwdw", "now"]), ["--auth", "***", "***", "now"]);
  assert.deepEqual(maskArgs(["--authorization", "Bearer", "-x"]), ["--authorization", "***", "***"]);

  const f = await fixture(t);
  for (const [args, sample] of [
    [["--authorization", "Bearer", "-dash-bearer-token", "now"], /dash-bearer-token/],
    [["--authorization", "Token", "-dash-bearer-token", "now"], /dash-bearer-token/],
    [["--auth", "basic", "-password", "pw-secret"], /pw-secret/],
    [["--authorization", "Bearer", "-x"], /"-x"|Bearer -x/],
  ] as const) {
    f.ctx.config = { workers: { codex: { transport: "pane", args: [...args] } } };
    const r = await f.call("config");
    assert.equal(r.isError, undefined, textOf(r));
    assert.doesNotMatch(textOf(r), sample, `${args.join(" ")}: content`);
    assert.doesNotMatch(JSON.stringify(r.structuredContent), sample, `${args.join(" ")}: structuredContent`);
  }
});

test("R7 (R4-2): config masks both a password option after Digest or Bearer and its value, in both response forms", async (t) => {
  const f = await fixture(t);
  for (const args of [
    ["--auth", "Digest", "--password", "ordinary-placeholder"],
    ["--authorization", "Bearer", "--password", "ordinary-placeholder"],
  ]) {
    f.ctx.config = { workers: { codex: { transport: "pane", args } } };
    const r = await f.call("config");
    assert.equal(r.isError, undefined, textOf(r));
    for (const [form, text] of [["content", textOf(r)], ["structuredContent", JSON.stringify(r.structuredContent)]]) {
      assert.doesNotMatch(text!, /ordinary-placeholder/, `${args.join(" ")}: ${form}`);
      assert.doesNotMatch(text!, /--password/, `${args.join(" ")}: ${form} masks the ambiguous operand`);
    }
  }
  // Basic keeps the option and masks its value.
  f.ctx.config = { workers: { codex: { transport: "pane", args: ["--auth", "basic", "--password", "ordinary-placeholder"] } } };
  const basic = await f.call("config");
  assert.doesNotMatch(textOf(basic), /ordinary-placeholder/);
  assert.doesNotMatch(JSON.stringify(basic.structuredContent), /ordinary-placeholder/);
});

for (const keep of [true, false]) {
  test(`R6 (R4-4): a follow-up whose Enter landed but whose acknowledgment failed still supersedes the run (keep: ${keep})`, async (t) => {
    const f = await fixture(t);
    const changed = f.rex.changed.bind(f.rex);
    let original: string | null = null;
    let sent: ToolResult | null = null;
    f.rex.changed = async (block, ms) => {
      const [first] = f.ctx.store.list();
      if (!first?.sent_at) return await changed(block, ms);
      f.rex.changed = changed;
      original = first.command_id;
      writeFileSync(resultPath(first), "original report");
      f.rex.report("done", { app: "codex" });
      // The follow-up's Enter reaches the pane, which writes its report and settles; then Rex
      // reports that the key failed.
      const actualKey = f.rex.key.bind(f.rex);
      f.rex.key = async (b, key) => {
        await actualKey(b, key);
        f.rex.key = actualKey;
        writeFileSync(resultPath(first), "follow-up report");
        f.rex.report("done", { app: "codex" });
        throw new Error("fixture acknowledgement lost after delivery");
      };
      sent = await f.call("send", { job: first.id, text: "fixture follow-up" });
    };
    const run = await f.call("run", f.launchArgs({ timeout: "2s", keep }));
    assert(sent, "the follow-up was sent");
    assert.equal((sent as ToolResult).isError, true, "the caller saw the failed acknowledgment");
    assert.equal(run.isError, undefined, textOf(run));
    const r = run.structuredContent;
    assert.equal(r.job.command_id, original, "the run reports its own command");
    assert.equal(r.result, null, "never the follow-up's report");
    assert.doesNotMatch(everything(run), /follow-up report|original report/);
    assert.equal(r.stage, "result");
    assert.equal(r.error, SUPERSEDED);
    assert.equal(f.rex.calls.some((call) => call[0] === "close"), false, "the pane is left open");
    assert.equal(f.rex.present, true);
    const stored = f.ctx.store.get(r.job.id);
    assert.notEqual(stored.block_id, null, "the stored pane is kept");
    assert.notEqual(stored.pending_command_id, null, "the follow-up's uncertain delivery stays pending");
  });
}

test("R6 (R4-4): a follow-up refused before Enter leaves nothing pending", async (t) => {
  const f = await fixture(t);
  const job = await f.launch();
  f.rex.report("done", { app: "codex" });
  const waited = await f.call("wait", { jobs: [job.id], timeout: "2s" });
  assert.equal(waited.isError, undefined, textOf(waited));
  const actualType = f.rex.type.bind(f.rex);
  f.rex.type = async () => {
    f.rex.type = actualType;
    throw new Error("fixture type failed");
  };
  const sent = await f.call("send", { job: job.id, text: "fixture follow-up" });
  assert.equal(sent.isError, true);
  const stored = f.ctx.store.get(job.id);
  assert.equal(stored.pending_command_id, null);
  assert.equal(stored.command_id, job.command_id);
});

for (const keep of [true, false]) {
  test(`R7 (R4-4): a retry refused while blocked keeps an earlier unresolved send pending, so the run is superseded (keep: ${keep})`, async (t) => {
    const f = await fixture(t);
    const changed = f.rex.changed.bind(f.rex);
    let original: string | null = null;
    let firstPending: string | null = null;
    let retry: ToolResult | null = null;
    f.rex.changed = async (block, ms) => {
      const [first] = f.ctx.store.list();
      if (!first?.sent_at) return await changed(block, ms);
      f.rex.changed = changed;
      original = first.command_id;
      writeFileSync(resultPath(first), "original report");
      f.rex.report("done", { app: "codex" });
      // The first follow-up's Enter lands and the worker stops on a question; then Rex reports
      // that the key failed, so its delivery is unresolved.
      const actualKey = f.rex.key.bind(f.rex);
      f.rex.key = async (b, key) => {
        await actualKey(b, key);
        f.rex.key = actualKey;
        f.rex.report("blocked", { app: "codex", msg: "follow-up question" });
        throw new Error("fixture acknowledgement lost after delivery");
      };
      const sent = await f.call("send", { job: first.id, text: "fixture follow-up" });
      assert.equal(sent.isError, true, "the caller saw the failed acknowledgment");
      firstPending = f.ctx.store.get(first.id).pending_command_id;
      assert.notEqual(firstPending, null, "the first follow-up stays pending");
      // A retry is refused before Enter because the worker is blocked.
      retry = await f.call("send", { job: first.id, text: "fixture follow-up" });
      assert.equal(f.ctx.store.get(first.id).pending_command_id, firstPending, "the refused retry restores the earlier pending ID");
      // The first follow-up then finishes and writes its report.
      writeFileSync(resultPath(first), "follow-up report");
      f.rex.report("done", { app: "codex" });
    };
    const run = await f.call("run", f.launchArgs({ timeout: "2s", keep }));
    assert(retry, "the retry was sent");
    assert.equal((retry as ToolResult).isError, true, "the retry was refused");
    assert.equal(run.isError, undefined, textOf(run));
    const r = run.structuredContent;
    assert.equal(r.job.command_id, original, "the run reports its own command");
    assert.equal(r.result, null, "never the follow-up's report");
    assert.doesNotMatch(everything(run), /follow-up report|original report/);
    assert.equal(r.stage, "result");
    assert.equal(r.error, SUPERSEDED);
    assert.equal(f.rex.calls.some((call) => call[0] === "close"), false, "the pane is left open");
    assert.equal(f.rex.present, true);
    const stored = f.ctx.store.get(r.job.id);
    assert.notEqual(stored.block_id, null, "the stored pane is kept");
    assert.equal(stored.pending_command_id, firstPending, "the first follow-up's uncertain delivery stays pending");
  });
}

test("R6-1: a pane close whose final SQLite write fails keeps the report already read and names the close stage", async (t) => {
  const f = await fixture(t);
  const changed = f.rex.changed.bind(f.rex);
  f.rex.changed = async (block, ms) => {
    const [first] = f.ctx.store.list();
    if (!first?.sent_at) return await changed(block, ms);
    f.rex.changed = changed;
    writeFileSync(resultPath(first), "original report");
    f.rex.report("done", { app: "codex" });
    const db = new DatabaseSync(join(f.stateDir, "jobs.sqlite"));
    try {
      db.exec("CREATE TRIGGER fixture_close_failure BEFORE UPDATE OF block_id ON jobs WHEN NEW.block_id IS NULL BEGIN SELECT RAISE(ABORT, 'fixture close write failed'); END;");
    } finally {
      db.close();
    }
  };
  const run = await f.call("run", f.launchArgs({ timeout: "2s" }));
  assert.equal(run.isError, undefined, textOf(run));
  const r = run.structuredContent;
  assert.equal(r.result, "original report");
  assert.equal(r.stage, "close");
  assert.match(r.error ?? "", /fixture close write failed/);
  assert.equal(f.rex.calls.some((call) => call[0] === "close"), true, "the pane close was asked for");
});

for (const scenario of ["timed out", "cancelled"] as const) {
  test(`R6-2: a pane run that ${scenario} while running answers without waiting for an unrelated job lock holder`, async (t) => {
    const f = await fixture(t);
    const changed = f.rex.changed.bind(f.rex);
    let release: (() => void) | null = null;
    let lockedAt = 0;
    const holdMs = 1500;
    f.rex.changed = async (block, ms) => {
      const [first] = f.ctx.store.list();
      if (!first?.sent_at) return await changed(block, ms);
      f.rex.changed = changed;
      // An independent owner holds the job lock for a while.
      release = await takeLock(paneLockDirectory(f.stateDir, first.id));
      lockedAt = performance.now();
      setTimeout(() => release?.(), holdMs);
      if (scenario === "cancelled") f.made.abortAll();
      await changed(block, ms);
    };
    t.after(async () => {
      release?.();
    });
    const run = await f.call("run", f.launchArgs({ timeout: "100ms", ...(scenario === "cancelled" ? { keep: true } : {}) }));
    const took = performance.now() - lockedAt;
    assert(lockedAt > 0, "the lock was taken");
    assert.equal(run.isError, undefined, textOf(run));
    assert.equal(run.structuredContent.job.status, "running");
    assert.equal(run.structuredContent.result, null);
    assert.equal(run.structuredContent.error, undefined);
    assert(took < holdMs / 2, `the run answered ${Math.round(took)}ms after the lock was taken, while it was still held`);
    assert.equal(f.rex.calls.some((call) => call[0] === "close"), false);
  });
}

test("R6-2: a pane run collecting a finished report stops waiting for a job lock at its deadline", async (t) => {
  const f = await fixture(t);
  const changed = f.rex.changed.bind(f.rex);
  let release: (() => void) | null = null;
  f.rex.changed = async (block, ms) => {
    const [first] = f.ctx.store.list();
    if (!first?.sent_at) return await changed(block, ms);
    f.rex.changed = changed;
    writeFileSync(resultPath(first), "original report");
    f.rex.report("done", { app: "codex" });
    release = await takeLock(paneLockDirectory(f.stateDir, first.id));
  };
  t.after(() => release?.());
  const started = performance.now();
  const run = await f.call("run", f.launchArgs({ timeout: "400ms" }));
  const took = performance.now() - started;
  release?.();
  assert.equal(run.isError, undefined, textOf(run));
  assert.equal(run.structuredContent.stage, "result");
  assert.match(run.structuredContent.error ?? "", /timed out waiting for another rex-pack command/);
  assert(took < 5000, `the run answered at ${Math.round(took)}ms, not after the lock's 60 s bound`);
});

test("R6-4: default CLI run keeps the parser's diagnostic through the pane close; SQLite and MCP keep the safe text", async (t) => {
  saveEnv(t, "PATH", "REX_PACK_CONFIG", "FIXTURE_MODE");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-r64-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = malformedRex(root);
  const work = join(root, "work");
  mkdirSync(work);
  const config = join(root, "config.json");
  writeFileSync(config, JSON.stringify({ workers: { codex: { command: process.execPath } } }));
  const path = `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`;
  const stateDir = join(root, "state");
  const cli = await new Promise<{ code: number | null; out: string; err: string }>((done) => {
    const child = spawn(process.execPath, [join(REPO, "src", "cli.ts"), "run", "-w", "codex", "-d", work, "-t", "fixture", "--trust"], {
      cwd: work, env: { HOME: root, PATH: path, REX_BLOCK: "fixture-parent", REX_PACK_CONFIG: config, REX_PACK_STATE_DIR: stateDir, FIXTURE_MODE: "process" },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    child.on("close", (code) => done({ code, out, err }));
  });
  assert.equal(cli.code, 11, cli.err);
  const row = JSON.parse(cli.out);
  assert.equal(row.transport, "host");
  assert.equal(row.status, "error");
  assert.equal(row.block_id, null, "the default run closed the pane");
  const diagnostic = parserMessage("FixtureReply\n");
  assert.equal(row.detail, diagnostic, "CLI detail");
  assert.equal(row.failure?.message, diagnostic, "CLI failure");
  const db = new Store(join(stateDir, "jobs.sqlite"));
  try {
    const saved = db.get(row.id);
    assert.equal(saved.detail, "Rex returned malformed process JSON");
    assert.equal(saved.failure?.message, "Rex returned malformed process JSON");
    assert.equal(saved.block_id, null);
  } finally {
    db.close();
  }

  process.env.PATH = path;
  process.env.REX_PACK_CONFIG = config;
  process.env.FIXTURE_MODE = "process";
  const { call } = await connect(t, {
    env: {}, parentBlock: "fixture-parent", parentCwd: work, verifyBlock: async () => "open", stateDir: () => stateDir,
  });
  const status = await call("status", { job: row.id });
  assert.doesNotMatch(everything(status), /FixtureReply|Unexpected token/);
  const ran = await call("run", { worker: "codex", task: "fixture", dir: work, trust: true });
  assert.equal(ran.isError, undefined, textOf(ran));
  assert.equal(ran.structuredContent.job.detail, "Rex returned malformed process JSON");
  assert.doesNotMatch(everything(ran), /FixtureReply|Unexpected token/);
});

// ---------------------------------------------------------------------------------------------
// Round 8 review findings

for (const keep of [true, false]) {
  test(`R8-1: a follow-up refused while typing, before its Enter, leaves the run its own report (keep: ${keep})`, async (t) => {
    const f = await fixture(t);
    const changed = f.rex.changed.bind(f.rex);
    const actualType = f.rex.type.bind(f.rex);
    let original: string | null = null;
    let follow: Promise<ToolResult> | null = null;
    let refused = false;
    f.rex.changed = async (block, ms) => {
      const [first] = f.ctx.store.list();
      if (!first?.sent_at) return await changed(block, ms);
      f.rex.changed = changed;
      original = first.command_id;
      writeFileSync(resultPath(first), "original report");
      f.rex.report("done", { app: "codex" });
      // The follow-up stores its pending command ID, then fails while typing: Enter is never sent.
      const typing = Promise.withResolvers<void>();
      f.rex.type = async () => {
        f.rex.type = actualType;
        typing.resolve();
        await sleep(300);
        refused = true;
        throw new Error("fixture typing failed before Enter");
      };
      follow = f.call("send", { job: first.id, text: "fixture follow-up" });
      await typing.promise;
      assert.notEqual(f.ctx.store.get(first.id).pending_command_id, null, "the send's pending ID is stored while it types");
    };
    const enters = () => f.rex.calls.filter((call) => call[0] === "key").length;
    const run = await f.call("run", f.launchArgs({ timeout: "2s", keep }));
    // Captured when the run returns, not after the follow-up settles.
    const refusedAtReturn = refused;
    assert(follow, "the follow-up was sent");
    const sent = await follow;
    assert.equal(sent.isError, true);
    assert.match(textOf(sent), /fixture typing failed before Enter/);
    assert.equal(enters(), 1, "only the original Enter reached the pane");
    assert.equal(refusedAtReturn, true, "the run waited for the send's lock before deciding");
    assert.equal(run.isError, undefined, textOf(run));
    const r = run.structuredContent;
    assert.equal(r.outcome, "done");
    assert.equal(r.job.command_id, original);
    assert.equal(r.error, undefined, "not superseded");
    assert.match(r.result, /original report/);
    assert.match(textOf(run), /original report/);
    const stored = f.ctx.store.get(r.job.id);
    assert.equal(stored.command_id, original);
    assert.equal(stored.pending_command_id, null);
    // R9-3: the receipt carries the pending state verified under the lock, not the stale observation.
    assert.equal(r.job.pending_command_id, null, "structuredContent lists no pending follow-up");
    assert.equal(JSON.parse(textOf(run)).job.pending_command_id, null, "content lists no pending follow-up");
    assert.equal(f.rex.calls.some((call) => call[0] === "close"), !keep, keep ? "kept open" : "closed by default");
    assert.equal(f.rex.present, keep);
  });
}

test("R8 (R4-2): Bearer followed by a password option in report text masks the option and its value in both result forms", async (t) => {
  const line = "ran tool --authorization Bearer --password ordinary-placeholder done\n";
  assert.doesNotMatch(sanitizeText(line), /ordinary-placeholder|--password/);
  const f = await fixture(t, { turns: [{ report: line }] });
  const job = await f.launch();
  assert.equal((await f.call("wait", { jobs: [job.id] })).structuredContent.outcome, "done");
  const r = await f.call("result", { job: job.id, keep: true });
  assert.equal(r.isError, undefined, textOf(r));
  for (const [form, text] of [["content", textOf(r)], ["structuredContent", JSON.stringify(r.structuredContent)]]) {
    assert.doesNotMatch(text!, /ordinary-placeholder/, form);
    assert.doesNotMatch(text!, /--password/, `${form} masks the ambiguous operand`);
  }
  assert.match(textOf(r), /--authorization Bearer \*\*\* \*\*\* done/);
});

test("R8-2: a credential option masked as another's value still has its own value masked", async (t) => {
  const args = ["--auth", "Bearer", "--password", "--token", "plain-secret"];
  assert.deepEqual(maskArgs(args), ["--auth", "***", "***", "***", "***"]);
  assert.deepEqual(maskArgs(["--password", "--token", "plain-secret", "next"]), ["--password", "***", "***", "next"]);
  // basic still treats a separate option as a flag of its own.
  assert.deepEqual(maskArgs(["--auth", "basic", "--password", "pw", "next"]), ["--auth", "***", "--password", "***", "next"]);
  assert.equal(maskArgText("run --auth Bearer --password --token plain-secret next"), "run --auth Bearer *** *** *** next");
  assert.equal(maskArgText("run --password --token plain-secret next"), "run --password *** *** next");
  assert.equal(maskArgText(JSON.stringify(args)), JSON.stringify(["--auth", "***", "***", "***", "***"]));

  const f = await fixture(t, { turns: [{ report: `ran ${args.join(" ")} next\n` }] });
  const saved = f.ctx.config;
  f.ctx.config = { workers: { codex: { transport: "pane", args } } };
  const config = await f.call("config");
  assert.equal(config.isError, undefined, textOf(config));
  for (const [form, text] of [["content", textOf(config)], ["structuredContent", JSON.stringify(config.structuredContent)]]) {
    assert.doesNotMatch(text!, /plain-secret/, `config ${form}`);
    assert.doesNotMatch(text!, /--password|--token/, `config ${form} masks both options`);
  }
  f.ctx.config = saved;
  const job = await f.launch();
  assert.equal((await f.call("wait", { jobs: [job.id] })).structuredContent.outcome, "done");
  const r = await f.call("result", { job: job.id, keep: true });
  assert.equal(r.isError, undefined, textOf(r));
  for (const [form, text] of [["content", textOf(r)], ["structuredContent", JSON.stringify(r.structuredContent)]]) {
    assert.doesNotMatch(text!, /plain-secret/, `result ${form}`);
    assert.doesNotMatch(text!, /--password|--token/, `result ${form}`);
  }
});

// ---------------------------------------------------------------------------------------------
// Round 9 review findings

for (const keep of [true, false]) {
  test(`R9-1: a collection lock timeout while a delivered follow-up finished reports the launch, not the follow-up (keep: ${keep})`, async (t) => {
    const f = await fixture(t);
    const changed = f.rex.changed.bind(f.rex);
    let launched: Job | null = null;
    let follow: Promise<ToolResult> | null = null;
    const delivered = Promise.withResolvers<void>();
    const acknowledge = Promise.withResolvers<void>();
    t.after(() => acknowledge.resolve());
    f.rex.changed = async (block, ms) => {
      const [first] = f.ctx.store.list();
      if (!first?.sent_at) return await changed(block, ms);
      f.rex.changed = changed;
      launched = first;
      writeFileSync(resultPath(first), "original report");
      f.rex.report("done", { app: "codex" });
      // The follow-up's Enter lands and its turn finishes, but Rex acknowledges the key only after
      // the run's deadline: the send holds the job lock throughout, its command ID unsaved.
      const actualKey = f.rex.key.bind(f.rex);
      f.rex.key = async (b, key) => {
        await actualKey(b, key);
        f.rex.key = actualKey;
        writeFileSync(resultPath(first), "follow-up report");
        f.rex.report("done", { app: "codex", msg: "second turn finished" });
        delivered.resolve();
        await acknowledge.promise;
      };
      follow = f.call("send", { job: first.id, text: "fixture follow-up" });
      await delivered.promise;
    };
    const run = await f.call("run", f.launchArgs({ timeout: "250ms", keep }));
    acknowledge.resolve();
    assert(follow, "the follow-up was sent");
    const sent = await follow;
    assert.equal(sent.isError, undefined, textOf(sent));
    assert.equal(run.isError, undefined, textOf(run));
    const start = launched as Job | null;
    assert(start, "the launch row was captured");
    for (const [form, r] of [["structuredContent", run.structuredContent], ["content", JSON.parse(textOf(run))]] as const) {
      assert.equal(r.stage, "result", form);
      assert.match(r.error ?? "", /timed out waiting for another rex-pack command/, `${form}: the lock deadline is kept`);
      assert.equal(r.result, null, `${form}: no report`);
      assert.equal(r.job.command_id, start.command_id, `${form}: the run's own command`);
      assert.equal(r.job.status, start.status, `${form}: the launch status`);
      assert.equal(r.job.detail, start.detail, `${form}: the launch detail`);
      assert.notEqual(r.job.detail, "second turn finished", `${form}: never the follow-up's detail`);
      assert.notEqual(r.outcome, "done", `${form}: never the follow-up's completion`);
    }
    assert.doesNotMatch(everything(run), /second turn finished|follow-up report|original report/);
    assert.equal(f.rex.calls.some((call) => call[0] === "close"), false, "the follow-up's pane is left open");
  });
}

test("R9-2: terminal color right before a quoted credential value never leaves it visible in either result form", async (t) => {
  const line = 'ran tool --password \x1b[31m"secret-val"\x1b[0m done\n';
  assert.doesNotMatch(sanitizeText(line), /secret-val|\x1b/);
  const f = await fixture(t, { turns: [{ report: line }] });
  const job = await f.launch();
  assert.equal((await f.call("wait", { jobs: [job.id] })).structuredContent.outcome, "done");
  const r = await f.call("result", { job: job.id, keep: true });
  assert.equal(r.isError, undefined, textOf(r));
  for (const [form, text] of [["content", textOf(r)], ["structuredContent", JSON.stringify(r.structuredContent)]]) {
    assert.doesNotMatch(text!, /secret-val/, form);
    assert.doesNotMatch(text!, /\x1b|\\u001b/, `${form}: terminal escapes stripped`);
  }
  assert.match(textOf(r), /ran tool --password "\*\*\*" done/);
});

// ---------------------------------------------------------------------------------------------
// Round 10 review findings

for (const keep of [true, false]) {
  test(`R10-1: a report read that fails after ownership is verified reports the run's own done turn (keep: ${keep})`, async (t) => {
    const f = await fixture(t);
    const changed = f.rex.changed.bind(f.rex);
    const actualType = f.rex.type.bind(f.rex);
    let original: string | null = null;
    let follow: Promise<ToolResult> | null = null;
    f.rex.changed = async (block, ms) => {
      const [first] = f.ctx.store.list();
      if (!first?.sent_at) return await changed(block, ms);
      f.rex.changed = changed;
      original = first.command_id;
      // A directory at the report path: reading it fails with EISDIR once ownership is verified.
      mkdirSync(resultPath(first), { recursive: true });
      f.rex.report("done", { app: "codex" });
      // The follow-up stores its pending command ID, then fails while typing: Enter is never sent.
      const typing = Promise.withResolvers<void>();
      f.rex.type = async () => {
        f.rex.type = actualType;
        typing.resolve();
        await sleep(300);
        throw new Error("fixture typing failed before Enter");
      };
      follow = f.call("send", { job: first.id, text: "fixture follow-up" });
      await typing.promise;
      assert.notEqual(f.ctx.store.get(first.id).pending_command_id, null, "the send's pending ID is stored while it types");
    };
    const run = await f.call("run", f.launchArgs({ timeout: "2s", keep }));
    assert(follow, "the follow-up was sent");
    const sent = await follow;
    assert.equal(sent.isError, true);
    assert.equal(f.rex.calls.filter((call) => call[0] === "key").length, 1, "only the original Enter reached the pane");
    assert.equal(run.isError, undefined, textOf(run));
    for (const [form, r] of [["structuredContent", run.structuredContent], ["content", JSON.parse(textOf(run))]] as const) {
      assert.equal(r.job.command_id, original, `${form}: the original command`);
      assert.equal(r.job.status, "done", `${form}: the verified status, not the launch row`);
      assert.equal(r.outcome, "done", `${form}: outcome`);
      assert.equal(r.job.pending_command_id, null, `${form}: no pending follow-up`);
      assert.equal(r.result, null, `${form}: no report`);
      assert.equal(r.stage, "result", `${form}: stage`);
      assert.match(r.error, /EISDIR/, `${form}: the read error`);
    }
    const stored = f.ctx.store.get(run.structuredContent.job.id);
    assert.equal(stored.status, "done");
    assert.equal(stored.pending_command_id, null);
    assert.equal(f.rex.calls.some((call) => call[0] === "close"), false, "a failed read never closes the pane");
  });
}
