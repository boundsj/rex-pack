// The HTTP MCP caller: the server's default folder, no roots and no parent-folder trust, jobs owned
// by the MCP session, the `session` argument, session IDs in replies, and prune without a pane.
import assert from "node:assert/strict";
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "../src/config.ts";
import { hostDirectory, socketFor } from "../src/host/state.ts";
import type { LogEvent } from "../src/protocol/host.ts";
import { transportFor, type Ctx } from "../src/jobs.ts";
import { resolveHttpDefaultDir, type McpDeps } from "../src/mcp/context.ts";
import { createRexPackHttpMcpServer, createRexPackMcpServer } from "../src/mcp/server.ts";
import { TOOL_NAMES } from "../src/mcp/tools.ts";
import {
  inspectSession as realInspectSession, sessionRex, type HttpRexSessionState, type OpenPane, type Rex, type RexSessionInfo,
  type SessionInspection, type SessionRexOptions,
} from "../src/rex.ts";
import { Store, type Job } from "../src/store.ts";
import { HostTransport } from "../src/transports/host.ts";
import { PaneTransport } from "../src/transports/pane.ts";
import { FakeClock, FakeRex } from "./fake-rex.ts";
import { fakeRex as fakeRexCli } from "./fake-rex-cli.ts";
import { fakeHostArgs } from "./helpers/fake-host.ts";

interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: any;
}
const textOf = (r: ToolResult) => r.content.map((c) => c.text ?? "").join("\n");

