import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { delimiter, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { processInfo, reapGroup, type GroupIdentity } from "../host/hoststate.ts";
import type { HostSpec } from "../protocol/host.ts";
import { parseResetTime } from "../host/reset-time.ts";
import {
  Failure, sanitizeToolOptionalFields, STEER_DEADLINE_MS, SteerRefused, ToolLines,
  type Capabilities, type ProviderSession, type SessionHooks,
  type ToolKind, type ToolTests, type TurnInspection, type TurnProbeResult,
} from "../protocol/session.ts";
import {
  collectSafePaths, countDiffLines, isNoMatchSearchCommand, parseTestCounts, summarizeSafeCommand,
} from "../host/tool-summary.ts";
import { classifyCodexError } from "./codex-errors.ts";
import { isApprovalMethod, isLegacyRequest, mcpElicitation, planRequest, type ApprovalMethod } from "./codex-requests.ts";
import { JsonRpc, RpcError, RpcTransportError, type RpcId } from "./jsonrpc.ts";

const packageVersion = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  version: string;
}).version;

const text = z.string();
const optionalText = text.nullish();
const object = z.record(text, z.unknown());
const id = text.min(1);
const accountSchema = z.object({
  account: z.object({ type: id, planType: optionalText, email: optionalText }).nullable(),
  requiresOpenaiAuth: z.boolean(),
  // Read only to fingerprint the account. Never exported.
  workspaceRouting: z.object({ chatgptAccountId: z.unknown().optional() }).nullish(),
});

/**
 * A private, stable digest of the signed-in Codex account and workspace, so a resumed or woken host
 * can tell whether it changed without storing who it is. Null when Codex reports too little.
 */
export function codexAccountFingerprint(read: z.infer<typeof accountSchema>): string | null {
  const routed = read.workspaceRouting?.chatgptAccountId;
  const chatgptAccountId = typeof routed === "string" && routed !== "" ? routed : null;
  const email = read.account?.email || null;
  if (chatgptAccountId === null && email === null) return null;
  return createHash("sha256")
    .update(JSON.stringify(["codex", read.account?.type ?? null, read.account?.planType ?? null, email, chatgptAccountId]))
    .digest("hex");
}
const threadSchema = z.object({
  thread: z.object({ id }),
  model: id,
  modelProvider: id,
  cwd: optionalText,
  sandbox: z.looseObject({ type: id, networkAccess: z.boolean().optional() }),
  approvalPolicy: z.union([text, object]),
  approvalsReviewer: id,
  reasoningEffort: optionalText,
  serviceTier: optionalText,
});
const modelListSchema = z.object({
  data: z.array(z.object({
    id,
    model: id,
    supportedReasoningEfforts: z.array(z.object({ reasoningEffort: id })),
    serviceTiers: z.array(z.object({ id })).optional(),
    additionalSpeedTiers: z.array(text).optional(),
  })),
  nextCursor: id.nullish(),
});
const turnStartSchema = z.object({ turn: z.object({ id }) });
const turnSteerSchema = z.object({ turnId: id });
const completedSchema = z.object({
  threadId: id,
  turn: z.object({ id, status: z.enum(["completed", "interrupted", "failed"]), error: object.nullish() }),
});
// thread/read, used only to probe a silent turn and to re-read the thread's model.
const threadReadSchema = z.object({
  thread: z.looseObject({
    model: optionalText,
    turns: z.array(z.looseObject({ id, status: text, error: object.nullish() })).nullish(),
  }),
});
const PROBE_TIMEOUT_MS = 10_000;
// Thread history read by inspectTurn(), in Codex 0.172's shapes. A turn's `itemsView` says how much of
// `items` it carries ("notLoaded", "summary", "full"); anything short of "full" is listed apart with
// thread/items/list, whose entries wrap each item in `item`. Older turn pages without `itemsView`
// count as full only when they carry items.
const historyItem = z.looseObject({ type: text, clientId: optionalText });
const historyTurn = z.looseObject({
  id, status: text, error: object.nullish(), items: z.array(historyItem).nullish(),
  itemsView: z.enum(["notLoaded", "summary", "full"]).nullish().catch(null),
});
const turnsPageSchema = z.looseObject({ data: z.array(historyTurn), nextCursor: id.nullish() });
const resumeHistorySchema = z.looseObject({
  thread: z.looseObject({ turns: z.array(historyTurn).nullish() }),
  // Pass to thread/turns/list with sortDirection "desc"; the first page includes the anchor turn.
  turnsBackwardsCursor: id.nullish(),
  initialTurnsPage: turnsPageSchema.nullish(),
});
const itemEntry = z.looseObject({ item: historyItem });
const itemsPageSchema = z.looseObject({ data: z.array(itemEntry), nextCursor: id.nullish() });
type ResumedHistory = z.infer<typeof resumeHistorySchema>;
type HistoryTurn = z.infer<typeof historyTurn>;
// Bounds how many history pages inspectTurn() reads.
const HISTORY_PAGE_LIMIT = 100;

function resumeMismatch(message: string): Failure {
  return { class: "provider", message, code: "resume_identity_mismatch", retryable: false };
}
const toolItem = z.looseObject({ id, type: id, status: optionalText });
const patches = z.array(z.object({ path: text, kind: z.object({ move_path: optionalText }).optional() }));

function checked<T>(schema: z.ZodType<T>, value: unknown, method: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new RpcTransportError(`Invalid Codex app-server payload (${method})`);
  return result.data;
}

function modelError(message: string): Failure {
  return { class: "model_unavailable", message, code: null, retryable: false };
}

function speedFailure(code: "speed_unavailable" | "speed_downgraded", message: string): Failure {
  return { class: "model_unavailable", message, code, retryable: false };
}

// Codex documents "fast" as the legacy spelling of the "priority" tier.
function satisfiesSpeed(requested: string, tier: string | null): boolean {
  return tier !== null && tier !== "" && (tier === requested || (requested === "fast" && tier === "priority"));
}

