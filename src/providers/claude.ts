import { spawn } from "node:child_process";
import { createHash, randomUUID, type UUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type {
  AccountInfo, CanUseTool, GetSessionMessagesOptions, Options, PermissionResult, Query, SDKMessage, SDKUserMessage,
  SessionMessage, SpawnOptions, SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import { processInfo, reapGroup, type GroupIdentity } from "../host/hoststate.ts";
import type { HostSpec } from "../protocol/host.ts";
import { safeText } from "../host/render.ts";
import { parseResetTime } from "../host/reset-time.ts";
import {
  sanitizeToolOptionalFields,
  type Capabilities, type Failure, type ProviderSession, type RequestDraft,
  SteerRefused, type SessionHooks, type ToolKind, type ToolLines, type ToolTests, type TurnConfirmationEvidence,
  type TurnInspection, type TurnProbeResult,
} from "../protocol/session.ts";
import {
  countPatchLines, parseTestCounts, redactedUrlOrigin, safePath, summarizeSafeCommand,
} from "../host/tool-summary.ts";
import { checkClaudeAccount, claudeEnvironment } from "./claude-auth.ts";
import { ClaudeFailure, classifyClaudeFailure, missingClaudeSdk } from "./claude-errors.ts";
import { assertClaudeWritableSettings, checkClaudeWritableSettings, claudeHome, claudeSettingsHome } from "./claude-settings.ts";
import { allowsClaudeReportWrite, logReportWrite } from "./policy.ts";

export type ClaudeQuery = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) =>
  AsyncIterable<SDKMessage> & Pick<Query, "accountInfo" | "supportedModels" | "interrupt" | "close"> & {
    // Only called when a speed is requested.
    initializationResult?(): Promise<{ fast_mode_state?: string; fast_mode_disabled_reason?: string }>;
    // Claude Agent SDK 0.3.332 implements this method but omits it from Query's type.
    getSettings?(): Promise<unknown>;
    // The SDK implements this method but omits it from Query's type. It resolves true when the
    // queued message was dropped and false when it was already dequeued for execution.
    cancelAsyncMessage?(uuid: string): Promise<boolean>;
  };

export interface ClaudeSessionOptions {
  query?: ClaudeQuery;
  loadQuery?: () => Promise<ClaudeQuery>;
  // How long a turn waits for a result to cover input that could not be cancelled. Default 30 s.
  drainMs?: number;
  // Reads a session transcript for inspectTurn(). Defaults to the SDK's getSessionMessages.
  getSessionMessages?: (sessionId: string, options?: GetSessionMessagesOptions) => Promise<SessionMessage[]>;
}

const DRAIN_MS = 30_000;

function resumeMismatchFailure(message: string): Failure {
  return { class: "provider", code: "resume_identity_mismatch", retryable: false, message };
}

function resumeMismatch(message: string): ClaudeFailure {
  return new ClaudeFailure(resumeMismatchFailure(message));
}

// The parts of a transcript message inspectTurn() reads. The SDK types `message` as unknown.
type TranscriptBlock = { type?: unknown; text?: unknown };
function transcriptContent(message: SessionMessage): { blocks: TranscriptBlock[]; text: string | null } {
  const body = asRecord(message.message);
  const content = body?.content;
  if (typeof content === "string") return { blocks: [{ type: "text", text: content }], text: content };
  if (!Array.isArray(content)) return { blocks: [], text: null };
  const blocks = content.filter((block): block is TranscriptBlock => typeof block === "object" && block !== null);
  const texts = blocks.flatMap((block) => block.type === "text" && typeof block.text === "string" ? [block.text] : []);
  return { blocks, text: texts.length ? texts.join("\n") : null };
}

// Claude Code records a user interrupt as a plain user text message in the transcript.
const interruptMarker = /^\[Request interrupted by user/;

/**
 * What a Claude transcript says became of the turn that `commandId` started. Never guesses
 * "completed": it needs a final top-level assistant reply that Claude marked finished (end_turn or
 * stop_sequence). Steers in `steerIds` belong to the same turn and are followed past. A user
 * interrupt marker means a person stopped the turn on purpose: that is "unknown", never a reason
 * to nudge it on.
 */
export function inspectClaudeTranscript(
  messages: SessionMessage[], commandId: string, steerIds: ReadonlySet<string> = new Set(),
): TurnInspection {
  if (messages.length === 0) return { state: "unknown", detail: "no session transcript found" };
  const at = messages.findIndex((message) => message.type === "user" && message.uuid === commandId);
  if (at < 0) return { state: "not_found", detail: "the transcript has no user message with this command ID" };
  const nativeTurnId = commandId;
  // Subagent messages and system notices do not end the main turn.
  const segment: SessionMessage[] = [];
  for (const message of messages.slice(at + 1)) {
    if (message.parent_tool_use_id !== null || message.type === "system") continue;
    if (message.type === "user") {
      const { blocks, text } = transcriptContent(message);
      if (text !== null && interruptMarker.test(text.trim())) {
        return { state: "unknown", nativeTurnId, detail: "Claude recorded a user interrupt, so a person stopped the turn" };
      }
      const toolResult = blocks.some((block) => block.type === "tool_result");
      // A steer added to this turn is part of it: its reply is this turn's evidence too.
      const steer = typeof message.uuid === "string" && steerIds.has(message.uuid);
      // A later prompt starts another turn. This turn's evidence ends there.
      if (!toolResult && !steer) break;
    }
    segment.push(message);
  }
  const last = segment.at(-1);
  if (!last) return { state: "interrupted", nativeTurnId, detail: "Claude recorded the input but no reply" };
  if (last.type === "user") return { state: "interrupted", nativeTurnId, detail: "stopped after a tool result, before Claude replied" };
  const body = asRecord(last.message);
  const stop = body?.stop_reason;
  const { blocks } = transcriptContent(last);
  if (body?.model === "<synthetic>") return { state: "unknown", nativeTurnId, detail: "Claude's last reply is a synthetic error" };
  if (blocks.some((block) => block.type === "tool_use") || stop === "tool_use") {
    return { state: "interrupted", nativeTurnId, detail: "stopped mid-tool" };
  }
  if (stop === "max_tokens" || stop === "pause_turn" || stop === "refusal") {
    return { state: "interrupted", nativeTurnId, detail: `Claude's last reply stopped with ${stop}` };
  }
  if (stop === "end_turn" || stop === "stop_sequence") return { state: "completed", nativeTurnId };
  // Text with no stop reason is a reply that may have been cut off mid-stream: not proof it finished.
  if ((stop === null || stop === undefined) && blocks.some((block) => block.type === "text")) {
    return { state: "interrupted", nativeTurnId, detail: "Claude's last reply has no stop reason, so it may have been cut off" };
  }
  return { state: "unknown", nativeTurnId, detail: "Claude's last reply does not show whether the turn finished" };
}

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const effortValues = ["low", "medium", "high", "xhigh", "max"] as const;
const commandUuid = z.guid();
const settingsObject = z.record(z.string(), z.unknown());
const providerSettings = z.object({
  effective: settingsObject,
  sources: z.array(z.object({ source: z.string(), settings: settingsObject })),
});

function unverifiedSettings(): ClaudeFailure {
  return new ClaudeFailure({
    class: "provider", code: "claude_settings_unverified", retryable: false,
    message: "Claude did not report its settings. Could not verify that host state is outside writable roots.",
  });
}

type ActiveTurn = {
  id: string;
  // The original command ID plus every steer ID pushed into this turn.
  ids: Set<string>;
  // IDs a result frame has listed in user_message_uuids.
  covered: Set<string>;
  // Steers known not to run: dropped before the SDK took them, or cancelled by the SDK.
  cancelled: Set<string>;
  // Steers cancelAsyncMessage was already tried on.
  tried: Set<string>;
  // A terminal status waiting for a result to cover input that could not be cancelled.
  held?: { status: "failed" | "interrupted"; failure?: Failure };
  // Bounds how long an interrupt or terminal result may wait for steers to settle. Owned by the turn:
  // started once, when a steer needs settlement, and cleared only when none does. Expiry closes the
  // session.
  drain?: NodeJS.Timeout;
  // A success result that was not final because steers were outstanding. Revisited when a
  // cancellation reply settles the last of them.
  deferred?: Extract<SDKMessage, { type: "result" }>;
  // The first result that reported fast mode as not on. Carried to the result that ends the turn.
  downgrade?: { state: string | undefined; reason: string | undefined };
  // Interrupt state belongs to the turn. Set when an interrupt starts. Once any SDK interrupt for the
  // turn succeeds it stays set until the turn ends. A rejected attempt clears it only when none has
  // succeeded and none is still pending.
  interrupted: boolean;
  interruptSucceeded: boolean;
  interruptsPending: number;
  // The latest interrupt operation. Joined while `settling` or a steer still needs a result.
  interrupting?: Promise<void>;
  // True from the start of an interrupt that found steers to settle until its cancellations finish.
  settling: boolean;
  error?: string;
  // Text of the top-level assistant frame that carried `error`. Read for a reset time or a size refusal.
  errorText?: string;
  rejectedResetAt?: number;
  model?: string;
  // Why fast mode degraded during this turn, when a notification said so.
  speedFallback?: string;
  // Every per-response usage.speed seen this turn.
  usageSpeeds: Set<string>;
  // Set once a frame proved Claude received the turn's own input.
  confirmed?: boolean;
};

// The SDK has no typed fast-mode fallback frame. The CLI reports it as a generic text notification.
// Only fallback, downgrade, cooldown, or credit notices count. "Fast mode is on" is informational.
const fastNotice = new RegExp(
  "(?=.*\\bfast[\\s_-]*mode\\b)(?=.*(?:fallback|fell back|falling back|downgrad|standard|cooldown|cool-down|disabled|unavailable|rate[\\s_-]*limit|credit|extra[\\s_-]*usage|exhaust|turned off|no longer))",
  "is",
);

// Recovery notices ("Fast limit reset · now using fast mode") are not downgrades.
const fastRecoveryKey = /cooldown[\s_-]*expired|resumed|re-?enabled/i;
const fastDowngradeKey = /^fast[\s_-]*mode[\s_-]*(?:cooldown|cool-down|disabled|fallback|paused|off|unavailable)$/i;
const fastRecoveryText = /\bcooldown[\s_-]*expired\b|\blimit\s+reset\b|\bnow\s+using\s+fast\b|\bresumed\b|\bre-?enabled\b/i;

function isFastDowngradeNotice(frame: { key: string; text: string }): boolean {
  if (fastRecoveryKey.test(frame.key)) return false;
  if (fastDowngradeKey.test(frame.key)) return true;
  if (fastRecoveryText.test(frame.text)) return false;
  return fastNotice.test(frame.key) || fastNotice.test(frame.text);
}

function speedFailure(failure: Failure): ClaudeFailure {
  return new ClaudeFailure(failure);
}

function disabledReasonMessage(reason: string): { message: string; retryable: boolean } {
  switch (reason) {
    case "extra_usage_disabled": return { message: "Claude fast mode needs extra usage enabled on this plan.", retryable: false };
    case "free": return { message: "Claude fast mode is not available on this plan.", retryable: false };
    case "pending": return { message: "Claude fast mode: the organization or account check is still pending. Try again shortly.", retryable: true };
    case "model_not_allowed": return { message: "Claude fast mode is not offered for this model.", retryable: false };
    case "network_error": return { message: "Claude fast mode could not be checked (network_error).", retryable: true };
    default: return { message: `Claude fast mode is unavailable (${reason}).`, retryable: false };
  }
}

/**
 * A private, stable digest of the signed-in Claude account, so a resumed or woken host can tell
 * whether the account changed without storing who it is. Null when Claude reports too little.
 */
export function claudeAccountFingerprint(account: AccountInfo): string | null {
  const { email, organization, subscriptionType, apiProvider } = account;
  if (!email && !(organization && subscriptionType)) return null;
  return createHash("sha256")
    .update(JSON.stringify(["claude", email ?? null, organization ?? null, subscriptionType ?? null, apiProvider ?? null]))
    .digest("hex");
}

function sentIds(frame: { user_message_uuids?: string[]; user_message_uuid?: string }): string[] {
  return frame.user_message_uuids ?? (frame.user_message_uuid ? [frame.user_message_uuid] : []);
}

const cancelled: PermissionResult = { behavior: "deny", message: "cancelled", interrupt: true };

function questionsFor(input: Record<string, unknown>): NonNullable<RequestDraft["questions"]> | null {
  if (!Array.isArray(input.questions) || input.questions.length === 0) return null;
  const questions: NonNullable<RequestDraft["questions"]> = [];
  const texts = new Set<string>();
  for (const entry of input.questions) {
    const text: unknown = entry?.question;
    if (typeof text !== "string" || text.length === 0 || texts.has(text)) return null;
    texts.add(text);
    const options = Array.isArray(entry.options)
      ? entry.options.flatMap((option: { label?: unknown } | null) => typeof option?.label === "string" ? [option.label] : [])
      : [];
    questions.push({ id: `q${questions.length + 1}`, text, options, secret: false });
  }
  return questions;
}

function redactedUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") return url.origin + url.pathname;
  } catch {
    // An invalid or non-web URL can contain arbitrary input.
  }
  return "[URL omitted]";
}

