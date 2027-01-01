import { z } from "zod";
import { Failure, transportFailure } from "../protocol/session.ts";
import { safeLabel, sanitizeText } from "../secrets.ts";
import { RpcError, RpcTimeoutError, RpcTransportError } from "./jsonrpc.ts";
import { parseResetTime } from "./reset-time.ts";
import { asRecord } from "./shared.ts";

export const CLAUDE_SDK_VERSION = "0.3.358";
type Class = Failure["class"];

export class ProviderFailure extends Error implements Failure {
  declare readonly class: Class;
  declare readonly code: Failure["code"];
  declare readonly retryable: boolean;
  declare readonly resetAt?: string;

  constructor({ resetAt, ...failure }: Failure, options?: ErrorOptions) {
    super(failure.message, options);
    Object.assign(this, failure, resetAt === undefined ? {} : { resetAt });
  }
}

function fail(kind: Class, message: string, code: string | null, retryable = false): Failure {
  return { class: kind, message, code, retryable };
}

const TOO_LARGE_CODE = /^(request_too_large|prompt_too_long|context_length_exceeded|contextWindowExceeded)$/;
const TOO_LARGE_TEXT =
  /context_length_exceeded|request_too_large|prompt_too_long|prompt is too long|request too large|exceeds? (?:the )?(?:model's )?context window/i;
const tooLarge = (code: string | undefined, status: unknown, text = "") =>
  TOO_LARGE_CODE.test(code ?? "") || status === 413 || TOO_LARGE_TEXT.test(text);
const NO_RETRY = "Retrying will not help; start a smaller task or a fresh";

/** A usage limit with its reset time from structured data, else read from the message text. */
function usageLimit(message: string, code: string | null, reset?: unknown, retryable = true): Failure {
  const date = typeof reset === "number" || typeof reset === "string" ? new Date(reset) : null;
  const resetAt = date && Number.isFinite(date.getTime()) ? date.toISOString() : parseResetTime(message);
  return { ...fail("usage_limit", message, code, retryable), ...(resetAt ? { resetAt } : {}) };
}

/** Failures already classified, transport faults, and a missing binary, else undefined. */
function common(error: unknown, label: string): Failure | undefined {
  const parsed = Failure.safeParse(error);
  if (parsed.success) return parsed.data;
  if (error instanceof RpcTransportError) return transportFailure(error.message);
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    return fail("not_installed", `${label} is not installed`, "ENOENT");
  }
  return undefined;
}

/** `text` is the result or assistant error text, used only to recognize an oversized request. */
type Fields = Record<"code" | "text", string> & Record<"status" | "rejectedResetAt", number> & { transport: boolean };
type ClaudeFailureInput = Partial<Fields>;

const CLAUDE_SIGN_IN = /^(authentication_failed|oauth_org_not_allowed|account_on_hold|verification_required)$/;

export function classifyClaudeFailure({ code, status, transport, rejectedResetAt, text }: ClaudeFailureInput = {}) {
  const native = code ?? status?.toString() ?? null;
  if (transport) return fail("transport", "Claude SDK process or stream ended unexpectedly.", native, true);
  if (code && CLAUDE_SIGN_IN.test(code)) return fail("sign_in", `Claude sign-in failed (${code}).`, code);
  if (code === "rate_limit" || code === "billing_error" || status === 429) {
    const failure = fail("usage_limit", `Claude usage is limited (${native}).`, native, code !== "billing_error");
    const reset = rejectedResetAt === undefined ? null : new Date(rejectedResetAt * 1000);
    return reset && Number.isFinite(reset.getTime()) ? { ...failure, resetAt: reset.toISOString() } : failure;
  }
  if (tooLarge(code, status, text)) {
    const message = `Claude refused the request as too large for the model's context window. ${NO_RETRY} session.`;
    return fail("provider", message, native ?? "request_too_large");
  }
  if (code === "model_not_found") return fail("model_unavailable", "Claude could not use the requested model.", code);
  if (code === "overloaded" || status === 529) return fail("overloaded", "Claude is overloaded.", native, true);
  return fail("provider", "Claude reported a turn error.", native);
}

const CODEX_STREAM =
  /^(httpConnectionFailed|responseStreamConnectionFailed|responseStreamDisconnected|responseTooManyFailedAttempts)$/;
const CODEX_LIMIT = /^(usageLimitExceeded|rateLimitExceeded|sessionBudgetExceeded|.*SpendLimitExceeded)$/;

