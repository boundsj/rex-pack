import { z } from "zod";
import type { Failure } from "./common.ts";

export { Failure, transportFailure } from "./common.ts";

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
  // Called only with no active turn. `confirmed`: the reply itself proves the input arrived.
  startTurn(
    turn: number,
    text: string,
    commandId: string,
  ): Promise<{ nativeTurnId: string; effective: Record<string, unknown>; confirmed?: boolean }>;
  // Resolves once the provider confirms the input joined the active turn; SteerRefused when it was
  // not taken, any other rejection when delivery is unknown. Never queues input for a later turn.
  steer?(nativeTurnId: string, text: string, commandId: string): Promise<void>;
  interrupt(): Promise<void>;
  // Hides the session from the provider's own app history; called only at a final, idle shutdown.
  archive?(): Promise<void>;
  close(): Promise<void>;
  // False once the provider runtime is dead, so the host never schedules an in-host retry on it.
  isUsable?(): boolean;
  // What became of a long-silent turn. Never sends input; resolves "unknown" rather than guessing.
  probeTurn?(nativeTurnId: string): Promise<TurnProbeResult>;
  // Re-reads account and model so a usage-limit wakeup never continues as someone else. Null: unknown.
  verifyIdentity?(): Promise<{ accountFingerprint: string | null; effectiveModel: string | null }>;
  // PROTOCOL: reads history after a crash, never sending input. Matches by nativeTurnId, else by commandId
  // (steerIds belong to the turn). Resolves "unknown" rather than guessing, "completed" only on evidence.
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

const count = z.int().nonnegative();
const optCount = count.exactOptional();
const ToolLines = z.strictObject({ added: count, removed: count });
const ToolTests = z.strictObject({ passed: optCount, failed: optCount, skipped: optCount, total: optCount });

export const ToolProgress = z.strictObject({
  current: count,
  total: z.int().positive().exactOptional(),
  label: z.string().exactOptional(),
});
export type ToolProgress = z.infer<typeof ToolProgress>;

export const ToolOptionalFields = {
  kind: ToolKind.exactOptional(),
  summary: z.string().exactOptional(),
  paths: z.array(z.string()).exactOptional(),
  exitCode: z.int().exactOptional(),
  durationMs: optCount,
  lines: ToolLines.exactOptional(),
  tests: ToolTests.exactOptional(),
  progress: ToolProgress.exactOptional(),
  noMatches: z.literal(true).exactOptional(),
} as const;

const ToolOptionalSchema = z.strictObject(ToolOptionalFields);
export type ToolOptionalData = z.infer<typeof ToolOptionalSchema>;

type ToolOptionalKey = keyof typeof ToolOptionalFields;
type SafeParseable = { safeParse(data: unknown): { success: true; data: unknown } | { success: false } };

export function sanitizeToolOptionalFields(fields: Partial<Record<ToolOptionalKey, unknown>>): ToolOptionalData {
  const out: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(ToolOptionalFields) as [ToolOptionalKey, SafeParseable][]) {
    const value = fields[key];
    if (value === undefined) continue;
    const parsed = schema.safeParse(value);
    if (parsed.success && parsed.data !== undefined) out[key] = parsed.data;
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
  | {
      type: "turn.ended";
      nativeTurnId: string;
      status: "completed" | "interrupted" | "failed";
      failure?: Failure;
      speed?: string | null;
      speedNote?: string | null;
    }
  | { type: "request.withdrawn"; nativeId: string }
  | { type: "spawned"; pid: number; pgid: number; startedAt: string }
  | { type: "spawn.unverified" }
  | { type: "exited"; code: number | null; signal: string | null; stderrTail: string }
  | { type: "notice"; text: string }
  | {
      type: "session.identified";
      nativeSessionId: string;
      accountFingerprint?: string | null;
      effectiveModel?: string | null;
    }
  | { type: "turn.confirmed"; nativeTurnId: string; evidence: TurnConfirmationEvidence };

export const TurnConfirmationEvidence = z.enum([
  "provider_turn_id",
  "stream_echo",
  "assistant_echo",
  "result_echo",
  "history_check",
]);
export type TurnConfirmationEvidence = z.infer<typeof TurnConfirmationEvidence>;

export const ApprovalPersist = z.enum(["session", "always"]);
export type ApprovalPersist = z.infer<typeof ApprovalPersist>;

export const RequestDraft = z.strictObject({
  nativeTurnId: z.string().nullable(),
  nativeId: z.string(),
  method: z.string(),
  kind: z.enum(["command", "file_change", "permission", "question", "elicitation"]),
  scope: z.enum(["call", "turn"]).exactOptional(),
  persist: z.array(ApprovalPersist).min(1).exactOptional(),
  blocking: z.boolean(),
  title: z.string(),
  command: z.string().exactOptional(),
  cwd: z.string().exactOptional(),
  paths: z.array(z.string()).exactOptional(),
  reason: z.string().exactOptional(),
  questions: z
    .array(
      z.strictObject({
        id: z.string(),
        text: z.string(),
        options: z.array(z.string()).exactOptional(),
        secret: z.boolean(),
      }),
    )
    .exactOptional(),
});
export type RequestDraft = z.infer<typeof RequestDraft>;

// Cancel is for host settlement. The socket accepts only caller decisions.
export const CallerDecision = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("approve"), persist: ApprovalPersist.exactOptional() }),
  z.strictObject({ kind: z.literal("deny"), message: z.string().exactOptional() }),
  z.strictObject({ kind: z.literal("answer"), answers: z.record(z.string(), z.string()) }),
]);
export type Decision = z.infer<typeof CallerDecision> | { kind: "cancel" };
