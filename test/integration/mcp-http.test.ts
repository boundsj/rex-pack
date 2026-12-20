// `rex-pack mcp --http` and `rex-pack mcp service` as real child processes (the built dist/cli.js):
// real node:http, raw sockets for the request chain, the SDK's Streamable HTTP client, the fake `rex`
// CLI opening real panes, and fake launchctl/systemctl on PATH so no real service is ever installed.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { connect as tcp } from "node:net";
import { isAbsolute, join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { resolveHttpDefaultDir } from "../../src/mcp/context.ts";
import { startMcpHttpServer } from "../../src/mcp/http.ts";
import {
  defaultTokenFilePath,
  installService,
  parseLaunchdProgramArguments,
  parseSystemctlShow,
  parseSystemdExecStart,
  renderLaunchdPlist,
  renderSystemdUnit,
  type ServiceDeps,
  ServiceError,
  serviceStatus,
  uninstallService,
} from "../../src/mcp/service.ts";
import { TOOL_NAMES } from "../../src/mcp/tools.ts";
import { fakeClaudeCli } from "../helpers/fake-claude-cli.ts";
import { fakeRexCli } from "../helpers/fake-rex-cli.ts";
import { DIST_CLI, freePort, startHttpMcp, tempDir } from "../helpers/mcp-harness.ts";
import { until } from "../helpers/until.ts";

// biome-ignore lint/suspicious/noExplicitAny: tool replies are asserted field by field.
type Json = any;
type Reply = { isError?: boolean; content: Array<{ type: string; text?: string }>; structuredContent?: Json };

const TOKEN = "tok-3f9a1c0d7e2b4a6f8c5d9e1b";
const ACCOUNT = { email: "worker@example.com", subscriptionType: "max", apiProvider: "firstParty" };
const GIT_ID = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
const textOf = (r: Reply) => r.content.map((c) => c.text ?? "").join("\n");

// A pane worker that reports Rex status itself and answers each brief with a report naming whether
// the bearer token reached its environment.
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
  const seen = ["REX_PACK_MCP_TOKEN", "REX_PACK_MCP_TOKEN_FILE"].map((k) => (k in process.env ? "present" : "absent"));
  writeFileSync(target, "PANE REPORT token " + seen.join(" file ") + "\\n");
  setTimeout(() => status("idle"), 50);
});
`;

function world(t: TestContext) {
  const root = realpathSync(mkdtempSync(join("/tmp", "rpmh-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rex = fakeRexCli(t);
  const claude = fakeClaudeCli(t, { account: ACCOUNT, turns: [{ delayMs: 30_000 }] });
  const parent = rex.addSession("parent");
  const [state, home, work, config] = ["state", "home", "work", "config"].map((name) => join(root, name)) as [
    string,
    string,
    string,
    string,
  ];
  for (const dir of [home, work, config]) mkdirSync(dir);
  const env = rex.env({
    PATH: `${rex.bin}:${claude.bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    XDG_CONFIG_HOME: config,
    REX_PACK_STATE_DIR: state,
    REX_PACK_CONFIG: join(config, "config.json"),
  });
  for (const key of Object.keys(env))
    if (/^(ANTHROPIC_|CLAUDE|REX_SESSION|REX_BLOCK|REX_PACK_|WT_HOME$)/.test(key)) delete env[key];
  Object.assign(env, { REX_PACK_STATE_DIR: state, REX_PACK_CONFIG: join(config, "config.json") });
  const worker = join(root, "pane-worker.cjs");
  writeFileSync(worker, `#!${process.execPath}\n${PANE_WORKER}`, { mode: 0o755 });
  const writeConfig = (value: Json) => writeFileSync(join(config, "config.json"), JSON.stringify(value));
  writeConfig({ workers: { p: { use: "pi", command: worker, transport: "pane" } } });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...GIT_ID, ...args]).toString();
  const serve = (o: Parameters<typeof startHttpMcp>[1] = {}) =>
    startHttpMcp(t, { env, cwd: work, defaultDir: work, token: TOKEN, ...o });
  return { root, rex, claude, parent, state, home, work, config, env, git, writeConfig, serve };
}

/** A connected client that can advertise roots, send extra headers, and counts roots/list requests. */
async function client(
  url: string,
  o: { token?: string | null; headers?: Record<string, string>; roots?: string[] } = {},
) {
  const auth: Record<string, string> = o.token === null ? {} : { Authorization: `Bearer ${o.token ?? TOKEN}` };
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { ...auth, ...o.headers } },
  });
  const c = new Client({ name: "http-e2e", version: "0" }, { capabilities: o.roots ? { roots: {} } : {} });
  let rootsAsked = 0;
  const roots = o.roots;
  if (roots) {
    c.setRequestHandler(ListRootsRequestSchema, () => {
      rootsAsked++;
      return { roots: roots.map((dir) => ({ uri: pathToFileURL(dir).href })) };
    });
  }
  await c.connect(transport);
  const call = async (name: string, args: Json = {}) => (await c.callTool({ name, arguments: args })) as Reply;
  const ok = async (name: string, args: Json = {}) => {
    const r = await call(name, args);
    assert.notEqual(r.isError, true, `${name}: ${textOf(r)}`);
    return r.structuredContent;
  };
  return { client: c, transport, call, ok, rootsAsked: () => rootsAsked, close: () => c.close() };
}

/** One raw HTTP/1.1 request: the status line and headers, read as soon as they arrive. */
function raw(port: number, head: string[], body = "", ms = 5_000): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const socket = tcp(port, "127.0.0.1");
    let data = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      socket.destroy();
      finish(() => reject(new Error(`no reply within ${ms}ms: ${data}`)));
    }, ms);
    socket.setEncoding("utf8").on("data", (chunk: string) => {
      data += chunk;
      const status = /^HTTP\/1\.1 (\d{3})/.exec(data)?.[1];
      if (status && data.includes("\r\n\r\n")) {
        finish(() => resolve({ status: Number(status), text: data }));
        socket.destroy();
      }
    });
    socket.on("error", (error) => finish(() => reject(error)));
    socket.on("close", () => finish(() => reject(new Error(`connection closed: ${data}`))));
    socket.write(`${head.join("\r\n")}\r\n\r\n${body}`);
  });
}

function runCli(
  args: string[],
  env: NodeJS.ProcessEnv,
  ms = 15_000,
  cwd?: string,
): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [DIST_CLI, ...args], { env, ...(cwd ? { cwd } : {}) });
    let [out, err] = ["", ""];
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), ms);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

