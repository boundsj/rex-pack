import { z } from "zod";

export const REXLING_V1_MAJOR = 1;
export const AUTH_CHALLENGE_DOMAIN = "rex-pack.rexling.auth";

export const MAX_FRAME_BYTES = 1_048_576;
export const MAX_PROMPT_BYTES = 65_536;
export const MAX_DECISION_BYTES = 262_144;
export const MAX_ANSWER_BYTES = 16_384;
export const MAX_ERROR_MESSAGE_BYTES = 512;
export const MAX_ITEM_TEXT_CODE_UNITS = 160_000;
export const MAX_ITEM_TEXT_JSON_BYTES = 229_376;
export const MIN_HISTORY_MAX_BYTES = 262_144;
export const MAX_HISTORY_MAX_BYTES = 786_432;
export const ITEM_ENVELOPE_RESERVE_BYTES = 32_768;
export const MAX_IN_FLIGHT_REQUESTS = 16;
export const MAX_SUBSCRIPTIONS = 8;
export const MAX_UNSENT_STREAM_BYTES = 4 * 1024 * 1024;
export const HEARTBEAT_INTERVAL_MS = 20_000;
export const SILENCE_RECONNECT_MS = 60_000;
export const CHALLENGE_TTL_MS = 10_000;

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const UUID_BODY = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const UUID_RE = new RegExp(`^${UUID_BODY}$`);
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9._~-]{1,512}$/;
const ISO_UTC_MS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const B64U_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64U_VALS = new Int8Array(128).fill(-1);
for (let i = 0; i < B64U_CHARS.length; i++) B64U_VALS[B64U_CHARS.charCodeAt(i)] = i;

export const utf8ByteLength = (value: string): number => UTF8_ENCODER.encode(value).byteLength;
export const jsonByteLength = (value: unknown): number => utf8ByteLength(JSON.stringify(value));
export const isWellFormedUnicode = (value: string): boolean => value.isWellFormed();

export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

