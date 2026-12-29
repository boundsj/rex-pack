import { isAbsolute } from "node:path";
import { z } from "zod";
import type { Approvals } from "../protocol/common.ts";
import type { HostSpec } from "../protocol/host.ts";
import type { ReaderReview } from "../protocol/rexling-review.ts";
import type { Capabilities, Failure, ProviderSession, SessionEvent, SessionHooks } from "../protocol/session.ts";
import { sanitizeToolOptionalFields, type ToolKind, type ToolProgress, transportFailure } from "../protocol/session.ts";
import { canonicalPath, inside } from "../sys/fs.ts";
import { gitRepoRoot } from "../sys/process.ts";
import { mergeInput, reviewAcpTool } from "./acp-reader.ts";
import { classifyAcp } from "./errors.ts";
import { type JsonRpc, RpcError, type RpcId, RpcTransportError } from "./jsonrpc.ts";
import { RpcProcess } from "./rpc-process.ts";
import { asRecord, checked, childEnv, isCanonicalReportPath, logReportWrite, PACKAGE_VERSION } from "./shared.ts";
import * as summary from "./tool-summary.ts";

export interface AcpAgent {
  args: readonly string[];
  reader?: ReaderReview;
  readerEnv?: NodeJS.ProcessEnv;
  cachedAuthMethod?: string;
  authProbe?: { method: string; params: Record<string, unknown>; valid: (result: unknown) => boolean };
  signInHint?: string; // Appended to the sign-in failure's message.
  addJobDirectory?: true | { required: string };
  splitModelEffort?: boolean;
  approvalModes?: Partial<Record<Approvals, string>>;
  modeUnavailableHint?: string; // Appended when the approvals mode cannot be selected.
  disableProjectConfig?: boolean; // Suppress OpenCode project config (plugins, MCP servers) unless hooks are trusted.
  hasProjectCode?: (workdir: string) => boolean; // Fail closed when project code cannot be suppressed at launch.
  reportWriteTarget?: (input: Record<string, unknown>) => unknown;
  reportWriteTools?: readonly string[]; // Built-in operation names whose single-file edit may be the report write.
}

type Trust = { trust?: Partial<HostSpec["trust"]> };
type SessionSpec = Pick<HostSpec, "command" | "workdir" | "jobDir" | "model" | "effort" | "approvals"> & Trust;
type ToolEventPayload = Omit<Extract<SessionEvent, { type: "tool" }>, "type" | "nativeTurnId">;
type Fields<K extends string, T> = { [key in K]?: T | undefined };
type AcpToolInput = { toolCallId: string } & Fields<"title" | "kind" | "status", string | null> &
  Fields<"locations" | "rawInput" | "rawOutput" | "content" | "progress", unknown>;

const id = z.string().min(1);
const caps = z.object({ sessionCapabilities: z.object({ additionalDirectories: z.object({}).nullish() }).nullish() });
const authMethods = z.array(z.object({ id })).default([]);
const initialization = z.object({ protocolVersion: z.number(), authMethods, agentCapabilities: caps.nullish() });
const selectValue = z.object({ value: id });
const values = z.array(z.union([selectValue, z.object({ options: z.array(selectValue) })]));
const pick = z.object({ id, category: id.optional(), type: z.literal("select"), currentValue: id, options: values });
type SelectOption = z.infer<typeof pick>;
const configOptions = z.array(z.unknown()).default([]);
const newSession = z.object({ sessionId: id, configOptions, models: z.object({ currentModelId: id }).nullish() });
const updateSchema = z.object({ sessionId: id, update: z.record(z.string(), z.unknown()) });
const chunkSchema = z.object({ type: z.literal("text"), text: z.string() });
const nullStr = z.string().nullish();
const opaque = z.unknown().optional();
const strings = { name: nullStr, title: nullStr, kind: nullStr, status: nullStr };
const opaques = {
  outsideSandbox: opaque,
  inputComplete: opaque,
  rawInput: opaque,
  rawOutput: opaque,
  content: opaque,
  progress: opaque,
};
const locations = z.array(z.object({ path: id })).nullish();
const toolSchema = z.object({ toolCallId: id, locations, ...strings, ...opaques });
type ToolCall = z.infer<typeof toolSchema>;
const choiceList = z.array(z.object({ optionId: id, kind: id }));
const permissionSchema = z.object({ sessionId: id, toolCall: toolSchema, options: choiceList });
const readerPermission = permissionSchema.extend({ options: choiceList.catch([]) });
const stopReasonSchema = z.object({ stopReason: id });
const cancelled = { outcome: { outcome: "cancelled" } };
const STOP_MESSAGES: Record<string, string> = {
  refusal: "ACP agent refused the task",
  max_tokens: "ACP agent reached its turn token limit",
  max_turn_requests: "ACP agent reached its request limit for the turn",
};
const ACP_KIND: Partial<Record<ToolKind, string>> = { read: "read", edit: "edit", search: "search", web: "fetch" };
const MODEL = { category: "model", configId: "model", failureClass: "model_unavailable" as const };
const EFFORT = { category: "thought_level", configId: "reasoning_effort", failureClass: "model_unavailable" as const };
const MODE = { category: "mode", configId: "mode", failureClass: "provider" as const };
type ConfigTarget = { category: string; configId: string; failureClass: Failure["class"] };
const EFFORT_SUFFIXES = new Set(["low", "medium", "high", "xhigh", "max"]);

