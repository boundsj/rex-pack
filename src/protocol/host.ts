import { isAbsolute } from "node:path";
import { z } from "zod";
import { Approvals, PROVIDER_IDS } from "./common.ts";
import {
  ApprovalPersist,
  CallerDecision,
  Failure,
  PolicyDecision,
  RequestDraft,
  ToolOptionalFields,
  TurnConfirmationEvidence,
} from "./session.ts";

export const SHUTDOWN_CODE = "host_shutdown"; // Set by the CLI's shutdown.
export const PANE_SHUTDOWN_CODE = "host_pane_shutdown";

const absolutePath = z.string().refine(isAbsolute, "expected an absolute path");
const positive = z.int().positive();
const turnNumber = positive;
const sequence = positive;
const optTurn = positive.exactOptional();
const id = z.string().min(1);
const optId = id.exactOptional();
const maybeId = id.nullable().exactOptional();
const requestId = z.string().regex(/^r[1-9]\d*$/);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const effective = z.record(z.string(), z.unknown());

/** Why a turn stopped without finishing when nobody asked it to. */
export const InterruptionReason = z.enum([
  "host_stopped",
  "provider_exited",
  "machine_restarted",
  "pane_closed",
  "cli_shutdown",
  "pane_shutdown",
]);
export type InterruptionReason = z.infer<typeof InterruptionReason>;

export const HostSpec = z.strictObject({
  version: z.literal(1),
  jobId: z.string(),
  stateDir: absolutePath,
  hostDir: absolutePath,
  jobDir: absolutePath,
  workdir: absolutePath,
  provider: z.enum(PROVIDER_IDS),
  command: absolutePath,
  model: z.string().nullable(),
  effort: z.string().nullable(),
  // Absent in specs written before speed existed, and when no speed was requested.
  speed: optId,
  // Before this field, hosts always used ask-first approval.
  approvals: Approvals.default("ask"),
  trust: z.strictObject({
    folder: z.boolean(),
    hooks: z.boolean(),
    inParentFolder: z.boolean().exactOptional(),
    explicitFolder: z.boolean().exactOptional(),
    explicitHooks: z.boolean().exactOptional(),
    reason: z.string(),
  }),
  configHome: absolutePath,
  configDirEnv: z.union([absolutePath, z.literal("")]).nullable(),
  cliDecisions: z.boolean(),
  worker: optId,
  label: optId,
  branch: optId,
  // Specs written before automatic retry existed get both retries on.
  retry: z
    .strictObject({ usageLimits: z.boolean(), afterInterruption: z.boolean() })
    .default({ usageLimits: true, afterInterruption: true }),
  // Older specs use the default for providers that support archiving.
  boardQuestions: z.literal(true).exactOptional(),
  archiveThreads: z.boolean().default(true),
  // The launching job: a replacement host rechecks its stop record before handing on a continuation.
  parentJobId: optId,
  epoch: positive.default(1),
  // Set only when this host resumes an earlier host's native session.
  resume: z
    .strictObject({
      nativeSessionId: id,
      sourceTurn: turnNumber,
      expectedAccountFingerprint: id.nullable().optional(),
      expectedEffectiveModel: id.nullable().optional(),
      mode: z.enum(["auto", "manual"]).exactOptional(),
      delivery: z.enum(["not_dispatched", "uncertain_dispatch", "confirmed"]).exactOptional(),
      rootTurn: optTurn,
      commandId: optId,
      nativeTurnId: maybeId,
      continuationId: optId,
      // Set when the dead host was waiting out a usage limit: the new host waits on until this reset.
      restoreWaitResetAt: z.iso.datetime().nullable().exactOptional(),
      restoreWaitFailure: Failure.exactOptional(),
    })
    .exactOptional(),
});
export type HostSpec = z.infer<typeof HostSpec>;

export const PendingRequest = RequestDraft.extend({ id: requestId, turn: turnNumber.nullable(), seq: sequence });
export type PendingRequest = z.infer<typeof PendingRequest>;

const socketOp = z.strictObject({ token: hash });
export const SocketRequest = z.discriminatedUnion("op", [
  socketOp.extend({ op: z.literal("hello") }),
  socketOp.extend({
    op: z.literal("send"),
    commandId: z.string(),
    text: z.string(),
    steer: z.literal(true).exactOptional(),
  }),
  socketOp.extend({ op: z.literal("respond"), id: requestId, seq: sequence, decision: CallerDecision }),
  socketOp.extend({ op: z.literal("interrupt") }),
  socketOp.extend({ op: z.literal("shutdown") }),
]);
export type SocketRequest = z.infer<typeof SocketRequest>;

