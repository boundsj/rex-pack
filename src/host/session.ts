// Contract between the host and a provider session. Providers use native IDs throughout.
import { z } from "zod";

export interface ProviderSession {
  readonly capabilities: Capabilities;
  open(): Promise<{
    model: string | null;
    account: string | null;
    effective: Record<string, unknown>;
    speed?: string | null;
    nativeSessionId?: string | null;
    accountFingerprint?: string | null;
    effectiveModel?: string | null;
  }>;
  // The host calls this only when no turn is active. `confirmed` means the provider's reply itself
  // proves it received the input (a native turn ID, say).
  startTurn(turn: number, text: string, commandId: string): Promise<{ nativeTurnId: string; effective: Record<string, unknown>; confirmed?: boolean }>;
  // Optional. Called only while nativeTurnId is the host's active turn. Resolve only once the
  // provider confirms the input is part of that turn. Throw SteerRefused when it was not taken.
  // Any other rejection means delivery is unknown. Never queue input for a later turn.
  steer?(nativeTurnId: string, text: string, commandId: string): Promise<void>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
  // Optional. False once the provider runtime (SDK stream, app-server) is dead, so the host never
  // schedules an in-host retry or wakeup on it.
  isUsable?(): boolean;
  // Optional. Asks the provider what became of a turn that has been silent for a long time. Never
  // sends input. Resolves "unknown" rather than guessing.
  probeTurn?(nativeTurnId: string): Promise<TurnProbeResult>;
  // Optional. Re-reads the signed-in account and the effective model, so a usage-limit wakeup can
  // refuse to continue as a different account or model. Null fields mean the provider cannot tell.
  verifyIdentity?(): Promise<{ accountFingerprint: string | null; effectiveModel: string | null }>;
  // Optional. Reads provider history to learn what became of a turn whose delivery or outcome is
  // uncertain after a crash. Never sends input. Matches by nativeTurnId when known, otherwise by
  // the commandId the host sent with the input. Resolves "unknown" rather than guessing, and
  // "completed" only on positive evidence that the turn finished.
  // `steerIds` are the command IDs of steers the host added to that turn: they belong to it.
  inspectTurn?(nativeTurnId: string | null, commandId: string, steerIds?: readonly string[]): Promise<TurnInspection>;
}

// What inspectTurn() learned. `failure` is set only for "failed" when the provider said why.
export type TurnInspection = {
  state: "running" | "completed" | "interrupted" | "failed" | "not_found" | "unknown";
  nativeTurnId?: string;
  detail?: string;
  failure?: Failure;
};

// What probeTurn() learned. `failure` is set only for "failed" when the provider said why.
export type TurnProbeResult = {
  state: "active" | "blocked" | "failed" | "unknown";
  detail: string;
  failure?: Failure;
};

// Thrown by steer() when the provider knows the input was not taken.
export class SteerRefused extends Error {}
export const STEER_DEADLINE_MS = 15_000;

export interface SessionHooks {
  emit(e: SessionEvent): void;
  request(draft: RequestDraft, withdrawn: AbortSignal): Promise<Decision>;
  policyDecision(event: PolicyDecision): void;
}

export const PolicyDecision = z.strictObject({
  outcome: z.enum(["approve", "deny"]),
  method: z.string(),
  nativeId: z.string(),
  nativeTurnId: z.string().nullable(),
});
export type PolicyDecision = z.infer<typeof PolicyDecision>;

export interface Capabilities {
  approvals: boolean;
  questions: boolean;
  interrupt: boolean;
  modelList: "authoritative" | "advisory" | "none";
}

export const ToolKind = z.enum(["read", "edit", "run", "search", "test", "web", "agent", "other"]);
export type ToolKind = z.infer<typeof ToolKind>;

export const ToolLines = z.strictObject({
  added: z.int().nonnegative(),
  removed: z.int().nonnegative(),
});
export type ToolLines = z.infer<typeof ToolLines>;

export const ToolTests = z.strictObject({
  passed: z.int().nonnegative().exactOptional(),
  failed: z.int().nonnegative().exactOptional(),
  skipped: z.int().nonnegative().exactOptional(),
  total: z.int().nonnegative().exactOptional(),
});
export type ToolTests = z.infer<typeof ToolTests>;

export const ToolProgress = z.strictObject({
  current: z.int().nonnegative(),
  total: z.int().positive().exactOptional(),
  label: z.string().exactOptional(),
});
export type ToolProgress = z.infer<typeof ToolProgress>;

