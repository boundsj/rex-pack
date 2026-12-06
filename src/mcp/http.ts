// SAFETY: every request passes shutdown (503), path (404), bearer auth (401, before any body is read),
// Host/Origin (403), and method (405), in that order. Closing an MCP session never touches Rex.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { type Config, loadConfig as defaultLoadConfig } from "../config.ts";
import {
  inspectBlock as defaultInspectBlock,
  inspectSession as defaultInspectSession,
  type HttpRexSessionState,
} from "../rex.ts";
import * as auth from "./auth.ts";
import { type HttpCallerOptions, type McpDeps, resolveHttpDefaultDir } from "./context.ts";
import { createRexPackHttpMcpServer, type RexPackMcpServer, runUntilSignal } from "./server.ts";

export { HttpConfigError, isLoopbackHost } from "./auth.ts";

export interface McpHttpOptions {
  host?: string;
  port?: number;
  path?: string;
  defaultDir?: string;
  /** Wins over REX_PACK_MCP_TOKEN and REX_PACK_MCP_TOKEN_FILE. */
  tokenFile?: string;
  scrubEnv?: boolean;
  maxSessions?: number;
  idleTtlMs?: number;
  sweepIntervalMs?: number;
  closeGraceMs?: number;
}

export interface McpHttpDeps extends McpDeps {
  inspectBlock?: typeof defaultInspectBlock;
  inspectSession?: HttpCallerOptions["inspectSession"];
  now?: () => number;
  stderr?: { write: (chunk: string) => unknown };
  homeDir?: string;
}

export interface HttpSession {
  id: string;
  mcp: RexPackMcpServer;
  transport: StreamableHTTPServerTransport;
  rexState: HttpRexSessionState;
  lastSeen: number;
  /** POST and DELETE requests in progress; an open GET stream doesn't count, so a quiet client can be reclaimed. */
  inFlight: number;
  closed: boolean;
}

export interface McpHttpServer {
  server: Server;
  url: string;
  host: string;
  port: number;
  path: string;
  defaultDir: string;
  auth: boolean;
  sessions: Map<string, HttpSession>;
  sweep: () => void;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const BLOCK_PATTERN = /^block:[0-9a-f-]{36}$/i;
const rpcError = (code: number, message: string) => ({ jsonrpc: "2.0", error: { code, message }, id: null });
const SHUTTING_DOWN = rpcError(-32000, "Service Unavailable: server is shutting down");

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return void res.end();
  res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
}

/** The header's single value, undefined when absent, or null when it was sent more than once. */
function header(req: IncomingMessage, name: string): string | null | undefined {
  const raw = req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i]?.toLowerCase() === name);
  if (raw.length > 1) return null;
  const v = req.headers[name];
  return Array.isArray(v) ? (v.length === 1 ? v[0] : null) : v;
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) =>
      reject(new auth.HttpConfigError(`could not listen on ${host}:${port}: ${error.code ?? error.message}`));
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resolve();
    });
  });
}

/** Bounded MCP sessions: idle ones expire, the least recently used idle one makes room, busy ones never close. */
export function createSessionPool(o: { now: () => number; maxSessions: number; idleTtlMs: number }) {
  const sessions = new Map<string, HttpSession>();
  const draining = new Set<Promise<void>>();
  const pool = { sessions, draining, initializing: 0 };
  const close = (session: HttpSession) => {
    if (session.closed) return;
    session.closed = true;
    if (sessions.get(session.id) === session) sessions.delete(session.id);
    session.mcp.abortAll();
    const drained: Promise<void> = session.mcp
      .drain()
      .then(() => session.mcp.server.close())
      .catch(() => undefined)
      .finally(() => draining.delete(drained));
    draining.add(drained);
  };
  const sweep = () => {
    for (const s of sessions.values()) if (s.inFlight === 0 && o.now() - s.lastSeen >= o.idleTtlMs) close(s);
  };
  const makeRoom = (): boolean => {
    while (sessions.size + pool.initializing >= o.maxSessions) {
      const idle = [...sessions.values()].filter((s) => s.inFlight === 0);
      const victim = idle.reduce<HttpSession | undefined>((a, s) => (a && a.lastSeen <= s.lastSeen ? a : s), undefined);
      if (!victim) return false;
      close(victim);
    }
    return true;
  };
  return Object.assign(pool, { close, sweep, makeRoom });
}