/** What a call's updates said, so a permission request that sends only the ID can be shown. */
type Calls = Map<string, { call: ToolCall; payload: ToolEventPayload }>;
type ActiveTurn = {
  echo?: string;
  id: string;
  cancel: AbortController;
  finished: Promise<void>;
  message: string;
  tools: Calls;
};

const int = (value: unknown) => (Number.isSafeInteger(value) ? (value as number) : undefined);
const records = (value: unknown) => (Array.isArray(value) ? value.map(asRecord) : []);
const configFailure = (kind: Failure["class"], message: string): Failure => ({
  class: kind,
  message,
  code: null,
  retryable: false,
});
const find = (config: SelectOption[], { category, configId }: ConfigTarget) =>
  config.find((option) => option.category === category || option.id === configId);
const selectOptions = (value: unknown[]) => value.flatMap((entry) => pick.safeParse(entry).data ?? []);
const optionValues = (option: SelectOption | undefined) =>
  option?.options.flatMap((entry) => ("options" in entry ? entry.options : [entry])).map((entry) => entry.value) ?? [];
const commandText = (raw: Record<string, unknown> | undefined) =>
  typeof raw?.command === "string" ? raw.command : typeof raw?.CommandLine === "string" ? raw.CommandLine : undefined;

function resolveModelAndEffort(
  config: SelectOption[],
  model: string | null,
  effort: string | null,
  split: boolean,
): { model: string | null; effort: string | null } {
  if (!split || model === null) return { model, effort };
  const models = optionValues(find(config, MODEL));
  if (models.includes(model)) return { model, effort };
  const dash = model.lastIndexOf("-");
  if (dash <= 0) return { model, effort };
  const [base, suffix] = [model.slice(0, dash), model.slice(dash + 1)];
  const efforts = new Set([...optionValues(find(config, EFFORT)), ...EFFORT_SUFFIXES]);
  if (!models.includes(base) || !efforts.has(suffix)) return { model, effort };
  if (effort !== null && effort !== suffix) {
    throw configFailure(
      "model_unavailable",
      `Model ${model} specifies effort ${suffix}, which conflicts with requested effort ${effort}; pass ${base} with -e ${effort} instead`,
    );
  }
  return { model: base, effort: suffix };
}

type Described = { kind: ToolKind; summary?: string | undefined; paths?: string[] };
function describeTool(acpKind: string, input: AcpToolInput, previous?: Partial<ToolEventPayload>): Described {
  const locations = summary.collectSafePaths(records(input.locations).map((loc) => loc?.path));
  const diffs = records(input.content).map((entry) => (entry?.type === "diff" ? entry.path : undefined));
  const changed = summary.collectSafePaths([...locations, ...diffs]);
  const raw = asRecord(input.rawInput);
  const fallback: ToolKind = previous?.kind === "test" ? "test" : "run";
  const [first, firstChanged] = [locations[0], changed[0]];
  const kinds: Record<string, () => Described> = {
    read: () => ({ kind: "read", summary: first, paths: locations }),
    edit: () => ({ kind: "edit", summary: firstChanged, paths: changed }),
    delete: () => ({ kind: "edit", summary: firstChanged && `Deleted ${firstChanged}`, paths: changed }),
    move: () => ({ kind: "edit", summary: "Moved file", paths: locations }),
    search: () => ({ kind: "search", summary: first && `in ${first}`, paths: locations }),
    fetch: () => ({ kind: "web", summary: summary.redactedUrlOrigin(raw?.url) }),
    think: () => ({ kind: "other", summary: "Thinking" }),
    switch_mode: () => ({ kind: "other", summary: "Switching mode" }),
    execute: () => {
      const cmd = commandText(raw);
      return cmd !== undefined ? summary.summarizeSafeCommand(cmd) : { kind: fallback };
    },
  };
  return kinds[acpKind]?.() ?? { kind: "other" };
}

