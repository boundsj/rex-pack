// MCP tool results: one sanitized payload feeds both `content` and `structuredContent`, so the text
// a client shows and the structure an agent reads can never disagree about what was redacted.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "../config.ts";
import { redactSecrets } from "../update/types.ts";

const MASK = "***";
/** A flag or variable name that carries a credential. */
const SECRET_NAME = /(token|secret|key|password|passwd|auth|bearer|credential|cookie)/i;
const FLAG_WORD = String.raw`--?[A-Za-z0-9][\w.-]*`;
const VALUE = String.raw`[^\s"',\]\}]+`;

/** `--api-key=v`, `-token=v`, and `API_KEY=v` style pairs inside one piece of text. */
const FLAG_EQUALS = new RegExp(String.raw`(^|[\s"'\[,(])(${FLAG_WORD})=(${VALUE})`, "g");
/** `--api-key v` with a space between flag and value. */
const FLAG_SPACE = new RegExp(String.raw`(^|[\s"'\[,(])(${FLAG_WORD})([ \t]+)(?!-)(${VALUE})`, "g");
/** `"--api-key","v"` inside a JSON array (as launch migration advice prints saved args). */
const FLAG_JSON_PAIR = new RegExp(String.raw`(["'])(${FLAG_WORD})\1(\s*,\s*)(["'])((?:\\.|(?!\4).)*)\4`, "g");
/** `GITHUB_TOKEN=v` environment-style assignments. */
const ENV_PAIR = new RegExp(String.raw`(^|[\s"'\[,(])([A-Za-z_][A-Za-z0-9_]*)=(${VALUE})`, "g");

/** Mask credential-bearing flag/value and NAME=value pairs in free text. */
export function maskArgText(text: string): string {
  return text
    .replace(FLAG_JSON_PAIR, (all, q, flag: string, sep, q2, value: string) =>
      SECRET_NAME.test(flag) && !flag.includes("=") && value !== MASK ? `${q}${flag}${q}${sep}${q2}${MASK}${q2}` : all)
    .replace(FLAG_EQUALS, (all, pre, flag: string) => (SECRET_NAME.test(flag) ? `${pre}${flag}=${MASK}` : all))
    .replace(FLAG_SPACE, (all, pre, flag: string, gap) => (SECRET_NAME.test(flag) ? `${pre}${flag}${gap}${MASK}` : all))
    .replace(ENV_PAIR, (all, pre, name: string) => (SECRET_NAME.test(name) ? `${pre}${name}=${MASK}` : all));
}

/** Mask credential values in an argv-style list: `--flag=v`, `--flag v` pairs, and `NAME=v`. */
export function maskArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const eq = arg.indexOf("=");
    if (eq > 0) {
      out.push(SECRET_NAME.test(arg.slice(0, eq)) ? `${arg.slice(0, eq)}=${MASK}` : arg);
      continue;
    }
    out.push(arg);
    const next = args[i + 1];
    if (/^--?[A-Za-z]/.test(arg) && SECRET_NAME.test(arg) && next !== undefined && !next.startsWith("-")) {
      out.push(MASK);
      i++;
    }
  }
  return out;
}

/** Redact one string: terminal escapes, URL credentials and queries, known token shapes, and secret flags. */
export function sanitizeText(text: string): string {
  return maskArgText(redactSecrets(text));
}

/** Deep copy with every string sanitized. Object keys and non-string values are kept. Never mutates its input. */
export function sanitize<T>(value: T): T {
  return walk(value) as T;
}

function walk(value: unknown): unknown {
  if (typeof value === "string") return sanitizeText(value);
  if (Array.isArray(value)) return value.map(walk);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = walk(v);
    return out;
  }
  return value;
}

/** A config with every worker's saved `args` masked, ready for `sanitize`. */
export function maskConfig(config: Config): Config {
  if (!config.workers) return config;
  const workers: NonNullable<Config["workers"]> = {};
  for (const [name, worker] of Object.entries(config.workers)) {
    workers[name] = worker.args ? { ...worker, args: maskArgs(worker.args) } : worker;
  }
  return { ...config, workers };
}

const PANE_FIELDS = ["state", "kind", "app", "effective_app", "msg", "updated_at", "alive", "unreachable"] as const;
const OUTCOME_FIELDS = [
  "status", "detail", "turn", "seq", "epoch", "model", "speed", "speedNote", "resetAt", "waitReason",
  "interruptionReason", "heldForInspection", "continuationTurn", "failure",
] as const;

function pick(source: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) if (source[field] !== undefined) out[field] = source[field];
  return out;
}

/**
 * Only the public fields of a live pane record: a pane status file can carry arbitrary extra keys,
 * and those are not passed through. Host requests and outcomes are reported separately by status.
 */
export function projectPane(pane: unknown): Record<string, unknown> | null {
  if (pane === null || typeof pane !== "object") return null;
  const record = pane as Record<string, unknown>;
  const out = pick(record, PANE_FIELDS);
  if (record.outcome !== null && typeof record.outcome === "object") out.outcome = pick(record.outcome as Record<string, unknown>, OUTCOME_FIELDS);
  return out;
}

/** A successful result. `text` (sanitized too) replaces the JSON rendering in `content`, e.g. for a Markdown report. */
export function okResult(structured: Record<string, unknown>, text?: string): CallToolResult {
  const safe = sanitize(structured);
  return {
    content: [{ type: "text", text: text !== undefined ? sanitizeText(text) : JSON.stringify(safe, null, 2) }],
    structuredContent: safe,
  };
}

export function errorMessage(error: unknown): string {
  return sanitizeText(error instanceof Error ? error.message : String(error));
}

/** A failed call: bad arguments, an unknown job, a refused action, or a Rex/runtime error. */
export function errResult(error: unknown): CallToolResult {
  return { isError: true, content: [{ type: "text", text: errorMessage(error) }] };
}