function startupConfig(opts: McpHttpOptions, deps: McpHttpDeps) {
  const env = deps.env ?? process.env;
  const stderr = deps.stderr ?? process.stderr;
  const host = (opts.host ?? auth.DEFAULT_HTTP_HOST).trim();
  if (host === "") throw new auth.HttpConfigError("the host is empty");
  const port = opts.port ?? auth.DEFAULT_HTTP_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new auth.HttpConfigError(`invalid port ${String(port)}`);
  const path = auth.normalizeHttpPath(opts.path ?? auth.DEFAULT_HTTP_PATH);
  const warn = (m: string) => stderr.write(`rex-pack mcp: warning: ${m}\n`);
  const token = auth.loadBearerToken({ ...opts, env, warn });
  if (token === null && !auth.isLoopbackHost(host)) {
    throw new auth.HttpConfigError(
      `refusing to listen on ${host} without a bearer token; set REX_PACK_MCP_TOKEN or REX_PACK_MCP_TOKEN_FILE, or pass --token-file`,
    );
  }
  let config: Config | undefined;
  if (opts.defaultDir === undefined && !env.REX_PACK_MCP_DEFAULT_DIR?.trim()) {
    try {
      config = (deps.loadConfig ?? (() => defaultLoadConfig()))();
    } catch {
      throw new auth.HttpConfigError("invalid rex-pack config: run `rex-pack config` in a terminal to see why");
    }
  }
  try {
    const from = {
      env,
      ...(opts.defaultDir !== undefined ? { defaultDir: opts.defaultDir } : {}),
      ...(config ? { config } : {}),
    };
    const defaultDir = resolveHttpDefaultDir({ ...from, ...(deps.homeDir ? { homeDir: deps.homeDir } : {}) });
    return { host, port, path, defaultDir, expected: token === null ? null : auth.tokenDigest(token) };
  } catch (error) {
    throw new auth.HttpConfigError(error instanceof Error ? error.message : String(error));
  }
}

type Pool = ReturnType<typeof createSessionPool>;
interface Served {
  deps: McpHttpDeps;
  pool: Pool;
  defaultDir: string;
  now: () => number;
  closing: () => boolean;
  inspectBlock: typeof defaultInspectBlock;
  inspectSession: typeof defaultInspectSession;
}

/** X-Rex-Block attaches the MCP session to an open pane and its Rex session. Returns a refusal or null. */
async function attachBlock(req: IncomingMessage, rexState: HttpRexSessionState, sv: Served): Promise<string | null> {
  const raw = header(req, "x-rex-block");
  const block = raw === null ? "duplicate" : raw?.trim();
  if (block === undefined || block === "") return null;
  if (!BLOCK_PATTERN.test(block)) return "Invalid X-Rex-Block: expected block:<uuid>";
  const found = await sv.inspectBlock(block).catch(() => ({ status: "unknown" as const }));
  if (found.status !== "open") return "Invalid X-Rex-Block: pane is not open";
  rexState.attachedBlockId = block;
  if (found.sessionId) {
    const info = await sv.inspectSession(found.sessionId).catch(() => ({ status: "unknown" as const }));
    rexState.session = { sessionId: found.sessionId, sessionLabel: info.status === "open" ? info.sessionLabel : null };
  }
  return null;
}

async function initialize(req: IncomingMessage, res: ServerResponse, sv: Served): Promise<void> {
  const { pool, now } = sv;
  if (!/^application\/json\s*(;|$)/i.test(header(req, "content-type") ?? "")) {
    return sendJson(res, 415, rpcError(-32000, "Unsupported Media Type: Content-Type must be application/json"));
  }
  const text = await readBody(req);
  if (text === null) return sendJson(res, 413, rpcError(-32000, "Payload Too Large"), { Connection: "close" });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return sendJson(res, 400, rpcError(-32700, "Parse error"));
  }
  const notInit = "Bad Request: no Mcp-Session-Id header and not an initialize request";
  if (!isInitializeRequest(body)) return sendJson(res, 400, rpcError(-32600, notInit));
  const rexState: HttpRexSessionState = { attachedBlockId: null, session: null };
  const refused = await attachBlock(req, rexState, sv);
  if (refused) return sendJson(res, 400, rpcError(-32602, refused));
  if (sv.closing()) return sendJson(res, 503, SHUTTING_DOWN);
  const busy = rpcError(-32000, "Service Unavailable: too many active MCP sessions");
  if (!pool.makeRoom()) return sendJson(res, 503, busy, { "Retry-After": "5" });
  const id = randomUUID();
  let pending = true;
  const settle = () => {
    if (pending) pool.initializing--;
    pending = false;
  };
  const opts = { mcpSessionId: id, defaultDir: sv.defaultDir, rexState, inspectSession: sv.inspectSession };
  const mcp = createRexPackHttpMcpServer(opts, sv.deps);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => id,
    enableJsonResponse: false,
    onsessioninitialized: () => {
      settle();
      if (!session.closed && !sv.closing()) pool.sessions.set(id, session);
    },
    onsessionclosed: () => pool.close(session),
  });
  const session: HttpSession = { id, mcp, rexState, transport, lastSeen: now(), inFlight: 1, closed: false };
  transport.onerror = () => undefined;
  mcp.server.server.onclose = () => pool.close(session);
  pool.initializing++;
  try {
    await mcp.server.connect(transport);
    await transport.handleRequest(req, res, body);
  } finally {
    settle();
    session.inFlight--;
    session.lastSeen = now();
    if (!pool.sessions.has(id) && !session.closed) {
      session.closed = true;
      mcp.abortAll();
      await mcp.server.close().catch(() => undefined);
    }
  }
}

