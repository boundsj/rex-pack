import { z } from "zod";

export const PROVIDER_IDS = ["claude", "codex", "agy", "grok", "opencode", "pi", "muse", "dsh"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];
export const PROVIDER_LABELS: Record<ProviderId, string> = {
  claude: "Claude",
  codex: "Codex",
  agy: "Antigravity",
  grok: "Grok",
  opencode: "OpenCode",
  pi: "Pi",
  muse: "Muse",
  dsh: "DeepSeek Harness",
};

/** Whether a worker's tool approvals are granted by policy ("auto") or asked of the caller first ("ask"). */
export const Approvals = z.enum(["auto", "ask"]);
export type Approvals = z.infer<typeof Approvals>;

const FailureClass = z.enum([
  "sign_in",
  "not_installed",
  "usage_limit",
  "model_unavailable",
  "overloaded",
  "provider",
  "transport",
]);

export const Failure = z.strictObject({
  class: FailureClass,
  message: z.string(),
  code: z.string().nullable(),
  retryable: z.boolean(),
  resetAt: z.string().exactOptional(),
});
export type Failure = z.infer<typeof Failure>;

export const transportFailure = (message: string): Failure => ({
  class: "transport",
  message,
  code: null,
  retryable: true,
});

export const OVERDUE_RESET_CAP_MS = 24 * 60 * 60 * 1_000;
export const ISO_ZONED =
  /\b(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})(?![\w:])/i;

type ResetWindowResult =
  { ok: true; resetAtMs: number; delayMs: number } | { ok: false; reason: "invalid" | "overdue" };

/** Accepts any future reset and any reset at most 24 hours overdue. */
export function validateResetWindow(resetAtIso: string, nowMs: number = Date.now()): ResetWindowResult {
  const text = resetAtIso.trim();
  const match = ISO_ZONED.exec(text);
  if (match?.index !== 0 || match[0].length !== text.length) return { ok: false, reason: "invalid" };
  const resetAtMs = Date.parse(text);
  if (!Number.isFinite(resetAtMs) || !Number.isFinite(nowMs)) return { ok: false, reason: "invalid" };
  if (nowMs - resetAtMs > OVERDUE_RESET_CAP_MS) return { ok: false, reason: "overdue" };
  return { ok: true, resetAtMs, delayMs: Math.max(0, resetAtMs - nowMs) };
}