export function classifyCodexError(error: unknown): Failure {
  const payload = error instanceof RpcError ? asRecord(error.data) : asRecord(error);
  const info = payload?.codexErrorInfo;
  const variant = asRecord(info);
  const code = typeof info === "string" ? info : Object.keys(variant ?? {})[0];
  const status = payload?.httpStatusCode ?? asRecord(code && variant?.[code])?.httpStatusCode;
  const message =
    error instanceof Error ? error.message : typeof payload?.message === "string" ? payload.message : "Codex failed";
  const rpcCode = error instanceof RpcError ? String(error.code) : null;
  const failureCode = code ?? (typeof status === "number" ? String(status) : rpcCode);
  const failure = (kind: Class, retryable = false) => fail(kind, message, failureCode, retryable);
  // No reply in time: Codex may still have acted on the request, so retrying could repeat it.
  if (error instanceof RpcTimeoutError) {
    return { ...failure("transport"), message: `${message}. The outcome is unknown, so rex-pack will not retry it.` };
  }
  if (error instanceof RpcTransportError) return failure("transport", true);
  if (payload?.code === "ENOENT") return { ...failure("not_installed"), code: "ENOENT" };
  if (code === "unauthorized" || status === 401) return failure("sign_in");
  if (code === "modelNotFound") return failure("model_unavailable");
  if (tooLarge(code, status, message)) {
    const text = `The request is too large for the model's context window. ${NO_RETRY} thread. (${message})`;
    return { ...failure("provider"), message: text };
  }
  if ((code && CODEX_LIMIT.test(code)) || status === 429) return failure("usage_limit", true);
  if (code === "serverOverloaded") return failure("overloaded", true);
  if (code && CODEX_STREAM.test(code) && typeof status !== "number") return failure("transport", true);
  return failure("provider");
}

export const museErrorData = z.object({
  kind: z.string().min(1).optional(),
  retryable: z.boolean().optional(),
  quota: z.object({ resetsAtMs: z.number() }).optional(),
  resetAt: z.iso.datetime({ offset: true }).optional(),
});

const MUSE_LIMIT = /usage[_ -]?limit|quota (?:exceeded|exhausted)/i;
const MUSE_SIGN_IN = /not (?:logged|signed) in|authentication required|unauthenticated/i;
const MUSE_MODEL = /model .* (?:does not exist|is not available)|unknown model/i;
type MuseData = z.infer<typeof museErrorData>;

export function museFailure(message: string, code: string | null, data?: MuseData, fallback: Class = "provider") {
  const kind = data?.kind;
  if (data?.quota || code === "429" || kind === "usageLimit" || MUSE_LIMIT.test(message)) {
    return usageLimit(message, code, data?.quota?.resetsAtMs ?? data?.resetAt);
  }
  if (kind === "authRequired" || MUSE_SIGN_IN.test(message)) {
    return fail("sign_in", "Muse sign-in is required. Run muse login.", code);
  }
  if (kind === "modelUnavailable" || MUSE_MODEL.test(message)) return fail("model_unavailable", message, code);
  if (kind === "overloaded") return fail("overloaded", message, code, data?.retryable ?? true);
  return fail(fallback, message, code, data?.retryable ?? false);
}

export function classifyMuse(error: unknown, fallback: Class = "provider"): Failure {
  const known = common(error, "Muse");
  if (known) return known;
  const message = error instanceof Error ? error.message : "Muse failed";
  if (!(error instanceof RpcError)) return museFailure(message, null, undefined, fallback);
  return museFailure(message, String(error.code), museErrorData.safeParse(error.data).data, fallback);
}

const ACP_LIMIT = /usage[_ -]?limit|rate[_ -]?limit|(?:allowance|quota) (?:is |has been )?(?:exhausted|exceeded)/i;
const ACP_SIGN_IN =
  /auth(?:entication|orization)?[._ -]?(?:is[._ -]?)?(?:required|failed)|not (?:logged|signed) in|unauthenticated|unauthorized|invalid api key|no api key|missing api key|api key (?:is )?(?:invalid|missing|not (?:set|configured|provided))|missing credential/i;

export class PiCommandError extends Error {}

const PI_LIMIT = /usage[_ -]?limit|rate[_ -]?limit|quota|\b429\b/i;
const PI_SIGN_IN =
  /not logged in|sign in|unauthorized|invalid api key|no api key|authentication required|authentication failed|run \/login/i;
const PI_MODEL =
  /model .*not found|model .*ambiguous across providers|unknown model|no models?(?: configured| available)|model .*unavailable|no model selected|unknown provider/i;
const PI_OVERLOADED = /overloaded|\b529\b|server is busy/i;