export function hasLineSeparator(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

export function isValidIsoUtcMillis(value: string): boolean {
  if (!ISO_UTC_MS_RE.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

export const isValidChoice = (value: string): boolean =>
  value.length > 0 &&
  isWellFormedUnicode(value) &&
  !hasControlChar(value) &&
  !hasLineSeparator(value) &&
  utf8ByteLength(value) <= 160;

export function isValidPath(value: string): boolean {
  if (!value.startsWith("/") || !isWellFormedUnicode(value)) return false;
  if (hasControlChar(value) || hasLineSeparator(value) || utf8ByteLength(value) >= 1024) return false;
  return !value.split("/").some((segment) => segment === "." || segment === "..");
}

export const isValidPromptText = (value: string): boolean =>
  isWellFormedUnicode(value) &&
  value.trim().length > 0 &&
  !value.includes("\0") &&
  utf8ByteLength(value) <= MAX_PROMPT_BYTES;

const b64uDigit = (s: string, index: number): number => {
  const c = s.charCodeAt(index);
  return c < 128 ? B64U_VALS[c]! : -1;
};

export function decodeBase64Url(value: string): Uint8Array | null {
  if (value.length === 0 || value.length % 4 === 1) return null;
  const out = new Uint8Array(Math.floor((value.length * 3) / 4));
  let pos = 0;
  for (let i = 0; i < value.length; i += 4) {
    const rem = value.length - i;
    const v0 = b64uDigit(value, i);
    const v1 = b64uDigit(value, i + 1);
    if (v0 < 0 || v1 < 0) return null;
    if (rem === 2) {
      if ((v1 & 0x0f) !== 0) return null;
      out[pos++] = (v0 << 2) | (v1 >> 4);
      break;
    }
    const v2 = b64uDigit(value, i + 2);
    if (v2 < 0) return null;
    if (rem === 3) {
      if ((v2 & 0x03) !== 0) return null;
      out[pos++] = (v0 << 2) | (v1 >> 4);
      out[pos++] = ((v1 & 0x0f) << 4) | (v2 >> 2);
      break;
    }
    const v3 = b64uDigit(value, i + 3);
    if (v3 < 0) return null;
    out[pos++] = (v0 << 2) | (v1 >> 4);
    out[pos++] = ((v1 & 0x0f) << 4) | (v2 >> 2);
    out[pos++] = ((v2 & 0x03) << 6) | v3;
  }
  return out;
}

export const isValidBase64UrlBytes = (value: string, expectedBytes: number): boolean =>
  decodeBase64Url(value)?.byteLength === expectedBytes;

const prefixedUuid = (prefix: string) => {
  const re = new RegExp(`^${prefix}:${UUID_BODY}$`);
  return z
    .string()
    .regex(re, `expected ${prefix}:<uuid>`)
    .transform((v) => `${prefix}:${v.slice(prefix.length + 1).toLowerCase()}`);
};

export const Pos = z.int().positive();
export const NonNegInt = z.int().nonnegative();
export const Time = z.string().refine(isValidIsoUtcMillis, "expected UTC RFC 3339 timestamp with milliseconds and Z");
export const IdToken = z.string().regex(ID_RE, "expected opaque ID token");
export const PageToken = z.string().regex(OPAQUE_TOKEN_RE, "expected opaque URL-safe page token");
export const CursorToken = z.string().regex(OPAQUE_TOKEN_RE, "expected opaque URL-safe cursor token");
export const Choice = z.string().refine(isValidChoice, "expected valid choice string");
export const Path = z.string().refine(isValidPath, "expected absolute UTF-8 path without dot segments or controls");
export const PromptText = z.string().refine(isValidPromptText, "expected nonblank UTF-8 prompt <= 65536 bytes");
export const UnicodeString = z.string().refine(isWellFormedUnicode, "expected valid Unicode scalar string");
export const NonEmptyUnicodeString = UnicodeString.min(1);
export const Base64Url32 = z
  .string()
  .refine((v) => isValidBase64UrlBytes(v, 32), "expected 32-byte unpadded base64url");
export const Base64Url64 = z
  .string()
  .refine((v) => isValidBase64UrlBytes(v, 64), "expected 64-byte unpadded base64url");
export const Uuid = z
  .string()
  .regex(UUID_RE, "expected hyphenated UUID")
  .transform((v) => v.toLowerCase());
export const Sid = prefixedUuid("session");
export const Wid = prefixedUuid("window");
export const Bid = prefixedUuid("block");

export type OpenEnum<T extends readonly string[]> = T[number] | (string & {});

export const openEnum = <const T extends readonly [string, ...string[]]>(values: T) =>
  z.union([z.enum(values), IdToken]) as z.ZodType<OpenEnum<T>>;

export const isKnownEnum = <const T extends readonly string[]>(values: T, value: string): value is T[number] =>
  (values as readonly string[]).includes(value);

export const nullableInput = <T extends z.ZodTypeAny>(schema: T) =>
  schema
    .nullable()
    .optional()
    .transform((v) => (v === undefined ? null : v)) as z.ZodType<z.output<T> | null, z.input<T> | null | undefined>;

export interface AuthChallengeFields {
  version: number;
  hostId: string;
  accountId: string;
  deviceId: string;
  connectionId: string;
  nonce: string;
  expiresAt: string;
}

// PROTOCOL: exact 8-line UTF-8 payload signed by Ed25519 without trailing LF or JSON encoding.
export function buildAuthChallengePayload(challenge: AuthChallengeFields): string {
  return [
    AUTH_CHALLENGE_DOMAIN,
    String(challenge.version),
    challenge.hostId,
    challenge.accountId,
    challenge.deviceId,
    challenge.connectionId,
    challenge.nonce,
    challenge.expiresAt,
  ].join("\n");
}

export const buildAuthChallengeBytes = (challenge: AuthChallengeFields): Uint8Array =>
  UTF8_ENCODER.encode(buildAuthChallengePayload(challenge));

export interface TruncatedTextResult {
  text: string;
  truncated: boolean;
  codeUnits: number;
  jsonBytes: number;
}

function safeSurrogateCut(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const prev = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? index - 1 : index;
}

export function truncateItemText(
  text: string,
  maxCodeUnits: number = MAX_ITEM_TEXT_CODE_UNITS,
  maxJsonBytes: number = MAX_ITEM_TEXT_JSON_BYTES,
): TruncatedTextResult {
  const fullJsonBytes = jsonByteLength(text);
  if (text.length <= maxCodeUnits && fullJsonBytes <= maxJsonBytes) {
    return { text, truncated: false, codeUnits: text.length, jsonBytes: fullJsonBytes };
  }
  let lo = 0;
  let hi = Math.min(text.length, maxCodeUnits);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonByteLength(text.slice(0, safeSurrogateCut(text, mid))) <= maxJsonBytes) lo = mid;
    else hi = mid - 1;
  }
  let cut = 0;
  for (const seg of GRAPHEME_SEGMENTER.segment(text)) {
    const end = seg.index + seg.segment.length;
    if (end > maxCodeUnits) break;
    if (end <= lo || jsonByteLength(text.slice(0, end)) <= maxJsonBytes) cut = end;
    else break;
  }
  const out = text.slice(0, cut);
  return { text: out, truncated: true, codeUnits: out.length, jsonBytes: jsonByteLength(out) };
}

export const KNOWN_SERVICE_STATES = [
  "absent",
  "off",
  "stopped",
  "running",
  "incompatible",
  "blocked",
  "unknown",
] as const;
export const KNOWN_TUNNEL_SUPPORTS = ["supported", "missing", "partial", "unknown"] as const;
export const KNOWN_SIGN_IN_STATES = ["signed_in", "signed_out", "unverified"] as const;
export const KNOWN_SDK_STATES = ["ready", "missing", "incompatible", "unverified", "not_required"] as const;
export const KNOWN_CATALOG_KINDS = ["authoritative", "advisory", "none"] as const;
export const KNOWN_THREAD_STATES = [
  "creating",
  "opening",
  "blocked",
  "idle",
  "working",
  "cancelling",
  "unavailable",
  "ended",
] as const;
export const KNOWN_FOLDER_STATES = ["trusted", "request", "hooks", "changed", "settings", "declined", "host"] as const;
export const KNOWN_START_STATUSES = ["accepted", "not_sent", "unknown"] as const;
export const KNOWN_DELIVERY_MODES = ["new", "steer"] as const;
export const KNOWN_RECEIPT_STATUSES = ["pending", "confirmed", "not_sent", "unknown"] as const;
export const KNOWN_RECEIPT_EVIDENCES = [
  "provider_turn_id",
  "stream_echo",
  "assistant_echo",
  "result_echo",
  "history_check",
  "steer_ack",
] as const;
export const KNOWN_CANCEL_STATUSES = ["requested", "interrupted", "already_ended", "not_sent", "unknown"] as const;
export const KNOWN_TURN_STATES = ["working", "completed", "interrupted", "failed", "unknown"] as const;
export const KNOWN_TURN_END_STATUSES = ["completed", "interrupted", "failed"] as const;
export const KNOWN_ITEM_ROLES = ["user", "assistant", "warning", "tool"] as const;
export const KNOWN_TOOL_KINDS = ["read", "edit", "run", "search", "test", "web", "agent", "other"] as const;
export const KNOWN_TOOL_STATUSES = ["started", "running", "completed", "failed", "unknown"] as const;
export const KNOWN_HISTORY_COVERAGES = ["complete", "partial"] as const;
export const KNOWN_REQUEST_KINDS = [
  "folder",
  "command",
  "file_change",
  "permission",
  "question",
  "elicitation",
] as const;
export const KNOWN_SANDBOX_EVIDENCES = ["provider", "requested_bypass", "unknown", "not_applicable"] as const;
export const KNOWN_REQUEST_SCOPES = ["call", "folder_session"] as const;
export const KNOWN_DECISION_STATES = [
  "open",
  "committed",
  "delivered",
  "withdrawn",
  "expired",
  "superseded",
  "unknown",
  "cancelled",
] as const;
export const KNOWN_DECISION_OUTCOMES = ["approve", "deny", "answer"] as const;
export const KNOWN_INDEX_CHANGES = ["upsert", "unavailable", "removed"] as const;
export const KNOWN_GAP_REASONS = ["expired", "overflow", "restart", "source_changed"] as const;
export const KNOWN_GAP_REFRESHES = ["list", "attach_history"] as const;
export const KNOWN_USAGE_WINDOW_KINDS = ["5h", "daily", "weekly", "monthly", "other"] as const;
export const KNOWN_PLAN_USAGE_STATUSES = ["ok", "partial", "unknown", "local"] as const;
export const KNOWN_PLAN_USAGE_FLAGS = ["cached", "stale", "blocked"] as const;
export const KNOWN_TOKENS_STATUSES = ["ok", "partial", "unavailable"] as const;
export const KNOWN_ACTIONS = [
  "start",
  "attach",
  "history",
  "send",
  "steer",
  "cancel",
  "approve",
  "deny",
  "answer",
  "folder",
  "models",
  "tokens",
] as const;
export const KNOWN_ERROR_EFFECTS = ["none", "unknown", "committed"] as const;
export type KnownErrorEffect = (typeof KNOWN_ERROR_EFFECTS)[number];
export const KNOWN_ERROR_RECOVERIES = [
  "update",
  "pair",
  "fix_input",
  "use_terminal",
  "open_setup",
  "review_host",
  "refresh_models",
  "refresh_list",
  "refresh_thread",
  "check_delivery",
  "check_start",
  "retry_read",
] as const;
export type KnownErrorRecovery = (typeof KNOWN_ERROR_RECOVERIES)[number];

export const ERROR_CODE_RECOVERY = {
  incompatible_version: "update",
  unauthorized: "pair",
  revoked: "pair",
  scope_mismatch: "pair",
  invalid_request: "fix_input",
  invalid_answer: "fix_input",
  frame_too_large: "fix_input",
  duplicate_id: "fix_input",
  operation_scope_conflict: "fix_input",
  unsupported_method: "use_terminal",
  unsupported_action: "use_terminal",
  details_unavailable: "use_terminal",
  transport_unavailable: "open_setup",
  prerequisite_missing: "open_setup",
  sdk_unavailable: "open_setup",
  setup_required: "open_setup",
  install_blocked: "open_setup",
  plan_changed: "open_setup",
  upgrade_busy: "open_setup",
  storage_unavailable: "open_setup",
  provider_unavailable: "review_host",
  sign_in_required: "review_host",
  identity_unverified: "review_host",
  trust_required: "review_host",
  hooks_blocked: "review_host",
  project_changed: "review_host",
  settings_changed: "review_host",
  model_unavailable: "refresh_models",
  effort_unavailable: "refresh_models",
  speed_unavailable: "refresh_models",
  thread_unavailable: "refresh_thread",
  history_unavailable: "refresh_thread",
  stale_binding: "refresh_list",
  history_anchor_missing: "refresh_thread",
  list_page_expired: "refresh_list",
  cursor_gap: "refresh_thread",
  turn_changed: "refresh_thread",
  busy: "refresh_thread",
  stale_request: "refresh_thread",
  request_expired: "refresh_thread",
  decision_conflict: "refresh_thread",
  decision_unknown: "refresh_thread",
  delivery_unknown: "check_delivery",
  start_unknown: "check_start",
  timeout: "retry_read",
  rate_limited: "retry_read",
  internal: "retry_read",
} as const satisfies Record<string, KnownErrorRecovery>;

export type KnownErrorCode = keyof typeof ERROR_CODE_RECOVERY;

export const WireErrorMessage = UnicodeString.refine(
  (v) => utf8ByteLength(v) <= MAX_ERROR_MESSAGE_BYTES,
  "error message must be <= 512 UTF-8 bytes",
);

export const WireError = z.object({
  code: IdToken,
  message: WireErrorMessage,
  effect: openEnum(KNOWN_ERROR_EFFECTS),
  recovery: openEnum(KNOWN_ERROR_RECOVERIES),
  retryAfterMs: NonNegInt.exactOptional(),
  operationId: Uuid.exactOptional(),
  supportedVersions: z.array(Pos).min(1).exactOptional(),
  currentSeq: Pos.exactOptional(),
});
export type WireError = z.infer<typeof WireError>;

export interface BuildWireErrorOptions {
  effect?: KnownErrorEffect;
  recovery?: KnownErrorRecovery;
  retryAfterMs?: number;
  operationId?: string;
  supportedVersions?: number[];
  currentSeq?: number;
}

export function buildWireError(code: KnownErrorCode, message: string, options: BuildWireErrorOptions = {}): WireError {
  const raw: Record<string, unknown> = {
    code,
    message: trimUtf8(message, MAX_ERROR_MESSAGE_BYTES),
    effect: options.effect ?? "none",
    recovery: options.recovery ?? ERROR_CODE_RECOVERY[code],
  };
  if (options.retryAfterMs !== undefined) raw.retryAfterMs = options.retryAfterMs;
  if (options.operationId !== undefined) raw.operationId = options.operationId;
  if (options.supportedVersions !== undefined) raw.supportedVersions = options.supportedVersions;
  if (options.currentSeq !== undefined) raw.currentSeq = options.currentSeq;
  return WireError.parse(raw);
}

function trimUtf8(value: string, maxBytes: number): string {
  if (isWellFormedUnicode(value) && utf8ByteLength(value) <= maxBytes) return value;
  let out = "";
  let bytes = 0;
  for (const seg of GRAPHEME_SEGMENTER.segment(value.toWellFormed())) {
    const segBytes = utf8ByteLength(seg.segment);
    if (bytes + segBytes > maxBytes) break;
    out += seg.segment;
    bytes += segBytes;
  }
  return out;
}

export type FramingFailureReason =
  | "oversize"
  | "bom"
  | "empty_line"
  | "cr_disallowed"
  | "invalid_utf8"
  | "invalid_unicode"
  | "malformed_json"
  | "non_finite_number"
  | "not_object"
  | "incomplete_line";

export class NdjsonFramingError extends Error {
  readonly code: "frame_too_large" | "invalid_request";
  readonly reason: FramingFailureReason;

  constructor(code: "frame_too_large" | "invalid_request", reason: FramingFailureReason, message: string) {
    super(message);
    this.name = "NdjsonFramingError";
    this.code = code;
    this.reason = reason;
  }
}

const framingErr = (code: "frame_too_large" | "invalid_request", reason: FramingFailureReason, msg: string) =>
  new NdjsonFramingError(code, reason, msg);

export function assertValidJsonTree(root: unknown): asserts root is Record<string, unknown> {
  if (typeof root !== "object" || root === null || Array.isArray(root)) {
    throw framingErr("invalid_request", "not_object", "NDJSON frame must be a JSON object");
  }
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (typeof cur === "number") {
      if (!Number.isFinite(cur)) throw framingErr("invalid_request", "non_finite_number", "Non-finite JSON number");
    } else if (typeof cur === "string") {
      if (!isWellFormedUnicode(cur)) throw framingErr("invalid_request", "invalid_unicode", "Invalid Unicode string");
    } else if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
    } else if (typeof cur === "object" && cur !== null) {
      for (const [key, val] of Object.entries(cur)) {
        if (!isWellFormedUnicode(key)) throw framingErr("invalid_request", "invalid_unicode", "Invalid Unicode key");
        stack.push(val);
      }
    }
  }
}

