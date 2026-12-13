// HTTP MCP bind, path, token, and Host/Origin rules shared by `mcp --http` and `mcp service`.
import { createHash, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 7429;
export const DEFAULT_HTTP_PATH = "/mcp";

const HOST_PATTERN = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::(\d{1,5}))?$/i;
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const LOOPBACK_V4 = new RegExp(`^127\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);

export class HttpConfigError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = "HttpConfigError";
  }
}

export const hasControlChar = (value: string): boolean =>
  [...value].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);

const bare = (host: string) =>
  host
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");

/** True for `localhost`, `::1` / `[::1]`, and any `127.0.0.0/8` address. */
export function isLoopbackHost(host: string): boolean {
  const h = bare(host);
  return h === "localhost" || h === "::1" || LOOPBACK_V4.test(h);
}

export function formatHttpUrl(o: { host: string; port: number; path: string }): string {
  const host = o.host.includes(":") && !o.host.startsWith("[") ? `[${o.host}]` : o.host;
  return `http://${host}:${o.port}${o.path}`;
}

/** `path` with a leading `/` and no trailing `/` (except the root). No whitespace, control characters, `?` or `#`. */
export function normalizeHttpPath(path: string): string {
  if (!path.startsWith("/") || /[\s?#]/.test(path) || hasControlChar(path)) {
    throw new HttpConfigError(
      `invalid MCP path ${JSON.stringify(path)}: it must start with / and contain no spaces, control characters, ? or #`,
    );
  }
  return path.replace(/\/+$/, "") || "/";
}

function validateToken(token: string, source: string): string {
  if (token.trim() === "") throw new HttpConfigError(`${source} is empty`);
  if (/\s/.test(token)) throw new HttpConfigError(`${source} contains whitespace`);
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(token)) throw new HttpConfigError(`${source} contains an invalid bearer token`);
  return token;
}

/** Check permissions on the same open file we read. O_NONBLOCK prevents a FIFO from stalling startup. */
export function readTokenFile(path: string): string {
  const source = `the token file ${path}`;
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new HttpConfigError(`${source} must be a regular file`);
    if ((stat.mode & 0o077) !== 0) throw new HttpConfigError(`${source} must be private; run chmod 600 ${path}`);
    return validateToken(readFileSync(fd, "utf8").replace(/\r?\n$/, ""), source);
  } catch (error) {
    if (error instanceof HttpConfigError) throw error;
    throw new HttpConfigError(`could not read ${source}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export interface TokenSource {
  tokenFile?: string;
  env?: NodeJS.ProcessEnv;
}

/** SAFETY: REX_PACK_MCP_TOKEN leaves `env` here, so no Rex or provider child ever inherits it. */
export function loadBearerToken(opts: TokenSource = {}): string | null {
  const env = opts.env ?? process.env;
  const fromEnv = env.REX_PACK_MCP_TOKEN;
  delete env.REX_PACK_MCP_TOKEN;
  if (opts.tokenFile !== undefined) return readTokenFile(opts.tokenFile);
  if (fromEnv !== undefined) return validateToken(fromEnv, "REX_PACK_MCP_TOKEN");
  const file = env.REX_PACK_MCP_TOKEN_FILE;
  if (file === undefined) return null;
  if (!file.trim()) throw new HttpConfigError("REX_PACK_MCP_TOKEN_FILE is empty");
  return readTokenFile(file);
}

export const tokenDigest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

/** Whether `header` is `Bearer <token>` for the expected digest, compared in constant time. Null is a duplicate. */
export function bearerMatches(header: string | null | undefined, expected: Buffer): boolean {
  const m = /^Bearer[ \t]+(\S.*)$/i.exec(header?.trim() ?? "");
  return m?.[1] !== undefined && timingSafeEqual(tokenDigest(m[1].trim()), expected);
}

export function hostHeaderName(header: string | null | undefined): string | null {
  const m = HOST_PATTERN.exec(header?.trim() ?? "");
  if (!m?.[1] || (m[2] !== undefined && Number(m[2]) > 65535)) return null;
  return bare(m[1]);
}

/** SAFETY: after bearer authentication, an Origin is loopback or the Host. Null: duplicate. */
export function hostAndOriginAllowed(headers: {
  host?: string | null | undefined;
  origin?: string | null | undefined;
}): boolean {
  const host = hostHeaderName(headers.host);
  if (host === null) return false;
  if (headers.origin === undefined) return true;
  let origin: string;
  try {
    origin = bare(new URL(headers.origin ?? "").hostname);
  } catch {
    return false;
  }
  return origin !== "" && (isLoopbackHost(origin) || origin === host);
}