/** Pi reports failures as command errors, assistant stop reasons, and retry finals; all are message text. */
export function classifyPiError(error: unknown): Failure {
  const known = common(error, "Pi");
  if (known) return known;
  const message = error instanceof Error ? error.message : "Pi failed";
  if (PI_LIMIT.test(message)) return usageLimit(message, null);
  if (PI_SIGN_IN.test(message)) return fail("sign_in", "Pi sign-in is required. Run pi auth login.", null);
  if (PI_MODEL.test(message)) return fail("model_unavailable", message, null);
  if (PI_OVERLOADED.test(message)) return fail("overloaded", message, null, true);
  return fail("provider", message, null);
}

/** dsh names failures with its own codes; `HTTP_<status>` stands for any other refused request. */
type DshError = { message?: string | undefined; code?: string | undefined; status?: number | undefined };

const DSH_SIGN_IN = /^(AUTH|MISSING_CREDENTIAL|INVALID_CREDENTIAL)$/;
const DSH_MODEL = /^(NO_ADAPTER|UNKNOWN_MODEL|MODEL_UNSUPPORTED|CLIENT_UPGRADE_REQUIRED|UNSUPPORTED_REASONING_EFFORT)$/;
const DSH_TRANSPORT = /^(TRANSPORT|TIMEOUT|LLM_STREAM_IDLE_TIMEOUT|MESSAGES_IDLE)$/;

/** SAFETY: a code comes from the provider and is saved, so one that isn't a plain name or looks secret is dropped. */
const dshCode = (code = "") =>
  /^[A-Za-z]\w*$/.test(code) && safeLabel(code) === code && sanitizeText(code) === code ? code : "";

export function classifyDshError(error: DshError): Failure {
  const code = dshCode(error.code);
  const message = sanitizeText(error.message ?? "DeepSeek Harness failed");
  const status = error.status ?? (Number(/^HTTP_(\d{3})$/.exec(code)?.[1]) || undefined);
  const failure = (kind: Class, retryable = false) => fail(kind, message, code || null, retryable);
  if (DSH_SIGN_IN.test(code) || status === 401 || status === 403) {
    const hint =
      "Set DEEPSEEK_API_KEY, or your chosen provider's key, in ~/.dsh/.env or the worker pane's environment.";
    return fail("sign_in", `DeepSeek Harness has no working API key (${code || status}). ${hint}`, code || null);
  }
  // An empty balance does not refill by itself; a rate limit does.
  if (/^(ACCOUNT_)?QUOTA$/.test(code) || status === 402) return usageLimit(message, code || null, undefined, false);
  if (code === "RATE_LIMIT" || status === 429) return usageLimit(message, code || null);
  if (DSH_MODEL.test(code) || status === 404) return failure("model_unavailable");
  if (code === "CONTEXT_WINDOW_EXCEEDED" || tooLarge(code, status, message)) {
    const text = `The request is too large for the model's context window. ${NO_RETRY} session. (${message})`;
    return { ...failure("provider"), message: text };
  }
  if (status === 503 || status === 529) return failure("overloaded", true);
  return DSH_TRANSPORT.test(code) ? failure("transport", true) : failure("provider");
}

/** A failure of the dsh process itself, rather than one it reported. */
export function classifyDsh(error: unknown): Failure {
  const known = common(error, "DeepSeek Harness");
  const failure = known ?? transportFailure(error instanceof Error ? error.message : "dsh exited");
  return { ...failure, message: sanitizeText(failure.message) };
}

export function classifyAcp(error: unknown, fallback: Class = "provider", signInHint?: string): Failure {
  const known = common(error, "ACP agent");
  if (known) return known;
  const code = error instanceof RpcError ? String(error.code) : null;
  const message = error instanceof Error ? error.message : "ACP agent failed";
  const data = asRecord(error instanceof RpcError ? error.data : null) ?? {};
  const quota = asRecord(data.quota);
  if (code === "429" || quota || ACP_LIMIT.test(message)) {
    const reset = quota?.resetsAtMs ?? data.resetAt ?? data.reset_at;
    const iso = /\bresets?\s+(?:at\s+)?(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d))/i.exec(message)?.[1];
    return usageLimit(message, code, reset ?? iso);
  }
  if (fallback === "sign_in" || code === "-32000" || data.kind === "authRequired" || ACP_SIGN_IN.test(message)) {
    return fail("sign_in", `ACP sign-in is required. ${signInHint ?? "Sign in with the worker CLI."}`, code);
  }
  return fail(fallback, message, code);
}