function nativeRequestId(value: RpcId): string {
  // Preserve the distinction between server IDs 1 and "1".
  return JSON.stringify(value);
}

const windowSchema = z.object({ usedPercent: z.number(), resetsAt: z.number().nullish() });
const usageSchema = z.object({
  rateLimits: z.object({
    primary: windowSchema.nullish(),
    secondary: windowSchema.nullish(),
    individualLimit: z.object({ remainingPercent: z.number(), resetsAt: z.number() }).nullish(),
  }),
});

export class CodexSession implements ProviderSession {
  private readonly spec: HostSpec;
  private readonly hooks: SessionHooks;
  private child: ChildProcessWithoutNullStreams | undefined;
  private group: GroupIdentity | undefined;
  private rpc: JsonRpc | undefined;
  private threadId: string | undefined;
  private threadModel: string | undefined;
  private rerouted = false;
  private starting: Promise<unknown> | undefined;
  private activeTurn: string | undefined;
  private earlyFrames: (() => void)[] | undefined;
  // True from a resumed open() until inspectTurn() or startTurn() settles which turn is live.
  // Notifications stay buffered in earlyFrames meanwhile.
  private reconciling = false;
  // The thread history thread/resume returned, read once by inspectTurn().
  private resumedHistory: ResumedHistory | undefined;
  private terminal: Promise<void> | undefined;
  private closing: Promise<void> | undefined;
  private modelList: Capabilities["modelList"] = "advisory";
  private stderrTail = "";
  private exited = false;
  private readonly filePaths = new Map<string, string[]>();
  private readonly requestedSpeed: string | null;
  private currentServiceTier: string | null = null;
  /** The thread's service tier when the active turn started. Codex reports no per-turn tier. */
  private turnServiceTier: string | null = null;
  private startupSettings: { threadId: string; serviceTier: string | null | undefined }[] = [];
  private catalog: z.infer<typeof modelListSchema>["data"] | undefined;

  constructor(spec: HostSpec, hooks: SessionHooks) {
    this.spec = spec;
    this.hooks = hooks;
    this.requestedSpeed = spec.speed ?? null;
  }

  get capabilities(): Capabilities {
    return { approvals: true, questions: true, interrupt: true, modelList: this.modelList };
  }

  async open(): Promise<{
    model: string; account: string | null; effective: Record<string, unknown>; speed?: string | null;
    nativeSessionId: string; accountFingerprint: string | null; effectiveModel: string;
  }> {
    if (this.child || this.closing) {
      throw classifyCodexError(new RpcTransportError("Codex session can only be opened once"));
    }
    try {
      const rpc = this.spawnServer();
      const server = checked(z.object({ userAgent: text }), await rpc.call("initialize", {
        clientInfo: { name: "rex-pack", title: "rex-pack", version: packageVersion },
        capabilities: { experimentalApi: true, requestAttestation: false },
      }), "initialize");
      rpc.notify("initialized");

      const accountRead = checked(accountSchema, await rpc.call("account/read", {
        refreshToken: false,
      }), "account/read");
      const { account, requiresOpenaiAuth } = accountRead;
      if (account === null && requiresOpenaiAuth) {
        throw {
          class: "sign_in", message: "Codex is not signed in. Run codex login.",
          code: "unauthorized", retryable: false,
        } satisfies Failure;
      }
      const approvalsReviewer = this.spec.approvals === "ask" ? "user" : "auto_review";
      const resume = this.spec.resume;
      const accountFingerprint = codexAccountFingerprint(accountRead);
      if (resume) {
        const expected = resume.expectedAccountFingerprint ?? null;
        if (expected !== null && accountFingerprint !== expected) {
          throw resumeMismatch(accountFingerprint === null
            ? "Codex did not report enough account detail to confirm the resumed thread's account."
            : "Codex is signed in to a different account or workspace than the thread being resumed.");
        }
        // Hold turn notifications for the resumed thread until inspectTurn() or startTurn() decides
        // which turn, if any, they belong to.
        this.earlyFrames = [];
        this.reconciling = true;
      }
      const method = resume ? "thread/resume" : "thread/start";
      const started = await rpc.call(method, {
        ...(resume ? { threadId: resume.nativeSessionId } : {}),
        cwd: this.spec.workdir,
        ...(this.spec.model === null ? {} : { model: this.spec.model }),
        approvalPolicy: "on-request",
        approvalsReviewer,
        sandbox: "workspace-write",
        ...(this.requestedSpeed !== null ? { serviceTier: this.requestedSpeed } : {}),
      });
      const thread = checked(threadSchema, started, method);
      if (resume) {
        if (thread.thread.id !== resume.nativeSessionId) {
          throw resumeMismatch(`Codex resumed thread ${thread.thread.id}, not ${resume.nativeSessionId}.`);
        }
        const expectedModel = resume.expectedEffectiveModel ?? null;
        if (expectedModel !== null && thread.model !== expectedModel) {
          throw resumeMismatch(`Codex now runs model ${thread.model}, not ${expectedModel} as the thread being resumed did.`);
        }
        const history = resumeHistorySchema.safeParse(started);
        if (history.success) this.resumedHistory = history.data;
      }
      if (thread.approvalPolicy !== "on-request" || thread.approvalsReviewer !== approvalsReviewer
        || thread.sandbox.type !== "workspaceWrite" || thread.sandbox.networkAccess !== false) {
        throw {
          class: "provider", message: `Codex did not enable on-request approval with reviewer ${approvalsReviewer} and workspace-write sandboxing.`,
          code: null, retryable: false,
        } satisfies Failure;
      }
      // Settings notifications can arrive in the same chunk as the thread/start response.
      this.currentServiceTier = thread.serviceTier || null;
      for (const entry of this.startupSettings) {
        if (entry.threadId === thread.thread.id && entry.serviceTier !== undefined) {
          this.currentServiceTier = entry.serviceTier;
        }
      }
      this.startupSettings = [];
      this.threadId = thread.thread.id;
      // Validate first: settings can change while model/list is in flight. Snapshot the tier once after that,
      // and use the same snapshot for the readiness decision and any error message.
      const warnings = await this.validateModel(rpc, thread);
      const applied = this.currentServiceTier;
      if (this.requestedSpeed !== null && !satisfiesSpeed(this.requestedSpeed, applied)) {
        throw await this.speedUnavailable(rpc, thread.model, applied);
      }
      this.threadModel = thread.model;
      return {
        model: thread.model,
        nativeSessionId: thread.thread.id,
        accountFingerprint,
        effectiveModel: thread.model,
        ...(this.requestedSpeed !== null || applied !== null ? { speed: applied } : {}),
        account: account?.planType ?? account?.type ?? null,
        effective: {
          userAgent: server.userAgent,
          modelProvider: thread.modelProvider,
          cwd: thread.cwd ?? null,
          approvalPolicy: thread.approvalPolicy,
          approvalsReviewer: thread.approvalsReviewer,
          sandbox: thread.sandbox,
          reasoningEffort: thread.reasoningEffort ?? null,
          ...(applied !== null ? { serviceTier: applied } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        },
      };
    } catch (error) {
      const parsed = Failure.safeParse(error);
      const failure = parsed.success ? parsed.data : await this.failure(error);
      this.closeAfterFault();
      throw failure;
    }
  }

  async startTurn(_turn: number, input: string, commandId: string): Promise<{
    nativeTurnId: string;
    effective: Record<string, unknown>;
    confirmed: boolean;
  }> {
    if (!this.threadId || !this.rpc || this.closing || this.exited) {
      throw classifyCodexError(new RpcTransportError("Codex session is closed"));
    }
    // A resumed thread found no live turn to follow. Buffered notifications belong to no turn.
    if (this.reconciling && !this.activeTurn) this.endReconciliation();
    if (this.earlyFrames || this.activeTurn || this.terminal) {
      throw {
        class: "provider", message: "A Codex turn is already active", code: null, retryable: false,
      } satisfies Failure;
    }
    if (this.requestedSpeed !== null && !satisfiesSpeed(this.requestedSpeed, this.currentServiceTier)) {
      throw speedFailure("speed_unavailable", `Codex service tier ${this.requestedSpeed} is no longer applied`
        + ` (now ${this.currentServiceTier ?? "none"}). No turn was sent.`);
    }
    this.turnServiceTier = this.currentServiceTier;
    const effective = {
      ...(this.spec.effort === null ? {} : { effort: this.spec.effort }),
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots: [this.spec.jobDir],
        networkAccess: false,
        excludeSlashTmp: false,
        excludeTmpdirEnvVar: false,
      },
    };
    this.earlyFrames = [];
    this.starting = this.rpc.call("turn/start", {
      threadId: this.threadId,
      input: [{ type: "text", text: input, text_elements: [] }],
      // Codex stores it on the user message, so thread history can show whether this input arrived.
      clientUserMessageId: commandId,
      ...effective,
    });
    try {
      const { turn } = checked(turnStartSchema, await this.starting, "turn/start");
      this.activeTurn = turn.id;
      // The host must record turn.started before it sees events for the new native ID.
      setImmediate(() => {
        if (this.rerouted && this.threadModel) {
          this.rerouted = false;
          this.hooks.emit({ type: "model", nativeTurnId: turn.id, model: this.threadModel });
        }
        this.flushEarlyFrames();
      });
      // Codex returned its own turn ID, so it has the input.
      return { nativeTurnId: turn.id, effective, confirmed: true };
    } catch (error) {
      this.flushEarlyFrames();
      const failure = await this.failure(error);
      if (failure.class === "transport") this.closeAfterFault();
      throw failure;
    } finally {
      this.starting = undefined;
    }
  }