function toolProgress(value: unknown): ToolProgress | undefined {
  const raw = asRecord(value);
  const current = int(raw?.current);
  if (current === undefined || current < 0) return undefined;
  const total = int(raw?.total);
  const label = summary.safeProgressLabel(raw?.label);
  return { current, ...(total && total > 0 ? { total } : {}), ...(label ? { label } : {}) };
}

/** Maps an ACP tool call to a tool event, filling a sparse update's gaps from the previous payload. */
function mapAcpToolCall(input: AcpToolInput, previous?: Partial<ToolEventPayload>): ToolEventPayload {
  const status = input.status === "completed" || input.status === "failed" ? input.status : "started";
  const sparse = !input.kind;
  const prior = previous?.kind === "test" || previous?.kind === "run" ? "execute" : ACP_KIND[previous?.kind ?? "other"];
  const tool = describeTool(input.kind || prior || "other", input, previous);
  const same = previous?.kind === tool.kind ? previous : undefined;
  const exit = summary.exitDetails(input.rawOutput);
  const optional = sanitizeToolOptionalFields({
    kind: tool.kind,
    summary: sparse ? (same?.summary ?? tool.summary) : (tool.summary ?? same?.summary),
    paths: tool.paths?.length ? tool.paths : same?.paths,
    ...(tool.kind === "test" || tool.kind === "run" ? exit : { durationMs: exit.durationMs }),
    progress: toolProgress(input.progress) ?? (status === "started" ? previous?.progress : undefined),
  });
  return { id: input.toolCallId, status, title: optional.summary ?? optional.kind ?? "tool", ...optional };
}

const mergeTool = (known: ToolCall | undefined, next: ToolCall, reader?: ReaderReview): ToolCall => ({
  ...known,
  ...Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined && value !== null)),
  ...(reader && next.rawInput !== undefined ? { rawInput: mergeInput(known?.rawInput, next.rawInput) } : {}),
  toolCallId: next.toolCallId,
});

/** Paths named by a tool call's structured change content, and whether every entry was understood. */
function contentChangePaths(content: unknown): { paths: string[]; unambiguous: boolean } {
  if (content === undefined || content === null) return { paths: [], unambiguous: true };
  const entries = Array.isArray(content) ? records(content) : [undefined];
  const named = entries.filter((entry) => !entry || entry.type === "diff" || typeof entry.path === "string");
  const paths = named.map((entry) => entry?.path).filter((path): path is string => typeof path === "string" && !!path);
  return { paths, unambiguous: paths.length === named.length };
}

export class AcpSession implements ProviderSession {
  private readonly spec: SessionSpec;
  private readonly hooks: SessionHooks;
  private readonly agent: AcpAgent;
  private proc: RpcProcess | undefined;
  private sessionId: string | undefined;
  private verified: SelectOption[] = [];
  private active: ActiveTurn | undefined;
  private closing: Promise<void> | undefined;
  readonly capabilities: Capabilities = { approvals: true, questions: false, interrupt: true, modelList: "none" };

  constructor(spec: SessionSpec, hooks: SessionHooks, agent: AcpAgent) {
    this.spec = spec;
    this.hooks = hooks;
    this.agent = agent;
  }

  private classify(error: unknown, fallback: Failure["class"] = "provider"): Failure {
    return classifyAcp(error, fallback, this.agent.signInHint);
  }