export function parseNdjsonLineBytes(
  lineBytes: Uint8Array,
  maxBytes: number = MAX_FRAME_BYTES,
): Record<string, unknown> {
  if (lineBytes.byteLength === 0) throw framingErr("invalid_request", "empty_line", "Empty NDJSON line");
  if (lineBytes.byteLength + 1 > maxBytes) throw framingErr("frame_too_large", "oversize", `Exceeds ${maxBytes} bytes`);
  if (lineBytes.byteLength >= 3 && lineBytes[0] === 0xef && lineBytes[1] === 0xbb && lineBytes[2] === 0xbf) {
    throw framingErr("invalid_request", "bom", "UTF-8 BOM is not permitted");
  }
  if (lineBytes.includes(0x0d)) throw framingErr("invalid_request", "cr_disallowed", "CR is not permitted");
  let text: string;
  try {
    text = UTF8_DECODER.decode(lineBytes);
  } catch {
    throw framingErr("invalid_request", "invalid_utf8", "Invalid UTF-8 in NDJSON frame");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw framingErr("invalid_request", "malformed_json", "Malformed JSON in NDJSON frame");
  }
  assertValidJsonTree(parsed);
  return parsed;
}

export function encodeNdjsonFrame(frame: unknown, maxBytes: number = MAX_FRAME_BYTES): Uint8Array {
  assertValidJsonTree(frame);
  const bytes = UTF8_ENCODER.encode(`${JSON.stringify(frame)}\n`);
  if (bytes.byteLength > maxBytes) throw framingErr("frame_too_large", "oversize", `Exceeds ${maxBytes} bytes`);
  return bytes;
}

