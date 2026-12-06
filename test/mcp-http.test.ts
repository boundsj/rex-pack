// The Streamable HTTP server: startup refusals, bearer auth, the Host/Origin guard, one MCP session
// per client, long calls with progress over SSE, session reclamation, X-Rex-Block, and shutdown.
// Real node:http on port 0 and the SDK's real Streamable HTTP client; Rex and the worker are fakes.
import assert from "node:assert/strict";
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LATEST_PROTOCOL_VERSION, ProgressNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "../src/config.ts";
import { hostDirectory, socketFor } from "../src/host/state.ts";
import { transportFor, type Ctx } from "../src/jobs.ts";
import {
  HttpConfigError, startMcpHttpServer, type McpHttpDeps, type McpHttpOptions, type McpHttpServer,
} from "../src/mcp/http.ts";
import * as mcpIndex from "../src/mcp/index.ts";
import type { BlockInspection, HttpRexSessionState, OpenPane, Rex, SessionInspection, SessionRexOptions } from "../src/rex.ts";
import { Store, type Job } from "../src/store.ts";
import { FakeClock, FakeRex } from "./fake-rex.ts";
import { fakeHostArgs } from "./helpers/fake-host.ts";

const TOKEN = "tok-3f9a1c0d7e2b4a6f8c5d9e1b";
const TAILNET = "example-node.example-tailnet.ts.net";
const OPEN_BLOCK = "block:11111111-2222-3333-4444-555555555555";
const CLOSED_BLOCK = "block:99999999-8888-7777-6666-555555555555";
const ATTACHED_SESSION = { sessionId: "session:attached", sessionLabel: "my-work" };

interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: any;
}
interface Progress { progressToken: string | number; progress: number; message?: string }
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

interface Raw { status: number; headers: Record<string, string | string[] | undefined>; body: string }

/** One raw HTTP request, with full control over Host and the other headers. */
function raw(port: number, o: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: o.method ?? "POST", path: o.path ?? "/mcp", headers: o.headers ?? {} }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end(o.body);
  });
}

/** Only the status of a request whose upload the server may cut short. */
function statusOf(port: number, headers: Record<string, string>, body: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: "POST", path: "/mcp", headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", () => undefined);
    req.write(body);
    setTimeout(() => reject(new Error("no reply")), 5000).unref();
  });
}

const initBody = (id = 1) => JSON.stringify({
  jsonrpc: "2.0", id, method: "initialize",
  params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "raw", version: "0" } },
});
const JSON_HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

interface ServeOptions {
  script?: unknown;
  opts?: McpHttpOptions;
  deps?: Partial<McpHttpDeps>;
  env?: NodeJS.ProcessEnv;
}

/**
 * A server on 127.0.0.1:0 over a fake Rex. Each MCP session's first default pane "creates" its own
 * Rex session (session:auto-<n>). Structured workers run the scripted fake host, one per pane.
 */