async function until<T>(probe: () => T | Promise<T>, what: string, ms = 8000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

function tempDir(t: TestContext, prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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

const AUTO: RexSessionInfo = { sessionId: "session:auto", sessionLabel: "rex-pack-abc123" };
const OTHER: RexSessionInfo = { sessionId: "session:other", sessionLabel: "other-work" };

/**
 * A session-aware Rex over one shared FakeRex: the first default open "creates" AUTO, an explicit
 * target keeps its own session, and pane calls go to the shared fake (so test overrides apply).
 */
function fakeSessionRex(fake: FakeRex, reach: { up: boolean; probes: number }, cli?: RealRex) {
  const targets: Array<RexSessionInfo | null> = [];
  const factory = (state: HttpRexSessionState, opts: SessionRexOptions): Rex => {
    const target = () => opts.targetSession ?? state.session;
    // With a fake `rex` CLI, the real sessionRex decides where each pane opens; the pane itself is the fake's.
    const real = cli ? sessionRex(state, { ...opts, rexBin: cli.shim.rexBin, env: cli.shim.env }) : null;
    return {
      open: async (o: OpenPane) => {
        targets.push(opts.targetSession ?? null);
        if (real) {
          const block = await real.open(o);
          cli!.attach(block, o);
          return block;
        }
        const block = await fake.open(o);
        if (!opts.targetSession && !state.session) state.session = { ...AUTO };
        return block;
      },
      status: (b) => fake.status(b),
      alive: (b, o) => fake.alive(b, o),
      screen: (b, o) => fake.screen(b, o),
      type: (b, text) => fake.type(b, text),
      key: (b, k) => fake.key(b, k),
      close: (b) => fake.close(b),
      exists: (b, o) => fake.exists(b, o),
      lookup: (b, o) => fake.lookup(b, o),
      changed: (b, ms) => fake.changed(b, ms),
      reachable: async () => {
        reach.probes++;
        return reach.up;
      },
      sessionId: () => (real ? real.sessionId!() : target()?.sessionId ?? null),
    };
  };
  return { factory, targets };
}

/** The fake `rex` CLI the real sessionRex runs, and how a pane it opened gets its worker. */
interface RealRex {
  shim: ReturnType<typeof fakeRexCli>;
  attach: (block: string, o: OpenPane) => void;
}

interface FixtureOptions {
  script?: unknown;
  config?: Config;
  mcpSessionId?: string;
  rexState?: HttpRexSessionState;
  /** Client advertises roots and answers with these. */
  roots?: () => unknown[];
  sessions?: Record<string, SessionInspection>;
  /** Share state and the job store with an earlier fixture (a reconnect). */
  shared?: Fixture;
  /** Run the real sessionRex against this fake `rex` CLI (and inspect sessions through it). */
  cli?: ReturnType<typeof fakeRexCli>;
}

async function fixture(t: TestContext, options: FixtureOptions = {}) {
  const shared = options.shared;
  const root = shared?.root ?? realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-http-")));
  const stateDir = join(root, "state");
  const defaultDir = join(root, "default");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  mkdirSync(join(defaultDir, "app"), { recursive: true });
  const clock = shared?.clock ?? new FakeClock();
  const rex = shared?.rex ?? new FakeRex(clock);
  const script = options.script;
  const config: Config = options.config ?? {
    workers: { codex: script ? { transport: "structured", command: process.execPath } : { transport: "pane" } },
  };
  const ctx: Ctx = shared?.ctx ?? {
    rex, clock, stateDir, parentBlock: "unused", store: new Store(join(stateDir, "jobs.sqlite")), parentIdentity: null,
    config, skipInstallCheck: true, cwd: null,
  };

  // Structured workers: each opened pane runs the fake host, tracked per pane.
  const hosts = shared?.hosts ?? new Map<string, ChildProcessWithoutNullStreams>();
  const openBlocks = shared?.openBlocks ?? new Set<string>();
  const running = (child: ChildProcess | undefined) => !!child && child.exitCode === null && child.signalCode === null;
  const scriptPath = join(root, "fake.json");
  /** A pane opened: start its fake host. */
  const attach = shared?.attach ?? ((block: string, o: OpenPane) => {
    const host = spawn(o.command, fakeHostArgs(o.args, scriptPath), { cwd: o.dir, env: { PATH: process.env.PATH ?? "" } });
    hosts.set(block, host);
    openBlocks.add(block);
  });
  if (script && !shared) {
    writeFileSync(scriptPath, JSON.stringify(script));
    const open = rex.open.bind(rex);
    rex.open = async (o: OpenPane) => {
      const block = await open(o);
      attach(block, o);
      return block;
    };
    rex.close = async (block) => {
      rex.calls.push(["close", block]);
      openBlocks.delete(block);
      hosts.get(block)?.kill("SIGHUP");
    };
    rex.exists = async (block?: string) => block !== undefined && openBlocks.has(block);
    rex.alive = async (block?: string) => running(block === undefined ? undefined : hosts.get(block));
  }

  const reach = shared?.reach ?? { up: true, probes: 0 };
  const sessions = { [AUTO.sessionId]: AUTO, [OTHER.sessionId]: OTHER, [OTHER.sessionLabel!]: OTHER };
  const inspected: string[] = [];
  const cli = options.cli ?? shared?.cli;
  const inspectSession = async (target: string): Promise<SessionInspection> => {
    inspected.push(target);
    if (cli) return realInspectSession(target, { rexBin: cli.rexBin, env: cli.env });
    if (options.sessions?.[target]) return options.sessions[target];
    const info = sessions[target];
    return info ? { status: "open", ...info, focusedBlockId: null } : { status: "gone" };
  };
  const { factory, targets } = fakeSessionRex(rex, reach, cli ? { shim: cli, attach } : undefined);
  const deps: McpDeps = {
    env: {}, sessionRexFactory: factory, stateDir: () => stateDir, loadConfig: () => config,
    ctxExtras: { clock, skipInstallCheck: true },
  };
  const rexState: HttpRexSessionState = options.rexState ?? { attachedBlockId: null, session: null };
  const mcpSessionId = options.mcpSessionId ?? "one";
  const made = createRexPackHttpMcpServer({ mcpSessionId, defaultDir, rexState, inspectSession }, deps);

  let rootsAsked = 0;
  const client = new Client({ name: "http-test", version: "0.0.0" }, { capabilities: options.roots ? { roots: {} } : {} });
  if (options.roots) {
    client.setRequestHandler(ListRootsRequestSchema, async () => {
      rootsAsked++;
      return { roots: options.roots!() } as never;
    });
  }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([made.server.connect(serverSide), client.connect(clientSide)]);
  t.after(async () => {
    made.abortAll();
    await client.close();
    await made.server.close();
  });
  if (!shared) {
    t.after(async () => {
      try {
        for (const job of ctx.store.list()) {
          if (script && running(job.block_id ? hosts.get(job.block_id) : undefined)) await transportFor(job, ctx).stop(job).catch(() => undefined);
          rmSync(socketFor(hostDirectory(stateDir, job.id), job.id), { force: true });
        }
        for (const child of hosts.values()) {
          if (!running(child)) continue;
          child.kill("SIGKILL");
          await once(child, "exit");
        }
        ctx.store.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as ToolResult;
  const ok = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await call(name, args);
    assert.equal(r.isError, undefined, `${name}: ${textOf(r)}`);
    return r.structuredContent;
  };
  const launch = async (extra: Record<string, unknown> = {}) =>
    ok("launch", { worker: "codex", task: "test task", trust: true, ...extra });
  const events = (id: string): LogEvent[] => {
    const job = ctx.store.get(id);
    const transport = transportFor(job, ctx);
    assert(transport instanceof HostTransport);
    return transport.events(job);
  };
  return {
    root, stateDir, defaultDir, clock, rex, ctx, hosts, openBlocks, reach, made, client, call, ok, launch, events, rexState,
    targets, inspected, rootsAsked: () => rootsAsked, running, attach, cli,
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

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
// The default folder

test("resolveHttpDefaultDir: option, then env, then config, then ~/Developer, then home; ~ expands", (t) => {
  const home = tempDir(t, "rex-pack-home-");
  const a = join(home, "a");
  const b = join(home, "b");
  const c = join(home, "c");
  for (const dir of [a, b, c]) mkdirSync(dir);
  const env = { REX_PACK_MCP_DEFAULT_DIR: b };
  const config: Config = { mcp: { defaultDir: c } };
  assert.equal(resolveHttpDefaultDir({ defaultDir: a, env, config, homeDir: home }), a);
  assert.equal(resolveHttpDefaultDir({ env, config, homeDir: home }), b);
  assert.equal(resolveHttpDefaultDir({ env: {}, config, homeDir: home }), c);
  assert.equal(resolveHttpDefaultDir({ env: { REX_PACK_MCP_DEFAULT_DIR: "" }, config, homeDir: home }), c, "a blank env value is unset");
  assert.equal(resolveHttpDefaultDir({ env: {}, homeDir: home }), home, "no ~/Developer: the home folder");
  mkdirSync(join(home, "Developer"));
  assert.equal(resolveHttpDefaultDir({ env: {}, homeDir: home }), join(home, "Developer"));
  assert.notEqual(resolveHttpDefaultDir({ env: {}, homeDir: home }), process.cwd());

  assert.equal(resolveHttpDefaultDir({ defaultDir: "~/a", env: {}, homeDir: home }), a);
  assert.equal(resolveHttpDefaultDir({ defaultDir: "~", env: {}, homeDir: home }), home);
  assert.equal(resolveHttpDefaultDir({ env: { REX_PACK_MCP_DEFAULT_DIR: "~/b" }, homeDir: home }), b);
  assert.equal(resolveHttpDefaultDir({ env: {}, config: { mcp: { defaultDir: "~/c" } }, homeDir: home }), c);

  // Canonical: a linked folder resolves to its target.
  symlinkSync(a, join(home, "link"));
  assert.equal(resolveHttpDefaultDir({ defaultDir: join(home, "link"), env: {}, homeDir: home }), a);
});

test("resolveHttpDefaultDir: an explicitly configured folder that is missing or a file is an error naming it", (t) => {
  const home = tempDir(t, "rex-pack-home-");
  mkdirSync(join(home, "Developer"));
  writeFileSync(join(home, "file"), "x");
  assert.throws(() => resolveHttpDefaultDir({ defaultDir: join(home, "missing"), env: {}, homeDir: home }),
    new RegExp(`${join(home, "missing")} \\(from --default-dir\\) does not exist or is not a folder`));
  assert.throws(() => resolveHttpDefaultDir({ env: { REX_PACK_MCP_DEFAULT_DIR: join(home, "file") }, homeDir: home }),
    /file \(from REX_PACK_MCP_DEFAULT_DIR\) does not exist or is not a folder/);
  assert.throws(() => resolveHttpDefaultDir({ env: {}, config: { mcp: { defaultDir: "~/nope" } }, homeDir: home }),
    /~\/nope \(from config mcp\.defaultDir\) does not exist/);
  // A broken higher source never falls through to a lower one.
  assert.throws(() => resolveHttpDefaultDir({ defaultDir: "~/nope", env: { REX_PACK_MCP_DEFAULT_DIR: home }, homeDir: home }));
});

// ---------------------------------------------------------------------------------------------
// Server shape, folders, and trust

test("the HTTP server needs no pane: 20 tools, and session only where it belongs", async (t) => {
  const f = await fixture(t);
  const { tools } = await f.client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [...TOOL_NAMES].sort());
  const withSession = tools.filter((tool) => "session" in (tool.inputSchema.properties ?? {})).map((tool) => tool.name).sort();
  assert.deepEqual(withSession, ["cleanup", "launch", "ls", "recover", "run"]);
  const launch = tools.find((tool) => tool.name === "launch")!;
  assert.match(JSON.stringify(launch.inputSchema.properties!.dir), /relative to the server's default folder/);
  assert.doesNotMatch(JSON.stringify(launch.inputSchema.properties!.dir), /first root/);
  assert.equal(f.made.verified, true);
});

test("stdio is unchanged: no session field, the original dir wording, and no session fields in replies", async (t) => {
  const made = await createRexPackMcpServer({ env: {}, parentBlock: "parent", verifyBlock: async () => "open" });
  const client = new Client({ name: "stdio-test", version: "0.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([made.server.connect(serverSide), client.connect(clientSide)]);
  t.after(async () => {
    await client.close();
    await made.server.close();
  });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.filter((tool) => "session" in (tool.inputSchema.properties ?? {})), []);
  const launch = tools.find((tool) => tool.name === "launch")!;
  assert.match(JSON.stringify(launch.inputSchema.properties!.dir), /relative to the client's first root, else the server's folder/);
  const refused = (await client.callTool({ name: "ls", arguments: { session: "x" } })) as ToolResult;
  assert.equal(refused.isError, true);
  assert.equal(made.caller!.allowSessionArg, undefined);
  assert.equal(made.caller!.openPruneCtx, undefined);
});

test("the default folder never comes from roots/list, even when the client advertises roots", async (t) => {
  const elsewhere = tempDir(t, "rex-pack-root-");
  const f = await fixture(t, { roots: () => [{ uri: pathToFileURL(elsewhere).href }] });
  assert.equal(await f.made.caller!.resolveDefaultDir(), f.defaultDir);
  const job = (await f.launch()).job as Job;
  assert.equal(job.workdir, f.defaultDir);
  assert.equal(f.rootsAsked(), 0, "roots/list was never sent");

  // The folder vanished: an error, never the process's own folder.
  rmSync(f.defaultDir, { recursive: true });
  await assert.rejects(f.made.caller!.resolveDefaultDir(), /default folder .* no longer exists/);
  const r = await f.call("launch", { worker: "codex", task: "x" });
  assert.equal(r.isError, true);
});

test("relative dir resolves against the default folder, absolute dir needs no allowlist, and no worker joins the parent's folder", async (t) => {
  const f = await fixture(t);
  const anywhere = tempDir(t, "rex-pack-anywhere-");
  const seen: Array<boolean | undefined> = [];
  const original = PaneTransport.prototype.launch;
  t.mock.method(PaneTransport.prototype, "launch", function (this: PaneTransport, job: Job, spec: { inParentFolder?: boolean }) {
    seen.push(spec.inParentFolder);
    return original.call(this, job, spec as never);
  });
  const relative = (await f.launch({ dir: "app" })).job as Job;
  assert.equal(relative.workdir, join(f.defaultDir, "app"));
  const absolute = (await f.launch({ dir: anywhere })).job as Job;
  assert.equal(absolute.workdir, anywhere);
  const omitted = (await f.launch()).job as Job;
  assert.equal(omitted.workdir, f.defaultDir);
  const cwd = (await f.launch({ dir: process.cwd() })).job as Job;
  assert.equal(cwd.workdir, process.cwd());
  assert.deepEqual(seen, [false, false, false, false], "inParentFolder is never true over HTTP");
});

test("a Muse launch never gets the parent-folder exception, even in the default folder or the server's own folder", async (t) => {
  const muse: Config = { workers: { muse: { transport: "structured", command: process.execPath } } };
  const f = await fixture(t, { config: muse });
  const seen: Array<boolean | undefined> = [];
  t.mock.method(HostTransport.prototype, "launch", async function (_job: Job, spec: { inParentFolder?: boolean; opened: (b: string | null) => void }) {
    seen.push(spec.inParentFolder);
    spec.opened(null);
    return { ok: false, status: "error", block: null, detail: "stopped by test" } as never;
  });
  await f.launch({ worker: "muse" });
  await f.launch({ worker: "muse", dir: process.cwd() });
  assert.deepEqual(seen, [false, false]);
});

// ---------------------------------------------------------------------------------------------
// Ownership and session IDs

test("launch, run, ls, and status report the on-demand Rex session; jobs belong to mcp:<id>", async (t) => {
  const f = await fixture(t, { script: { turns: [{ report: "done: {text}" }] } });
  const ls0 = await f.ok("ls");
  assert.deepEqual(ls0, { jobs: [] }, "no session yet: no session fields");

  const launched = await f.launch();
  const job = launched.job as Job;
  assert.deepEqual([launched.session_id, launched.session_label], [AUTO.sessionId, AUTO.sessionLabel], "the session the launch created");
  assert.equal(job.parent_block, "mcp:one");
  assert.equal(f.ctx.store.get(job.id).parent_identity, AUTO.sessionId, "the opened pane recorded its Rex session");

  const status = await f.ok("status", { job: job.id });
  assert.equal(status.session_id, AUTO.sessionId);

  const run = await f.ok("run", { worker: "codex", task: "again", trust: true, timeout: "10s" });
  assert.equal(run.outcome, "done", JSON.stringify(run));
  assert.deepEqual([run.session_id, run.session_label], [AUTO.sessionId, AUTO.sessionLabel]);

  insertJob(f.ctx.store, f.root, "stdio-job", { parent_block: "block:local", parent_identity: AUTO.sessionId });
  const ls = await f.ok("ls");
  assert.deepEqual(ls.jobs.map((j: Job) => j.parent_block), ["mcp:one", "mcp:one"]);
  assert.deepEqual([ls.session_id, ls.session_label], [AUTO.sessionId, AUTO.sessionLabel]);
  assert.equal((await f.ok("ls", { all: true })).jobs.length, 3);

  // A job with no Rex session recorded gets no session_id.
  insertJob(f.ctx.store, f.root, "no-session", { parent_block: "mcp:one", parent_identity: "mcp:one" });
  assert.equal("session_id" in (await f.ok("status", { job: "no-session" })), false);
});

test("session argument: launch and run open in the named session and report it; the job stays this caller's", async (t) => {
  const f = await fixture(t, { script: { turns: [{ report: "done: {text}" }] } });
  const launched = await f.launch({ session: "other-work" });
  const job = launched.job as Job;
  assert.deepEqual([launched.session_id, launched.session_label], [OTHER.sessionId, OTHER.sessionLabel]);
  assert.equal(job.parent_block, "mcp:one");
  assert.equal(f.ctx.store.get(job.id).parent_identity, OTHER.sessionId);
  assert.deepEqual(f.targets, [OTHER], "the pane opened in the named session");
  assert.equal(f.rexState.session, null, "the MCP session's own Rex session is untouched");

  const run = await f.ok("run", { worker: "codex", task: "x", trust: true, timeout: "10s", session: OTHER.sessionId });
  assert.deepEqual([run.session_id, run.session_label], [OTHER.sessionId, OTHER.sessionLabel]);
  assert.equal((await f.ok("ls")).jobs.length, 2, "both still list as this caller's jobs");

  const gone = await f.call("launch", { worker: "codex", task: "x", session: "nope" });
  assert.equal(gone.isError, true);
  assert.match(textOf(gone), /Rex session nope was not found/);
  const blank = await f.call("launch", { worker: "codex", task: "x", session: "  " });
  assert.equal(blank.isError, true);
  assert.equal(f.ctx.store.list().length, 2, "a bad session starts nothing");
});

test("session argument on ls, cleanup, recover: only HTTP-launched jobs in that session, never a local agent's", async (t) => {
  const f = await fixture(t);
  const mine = insertJob(f.ctx.store, f.root, "remote", { parent_block: "mcp:earlier", parent_identity: OTHER.sessionId, block_id: "block:r", status: "running" });
  insertJob(f.ctx.store, f.root, "local", { parent_block: "block:local-agent", parent_identity: OTHER.sessionId, block_id: "block:l", status: "running" });
  insertJob(f.ctx.store, f.root, "elsewhere", { parent_block: "mcp:earlier", parent_identity: AUTO.sessionId, block_id: "block:e", status: "running" });

  const ls = await f.ok("ls", { session: "other-work" });
  assert.deepEqual(ls.jobs.map((j: Job) => j.id), [mine.id]);
  assert.deepEqual([ls.session_id, ls.session_label], [OTHER.sessionId, OTHER.sessionLabel]);

  const cleaned = await f.ok("cleanup", { session: OTHER.sessionId });
  assert.deepEqual(cleaned.results.map((r: { id: string }) => r.id), ["remote"]);
  const closed = f.rex.calls.filter((c) => c[0] === "close").map((c) => c[1]);
  assert.deepEqual(closed, ["block:r"], "the local agent's pane in the same session was never touched");
  assert.equal(f.ctx.store.get("local").block_id, "block:l");

  const recovered = await f.ok("recover", { session: OTHER.sessionId });
  assert.deepEqual(recovered.entries, [], "pane jobs are not recoverable, and nothing else was considered");

  const both = await f.call("ls", { all: true, session: "other-work" });
  assert.equal(both.isError, true);
  assert.match(textOf(both), /ls takes either all or session, not both/);
  const both2 = await f.call("cleanup", { jobs: ["remote"], session: "other-work" });
  assert.equal(both2.isError, true);
  assert.match(textOf(both2), /cleanup takes either jobs or session, not both/);
  const missing = await f.call("ls", { session: "nope" });
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /Rex session nope was not found/);
  const unknown = await fixture(t, { sessions: { flaky: { status: "unknown" } } });
  assert.match(textOf(await unknown.call("cleanup", { session: "flaky" })), /could not say whether session flaky is open/);
});

const resumableScript = {
  nativeSessionId: "thread-r", accountFingerprint: "b".repeat(64), effectiveModel: "fake-model-1",
  confirmTurn: "immediate", turns: [{ ending: "hold" }],
  inspectResult: { state: "interrupted" }, resumeTurns: [{ report: "resumed: {text}" }],
};

test("recover with session: a reconnected MCP session resumes an HTTP job recorded in that Rex session", async (t) => {
  const f = await fixture(t, { script: resumableScript, mcpSessionId: "first" });
  const job = (await f.launch()).job as Job;
  await until(() => f.events(job.id).find((e) => e.type === "turn.confirmed" && e.turn === 1), "turn 1 confirmed");
  const host = f.hosts.get(f.ctx.store.get(job.id).block_id!)!;
  const exited = once(host, "exit");
  host.kill("SIGKILL");
  await exited;

  // A different MCP session (the client reconnected), with no Rex session of its own yet.
  const later = await fixture(t, { shared: f, script: resumableScript, mcpSessionId: "second" });
  assert.equal((await later.ok("ls")).jobs.length, 0, "ls is per MCP session");
  const scoped = await later.ok("recover", { session: AUTO.sessionId });
  assert.deepEqual(scoped.entries.map((e: { id: string }) => e.id), [job.id], JSON.stringify(scoped));
  assert.equal(scoped.entries[0].resumed, true, JSON.stringify(scoped));
  assert.deepEqual(later.targets.at(-1), AUTO, "resumed in the named session");
});

test("recover without session: any HTTP-launched job is this caller's across reconnects; a pane's job is not", async (t) => {
  const f = await fixture(t, { script: resumableScript, mcpSessionId: "first" });
  const job = (await f.launch()).job as Job;
  await until(() => f.events(job.id).find((e) => e.type === "turn.confirmed" && e.turn === 1), "turn 1 confirmed");
  // Pretend a local terminal agent launched it: a reconnected HTTP caller must not resume it.
  const asLocal = f.ctx.store.update(job.id, { parent_block: "block:local-agent" });
  assert.equal(asLocal.parent_block, "block:local-agent");
  const host = f.hosts.get(f.ctx.store.get(job.id).block_id!)!;
  const exited = once(host, "exit");
  host.kill("SIGKILL");
  await exited;

  const later = await fixture(t, { shared: f, script: resumableScript, mcpSessionId: "second" });
  const skipped = await later.ok("recover");
  assert(skipped.entries.every((e: { resumed: boolean }) => !e.resumed), JSON.stringify(skipped));
  const scoped = await later.ok("recover", { session: AUTO.sessionId });
  assert.deepEqual(scoped.entries.filter((e: { resumed: boolean }) => e.resumed), [], "session scope excludes a pane's job too");

  f.ctx.store.update(job.id, { parent_block: "mcp:first" });
  const r = await later.ok("recover");
  const entry = r.entries.find((e: { id: string }) => e.id === job.id);
  assert(entry, JSON.stringify(r));
  assert.equal(entry.resumed, true, JSON.stringify(r));
});

// ---------------------------------------------------------------------------------------------
// The real sessionRex behind httpCaller, with jobs.launch and resume, over a fake `rex` CLI

/** Kill a job's worker host, leaving its pane open. */
async function killHost(f: Fixture, id: string): Promise<string> {
  await until(() => f.events(id).find((e) => e.type === "turn.confirmed" && e.turn === 1), "turn 1 confirmed");
  const block = f.ctx.store.get(id).block_id!;
  const host = f.hosts.get(block)!;
  const exited = once(host, "exit");
  host.kill("SIGKILL");
  await exited;
  return block;
}

/** Recover from `f` and return the job's entry, which must have resumed. */
async function resumed(f: Fixture, id: string) {
  const r = await f.ok("recover");
  const entry = r.entries.find((e: { id: string }) => e.id === id);
  assert.equal(entry?.resumed, true, JSON.stringify(r));
  return f.ctx.store.get(id);
}

const splitBeside = (cli: ReturnType<typeof fakeRexCli>, block: string) =>
  cli.calls().find((c) => c.args[0] === "split" && c.args[4] === block);

test("real sessionRex: X-Rex-Block's first launch splits beside the attached pane in its Rex session", async (t) => {
  const cli = fakeRexCli(t);
  const seed = await sessionRex({ attachedBlockId: null, session: null }, { rexBin: cli.rexBin, env: cli.env })
    .open({ dir: "/", label: "agent", command: "sh", args: [], anchor: "mcp:x" });
  const sid = cli.read().blocks[seed]!;
  cli.clearCalls();
  const f = await fixture(t, {
    script: { turns: [{ ending: "hold" }] }, cli,
    rexState: { attachedBlockId: seed, session: { sessionId: sid, sessionLabel: cli.read().sessions[sid]!.label } },
  });

  const launched = await f.launch();
  const job = f.ctx.store.get(launched.job.id);
  assert.equal(job.parent_block, seed);
  assert.deepEqual(splitBeside(cli, seed)?.args.slice(0, 7), ["split", "-s", sid, "-b", seed, "--split", "right"]);
  assert.equal(cli.read().blocks[job.block_id!], sid);
  assert.equal(job.parent_identity, sid);
  assert.equal(launched.session_id, sid);
  await until(() => f.events(job.id).some((e) => e.type === "turn.started"), "turn 1 started");
});

test("real sessionRex: a reconnected MCP session resumes a job beside its open pane in the Rex session it ran in", async (t) => {
  const cli = fakeRexCli(t);
  const f = await fixture(t, { script: resumableScript, mcpSessionId: "first", cli });
  const job = (await f.launch()).job as Job;
  const s1 = f.rexState.session!.sessionId;
  assert.equal(f.ctx.store.get(job.id).parent_identity, s1);
  const oldBlock = await killHost(f, job.id);

  const later = await fixture(t, { shared: f, script: resumableScript, mcpSessionId: "second" });
  cli.clearCalls();
  const after = await resumed(later, job.id);
  assert.notEqual(after.block_id, oldBlock);
  assert.equal(cli.read().blocks[after.block_id!], s1, "the new pane is in the job's Rex session");
  assert.deepEqual(splitBeside(cli, oldBlock)?.args.slice(0, 7), ["split", "-s", s1, "-b", oldBlock, "--split", "below"]);
  assert.ok(!cli.calls().some((c) => c.args[2] === "session.create"), "no new Rex session");
  assert.equal(after.parent_identity, s1);
  assert.equal(later.rexState.session, null);
  assert.deepEqual((await later.ok("ls", { session: s1 })).jobs.map((j: Job) => j.id), [job.id]);
});

test("real sessionRex: a job launched with session S1 resumes in S1, not the caller's default session", async (t) => {
  const cli = fakeRexCli(t);
  const seed = await sessionRex({ attachedBlockId: null, session: null }, { rexBin: cli.rexBin, env: cli.env })
    .open({ dir: "/", label: "agent", command: "sh", args: [], anchor: "mcp:x" });
  const s1 = cli.read().blocks[seed]!;
  const s1Label = cli.read().sessions[s1]!.label;
  const f = await fixture(t, { script: resumableScript, cli });
  await f.launch();
  const s2 = f.rexState.session!.sessionId;
  assert.notEqual(s1, s2);

  const job = (await f.launch({ session: s1Label })).job as Job;
  assert.equal(f.ctx.store.get(job.id).parent_identity, s1);
  const oldBlock = await killHost(f, job.id);
  assert.equal(cli.read().blocks[oldBlock], s1);

  cli.clearCalls();
  const after = await resumed(f, job.id);
  assert.equal(cli.read().blocks[after.block_id!], s1, "resumed in S1");
  assert.deepEqual(splitBeside(cli, oldBlock)?.args.slice(0, 3), ["split", "-s", s1]);
  assert.equal(after.parent_identity, s1);
  assert.equal(f.rexState.session!.sessionId, s2, "the caller's default session is unchanged");
  assert.ok((await f.ok("ls", { session: s1Label })).jobs.some((j: Job) => j.id === job.id));
});

test("real sessionRex: when the job's Rex session is gone, resume falls back and records the new session", async (t) => {
  const cli = fakeRexCli(t);
  const f = await fixture(t, { script: resumableScript, mcpSessionId: "first", cli });
  const job = (await f.launch()).job as Job;
  const s1 = f.rexState.session!.sessionId;
  const oldBlock = await killHost(f, job.id);
  // The person closed the whole Rex session.
  cli.update((w) => {
    delete w.sessions[s1];
    for (const [b, s] of Object.entries(w.blocks)) if (s === s1) delete w.blocks[b];
  });
  f.openBlocks.delete(oldBlock);

  const later = await fixture(t, { shared: f, script: resumableScript, mcpSessionId: "second" });
  cli.clearCalls();
  // recover holds a job whose pane vanished; an explicit resume takes it.
  const r = await later.ok("resume", { job: job.id, timeout: "10s" });
  assert.equal(r.resumed, true, JSON.stringify(r));
  const after = later.ctx.store.get(job.id);
  const s3 = later.rexState.session?.sessionId;
  assert.ok(s3 && s3 !== s1, "a new Rex session was created");
  assert.equal(cli.read().blocks[after.block_id!], s3);
  assert.equal(after.parent_identity, s3, "parent_identity follows the job to its new session");
  assert.ok(cli.calls().some((c) => c.args[2] === "session.create"));
});

// ---------------------------------------------------------------------------------------------
// Prune

test("prune over HTTP: confirmed by Rex reachability, refused cleanly when Rex does not answer, nothing when no state", async (t) => {
  saveEnv(t, "REX_PACK_STATE_DIR");
  const f = await fixture(t);
  process.env.REX_PACK_STATE_DIR = join(f.root, "missing");
  const none = await f.ok("prune", { dry_run: true });
  assert.deepEqual(none.jobs, []);
  assert.equal(f.reach.probes, 0, "no state: Rex is never asked");

  const state = join(f.root, "prune-state");
  mkdirSync(join(state, "jobs"), { recursive: true });
  const store = new Store(join(state, "jobs.sqlite"));
  insertJob(store, f.root, "old", { job_dir: join(state, "jobs", "old"), parent_block: "mcp:gone" });
  store.close();
  process.env.REX_PACK_STATE_DIR = state;
  const ids = () => {
    const s = Store.readOnly(join(state, "jobs.sqlite"));
    try { return s.list().map((j) => j.id); } finally { s.close(); }
  };

  f.reach.up = false;
  const down = await f.call("prune");
  assert.equal(down.isError, true);
  assert.match(textOf(down), /Rex Server did not answer.*nothing was pruned/);
  assert.deepEqual(ids(), ["old"]);

  f.reach.up = true;
  const preview = await f.ok("prune", { dry_run: true });
  assert.deepEqual(preview.jobs.map((j: { id: string }) => j.id), ["old"]);
  assert.deepEqual(ids(), ["old"]);
  await f.ok("prune");
  assert.deepEqual(ids(), []);
  assert(f.reach.probes >= 3);
});