  private async connect(authTimeoutMs?: number) {
    if (this.proc || this.closing) throw new RpcTransportError("ACP session can only be opened once");
    const { rpc } = this.spawnAgent();
    const clientInfo = { name: "rex-pack", version: PACKAGE_VERSION };
    const hello = { protocolVersion: 1, clientCapabilities: {}, clientInfo };
    const response = await rpc.call("initialize", hello, authTimeoutMs);
    const init = checked(initialization, response, "initialize", "ACP");
    // Reader needs positive enforcement evidence. A successful process start alone is insufficient.
    const meta = asRecord(asRecord(response)?._meta);
    if (this.agent.reader && meta?.sandbox !== true)
      throw configFailure("provider", "ACP did not confirm sandbox enforcement.");
    if (this.agent.reader && meta?.preExecutionApproval !== true)
      throw configFailure("provider", "ACP did not confirm pre-execution approval enforcement.");
    if (init.protocolVersion !== 1) throw new RpcTransportError(`Unsupported ACP version ${init.protocolVersion}`);
    const methodId = this.agent.cachedAuthMethod;
    if (!methodId) return { rpc, init, authenticated: false };
    const cached = init.authMethods.some((method) => method.id === methodId);
    if (!cached) throw this.classify(new Error("Cached authentication is unavailable"), "sign_in");
    await rpc.call("authenticate", { methodId }, authTimeoutMs).catch((error: unknown) => {
      throw this.classify(error, error instanceof RpcError ? "sign_in" : "provider");
    });
    return { rpc, init, authenticated: true };
  }

  async checkAuth(timeoutMs = 4_000): Promise<"signed_in" | "signed_out" | "unverified"> {
    const deadline = Date.now() + timeoutMs;
    try {
      const { rpc, authenticated } = await this.connect(timeoutMs);
      if (authenticated) return "signed_in";
      const probe = this.agent.authProbe;
      if (!probe) return "unverified";
      const result = await rpc.call(probe.method, probe.params, Math.max(1, deadline - Date.now()));
      return probe.valid(result) ? "signed_in" : "unverified";
    } catch (error) {
      return this.classify(error).class === "sign_in" ? "signed_out" : "unverified";
    } finally {
      await this.close().catch(() => undefined);
    }
  }

  async open() {
    try {
      if (
        this.agent.hasProjectCode &&
        !this.spec.trust?.explicitHooks &&
        this.agent.hasProjectCode(this.spec.workdir)
      ) {
        throw {
          class: "provider" as const,
          message: "Project hooks, plugins, or MCP config require --trust-hooks.",
          code: "project_hooks_untrusted",
          retryable: false,
        };
      }
      if (
        this.agent.reader &&
        (("resume" in this.spec && this.spec.resume) ||
          this.spec.approvals !== "ask" ||
          this.agent.approvalModes?.ask !== "default" ||
          this.agent.args.at(-1) !== "--sandbox" ||
          this.agent.args.at(-2) !== "acp" ||
          this.agent.addJobDirectory)
      )
        throw configFailure("provider", "Reader requires sandbox and ask mode.");
      const { rpc, init } = await this.connect();
      const dirs = init.agentCapabilities?.sessionCapabilities?.additionalDirectories;
      if (typeof this.agent.addJobDirectory === "object" && dirs == null) {
        throw configFailure("provider", this.agent.addJobDirectory.required);
      }
      const extra = this.agent.addJobDirectory && dirs != null ? { additionalDirectories: [this.spec.jobDir] } : {};
      const params = { cwd: this.spec.workdir, mcpServers: [], ...extra };
      const ready = checked(newSession, await rpc.call("session/new", params), "session/new", "ACP");
      let config = selectOptions(ready.configOptions);
      this.capabilities.modelList = find(config, MODEL) ? "authoritative" : "none";
      const { model, effort } = resolveModelAndEffort(
        config,
        this.spec.model,
        this.spec.effort,
        !!this.agent.splitModelEffort,
      );
      if (model !== null) config = await this.select(rpc, ready.sessionId, config, MODEL, model);
      if (effort !== null) config = await this.select(rpc, ready.sessionId, config, EFFORT, effort);
      const targetMode = this.agent.approvalModes ? this.agent.approvalModes[this.spec.approvals] : null;
      if (targetMode === undefined) {
        throw configFailure(
          "provider",
          `ACP does not support approvals ${this.spec.approvals}; use the pane transport for ask-first`,
        );
      }
      if (targetMode !== null) {
        const hint = this.agent.modeUnavailableHint;
        config = await this.select(rpc, ready.sessionId, config, MODE, targetMode).catch((error: unknown) => {
          const failure = error as Partial<Failure>;
          throw hint && typeof failure.class === "string"
            ? { ...failure, message: `${failure.message}; ${hint}` }
            : error;
        });
        if (model !== null && find(config, MODEL)?.currentValue !== model) {
          throw configFailure(MODEL.failureClass, `ACP did not keep ${MODEL.configId} ${model}`);
        }
        if (effort !== null && find(config, EFFORT)?.currentValue !== effort) {
          throw configFailure(EFFORT.failureClass, `ACP did not keep ${EFFORT.configId} ${effort}`);
        }
      }
      if (this.agent.reader) {
        for (const target of [MODEL, MODE, EFFORT]) {
          const selected = find(config, target);
          if (!selected && target === EFFORT && effort === null) continue;
          if (
            !selected ||
            !optionValues(selected).includes(selected.currentValue) ||
            (target === MODE && selected.currentValue !== "default")
          )
            throw configFailure(target.failureClass, "Unverified Reader session settings.");
          this.verified.push(selected);
        }
      }
      this.sessionId = ready.sessionId;
      const current = find(config, MODEL)?.currentValue ?? ready.models?.currentModelId ?? null;
      const reasoningEffort = find(config, EFFORT)?.currentValue ?? null;
      const mode = targetMode !== null ? (find(config, MODE)?.currentValue ?? null) : undefined;
      const effective = {
        protocolVersion: 1,
        cwd: this.spec.workdir,
        reasoningEffort,
        ...(mode !== undefined ? { mode } : {}),
      };
      return { model: current, account: null, nativeSessionId: ready.sessionId, effective };
    } catch (error) {
      this.proc?.closeAfterFault();
      throw this.classify(error);
    }
  }