async function handle(req: IncomingMessage, res: ServerResponse, sv: Served, path: string, expected: Buffer | null) {
  if (sv.closing()) return sendJson(res, 503, SHUTTING_DOWN);
  if ((req.url ?? "").split(/[?#]/, 1)[0] !== path) return sendJson(res, 404, rpcError(-32601, "Not Found"));
  if (expected !== null && !auth.bearerMatches(header(req, "authorization"), expected)) {
    return sendJson(res, 401, rpcError(-32000, "Unauthorized"), { "WWW-Authenticate": "Bearer" });
  }
  if (!auth.hostAndOriginAllowed({ host: header(req, "host"), origin: header(req, "origin") }, expected !== null)) {
    return sendJson(res, 403, rpcError(-32000, "Forbidden: Host or Origin not allowed"));
  }
  const method = req.method ?? "";
  if (!["POST", "GET", "DELETE"].includes(method)) {
    return sendJson(res, 405, rpcError(-32000, "Method Not Allowed"), { Allow: "GET, POST, DELETE" });
  }
  const sessionId = header(req, "mcp-session-id");
  if (sessionId === undefined && method === "POST") return await initialize(req, res, sv);
  const noId = rpcError(-32600, "Bad Request: Mcp-Session-Id header is required");
  if (sessionId === undefined) return sendJson(res, 400, noId);
  const session = sessionId === null ? undefined : sv.pool.sessions.get(sessionId);
  if (!session) return sendJson(res, 404, rpcError(-32001, "Session not found"));
  const counts = method !== "GET" ? 1 : 0;
  session.lastSeen = sv.now();
  session.inFlight += counts;
  try {
    await session.transport.handleRequest(req, res);
  } finally {
    session.inFlight -= counts;
    session.lastSeen = sv.now();
  }
}

/** INVARIANT: every call, even in sessions the client already closed, settles before connections are cut. */
async function shutdown(server: Server, pool: Pool, graceMs: number): Promise<void> {
  const all = [...pool.sessions.values()];
  for (const s of all) s.mcp.abortAll();
  await Promise.allSettled([...all.map((s) => s.mcp.drain()), ...pool.draining]);
  for (const s of all) {
    s.closed = true;
    pool.sessions.delete(s.id);
    await s.transport.close().catch(() => undefined);
    await s.mcp.server.close().catch(() => undefined);
  }
  server.closeIdleConnections();
  const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
  const { promise: graceOver, resolve: endGrace } = Promise.withResolvers<void>();
  const grace = setTimeout(endGrace, graceMs);
  await Promise.race([stopped, graceOver]);
  clearTimeout(grace);
  server.closeAllConnections();
  await stopped;
}

export async function startMcpHttpServer(opts: McpHttpOptions = {}, deps: McpHttpDeps = {}): Promise<McpHttpServer> {
  const now = deps.now ?? Date.now;
  const { host, port, path, defaultDir, expected } = startupConfig(opts, deps);
  const idleTtlMs = opts.idleTtlMs ?? 12 * 60 * 60 * 1000;
  const pool = createSessionPool({ now, maxSessions: opts.maxSessions ?? 64, idleTtlMs });
  let closed: Promise<void> | undefined;
  const sv: Served = {
    deps,
    pool,
    defaultDir,
    now,
    closing: () => closed !== undefined,
    inspectBlock: deps.inspectBlock ?? defaultInspectBlock,
    inspectSession: deps.inspectSession ?? defaultInspectSession,
  };
  const server = createServer((req, res) => {
    handle(req, res, sv, path, expected).catch(() => sendJson(res, 500, rpcError(-32603, "Internal error")));
  });
  await listen(server, port, host);
  const timer = setInterval(pool.sweep, opts.sweepIntervalMs ?? Math.max(1, Math.min(idleTtlMs / 2, 60_000)));
  timer.unref();
  const close = () => {
    clearInterval(timer);
    closed ??= shutdown(server, pool, opts.closeGraceMs ?? 1_500);
    return closed;
  };
  const bound = { host, port: (server.address() as AddressInfo).port, path };
  const url = auth.formatHttpUrl(bound);
  return {
    server,
    ...bound,
    url,
    defaultDir,
    auth: expected !== null,
    sessions: pool.sessions,
    sweep: pool.sweep,
    close,
  };
}

export async function runMcpHttpServer(opts: McpHttpOptions = {}, deps: McpHttpDeps = {}): Promise<number> {
  const http = await startMcpHttpServer(opts, deps);
  const mode = `auth: ${http.auth ? "on" : "off"}, default_dir: ${http.defaultDir}`;
  (deps.stderr ?? process.stderr).write(`rex-pack mcp: listening on ${http.url} (${mode})\n`);
  return await runUntilSignal(http.close);
}