  // Resolves only when Codex confirms the input joined this exact turn. Codex checks expectedTurnId
  // itself, so a refusal here means the input was not taken. A timeout or transport error is unknown.
  async steer(nativeTurnId: string, input: string, _commandId: string): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || !this.threadId || this.exited || this.closing || this.starting || this.terminal
      || this.activeTurn !== nativeTurnId) {
      throw new SteerRefused("Codex turn is not running; send again to start a new turn");
    }
    let response: unknown;
    try {
      // clientUserMessageId is left out: the schemas don't promise it is idempotent.
      response = await rpc.call("turn/steer", {
        threadId: this.threadId,
        expectedTurnId: nativeTurnId,
        input: [{ type: "text", text: input, text_elements: [] }],
      }, STEER_DEADLINE_MS);
    } catch (error) {
      if (error instanceof RpcError) throw new SteerRefused(classifyCodexError(error).message);
      throw error;
    }
    const { turnId } = checked(turnSteerSchema, response, "turn/steer");
    if (turnId !== nativeTurnId) {
      throw new Error(`Codex took the input for turn ${turnId}, not ${nativeTurnId}`);
    }
  }

  async interrupt(): Promise<void> {
    await this.starting?.catch(() => {});
    if (!this.activeTurn || !this.rpc || this.closing) return;
    try {
      await this.rpc.call("turn/interrupt", { threadId: this.threadId, turnId: this.activeTurn }, 4_000);
    } catch (error) {
      throw classifyCodexError(error);
    }
  }

  close(): Promise<void> {
    this.closing ??= this.stopServer();
    return this.closing;
  }

  // False once the app-server exited, the connection failed, or close began.
  isUsable(): boolean {
    return this.rpc !== undefined && this.threadId !== undefined && !this.rpc.stopped && !this.exited && !this.closing;
  }

  // Reads thread history to learn what became of a silent turn. Never sends input.
  async probeTurn(nativeTurnId: string): Promise<TurnProbeResult> {
    const rpc = this.rpc;
    if (!rpc || !this.threadId || !this.isUsable()) {
      return {
        state: "failed", detail: "Codex app-server is not running",
        failure: classifyCodexError(new RpcTransportError("Codex app-server is not running")),
      };
    }
    let read: z.infer<typeof threadReadSchema>;
    try {
      read = checked(threadReadSchema, await rpc.call("thread/read", {
        threadId: this.threadId, includeTurns: true,
      }, PROBE_TIMEOUT_MS), "thread/read");
    } catch (error) {
      return { state: "unknown", detail: `Could not read Codex thread history: ${classifyCodexError(error).message}` };
    }
    const turn = read.thread.turns?.find((entry) => entry.id === nativeTurnId);
    if (!turn) return { state: "unknown", detail: "Codex thread history does not list this turn" };
    switch (turn.status) {
      case "inProgress":
        return { state: "active", detail: "Codex reports the turn is still in progress" };
      case "failed": {
        const failure = turn.error ? await this.failure(turn.error) : undefined;
        this.forgetTurn(nativeTurnId);
        return { state: "failed", detail: "Codex reports the turn failed", ...(failure ? { failure } : {}) };
      }
      case "interrupted":
        this.forgetTurn(nativeTurnId);
        return { state: "failed", detail: "Codex reports the turn was interrupted" };
      case "completed":
        // The completion notification was lost. Deliver it now, after the host logs this probe, so the
        // turn settles normally and the next turn is not refused as already active.
        if (this.forgetTurn(nativeTurnId)) {
          setImmediate(() => this.hooks.emit({ type: "turn.ended", nativeTurnId, status: "completed" }));
        }
        return { state: "unknown", detail: "Codex reports the turn completed, but its completion never arrived" };
      default:
        return { state: "unknown", detail: `Codex reports turn status ${turn.status}` };
    }
  }

  // Reads thread history to learn what became of the turn commandId started, matched by its native
  // ID or by the clientUserMessageId sent with it. Never sends input. A turn still in progress on a
  // resumed thread becomes this session's active turn, so its buffered events reach the host.
  async inspectTurn(nativeTurnId: string | null, commandId: string): Promise<TurnInspection> {
    const rpc = this.rpc;
    const threadId = this.threadId;
    if (!rpc || !threadId || !this.isUsable()) {
      this.endReconciliation();
      return { state: "unknown", detail: "Codex app-server is not running" };
    }
    let found: { turn?: HistoryTurn; complete: boolean };
    try {
      found = await this.findHistoryTurn(rpc, threadId, nativeTurnId, commandId);
    } catch (error) {
      this.endReconciliation();
      return { state: "unknown", detail: `Could not read Codex thread history: ${classifyCodexError(error).message}` };
    }
    const { turn, complete } = found;
    if (!turn) {
      this.endReconciliation();
      return complete
        ? { state: "not_found", detail: "Codex thread history has no turn for this input" }
        : { state: "unknown", detail: "Codex thread history could not be read in full" };
    }
    switch (turn.status) {
      case "inProgress":
        if (this.reconciling && !this.activeTurn) {
          this.activeTurn = turn.id;
          this.reconciling = false;
          // Like startTurn: the host records what it learned before the turn's own events arrive.
          setImmediate(() => this.flushEarlyFrames());
        }
        return { state: "running", nativeTurnId: turn.id, detail: "Codex reports the turn is still in progress" };
      case "completed":
        this.endReconciliation();
        return { state: "completed", nativeTurnId: turn.id };
      case "interrupted":
        this.endReconciliation();
        return { state: "interrupted", nativeTurnId: turn.id, detail: "Codex reports the turn was interrupted" };
      case "failed": {
        this.endReconciliation();
        const failure = turn.error ? await this.failure(turn.error) : undefined;
        return { state: "failed", nativeTurnId: turn.id, detail: "Codex reports the turn failed", ...(failure ? { failure } : {}) };
      }
      default:
        this.endReconciliation();
        return { state: "unknown", nativeTurnId: turn.id, detail: `Codex reports turn status ${turn.status}` };
    }
  }

  // Stops holding a resumed thread's notifications. With no active turn, turn events are dropped.
  private endReconciliation(): void {
    if (!this.reconciling) return;
    this.reconciling = false;
    this.flushEarlyFrames();
  }

  // Searches thread history, newest first, for the turn. `turn` is unset when none matched;
  // `complete` is false when part of the history could not be read. Starts with the turns the
  // thread/resume reply carried, then pages backwards with thread/turns/list (sortDirection "desc")
  // from the reply's turnsBackwardsCursor, or from the newest turn when there is none.
  private async findHistoryTurn(
    rpc: JsonRpc, threadId: string, nativeTurnId: string | null, commandId: string,
  ): Promise<{ turn?: HistoryTurn; complete: boolean }> {
    const resumed = this.resumedHistory;
    this.resumedHistory = undefined;
    const checkedTurns = new Set<string>();
    let complete = true;
    const scan = async (newestFirst: HistoryTurn[]): Promise<HistoryTurn | undefined> => {
      const fresh = newestFirst.filter((turn) => !checkedTurns.has(turn.id));
      for (const turn of fresh) checkedTurns.add(turn.id);
      const match = await this.matchTurn(rpc, threadId, fresh, nativeTurnId, commandId);
      if (!match.complete) complete = false;
      return match.turn;
    };
    // The reply's turns are oldest first; an initial turns page is newest first (its default).
    const carried = [...(resumed?.thread.turns ?? [])].reverse();
    let found = await scan(carried);
    if (found) return { turn: found, complete: true };
    let cursor: string | undefined;
    let more: boolean;
    if (resumed?.initialTurnsPage) {
      found = await scan(resumed.initialTurnsPage.data);
      if (found) return { turn: found, complete: true };
      cursor = resumed.initialTurnsPage.nextCursor ?? undefined;
      more = cursor !== undefined;
    } else {
      cursor = resumed?.turnsBackwardsCursor ?? undefined;
      // Full turns with no cursor are the whole history; anything else is read page by page.
      more = cursor !== undefined || carried.length === 0;
    }
    const seen = new Set<string>();
    for (let page = 0; more; page++) {
      if (page >= HISTORY_PAGE_LIMIT || (cursor !== undefined && seen.has(cursor))) return { complete: false };
      if (cursor !== undefined) seen.add(cursor);
      const next = checked(turnsPageSchema, await rpc.call("thread/turns/list", {
        threadId, sortDirection: "desc", itemsView: "full", ...(cursor !== undefined ? { cursor } : {}),
      }, PROBE_TIMEOUT_MS), "thread/turns/list");
      found = await scan(next.data);
      if (found) return { turn: found, complete: true };
      cursor = next.nextCursor ?? undefined;
      more = cursor !== undefined;
    }
    return { complete };
  }

  // `turns` is newest first.
  private async matchTurn(
    rpc: JsonRpc, threadId: string, turns: HistoryTurn[], nativeTurnId: string | null, commandId: string,
  ): Promise<{ turn?: HistoryTurn; complete: boolean }> {
    if (nativeTurnId !== null) {
      const byId = turns.find((turn) => turn.id === nativeTurnId);
      if (byId) return { turn: byId, complete: true };
    }
    const matches = (items: z.infer<typeof historyItem>[]) =>
      items.some((item) => item.type === "userMessage" && item.clientId === commandId);
    let complete = true;
    for (const turn of turns) {
      const carried = turn.items ?? [];
      if (matches(carried)) return { turn, complete: true };
      // A full item list without the input settles it; a summary, an unloaded list, or (from an
      // older Codex with no itemsView) an empty one is listed in full first.
      const full = turn.itemsView === "full" || (turn.itemsView == null && carried.length > 0);
      if (full) continue;
      let items: z.infer<typeof historyItem>[];
      try {
        items = await this.listTurnItems(rpc, threadId, turn.id);
      } catch {
        complete = false;
        continue;
      }
      if (matches(items)) return { turn, complete: true };
    }
    return { complete };
  }

  private async listTurnItems(rpc: JsonRpc, threadId: string, turnId: string): Promise<z.infer<typeof historyItem>[]> {
    const items: z.infer<typeof historyItem>[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < HISTORY_PAGE_LIMIT; page++) {
      const next = checked(itemsPageSchema, await rpc.call("thread/items/list", {
        threadId, turnId, ...(cursor ? { cursor } : {}),
      }, PROBE_TIMEOUT_MS), "thread/items/list");
      items.push(...next.data.map((entry) => entry.item));
      cursor = next.nextCursor ?? undefined;
      if (!cursor) return items;
      if (seen.has(cursor)) break;
      seen.add(cursor);
    }
    throw new RpcTransportError("Codex thread/items/list did not finish");
  }

  /** Thread history says this turn is over: it is no longer the active turn. Says whether it was. */
  private forgetTurn(nativeTurnId: string): boolean {
    if (this.activeTurn !== nativeTurnId) return false;
    this.activeTurn = undefined;
    this.filePaths.clear();
    return true;
  }

  // Re-reads the signed-in account and the thread's model. Throws a Failure when Codex cannot answer.
  async verifyIdentity(): Promise<{ accountFingerprint: string | null; effectiveModel: string | null }> {
    const rpc = this.rpc;
    if (!rpc || !this.threadId || !this.isUsable()) {
      throw classifyCodexError(new RpcTransportError("Codex app-server is not running"));
    }
    try {
      const accountRead = checked(accountSchema, await rpc.call("account/read", { refreshToken: false }), "account/read");
      const read = checked(threadReadSchema, await rpc.call("thread/read", {
        threadId: this.threadId, includeTurns: false,
      }), "thread/read");
      return {
        accountFingerprint: codexAccountFingerprint(accountRead),
        effectiveModel: read.thread.model || null,
      };
    } catch (error) {
      throw classifyCodexError(error);
    }
  }

  private closeAfterFault(): void {
    void this.close().catch(() => {
      this.hooks.emit({ type: "notice", text: "Could not confirm that the Codex app-server group stopped" });
    });
  }

  private spawnServer(): JsonRpc {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("REX_PACK_")) delete env[key];
    }
    // An absolute Codex npm shim can still use /usr/bin/env node.
    env.PATH = [env.PATH, dirname(process.execPath)].filter(Boolean).join(delimiter);
    if (this.spec.configDirEnv === null) delete env.CODEX_HOME;
    else env.CODEX_HOME = this.spec.configDirEnv;
    const child = spawn(this.spec.command, ["app-server"], {
      cwd: this.spec.workdir, env, detached: true, stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4096);
    });

    const rpc = new JsonRpc(child.stdout, child.stdin, {
      notification: (method, params) => this.notification(method, params),
      request: (method, params, requestId, signal) => this.request(method, params, requestId, signal),
      fault: (error) => {
        this.hooks.emit({ type: "notice", text: error.message });
        // Let a simultaneous child exit supply its real exit code.
        setTimeout(() => this.closeAfterFault(), 25).unref();
      },
    });
    this.rpc = rpc;
    child.on("spawn", () => {
      if (!child.pid) return;
      try {
        const identity = processInfo(child.pid);
        if (!identity || identity.pgid !== child.pid) throw new Error("Missing detached process identity");
        this.group = { pid: child.pid, ...identity };
        this.hooks.emit({ type: "spawned", ...this.group });
      } catch {
        this.hooks.emit({ type: "spawn.unverified" });
        rpc.stop(new RpcTransportError("Could not verify the Codex app-server process identity"));
        this.closeAfterFault();
      }
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      rpc.stop(error.code === "ENOENT" ? error : new RpcTransportError(error.message));
    });
    child.on("exit", () => {
      // Descendants can hold the pipes open after the group leader exits.
      setTimeout(() => {
        if (!this.exited) this.closeAfterFault();
      }, 100).unref();
    });
    child.on("close", (code, signal) => this.finishServer(code, signal));
    return rpc;
  }

  private finishServer(code: number | null, signal: string | null): void {
    if (this.exited) return;
    this.exited = true;
    this.rpc?.stop(new RpcTransportError("Codex app-server exited"));
    // A completion delivered in the same batch as stdout EOF takes precedence over exit.
    setImmediate(() => {
      const emit = () => this.hooks.emit({ type: "exited", code, signal, stderrTail: this.stderrTail });
      if (this.terminal) void this.terminal.then(emit);
      else emit();
    });
  }

  private async stopServer(): Promise<void> {
    const child = this.child;
    this.rpc?.stop(new RpcTransportError("Codex app-server closed"));
    if (!child || this.exited) return;
    if (!child.pid) {
      child.stdin.end();
      return;
    }
    const leaderExited = () => child.exitCode !== null || child.signalCode !== null;
    const reaped = !leaderExited() && this.group
      ? reapGroup(this.group, 2000, false, leaderExited) : null;
    child.stdin.end();
    if (reaped && await reaped) return;
    if (!leaderExited()) await sleep(100);
    if (this.exited) return;
    if (!leaderExited()) {
      throw new Error("Could not confirm that the Codex app-server group stopped");
    }
    // The leader has exited. Descendants may still hold its pipes open.
    child.stdout.destroy();
    child.stderr.destroy();
    this.finishServer(child.exitCode, child.signalCode);
  }

  private async loadCatalog(rpc: JsonRpc): Promise<z.infer<typeof modelListSchema>["data"]> {
    if (this.catalog) return this.catalog;
    let cursor: string | null | undefined;
    const seen = new Set<string>();
    const models: z.infer<typeof modelListSchema>["data"] = [];
    do {
      const page = checked(modelListSchema, await rpc.call("model/list", {
        includeHidden: true, ...(cursor ? { cursor } : {}),
      }), "model/list");
      models.push(...page.data);
      cursor = page.nextCursor;
      if (cursor) {
        if (seen.has(cursor)) throw new RpcTransportError("Codex model/list repeated a cursor");
        seen.add(cursor);
      }
    } while (cursor);
    this.catalog = models;
    return models;
  }

  // The catalog only adds context. A lookup failure must not hide the speed error.
  private async speedUnavailable(rpc: JsonRpc, model: string, applied: string | null): Promise<Failure> {
    let offers = "";
    try {
      const entry = (await this.loadCatalog(rpc)).find((m) => m.id === model || m.model === model);
      const tiers = [...new Set([...(entry?.serviceTiers ?? []).map((tier) => tier.id), ...(entry?.additionalSpeedTiers ?? [])])];
      if (tiers.length > 0) offers = ` (offers: ${tiers.join(", ")})`;
    } catch {
      // Ignore.
    }
    return speedFailure("speed_unavailable",
      `Codex did not apply service tier ${this.requestedSpeed} to model ${model}`
      + ` (applied: ${applied ?? "none"})${offers}`);
  }

  private async validateModel(rpc: JsonRpc, thread: z.infer<typeof threadSchema>): Promise<string[]> {
    if (this.spec.model === null && this.spec.effort === null) return [];
    const warnings: string[] = [];
    const models = await this.loadCatalog(rpc);
    const authoritative = thread.modelProvider === "openai";
    this.modelList = authoritative ? "authoritative" : "advisory";
    const check = (message: string) => {
      if (authoritative) throw modelError(message);
      const warning = `${message}. The Codex model list is advisory for ${thread.modelProvider}.`;
      warnings.push(warning);
      this.hooks.emit({ type: "notice", text: warning });
    };
    const find = (name: string) => models.find((model) => model.id === name || model.model === name);
    if (this.spec.model !== null && !find(this.spec.model)) {
      check(`Codex model ${this.spec.model} is absent from model/list`);
    }
    if (this.spec.effort !== null) {
      const resolved = find(thread.model);
      if (!resolved?.supportedReasoningEfforts.some(({ reasoningEffort }) => reasoningEffort === this.spec.effort)) {
        check(`Codex model ${thread.model} does not list effort ${this.spec.effort}`);
      }
    }
    return warnings;
  }

  private async failure(error: unknown): Promise<Failure> {
    const failure = classifyCodexError(error);
    if (failure.class !== "usage_limit") return failure;
    // Codex's error text may name the reset time when the quota snapshot does not. Never guess.
    const resetAt = await this.quotaResetAt() ?? parseResetTime(failure.message);
    if (resetAt !== null) failure.resetAt = resetAt;
    return failure;
  }

  // The latest reset among exhausted windows, or null. A reset already past is kept: the host
  // decides whether it is too far overdue to trust.
  private async quotaResetAt(): Promise<string | null> {
    if (!this.rpc) return null;
    try {
      const response = await this.rpc.call("account/rateLimits/read", { excludeResetCreditDetails: true }, 1_500);
      const { rateLimits } = usageSchema.parse(response);
      const windows = [rateLimits.primary, rateLimits.secondary]
        .flatMap((window) => window && window.usedPercent >= 100 ? [window.resetsAt] : []);
      const resetTimes = [...windows, rateLimits.individualLimit?.remainingPercent === 0
        ? rateLimits.individualLimit.resetsAt : null];
      const exhausted = resetTimes.filter((time): time is number =>
        typeof time === "number" && time > 0 && time * 1_000 < 8.64e15);
      // An exhausted short window cannot recover usage while a longer one is still exhausted.
      return exhausted.length > 0 ? new Date(Math.max(...exhausted) * 1_000).toISOString() : null;
    } catch {
      // A missing quota snapshot does not change the original failure.
      return null;
    }
  }

  private enqueue(frame: () => void): void {
    if (!this.earlyFrames) {
      frame();
    } else if (this.earlyFrames.length < 1024) {
      this.earlyFrames.push(frame);
    } else {
      this.rpc?.stop(new RpcTransportError("Too many Codex events before turn/start"));
      this.closeAfterFault();
    }
  }

  private flushEarlyFrames(): void {
    const frames = this.earlyFrames;
    this.earlyFrames = undefined;
    for (const frame of frames ?? []) frame();
  }

  private notification(method: string, value: unknown): void {
    this.enqueue(() => {
      try {
        this.dispatchNotification(method, value);
      } catch {
        this.hooks.emit({ type: "notice", text: `Invalid Codex notification (${method})` });
        this.rpc?.stop(new RpcTransportError("Invalid Codex app-server notification"));
        this.closeAfterFault();
      }
    });
  }

  private applySettings(value: unknown): void {
    const parsed = z.object({ threadId: id, threadSettings: object }).safeParse(value);
    if (!parsed.success) return;
    const { threadId, threadSettings } = parsed.data;
    let tier: string | null | undefined;
    if ("serviceTier" in threadSettings) {
      const raw = threadSettings.serviceTier;
      tier = typeof raw === "string" && raw !== "" ? raw : null;
    }
    if (!this.threadId) {
      if (this.startupSettings.length < 64) this.startupSettings.push({ threadId, serviceTier: tier });
      return;
    }
    if (threadId !== this.threadId || tier === undefined) return;
    // The thread setting applies to later turns; startTurn() refuses one if it no longer fits.
    this.currentServiceTier = tier;
  }

  private dispatchNotification(method: string, value: unknown): void {
    if (method === "serverRequest/resolved") {
      const { requestId, threadId } = z.object({ requestId: z.union([text, z.number()]), threadId: id }).parse(value);
      if (threadId === this.threadId && this.rpc?.withdraw(requestId)) {
        this.hooks.emit({ type: "request.withdrawn", nativeId: nativeRequestId(requestId) });
      }
      return;
    }
    if (method === "thread/settings/updated") {
      this.applySettings(value);
      return;
    }
    if (!this.activeTurn) return;
    const params = object.safeParse(value);
    if (!params.success || params.data.threadId !== this.threadId) return;
    const nativeTurnId = this.activeTurn;
    if (method === "turn/completed") {
      if (object.safeParse(params.data.turn).data?.id !== nativeTurnId) return;
      const { turn } = completedSchema.parse(value);
      this.activeTurn = undefined;
      this.filePaths.clear();
      // Report the tier applied when this turn started, not a later thread setting.
      const tier = this.turnServiceTier;
      const speedFields: { speed?: string | null; speedNote?: string | null } =
        this.requestedSpeed !== null
          ? tier !== null ? { speed: tier }
            : { speed: null, speedNote: "Codex did not confirm the service tier" }
          : tier !== null ? { speed: tier } : {};
      if (turn.status === "failed") {
        this.terminal = this.failure(turn.error).then((failure) => {
          this.terminal = undefined;
          this.hooks.emit({ type: "turn.ended", nativeTurnId, status: "failed", failure, ...speedFields });
        });
      } else {
        this.hooks.emit({ type: "turn.ended", nativeTurnId, status: turn.status, ...speedFields });
      }
      return;
    }
    if (params.data.turnId !== nativeTurnId) return;
    const p = params.data;
    if (method === "model/rerouted") {
      const model = id.parse(p.toModel);
      this.rerouted = model !== this.threadModel;
      this.hooks.emit({ type: "model", nativeTurnId, model });
    } else if (method === "item/agentMessage/delta") {
      this.hooks.emit({ type: "text.delta", nativeTurnId, text: text.parse(p.delta) });
    } else if (method === "item/started" || method === "item/completed") {
      this.emitItem(nativeTurnId, method === "item/started", toolItem.parse(p.item));
    }
  }

  private emitItem(nativeTurnId: string, started: boolean, item: z.infer<typeof toolItem>): void {
    if (item.type === "agentMessage" && !started) {
      this.hooks.emit({ type: "message", nativeTurnId, text: text.parse(item.text) });
      return;
    }
    let title: string;
    switch (item.type) {
      case "commandExecution":
        title = text.parse(item.command);
        break;
      case "fileChange": {
        const paths = patches.parse(item.changes).flatMap(({ path, kind }) =>
          kind?.move_path ? [path, kind.move_path] : [path]);
        if (started) this.filePaths.set(item.id, paths);
        else this.filePaths.delete(item.id);
        title = paths.length ? `Change files: ${paths.join(", ")}` : "Change files";
        break;
      }
      case "mcpToolCall":
        title = `${text.parse(item.server)}/${text.parse(item.tool)}`;
        break;
      case "dynamicToolCall":
      case "collabAgentToolCall":
        title = text.parse(item.tool);
        break;
      default:
        return;
    }
    const failed = item.status === "failed" || item.status === "declined";
    this.hooks.emit({
      type: "tool", nativeTurnId, id: item.id, status: started ? "started" : failed ? "failed" : "completed", title,
      ...sanitizeToolOptionalFields(codexToolMeta(started, item, title)),
    });
  }

  private request(method: string, value: unknown, requestId: RpcId, signal: AbortSignal): unknown {
    if (!isApprovalMethod(method)) {
      this.hooks.emit({ type: "notice", text: `Unsupported Codex app-server request (${method})` });
      throw new RpcError(-32601, "Method not supported by rex-pack");
    }
    return new Promise((resolve, reject) => this.enqueue(() => {
      void this.decide(method, value, requestId, signal).then(resolve, reject);
    }));
  }

  private async decide(method: ApprovalMethod, value: unknown, requestId: RpcId, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted) return;
    const nativeTurnId = this.activeTurn;
    const isElicitation = method === mcpElicitation;
    const params = isElicitation ? (object.safeParse(value).data ?? {}) : object.parse(value);
    // MCP can omit its turn ID. A matching thread has at most one active turn in this host.
    const matchesTurn = params.turnId === nativeTurnId || (isElicitation && params.turnId == null);
    const matches = isLegacyRequest(method) ? params.conversationId === this.threadId
      : params.threadId === this.threadId && matchesTurn;
    const draft = {
      nativeId: nativeRequestId(requestId), method, blocking: true,
      nativeTurnId: nativeTurnId ?? null,
    };
    const plan = planRequest(method, params, (itemId) => this.filePaths.get(itemId));
    if (plan.type === "policy") {
      if (isElicitation || (nativeTurnId && matches)) {
        const turnId = isElicitation ? params.turnId : nativeTurnId;
        this.hooks.policyDecision({ outcome: "deny", method, nativeId: draft.nativeId,
          nativeTurnId: typeof turnId === "string" ? turnId : null });
        this.hooks.emit({ type: "notice", text: plan.notice });
      }
      return plan.reply;
    }
    const decision = nativeTurnId && matches
      ? await this.hooks.request({ ...draft, ...plan.details }, signal) : { kind: "cancel" } as const;
    return plan.reply(decision);
  }
}