  private async select(rpc: JsonRpc, sessionId: string, config: SelectOption[], which: ConfigTarget, value: string) {
    const option = find(config, which);
    const choices = optionValues(option);
    if (!option || !choices.includes(value)) {
      const list = choices.length ? ` (available: ${choices.join(", ")})` : "";
      throw configFailure(which.failureClass, `ACP does not offer ${which.configId} ${value}${list}`);
    }
    const params = { sessionId, configId: option.id, value };
    const response = await rpc.call("session/set_config_option", params).catch((error: unknown) => {
      throw this.classify(error, which.failureClass);
    });
    const { configOptions: raw } = checked(z.object({ configOptions }), response, "session/set_config_option", "ACP");
    const next = selectOptions(raw);
    const chosen = next.find((entry) => entry.id === option.id)?.currentValue;
    if (chosen !== value) throw configFailure(which.failureClass, `ACP did not select ${which.configId} ${value}`);
    return next;
  }

  async startTurn(turn: number, text: string, commandId: string) {
    const proc = this.proc;
    if (!proc?.usable || !this.sessionId) throw transportFailure("ACP session is closed");
    if (this.active) throw this.classify(new Error("An ACP turn is already active"));
    // PROTOCOL: ACP has no turn IDs, so the host's monotonic turn number makes each one distinct.
    const id = `${this.sessionId}:${turn}`;
    const active = {
      ...(this.agent.reader ? { echo: commandId } : {}),
      id,
      cancel: new AbortController(),
      finished: Promise.resolve(),
      message: "",
      tools: new Map(),
    };
    this.active = active;
    const params = {
      sessionId: this.sessionId,
      prompt: [{ type: "text", text }],
      ...(this.agent.reader ? { _meta: { commandId } } : {}),
    };
    const prompt = proc.rpc.call("session/prompt", params, null);
    active.finished = this.finishTurn(active, prompt);
    // The turn ID is made here, not by the agent, so it proves nothing about receipt.
    return { nativeTurnId: active.id, effective: {}, confirmed: false };
  }

  async interrupt(): Promise<void> {
    const turn = this.active;
    if (turn && !turn.cancel.signal.aborted) {
      this.proc?.rpc.notify("session/cancel", { sessionId: this.sessionId });
      turn.cancel.abort();
    }
    await turn?.finished;
  }

  close(): Promise<void> {
    this.closing ??= this.proc?.close() ?? Promise.resolve();
    return this.closing;
  }

