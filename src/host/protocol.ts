// Shared schema for the immutable host spec, control requests and event log.
import { isAbsolute } from "node:path";
import { z } from "zod";
import { Approvals } from "../config.ts";
import { CallerDecision, Failure, PolicyDecision, RequestDraft, ToolOptionalFields } from "./session.ts";

export const SHUTDOWN_CODE = "host_shutdown"; // Set by the CLI's shutdown.
export const PANE_SHUTDOWN_CODE = "host_pane_shutdown";

const absolutePath = z.string().refine(isAbsolute, "expected an absolute path");
const turnNumber = z.int().positive();
const sequence = z.int().positive();
const requestId = z.string().regex(/^r[1-9]\d*$/);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const effective = z.record(z.string(), z.unknown());

export const HostSpec = z.strictObject({
  version: z.literal(1),
  jobId: z.string(),
  stateDir: absolutePath,
  hostDir: absolutePath,
  jobDir: absolutePath,
  workdir: absolutePath,
  provider: z.enum(["codex", "claude", "grok", "muse"]),
  command: absolutePath,
  model: z.string().nullable(),
  effort: z.string().nullable(),
  // Absent in specs written before speed existed, and when no speed was requested.
  speed: z.string().min(1).exactOptional(),
  // Before this field, hosts always used ask-first approval.
  approvals: Approvals.default("ask"),
  trust: z.strictObject({ folder: z.boolean(), hooks: z.boolean(), reason: z.string() }),
  configHome: absolutePath,
  configDirEnv: z.union([absolutePath, z.literal("")]).nullable(),
  cliDecisions: z.boolean(),
  worker: z.string().min(1).exactOptional(),
  label: z.string().min(1).exactOptional(),
  branch: z.string().min(1).exactOptional(),
  // Specs written before automatic retry existed get both retries on.
  retry: z.strictObject({ usageLimits: z.boolean(), afterInterruption: z.boolean() })
    .default({ usageLimits: true, afterInterruption: true }),
  // The host generation. A resumed host runs as epoch 2, 3, and so on.
  epoch: z.int().positive().default(1),
  // Set only when this host resumes an earlier host's native session.
  resume: z.strictObject({
    nativeSessionId: z.string().min(1),
    sourceTurn: turnNumber,
    expectedAccountFingerprint: z.string().min(1).nullable().optional(),
    expectedEffectiveModel: z.string().min(1).nullable().optional(),
  }).exactOptional(),
});
export type HostSpec = z.infer<typeof HostSpec>;

export const PendingRequest = RequestDraft.extend({
  id: requestId,
  turn: turnNumber.nullable(),
  seq: sequence,
});
export type PendingRequest = z.infer<typeof PendingRequest>;

const socketOp = z.strictObject({ token: hash });
export const SocketRequest = z.discriminatedUnion("op", [
  socketOp.extend({ op: z.literal("hello") }),
  socketOp.extend({ op: z.literal("send"), commandId: z.string(), text: z.string(), steer: z.literal(true).exactOptional() }),
  socketOp.extend({ op: z.literal("respond"), id: requestId, seq: sequence, decision: CallerDecision }),
  socketOp.extend({ op: z.literal("interrupt") }),
  socketOp.extend({ op: z.literal("shutdown") }),
]);
export type SocketRequest = z.infer<typeof SocketRequest>;