async function serve(t: TestContext, o: ServeOptions = {}) {
  // Removed last, once every worker has exited (see the cleanup below).
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-mcp-http-")));
  const stateDir = join(root, "state");
  const defaultDir = join(root, "default");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  mkdirSync(defaultDir, { recursive: true });
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const config: Config = {
    workers: { codex: o.script ? { transport: "structured", command: process.execPath } : { transport: "pane" } },
  };
  const store = new Store(join(stateDir, "jobs.sqlite"));
  const ctx: Ctx = {
    rex, clock, stateDir, parentBlock: "unused", store, parentIdentity: null, config, skipInstallCheck: true, cwd: null,
  };

  const hosts = new Map<string, ChildProcessWithoutNullStreams>();
  const openBlocks = new Set<string>();
  const running = (child: ChildProcess | undefined) => !!child && child.exitCode === null && child.signalCode === null;
  if (o.script) {
    const scriptPath = join(root, "fake.json");
    writeFileSync(scriptPath, JSON.stringify(o.script));
    const open = rex.open.bind(rex);
    rex.open = async (p: OpenPane) => {
      const block = await open(p);
      const host = spawn(p.command, fakeHostArgs(p.args, scriptPath), { cwd: p.dir, env: { PATH: process.env.PATH ?? "" } });
      hosts.set(block, host);
      openBlocks.add(block);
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

  // Which Rex session each pane opened in.
  const paneSession = new Map<string, string>();
  let created = 0;
  const sessionRexFactory = (state: HttpRexSessionState, _opts: SessionRexOptions): Rex => ({
    open: async (p: OpenPane) => {
      if (!state.session) {
        created++;
        state.session = { sessionId: `session:auto-${created}`, sessionLabel: `rex-pack-auto${created}` };
      }
      const block = await rex.open(p);
      paneSession.set(block, state.session.sessionId);
      return block;
    },
    status: (b) => rex.status(b),
    alive: (b, x) => rex.alive(b, x),
    screen: (b, x) => rex.screen(b, x),
    type: (b, text) => rex.type(b, text),
    key: (b, k) => rex.key(b, k),
    close: (b) => rex.close(b),
    exists: (b, x) => rex.exists(b, x),
    lookup: (b, x) => rex.lookup(b, x),
    changed: (b, ms) => rex.changed(b, ms),
    reachable: async () => true,
    sessionId: () => state.session?.sessionId ?? null,
  });
  const inspectBlock = async (block: string): Promise<BlockInspection> =>
    block === OPEN_BLOCK ? { status: "open", blockId: block, sessionId: ATTACHED_SESSION.sessionId } : { status: "gone" };
  const inspectSession = async (target: string): Promise<SessionInspection> =>
    target === ATTACHED_SESSION.sessionId ? { status: "open", ...ATTACHED_SESSION, focusedBlockId: OPEN_BLOCK } : { status: "gone" };

  let stderr = "";
  const env = o.env ?? {};
  const deps: McpHttpDeps = {
    env, sessionRexFactory, inspectBlock, inspectSession, stateDir: () => stateDir, loadConfig: () => config,
    ctxExtras: { clock, skipInstallCheck: true }, progressIntervalMs: 50,
    stderr: { write: (chunk: string) => { stderr += chunk; } },
    ...o.deps,
  };
  const http = await startMcpHttpServer({ host: "127.0.0.1", port: 0, defaultDir, closeGraceMs: 200, ...o.opts }, deps);

  const clients: Client[] = [];
  t.after(async () => {
    for (const c of clients) await c.close().catch(() => undefined);
    await http.close();
    for (const job of store.list()) {
      if (o.script && running(job.block_id ? hosts.get(job.block_id) : undefined)) await transportFor(job, ctx).stop(job).catch(() => undefined);
      rmSync(socketFor(hostDirectory(stateDir, job.id), job.id), { force: true });
    }
    for (const child of hosts.values()) {
      if (!running(child)) continue;
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  /** A real Streamable HTTP MCP client. */
  const connect = async (headers: Record<string, string> = {}) => {
    const client = new Client({ name: "http-client", version: "0.0.0" });
    const progress: Progress[] = [];
    client.setNotificationHandler(ProgressNotificationSchema, (n) => { progress.push(n.params as Progress); });
    const transport = new StreamableHTTPClientTransport(new URL(http.url), { requestInit: { headers } });
    await client.connect(transport);
    clients.push(client);
    const call = async (name: string, args: Record<string, unknown> = {}, x: { token?: string | number } = {}) =>
      (await client.callTool({ name, arguments: args, ...(x.token !== undefined ? { _meta: { progressToken: x.token } } : {}) })) as ToolResult;
    const ok = async (name: string, args: Record<string, unknown> = {}, x: { token?: string | number } = {}) => {
      const r = await call(name, args, x);
      assert.equal(r.isError, undefined, `${name}: ${textOf(r)}`);
      return r.structuredContent;
    };
    return { client, transport, progress, call, ok, sessionId: () => transport.sessionId! };
  };
  const launchArgs = (extra: Record<string, unknown> = {}) => ({ worker: "codex", task: "test task", trust: true, ...extra });

  return {
    http, port: http.port, root, stateDir, defaultDir, rex, store, hosts, openBlocks, paneSession, env, connect, launchArgs,
    stderr: () => stderr, running,
  };
}

// ---------------------------------------------------------------------------------------------
// Startup

test("index exports the HTTP entrypoints next to runMcpServer", () => {
  for (const name of ["runMcpServer", "startMcpHttpServer", "runMcpHttpServer", "HttpConfigError", "isLoopbackHost"]) {
    assert.equal(typeof (mcpIndex as Record<string, unknown>)[name], "function", name);
  }
});

test("startup refuses a non-loopback bind without a token, and allows loopback, or any host with a token", async (t) => {
  const dir = tempDir(t, "rex-pack-dir-");
  for (const host of ["0.0.0.0", "192.168.1.5"]) {
    await assert.rejects(startMcpHttpServer({ host, port: 0, defaultDir: dir }, { env: {} }), (error: unknown) => {
      assert(error instanceof HttpConfigError);
      assert.equal(error.exitCode, 2);
      assert.match(error.message, new RegExp(`refusing to listen on ${host.replace(/\./g, "\\.")} without a bearer token`));
      return true;
    });
  }
  const local = await startMcpHttpServer({ host: "127.0.0.1", port: 0, defaultDir: dir }, { env: {} });
  t.after(() => local.close());
  assert.equal(local.auth, false);
  assert.match(local.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

  const env = { REX_PACK_MCP_TOKEN: TOKEN };
  const open = await startMcpHttpServer({ host: "0.0.0.0", port: 0, defaultDir: dir }, { env });
  t.after(() => open.close());
  assert.equal(open.auth, true);
  assert.equal(env.REX_PACK_MCP_TOKEN, undefined, "the token is scrubbed from the environment it came from");
});

test("startup validates the path, the token file, and the default folder", async (t) => {
  const dir = tempDir(t, "rex-pack-dir-");
  const start = (opts: McpHttpOptions, env: NodeJS.ProcessEnv = {}, stderr?: { write: (s: string) => unknown }) =>
    startMcpHttpServer({ host: "127.0.0.1", port: 0, defaultDir: dir, ...opts }, { env, ...(stderr ? { stderr } : {}) });

  const trailing = await start({ path: "/rex/mcp/" });
  t.after(() => trailing.close());
  assert.equal(trailing.path, "/rex/mcp");
  for (const path of ["mcp", "/m cp", "/mcp\n", "/mcp?x"]) {
    await assert.rejects(start({ path }), HttpConfigError, JSON.stringify(path));
  }

  const blank = join(dir, "blank");
  writeFileSync(blank, "  \n", { mode: 0o600 });
  await assert.rejects(start({ tokenFile: blank }), /token file .* is empty/);
  await assert.rejects(start({ tokenFile: join(dir, "missing") }), HttpConfigError);
  await assert.rejects(start({ defaultDir: join(dir, "nope") }), (e: unknown) => e instanceof HttpConfigError && /does not exist/.test(e.message));

  // A loose token file works but warns, without the token; the explicit file wins over the env token.
  const loose = join(dir, "loose");
  writeFileSync(loose, `${TOKEN}\n`);
  chmodSync(loose, 0o644);
  let err = "";
  const s = await start({ host: "0.0.0.0", tokenFile: loose }, { REX_PACK_MCP_TOKEN: "env-token-value" }, { write: (m: string) => { err += m; } });
  t.after(() => s.close());
  assert.match(err, /readable by other users/);
  assert(!err.includes(TOKEN));
  const authed = await raw(s.port, { headers: { ...JSON_HEADERS, Authorization: `Bearer ${TOKEN}` }, body: initBody() });
  assert.equal(authed.status, 200, "the file's token, newline trimmed");
  const envToken = await raw(s.port, { headers: { ...JSON_HEADERS, Authorization: "Bearer env-token-value" }, body: initBody() });
  assert.equal(envToken.status, 401);
});

// ---------------------------------------------------------------------------------------------
// Auth and the Host/Origin guard

test("bearer auth: 401 before the body is read, 200 with the token, the token never echoed, and REX_PACK_MCP_TOKEN scrubbed", async (t) => {
  saveEnv(t, "REX_PACK_MCP_TOKEN");
  process.env.REX_PACK_MCP_TOKEN = TOKEN;
  const f = await serve(t, { opts: { host: "127.0.0.1" }, deps: { env: process.env } });
  assert.equal(process.env.REX_PACK_MCP_TOKEN, undefined, "never inherited by provider probes or workers");
  assert.equal(f.http.auth, true);

  // Headers announce a body that never arrives: the 401 comes anyway.
  const early = await new Promise<number>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: f.port, method: "POST", path: "/mcp",
      headers: { ...JSON_HEADERS, "Content-Length": "100000" } }, (res) => {
      resolve(res.statusCode ?? 0);
      res.resume();
      req.destroy();
    });
    req.on("error", () => undefined);
    req.write("{\"jsonrpc\":");
    setTimeout(() => reject(new Error("no reply before the body ended")), 3000).unref();
  });
  assert.equal(early, 401);

  for (const authorization of [undefined, "Bearer wrong", `Basic ${TOKEN}`, `Bearer ${TOKEN}x`, "Bearer"]) {
    const r = await raw(f.port, { headers: { ...JSON_HEADERS, ...(authorization ? { Authorization: authorization } : {}) }, body: initBody() });
    assert.equal(r.status, 401, String(authorization));
    assert.equal(r.headers["www-authenticate"], "Bearer");
    assert.deepEqual(JSON.parse(r.body), { jsonrpc: "2.0", error: { code: -32000, message: "Unauthorized" }, id: null });
    assert(!r.body.includes(TOKEN));
  }
  const lower = await raw(f.port, { headers: { ...JSON_HEADERS, Authorization: `bearer ${TOKEN}` }, body: initBody() });
  assert.equal(lower.status, 200, "the scheme is case-insensitive");

  const c = await f.connect({ Authorization: `Bearer ${TOKEN}` });
  assert.equal((await c.client.listTools()).tools.length, 20);
  const help = await c.client.callTool({ name: "help", arguments: {} });
  assert.notEqual(help.isError, true);
  assert.match((help.content as { text: string }[])[0]!.text, /# Delegate to rex-pack workers/);
  await assert.rejects(f.connect({ Authorization: "Bearer nope" }), /401|Unauthorized/);
  assert(!f.stderr().includes(TOKEN), "the token never reaches stderr");
});

test("path, method, and session routing answer 404, 405, 400, and 404 Session not found", async (t) => {
  const f = await serve(t);
  assert.equal((await raw(f.port, { path: "/other", headers: JSON_HEADERS, body: initBody() })).status, 404);
  assert.equal((await raw(f.port, { path: "/mcp/", headers: JSON_HEADERS, body: initBody() })).status, 404);
  assert.equal((await raw(f.port, { path: "/mcp?x=1", headers: JSON_HEADERS, body: initBody() })).status, 200, "the query is ignored");
  const put = await raw(f.port, { method: "PUT", headers: JSON_HEADERS, body: "{}" });
  assert.equal(put.status, 405);
  assert.equal(put.headers.allow, "GET, POST, DELETE");
  assert.equal((await raw(f.port, { method: "GET" })).status, 400);
  assert.equal(JSON.parse((await raw(f.port, { method: "DELETE" })).body).error.code, -32600);
  const missing = await raw(f.port, { method: "GET", headers: { "Mcp-Session-Id": "nope" } });
  assert.equal(missing.status, 404);
  assert.deepEqual(JSON.parse(missing.body).error, { code: -32001, message: "Session not found" });

  assert.equal((await raw(f.port, { headers: { ...JSON_HEADERS, "Content-Type": "text/plain" }, body: initBody() })).status, 415);
  assert.equal((await raw(f.port, { headers: { ...JSON_HEADERS, "Content-Type": "application/json; charset=utf-8" }, body: initBody() })).status, 200);
  assert.equal((await raw(f.port, { headers: JSON_HEADERS, body: "{not json" })).status, 400);
  const notInit = await raw(f.port, { headers: JSON_HEADERS, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal(notInit.status, 400);
  // Over 4 MiB, declared or streamed: 413, and the server stops reading (the client may see EPIPE).
  assert.equal(await statusOf(f.port, { ...JSON_HEADERS, "Content-Length": String(5 * 1024 * 1024) }, "{"), 413);
  assert.equal(await statusOf(f.port, { ...JSON_HEADERS, "Transfer-Encoding": "chunked" }, "x".repeat(4 * 1024 * 1024 + 1)), 413);
  assert.equal(f.http.sessions.size, 2, "only the two valid initializes made sessions");
});

test("Host/Origin without a token: loopback only", async (t) => {
  const f = await serve(t);
  const init = (headers: Record<string, string>) => raw(f.port, { headers: { ...JSON_HEADERS, ...headers }, body: initBody() });
  for (const host of [`127.0.0.1:${f.port}`, `localhost:${f.port}`, "[::1]:80", "LOCALHOST"]) {
    assert.equal((await init({ Host: host })).status, 200, host);
  }
  // (Node's client turns an empty Host into its own; a missing Host is refused by Node's parser.)
  for (const host of [TAILNET, `${TAILNET}:443`, "evil.example", "a b", "user@127.0.0.1", "127.0.0.1:99999", "127.0.0.1/x"]) {
    assert.equal((await init({ Host: host })).status, 403, host);
  }
  assert.equal((await init({ Origin: "http://localhost:3000" })).status, 200);
  assert.equal((await init({ Origin: "http://[::1]:3000" })).status, 200);
  for (const origin of ["https://evil.example", "null", "not a url", `https://${TAILNET}`]) {
    const r = await init({ Origin: origin });
    assert.equal(r.status, 403, origin);
    assert.match(r.body, /Forbidden/);
  }
});

test("Host/Origin with a token: any Host after auth; Origin must be loopback or the request's own host", async (t) => {
  const f = await serve(t, { env: { REX_PACK_MCP_TOKEN: TOKEN } });
  const auth = { Authorization: `Bearer ${TOKEN}` };
  const init = (headers: Record<string, string>) => raw(f.port, { headers: { ...JSON_HEADERS, ...auth, ...headers }, body: initBody() });
  assert.equal((await init({ Host: TAILNET })).status, 200);
  assert.equal((await init({ Host: TAILNET, Origin: `https://${TAILNET}` })).status, 200);
  assert.equal((await init({ Host: TAILNET, Origin: `https://${TAILNET.toUpperCase()}:8443` })).status, 200);
  assert.equal((await init({ Host: TAILNET, Origin: "http://localhost:5173" })).status, 200);
  assert.equal((await init({ Host: TAILNET, Origin: "https://evil.example" })).status, 403);
  assert.equal((await init({ Host: "bad host" })).status, 403);
  // Auth comes first: a bad Host without the token is a 401, not a 403.
  assert.equal((await raw(f.port, { headers: { ...JSON_HEADERS, Host: "evil.example" }, body: initBody() })).status, 401);
});

// ---------------------------------------------------------------------------------------------
// Sessions and tools

test("two concurrent clients get independent MCP sessions, Rex sessions, and ls/cleanup", async (t) => {
  const f = await serve(t, { script: { turns: [{ report: "done: {text}" }] } });
  const [a, b] = await Promise.all([f.connect(), f.connect()]);
  assert.notEqual(a.sessionId(), b.sessionId());
  assert.equal(f.http.sessions.size, 2);

  const [ja, jb] = await Promise.all([a.ok("launch", f.launchArgs()), b.ok("launch", f.launchArgs())]);
  assert.equal(ja.job.parent_block, `mcp:${a.sessionId()}`);
  assert.equal(jb.job.parent_block, `mcp:${b.sessionId()}`);
  assert.notEqual(ja.session_id, jb.session_id, "each MCP session made its own Rex session");
  assert.equal(f.paneSession.get(ja.job.block_id), ja.session_id);
  assert.equal(f.paneSession.get(jb.job.block_id), jb.session_id);

  assert.deepEqual((await a.ok("ls")).jobs.map((j: Job) => j.id), [ja.job.id]);
  assert.deepEqual((await b.ok("ls")).jobs.map((j: Job) => j.id), [jb.job.id]);

  await a.ok("wait", { jobs: [ja.job.id], timeout: "10s" });
  await b.ok("wait", { jobs: [jb.job.id], timeout: "10s" });
  const cleaned = await a.ok("cleanup", { done: true });
  assert.deepEqual(cleaned.results.map((r: { id: string }) => r.id), [ja.job.id]);
  assert(!f.openBlocks.has(ja.job.block_id), "a's settled pane closed");
  assert(f.openBlocks.has(jb.job.block_id), "b's pane untouched");
});

test("launch + wait and run over HTTP: progress over SSE, run closes its settled pane unless keep, DELETE closes no pane", async (t) => {
  const f = await serve(t, { script: { turns: [{ delayMs: 400, report: "slow report" }] } });
  const c = await f.connect();

  const launched = await c.ok("launch", f.launchArgs());
  const waited = await c.ok("wait", { jobs: [launched.job.id], timeout: "10s" }, { token: "w" });
  assert.equal(waited.outcome, "done", JSON.stringify(waited));
  assert(c.progress.filter((p) => p.progressToken === "w").length >= 2, "wait progress arrived over SSE");
  assert(f.openBlocks.has(launched.job.block_id), "launch + wait leaves the pane open");

  c.progress.length = 0;
  const ran = await c.ok("run", f.launchArgs(), { token: 0 });
  assert.equal(ran.outcome, "done");
  assert.match(ran.result, /slow report/);
  assert(c.progress.filter((p) => p.progressToken === 0).length >= 2, "run progress arrived over SSE");
  assert(!f.openBlocks.has(ran.job.block_id), "default run closes its settled pane");

  const kept = await c.ok("run", f.launchArgs({ keep: true }));
  assert.equal(kept.outcome, "done");
  assert(f.openBlocks.has(kept.job.block_id), "keep leaves the pane open");

  const open = [...f.openBlocks];
  const closesBefore = f.rex.calls.filter((call) => call[0] === "close").length;
  const id = c.sessionId();
  await c.transport.terminateSession();
  await until(() => !f.http.sessions.has(id), "the MCP session to close");
  assert.deepEqual([...f.openBlocks], open, "ending the MCP session closes no worker pane");
  assert.equal(f.rex.calls.filter((call) => call[0] === "close").length, closesBefore);
  const after = await raw(f.port, { method: "GET", headers: { "Mcp-Session-Id": id } });
  assert.equal(after.status, 404);
});

test("idle sessions are swept after the TTL, never one with a call in flight", async (t) => {
  let now = 1_000_000;
  const f = await serve(t, {
    script: { turns: [{ ending: "hold" }] },
    opts: { idleTtlMs: 60_000, sweepIntervalMs: 3_600_000 },
    deps: { now: () => now },
  });
  const idle = await f.connect();
  const busy = await f.connect();
  const job = await busy.ok("launch", f.launchArgs());
  const pending = busy.call("wait", { jobs: [job.job.id], timeout: "30s" });
  const busyId = busy.sessionId();
  await until(() => (f.http.sessions.get(busyId)?.inFlight ?? 0) > 0, "the wait to be in flight");

  now += 60_000;
  f.http.sweep();
  assert(!f.http.sessions.has(idle.sessionId()), "the idle session was reclaimed");
  assert(f.http.sessions.has(busyId), "the session with a wait in flight stays");
  assert(f.openBlocks.has(job.job.block_id), "reclaiming never closes a pane");
  const gone = await raw(f.port, { method: "GET", headers: { "Mcp-Session-Id": idle.sessionId() } });
  assert.equal(gone.status, 404);

  // Shut down: the wait ends (aborted) rather than hanging the test.
  await f.http.close();
  await pending.catch(() => undefined);
});

test("at maxSessions the least recently seen idle session is evicted; when all are busy, 503", async (t) => {
  let now = 1_000;
  const f = await serve(t, {
    script: { turns: [{ ending: "hold" }] },
    opts: { maxSessions: 2 },
    deps: { now: () => now },
  });
  // Each client also opens a GET stream after initialize: let it land before the clock moves.
  const first = await f.connect();
  await sleep(100);
  now += 10;
  const second = await f.connect();
  await sleep(100);
  now += 10;
  await first.client.listTools(); // first is now the more recently seen
  now += 10;
  const third = await f.connect();
  assert(!f.http.sessions.has(second.sessionId()), "the least recently seen idle session went");
  assert(f.http.sessions.has(first.sessionId()));
  assert(f.http.sessions.has(third.sessionId()));

  // Both remaining sessions busy: a new client is refused, and nobody is evicted.
  const j1 = await first.ok("launch", f.launchArgs());
  const j3 = await third.ok("launch", f.launchArgs());
  const w1 = first.call("wait", { jobs: [j1.job.id], timeout: "30s" });
  const w3 = third.call("wait", { jobs: [j3.job.id], timeout: "30s" });
  await until(() => [...f.http.sessions.values()].every((s) => s.inFlight > 0), "both waits in flight");
  const refused = await raw(f.port, { headers: JSON_HEADERS, body: initBody() });
  assert.equal(refused.status, 503);
  assert.equal(f.http.sessions.size, 2);
  assert(f.openBlocks.has(j1.job.block_id) && f.openBlocks.has(j3.job.block_id));

  await f.http.close();
  await Promise.allSettled([w1, w3]);
});

test("X-Rex-Block attaches an open pane at initialize, and refuses a bad format or a closed pane", async (t) => {
  const f = await serve(t, { script: { turns: [{ report: "ok" }] } });
  const bad = await raw(f.port, { headers: { ...JSON_HEADERS, "X-Rex-Block": "block:nope" }, body: initBody() });
  assert.equal(bad.status, 400);
  assert.match(JSON.parse(bad.body).error.message, /Invalid X-Rex-Block/);
  const closed = await raw(f.port, { headers: { ...JSON_HEADERS, "X-Rex-Block": CLOSED_BLOCK }, body: initBody() });
  assert.equal(closed.status, 400);
  assert.match(JSON.parse(closed.body).error.message, /pane is not open/);
  assert.equal(f.http.sessions.size, 0, "a refused attach made no session");

  const c = await f.connect({ "X-Rex-Block": OPEN_BLOCK });
  const session = f.http.sessions.get(c.sessionId())!;
  assert.equal(session.rexState.attachedBlockId, OPEN_BLOCK);
  assert.deepEqual(session.rexState.session, ATTACHED_SESSION);
  const launched = await c.ok("launch", f.launchArgs());
  assert.equal(launched.job.parent_block, OPEN_BLOCK, "jobs belong to the attached pane");
  assert.equal(launched.session_id, ATTACHED_SESSION.sessionId);
});

test("shutdown during an in-flight wait aborts it, drains, closes the HTTP server, and leaves panes open", async (t) => {
  const f = await serve(t, { script: { turns: [{ ending: "hold" }] } });
  const c = await f.connect();
  const job = await c.ok("launch", f.launchArgs());
  const pending = c.call("wait", { jobs: [job.job.id], timeout: "60s" }, { token: "s" });
  await until(() => c.progress.length >= 1, "the wait to be under way");
  const started = Date.now();
  await f.http.close();
  assert(Date.now() - started < 5_000, "close did not wait out the 60s wait");
  const settled = await Promise.race([pending.then((r) => ({ r }), (e: unknown) => ({ e })), sleep(3_000).then(() => "hung" as const)]);
  assert.notEqual(settled, "hung", "the client's wait call ended");
  assert.equal(f.http.server.listening, false);
  assert.equal(f.http.sessions.size, 0);
  assert(f.openBlocks.has(job.job.block_id), "the worker pane stays open");
  assert(f.running(f.hosts.get(job.job.block_id)), "the worker is still running");
  assert.equal(f.store.get(job.job.id).status, "running");
  await assert.rejects(raw(f.port, { headers: JSON_HEADERS, body: initBody() }), /ECONNREFUSED/);
  await f.http.close(); // idempotent
});

/** Hold every pane open until released, to keep a launch in flight. */
function gateOpen(f: Awaited<ReturnType<typeof serve>>) {
  const inner = f.rex.open;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered = 0;
  f.rex.open = async (p: OpenPane) => {
    entered++;
    await gate;
    return inner(p);
  };
  return { release, entered: () => entered };
}

test("shutdown during an in-flight launch waits for the pane to open and be recorded", async (t) => {
  const f = await serve(t, { script: { turns: [{ ending: "hold" }] } });
  const c = await f.connect();
  const gate = gateOpen(f);
  const pending = c.call("launch", f.launchArgs());
  await until(() => gate.entered() > 0, "the launch to be opening its pane");

  let closed = false;
  const closing = f.http.close().then(() => { closed = true; });
  await sleep(300);
  assert.equal(closed, false, "close waits for the launch");
  gate.release();
  await closing;
  await pending.catch(() => undefined);
  const [job] = f.store.list();
  assert.ok(job?.block_id, "the launch recorded its pane before the server closed");
  assert(f.openBlocks.has(job.block_id), "the worker pane stays open");
  assert.equal(f.http.server.listening, false);
});

test("close() also waits for calls in a session the client already DELETEd", async (t) => {
  const f = await serve(t, { script: { turns: [{ ending: "hold" }] } });
  const c = await f.connect();
  const gate = gateOpen(f);
  const pending = c.call("launch", f.launchArgs());
  await until(() => gate.entered() > 0, "the launch to be opening its pane");
  const id = c.sessionId();
  await c.transport.terminateSession();
  await until(() => !f.http.sessions.has(id), "the MCP session to close");

  let closed = false;
  const closing = f.http.close().then(() => { closed = true; });
  await sleep(300);
  assert.equal(closed, false, "close waits for the DELETEd session's in-flight launch");
  gate.release();
  await closing;
  await pending.catch(() => undefined);
  const [job] = f.store.list();
  assert.ok(job?.block_id, "the launch finished recording its pane");
});

test("startup refuses a token with whitespace, from the file or the environment, without echoing it", async (t) => {
  const dir = tempDir(t, "rex-pack-dir-");
  const start = (opts: McpHttpOptions, env: NodeJS.ProcessEnv = {}) =>
    startMcpHttpServer({ host: "127.0.0.1", port: 0, defaultDir: dir, ...opts }, { env });
  for (const [name, body] of [["space", `${TOKEN} \n`], ["two-newlines", `${TOKEN}\n\n`], ["inner", `tok en\n`], ["crlf-extra", `${TOKEN}\r\n\r\n`]]) {
    const file = join(dir, name!);
    writeFileSync(file, body!, { mode: 0o600 });
    await assert.rejects(start({ tokenFile: file }), (e: unknown) => {
      assert(e instanceof HttpConfigError, String(e));
      assert.match(e.message, /has whitespace in its token/);
      assert(!e.message.includes(TOKEN));
      return true;
    }, name);
  }
  for (const value of [` ${TOKEN}`, `${TOKEN}\n`]) {
    await assert.rejects(start({}, { REX_PACK_MCP_TOKEN: value }), (e: unknown) =>
      e instanceof HttpConfigError && /REX_PACK_MCP_TOKEN has whitespace/.test(e.message) && !e.message.includes(TOKEN));
  }
  // One trailing newline (LF or CRLF) is still fine.
  const crlf = join(dir, "crlf");
  writeFileSync(crlf, `${TOKEN}\r\n`, { mode: 0o600 });
  const s = await start({ tokenFile: crlf });
  t.after(() => s.close());
  assert.equal(s.auth, true);
});

test("runMcpHttpServer prints one startup line without the token and exits 0 on SIGTERM", async (t) => {
  const dir = tempDir(t, "rex-pack-run-");
  const entry = new URL("../src/mcp/index.ts", import.meta.url).href;
  const code = `const m = await import(${JSON.stringify(entry)});
    const c = await m.runMcpHttpServer({ host: "127.0.0.1", port: 0, defaultDir: ${JSON.stringify(dir)} });
    process.stderr.write("resolved " + c + "\\n");`;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], {
    env: { PATH: process.env.PATH ?? "", HOME: dir, REX_PACK_MCP_TOKEN: TOKEN, XDG_CONFIG_HOME: join(dir, "config") },
  });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  let err = "";
  child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
  await until(() => /listening on/.test(err), "the startup line", 15_000);
  assert.match(err, new RegExp(`rex-pack mcp: listening on http://127\\.0\\.0\\.1:\\d+/mcp \\(auth: on, default_dir: ${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`));
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const [status] = await exited;
  assert.equal(status, 0);
  assert.match(err, /resolved 0/);
  assert(!err.includes(TOKEN), "the token never reaches stderr");
});