function approvalText(value: string): string {
  return safeText(value.replace(/https?:\/\/[^\s"'<>]+/gi, redactedUrl))
    .replace(/\s+/g, " ").trim().slice(0, 500);
}

export class ClaudeSession implements ProviderSession {
  readonly capabilities: Capabilities = { approvals: true, questions: true, interrupt: true, modelList: "advisory" };
  private readonly spec: HostSpec;
  private readonly hooks: SessionHooks;
  private readonly deps: ClaudeSessionOptions;
  // The host starts a turn only when none is active, so one slot is enough.
  private active?: ActiveTurn;
  // The last user-message UUID a non-result frame carried. Cleared when the turn ends.
  private echoed?: string;
  private readonly tools = new Map<string, ClaudeToolMeta>();
  private readonly prompts: SDKUserMessage[] = [];
  // UUIDs promptStream has already handed to the SDK.
  private readonly yielded = new Set<string>();
  private readonly abort = new AbortController();
  private readonly streamFailure = Promise.withResolvers<Failure>();
  private wakePrompt?: () => void;
  private query?: ReturnType<ClaudeQuery>;
  private opening = false;
  private ready = false;
  private closed = false;
  private closing?: Promise<void>;
  private failure?: Failure;
  private group?: GroupIdentity;
  private exit = { code: null as number | null, signal: null as string | null };
  private effective: Record<string, unknown> = {};
  private fast = false;
  // A known speed refusal. Later turns are refused without sending a prompt.
  private speedRefused?: Failure;
  // The session ID and model system/init last reported.
  private identified?: string;
  private initModel?: string;
  // The session ID passed to the SDK: picked fresh, or the one being resumed.
  private sessionId?: string;
  // Approval or question requests waiting on the host.
  private pendingRequests = 0;

  constructor(spec: HostSpec, hooks: SessionHooks, deps: ClaudeSessionOptions = {}) {
    this.spec = spec;
    this.hooks = hooks;
    this.deps = deps;
  }

  async open() {
    if (this.opening || this.closed) throw new Error("Claude session cannot be opened twice.");
    this.opening = true;
    const { workdir, jobDir, command, configDirEnv, model, effort } = this.spec;
    const requestedSpeed = this.spec.speed ?? null;
    const sdkEffort = effortValues.find((value) => value === effort);
    if (effort !== null && sdkEffort === undefined) {
      throw new ClaudeFailure({
        class: "provider", code: "invalid_effort", retryable: false,
        message: `Claude effort must be one of ${effortValues.join(", ")}.`,
      });
    }
    if (requestedSpeed !== null && requestedSpeed !== "fast") {
      throw new ClaudeFailure({
        class: "provider", code: "invalid_speed", retryable: false,
        message: "Claude speed must be fast (Claude offers fast mode only).",
      });
    }
    this.fast = requestedSpeed === "fast";
    let sdkQuery: ClaudeQuery;
    try {
      sdkQuery = this.deps.query ?? await (this.deps.loadQuery
        ? this.deps.loadQuery()
        : import("@anthropic-ai/claude-agent-sdk").then((sdk) => sdk.query));
    } catch {
      throw new ClaudeFailure(missingClaudeSdk(root));
    }
    const permissionMode = this.spec.approvals === "ask" ? "default" : "auto";
    const settingSources: NonNullable<Options["settingSources"]> = ["user", "project", "local"];
    const additionalDirectories = [jobDir];
    const env = claudeEnvironment(configDirEnv);
    this.effective = { permissionMode, settingSources, additionalDirectories,
      ...(model !== null ? { model } : {}), ...(sdkEffort ? { effort: sdkEffort } : {}),
      ...(this.fast ? { fastMode: true } : {}) };

    // A resumed host continues the earlier session. A fresh one picks its session ID up front so it
    // is known before Claude reports it. The SDK refuses sessionId together with resume.
    const resume = this.spec.resume;
    const sessionId = resume ? resume.nativeSessionId : randomUUID();
    this.sessionId = sessionId;
    // A resumed session runs on exactly the model the interrupted one last ran on. Claude emits
    // system/init (its model and session ID) only once the first prompt is sent, so open() can't
    // wait for it: the model is pinned in the options instead, and system/init is checked whenever
    // it arrives.
    const pinnedModel = resume?.expectedEffectiveModel ?? null;
    const runModel = pinnedModel ?? model;
    try {
      if (this.closed) throw new Error("Claude session closed during launch.");
      this.query = sdkQuery({
        prompt: this.promptStream(),
        options: {
          cwd: workdir, additionalDirectories, pathToClaudeCodeExecutable: command,
          env, permissionMode, settingSources, ...(resume ? { resume: resume.nativeSessionId } : { sessionId }),
          abortController: this.abort, includePartialMessages: true,
          ...(runModel !== null ? { model: runModel } : {}), ...(sdkEffort ? { effort: sdkEffort } : {}),
          ...(this.fast ? { settings: { fastMode: true } } : {}),
          canUseTool: this.canUseTool,
          spawnClaudeCodeProcess: (options) => this.spawnClaude(options),
        },
      });
      void this.consume(this.query);
      const failed = this.streamFailure.promise.then((failure) => { throw new ClaudeFailure(failure); });
      const account = await Promise.race([this.query.accountInfo(), failed]);
      const refusal = checkClaudeAccount(account);
      if (refusal) throw new ClaudeFailure(refusal);
      await this.verifyLoadedSettings(this.query, failed, env);
      let resolvedModel: string | null = null;
      let models: Awaited<ReturnType<typeof this.query.supportedModels>> | undefined;
      let match: NonNullable<typeof models>[number] | undefined;
      if (model !== null) {
        // supportedModels() is advisory. The provider gets the requested model even on a miss.
        models = await Promise.race([this.query.supportedModels(), failed]);
        match = models.find((entry) => entry.value === model || entry.resolvedModel === model);
        if (match) resolvedModel = match.resolvedModel ?? match.value;
        else this.hooks.emit({ type: "notice", text: `Claude's advisory model list omits ${model}.` });
      }
      if (this.fast) await this.verifyFastMode(this.query, failed, model, resolvedModel, match);
      const accountFingerprint = claudeAccountFingerprint(account);
      if (resume) this.verifyResumeIdentity(resume, accountFingerprint);
      if (this.failure || this.closed) {
        throw new ClaudeFailure(this.failure ?? classifyClaudeFailure({ transport: true }));
      }
      this.ready = true;
      return {
        model: resolvedModel, account: account.subscriptionType ?? null, effective: this.effective,
        ...(this.fast ? { speed: "fast" } : {}),
        nativeSessionId: this.identified ?? sessionId,
        accountFingerprint,
        // Only Claude's own system/init says which model runs. The requested alias and the
        // advisory model list are not proof, so without system/init the model stays unknown. A
        // resumed session was started with the exact model ID pinned, and its system/init is
        // checked against that ID when it arrives.
        effectiveModel: this.initModel ?? pinnedModel ?? null,
      };
    } catch (error) {
      await this.close().catch(() => {});
      if (error instanceof ClaudeFailure) throw error;
      throw new ClaudeFailure(this.failure ?? classifyClaudeFailure({ transport: true }), { cause: error });
    }
  }

  async startTurn(_turn: number, text: string, commandId: string) {
    if (!this.ready) throw new ClaudeFailure(this.failure ?? classifyClaudeFailure({ transport: true }));
    if (!commandUuid.safeParse(commandId).success) {
      throw new ClaudeFailure({
        class: "provider", message: "Claude requires a UUID command ID.", code: "invalid_command_id", retryable: false,
      });
    }
    if (this.active) throw new Error("Claude turn is already active.");
    if (this.fast && this.speedRefused) throw new ClaudeFailure(this.speedRefused);
    this.active = {
      id: commandId, ids: new Set([commandId]), covered: new Set(), cancelled: new Set(), tried: new Set(),
      interrupted: false, interruptSucceeded: false, interruptsPending: 0, settling: false, usageSpeeds: new Set(),
    };
    this.prompts.push({ type: "user", uuid: commandId as UUID, parent_tool_use_id: null, message: { role: "user", content: text } });
    this.wakePrompt?.();
    // Receipt is confirmed later, by a frame that echoes commandId.
    return { nativeTurnId: commandId, effective: this.effective, confirmed: false };
  }

  // Adds text to the running turn. Resolves once the message is queued for the SDK. The turn then
  // cannot end until a result covers the ID or the steer is cancelled, so input never leaks into a
  // later turn.
  async steer(nativeTurnId: string, text: string, commandId: string): Promise<void> {
    const turn = this.active;
    if (!this.ready || !turn || turn.id !== nativeTurnId) throw new SteerRefused("Claude turn is not running.");
    if (turn.interrupted || turn.held) throw new SteerRefused("Claude turn is being interrupted.");
    if (!commandUuid.safeParse(commandId).success || turn.ids.has(commandId)) {
      throw new SteerRefused("Claude requires a new UUID command ID.");
    }
    turn.ids.add(commandId);
    this.prompts.push({
      type: "user", uuid: commandId as UUID, parent_tool_use_id: null,
      message: { role: "user", content: text }, priority: "next",
    });
    this.wakePrompt?.();
  }

  // IDs of the turn that no result has covered and no cancellation has removed. A turn that is
  // ending with an interrupted or failed status only waits on its steers, not on the original prompt.
  private outstanding(turn: ActiveTurn, steersOnly = false): string[] {
    return [...turn.ids].filter((id) => !(steersOnly && id === turn.id) && !turn.covered.has(id) && !turn.cancelled.has(id));
  }

  // Removes steers the SDK has not pulled yet from the local queue. They never run.
  private dropUnyielded(turn: ActiveTurn): void {
    for (const id of turn.ids) {
      if (id === turn.id || turn.covered.has(id) || turn.cancelled.has(id) || this.yielded.has(id)) continue;
      const at = this.prompts.findIndex((prompt) => prompt.uuid === id);
      if (at >= 0) this.prompts.splice(at, 1);
      turn.cancelled.add(id);
    }
  }

  // Asks the SDK to drop steers it already took. A missing method, false, or an error leaves the
  // steer outstanding.
  private async cancelYielded(turn: ActiveTurn): Promise<void> {
    const ids = this.outstanding(turn, true).filter((id) => !turn.tried.has(id));
    for (const id of ids) turn.tried.add(id);
    await Promise.all(ids.map(async (id) => {
      try {
        if (await this.query?.cancelAsyncMessage?.(id) === true) turn.cancelled.add(id);
      } catch {
        // Not cancelled.
      }
      this.settle(turn);
    }));
  }

  // The drain deadline only bounds steers that need a result, so it ends when none does.
  private releaseDrain(turn: ActiveTurn): void {
    if (turn.drain && this.outstanding(turn, true).length === 0) {
      clearTimeout(turn.drain);
      delete turn.drain;
    }
  }

  // Revisits a turn when its last outstanding steer may have settled: a cancel reply arrived or a
  // queued steer was dropped.
  private settle(turn: ActiveTurn): void {
    if (this.active !== turn || this.outstanding(turn, true).length > 0) return;
    this.releaseDrain(turn);
    if (turn.held) {
      this.releaseHeld(turn);
    } else if (turn.deferred && this.outstanding(turn).length === 0) {
      const frame = turn.deferred;
      delete turn.deferred;
      this.receiveResult(frame);
    }
  }

  private startDrain(turn: ActiveTurn): void {
    turn.drain ??= setTimeout(() => {
      if (this.active !== turn) return;
      this.failStream({
        class: "provider", code: "claude_steer_uncancelled", retryable: false,
        message: "Claude could not cancel input added by rex-pack send; closed the session",
      });
      void this.close();
    }, this.deps.drainMs ?? DRAIN_MS);
  }

  // Ends the turn with an interrupted or failed status once none of its input can still run.
  private endTurn(turn: ActiveTurn, status: "failed" | "interrupted", failure?: Failure): void {
    this.dropUnyielded(turn);
    if (this.outstanding(turn, true).length === 0) {
      this.finishTurn(status, failure);
      return;
    }
    this.startDrain(turn);
    turn.held = { status, ...(failure ? { failure } : {}) };
    void this.cancelYielded(turn).then(() => this.releaseHeld(turn));
  }

  private releaseHeld(turn: ActiveTurn): void {
    const held = turn.held;
    if (this.active !== turn || !held || this.outstanding(turn, true).length > 0) return;
    this.finishTurn(held.status, held.failure);
  }

  private async verifyFastMode(
    query: ReturnType<ClaudeQuery>, failed: Promise<never>, model: string | null,
    resolvedModel: string | null, match: { supportsFastMode?: boolean } | undefined,
  ): Promise<void> {
    if (!query.initializationResult) {
      throw speedFailure({
        class: "model_unavailable", code: "speed_unavailable", retryable: false,
        message: "Claude could not confirm fast mode: the SDK does not report initialization state.",
      });
    }
    const init = await Promise.race([query.initializationResult(), failed]);
    const state = init.fast_mode_state;
    if (state === "on") return;
    const reason = init.fast_mode_disabled_reason;
    let message: string;
    let retryable = false;
    if (reason !== undefined) {
      ({ message, retryable } = disabledReasonMessage(reason));
    } else if (state === "cooldown") {
      message = "Claude fast mode is cooling down after a rate limit. Try again later.";
      retryable = true;
    } else if (match !== undefined || model === null) {
      const known = match?.supportsFastMode === true;
      const name = resolvedModel ?? model;
      if (model !== null && !known) message = `Claude model ${name} does not offer fast mode.`;
      else message = `Claude fast mode is not on (fast_mode_state: ${state ?? "missing"})${model === null ? " for the configured default model" : ""}.`;
    } else {
      message = `Claude model ${model} does not offer fast mode (not in the advisory model list; fast_mode_state: ${state ?? "missing"}).`;
    }
    throw speedFailure({ class: "model_unavailable", code: "speed_unavailable", retryable, message });
  }

  private async verifyLoadedSettings(
    query: ReturnType<ClaudeQuery>, failed: Promise<never>, env: NodeJS.ProcessEnv,
  ): Promise<void> {
    if (!query.getSettings) {
      if (this.deps.query || this.deps.loadQuery) return;
      throw unverifiedSettings();
    }
    // The child can load remote managed policy unavailable on disk before spawn.
    const settings = query.getSettings().catch(() => { throw unverifiedSettings(); });
    const loaded = providerSettings.safeParse(await Promise.race([settings, failed]));
    if (!loaded.success) throw unverifiedSettings();
    const { workdir } = this.spec;
    const sources = loaded.data.sources.length ? loaded.data.sources : [
      { source: "effective settings", settings: loaded.data.effective },
    ];
    const files = sources.map(({ source, settings }) => ({
      path: source,
      base: source === "userSettings" ? claudeSettingsHome(workdir, env) : workdir,
      text: JSON.stringify(settings),
    }));
    const unsafe = checkClaudeWritableSettings(this.spec, claudeHome(env), files);
    if (unsafe) throw new ClaudeFailure(unsafe);
  }

  // While an interrupt is still settling steers (queued ones dropped, cancel pending) or a steer still
  // needs a result (cancel returned false or is missing), a repeated interrupt joins the in-flight
  // operation. It cannot skip the cancellation in progress or race its own SDK call against it.
  // Otherwise each Ctrl+C sends a fresh SDK interrupt, so one that timed out can be retried.
  interrupt(): Promise<void> {
    const turn = this.active;
    if (!this.ready || !turn) return Promise.resolve();
    if (turn.interrupting && (turn.settling || this.outstanding(turn, true).length > 0)) return turn.interrupting;
    const operation = this.runInterrupt(turn).finally(() => {
      if (turn.interrupting === operation) delete turn.interrupting;
    });
    turn.interrupting = operation;
    return operation;
  }

  private async runInterrupt(turn: ActiveTurn): Promise<void> {
    turn.interrupted = true;
    turn.interruptsPending++;
    turn.settling = this.outstanding(turn, true).length > 0;
    const query = this.query;
    try {
      // Queued steers survive a plain interrupt, so cancel them first.
      this.dropUnyielded(turn);
      this.settle(turn);
      if (this.active !== turn) return;
      if (this.outstanding(turn, true).length > 0) this.startDrain(turn);
      await this.cancelYielded(turn);
      turn.settling = false;
      // The cancel reply can arrive after the turn ended and another began. Interrupt is session-wide.
      if (this.active !== turn || this.query !== query) return;
      await query?.interrupt();
      turn.interruptSucceeded = true;
    } finally {
      turn.settling = false;
      turn.interruptsPending--;
      // A failed attempt undoes only its own claim. The drain is never touched here.
      if (!turn.interruptSucceeded && turn.interruptsPending === 0) turn.interrupted = false;
    }
  }

  close(): Promise<void> {
    return this.closing ??= this.shutdown();
  }

  // False before open() succeeds and for good once the stream failed or close began.
  isUsable(): boolean {
    return this.ready && !this.closed && !this.failure;
  }

  // Reports what this session knows about a silent turn. Never sends input.
  async probeTurn(nativeTurnId: string): Promise<TurnProbeResult> {
    if (!this.isUsable() || this.exit.code !== null || this.exit.signal !== null) {
      return {
        state: "failed", detail: "Claude SDK process or stream is no longer running",
        failure: this.failure ?? classifyClaudeFailure({ transport: true }),
      };
    }
    const turn = this.active;
    if (!turn || turn.id !== nativeTurnId) {
      return { state: "unknown", detail: "Claude has no running turn with this ID" };
    }
    if (this.pendingRequests > 0) {
      return { state: "blocked", detail: "Claude is waiting for an approval or an answer" };
    }
    if (this.tools.size > 0) {
      return { state: "active", detail: `Claude is running ${this.tools.size === 1 ? "a tool" : `${this.tools.size} tools`}` };
    }
    // A live process with no tool running may be thinking or may be stuck. The SDK cannot tell which.
    return { state: "unknown", detail: "Claude process is running, but no tool is in progress" };
  }

  // A resumed session must run as the account the earlier host recorded, checked before open()
  // reports readiness. Its session ID and model are checked against system/init: now if it has
  // already arrived, else when it does (see receive), which refuses the session on a mismatch.
  private verifyResumeIdentity(resume: NonNullable<HostSpec["resume"]>, accountFingerprint: string | null): void {
    const expectedAccount = resume.expectedAccountFingerprint ?? null;
    if (expectedAccount !== null && accountFingerprint !== expectedAccount) {
      throw resumeMismatch(accountFingerprint === null
        ? "Claude did not report enough account detail to confirm the resumed session's account."
        : "Claude is signed in to a different account than the session being resumed.");
    }
    if (this.identified !== undefined) {
      const mismatch = this.resumeInitMismatch(this.identified, this.initModel);
      if (mismatch) throw new ClaudeFailure(mismatch);
    }
  }

  // Why a resumed session's system/init contradicts the session being resumed, or undefined.
  private resumeInitMismatch(sessionId: string, model: string | undefined): Failure | undefined {
    const resume = this.spec.resume;
    if (!resume) return undefined;
    if (sessionId !== resume.nativeSessionId) {
      return resumeMismatchFailure(`Claude opened session ${sessionId}, not the session ${resume.nativeSessionId} being resumed.`);
    }
    const expectedModel = resume.expectedEffectiveModel ?? null;
    if (expectedModel !== null && model !== undefined && model !== expectedModel) {
      return resumeMismatchFailure(`Claude now runs model ${model}, not ${expectedModel} as the session being resumed did.`);
    }
    return undefined;
  }

  // Reads the session transcript to learn what became of the turn commandId started. Never sends
  // input. An empty transcript is "unknown", never a reason to replay.
  async inspectTurn(_nativeTurnId: string | null, commandId: string, steerIds?: readonly string[]): Promise<TurnInspection> {
    const sessionId = this.spec.resume?.nativeSessionId ?? this.identified ?? this.sessionId;
    if (!sessionId) return { state: "unknown", detail: "Claude session ID is not known" };
    let messages: SessionMessage[];
    try {
      const read = this.deps.getSessionMessages
        ?? await import("@anthropic-ai/claude-agent-sdk").then((sdk) => sdk.getSessionMessages);
      if (!read) return { state: "unknown", detail: "this Claude SDK cannot read session transcripts" };
      messages = await read(sessionId, { dir: this.spec.workdir });
    } catch {
      return { state: "unknown", detail: "could not read the Claude session transcript" };
    }
    return inspectClaudeTranscript(messages, commandId, new Set(steerIds ?? []));
  }

  // Re-reads the signed-in account and the model system/init last reported.
  async verifyIdentity(): Promise<{ accountFingerprint: string | null; effectiveModel: string | null }> {
    if (!this.query || !this.isUsable()) {
      throw new ClaudeFailure(this.failure ?? classifyClaudeFailure({ transport: true }));
    }
    const failed = this.streamFailure.promise.then((failure) => { throw new ClaudeFailure(failure); });
    const account = await Promise.race([this.query.accountInfo(), failed]);
    return { accountFingerprint: claudeAccountFingerprint(account), effectiveModel: this.initModel ?? null };
  }

  private async shutdown(): Promise<void> {
    this.closed = true;
    if (this.active?.drain) clearTimeout(this.active.drain);
    this.streamFailure.resolve(classifyClaudeFailure({ transport: true }));
    this.ready = false;
    this.prompts.length = 0;
    this.wakePrompt?.();
    this.abort.abort();
    try {
      this.query?.close();
    } finally {
      if (this.group) await reapGroup(this.group, 1750, true);
    }
  }

  private async *promptStream(): AsyncIterable<SDKUserMessage> {
    // Only startTurn can enqueue, and only a successful open enables startTurn.
    while (!this.closed && !this.failure) {
      const next = this.prompts.shift();
      if (next) {
        this.yielded.add(next.uuid!);
        yield next;
      }
      else {
        await new Promise<void>((resolve) => { this.wakePrompt = resolve; });
        delete this.wakePrompt;
      }
    }
  }

  private spawnClaude(options: SpawnOptions): SpawnedProcess {
    if (this.closed || this.group) throw new Error("Claude subprocess cannot be started.");
    const cwd = options.cwd ?? this.spec.workdir;
    try {
      assertClaudeWritableSettings(this.spec, cwd, options.env);
    } catch (error) {
      if (error instanceof ClaudeFailure) this.failStream(error);
      throw error;
    }
    const child = spawn(options.command, options.args, {
      cwd, env: options.env, signal: options.signal, detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    // Drain stderr without exposing settings or secrets in structured events.
    child.stderr.resume();
    child.on("exit", (code, signal) => { this.exit = { code, signal }; });
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (!this.closed) this.failStream(classifyClaudeFailure({ transport: true, ...(error.code ? { code: error.code } : {}) }));
    });
    if (child.pid !== undefined) {
      let identity: ReturnType<typeof processInfo>;
      try {
        identity = processInfo(child.pid);
      } catch (error) {
        child.kill("SIGTERM");
        throw error;
      }
      if (!identity || identity.pgid !== child.pid) {
        child.kill("SIGTERM");
        throw new Error("Could not verify Claude's detached process group.");
      }
      this.group = { pid: child.pid, ...identity };
      this.hooks.emit({ type: "spawned", ...this.group });
    }
    return child;
  }

  private canUseTool: CanUseTool = async (tool, input, options) => {
    const turn = this.active;
    if (options.signal.aborted || !this.ready || !turn) return cancelled;
    const question = tool === "AskUserQuestion";
    const questions = question ? questionsFor(input) : null;
    if (question && !questions) return { behavior: "deny", message: "Claude sent invalid questions." };
    const target = input.file_path;
    const nativeId = options.requestId ?? options.toolUseID;
    const nativeTurnId = turn.id;
    if (!options.matchedAskRule && allowsClaudeReportWrite(this.spec.jobDir, tool, target)
      && logReportWrite(this.spec.jobDir, target)) {
      this.hooks.policyDecision({
        outcome: "approve", method: tool, nativeId, nativeTurnId,
      });
      this.hooks.emit({ type: "notice", text: `Approved report write by policy: ${JSON.stringify(target)}` });
      return { behavior: "allow", updatedInput: input };
    }
    const command = tool === "Bash" && typeof input.command === "string" ? input.command : undefined;
    const fileTool = tool === "Write" || tool === "Edit" || tool === "MultiEdit" || tool === "NotebookEdit";
    const path = typeof target === "string" ? target
      : typeof input.notebook_path === "string" ? input.notebook_path
      : (tool === "Glob" || tool === "Grep") && typeof input.path === "string" ? input.path : options.blockedPath;
    const label = approvalText(options.title ?? options.displayName ?? tool);
    const url = tool === "WebFetch" && typeof input.url === "string" ? redactedUrl(input.url) : undefined;
    const title = url && !label.includes(url) ? approvalText(`${label} — ${url}`) : label;
    const reasons = [...new Set([options.description, options.decisionReason]
      .flatMap((value) => value ? [approvalText(value)] : []).filter(Boolean))];
    const draft: RequestDraft = {
      nativeTurnId, nativeId, method: tool, blocking: true,
      kind: question ? "question" : tool === "Bash" ? "command" : fileTool ? "file_change" : "permission",
      title,
      ...(!question ? { scope: "call" as const } : {}),
      ...(command !== undefined ? { command, cwd: this.spec.workdir } : {}),
      ...(path !== undefined ? { paths: [path] } : {}),
      ...(reasons.length ? { reason: reasons.join("\n") } : {}),
      ...(questions ? { questions } : {}),
    };
    const withdraw = () => this.hooks.emit({ type: "request.withdrawn", nativeId });
    options.signal.addEventListener("abort", withdraw, { once: true });
    this.pendingRequests++;
    try {
      const decision = await this.hooks.request(draft, options.signal);
      if (options.signal.aborted || decision.kind === "cancel") return cancelled;
      if (decision.kind === "deny") return { behavior: "deny", message: decision.message ?? "Denied." };
      if (decision.kind === "approve" && !question) return { behavior: "allow", updatedInput: input };
      if (decision.kind === "answer" && questions) {
        const answers = Object.entries(decision.answers);
        const texts = new Map(questions.map(({ id, text }) => [id, text]));
        if (answers.length && answers.every(([id, text]) => texts.has(id) && typeof text === "string")) {
          const nativeAnswers = Object.fromEntries(answers.map(([id, text]) => [texts.get(id)!, text]));
          return { behavior: "allow", updatedInput: { questions: input.questions, answers: nativeAnswers } };
        }
      }
      return { behavior: "deny", message: "Decision does not match the Claude request." };
    } catch {
      return cancelled;
    } finally {
      this.pendingRequests--;
      options.signal.removeEventListener("abort", withdraw);
    }
  };

  private async consume(query: ReturnType<ClaudeQuery>): Promise<void> {
    try {
      for await (const frame of query) {
        if (this.closed || this.failure) return;
        this.receive(frame);
      }
      if (!this.closed) this.failStream(classifyClaudeFailure({ transport: true }), true);
    } catch {
      if (!this.closed) this.failStream(classifyClaudeFailure({ transport: true }), true);
    }
  }

  // `crashed`: the SDK stream itself ended or broke (Claude went away), rather than rex-pack giving up
  // on the session for a reason of its own.
  private failStream(failure: Failure, crashed = false): void {
    if (this.failure) return;
    const wasReady = this.ready;
    this.failure = failure;
    this.streamFailure.resolve(failure);
    this.ready = false;
    this.prompts.length = 0;
    this.wakePrompt?.();
    if (crashed && wasReady && this.active) {
      // The stream broke mid-turn: Claude went away, the turn did not fail on its own. Report only
      // the exit, so the host records the turn as interrupted by the provider's exit and it can be
      // resumed, rather than a failed turn that nothing continues.
      this.finishTurn("interrupted", undefined, undefined, false);
    } else {
      this.finishTurn("failed", failure);
    }
    if (wasReady) this.hooks.emit({ type: "exited", ...this.exit, stderrTail: "" });
  }

  // A resumed session whose system/init names another session or model is refused at once: the turn
  // fails for good (nothing continues it by itself) and Claude is stopped.
  private refuseResumed(failure: Failure): void {
    if (this.failure) return;
    const wasReady = this.ready;
    this.failure = failure;
    this.streamFailure.resolve(failure);
    this.ready = false;
    this.prompts.length = 0;
    this.wakePrompt?.();
    this.finishTurn("failed", failure);
    this.abort.abort();
    if (wasReady) this.hooks.emit({ type: "exited", ...this.exit, stderrTail: "" });
  }

  private receive(frame: SDKMessage): void {
    // system/init carries the session ID Claude actually uses. Before readiness open() reports it;
    // after, it is announced.
    if (frame.type === "system" && frame.subtype === "init" && frame.session_id) {
      const model = typeof frame.model === "string" && frame.model ? frame.model : undefined;
      const changed = frame.session_id !== this.identified || (model !== undefined && model !== this.initModel);
      this.identified = frame.session_id;
      if (model !== undefined) this.initModel = model;
      if (changed && this.ready) {
        this.hooks.emit({
          type: "session.identified", nativeSessionId: frame.session_id, ...(model !== undefined ? { effectiveModel: model } : {}),
        });
      }
      const mismatch = this.resumeInitMismatch(frame.session_id, model);
      if (mismatch) {
        this.refuseResumed(mismatch);
        return;
      }
    }
    if (frame.type === "result") {
      this.receiveResult(frame);
      return;
    }
    if (this.fast && frame.type === "system" && frame.subtype === "notification" && !this.active
      && isFastDowngradeNotice(frame)) {
      const text = safeText(frame.text).replace(/\s+/g, " ").trim().slice(0, 200) || frame.key;
      this.speedRefused = {
        class: "model_unavailable", code: "speed_downgraded", retryable: false,
        message: `Claude fast mode was downgraded between turns: ${text}.`,
      };
    }
    const ids = ("user_message_uuids" in frame || "user_message_uuid" in frame) ? sentIds(frame) : [];
    const turn = this.active;
    if (ids.length) this.echoed = (turn && ids.find((id) => turn.ids.has(id))) ?? ids.at(-1)!;
    // A frame with no IDs belongs to the active turn unless an earlier frame echoed another turn's ID.
    if (!turn || (ids.length ? !ids.some((id) => turn.ids.has(id)) : this.echoed !== undefined && !turn.ids.has(this.echoed))) return;
    const nativeTurnId = turn.id;
    // Only a top-level reply that echoes the turn's own ID proves receipt. Synthetic error frames don't.
    if (ids.includes(turn.id)) {
      if (frame.type === "stream_event" && frame.parent_tool_use_id === null) this.confirm(turn, "stream_echo");
      else if (frame.type === "assistant" && frame.parent_tool_use_id === null && !frame.error
        && frame.message.model !== "<synthetic>") this.confirm(turn, "assistant_echo");
    }
    if (frame.type === "stream_event" && frame.event.type === "content_block_delta"
      && frame.event.delta.type === "text_delta") {
      this.hooks.emit({ type: "text.delta", nativeTurnId, text: frame.event.delta.text });
    }
    if (this.fast && frame.type === "system" && frame.subtype === "notification" && isFastDowngradeNotice(frame)) {
      const text = safeText(frame.text).replace(/\s+/g, " ").trim().slice(0, 200) || frame.key;
      turn.speedFallback ??= text;
      this.speedRefused ??= {
        class: "model_unavailable", code: "speed_downgraded", retryable: false,
        message: `Claude fast mode fallback reported: ${text}.`,
      };
    }
    if (frame.type === "rate_limit_event" && frame.rate_limit_info.status === "rejected") {
      const reset = frame.rate_limit_info.resetsAt;
      if (reset !== undefined) turn.rejectedResetAt = reset;
    }
    if (frame.type === "assistant") {
      if (frame.parent_tool_use_id === null) {
        if (frame.error) {
          turn.error = frame.error;
          const text = frame.message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
          if (text) turn.errorText = text;
        }
        this.emitModel(turn, frame.message.model);
        if (this.fast) {
          const speed = asRecord(frame.message.usage)?.speed;
          if (typeof speed === "string" && speed !== "") turn.usageSpeeds.add(speed);
        }
      }
      for (const block of frame.message.content) {
        if (block.type === "text") this.hooks.emit({ type: "message", nativeTurnId, text: block.text });
        if (block.type === "tool_use") {
          const meta = claudeToolMeta(block.name, block.input);
          this.tools.set(block.id, meta);
          this.hooks.emit({
            type: "tool", nativeTurnId, id: block.id, title: meta.title, status: "started",
            ...sanitizeToolOptionalFields({
              kind: meta.kind,
              summary: meta.summary,
              paths: meta.paths,
            }),
          });
        }
      }
    }
    if (frame.type === "user" && Array.isArray(frame.message.content)) {
      const singleResult = frame.message.content.filter((block) => block.type === "tool_result").length === 1;
      const frameToolResult = singleResult ? frame.tool_use_result : undefined;
      for (const block of frame.message.content) {
        if (block.type !== "tool_result") continue;
        const meta = this.tools.get(block.tool_use_id);
        if (meta === undefined) continue;
        this.tools.delete(block.tool_use_id);
        const extras = claudeToolCompletion(meta, block, frameToolResult);
        this.hooks.emit({
          type: "tool", nativeTurnId, id: block.tool_use_id, title: meta.title,
          status: block.is_error ? "failed" : "completed",
          ...sanitizeToolOptionalFields({
            kind: meta.kind,
            summary: meta.summary,
            paths: meta.paths,
            ...extras,
          }),
        });
      }
    }
  }

  private confirm(turn: ActiveTurn, evidence: TurnConfirmationEvidence): void {
    if (turn.confirmed) return;
    turn.confirmed = true;
    this.hooks.emit({ type: "turn.confirmed", nativeTurnId: turn.id, evidence });
  }

  private emitModel(turn: ActiveTurn, model: string): void {
    if (model && model !== "<synthetic>" && model !== turn.model) {
      turn.model = model;
      this.hooks.emit({ type: "model", nativeTurnId: turn.id, model });
    }
  }

  private receiveResult(frame: Extract<SDKMessage, { type: "result" }>): void {
    const turn = this.active;
    const hasEcho = frame.user_message_uuids !== undefined || frame.user_message_uuid !== undefined;
    const echoedIds = sentIds(frame);
    // An echoed result for another turn is unrelated or a replay.
    if (!turn || (hasEcho && !echoedIds.some((id) => turn.ids.has(id)))) return;
    // Only a result can cover an ID. A replay of the original ID covers that ID alone.
    for (const id of echoedIds) if (turn.ids.has(id)) turn.covered.add(id);
    // A delivery failure can echo the queued ID too; only a clean success confirms receipt.
    if (echoedIds.includes(turn.id) && !frame.is_error && frame.subtype === "success") this.confirm(turn, "result_echo");
    this.releaseDrain(turn);
    const rateReset = turn.rejectedResetAt;
    const code = turn.error ?? (frame.subtype !== "success" ? frame.startup_failure_reason : undefined);
    const status = "api_error_status" in frame && typeof frame.api_error_status === "number" ? frame.api_error_status : undefined;
    const interrupted = frame.terminal_reason === "aborted_streaming" || frame.terminal_reason === "aborted_tools"
      || (turn.interrupted && hasEcho && frame.is_error && code === undefined && status === undefined);
    if (this.fast && ((frame.fast_mode_state !== undefined && frame.fast_mode_state !== "on")
      || frame.fast_mode_disabled_reason)) {
      const st = frame.fast_mode_state;
      const rs = frame.fast_mode_disabled_reason;
      turn.downgrade ??= { state: st, reason: rs };
      this.speedRefused = {
        class: "model_unavailable", code: "speed_downgraded",
        retryable: st === "cooldown" || rs === "pending" || rs === "network_error",
        message: `Claude fast mode is not available: fast_mode_state ${st ?? "unknown"}${rs ? `: ${rs}` : ""}.`,
      };
    }
    if (turn.held) {
      // A terminal status is already waiting. This result may cover the input it was waiting for.
      this.releaseHeld(turn);
    } else if (hasEcho && interrupted) {
      this.endTurn(turn, "interrupted");
    } else if (!hasEcho || frame.is_error || frame.subtype !== "success") {
      // Older or partial frames can omit these fields.
      const resultText: unknown[] = frame.subtype === "success" ? [frame.result]
        : Array.isArray(frame.errors) ? frame.errors : [];
      const text = [turn.errorText, ...resultText]
        .filter((part): part is string => typeof part === "string" && part !== "").join("\n");
      const failure = classifyClaudeFailure({
        ...(code !== undefined ? { code } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(rateReset !== undefined ? { rejectedResetAt: rateReset } : {}),
        ...(text ? { text } : {}),
      });
      // Without a structured reset, use one Claude's message names. Never guess.
      if (failure.class === "usage_limit" && failure.resetAt === undefined && text) {
        const resetAt = parseResetTime(text);
        if (resetAt !== null) failure.resetAt = resetAt;
      }
      this.endTurn(turn, "failed", failure);
    } else if (this.fast || this.outstanding(turn).length > 0) {
      const resultSpeed = asRecord(frame.usage)?.speed;
      if (this.fast && typeof resultSpeed === "string" && resultSpeed !== "") turn.usageSpeeds.add(resultSpeed);
      // Input added by a steer has not been answered yet. The turn stays open.
      if (this.outstanding(turn).length > 0) {
        turn.deferred = frame;
        return;
      }
      // Downgrade evidence from an earlier result of this host turn counts when the last one is clean.
      const own = (frame.fast_mode_state !== undefined && frame.fast_mode_state !== "on") || frame.fast_mode_disabled_reason;
      const { state, reason } = own || !turn.downgrade
        ? { state: frame.fast_mode_state, reason: frame.fast_mode_disabled_reason } : turn.downgrade;
      const nonFastUsages = [...turn.usageSpeeds].filter((s) => s !== "fast");
      const hasFastUsage = turn.usageSpeeds.has("fast");
      if (turn.speedFallback === undefined && state === "on" && reason === undefined && nonFastUsages.length === 0) {
        this.finishTurn("completed", undefined, { speed: "fast" });
      } else {
        const missing = state === undefined && reason === undefined && turn.speedFallback === undefined
          && nonFastUsages.length === 0;
        const reportedSpeed = turn.usageSpeeds.size === 1 && turn.usageSpeeds.has("standard") ? "standard" : null;
        const stateReason = reason
          ? (state !== undefined ? `${state}: ${reason}` : `unavailable: ${reason}`)
          : (state !== undefined && state !== "on" ? state : undefined);
        let speedNote: string;
        if (missing) speedNote = "fast_mode_state missing on result";
        else if (hasFastUsage && nonFastUsages.length > 0) {
          speedNote = [`mixed response speeds (${[...turn.usageSpeeds].join(", ")})`,
            stateReason ? `fast mode ${stateReason}` : undefined, turn.speedFallback]
            .filter((x) => x !== undefined).join("; ");
        } else if (reportedSpeed === "standard") {
          speedNote = `fast mode fell back to standard speed (${stateReason ?? turn.speedFallback ?? "usage speed standard"})`;
        } else if (nonFastUsages.length > 0) {
          speedNote = `unexpected response speed (${nonFastUsages.join(", ")})${stateReason ? `; fast mode ${stateReason}` : ""}`;
        } else if (stateReason) speedNote = `fast mode ${stateReason}`;
        else speedNote = `fast mode fallback reported (${turn.speedFallback})`;
        const failure: Failure = {
          class: "model_unavailable", code: missing ? "speed_unavailable" : "speed_downgraded",
          retryable: state === "cooldown" || reason === "pending" || reason === "network_error",
          message: `Claude fast mode was not held for the whole turn: ${speedNote}.`,
        };
        this.speedRefused = failure;
        this.finishTurn("failed", failure, { speed: reportedSpeed, speedNote });
      }
    } else {
      this.finishTurn("completed");
    }
  }

  // `report: false` clears the turn without a turn.ended: the provider's exit reports it instead.
  private finishTurn(
    status: "completed" | "failed" | "interrupted", failure?: Failure,
    speed?: { speed: string | null; speedNote?: string }, report = true,
  ): void {
    const turn = this.active;
    if (!turn) return;
    delete this.active;
    delete this.echoed;
    if (turn.drain) clearTimeout(turn.drain);
    for (const id of turn.ids) this.yielded.delete(id);
    this.tools.clear();
    if (!report) return;
    this.hooks.emit({ type: "turn.ended", nativeTurnId: turn.id, status, ...(failure ? { failure } : {}), ...(speed ?? {}) });
  }
}

type ClaudeToolMeta = {
  title: string;
  kind: ToolKind;
  summary?: string;
  paths?: string[];
};

type ClaudeToolExtras = {
  exitCode?: number;
  durationMs?: number;
  lines?: ToolLines;
  tests?: ToolTests;
  noMatches?: true;
};

const UNSAFE_NAME_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function safePosInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function safeNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function claudeToolMeta(name: string, rawInput: unknown): ClaudeToolMeta {
  try {
    const input = asRecord(rawInput);
    switch (name) {
      case "Read": {
        const filePath = safePath(input?.file_path);
        if (filePath === undefined) return { title: name, kind: "read" };
        const hasOffset = input?.offset !== undefined;
        const offset = safePosInt(input?.offset);
        const limit = safePosInt(input?.limit);
        let summary = filePath;
        if (offset !== undefined && limit !== undefined) {
          const endLine = offset + limit - 1;
          if (Number.isSafeInteger(endLine)) summary = `${filePath} L${offset}-${endLine}`;
        } else if (!hasOffset && limit !== undefined) {
          summary = `${filePath} L1-${limit}`;
        }
        return { title: name, kind: "read", summary, paths: [filePath] };
      }
      case "Edit":
      case "MultiEdit":
      case "Write": {
        const filePath = safePath(input?.file_path);
        return filePath !== undefined
          ? { title: name, kind: "edit", summary: filePath, paths: [filePath] }
          : { title: name, kind: "edit" };
      }
      case "NotebookEdit": {
        const notebookPath = safePath(input?.notebook_path);
        return notebookPath !== undefined
          ? { title: name, kind: "edit", summary: notebookPath, paths: [notebookPath] }
          : { title: name, kind: "edit" };
      }
      case "Bash": {
        if (typeof input?.command === "string") {
          const cmd = summarizeSafeCommand(input.command);
          return cmd.summary !== undefined
            ? { title: name, kind: cmd.kind, summary: cmd.summary }
            : { title: name, kind: cmd.kind };
        }
        return { title: name, kind: "run" };
      }
      case "Grep":
      case "Glob": {
        const p = safePath(input?.path);
        return p !== undefined
          ? { title: name, kind: "search", summary: `in ${p}`, paths: [p] }
          : { title: name, kind: "search" };
      }
      case "WebFetch": {
        const origin = redactedUrlOrigin(input?.url);
        return origin !== undefined
          ? { title: name, kind: "web", summary: origin }
          : { title: name, kind: "web" };
      }
      case "WebSearch":
        return { title: name, kind: "web" };
      case "Agent":
      case "Task":
        return { title: name, kind: "agent" };
      default: {
        if (name.startsWith("mcp__") && !UNSAFE_NAME_CHARS.test(name)) {
          const rest = name.slice(5);
          const sep = rest.indexOf("__");
          const server = sep > 0 ? rest.slice(0, sep) : "";
          const tool = sep > 0 ? rest.slice(sep + 2) : "";
          if (server.length > 0 && tool.length > 0) {
            return { title: name, kind: "other", summary: `${server}/${tool}` };
          }
        }
        return { title: name, kind: "other" };
      }
    }
  } catch {
    return { title: name, kind: "other" };
  }
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (
      part && typeof part === "object"
      && (part as { type?: unknown }).type === "text"
      && typeof (part as { text?: unknown }).text === "string"
    ) {
      parts.push((part as { text: string }).text);
    }
  }
  return parts.join("\n");
}

function extractClaudeEditLines(
  meta: ClaudeToolMeta,
  result: Record<string, unknown>,
): ToolLines | undefined {
  if (result.staged) return undefined;
  if (result.filePath !== undefined) {
    if (typeof result.filePath !== "string") return undefined;
    if (meta.paths?.[0] !== undefined && safePath(result.filePath) !== meta.paths[0]) return undefined;
  }
  const gitDiff = asRecord(result.gitDiff);
  if (gitDiff) {
    const added = safeNonNegInt(gitDiff.additions);
    const removed = safeNonNegInt(gitDiff.deletions);
    if (added !== undefined && removed !== undefined) return { added, removed };
  }
  if (Array.isArray(result.structuredPatch) && result.structuredPatch.length > 0) {
    return countPatchLines(result.structuredPatch as ReadonlyArray<{ lines: ReadonlyArray<string> }>);
  }
  return undefined;
}

function isClaudeGrepNoMatches(result: Record<string, unknown>): boolean {
  if (result.filePath !== undefined || result.stdout !== undefined) return false;
  if (result.timedOut === true) return false;
  if (result.numFiles !== 0 || !Array.isArray(result.filenames) || result.filenames.length !== 0) {
    return false;
  }
  if (result.numMatches !== undefined && result.numMatches !== 0) return false;
  if (result.numLines !== undefined && result.numLines !== 0) return false;
  if (result.totalFiles !== undefined && result.totalFiles !== 0) return false;
  if (result.totalLines !== undefined && result.totalLines !== 0) return false;
  if (result.appliedOffset !== undefined && result.appliedOffset !== 0 && result.totalFiles !== 0) {
    return false;
  }
  if (result.content !== undefined && result.content !== "") return false;
  return true;
}

function isClaudeGlobNoMatches(result: Record<string, unknown>): boolean {
  if (result.filePath !== undefined || result.stdout !== undefined) return false;
  if (result.timedOut === true || result.truncated === true) return false;
  if (result.numFiles !== 0 || !Array.isArray(result.filenames) || result.filenames.length !== 0) {
    return false;
  }
  if (result.totalMatches !== undefined && result.totalMatches !== 0) return false;
  return true;
}

function claudeToolCompletion(
  meta: ClaudeToolMeta,
  block: { is_error?: boolean | undefined; content?: unknown },
  rawFrameResult: unknown,
): ClaudeToolExtras {
  try {
    const rawResult = asRecord(rawFrameResult);
    const result = rawResult && rawResult.detachedToolCall !== true ? rawResult : undefined;
    const extras: ClaudeToolExtras = {};
    if (
      (meta.title === "Edit" || meta.title === "MultiEdit" || meta.title === "Write")
      && !block.is_error
      && result !== undefined
    ) {
      const lines = extractClaudeEditLines(meta, result);
      if (lines) extras.lines = lines;
    } else if (meta.title === "Bash") {
      if (block.is_error) {
        const match = /Exit code (\d+)/.exec(toolResultText(block.content));
        if (match?.[1] !== undefined) {
          const code = Number.parseInt(match[1], 10);
          if (Number.isSafeInteger(code)) extras.exitCode = code;
        }
      }
      if (meta.kind === "test") {
        const skipped = result !== undefined && (
          result.interrupted === true
          || (result.backgroundTaskId !== undefined && result.backgroundTaskId !== null)
          || (result.timedOutAfterMs !== undefined && result.timedOutAfterMs !== null)
        );
        if (!skipped) {
          const isBashOut = result !== undefined
            && (typeof result.stdout === "string" || typeof result.stderr === "string");
          if (isBashOut) {
            const incomplete =
              (result.interrupted !== undefined && result.interrupted !== false)
              || (result.persistedOutputPath !== undefined && result.persistedOutputPath !== null)
              || (result.persistedOutputSize !== undefined && result.persistedOutputSize !== null)
              || (result.rawOutputPath !== undefined && result.rawOutputPath !== null);
            const stdout = typeof result.stdout === "string" ? result.stdout : "";
            const stderr = typeof result.stderr === "string" ? result.stderr : "";
            const combined = stdout && stderr ? `${stdout}\n${stderr}` : stdout || stderr;
            const tests = parseTestCounts(combined, { complete: !incomplete, runner: meta.summary });
            if (tests) extras.tests = tests;
          } else {
            const text = toolResultText(block.content);
            if (text.length > 0) {
              const tests = parseTestCounts(text, { complete: false, runner: meta.summary });
              if (tests) extras.tests = tests;
            }
          }
        }
      }
    } else if (meta.title === "Grep" && !block.is_error && result !== undefined) {
      if (isClaudeGrepNoMatches(result)) extras.noMatches = true;
    } else if (
      meta.title === "Glob"
      && result !== undefined
      && result.filePath === undefined
      && result.stdout === undefined
    ) {
      const durationMs = safeNonNegInt(result.durationMs);
      if (durationMs !== undefined) extras.durationMs = durationMs;
      if (!block.is_error && isClaudeGlobNoMatches(result)) extras.noMatches = true;
    }
    return extras;
  } catch {
    return {};
  }
}