  private async finishTurn(turn: ActiveTurn, prompt: Promise<unknown>): Promise<void> {
    let failure: Failure | undefined;
    let stopReason = "failed";
    try {
      ({ stopReason } = checked(stopReasonSchema, await prompt, "session/prompt", "ACP"));
      const message = STOP_MESSAGES[stopReason] ?? `ACP stopped the turn (${stopReason})`;
      if (stopReason !== "end_turn" && stopReason !== "cancelled") {
        failure = { class: "provider", message, code: stopReason, retryable: false };
      }
    } catch (error) {
      failure = this.classify(error);
    }
    const status = failure ? "failed" : stopReason === "end_turn" ? "completed" : "interrupted";
    if (this.active !== turn) return;
    this.flushMessage(turn);
    this.active = undefined;
    this.hooks.emit({ type: "turn.ended", nativeTurnId: turn.id, status, ...(failure && { failure }) });
  }

  private environment(): NodeJS.ProcessEnv {
    if (this.agent.reader && this.agent.readerEnv) return this.agent.readerEnv;
    const env = childEnv();
    if (!this.agent.disableProjectConfig) return env;
    // SAFETY: a --trust-hooks child loads project config even when this process inherited suppression.
    const trusted = this.spec.trust?.explicitHooks;
    for (const flag of ["OPENCODE_CONFIG_PROJECT_DISABLE", "OPENCODE_DISABLE_PROJECT_CONFIG"]) {
      if (trusted) delete env[flag];
      else env[flag] = "1";
    }
    if (trusted) return env;
    // SAFETY: a nested cwd must not let an override load project config from the checkout above it.
    const cwd = canonicalPath(this.spec.workdir);
    const workRoot = gitRepoRoot(cwd)?.checkout ?? cwd;
    for (const key of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR"]) {
      const raw = env[key];
      if (raw && (!isAbsolute(raw) || inside(workRoot, canonicalPath(raw)))) delete env[key];
    }
    return env;
  }

  private spawnAgent(): RpcProcess {
    const { command, workdir: cwd } = this.spec;
    this.proc = new RpcProcess({
      ...{ label: "ACP agent", command, args: this.agent.args, cwd, env: this.environment(), versioned: true },
      ...{ emit: (event: SessionEvent) => this.hooks.emit(event), beforeExitEvent: () => this.active?.finished },
      notification: (method, value) => this.notification(method, value),
      request: (method, value, requestId, signal) => this.request(method, value, requestId, signal),
    });
    return this.proc;
  }

  private flushMessage(turn: ActiveTurn): void {
    if (!turn.message) return;
    this.hooks.emit({ type: "message", nativeTurnId: turn.id, text: turn.message });
    turn.message = "";
  }

  private settingsChanged(update: Record<string, unknown>) {
    if (update.sessionUpdate === "current_mode_update")
      return update.currentModeId !== find(this.verified, MODE)?.currentValue;
    if (update.sessionUpdate !== "config_option_update") return false;
    return records(update.configOptions).some((entry) => {
      if (!entry) return false;
      const target = [MODEL, MODE, EFFORT].find(
        (t) =>
          entry.category === t.category ||
          entry.id === t.configId ||
          (entry.id && entry.id === find(this.verified, t)?.id),
      );
      return target && entry.currentValue !== find(this.verified, target)?.currentValue;
    });
  }

  private notification(method: string, value: unknown): void {
    const turn = this.active;
    if (method !== "session/update") return;
    const params = updateSchema.safeParse(value);
    if (!params.success || params.data.sessionId !== this.sessionId) return;
    const { update } = params.data;
    if (this.agent.reader && this.settingsChanged(update)) {
      turn?.cancel.abort();
      this.proc?.closeAfterFault();
      return;
    }
    if (!turn) return;
    if (update.sessionUpdate === "user_message_chunk" && turn.echo && asRecord(update._meta)?.commandId === turn.echo) {
      delete turn.echo;
      this.hooks.emit({ type: "turn.confirmed", nativeTurnId: turn.id, evidence: "stream_echo" });
      return;
    }
    if (update.sessionUpdate === "agent_message_chunk") {
      const text = chunkSchema.safeParse(update.content).data?.text;
      if (text === undefined) return;
      turn.message += text;
      this.hooks.emit({ type: "text.delta", nativeTurnId: turn.id, text });
      return;
    }
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    const tool = toolSchema.safeParse(update);
    if (!tool.success) return;
    const { toolCallId, status } = tool.data;
    const seen = turn.tools.get(toolCallId);
    const known = mergeTool(seen?.call, tool.data, this.agent.reader);
    const payload = mapAcpToolCall({ ...known, progress: tool.data.progress }, seen?.payload);
    turn.tools.set(toolCallId, { call: known, payload });
    const terminal = status === "completed" || status === "failed";
    if (update.sessionUpdate !== "tool_call" && !terminal) return;
    this.flushMessage(turn);
    const { id: _id, status: _status, title: _title, ...optional } = payload;
    const title = this.agent.reader ? payload.title : (known.title ?? toolCallId);
    const event = { nativeTurnId: turn.id, id: toolCallId, title, ...optional };
    this.hooks.emit({ type: "tool", status: terminal ? status : "started", ...event });
  }

