// MCP tool results: one sanitized payload feeds both `content` and `structuredContent`, so the text
// a client shows and the structure an agent reads can never disagree about what was redacted.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "../config.ts";
import { maskArgs, maskArgText } from "../secrets.ts";
import { safeErrorMessage } from "../ops.ts";
import { redactMarkdownSecrets, stripTerminalEscapes } from "../update/types.ts";

export { maskArgs, maskArgText } from "../secrets.ts";

/**
 * Redact one string: terminal escapes, URL credentials and queries, known token shapes, and secret
 * flags. Markdown around a URL (a link's closing parenthesis, a sentence's period) and a plain
 * in-page anchor such as `#tests` are kept.
 */
export function sanitizeText(text: string): string {
  // Terminal escapes go first: color right before a quoted value would otherwise let the bare-value
  // matcher mask only the color prefix, and the existing mask would hide the quoted secret from any
  // later pass. Flag values are then masked while option boundaries are intact: the generic
  // `Bearer` rule would otherwise mask `Bearer --password v` into `Bearer *** v` and hide the
  // option name the flag matcher needs.
  return redactMarkdownSecrets(maskArgText(stripTerminalEscapes(text)));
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
const HOST_FIELDS = ["alive", "unreachable"] as const;
const OUTCOME_FIELDS = [
  "status", "detail", "turn", "seq", "epoch", "model", "speed", "speedNote", "resetAt", "waitReason",
  "interruptionReason", "heldForInspection", "continuationTurn",
] as const;
const FAILURE_FIELDS = ["class", "message", "code", "retryable", "resetAt"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Only scalar values: a field that should hold a string or number never smuggles a nested object out. */
function pick(source: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const value = source[field];
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") out[field] = value;
  }
  return out;
}

/**
 * Only the public fields of a live pane record, chosen by the job's transport. A pane worker's
 * status file can carry arbitrary extra keys, including one named like a host outcome: none of them
 * pass. A host's turn outcome keeps its typed fields, and its failure only class, message, code,
 * retryable, and resetAt. Host requests are reported separately by status.
 */
export function projectPane(pane: unknown, transport: "pane" | "host"): Record<string, unknown> | null {
  if (!isRecord(pane)) return null;
  if (transport === "pane") return pick(pane, PANE_FIELDS);
  const out = pick(pane, HOST_FIELDS);
  if (isRecord(pane.outcome)) {
    const outcome = pick(pane.outcome, OUTCOME_FIELDS);
    if (isRecord(pane.outcome.failure)) outcome.failure = pick(pane.outcome.failure, FAILURE_FIELDS);
    out.outcome = outcome;
  }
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
  // A JSON parse failure quotes the input it rejected: name it instead (safeErrorMessage).
  return sanitizeText(safeErrorMessage(error));
}

/** A failed call: bad arguments, an unknown job, a refused action, or a Rex/runtime error. */
export function errResult(error: unknown): CallToolResult {
  return { isError: true, content: [{ type: "text", text: errorMessage(error) }] };
}