export const serializeNdjsonFrame = (frame: unknown, maxBytes: number = MAX_FRAME_BYTES): string =>
  UTF8_DECODER.decode(encodeNdjsonFrame(frame, maxBytes));

export class NdjsonFrameDecoder {
  private readonly maxBytes: number;
  private chunks: Uint8Array[] = [];
  private bufferedBytes = 0;

  constructor(maxBytes: number = MAX_FRAME_BYTES) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Uint8Array): Record<string, unknown>[] {
    const frames: Record<string, unknown>[] = [];
    let offset = 0;
    while (offset < chunk.byteLength) {
      const nl = chunk.indexOf(0x0a, offset);
      if (nl === -1) {
        const tail = chunk.subarray(offset);
        if (this.bufferedBytes + tail.byteLength >= this.maxBytes) {
          this.reset();
          throw framingErr("frame_too_large", "oversize", `NDJSON frame exceeds ${this.maxBytes} bytes`);
        }
        this.chunks.push(tail.slice());
        this.bufferedBytes += tail.byteLength;
        break;
      }
      const part = chunk.subarray(offset, nl);
      const lineLen = this.bufferedBytes + part.byteLength;
      if (lineLen + 1 > this.maxBytes) {
        this.reset();
        throw framingErr("frame_too_large", "oversize", `NDJSON frame exceeds ${this.maxBytes} bytes`);
      }
      frames.push(parseNdjsonLineBytes(this.takeLine(part, lineLen), this.maxBytes));
      offset = nl + 1;
    }
    return frames;
  }

  finish(): void {
    if (this.bufferedBytes > 0) {
      this.reset();
      throw framingErr("invalid_request", "incomplete_line", "Trailing incomplete NDJSON frame");
    }
  }

  private takeLine(tail: Uint8Array, totalLen: number): Uint8Array {
    if (this.chunks.length === 0) return tail;
    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const c of this.chunks) {
      out.set(c, pos);
      pos += c.byteLength;
    }
    out.set(tail, pos);
    this.reset();
    return out;
  }

  private reset(): void {
    this.chunks = [];
    this.bufferedBytes = 0;
  }
}