  private reportWrite(toolCall: ToolCall, paths: string[], input: Record<string, unknown>): boolean {
    const [target] = paths;
    const { reportWriteTools, reportWriteTarget } = this.agent;
    const builtIn = reportWriteTools === undefined || (!!toolCall.name && reportWriteTools.includes(toolCall.name));
    const changes = contentChangePaths(toolCall.content);
    const changesMatch = changes.unambiguous && changes.paths.every((path) => path === target);
    if (toolCall.kind !== "edit" || paths.length !== 1 || !builtIn || !changesMatch) return false;
    if (reportWriteTarget?.(input) !== target || !isCanonicalReportPath(this.spec.jobDir, target)) return false;
    return logReportWrite(this.spec.jobDir, target);
  }

  private async request(method: string, value: unknown, requestId: RpcId, signal: AbortSignal): Promise<unknown> {
    if (method !== "session/request_permission") throw new RpcError(-32601, "Method not supported by rex-pack");
    const parsed = (this.agent.reader ? readerPermission : permissionSchema).safeParse(value);
    if (!parsed.success) throw new RpcError(-32602, "Invalid ACP permission request");
    const turn = this.active;
    if (!turn || turn.cancel.signal.aborted || parsed.data.sessionId !== this.sessionId) return cancelled;
    const toolCall = mergeTool(
      turn.tools.get(parsed.data.toolCall.toolCallId)?.call,
      parsed.data.toolCall,
      this.agent.reader,
    );
    const ids = { method, nativeId: JSON.stringify(requestId), nativeTurnId: turn.id };
    const allow = parsed.data.options.find((option) => option.kind === "allow_once");
    const deny = parsed.data.options.find((option) => option.kind === "reject_once");
    const selected = (option: typeof allow) =>
      option ? { outcome: { outcome: "selected", optionId: option.optionId } } : cancelled;
    const paths = toolCall.locations?.map(({ path }) => path) ?? [];
    const input = asRecord(toolCall.rawInput) ?? {};
    if (!this.agent.reader && allow && this.reportWrite(toolCall, paths, input)) {
      this.hooks.policyDecision({ outcome: "approve", ...ids });
      return selected(allow);
    }
    const withdrawn = AbortSignal.any([signal, turn.cancel.signal]);
    const promptPaths = [...new Set([...paths, ...contentChangePaths(toolCall.content).paths])];
    const kind = toolCall.kind === "execute" ? "command" : toolCall.kind === "edit" ? "file_change" : "permission";
    const title = toolCall.title ?? toolCall.toolCallId;
    const cmd = commandText(input);
    if (this.agent.reader) {
      const option = await reviewAcpTool(
        this.agent.reader,
        this.spec.workdir,
        turn.id,
        {
          kind,
          title,
          method: toolCall.name ?? method,
          paths: promptPaths,
          input,
          command: cmd,
          outsideSandbox: toolCall.outsideSandbox,
          inputComplete: toolCall.inputComplete,
        },
        parsed.data.options,
        withdrawn,
      );
      return withdrawn.aborted || this.active !== turn ? cancelled : selected(option);
    }
    const cwd = typeof input.Cwd === "string" && isAbsolute(input.Cwd) ? input.Cwd : this.spec.workdir;
    const commandInfo = cmd !== undefined ? { command: cmd, cwd } : {};
    const pathInfo = promptPaths.length ? { paths: promptPaths } : {};
    const draft = { ...ids, blocking: true, scope: "call", kind, title, ...commandInfo, ...pathInfo } as const;
    const decision = await this.hooks.request(draft, withdrawn);
    if (withdrawn.aborted || this.active !== turn) return cancelled;
    return selected(decision.kind === "approve" ? allow : decision.kind === "deny" ? deny : undefined);
  }
}