type CodexToolMeta = {
  kind?: ToolKind;
  summary?: string;
  paths?: string[];
  exitCode?: number;
  durationMs?: number;
  lines?: ToolLines;
  tests?: ToolTests;
  noMatches?: true;
};

const UNSAFE_NAME_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function safeNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

const CODEX_PATH_ACTIONS = new Set(["read", "search", "listFiles"]);

type CommandActionRecord = Record<string, unknown> & { type: string };

function parseCommandActions(value: unknown): CommandActionRecord[] {
  if (!Array.isArray(value) || value.length === 0) return [];
  const actions: CommandActionRecord[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.type !== "string") return [];
    actions.push(entry as CommandActionRecord);
  }
  return actions;
}

function sumCodexDiffLines(changes: ReadonlyArray<unknown>): ToolLines | undefined {
  if (changes.length === 0) return undefined;
  let added = 0;
  let removed = 0;
  for (const change of changes) {
    if (!isRecord(change) || typeof change.diff !== "string") return undefined;
    const counts = countDiffLines(change.diff);
    if (!counts) return undefined;
    added += counts.added;
    removed += counts.removed;
  }
  const parsed = ToolLines.safeParse({ added, removed });
  return parsed.success ? parsed.data : undefined;
}

function codexToolMeta(started: boolean, item: z.infer<typeof toolItem>, title: string): CodexToolMeta {
  try {
    const meta: CodexToolMeta = {};
    switch (item.type) {
      case "commandExecution": {
        const actions = parseCommandActions(item.commandActions);
        let confirmedSearchOnly = false;
        if (actions.length > 0 && actions.every((action) => action.type === "read")) {
          meta.kind = "read";
          const actionPaths = collectSafePaths(actions.map((action) => action.path));
          if (actionPaths[0] !== undefined) {
            meta.summary = actionPaths[0];
            meta.paths = actionPaths;
          }
        } else if (actions.length > 0 && actions.some((action) => action.type === "search")) {
          meta.kind = "search";
          confirmedSearchOnly = actions.every(
            (action) =>
              action.type === "search"
              && (typeof action.command !== "string" || isNoMatchSearchCommand(action.command)),
          ) && isNoMatchSearchCommand(title);
          const searchActions = actions.filter((action) => action.type === "search");
          const pathActions = actions.filter((action) => CODEX_PATH_ACTIONS.has(action.type));
          const actionPaths = collectSafePaths([
            ...searchActions.map((action) => action.path),
            ...pathActions.map((action) => action.path),
          ]);
          if (actionPaths[0] !== undefined) {
            meta.summary = `in ${actionPaths[0]}`;
            meta.paths = actionPaths;
          }
        } else if (actions.length > 0 && actions.every((action) => action.type === "listFiles")) {
          meta.kind = "search";
          const actionPaths = collectSafePaths(actions.map((action) => action.path));
          if (actionPaths[0] !== undefined) {
            meta.summary = `files in ${actionPaths[0]}`;
            meta.paths = actionPaths;
          }
        } else {
          const cmd = summarizeSafeCommand(title);
          meta.kind = cmd.kind;
          if (cmd.summary !== undefined) meta.summary = cmd.summary;
          if (!started && cmd.kind === "test" && typeof item.aggregatedOutput === "string") {
            const tests = parseTestCounts(item.aggregatedOutput, { complete: false, runner: cmd.summary });
            if (tests) meta.tests = tests;
          }
        }
        if (!started) {
          const exitCode = safeInt(item.exitCode);
          if (exitCode !== undefined) meta.exitCode = exitCode;
          if (confirmedSearchOnly && exitCode === 1 && item.status !== "declined") {
            meta.noMatches = true;
          }
          const durationMs = safeNonNegInt(item.durationMs);
          if (durationMs !== undefined) meta.durationMs = durationMs;
        }
        return meta;
      }
      case "fileChange": {
        meta.kind = "edit";
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const changePaths = collectSafePaths(
          changes.map((change) => (isRecord(change) ? change.path : undefined)),
        );
        if (changePaths[0] !== undefined) {
          const extra = changePaths.length - 1;
          meta.summary = extra > 0
            ? `${changePaths[0]} (+${extra} ${extra === 1 ? "file" : "files"})`
            : changePaths[0];
          meta.paths = changePaths;
        }
        if (!started && item.status === "completed") {
          const lines = sumCodexDiffLines(changes);
          if (lines) meta.lines = lines;
        }
        return meta;
      }
      case "mcpToolCall": {
        meta.kind = "other";
        if (
          typeof item.server === "string" &&
          typeof item.tool === "string" &&
          item.server.trim().length > 0 &&
          item.tool.trim().length > 0 &&
          !UNSAFE_NAME_CHARS.test(title)
        ) {
          meta.summary = title;
        }
        if (!started) {
          const durationMs = safeNonNegInt(item.durationMs);
          if (durationMs !== undefined) meta.durationMs = durationMs;
        }
        return meta;
      }
      case "dynamicToolCall": {
        meta.kind = "other";
        if (!started) {
          const durationMs = safeNonNegInt(item.durationMs);
          if (durationMs !== undefined) meta.durationMs = durationMs;
        }
        return meta;
      }
      case "collabAgentToolCall": {
        meta.kind = "agent";
        return meta;
      }
      default:
        return meta;
    }
  } catch {
    return {};
  }
}

export function createCodexSession(spec: HostSpec, hooks: SessionHooks): ProviderSession {
  return new CodexSession(spec, hooks);
}
