import { spawn } from "node:child_process";
import type { UUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type {
  CanUseTool, Options, PermissionResult, Query, SDKMessage, SDKUserMessage, SpawnOptions, SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import { processInfo, reapGroup, type GroupIdentity } from "../host/hoststate.ts";
import type { HostSpec } from "../host/protocol.ts";
import { safeText } from "../host/render.ts";
import type { Capabilities, Failure, ProviderSession, RequestDraft, SessionHooks } from "../host/session.ts";
import { checkClaudeAccount, claudeEnvironment } from "./claude-auth.ts";
import { ClaudeFailure, classifyClaudeFailure, missingClaudeSdk } from "./claude-errors.ts";
import { assertClaudeWritableSettings, checkClaudeWritableSettings, claudeHome, claudeSettingsHome } from "./claude-settings.ts";
import { allowsClaudeReportWrite, logClaudeReportWrite } from "./policy.ts";

export type ClaudeQuery = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) =>
  AsyncIterable<SDKMessage> & Pick<Query, "accountInfo" | "supportedModels" | "interrupt" | "close"> & {
    // Claude Agent SDK 0.3.332 implements this method but omits it from Query's type.
    getSettings?(): Promise<unknown>;
  };

export interface ClaudeSessionOptions {
  query?: ClaudeQuery;
  loadQuery?: () => Promise<ClaudeQuery>;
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

type Turn = {
  interrupted: boolean;
  error?: string;
  rejectedResetAt?: number;
  model?: string;
};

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
  private readonly turns = new Map<string, Turn>();
  private readonly tools = new Map<string, { title: string; turns: string[] }>();
  private readonly prompts: SDKUserMessage[] = [];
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
  private frameIds: string[] = [];
  private effective: Record<string, unknown> = {};

  constructor(spec: HostSpec, hooks: SessionHooks, deps: ClaudeSessionOptions = {}) {
    this.spec = spec;
    this.hooks = hooks;
    this.deps = deps;
  }

  async open() {
    if (this.opening || this.closed) throw new Error("Claude session cannot be opened twice.");
    this.opening = true;
    const { workdir, jobDir, command, configDirEnv, scrubEnv, model, effort } = this.spec;
    const sdkEffort = effortValues.find((value) => value === effort);
    if (effort !== null && sdkEffort === undefined) {
      throw new ClaudeFailure({
        class: "provider", code: "invalid_effort", retryable: false,
        message: `Claude effort must be one of ${effortValues.join(", ")}.`,
      });
    }
    let sdkQuery: ClaudeQuery;
    try {
      sdkQuery = this.deps.query ?? await (this.deps.loadQuery
        ? this.deps.loadQuery()
        : import("@anthropic-ai/claude-agent-sdk").then((sdk) => sdk.query));
    } catch {
      throw new ClaudeFailure(missingClaudeSdk(root));
    }
    const permissionMode = "default";
    const settingSources: NonNullable<Options["settingSources"]> = ["user", "project", "local"];
    const additionalDirectories = [jobDir];
    const env = claudeEnvironment(configDirEnv, scrubEnv);
    this.effective = { permissionMode, settingSources, additionalDirectories,
      ...(model !== null ? { model } : {}), ...(sdkEffort ? { effort: sdkEffort } : {}) };

    try {
      if (this.closed) throw new Error("Claude session closed during launch.");
      this.query = sdkQuery({
        prompt: this.promptStream(),
        options: {
          cwd: workdir, additionalDirectories, pathToClaudeCodeExecutable: command,
          env, permissionMode, settingSources,
          abortController: this.abort, includePartialMessages: true,
          ...(model !== null ? { model } : {}), ...(sdkEffort ? { effort: sdkEffort } : {}),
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
      if (model !== null) {
        // supportedModels() is advisory. The provider gets the requested model even on a miss.
        const models = await Promise.race([this.query.supportedModels(), failed]);
        const match = models.find((entry) => entry.value === model || entry.resolvedModel === model);
        if (match) resolvedModel = match.resolvedModel ?? match.value;
        else this.hooks.emit({ type: "notice", text: `Claude's advisory model list omits ${model}.` });
      }
      if (this.failure || this.closed) {
        throw new ClaudeFailure(this.failure ?? classifyClaudeFailure({ transport: true }));
      }
      this.ready = true;
      return { model: resolvedModel, account: account.subscriptionType ?? null, effective: this.effective };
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
    if (this.turns.has(commandId)) throw new Error("Claude turn is already active.");
    this.turns.set(commandId, { interrupted: false });
    this.prompts.push({ type: "user", uuid: commandId as UUID, parent_tool_use_id: null, message: { role: "user", content: text } });
    this.wakePrompt?.();
    return { nativeTurnId: commandId, effective: this.effective };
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

  async interrupt(): Promise<void> {
    const turns = [...this.turns.values()];
    if (!this.ready || !turns.length) return;
    for (const turn of turns) turn.interrupted = true;
    try {
      await this.query?.interrupt();
    } catch (error) {
      for (const turn of turns) turn.interrupted = false;
      throw error;
    }
  }

  close(): Promise<void> {
    return this.closing ??= this.shutdown();
  }

  private async shutdown(): Promise<void> {
    this.closed = true;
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
      if (next) yield next;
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
    if (options.signal.aborted || !this.ready || this.turns.size === 0) return cancelled;
    const question = tool === "AskUserQuestion";
    const questions = question ? questionsFor(input) : null;
    if (question && !questions) return { behavior: "deny", message: "Claude sent invalid questions." };
    const target = input.file_path;
    const nativeId = options.requestId ?? options.toolUseID;
    const nativeTurnId = this.tools.get(options.toolUseID)?.turns.at(-1)
      ?? this.frameIds.findLast((id) => this.turns.has(id)) ?? [...this.turns.keys()].at(-1) ?? null;
    if (!options.matchedAskRule && allowsClaudeReportWrite(this.spec.jobDir, tool, target)
      && logClaudeReportWrite(this.spec.jobDir, target)) {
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
      options.signal.removeEventListener("abort", withdraw);
    }
  };

  private async consume(query: ReturnType<ClaudeQuery>): Promise<void> {
    try {
      for await (const frame of query) {
        if (this.closed || this.failure) return;
        this.receive(frame);
      }
      if (!this.closed) this.failStream(classifyClaudeFailure({ transport: true }));
    } catch {
      if (!this.closed) this.failStream(classifyClaudeFailure({ transport: true }));
    }
  }

  private failStream(failure: Failure): void {
    if (this.failure) return;
    const wasReady = this.ready;
    this.failure = failure;
    this.streamFailure.resolve(failure);
    this.ready = false;
    this.prompts.length = 0;
    this.wakePrompt?.();
    for (const id of this.turns.keys()) this.finishTurn(id, "failed", failure);
    if (wasReady) this.hooks.emit({ type: "exited", ...this.exit, stderrTail: "" });
  }

  private receive(frame: SDKMessage): void {
    if (frame.type === "result") {
      this.receiveResult(frame);
      return;
    }
    const ids = ("user_message_uuids" in frame || "user_message_uuid" in frame) ? sentIds(frame) : [];
    if (ids.length) this.frameIds = ids;
    const active = (this.frameIds.length ? this.frameIds : [...this.turns.keys()]).filter((id) => this.turns.has(id));
    const eventIds = ids.length ? ids.filter((id) => this.turns.has(id)) : active;
    if (frame.type === "stream_event" && frame.event.type === "content_block_delta"
      && frame.event.delta.type === "text_delta") {
      const text = frame.event.delta.text;
      for (const nativeTurnId of eventIds) this.hooks.emit({ type: "text.delta", nativeTurnId, text });
    }
    if (frame.type === "rate_limit_event" && frame.rate_limit_info.status === "rejected") {
      const reset = frame.rate_limit_info.resetsAt;
      if (reset !== undefined) {
        for (const id of eventIds) this.turns.get(id)!.rejectedResetAt = reset;
      }
    }
    if (frame.type === "assistant") {
      if (frame.parent_tool_use_id === null) {
        for (const id of eventIds) {
          if (frame.error) this.turns.get(id)!.error = frame.error;
          this.emitModel(id, frame.message.model);
        }
      }
      for (const block of frame.message.content) {
        if (block.type === "text") {
          for (const nativeTurnId of eventIds) this.hooks.emit({ type: "message", nativeTurnId, text: block.text });
        }
        if (block.type === "tool_use" && eventIds.length) {
          this.tools.set(block.id, { title: block.name, turns: eventIds });
          for (const nativeTurnId of eventIds) {
            this.hooks.emit({ type: "tool", nativeTurnId, id: block.id, title: block.name, status: "started" });
          }
        }
      }
    }
    if (frame.type === "user" && Array.isArray(frame.message.content)) {
      for (const block of frame.message.content) {
        if (block.type !== "tool_result") continue;
        const tool = this.tools.get(block.tool_use_id);
        if (!tool) continue;
        this.tools.delete(block.tool_use_id);
        for (const nativeTurnId of tool.turns) {
          if (this.turns.has(nativeTurnId)) this.hooks.emit({
            type: "tool", nativeTurnId, id: block.tool_use_id, title: tool.title, status: block.is_error ? "failed" : "completed",
          });
        }
      }
    }
  }

  private emitModel(nativeTurnId: string, model: string): void {
    const turn = this.turns.get(nativeTurnId);
    if (turn && model && model !== "<synthetic>" && model !== turn.model) {
      turn.model = model;
      this.hooks.emit({ type: "model", nativeTurnId, model });
    }
  }

  private receiveResult(frame: Extract<SDKMessage, { type: "result" }>): void {
    const hasEcho = frame.user_message_uuids !== undefined || frame.user_message_uuid !== undefined;
    const ids = hasEcho ? sentIds(frame) : [...this.turns.keys()];
    const mergedModel = hasEcho ? ids.map((id) => this.turns.get(id)?.model).findLast(Boolean) : undefined;
    for (const id of ids) {
      const turn = this.turns.get(id);
      if (!turn) continue;
      const rateReset = turn.rejectedResetAt;
      const code = turn.error ?? (frame.subtype !== "success" ? frame.startup_failure_reason : undefined);
      const status = "api_error_status" in frame && typeof frame.api_error_status === "number" ? frame.api_error_status : undefined;
      if (!turn.model && mergedModel) this.emitModel(id, mergedModel);
      const interrupted = frame.terminal_reason === "aborted_streaming" || frame.terminal_reason === "aborted_tools"
        || (turn.interrupted && hasEcho && frame.is_error && code === undefined && status === undefined);
      if (hasEcho && interrupted) {
        this.finishTurn(id, "interrupted");
      } else if (!hasEcho || frame.is_error || frame.subtype !== "success") {
        const failure = classifyClaudeFailure({
          ...(code !== undefined ? { code } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(rateReset !== undefined ? { rejectedResetAt: rateReset } : {}),
        });
        this.finishTurn(id, "failed", failure);
      } else {
        this.finishTurn(id, "completed");
      }
    }
  }

  private finishTurn(nativeTurnId: string, status: "completed" | "failed" | "interrupted", failure?: Failure): void {
    this.turns.delete(nativeTurnId);
    this.frameIds = this.frameIds.filter((id) => id !== nativeTurnId);
    for (const [id, tool] of this.tools) {
      if (tool.turns.every((turnId) => !this.turns.has(turnId))) this.tools.delete(id);
    }
    this.hooks.emit({ type: "turn.ended", nativeTurnId, status, ...(failure ? { failure } : {}) });
  }
}