const event = z.strictObject({ seq: sequence, at: z.iso.datetime() });
const processIdentity = { pid: z.int().positive(), startedAt: z.string() };
export const LogEvent = z.discriminatedUnion("type", [
  event.extend({
    type: z.literal("host.started"), ...processIdentity, socketPath: absolutePath.exactOptional(),
    // Logs written before protocol 2 have neither field: they are epoch 1, protocol 1.
    protocolVersion: z.int().positive().default(1),
    epoch: z.int().positive().default(1),
    resumedFromTurn: turnNumber.exactOptional(),
  }),
  event.extend({ type: z.literal("provider.spawned"), ...processIdentity, pgid: z.int().positive() }),
  event.extend({ type: z.literal("provider.spawn_unverified") }),
  event.extend({ type: z.literal("session.ready"), model: z.string().nullable(), account: z.string().nullable(), effective, speed: z.string().nullable().exactOptional(),
    nativeSessionId: z.string().min(1).nullable().exactOptional(),
    accountFingerprint: z.string().min(1).nullable().exactOptional(),
    effectiveModel: z.string().min(1).nullable().exactOptional(),
  }),
  // The provider confirmed its native session ID after readiness.
  event.extend({
    type: z.literal("session.identified"),
    nativeSessionId: z.string().min(1),
    accountFingerprint: z.string().min(1).nullable().exactOptional(),
    // The model the provider reported with the confirmation (Claude's system/init.model).
    effectiveModel: z.string().min(1).nullable().exactOptional(),
  }),
  event.extend({ type: z.literal("session.failed"), failure: Failure }),
  event.extend({
    type: z.literal("turn.accepted"), turn: turnNumber, commandId: z.string(),
    by: z.enum(["cli", "pane", "retry", "resume"]),
    rootTurn: turnNumber.exactOptional(),
    sourceTurn: turnNumber.exactOptional(),
    continuationId: z.string().min(1).exactOptional(),
    inputHash: z.string().min(1).exactOptional(),
  }),
  // Written and synced right before the provider is asked to start the turn.
  event.extend({ type: z.literal("turn.dispatching"), turn: turnNumber, commandId: z.string().min(1), epoch: z.int().positive() }),
  // The provider showed that it received the turn's input.
  event.extend({
    type: z.literal("turn.confirmed"), turn: turnNumber, commandId: z.string().min(1), nativeTurnId: z.string().min(1),
    evidence: z.enum(["provider_turn_id", "stream_echo", "assistant_echo", "result_echo", "history_check"]),
  }),
  // The turn failed in a way the host retries by itself: it waits until `resetAt`, then starts the
  // continuation `continuationId` (in `rootTurn`'s chain). Logged instead of a failed turn.ended.
  event.extend({
    type: z.literal("turn.waiting"), turn: turnNumber, rootTurn: turnNumber,
    reason: z.enum(["usage_limit", "backoff"]),
    resetAt: z.iso.datetime(),
    attempt: z.int().positive(),
    continuationId: z.string().min(1),
    failure: Failure,
  }),
  // The host asked the provider about a turn that had been silent for `quietMs`.
  event.extend({
    type: z.literal("turn.probed"), turn: turnNumber, quietMs: z.int().nonnegative(),
    state: z.enum(["active", "blocked", "failed", "unknown"]), detail: z.string(),
  }),
  event.extend({ type: z.literal("turn.steered"), turn: turnNumber, commandId: z.string(), nativeTurnId: z.string() }),
  event.extend({ type: z.literal("turn.started"), turn: turnNumber, nativeTurnId: z.string(), effective }),
  event.extend({ type: z.literal("message"), nativeTurnId: z.string(), text: z.string() }),
  event.extend({
    type: z.literal("tool"),
    nativeTurnId: z.string(),
    id: z.string(),
    status: z.enum(["started", "completed", "failed"]),
    title: z.string(),
    ...ToolOptionalFields,
  }),
  event.extend({ type: z.literal("model"), nativeTurnId: z.string(), model: z.string() }),
  event.extend({ type: z.literal("request.opened"), request: PendingRequest }),
  event.extend({
    type: z.literal("request.resolved"),
    id: requestId,
    outcome: z.enum(["approve", "deny", "answer", "cancel", "withdrawn"]),
    by: z.enum(["cli", "pane", "policy", "provider", "turn_end", "stop", "death"]),
    native: PolicyDecision.omit({ outcome: true }).exactOptional(),
  }),
  event.extend({
    type: z.literal("turn.ended"),
    turn: turnNumber,
    status: z.enum(["completed", "interrupted", "failed"]),
    failure: Failure.exactOptional(),
    model: z.string().exactOptional(),
    speed: z.string().nullable().exactOptional(),
    speed_note: z.string().nullable().exactOptional(),
    report: z.strictObject({ sha256: hash, mtime: z.number() }).nullable(),
  }),
  event.extend({ type: z.literal("session.exited"), code: z.int().nullable(), stderrTail: z.string() }),
]);
export type LogEvent = z.infer<typeof LogEvent>;
