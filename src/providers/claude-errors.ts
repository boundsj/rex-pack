import type { Failure } from "../protocol/session.ts";

export const CLAUDE_SDK_VERSION = "0.3.332";

export function missingClaudeSdk(root: string): Failure {
  return {
    class: "not_installed",
    code: "claude_sdk_import",
    retryable: false,
    message: "Claude structured mode needs @anthropic-ai/claude-agent-sdk. Install it next to rex-pack: "
      + `\`npm install --prefix ${root} --omit=optional --no-save @anthropic-ai/claude-agent-sdk@${CLAUDE_SDK_VERSION}\`. `
      + "Or run Claude in a pane: `rex-pack config set claude.transport pane`.",
  };
}

export class ClaudeFailure extends Error implements Failure {
  readonly class: Failure["class"];
  readonly code: Failure["code"];
  readonly retryable: boolean;
  declare readonly resetAt?: string;

  constructor(failure: Failure, options?: ErrorOptions) {
    super(failure.message, options);
    this.class = failure.class;
    this.code = failure.code;
    this.retryable = failure.retryable;
    if (failure.resetAt !== undefined) this.resetAt = failure.resetAt;
  }
}

export interface ClaudeFailureInput {
  code?: string;
  status?: number;
  transport?: boolean;
  rejectedResetAt?: number;
  // Error text from the result or assistant frame. Used only to recognize an oversized request.
  text?: string;
}

const tooLargeCodes = new Set(["request_too_large", "prompt_too_long", "context_length_exceeded"]);
const tooLargeText = /request_too_large|prompt_too_long|context_length_exceeded|prompt is too long|request too large/i;

const signInCodes = new Set(["authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required"]);

export function classifyClaudeFailure(input: ClaudeFailureInput = {}): Failure {
  const { code, status, transport, rejectedResetAt, text } = input;
  const nativeCode = code ?? status?.toString() ?? null;
  if (transport) {
    return { class: "transport", message: "Claude SDK process or stream ended unexpectedly.", code: nativeCode, retryable: true };
  }
  if (code && signInCodes.has(code)) {
    return { class: "sign_in", message: `Claude sign-in failed (${code}).`, code, retryable: false };
  }
  if (code === "rate_limit" || code === "billing_error" || status === 429) {
    const failure: Failure = {
      class: "usage_limit", message: `Claude usage is limited (${nativeCode}).`,
      code: nativeCode, retryable: code !== "billing_error",
    };
    if (rejectedResetAt !== undefined) {
      const reset = new Date(rejectedResetAt * 1000);
      if (Number.isFinite(reset.getTime())) failure.resetAt = reset.toISOString();
    }
    return failure;
  }
  if ((code && tooLargeCodes.has(code)) || status === 413 || (text !== undefined && tooLargeText.test(text))) {
    return {
      class: "provider", code: nativeCode ?? "request_too_large", retryable: false,
      message: "Claude refused the request as too large for the model's context window. Retrying will not help; "
        + "start a smaller task or a fresh session.",
    };
  }
  if (code === "model_not_found") {
    return { class: "model_unavailable", message: "Claude could not use the requested model.", code, retryable: false };
  }
  if (code === "overloaded" || status === 529) {
    return { class: "overloaded", message: "Claude is overloaded.", code: nativeCode, retryable: true };
  }
  return { class: "provider", message: "Claude reported a turn error.", code: nativeCode, retryable: false };
}
