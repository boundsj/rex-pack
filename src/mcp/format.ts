// One sanitized payload feeds both `content` and `structuredContent`, so they never disagree on redaction.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "../config.ts";
import { safeErrorMessage } from "../ops.ts";
import { maskArgs, sanitizeText } from "../secrets.ts";

export { sanitizeText } from "../secrets.ts";

type Fields = Record<string, unknown>;
const isRecord = (value: unknown): value is Fields =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Deep copy with every string sanitized and undefined fields dropped. Never mutates its input. */
function sanitize<T>(value: T): T {
  if (typeof value === "string") return sanitizeText(value) as T;
  if (Array.isArray(value)) return value.map(sanitize) as T;
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([k, v]) => (v === undefined ? [] : [[k, sanitize(v)]])),
  ) as T;
}

export function maskConfig(config: Config): Config {
  const out: Config = { ...config };
  if (config.workers) {
    const masked = Object.entries(config.workers).map(([name, w]) => [
      name,
      w.args ? { ...w, args: maskArgs(w.args) } : w,
    ]);
    out.workers = Object.fromEntries(masked);
  }
  if (config.stack?.diffArgs) out.stack = { ...config.stack, diffArgs: maskArgs(config.stack.diffArgs) };
  return out;
}

const PANE_FIELDS = ["state", "kind", "app", "effective_app", "msg", "updated_at", "alive", "unreachable"];
const HOST_FIELDS = ["alive", "unreachable"];
const OUTCOME_FIELDS = ["status", "detail", "turn", "seq", "epoch", "model", "speed", "speedNote", "resetAt"];
const MORE_OUTCOME = ["waitReason", "interruptionReason", "heldForInspection", "continuationTurn"];
const FAILURE_FIELDS = ["class", "message", "code", "retryable", "resetAt"];

/** Only scalar values, so a field never smuggles a nested object out. */
function pick(source: Fields, fields: readonly string[]): Fields {
  const scalar = (v: unknown) => v === null || ["string", "number", "boolean"].includes(typeof v);
  return Object.fromEntries(fields.filter((f) => scalar(source[f])).map((f) => [f, source[f]]));
}

/** SAFETY: a pane status file can carry arbitrary keys; only the public fields for the job's transport pass. */
export function projectPane(pane: unknown, transport: "pane" | "host"): Fields | null {
  if (!isRecord(pane)) return null;
  if (transport === "pane") return pick(pane, PANE_FIELDS);
  const out = pick(pane, HOST_FIELDS);
  if (isRecord(pane.outcome)) {
    const outcome = pick(pane.outcome, [...OUTCOME_FIELDS, ...MORE_OUTCOME]);
    if (isRecord(pane.outcome.failure)) outcome.failure = pick(pane.outcome.failure, FAILURE_FIELDS);
    out.outcome = outcome;
  }
  return out;
}

/** `text` (sanitized too) replaces the JSON rendering in `content`, e.g. for a Markdown report. */
export function okResult(structured: Fields, text?: string): CallToolResult {
  const safe = sanitize(structured);
  const shown = text !== undefined ? sanitizeText(text) : JSON.stringify(safe, null, 2);
  return { content: [{ type: "text", text: shown }], structuredContent: safe };
}

const errorMessage = (error: unknown): string => sanitizeText(safeErrorMessage(error));

export function errResult(error: unknown): CallToolResult {
  return { isError: true, content: [{ type: "text", text: errorMessage(error) }] };
}