export const ToolOptionalFields = {
  kind: ToolKind.exactOptional(),
  summary: z.string().exactOptional(),
  paths: z.array(z.string()).exactOptional(),
  exitCode: z.int().exactOptional(),
  durationMs: z.int().nonnegative().exactOptional(),
  lines: ToolLines.exactOptional(),
  tests: ToolTests.exactOptional(),
  progress: ToolProgress.exactOptional(),
  noMatches: z.literal(true).exactOptional(),
} as const;

export const ToolOptionalSchema = z.strictObject(ToolOptionalFields);
export type ToolOptionalData = z.infer<typeof ToolOptionalSchema>;

type ToolOptionalKey = keyof typeof ToolOptionalFields;
type SafeParseable = { safeParse(data: unknown): { success: true; data: unknown } | { success: false } };

const toolOptionalEntries: ReadonlyArray<readonly [ToolOptionalKey, SafeParseable]> = [
  ["kind", ToolOptionalFields.kind],
  ["summary", ToolOptionalFields.summary],
  ["paths", ToolOptionalFields.paths],
  ["exitCode", ToolOptionalFields.exitCode],
  ["durationMs", ToolOptionalFields.durationMs],
  ["lines", ToolOptionalFields.lines],
  ["tests", ToolOptionalFields.tests],
  ["progress", ToolOptionalFields.progress],
  ["noMatches", ToolOptionalFields.noMatches],
];

export function sanitizeToolOptionalFields(
  fields: Partial<Record<ToolOptionalKey, unknown>>,
): ToolOptionalData {
  const out: Record<string, unknown> = {};
  for (const [key, schema] of toolOptionalEntries) {
    const value = fields[key];
    if (value === undefined) continue;
    const parsed = schema.safeParse(value);
    if (parsed.success && parsed.data !== undefined) {
      out[key] = parsed.data;
    }
  }
  const checked = ToolOptionalSchema.safeParse(out);
  return checked.success ? checked.data : {};
}

export type SessionEvent =
  | { type: "text.delta"; nativeTurnId: string; text: string }
  | { type: "message"; nativeTurnId: string; text: string }
  | ({
      type: "tool";
      nativeTurnId: string;
      id: string;
      status: "started" | "completed" | "failed";
      title: string;
    } & ToolOptionalData)
  | { type: "model"; nativeTurnId: string; model: string }
  | { type: "turn.ended"; nativeTurnId: string; status: "completed" | "interrupted" | "failed"; failure?: Failure; speed?: string | null; speedNote?: string | null }
  | { type: "request.withdrawn"; nativeId: string }
  | { type: "spawned"; pid: number; pgid: number; startedAt: string }
  | { type: "spawn.unverified" }
  | { type: "exited"; code: number | null; signal: string | null; stderrTail: string }
  | { type: "notice"; text: string }
  | { type: "session.identified"; nativeSessionId: string; accountFingerprint?: string | null; effectiveModel?: string | null }
  | { type: "turn.confirmed"; nativeTurnId: string; evidence: TurnConfirmationEvidence };

export type TurnConfirmationEvidence = "provider_turn_id" | "stream_echo" | "assistant_echo" | "result_echo" | "history_check";

export const RequestDraft = z.strictObject({
  nativeTurnId: z.string().nullable(),
  nativeId: z.string(),
  method: z.string(),
  kind: z.enum(["command", "file_change", "permission", "question", "elicitation"]),
  scope: z.enum(["call", "turn"]).exactOptional(),
  blocking: z.boolean(),
  title: z.string(),
  command: z.string().exactOptional(),
  cwd: z.string().exactOptional(),
  paths: z.array(z.string()).exactOptional(),
  reason: z.string().exactOptional(),
  questions: z.array(z.strictObject({
    id: z.string(),
    text: z.string(),
    options: z.array(z.string()).exactOptional(),
    secret: z.boolean(),
  })).exactOptional(),
});
export type RequestDraft = z.infer<typeof RequestDraft>;

// Cancel is for host settlement. The socket accepts only caller decisions.
export const CallerDecision = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("approve") }),
  z.strictObject({ kind: z.literal("deny"), message: z.string().exactOptional() }),
  z.strictObject({ kind: z.literal("answer"), answers: z.record(z.string(), z.string()) }),
]);
export type Decision = z.infer<typeof CallerDecision> | { kind: "cancel" };

export const FailureClass = z.enum(["sign_in", "not_installed", "usage_limit", "model_unavailable", "overloaded", "provider", "transport"]);
export type FailureClass = z.infer<typeof FailureClass>;

export const Failure = z.strictObject({
  class: FailureClass,
  message: z.string(),
  code: z.string().nullable(),
  retryable: z.boolean(),
  resetAt: z.string().exactOptional(),
});
export type Failure = z.infer<typeof Failure>;

export const transportFailure = (message: string): Failure => ({ class: "transport", message, code: null, retryable: true });