test("HTTP startup requires a private, valid bearer token even on loopback", async (t) => {
  const w = world(t);
  const port = String(await freePort());
  const http = (...extra: string[]) =>
    runCli(["mcp", "--http", "--port", port, "--default-dir", w.work, ...extra], w.env);
  const missing = await http();
  assert.equal(missing.code, 2);
  assert.match(missing.err, /refusing to listen on 127\.0\.0\.1 without a bearer token.*--token-file/);
  const exposed = await http("--host", "0.0.0.0");
  assert.equal(exposed.code, 2);
  assert.match(exposed.err, /refusing to listen on 0\.0\.0\.0 without a bearer token/);
  const path = await http("--path", "/m cp");
  assert.equal(path.code, 2);
  assert.match(path.err, /invalid MCP path/);
  const spaced = join(w.root, "spaced-token");
  writeFileSync(spaced, "two words\n", { mode: 0o600 });
  const bad = await http("--token-file", spaced);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /whitespace/);
  assert.doesNotMatch(bad.err, /two words/, "the token is never echoed");

  const file = join(w.root, "token");
  writeFileSync(file, "\n", { mode: 0o600 });
  const empty = await http("--token-file", file);
  assert.equal(empty.code, 2);
  assert.match(empty.err, /is empty/);
  writeFileSync(file, `${TOKEN}\r\n`);
  chmodSync(file, 0o620);
  const loose = await http("--token-file", file);
  assert.equal(loose.code, 2);
  assert.match(loose.err, /chmod 600/);
  assert.doesNotMatch(loose.out + loose.err, new RegExp(TOKEN));

  chmodSync(file, 0o600);
  const env = { ...w.env, REX_PACK_MCP_TOKEN_FILE: file };
  for (const value of ["", "  ", `${TOKEN}:`]) {
    const bad = await runCli(["mcp", "--http", "--port", port], { ...env, REX_PACK_MCP_TOKEN: value });
    assert.equal(bad.code, 2);
    assert.match(bad.err, /REX_PACK_MCP_TOKEN (is empty|contains an invalid bearer token)/);
    assert.doesNotMatch(bad.out + bad.err, new RegExp(TOKEN));
  }
  const server = await w.serve({ token: null, env });
  assert.match(server.stderr(), /auth: on/);
  assert.doesNotMatch(server.stderr(), new RegExp(TOKEN));
  await server.connect(TOKEN);
});

test("every request passes 404, 401 before the body, 403, and 405 in order; duplicate headers are refused", async (t) => {
  const w = world(t);
  const server = await w.serve();
  const port = Number(new URL(server.url).port);
  const host = `Host: 127.0.0.1:${port}`;
  const bearer = `Authorization: Bearer ${TOKEN}`;
  const post = [
    "POST /mcp HTTP/1.1",
    host,
    "Content-Type: application/json",
    "Accept: application/json, text/event-stream",
  ];

  assert.equal((await raw(port, ["GET /elsewhere HTTP/1.1", host])).status, 404, "path before auth");
  const started = Date.now();
  const stalled = await raw(port, [...post, "Content-Length: 1000000"]);
  assert.equal(stalled.status, 401, "no token: refused without waiting for the body");
  assert.match(stalled.text, /WWW-Authenticate: Bearer/i);
  assert.ok(Date.now() - started < 2_000);
  assert.equal((await raw(port, [...post, "Authorization: Bearer wrong", "Content-Length: 2"], "{}")).status, 401);
  const twice = await raw(port, [...post, bearer, bearer, "Content-Length: 2"], "{}");
  assert.equal(twice.status, 401, "a duplicated Authorization header is refused even when both match");

  const origin = await raw(port, [...post, bearer, "Origin: http://evil.example", "Content-Length: 2"], "{}");
  assert.equal(origin.status, 403);
  const origins = ["Origin: http://127.0.0.1", "Origin: http://localhost"];
  assert.equal((await raw(port, [...post, bearer, ...origins, "Content-Length: 2"], "{}")).status, 403);
  const hosts = await raw(port, [...post.slice(0, 1), host, "Host: evil.example", bearer, "Content-Length: 2"], "{}");
  assert.equal(hosts.status === 403 || hosts.status === 400, true, `duplicate Host: ${hosts.status}`);
  assert.equal((await raw(port, ["PUT /mcp HTTP/1.1", host, bearer, "Content-Length: 0"])).status, 405);
  assert.equal(
    (await raw(port, [...post, bearer, "Content-Length: 2"], "{}")).status,
    400,
    "not an initialize request",
  );

  const rebinding = await raw(port, ["POST /mcp HTTP/1.1", "Host: evil.example", "Content-Length: 2"], "{}");
  assert.equal(rebinding.status, 401, "a non-loopback Host still requires authentication");
});

test("REX_PACK_MCP_TOKEN leaves the server's environment: a worker launched over HTTP never sees it", async (t) => {
  const w = world(t);
  const server = await w.serve({ token: null, env: { ...w.env, REX_PACK_MCP_TOKEN: TOKEN } });
  assert.match(server.stderr(), /auth: on/);
  await assert.rejects(client(server.url, { token: null }), /401|Unauthorized/);
  const c = await client(server.url);
  const ran = await c.ok("run", { worker: "p", task: "Report your environment.", trust: true, timeout: "20s" });
  assert.equal(ran.outcome, "done", JSON.stringify(ran));
  assert.match(ran.result, /PANE REPORT token absent file absent/);
});

