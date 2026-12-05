// `rex-pack mcp --http`: the MCP server over Streamable HTTP. One McpServer and one transport per
// MCP session. Every request passes, in order: shutdown (503), path (404), bearer auth (401, before
// any body is read), Host/Origin (403), and method (405). Closing or evicting an MCP session never
// closes a Rex session or a worker pane.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig as defaultLoadConfig, type Config } from "../config.ts";
import { inspectBlock as defaultInspectBlock, inspectSession as defaultInspectSession, type HttpRexSessionState } from "../rex.ts";
import { resolveHttpDefaultDir, type HttpCallerOptions, type McpDeps } from "./context.ts";
import { createRexPackHttpMcpServer, type RexPackMcpServer } from "./server.ts";
import { DEFAULT_HTTP_HOST, DEFAULT_HTTP_PATH, DEFAULT_HTTP_PORT, isLoopbackHost } from "./service.ts";

export { isLoopbackHost };

/** A startup problem with the bind address, path, token, or default folder. The CLI exits 2. */
export class HttpConfigError extends Error {
  exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = "HttpConfigError";
  }
}

export interface McpHttpOptions {
  host?: string;
  port?: number;
  path?: string;
  /** The default folder for jobs (see resolveHttpDefaultDir). */
  defaultDir?: string;
  /** A file holding the bearer token. Wins over REX_PACK_MCP_TOKEN and REX_PACK_MCP_TOKEN_FILE. */
  tokenFile?: string;
  /** Remove REX_PACK_MCP_TOKEN from the environment once read (default true). */
  scrubEnv?: boolean;
  /** Most MCP sessions kept at once (default 64). */
  maxSessions?: number;
  /** An MCP session with no request in flight is closed after this long without a request (default 12h). */
  idleTtlMs?: number;
  /** How often idle sessions are swept (default min(idleTtlMs / 2, 60s)). */
  sweepIntervalMs?: number;
  /** Grace for open responses to flush on close before connections are cut (default 1.5s). */
  closeGraceMs?: number;
}

export interface McpHttpDeps extends McpDeps {
  inspectBlock?: typeof defaultInspectBlock;
  inspectSession?: HttpCallerOptions["inspectSession"];
  now?: () => number;
  stderr?: { write: (chunk: string) => unknown };
  /** For the default folder's `~` and fallbacks. */
  homeDir?: string;
}

export interface HttpSession {
  id: string;
  mcp: RexPackMcpServer;
  transport: StreamableHTTPServerTransport;
  rexState: HttpRexSessionState;
  lastSeen: number;
  /** POST and DELETE requests in progress. An open GET stream doesn't count, so a quiet client can be reclaimed. */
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
  /** Close idle sessions now (the sweep timer calls this too). */
  sweep: () => void;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_SESSIONS = 64;
const DEFAULT_IDLE_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_CLOSE_GRACE_MS = 1_500;
const BLOCK_PATTERN = /^block:[0-9a-f-]{36}$/i;
const HOST_PATTERN = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::(\d{1,5}))?$/i;

