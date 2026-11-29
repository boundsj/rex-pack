import type { Failure } from "../host/session.ts";
import { RpcError, RpcTransportError } from "./jsonrpc.ts";

const streamErrors = new Set([
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
  "responseTooManyFailedAttempts",
]);

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

export function classifyCodexError(error: unknown): Failure {
  const payload = error instanceof RpcError ? record(error.data) : record(error);
  const info = payload?.codexErrorInfo;
  const variant = record(info);
  const code = typeof info === "string" ? info : Object.keys(variant ?? {})[0];
  const status = payload?.httpStatusCode ?? record(code && variant?.[code])?.httpStatusCode;
  const message = error instanceof Error ? error.message
    : typeof payload?.message === "string" ? payload.message : "Codex failed";
  const failureCode = code ?? (typeof status === "number" ? String(status)
    : error instanceof RpcError ? String(error.code) : null);
  const failure = (kind: Failure["class"], retryable = false): Failure =>
    ({ class: kind, message, code: failureCode, retryable });

  if (error instanceof RpcTransportError) return failure("transport", true);
  if (payload?.code === "ENOENT") return { ...failure("not_installed"), code: "ENOENT" };
  if (code === "unauthorized" || status === 401) return failure("sign_in");
  if (code === "modelNotFound") return failure("model_unavailable");
  if (code === "usageLimitExceeded" || code === "rateLimitExceeded" || code === "sessionBudgetExceeded"
    || code?.endsWith("SpendLimitExceeded") || status === 429) return failure("usage_limit", true);
  if (code === "serverOverloaded") return failure("overloaded", true);
  if (code && streamErrors.has(code) && typeof status !== "number") return failure("transport", true);
  return failure("provider");
}
