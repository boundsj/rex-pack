// HTTP MCP bind, path, token, and Host/Origin rules shared by `mcp --http` and `mcp service`.
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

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

/** One trailing newline dropped; blank or whitespace refused; loose permissions warned about. Never echoes the token. */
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
  if (/\s/.test(token)) {
    throw new HttpConfigError(
      `the token file ${path} has whitespace in its token; it must be a single line with no spaces`,
    );
  }
  if ((mode & 0o077) !== 0) warn(`token file ${path} is readable by other users; run chmod 600 ${path}`);
  return token;
}

export interface TokenSource {
  tokenFile?: string;
  env?: NodeJS.ProcessEnv;
  scrubEnv?: boolean;
  warn?: (message: string) => void;
}

/** SAFETY: REX_PACK_MCP_TOKEN leaves `env` here, so no Rex or provider child ever inherits it. */
export function loadBearerToken(opts: TokenSource = {}): string | null {
  const env = opts.env ?? process.env;
  const warn = opts.warn ?? ((m: string) => process.stderr.write(`rex-pack mcp: warning: ${m}\n`));
  const fromEnv = env.REX_PACK_MCP_TOKEN;
  if (fromEnv !== undefined && opts.scrubEnv !== false) delete env.REX_PACK_MCP_TOKEN;
  if (opts.tokenFile !== undefined && opts.tokenFile.trim() !== "") return readTokenFile(opts.tokenFile, warn);
  if (fromEnv !== undefined && fromEnv !== "") {
    if (fromEnv.trim() === "") throw new HttpConfigError("REX_PACK_MCP_TOKEN is blank");
    if (/\s/.test(fromEnv)) {
      throw new HttpConfigError("REX_PACK_MCP_TOKEN has whitespace in it; it must have no spaces or newlines");
    }
    return fromEnv;
  }
  const file = env.REX_PACK_MCP_TOKEN_FILE;
  return file !== undefined && file.trim() !== "" ? readTokenFile(file, warn) : null;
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

/** SAFETY: no token means loopback Host and Origin only; with one, an Origin is loopback or the Host. Null: duplicate. */
export function hostAndOriginAllowed(
  headers: { host?: string | null | undefined; origin?: string | null | undefined },
  authOn: boolean,
): boolean {
  const host = hostHeaderName(headers.host);
  if (host === null || (!authOn && !isLoopbackHost(host))) return false;
  if (headers.origin === undefined) return true;
  let origin: string;
  try {
    origin = bare(new URL(headers.origin ?? "").hostname);
  } catch {
    return false;
  }
  return origin !== "" && (isLoopbackHost(origin) || (authOn && origin === host));
}
