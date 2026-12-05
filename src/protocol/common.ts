import { z } from "zod";

/** Whether a worker's tool approvals are granted by policy ("auto") or asked of the caller first ("ask"). */
export const Approvals = z.enum(["auto", "ask"]);
export type Approvals = z.infer<typeof Approvals>;

export const FailureClass = z.enum([
  "sign_in",
  "not_installed",
  "usage_limit",
  "model_unavailable",
  "overloaded",
  "provider",
  "transport",
]);
export type FailureClass = z.infer<typeof FailureClass>;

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