test("HTTP callers get no parent-folder trust and the server never sends roots/list, even for prune", async (t) => {
  const w = world(t);
  const main = join(w.root, "main");
  mkdirSync(main);
  w.git(main, "init", "-q", "-b", "main");
  w.git(main, "commit", "-q", "--allow-empty", "-m", "init");
  const tree = join(w.root, "tree");
  w.git(main, "worktree", "add", "-q", "-b", "side", tree);
  mkdirSync(join(w.config, "muse"));
  writeFileSync(
    join(w.config, "muse", "trust.json"),
    JSON.stringify({ projects: { [main]: { decision: "trusted" } } }),
  );
  const muse = join(w.root, "fake-muse");
  writeFileSync(muse, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  w.writeConfig({ workers: { m: { use: "muse", command: muse } } });

  // The server runs in, and defaults to, the worktree a stdio parent there would get trust for.
  const server = await w.serve({ cwd: tree, defaultDir: tree });
  const c = await client(server.url, { roots: [w.work] });
  const launched = await c.ok("launch", { worker: "m", task: "x" });
  assert.equal(launched.job.workdir, tree, "the server's default folder, never a client root");
  assert.equal(launched.job.status, "blocked");
  assert.match(launched.job.detail ?? "", /folder is untrusted/, "cwd: null, so no inParentFolder trust");
  const relative = await c.ok("launch", { worker: "m", task: "x", dir: "." });
  assert.equal(relative.job.workdir, tree);
  const pruned = await c.ok("prune", { dry_run: true });
  assert.equal(pruned.dry_run, true);
  await c.ok("workers");
  await c.ok("playbooks");
  assert.equal(c.rootsAsked(), 0, "roots/list was never sent");
});

test("the first launch opens a Rex session lazily; session and X-Rex-Block target existing ones", async (t) => {
  const w = world(t);
  const server = await w.serve();
  const c = await client(server.url);
  const before = await c.ok("ls");
  assert.deepEqual(before.jobs, []);
  assert.equal(before.session_id, undefined, "no Rex session until a launch needs one");
  assert.equal(Object.keys(w.rex.read().sessions).length, 1);
  const lazy = await c.ok("launch", { worker: "p", task: "x", trust: true });
  assert.match(lazy.session_id, /^session:/);
  assert.notEqual(lazy.session_id, w.parent.sessionId);
  assert.ok(lazy.job.parent_block.startsWith("mcp:"));
  assert.equal((await c.ok("ls")).session_id, lazy.session_id);
  assert.equal((await c.ok("status", { job: lazy.job.id })).session_id, lazy.session_id);

  const named = await c.ok("launch", { worker: "p", task: "x", trust: true, session: "parent" });
  assert.equal(named.session_id, w.parent.sessionId);
  assert.equal(w.rex.read().blocks[named.job.block_id]?.session, w.parent.sessionId);
  assert.equal(w.rex.read().blocks[named.job.block_id]?.window, w.parent.windowId);
  assert.equal(w.rex.read().sessions[w.parent.sessionId]?.active, w.parent.windowId);
  assert.equal((await c.ok("ls")).session_id, lazy.session_id);
  const again = await c.ok("launch", { worker: "p", task: "x", trust: true });
  assert.equal(again.session_id, lazy.session_id);
  assert.equal(w.rex.read().blocks[again.job.block_id]?.window, w.rex.read().blocks[lazy.job.block_id]?.window);
  assert.equal(Object.keys(w.rex.read().sessions).length, 2);
  const scoped = await c.ok("ls", { session: "parent" });
  assert.deepEqual(
    scoped.jobs.map((j: Json) => j.id),
    [named.job.id],
  );
  assert.equal((await c.call("ls", { session: "nope" })).isError, true);

  assert.equal((await c.ok("wait", { jobs: [named.job.id], timeout: "20s" })).outcome, "done");
  assert.ok((await c.ok("result", { job: named.job.id, keep: true })).text);
  await c.ok("cleanup", { session: "parent" });
  assert.equal(w.rex.read().blocks[named.job.block_id]?.closed, true);
  assert.equal(w.rex.read().blocks[lazy.job.block_id]?.closed, false);
  assert.equal(w.rex.read().blocks[w.parent.blockId]?.closed, false);

  const attached = await client(server.url, { headers: { "X-Rex-Block": w.parent.blockId } });
  const beside = await attached.ok("launch", { worker: "p", task: "x", trust: true });
  assert.equal(beside.session_id, w.parent.sessionId);
  assert.equal(beside.job.parent_block, w.parent.blockId);
  assert.ok(w.rex.calls().some((call) => call.args[0] === "split" && call.args.includes(w.parent.blockId)));
  await assert.rejects(client(server.url, { headers: { "X-Rex-Block": "block:nope" } }), /400|X-Rex-Block/);
});

test("HTTP worker tabs and fresh sessions leave the default session unallocated", async (t) => {
  const w = world(t);
  const server = await w.serve();
  const c = await client(server.url);
  const input = { worker: "p", task: "x", trust: true };
  const session = w.parent.sessionId;
  assert.equal((await c.call("run", { ...input, session, new_session: true })).isError, true);
  assert.equal((await c.call("launch", { ...input, session: w.parent.blockId })).isError, true);
  assert.equal((await c.call("launch", { ...input, block: w.parent.blockId })).isError, true);
  assert.equal((await c.call("launch", { ...input, session, block: w.parent.blockId, tab: true })).isError, true);
  const ran = await c.ok("run", { ...input, session, tab: true, timeout: "20s" });
  assert.equal(ran.session_id, session);
  assert.equal(ran.job.block_id, null);
  assert.match(ran.result, /PANE REPORT/);
  assert.equal(Object.keys(w.rex.read().sessions).length, 1);
  const fresh = await c.ok("launch", { ...input, new_session: true });
  assert.notEqual(fresh.session_id, session);
  assert.equal(fresh.job.worker_session, fresh.session_id);
  assert.equal(Object.keys(w.rex.read().sessions).length, 2);
  assert.equal((await c.ok("ls")).session_id, undefined);
});

test("a DELETEd MCP session drains its calls and leaves Rex alone; SIGTERM drains in-flight calls and exits 0", async (t) => {
  const w = world(t);
  const server = await w.serve();
  const port = Number(new URL(server.url).port);
  const first = await client(server.url);
  t.after(() => first.close().catch(() => undefined));
  const job = (await first.ok("launch", { worker: "claude", task: "Take your time.", trust: true })).job;
  const pending = first.call("wait", { jobs: [job.id], timeout: "60s" }).catch((error: Error) => error);
  await sleep(300);
  const started = Date.now();
  await first.transport.terminateSession();
  assert.ok(Date.now() - started < 2_000, "DELETE answers without waiting for the drain");
  await Promise.race([pending, sleep(3_000, undefined, { ref: false })]);
  assert.equal(w.rex.read().blocks[job.block_id]?.closed, false, "the worker pane stays open");

  const second = await client(server.url);
  t.after(() => second.close().catch(() => undefined));
  assert.equal((await second.ok("status", { job: job.id })).job.id, job.id, "the job belongs to any HTTP caller");
  const waiting = second.call("wait", { jobs: [job.id], timeout: "60s" });
  await sleep(300);
  const exited = once(server.child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  server.child.kill("SIGTERM");
  await until(
    async () => {
      const during = await raw(port, ["GET /mcp HTTP/1.1", `Host: 127.0.0.1:${port}`], "", 1_000).catch(() => null);
      if (!during || during.status === 503) return true;
      assert.equal(during.status, 401, `expected 401 before SIGTERM or 503 while shutting down, got ${during.status}`);
      return undefined;
    },
    "503 or connection close after SIGTERM",
    10_000,
  );
  const reply = await Promise.race([waiting.catch((error: Error) => error), sleep(10_000, "hung", { ref: false })]);
  assert.notEqual(reply, "hung", "the in-flight wait settled during the drain");
  const [code, signal] = await exited;
  assert.deepEqual({ code, signal }, { code: 0, signal: null }, server.stderr());
  assert.equal(w.rex.read().blocks[job.block_id]?.closed, false, "shutdown never closes a worker pane");
});

test("closing an HTTP server answers unauthenticated GET /mcp with 503 before 401 while draining", async (t) => {
  const dir = tempDir(t, "rex-pack-http-shutdown-");
  const entered = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const usage = ((_config: unknown, o: { signal: AbortSignal }) => {
    entered.resolve();
    if (o.signal.aborted) aborted.resolve();
    else o.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    return release.promise.then(() => {
      throw new Error("aborted");
    });
  }) as never;
  const http = await startMcpHttpServer(
    { port: 0, defaultDir: dir, sweepIntervalMs: 3_600_000 },
    { env: { REX_PACK_MCP_TOKEN: TOKEN }, loadConfig: () => ({}), usage },
  );
  t.after(async () => {
    release.resolve();
    await http.close();
  });

  const before = await raw(http.port, ["GET /mcp HTTP/1.1", `Host: 127.0.0.1:${http.port}`]);
  assert.equal(before.status, 401, "unauthenticated GET requires bearer auth before shutdown");

  const c = await client(http.url);
  t.after(() => c.close().catch(() => undefined));
  const inFlight = c.call("usage").catch((error: Error) => error);
  await entered.promise;

  let closed = false;
  const closing = http.close().then(() => {
    closed = true;
  });
  await aborted.promise;
  assert.equal(closed, false, "shutdown waits for the in-flight call to drain");

  const during = await fetch(http.url);
  assert.equal(during.status, 503, "shutting down takes precedence over bearer auth (401)");
  const body = (await during.json()) as { error?: { message?: string } };
  assert.match(body.error?.message ?? "", /shutting down/i);
  assert.equal(closed, false, "shutdown is still waiting while the in-flight call is gated");

  release.resolve();
  await closing;
  assert.equal(closed, true, "shutdown finishes once the in-flight call releases");
  await inFlight;
});

test("idle sessions expire, the least recently used idle one makes room, and all-busy is a 503", async (t) => {
  const dir = tempDir(t, "rex-pack-http-pool-");
  let clock = 1_000_000;
  const blocked = new Set<() => void>();
  const usage = ((_config: unknown, o: { signal: AbortSignal }) =>
    new Promise((_, reject) => {
      const stop = () => reject(new Error("aborted"));
      blocked.add(stop);
      o.signal.addEventListener("abort", stop);
    })) as never;
  const http = await startMcpHttpServer(
    { port: 0, defaultDir: dir, maxSessions: 2, idleTtlMs: 60_000, sweepIntervalMs: 3_600_000 },
    { env: { REX_PACK_MCP_TOKEN: TOKEN }, now: () => clock, loadConfig: () => ({}), usage },
  );
  t.after(() => http.close());
  const [a, b] = [await client(http.url), await client(http.url)];
  assert.equal(http.sessions.size, 2);
  clock += 1_000;
  await b.ok("help");
  const c = await client(http.url);
  assert.equal(http.sessions.size, 2);
  await assert.rejects(a.call("help"), /404|not found/i, "the least recently used idle session was evicted");
  void b.call("usage").catch(() => undefined);
  void c.call("usage").catch(() => undefined);
  await until(() => (blocked.size === 2 ? true : undefined), "both sessions busy");
  await assert.rejects(client(http.url), /503|too many/i);
  for (const stop of blocked) stop();
  await sleep(50);
  clock += 60_000;
  http.sweep();
  assert.equal(http.sessions.size, 0, "idle sessions expire after the TTL");
});

/** Fake launchctl, systemctl, and tailscale on PATH: state in files, every call logged. */
function fakeSupervisors(root: string): { bin: string; calls: () => string[] } {
  const bin = join(root, "svc-bin");
  mkdirSync(bin);
  const log = join(root, "svc-calls.log");
  const loaded = join(root, "svc-loaded");
  const script = (body: string) => `#!/bin/sh\necho "$(basename "$0") $*" >> '${log}'\n${body}\n`;
  writeFileSync(
    join(bin, "launchctl"),
    script(`case "$1" in
  bootout) [ -f '${loaded}' ] || exit 3; rm -f '${loaded}' ;;
  bootstrap) : > '${loaded}' ;;
  print) [ -f '${loaded}' ] || exit 113; printf '\\tstate = running\\n\\tpid = 4242\\n' ;;
esac`),
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "systemctl"),
    script(`case "$*" in
  *restart*) : > '${loaded}' ;;
  *disable*) rm -f '${loaded}' ;;
  *show*) if [ -f '${loaded}' ]; then printf 'LoadState=loaded\\nActiveState=active\\nSubState=running\\nMainPID=777\\n'; else printf 'LoadState=not-found\\nActiveState=inactive\\n'; fi ;;
esac`),
    { mode: 0o755 },
  );
  writeFileSync(join(bin, "tailscale"), script("exit 1"), { mode: 0o755 });
  return { bin, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
}

test("mcp service install, status, and uninstall: 0600 token, no secrets, dry run, escaping round trip", async (t) => {
  if (process.platform !== "darwin" && process.platform !== "linux") return t.skip("launchd or systemd only");
  const w = world(t);
  const svc = fakeSupervisors(w.root);
  const env = { ...w.env, PATH: `${svc.bin}:${w.env.PATH}`, REX_BLOCK: w.parent.blockId, REX_PACK_MCP_TOKEN: TOKEN };
  const service = async (...args: string[]) => {
    const r = await runCli(["mcp", "service", ...args], env);
    assert.doesNotMatch(r.out + r.err, new RegExp(TOKEN), "the token is never printed");
    return r;
  };
  const odd = join(w.root, `Dev "q" 'x' & <y> 100%$HOME\\z`);
  mkdirSync(odd);

  const open = await service("install", "--no-auth");
  assert.equal(open.code, 2);
  assert.match(open.err, /--no-auth is no longer supported/);
  const dry = await service("install", "--dry-run", "--json", "--default-dir", odd);
  assert.equal(dry.code, 0, dry.err);
  const planned = JSON.parse(dry.out);
  assert.equal(planned.tokenAction, "would-generate");
  assert.ok(!existsSync(planned.servicePath) && !existsSync(planned.tokenFile), "a dry run writes nothing");
  assert.deepEqual(
    svc.calls().filter((c) => !c.startsWith("tailscale")),
    [],
    "and runs no supervisor command",
  );

  const installed = await service("install", "--json", "--default-dir", odd);
  assert.equal(installed.code, 0, installed.err);
  const r = JSON.parse(installed.out);
  assert.deepEqual(r.commands, planned.commands, "dry run and live install run the same commands");
  assert.equal(r.running, true);
  assert.equal(statSync(r.tokenFile).mode & 0o777, 0o600);
  assert.match(readFileSync(r.tokenFile, "utf8"), /^[0-9a-f]{64}\n$/);
  const file = readFileSync(r.servicePath, "utf8");
  for (const bad of [
    TOKEN,
    "REX_BLOCK",
    "REX_SESSION",
    "REX_PACK_MCP_TOKEN",
    readFileSync(r.tokenFile, "utf8").trim(),
  ]) {
    assert.ok(!file.includes(bad), bad);
  }
  const parsed = process.platform === "darwin" ? parseLaunchdProgramArguments(file) : parseSystemdExecStart(file);
  assert.deepEqual(parsed, r.programArguments);
  assert.equal(r.programArguments[r.programArguments.indexOf("--default-dir") + 1], odd);
  if (process.platform === "darwin" && existsSync("/usr/bin/plutil"))
    execFileSync("/usr/bin/plutil", ["-lint", r.servicePath]);

  const status = JSON.parse((await service("status", "--json")).out);
  assert.deepEqual([status.installed, status.running, status.authEnabled], [true, true, true]);
  assert.equal(status.defaultDir, odd);

  writeFileSync(r.tokenFile, "two words\n");
  const spaced = await service("install", "--json");
  assert.equal(spaced.code, 2, "a reused token file gets the same checks as mcp --http");
  assert.match(spaced.err, /whitespace.*--generate-token/);
  writeFileSync(r.tokenFile, `${TOKEN}\n`);
  chmodSync(r.tokenFile, 0o644);
  const loose = await service("install", "--json");
  assert.equal(loose.code, 2);
  assert.match(loose.err, /chmod 600.*--generate-token/);
  assert.equal((await service("install", "--path", "/a b")).code, 2, "the same path rules as mcp --http");

  const removed = JSON.parse((await service("uninstall", "--json")).out);
  assert.equal(removed.removed, true);
  assert.ok(!existsSync(r.servicePath));
  assert.ok(existsSync(r.tokenFile), "the token file is kept");
  assert.equal(JSON.parse((await service("status", "--json")).out).installed, false);
});

test("launchd and systemd renderers escape every value and parse back to the same arguments", () => {
  const nasty = `/Users/j "q" 'x' & <y> 100%$HOME\\z`;
  const spec = {
    programArguments: ["/opt/My Node/node", "/a&b/<c>/cli.js", "mcp", "--default-dir", nasty],
    environment: { HOME: "/Users/j & k", PATH: "/a b:/c<d>", REX_BLOCK: "block:x", REX_PACK_MCP_TOKEN: TOKEN },
    workingDirectory: "/Users/j & k",
  };
  for (const [render, parse] of [
    [renderLaunchdPlist, parseLaunchdProgramArguments],
    [renderSystemdUnit, parseSystemdExecStart],
  ] as const) {
    const text = render(spec);
    assert.deepEqual(parse(text), spec.programArguments);
    for (const bad of [TOKEN, "REX_BLOCK", "REX_PACK_MCP_TOKEN"]) assert.ok(!text.includes(bad), bad);
    assert.throws(() => render({ ...spec, programArguments: ["/x\nExecStartPre=/bin/evil"] }), /control character/);
  }
});

test("HTTP lists every tool, and only launch, run, recover, cleanup, ls, and stack take a session", async (t) => {
  const w = world(t);
  const server = await w.serve();
  const c = await client(server.url);
  const { tools } = await c.client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [...TOOL_NAMES].sort());
  assert.equal(tools.length, TOOL_NAMES.length);
  for (const tool of tools) assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} is strict`);
  const withSession = tools.filter((tool) => "session" in (tool.inputSchema.properties ?? {})).map((tool) => tool.name);
  assert.deepEqual(withSession.sort(), ["cleanup", "launch", "ls", "recover", "run", "stack"]);
});

test("a named session never lists, closes, or recovers a local agent's jobs in that Rex session", async (t) => {
  const w = world(t);
  const server = await w.serve();
  // A local agent in the parent pane: its jobs carry the same Rex session as their parent identity.
  const local = { ...w.env, REX_BLOCK: w.parent.blockId, REX_SESSION: w.parent.sessionId };
  const cli = async (...args: string[]) => {
    const r = await runCli(args, local, 20_000, w.work);
    assert.equal(r.code, 0, r.err + r.out);
    return JSON.parse(r.out);
  };
  const paneJob = await cli("launch", "-w", "p", "-t", "Report.", "--trust");
  const claudeJob = await cli("launch", "-w", "claude", "-t", "Take your time.", "--trust");
  for (const job of [paneJob, claudeJob]) {
    assert.equal(job.parent_block, w.parent.blockId);
    assert.equal(job.parent_identity, w.parent.sessionId, "the same Rex session the HTTP caller will name");
  }
  assert.equal((await cli("wait", paneJob.id, "--timeout", "20s"))[0].status, "done");
  await until(async () => ((await cli("status", claudeJob.id)).job.status === "running" ? true : undefined), "turn");
  const host = JSON.parse(
    readFileSync(join(w.rex.dir, "panes", claudeJob.block_id.replaceAll(":", "_"), "pane.json"), "utf8"),
  ).child;
  process.kill(host, "SIGKILL");
  await until(() => (w.rex.exit(claudeJob.block_id) ? true : undefined), "the local host to die");

  const c = await client(server.url);
  const named = (
    await c.ok("launch", { worker: "p", task: "x", trust: true, session: "parent", block: w.parent.blockId })
  ).job;
  assert.match(named.parent_block, /^mcp:/);
  assert.equal(w.rex.read().blocks[named.block_id]?.window, w.parent.windowId);
  assert.equal((await c.ok("wait", { jobs: [named.id], timeout: "20s" })).outcome, "done");
  const listed = await c.ok("ls", { session: "parent" });
  assert.deepEqual(
    listed.jobs.map((j: Json) => j.id),
    [named.id],
    "only the HTTP-launched job",
  );
  const blocks = Object.keys(w.rex.read().blocks).length;
  const recovered = await c.ok("recover", { session: "parent" });
  assert.deepEqual(recovered.entries, [], "the local agent's interrupted worker is not this caller's to resume");
  assert.equal(Object.keys(w.rex.read().blocks).length, blocks, "no replacement pane was opened");
  const cleaned = await c.ok("cleanup", { session: "parent" });
  assert.deepEqual(
    cleaned.results.map((r: Json) => r.id),
    [named.id],
  );
  assert.equal(w.rex.read().blocks[named.block_id]?.closed, true);
  assert.equal(w.rex.read().blocks[paneJob.block_id]?.closed, false, "the local agent's pane stays open");
  assert.equal(await c.call("cleanup", { session: "parent", jobs: [paneJob.id] }).then((r) => r.isError), true);

  // The local agent itself still owns both jobs: the interrupted one is a real recover candidate.
  const mine = await cli("ls");
  assert.deepEqual(mine.map((j: Json) => j.id).sort(), [paneJob.id, claudeJob.id].sort());
  const own = await cli("recover");
  assert.ok(
    own.some((e: Json) => e.id === claudeJob.id),
    JSON.stringify(own),
  );
});

test("HTTP boundaries: 415 non-JSON initialize, 413 oversized body, 400 no session ID, 404 unknown or repeated ID", async (t) => {
  const w = world(t);
  const server = await w.serve();
  const port = Number(new URL(server.url).port);
  const base = [
    `Host: 127.0.0.1:${port}`,
    `Authorization: Bearer ${TOKEN}`,
    "Accept: application/json, text/event-stream",
  ];
  const init = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
  });
  const post = (headers: string[], body = init) =>
    raw(port, ["POST /mcp HTTP/1.1", ...base, ...headers, `Content-Length: ${Buffer.byteLength(body)}`], body);

  const plain = await post(["Content-Type: text/plain"]);
  assert.equal(plain.status, 415);
  assert.match(plain.text, /Unsupported Media Type/);
  assert.equal((await post([])).status, 415, "no Content-Type at all");
  assert.equal((await post(["Content-Type: application/json"], "{nope")).status, 400, "a parse error");
  const huge = await raw(port, [
    "POST /mcp HTTP/1.1",
    ...base,
    "Content-Type: application/json",
    `Content-Length: ${4 * 1024 * 1024 + 1}`,
  ]);
  assert.equal(huge.status, 413, "refused from the declared length, before any body arrives");
  assert.match(huge.text, /Connection: close/i);

  for (const method of ["GET", "DELETE"]) {
    const r = await raw(port, [`${method} /mcp HTTP/1.1`, ...base]);
    assert.equal(r.status, 400, method);
    assert.match(r.text, /Content-Type: application\/json/i);
  }
  const c = await client(server.url);
  const id = c.transport.sessionId;
  assert.ok(id);
  const list = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const json = "Content-Type: application/json";
  assert.equal((await post([json, `Mcp-Session-Id: ${id}`], list)).status, 200, "the real session ID works");
  for (const headers of [[`Mcp-Session-Id: ${randomUUID()}`], [`Mcp-Session-Id: ${id}`, `Mcp-Session-Id: ${id}`]]) {
    const r = await post([json, ...headers], list);
    assert.equal(r.status, 404, headers.join(", "));
    const reply = await raw(port, ["GET /mcp HTTP/1.1", ...base, ...headers]);
    assert.equal(reply.status, 404, `GET ${headers.join(", ")}`);
  }
  assert.equal((await c.ok("help")).mimeType, "text/markdown", "the session survives the refused requests");
});

test("resolveHttpDefaultDir: --default-dir, env, config, ~/Developer, then ~; ~ expands; a bad explicit dir is refused", async (t) => {
  const root = tempDir(t, "rex-pack-default-dir-");
  const home = join(root, "home");
  const [flag, fromEnv, fromConfig, file] = ["flag", "env", "config", "file"].map((n) => join(root, n)) as [
    string,
    string,
    string,
    string,
  ];
  for (const dir of [home, flag, fromEnv, fromConfig]) mkdirSync(dir);
  writeFileSync(file, "not a folder\n");
  const env = { REX_PACK_MCP_DEFAULT_DIR: fromEnv };
  const config = { mcp: { defaultDir: fromConfig } };
  const pick = (o: Parameters<typeof resolveHttpDefaultDir>[0]) => resolveHttpDefaultDir({ homeDir: home, ...o });

  assert.equal(pick({ defaultDir: flag, env, config }), flag);
  assert.equal(pick({ env, config }), fromEnv);
  assert.equal(pick({ defaultDir: "  ", env, config }), fromEnv, "a blank source is skipped");
  assert.equal(pick({ env: { REX_PACK_MCP_DEFAULT_DIR: "" }, config }), fromConfig);
  assert.equal(pick({ env: {} }), home, "no ~/Developer: home");
  mkdirSync(join(home, "Developer"));
  assert.equal(pick({ env: {} }), join(home, "Developer"));
  mkdirSync(join(home, "proj"));
  assert.equal(pick({ defaultDir: "~/proj", env: {} }), join(home, "proj"));
  assert.equal(pick({ env: { REX_PACK_MCP_DEFAULT_DIR: "~" } }), home);
  assert.equal(pick({ env: {}, config: { mcp: { defaultDir: "~/proj" } } }), join(home, "proj"));

  const refused = (o: Parameters<typeof resolveHttpDefaultDir>[0], source: string) =>
    assert.throws(() => pick(o), new RegExp(`\\(from ${source}\\) does not exist or is not a folder`));
  refused({ defaultDir: join(root, "missing"), env, config }, "--default-dir");
  refused({ defaultDir: file, env, config }, "--default-dir");
  refused({ env: { REX_PACK_MCP_DEFAULT_DIR: file }, config }, "REX_PACK_MCP_DEFAULT_DIR");
  refused({ env: {}, config: { mcp: { defaultDir: join(root, "missing") } } }, "config mcp.defaultDir");

  // The server uses the same order: the env wins over config, and config over ~/Developer.
  const serve = async (deps: Json) => {
    const http = await startMcpHttpServer(
      { port: 0 },
      { homeDir: home, ...deps, env: { ...deps.env, REX_PACK_MCP_TOKEN: TOKEN } },
    );
    t.after(() => http.close());
    return http.defaultDir;
  };
  assert.equal(await serve({ env, loadConfig: () => config }), fromEnv);
  assert.equal(await serve({ env: {}, loadConfig: () => config }), fromConfig);
  assert.equal(await serve({ env: {}, loadConfig: () => ({}) }), join(home, "Developer"));
  const bad = await runCli(["mcp", "--http", "--port", String(await freePort())], {
    ...world(t).env,
    REX_PACK_MCP_TOKEN: TOKEN,
    REX_PACK_MCP_DEFAULT_DIR: file,
  });
  assert.equal(bad.code, 2);
  assert.match(bad.err, /from REX_PACK_MCP_DEFAULT_DIR\) does not exist or is not a folder/);
});

/** Programmatic service deps: a temp home, a stateful fake launchctl/systemctl/tailscale, no real sleeps. */
function serviceDeps(
  t: TestContext,
  platform: string,
  o: { bootstrapFailures?: number; running?: boolean; dns?: string; failEnable?: boolean; failDisable?: boolean } = {},
) {
  const home = tempDir(t, "rex-pack-svc-");
  const calls: string[] = [];
  const sleeps: number[] = [];
  let loaded = false;
  let tokens = 0;
  let bootstrapFailures = o.bootstrapFailures ?? 0;
  const res = (code: number, stdout = "", stderr = "") => ({ code, stdout, stderr });
  const run = async (cmd: string, args: readonly string[]) => {
    calls.push([cmd, ...args].join(" "));
    const up = o.running ?? true;
    if (cmd === "tailscale") return o.dns ? res(0, JSON.stringify({ Self: { DNSName: o.dns } })) : res(1, "", "down");
    if (cmd === "launchctl") {
      if (args[0] === "bootout") {
        if (!loaded) return res(3, "", "Boot-out failed: 3");
        loaded = false;
        return res(0);
      }
      if (args[0] === "bootstrap") {
        if (bootstrapFailures-- > 0) return res(5, "", "Bootstrap failed: 5: Input/output error");
        loaded = true;
        return res(0);
      }
      if (args[0] === "print")
        return loaded ? res(0, up ? "\tstate = running\n\tpid = 4242\n" : "\tstate = waiting\n") : res(113, "", "none");
    }
    if (cmd === "systemctl") {
      const verb = args[1];
      if (verb === "enable" && o.failEnable) return res(1, "", "Failed to enable unit: Unit file is masked.");
      if (verb === "disable" && o.failDisable) return res(1, "", "Failed to disable unit: Access denied");
      if (verb === "restart") loaded = true;
      if (verb === "disable") loaded = false;
      if (verb === "show") {
        if (!loaded) return res(0, "LoadState=not-found\nActiveState=inactive\nSubState=dead\nMainPID=0\n");
        const state = up ? "ActiveState=active\nSubState=running\nMainPID=777" : "ActiveState=failed\nSubState=failed";
        return res(0, `LoadState=loaded\n${state}\n`);
      }
      return res(0);
    }
    return res(127, "", `${cmd}: not found`);
  };
  const deps: Partial<ServiceDeps> = {
    platform: platform as NodeJS.Platform,
    env: { PATH: "/usr/bin:/bin", REX_BLOCK: "block:x", REX_PACK_MCP_TOKEN: TOKEN },
    homeDir: home,
    uid: 501,
    user: "tester",
    nodePath: "/opt/node/bin/node",
    cliPath: "/opt/rex-pack/dist/cli.js",
    run,
    sleep: async (ms) => void sleeps.push(ms),
    randomToken: () => `${"ab".repeat(31)}${String(++tokens).padStart(2, "0")}`,
    verifyDelayMs: 0,
  };
  return { home, deps, calls, sleeps, takeCalls: () => calls.splice(0) };
}

test("installService on darwin: bootstrap retry, 0600 token, tailscale hint, reuse vs rotation, status, uninstall", async (t) => {
  const svc = serviceDeps(t, "darwin", { bootstrapFailures: 1, dns: "box.tail1234.ts.net." });
  const work = join(svc.home, "work");
  mkdirSync(work);
  const plist = join(svc.home, "Library", "LaunchAgents", "dev.bounds.rex-pack.mcp.plist");
  const tokenFile = join(svc.home, ".config", "rex-pack", "mcp-token");
  const r = await installService({ port: 8765, defaultDir: work }, svc.deps);
  assert.equal(r.platform, "darwin");
  assert.equal(r.servicePath, plist);
  const target = "gui/501/dev.bounds.rex-pack.mcp";
  const bootstrap = `launchctl bootstrap gui/501 ${plist}`;
  assert.deepEqual(r.commands, [`launchctl bootout ${target}`, bootstrap, bootstrap], "one retry after a failure");
  assert.ok(svc.sleeps.includes(500), "the retry waits first");
  assert.deepEqual(svc.takeCalls(), [
    `launchctl bootout ${target}`,
    `launchctl print ${target}`,
    bootstrap,
    bootstrap,
    `launchctl print ${target}`,
    "tailscale status --json",
  ]);
  assert.deepEqual([r.running, r.pid, r.warnings], [true, 4242, []]);
  assert.deepEqual([r.authEnabled, r.tokenAction, r.tokenFile], [true, "generated", tokenFile]);
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  assert.equal(statSync(join(svc.home, ".config", "rex-pack")).mode & 0o777, 0o700);
  const first = readFileSync(tokenFile, "utf8");
  assert.equal(first, `${"ab".repeat(31)}01\n`);
  const file = readFileSync(plist, "utf8");
  assert.deepEqual(parseLaunchdProgramArguments(file), r.programArguments);
  assert.deepEqual(r.programArguments.slice(0, 4), [
    "/opt/node/bin/node",
    "/opt/rex-pack/dist/cli.js",
    "mcp",
    "--http",
  ]);
  assert.equal(r.programArguments[r.programArguments.indexOf("--token-file") + 1], tokenFile);
  for (const bad of [first.trim(), TOKEN, "REX_BLOCK", "REX_PACK_MCP_TOKEN"]) assert.ok(!file.includes(bad), bad);
  assert.equal(r.errLogPath, join(svc.home, ".local", "state", "rex-pack", "logs", "mcp-http.err.log"));
  assert.deepEqual(r.tailscaleServeHint, {
    command: "tailscale serve --bg --set-path=/mcp http://127.0.0.1:8765/mcp",
    url: "https://box.tail1234.ts.net/mcp",
    note: "Run this to reach the server at https://box.tail1234.ts.net/mcp over your tailnet.",
  });
  assert.ok(r.notes.includes(`Bearer token written to ${tokenFile}`));

  const status = await serviceStatus({}, svc.deps);
  assert.deepEqual(
    [status.installed, status.running, status.pid, status.host, status.port, status.path, status.defaultDir],
    [true, true, 4242, "127.0.0.1", 8765, "/mcp", work],
  );
  assert.deepEqual([status.authEnabled, status.tokenFile], [true, tokenFile]);
  assert.equal(status.tailscaleServeHint?.url, "https://box.tail1234.ts.net/mcp");

  svc.takeCalls();
  const again = await installService({ port: 8765 }, svc.deps);
  assert.equal(again.tokenAction, "reused");
  assert.equal(readFileSync(tokenFile, "utf8"), first, "a reinstall keeps the token");
  assert.ok(again.notes.includes(`Using the existing bearer token in ${tokenFile}`));
  assert.deepEqual(
    again.commands,
    [`launchctl bootout ${target}`, bootstrap],
    "the loaded service is booted out first",
  );
  const rotated = await installService({ port: 8765, generateToken: true }, svc.deps);
  assert.equal(rotated.tokenAction, "generated");
  assert.notEqual(readFileSync(tokenFile, "utf8"), first, "--generate-token rotates it");

  const removed = await uninstallService({}, svc.deps);
  assert.deepEqual(
    [removed.removed, removed.tokenFile, removed.commands],
    [true, tokenFile, [`launchctl bootout ${target}`]],
  );
  assert.equal(existsSync(plist), false);
  assert.ok(existsSync(tokenFile), "uninstall keeps the token file");
  const gone = await serviceStatus({}, svc.deps);
  assert.deepEqual([gone.installed, gone.running, gone.tailscaleServeHint], [false, false, undefined]);
});

test("installService on darwin warns when the agent does not stay running and fails after bootstrap retries", async (t) => {
  const down = serviceDeps(t, "darwin", { running: false });
  const r = await installService({}, down.deps);
  assert.equal(r.running, false);
  assert.equal(r.pid, undefined);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0] ?? "", /did not stay running \(state: waiting\)\. Check .*mcp-http\.err\.log$/);

  const stuck = serviceDeps(t, "darwin", { bootstrapFailures: 10 });
  await assert.rejects(installService({}, stuck.deps), /launchctl bootstrap failed: Bootstrap failed: 5/);
  assert.equal(stuck.calls.filter((c) => c.startsWith("launchctl bootstrap")).length, 4, "the first try and 3 retries");
});

test("installService on linux: systemctl --user, Restart=on-failure, enable-linger note, status, uninstall", async (t) => {
  const svc = serviceDeps(t, "linux");
  const xdg = join(svc.home, "xdg");
  svc.deps.env = { ...svc.deps.env, XDG_CONFIG_HOME: xdg };
  const unitPath = join(xdg, "systemd", "user", "rex-pack-mcp.service");
  const r = await installService({ port: 8766 }, svc.deps);
  assert.equal(r.servicePath, unitPath);
  assert.deepEqual(r.commands, [
    "systemctl --user daemon-reload",
    "systemctl --user enable rex-pack-mcp.service",
    "systemctl --user restart rex-pack-mcp.service",
  ]);
  assert.deepEqual([r.running, r.pid, r.warnings], [true, 777, []]);
  assert.equal(r.tokenFile, join(xdg, "rex-pack", "mcp-token"));
  const unit = readFileSync(unitPath, "utf8");
  for (const line of ["Restart=on-failure", "RestartPreventExitStatus=2", `Environment="XDG_CONFIG_HOME=${xdg}"`])
    assert.ok(unit.includes(line), line);
  assert.ok(!unit.includes("REX_BLOCK") && !unit.includes(TOKEN));
  assert.deepEqual(parseSystemdExecStart(unit), r.programArguments);
  assert.deepEqual(r.notes.slice(0, 2), [
    "To keep the service running after you log out, run: loginctl enable-linger tester",
    "Logs: journalctl --user -u rex-pack-mcp.service",
  ]);
  assert.deepEqual(r.tailscaleServeHint, {
    command: "tailscale serve --bg --set-path=/mcp http://127.0.0.1:8766/mcp",
    note: "Run this to reach the server over your tailnet with HTTPS.",
  });

  const status = await serviceStatus({}, svc.deps);
  assert.deepEqual([status.installed, status.running, status.pid, status.state], [true, true, 777, "active (running)"]);
  assert.equal(status.port, 8766);
  const removed = await uninstallService({}, svc.deps);
  assert.deepEqual(removed.commands, [
    "systemctl --user disable --now rex-pack-mcp.service",
    "systemctl --user daemon-reload",
  ]);
  assert.deepEqual([removed.removed, removed.warnings], [true, []]);
  assert.equal(existsSync(unitPath), false);
  assert.equal((await serviceStatus({}, svc.deps)).installed, false);
});

test("installService on linux: a failed enable throws, a failed unit warns, and disable only warns when installed", async (t) => {
  await assert.rejects(
    installService({}, serviceDeps(t, "linux", { failEnable: true }).deps),
    /systemctl enable failed: Failed to enable unit: Unit file is masked\./,
  );
  const down = await installService({}, serviceDeps(t, "linux", { running: false }).deps);
  assert.equal(down.running, false);
  assert.match(
    down.warnings[0] ?? "",
    /state: failed \(failed\)\)\. Check journalctl --user -u rex-pack-mcp\.service$/,
  );

  const stuck = serviceDeps(t, "linux", { failDisable: true });
  assert.deepEqual(
    (await uninstallService({}, stuck.deps)).warnings,
    [],
    "nothing installed: a failed disable is fine",
  );
  await installService({}, stuck.deps);
  const removed = await uninstallService({}, stuck.deps);
  assert.deepEqual(removed.warnings, ["systemctl disable failed: Failed to disable unit: Access denied"]);
  assert.equal(removed.removed, true);
});

test("parseSystemctlShow reads load, active, and sub state; a failed show is not loaded", () => {
  const show = (code: number, stdout: string) => parseSystemctlShow({ code, stdout, stderr: "" });
  assert.deepEqual(show(1, "LoadState=loaded\nActiveState=active\n"), { loaded: false, running: false });
  assert.deepEqual(show(0, "LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=12\n"), {
    loaded: true,
    running: true,
    pid: 12,
    state: "active (running)",
  });
  assert.deepEqual(show(0, "LoadState=loaded\nActiveState=activating\nSubState=auto-restart\nMainPID=0\n"), {
    loaded: true,
    running: false,
    state: "activating (auto-restart)",
  });
  assert.deepEqual(show(0, " LoadState=not-found \nActiveState=inactive\n"), {
    loaded: false,
    running: false,
    state: "inactive",
  });
});

test("service auth: --no-auth refused, a missing explicit token file needs --generate-token, ~ expands", async (t) => {
  const svc = serviceDeps(t, "darwin", { dns: "box.ts.net" });
  const refusals: Array<[Parameters<typeof installService>[0], RegExp]> = [
    [{ noAuth: true }, /--no-auth is no longer supported/],
    [{ noAuth: true, host: "0.0.0.0" }, /--no-auth is no longer supported/],
    [
      { tokenFile: join(svc.home, "missing-token") },
      /token file does not exist: .*missing-token \(pass --generate-token to create it\)/,
    ],
  ];
  for (const [opts, message] of refusals) {
    const before = svc.calls.length;
    await assert.rejects(installService(opts, svc.deps), (error: Error) => {
      assert.ok(error instanceof ServiceError && error.exitCode === 2, String(error));
      assert.match(error.message, message);
      return true;
    });
    assert.equal(svc.calls.length, before, "a refusal runs no supervisor command");
  }

  const made = await installService({ tokenFile: "~/tokens/mcp", generateToken: true }, svc.deps);
  assert.deepEqual([made.tokenAction, made.tokenFile], ["generated", join(svc.home, "tokens", "mcp")]);
  assert.equal(statSync(made.tokenFile ?? "").mode & 0o777, 0o600);
  const reused = await installService({ tokenFile: "~/tokens/mcp" }, svc.deps);
  assert.equal(reused.tokenAction, "reused");

  const exposed = await installService({ host: "0.0.0.0" }, svc.deps);
  assert.equal(exposed.tailscaleServeHint.command, undefined);
  assert.match(exposed.tailscaleServeHint.note, /binds 0\.0\.0\.0, which is not loopback/);
  await assert.rejects(installService({}, { ...svc.deps, platform: "win32" }), /supports macOS .* not win32/);
});

test("defaultTokenFilePath ignores an empty XDG_CONFIG_HOME instead of returning a relative path", (t) => {
  const saved = process.env.XDG_CONFIG_HOME;
  t.after(() => {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
  });
  process.env.XDG_CONFIG_HOME = "";
  assert.ok(isAbsolute(defaultTokenFilePath()), defaultTokenFilePath());
  assert.ok(isAbsolute(defaultTokenFilePath("")));
  assert.equal(defaultTokenFilePath("/cfg"), "/cfg/rex-pack/mcp-token");
});

test("HTTP wt resolves dir against the server's default folder, never its cwd, and creates, lists, and cleans up", async (t) => {
  const w = world(t);
  const bin = join(w.root, "gh-bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const elsewhere = join(w.root, "elsewhere");
  const proj = join(w.work, "proj");
  for (const repo of [elsewhere, proj]) {
    mkdirSync(repo);
    w.git(repo, "init", "-q", "-b", "main");
    w.git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  }
  const env = { ...w.env, PATH: `${bin}:${w.env.PATH}` };
  const server = await w.serve({ env, cwd: elsewhere, defaultDir: w.work });
  const c = await client(server.url);

  const notRepo = await c.call("wt");
  assert.equal(notRepo.isError, true, "the default folder is not a checkout, and the server's cwd is never used");
  assert.match(textOf(notRepo), /is not in a standard git checkout/);
  assert.ok(textOf(notRepo).includes(w.work), textOf(notRepo));
  assert.equal((await c.call("wt", { action: "cleanup" })).isError, true, "cleanup always needs a name");

  const made = await c.ok("wt", { action: "create", dir: "proj", name: "side" });
  assert.equal(made.main_root, proj);
  assert.equal(made.path, join(w.state, "worktrees", "proj", "side"));
  const listed = await c.ok("wt", { dir: "proj" });
  assert.deepEqual(
    listed.worktrees.map((x: Json) => [x.branch, x.is_main]),
    [
      ["main", true],
      ["side", false],
    ],
  );
  assert.ok(listed.warnings.length > 0, "a signed-out gh degrades to a warning");
  assert.match(execFileSync("git", ["-C", elsewhere, "worktree", "list"]).toString(), /^\S+\s+\S+ \[main\]\n$/);

  const removed = await c.ok("wt", { action: "cleanup", dir: proj, name: "side" });
  assert.equal(removed.removed, true);
  assert.equal(existsSync(made.path), false);
});

test("worktree subfolder: HTTP launch uses dir relative to the default folder", async (t) => {
  const w = world(t);
  w.git(w.work, "init", "-q", "-b", "main");
  mkdirSync(join(w.work, "app"));
  writeFileSync(join(w.work, "app", "file"), "");
  w.git(w.work, "add", ".");
  w.git(w.work, "commit", "-qm", "app");
  const server = await w.serve({ cwd: w.root });
  const c = await client(server.url);
  const { job } = await c.ok("launch", { worker: "p", task: "x", dir: "app", worktree: true });
  assert.equal(job.workdir, join(w.state, "worktrees", "work", job.id, "app"));
  assert.equal(w.rex.read().blocks[job.block_id]?.cwd, job.workdir);
  assert.equal(job.origin_dir, w.work);
  assert.equal((await c.ok("wait", { jobs: [job.id], timeout: "20s" })).outcome, "done");
  await c.ok("cleanup", { jobs: [job.id] });
  await c.close();
});