/** `path` with a leading `/` and no trailing `/` (except the root). No whitespace or control characters. */
export function normalizeHttpPath(path: string): string {
  // eslint-disable-next-line no-control-regex
  if (!path.startsWith("/") || /[\s\u0000-\u001f\u007f?#]/.test(path)) {
    throw new HttpConfigError(`invalid MCP path ${JSON.stringify(path)}: it must start with / and contain no spaces, control characters, ? or #`);
  }
  const trimmed = path.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

/** Read a token file: one trailing newline dropped, blank or whitespace refused, loose permissions warned about. Never echoes the token. */
export function readTokenFile(path: string, warn: (message: string) => void): string {
  let raw: string;
  let mode: number;
  try {
    mode = statSync(path).mode;
    raw = readFileSync(path, "utf8");
  } catch {
    throw new HttpConfigError(`could not read the token file ${path}`);
  }
  const token = raw.replace(/\r?\n$/, "");
  if (token.trim() === "") throw new HttpConfigError(`the token file ${path} is empty`);
  // A presented token is trimmed, so one with whitespace could never match: refuse it now, not with 401s later.
  if (/\s/.test(token)) {
    throw new HttpConfigError(`the token file ${path} has whitespace in its token; it must be a single line with no spaces`);
  }
  if ((mode & 0o077) !== 0) {
    warn(`rex-pack mcp: warning: token file ${path} is readable by other users; run chmod 600 ${path}\n`);
  }
  return token;
}

/**
 * The bearer token, or null. Precedence: `tokenFile`, then REX_PACK_MCP_TOKEN, then
 * REX_PACK_MCP_TOKEN_FILE. REX_PACK_MCP_TOKEN is removed from `env` once read (unless scrubEnv is
 * false), so the Rex and provider processes this server starts never inherit it.
 */
export function loadBearerToken(
  opts: { tokenFile?: string; env?: NodeJS.ProcessEnv; scrubEnv?: boolean; warn?: (message: string) => void } = {},
): string | null {
  const env = opts.env ?? process.env;
  const warn = opts.warn ?? ((m: string) => process.stderr.write(m));
  const fromEnv = env.REX_PACK_MCP_TOKEN;
  if (fromEnv !== undefined && opts.scrubEnv !== false) delete env.REX_PACK_MCP_TOKEN;
  if (opts.tokenFile !== undefined && opts.tokenFile.trim() !== "") return readTokenFile(opts.tokenFile, warn);
  if (fromEnv !== undefined && fromEnv !== "") {
    if (fromEnv.trim() === "") throw new HttpConfigError("REX_PACK_MCP_TOKEN is blank");
    if (/\s/.test(fromEnv)) throw new HttpConfigError("REX_PACK_MCP_TOKEN has whitespace in it; it must have no spaces or newlines");
    return fromEnv;
  }
  const file = env.REX_PACK_MCP_TOKEN_FILE;
  if (file !== undefined && file.trim() !== "") return readTokenFile(file, warn);
  return null;
}

const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();

/** Whether `header` is `Bearer <token>` for the expected token's digest, compared in constant time. */
export function bearerMatches(header: string | undefined, expected: Buffer): boolean {
  const m = /^Bearer[ \t]+(\S.*)$/i.exec(header?.trim() ?? "");
  if (!m) return false;
  return timingSafeEqual(digest(m[1]!.trim()), expected);
}

const bare = (host: string) => host.toLowerCase().replace(/^\[(.*)\]$/, "$1");

/** The hostname of a well-formed Host header (brackets and port removed), or null. */
export function hostHeaderName(header: string | undefined): string | null {
  if (header === undefined) return null;
  const m = HOST_PATTERN.exec(header.trim());
  if (!m) return null;
  if (m[2] !== undefined && Number(m[2]) > 65535) return null;
  return bare(m[1]!);
}

/**
 * Host and Origin rules. Without a token, both must name loopback. With a token (already checked),
 * any well-formed Host is fine, and an Origin must be loopback or the request's own host.
 */
export function hostAndOriginAllowed(headers: { host?: string | undefined; origin?: string | undefined }, authOn: boolean): boolean {
  const host = hostHeaderName(headers.host);
  if (host === null) return false;
  if (!authOn && !isLoopbackHost(host)) return false;
  if (headers.origin === undefined) return true;
  let origin: string;
  try {
    origin = bare(new URL(headers.origin).hostname);
  } catch {
    return false;
  }
  if (origin === "") return false;
  if (isLoopbackHost(origin)) return true;
  return authOn && origin === host;
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

const rpcError = (code: number, message: string) => ({ jsonrpc: "2.0", error: { code, message }, id: null });

class BodyTooLarge extends Error {}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) throw new BodyTooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new BodyTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      reject(new HttpConfigError(`could not listen on ${host}:${port}: ${error.code ?? error.message}`));
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

/** Validate the options, then listen. Throws HttpConfigError for a bad bind, path, token, or folder. */
export async function startMcpHttpServer(opts: McpHttpOptions = {}, deps: McpHttpDeps = {}): Promise<McpHttpServer> {
  const env = deps.env ?? process.env;
  const stderr = deps.stderr ?? process.stderr;
  const now = deps.now ?? Date.now;
  const inspectBlock = deps.inspectBlock ?? defaultInspectBlock;
  const inspectSession = deps.inspectSession ?? defaultInspectSession;

  const host = (opts.host ?? DEFAULT_HTTP_HOST).trim();
  if (host === "") throw new HttpConfigError("the host is empty");
  const port = opts.port ?? DEFAULT_HTTP_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new HttpConfigError(`invalid port ${String(port)}`);
  const mcpPath = normalizeHttpPath(opts.path ?? DEFAULT_HTTP_PATH);
  const maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const idleTtlMs = opts.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  const closeGraceMs = opts.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;

  const token = loadBearerToken({
    ...(opts.tokenFile !== undefined ? { tokenFile: opts.tokenFile } : {}),
    env, ...(opts.scrubEnv !== undefined ? { scrubEnv: opts.scrubEnv } : {}),
    warn: (m) => stderr.write(m),
  });
  if (token === null && !isLoopbackHost(host)) {
    throw new HttpConfigError(
      `refusing to listen on ${host} without a bearer token; set REX_PACK_MCP_TOKEN or REX_PACK_MCP_TOKEN_FILE, or pass --token-file`,
    );
  }
  const expected = token === null ? null : digest(token);

  let config: Config | undefined;
  if (opts.defaultDir === undefined && !env.REX_PACK_MCP_DEFAULT_DIR?.trim()) {
    try {
      config = (deps.loadConfig ?? (() => defaultLoadConfig()))();
    } catch {
      throw new HttpConfigError("invalid rex-pack config: run `rex-pack config` in a terminal to see why");
    }
  }
  let defaultDir: string;
  try {
    defaultDir = resolveHttpDefaultDir({
      ...(opts.defaultDir !== undefined ? { defaultDir: opts.defaultDir } : {}),
      env, ...(config ? { config } : {}), ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
    });
  } catch (error) {
    throw new HttpConfigError(error instanceof Error ? error.message : String(error));
  }

  const sessions = new Map<string, HttpSession>();
  let initializing = 0;
  let closing = false;
  /** Background drains of sessions already closed (DELETE, sweep, eviction); shutdown waits for them too. */
  const draining = new Set<Promise<void>>();

  /** Idempotent. Never waits for in-flight calls, so a DELETE answers at once. Never touches Rex. */
  const closeSession = (id: string, session = sessions.get(id)) => {
    if (!session || session.closed) return;
    session.closed = true;
    if (sessions.get(id) === session) sessions.delete(id);
    session.mcp.abortAll();
    const drained: Promise<void> = session.mcp.drain().then(() => session.mcp.server.close()).catch(() => undefined)
      .finally(() => { draining.delete(drained); });
    draining.add(drained);
  };

  const sweep = () => {
    const t = now();
    for (const [id, s] of sessions) {
      if (s.inFlight === 0 && t - s.lastSeen >= idleTtlMs) closeSession(id, s);
    }
  };

  /** Make room for one more session. False when every session is busy. */
  const makeRoom = (): boolean => {
    while (sessions.size + initializing >= maxSessions) {
      let victim: HttpSession | undefined;
      for (const s of sessions.values()) {
        if (s.inFlight === 0 && (!victim || s.lastSeen < victim.lastSeen)) victim = s;
      }
      if (!victim) return false;
      closeSession(victim.id, victim);
    }
    return true;
  };

  async function initialize(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const contentType = headerValue(req, "content-type") ?? "";
    if (!/^application\/json\s*(;|$)/i.test(contentType)) {
      sendJson(res, 415, rpcError(-32000, "Unsupported Media Type: Content-Type must be application/json"));
      return;
    }
    let text: string;
    try {
      text = await readBody(req, MAX_BODY_BYTES);
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        sendJson(res, 413, rpcError(-32000, "Payload Too Large"), { Connection: "close" });
        return;
      }
      throw error;
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      sendJson(res, 400, rpcError(-32700, "Parse error"));
      return;
    }
    if (!isInitializeRequest(body)) {
      sendJson(res, 400, rpcError(-32600, "Bad Request: no Mcp-Session-Id header and not an initialize request"));
      return;
    }

    const rexState: HttpRexSessionState = { attachedBlockId: null, session: null };
    const block = headerValue(req, "x-rex-block")?.trim();
    if (block !== undefined && block !== "") {
      if (!BLOCK_PATTERN.test(block)) {
        sendJson(res, 400, rpcError(-32602, "Invalid X-Rex-Block: expected block:<uuid>"));
        return;
      }
      const found = await inspectBlock(block).catch(() => ({ status: "unknown" as const }));
      if (found.status !== "open") {
        sendJson(res, 400, rpcError(-32602, "Invalid X-Rex-Block: pane is not open"));
        return;
      }
      rexState.attachedBlockId = block;
      if (found.sessionId) {
        const info = await inspectSession(found.sessionId).catch(() => ({ status: "unknown" as const }));
        rexState.session = { sessionId: found.sessionId, sessionLabel: info.status === "open" ? info.sessionLabel : null };
      }
    }
    if (closing) {
      sendJson(res, 503, rpcError(-32000, "Service Unavailable: server is shutting down"));
      return;
    }
    if (!makeRoom()) {
      sendJson(res, 503, rpcError(-32000, "Service Unavailable: too many active MCP sessions"), { "Retry-After": "5" });
      return;
    }

    const id = randomUUID();
    let pending = false;
    const settle = () => {
      if (pending) initializing--;
      pending = false;
    };
    const mcp = createRexPackHttpMcpServer({ mcpSessionId: id, defaultDir, rexState, inspectSession }, deps);
    const session: HttpSession = {
      id, mcp, rexState, lastSeen: now(), inFlight: 1, closed: false,
      transport: new StreamableHTTPServerTransport({
        sessionIdGenerator: () => id,
        enableJsonResponse: false,
        onsessioninitialized: () => {
          settle();
          if (!session.closed && !closing) sessions.set(id, session);
        },
        onsessionclosed: () => closeSession(id, session),
      }),
    };
    // A client that drops its POST stream is routine: never crash or log for it.
    session.transport.onerror = () => undefined;
    // The SDK owns transport.onclose once connected; hook the server's close instead.
    mcp.server.server.onclose = () => closeSession(id, session);
    // Counted toward maxSessions until it registers or fails.
    initializing++;
    pending = true;
    try {
      await mcp.server.connect(session.transport);
      await session.transport.handleRequest(req, res, body);
    } finally {
      settle();
      session.inFlight--;
      session.lastSeen = now();
      // Initialization failed before the session registered: release everything it made.
      if (!sessions.has(id) && !session.closed) {
        session.closed = true;
        mcp.abortAll();
        await mcp.server.close().catch(() => undefined);
      }
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (closing) {
      sendJson(res, 503, rpcError(-32000, "Service Unavailable: server is shutting down"));
      return;
    }
    const pathname = (req.url ?? "").split(/[?#]/, 1)[0];
    if (pathname !== mcpPath) {
      sendJson(res, 404, rpcError(-32601, "Not Found"));
      return;
    }
    if (expected !== null && !bearerMatches(headerValue(req, "authorization"), expected)) {
      sendJson(res, 401, rpcError(-32000, "Unauthorized"), { "WWW-Authenticate": "Bearer" });
      return;
    }
    if (!hostAndOriginAllowed({ host: headerValue(req, "host"), origin: headerValue(req, "origin") }, expected !== null)) {
      sendJson(res, 403, rpcError(-32000, "Forbidden: Host or Origin not allowed"));
      return;
    }
    const method = req.method ?? "";
    if (method !== "POST" && method !== "GET" && method !== "DELETE") {
      sendJson(res, 405, rpcError(-32000, "Method Not Allowed"), { Allow: "GET, POST, DELETE" });
      return;
    }

    const sessionId = headerValue(req, "mcp-session-id");
    if (sessionId === undefined) {
      if (method === "POST") {
        await initialize(req, res);
        return;
      }
      sendJson(res, 400, rpcError(-32600, "Bad Request: Mcp-Session-Id header is required"));
      return;
    }
    const session = sessions.get(sessionId);
    if (!session) {
      sendJson(res, 404, rpcError(-32001, "Session not found"));
      return;
    }
    session.lastSeen = now();
    const counts = method !== "GET";
    if (counts) session.inFlight++;
    try {
      await session.transport.handleRequest(req, res);
    } finally {
      if (counts) session.inFlight--;
      session.lastSeen = now();
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, rpcError(-32603, "Internal error"));
      else res.end();
    });
  });
  // Node's default requestTimeout stays; SSE keep-alives hold long waits open.
  await listen(server, port, host);
  const address = server.address() as AddressInfo;
  const boundPort = address.port;

  const sweepEvery = opts.sweepIntervalMs ?? Math.max(1, Math.min(idleTtlMs / 2, 60_000));
  const timer = setInterval(sweep, sweepEvery);
  timer.unref();

  let closed: Promise<void> | undefined;
  const close = () => {
    closed ??= (async () => {
      closing = true;
      clearInterval(timer);
      const all = [...sessions.values()];
      for (const s of all) s.mcp.abortAll();
      // Let every call finish changing durable state and send its reply, including calls in
      // sessions the client already closed.
      await Promise.allSettled([...all.map((s) => s.mcp.drain()), ...draining]);
      for (const s of all) {
        s.closed = true;
        sessions.delete(s.id);
        await s.transport.close().catch(() => undefined);
        await s.mcp.server.close().catch(() => undefined);
      }
      server.closeIdleConnections();
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
      let grace: NodeJS.Timeout | undefined;
      const timedOut = new Promise<void>((resolve) => { grace = setTimeout(resolve, closeGraceMs); });
      await Promise.race([stopped, timedOut]);
      clearTimeout(grace);
      server.closeAllConnections();
      await stopped;
    })();
    return closed;
  };

  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return {
    server, host, port: boundPort, path: mcpPath, defaultDir, auth: expected !== null, sessions,
    url: `http://${urlHost}:${boundPort}${mcpPath}`, sweep, close,
  };
}

/**
 * Serve until SIGINT/SIGTERM. Prints one startup line (never the token) to stderr and resolves
 * with exit code 0 once the server closed. Startup problems throw HttpConfigError.
 */
export async function runMcpHttpServer(opts: McpHttpOptions = {}, deps: McpHttpDeps = {}): Promise<number> {
  const stderr = deps.stderr ?? process.stderr;
  const http = await startMcpHttpServer(opts, deps);
  stderr.write(`rex-pack mcp: listening on ${http.url} (auth: ${http.auth ? "on" : "off"}, default_dir: ${http.defaultDir})\n`);
  return await new Promise<number>((resolve) => {
    let stopping = false;
    const shutdown = () => {
      if (stopping) return;
      stopping = true;
      void http.close().finally(() => {
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        // Every call has settled. Only a stray handle (a slow rex child) could still hold the process.
        setTimeout(() => process.exit(0), 2_000).unref();
        resolve(0);
      });
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
}