// PROTOCOL: recorded in host.started. 2 added epochs and dispatch records; 3 moved the pane and dispatch
// locks into locks.sqlite, so commands refuse to drive a live host below 3, which can't see them.
export const HOST_PROTOCOL_VERSION = 3;

const event = z.strictObject({ seq: sequence, at: z.iso.datetime() });
const ev = <T extends string, S extends z.ZodRawShape = Record<never, never>>(type: T, shape?: S) =>
  event.extend({ type: z.literal(type), ...(shape as S) });
const processIdentity = { pid: positive, startedAt: z.string() };
export const LogEvent = z.discriminatedUnion("type", [
  ev("host.started", {
    ...processIdentity,
    socketPath: absolutePath.exactOptional(),
    // Logs written before protocol 2 have neither field: they are epoch 1, protocol 1.
    protocolVersion: positive.default(1),
    epoch: positive.default(1),
    resumedFromTurn: optTurn,
  }),
  ev("provider.spawned", { ...processIdentity, pgid: positive }),
  ev("provider.spawn_unverified"),
  ev("session.ready", {
    model: z.string().nullable(),
    account: z.string().nullable(),
    effective,
    speed: z.string().nullable().exactOptional(),
    nativeSessionId: maybeId,
    accountFingerprint: maybeId,
    effectiveModel: maybeId,
  }),
  ev("session.identified", { nativeSessionId: id, accountFingerprint: maybeId, effectiveModel: maybeId }),
  ev("session.failed", { failure: Failure }),
  ev("turn.accepted", {
    turn: turnNumber,
    commandId: z.string(),
    by: z.enum(["cli", "pane", "retry", "resume"]),
    rootTurn: optTurn,
    sourceTurn: optTurn,
    continuationId: optId,
    inputHash: optId,
  }),
  ev("turn.dispatching", { turn: turnNumber, commandId: id, epoch: positive }),
  ev("turn.confirmed", { turn: turnNumber, commandId: id, nativeTurnId: id, evidence: TurnConfirmationEvidence }),
  // A self-retried failure, logged instead of turn.ended: continuation `continuationId` starts at `resetAt`.
  ev("turn.waiting", {
    turn: turnNumber,
    rootTurn: turnNumber,
    reason: z.enum(["usage_limit", "backoff"]),
    resetAt: z.iso.datetime(),
    attempt: positive,
    continuationId: id,
    failure: Failure,
  }),
  ev("turn.probed", {
    turn: turnNumber,
    quietMs: z.int().nonnegative(),
    state: z.enum(["active", "blocked", "failed", "unknown"]),
    detail: z.string(),
  }),
  ev("turn.steered", { turn: turnNumber, commandId: z.string(), nativeTurnId: z.string() }),
  ev("turn.started", { turn: turnNumber, nativeTurnId: z.string(), effective }),
  ev("message", { nativeTurnId: z.string(), text: z.string() }),
  ev("tool", {
    nativeTurnId: z.string(),
    id: z.string(),
    status: z.enum(["started", "completed", "failed"]),
    title: z.string(),
    ...ToolOptionalFields,
  }),
  ev("model", { nativeTurnId: z.string(), model: z.string() }),
  ev("request.opened", { request: PendingRequest }),
  // The decision reached the provider, so a later epoch can tell it from one that died with the host.
  ev("request.delivered", { turn: turnNumber.nullable(), id: requestId }),
  ev("request.resolved", {
    id: requestId,
    outcome: z.enum(["approve", "deny", "answer", "cancel", "withdrawn"]),
    by: z.enum(["cli", "pane", "policy", "provider", "turn_end", "stop", "death"]),
    persist: ApprovalPersist.exactOptional(),
    native: PolicyDecision.omit({ outcome: true }).exactOptional(),
  }),
  ev("turn.ended", {
    turn: turnNumber,
    status: z.enum(["completed", "interrupted", "failed"]),
    failure: Failure.exactOptional(),
    model: z.string().exactOptional(),
    speed: z.string().nullable().exactOptional(),
    speed_note: z.string().nullable().exactOptional(),
    report: z.strictObject({ sha256: hash, mtime: z.number() }).nullable(),
    // Set on an "interrupted" end nobody asked for: why the turn stopped.
    interruptionReason: InterruptionReason.exactOptional(),
    // Set when the host could not tell what became of the turn, so nothing continues it by itself.
    held: z.literal(true).exactOptional(),
  }),
  ev("session.exited", { code: z.int().nullable(), stderrTail: z.string() }),
]);
export type LogEvent = z.infer<typeof LogEvent>;
