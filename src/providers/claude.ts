import { spawn } from "node:child_process";
import { randomUUID, type UUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type * as Sdk from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { HostSpec } from "../protocol/host.ts";
import type * as P from "../protocol/session.ts";
import { type Failure, SteerRefused, sanitizeToolOptionalFields } from "../protocol/session.ts";
import { type GroupIdentity, processInfo, reapGroup } from "../sys/process.ts";
import { checkClaudeAccount, claudeAccountFingerprint, claudeEnvironment } from "./claude-auth.ts";
import * as frames from "./claude-frames.ts";
import { assertClaudeWritableSettings, checkLoadedClaudeSettings } from "./claude-settings.ts";
import { classifyClaudeFailure, missingClaudeSdk, ProviderFailure } from "./errors.ts";
import { allowsClaudeReportWrite, asRecord, logReportWrite } from "./shared.ts";

type QueryParams = { prompt: AsyncIterable<Sdk.SDKUserMessage>; options: Sdk.Options };
type QueryCore = AsyncIterable<Sdk.SDKMessage> & Pick<Sdk.Query, "accountInfo" | "supportedModels">;
// PROTOCOL: the pinned SDK implements getSettings and cancelAsyncMessage but omits them from Query's type.
// cancelAsyncMessage resolves true when the queued message was dropped, false when already dequeued.
type ClaudeQuery = (params: QueryParams) => QueryCore &
  Pick<Sdk.Query, "interrupt" | "close"> & {
    initializationResult?(): Promise<frames.Init>;
    getSettings?(): Promise<unknown>;
    cancelAsyncMessage?(uuid: string): Promise<boolean>;
  };
type ReadTranscript = (sessionId: string, options?: Sdk.GetSessionMessagesOptions) => Promise<Sdk.SessionMessage[]>;
type Injected = {
  query?: ClaudeQuery;
  loadQuery?: () => Promise<ClaudeQuery>;
  getSessionMessages?: ReadTranscript;
  archiveSession?: typeof Sdk.archiveSession;
};
// `drainMs` bounds how long a turn waits for a result to cover input that could not be cancelled.
type ClaudeSessionOptions = Injected & { drainMs?: number };
type Result = Extract<Sdk.SDKMessage, { type: "result" }>;
type Running = ReturnType<ClaudeQuery>;
type Ending = "completed" | "failed" | "interrupted";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const commandUuid = z.guid();
const cancelled: Sdk.PermissionResult = { behavior: "deny", message: "cancelled", interrupt: true };
const transport = () => classifyClaudeFailure({ transport: true });
const refuse = (code: string, message: string) =>
  new ProviderFailure({ class: "provider", code, message, retryable: false });
const unverifiedSettings = () =>
  refuse("claude_settings_unverified", "Claude did not report its settings. Could not verify writable roots.");
const userMessage = (id: string, content: string): Sdk.SDKUserMessage => {
  return { type: "user", uuid: id as UUID, parent_tool_use_id: null, message: { role: "user", content } };
};

class Turn {
  readonly id: string;
  readonly ids: Set<string>; // the command ID plus every steer ID
  readonly covered = new Set<string>(); // IDs a result listed in user_message_uuids
  readonly cancelled = new Set<string>(); // steers dropped before the SDK took them, or cancelled by it
  readonly tried = new Set<string>(); // steers cancelAsyncMessage was already tried on
  readonly usageSpeeds = new Set<string>();
  held?: { status: "failed" | "interrupted"; failure?: Failure | undefined };
  drain?: NodeJS.Timeout; // bounds how long a terminal status waits for steers; expiry closes the session
  deferred?: Result; // a success result that waited on outstanding steers
  downgrade?: { state: string | undefined; reason: string | undefined };
  // INVARIANT: once any SDK interrupt for the turn succeeds, `interrupted` stays set until the turn
  // ends. A rejected attempt clears it only when none succeeded and none is still pending.
  interrupted = false;
  interruptSucceeded = false;
  interruptsPending = 0;
  interrupting?: Promise<void>;
  settling = false;
  error?: string;
  errorText?: string;
  rejectedResetAt?: number;
  model?: string;
  confirmed = false;
  constructor(id: string) {
    [this.id, this.ids] = [id, new Set([id])];
  }
}

export class ClaudeSession implements P.ProviderSession {
  readonly capabilities: P.Capabilities = { approvals: true, questions: true, interrupt: true, modelList: "advisory" };
  private readonly spec: HostSpec;
  private readonly hooks: P.SessionHooks;
  private readonly deps: ClaudeSessionOptions;
  private active?: Turn;
  private echoed?: string; // the last user-message UUID a non-result frame carried, cleared when the turn ends
  private readonly tools = new Map<string, frames.ToolMeta>();
  private readonly prompts: Sdk.SDKUserMessage[] = [];
  private readonly yielded = new Set<string>();
  private readonly abort = new AbortController();
  private readonly streamFailure = Promise.withResolvers<Failure>();
  private wakePrompt?: () => void;
  private query?: Running;
  private archiveSession: typeof Sdk.archiveSession | undefined;
  private opening = false;
  private ready = false;
  private closed = false;
  private closing?: Promise<void>;
  private failure?: Failure;
  private group?: GroupIdentity;
  private exit = { code: null as number | null, signal: null as string | null };
  private effective: Record<string, unknown> = {};
  private fast = false;
  private speedRefused?: Failure;
  private identified?: string;
  private initModel?: string;
  private sessionId?: string;
  private pendingRequests = 0;

  constructor(spec: HostSpec, hooks: P.SessionHooks, deps: ClaudeSessionOptions = {}) {
    this.spec = spec;
    this.hooks = hooks;
    this.deps = deps;
    this.archiveSession = deps.archiveSession;
  }

  async open() {
    if (this.opening || this.closed) throw new Error("Claude session cannot be opened twice.");
    this.opening = true;
    const { effort, speed = null } = this.spec;
    const sdkEffort = EFFORTS.find((value) => value === effort);
    const efforts = `Claude effort must be one of ${EFFORTS.join(", ")}.`;
    if (effort !== null && !sdkEffort) throw refuse("invalid_effort", efforts);
    const onlyFast = "Claude speed must be fast (Claude offers fast mode only).";
    if (speed !== null && speed !== "fast") throw refuse("invalid_speed", onlyFast);
    this.fast = speed === "fast";
    // Only a query loaded from the real SDK can use its session store.
    const load =
      this.deps.loadQuery ??
      (async () => {
        const sdk = await import("@anthropic-ai/claude-agent-sdk");
        this.archiveSession ??= sdk.archiveSession;
        return sdk.query;
      });
    const loaded = this.deps.query ? undefined : Promise.resolve().then(load);
    const sdkQuery = this.deps.query ?? (await loaded?.catch(() => undefined));
    if (!sdkQuery) throw new ProviderFailure(missingClaudeSdk(ROOT));
    try {
      return await this.launch(sdkQuery, sdkEffort);
    } catch (error) {
      await this.close().catch(() => undefined);
      if (error instanceof ProviderFailure) throw error;
      throw new ProviderFailure(this.failure ?? transport(), { cause: error });
    }
  }

  private async launch(sdkQuery: ClaudeQuery, sdkEffort: (typeof EFFORTS)[number] | undefined) {
    const { workdir, jobDir, command, configDirEnv, model, resume } = this.spec;
    const env = claudeEnvironment(configDirEnv);
    const permissionMode: Sdk.PermissionMode = this.spec.approvals === "ask" ? "default" : "auto";
    const settingSources: NonNullable<Sdk.Options["settingSources"]> = ["user", "project", "local"];
    const effort = sdkEffort ? { effort: sdkEffort } : {};
    const fastMode = this.fast ? { fastMode: true } : {};
    const shared = { permissionMode, settingSources, additionalDirectories: [jobDir] };
    this.effective = { ...shared, ...(model !== null ? { model } : {}), ...effort, ...fastMode };
    // PROTOCOL: a fresh session picks its ID up front; the SDK refuses sessionId with resume. A resumed
    // session pins the model it last ran on, since system/init only arrives after the first prompt.
    const sessionId = resume ? resume.nativeSessionId : randomUUID();
    this.sessionId = sessionId;
    const pinnedModel = resume?.expectedEffectiveModel ?? null;
    const runModel = pinnedModel ?? model;
    if (this.closed) throw new Error("Claude session closed during launch.");
    const options: Sdk.Options = { ...shared, cwd: workdir, pathToClaudeCodeExecutable: command, env, ...effort };
    Object.assign(options, resume ? { resume: resume.nativeSessionId } : { sessionId });
    Object.assign(options, runModel !== null ? { model: runModel } : {}, this.fast ? { settings: fastMode } : {});
    Object.assign(options, { abortController: this.abort, includePartialMessages: true, canUseTool: this.canUseTool });
    options.spawnClaudeCodeProcess = (spawnOptions) => this.spawnClaude(spawnOptions);
    const query = sdkQuery({ prompt: this.promptStream(), options });
    this.query = query;
    void this.consume(query);
    const failed = this.failed();
    const account = await Promise.race([query.accountInfo(), failed]);
    const refusal = checkClaudeAccount(account);
    if (refusal) throw new ProviderFailure(refusal);
    // SAFETY: the child can load remote managed policy that was not on disk before spawn, so the settings
    // Claude actually loaded are checked again. An SDK that cannot report them is refused.
    const settings = query.getSettings?.().catch(() => undefined) ?? Promise.resolve(undefined);
    const unsafe = checkLoadedClaudeSettings(this.spec, env, await Promise.race([settings, failed]));
    if (unsafe === undefined) throw unverifiedSettings();
    if (unsafe) throw new ProviderFailure(unsafe);
    // supportedModels() is advisory. The provider gets the requested model even on a miss.
    const models = model === null ? [] : await Promise.race([query.supportedModels(), failed]);
    const match = models.find((entry) => entry.value === model || entry.resolvedModel === model);
    const omitted = `Claude's advisory model list omits ${model}.`;
    if (model !== null && !match) this.hooks.emit({ type: "notice", text: omitted });
    const initialized = this.fast ? query.initializationResult?.() : undefined;
    const init = initialized ? await Promise.race([initialized, failed]) : null;
    const slow = this.fast && frames.fastInitRefusal(init, model, match);
    if (slow) throw new ProviderFailure(slow);
    const accountFingerprint = claudeAccountFingerprint(account);
    if (resume) this.verifyResumeIdentity(resume, accountFingerprint);
    if (this.failure || this.closed) throw new ProviderFailure(this.failure ?? transport());
    this.ready = true;
    const resolved = match ? (match.resolvedModel ?? match.value) : null;
    const ready = { model: resolved, account: account.subscriptionType ?? null, effective: this.effective };
    // Only system/init proves which model runs. A resumed session pinned its exact model ID.
    const effectiveModel = this.initModel ?? pinnedModel ?? null;
    const identity = { nativeSessionId: this.identified ?? sessionId, accountFingerprint, effectiveModel };
    return { ...ready, ...(this.fast ? { speed: "fast" } : {}), ...identity };
  }
  private failed(): Promise<never> {
    return this.streamFailure.promise.then((reason) => Promise.reject(new ProviderFailure(reason)));
  }

  async startTurn(_turn: number, text: string, commandId: string) {
    if (!this.ready) throw new ProviderFailure(this.failure ?? transport());
    const valid = commandUuid.safeParse(commandId).success;
    if (!valid) throw refuse("invalid_command_id", "Claude requires a UUID command ID.");
    if (this.active) throw new Error("Claude turn is already active.");
    if (this.fast && this.speedRefused) throw new ProviderFailure(this.speedRefused);
    this.active = new Turn(commandId);
    this.prompts.push(userMessage(commandId, text));
    this.wakePrompt?.();
    // Receipt is confirmed later, by a frame that echoes commandId.
    return { nativeTurnId: commandId, effective: this.effective, confirmed: false };
  }

  // INVARIANT: once a steer is queued the turn cannot end until a result covers its ID or the steer is
  // cancelled, so input never leaks into a later turn.
  async steer(nativeTurnId: string, text: string, commandId: string): Promise<void> {
    const turn = this.active;
    if (!this.ready || !turn || turn.id !== nativeTurnId) throw new SteerRefused("Claude turn is not running.");
    if (turn.interrupted || turn.held) throw new SteerRefused("Claude turn is being interrupted.");
    const fresh = commandUuid.safeParse(commandId).success && !turn.ids.has(commandId);
    if (!fresh) throw new SteerRefused("Claude requires a new UUID command ID.");
    turn.ids.add(commandId);
    this.prompts.push({ ...userMessage(commandId, text), priority: "next" });
    this.wakePrompt?.();
  }

  // IDs no result has covered and no cancellation removed. A failing or interrupted turn waits only on steers.
  private outstanding(turn: Turn, steersOnly = false): string[] {
    const open = (id: string) => !(steersOnly && id === turn.id) && !turn.covered.has(id) && !turn.cancelled.has(id);
    return [...turn.ids].filter(open);
  }
  // Removes steers the SDK has not pulled yet from the local queue. They never run.
  private dropUnyielded(turn: Turn): void {
    for (const id of this.outstanding(turn, true)) {
      if (this.yielded.has(id)) continue;
      const at = this.prompts.findIndex((prompt) => prompt.uuid === id);
      if (at >= 0) this.prompts.splice(at, 1);
      turn.cancelled.add(id);
    }
  }
  // Asks the SDK to drop steers it already took. A missing method, false, or an error leaves it outstanding.
  private async cancelYielded(turn: Turn): Promise<void> {
    const ids = this.outstanding(turn, true).filter((id) => !turn.tried.has(id));
    for (const id of ids) turn.tried.add(id);
    const cancel = async (id: string) => {
      const asked = Promise.resolve().then(() => this.query?.cancelAsyncMessage?.(id));
      if ((await asked.catch(() => false)) === true) turn.cancelled.add(id);
      this.settle(turn);
    };
    await Promise.all(ids.map(cancel));
  }
  private releaseDrain(turn: Turn): void {
    if (!turn.drain || this.outstanding(turn, true).length > 0) return;
    clearTimeout(turn.drain);
    delete turn.drain;
  }
  // Revisits a turn whose last outstanding steer may have settled.
  private settle(turn: Turn): void {
    if (this.active !== turn || this.outstanding(turn, true).length > 0) return;
    this.releaseDrain(turn);
    const deferred = turn.held ? undefined : turn.deferred;
    if (turn.held) this.releaseHeld(turn);
    if (!deferred || this.outstanding(turn).length > 0) return;
    delete turn.deferred;
    this.receiveResult(deferred);
  }
  private startDrain(turn: Turn): void {
    const message = "Claude could not cancel input added by rex-pack send; closed the session";
    const expire = () => {
      if (this.active !== turn) return;
      this.failStream({ class: "provider", code: "claude_steer_uncancelled", message, retryable: false });
      void this.close();
    };
    turn.drain ??= setTimeout(expire, this.deps.drainMs ?? 30_000);
  }
  // Ends the turn with an interrupted or failed status once none of its input can still run.
  private endTurn(turn: Turn, status: "failed" | "interrupted", reason?: Failure): void {
    this.dropUnyielded(turn);
    if (this.outstanding(turn, true).length === 0) {
      this.finishTurn(status, reason);
      return;
    }
    this.startDrain(turn);
    turn.held = { status, failure: reason };
    void this.cancelYielded(turn).then(() => this.releaseHeld(turn));
  }
  private releaseHeld(turn: Turn): void {
    const held = turn.held;
    const settled = this.active === turn && held && this.outstanding(turn, true).length === 0;
    if (settled) this.finishTurn(held.status, held.failure);
  }

  // A repeated interrupt joins the one in flight while it is still settling steers or a steer still
  // needs a result. Otherwise each Ctrl+C sends a fresh SDK interrupt, so a timed-out one can be retried.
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
  private async runInterrupt(turn: Turn): Promise<void> {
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
      if (!turn.interruptSucceeded && turn.interruptsPending === 0) turn.interrupted = false;
    }
  }

  async archive(): Promise<void> {
    const sessionId = this.identified ?? this.sessionId;
    if (sessionId && this.isUsable()) await this.archiveSession?.(sessionId, { dir: this.spec.workdir });
  }

  close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }
  isUsable(): boolean {
    return this.ready && !this.closed && !this.failure;
  }

  // Reports what this session knows about a silent turn. Never sends input.
  async probeTurn(nativeTurnId: string): Promise<P.TurnProbeResult> {
    if (!this.isUsable() || this.exit.code !== null || this.exit.signal !== null) {
      const detail = "Claude SDK process or stream is no longer running";
      return { state: "failed", detail, failure: this.failure ?? transport() };
    }
    const count = this.tools.size;
    const other = this.active?.id !== nativeTurnId;
    if (other) return { state: "unknown", detail: "Claude has no running turn with this ID" };
    if (this.pendingRequests > 0) return { state: "blocked", detail: "Claude is waiting for an approval or an answer" };
    if (count > 0) return { state: "active", detail: `Claude is running ${count === 1 ? "a tool" : `${count} tools`}` };
    return { state: "unknown", detail: "Claude process is running, but no tool is in progress" };
  }

  // A resumed session must run as the recorded account. Its session ID and model are checked against
  // system/init now if it already arrived, else when it does.
  private verifyResumeIdentity(resume: NonNullable<HostSpec["resume"]>, fingerprint: string | null): void {
    const expected = resume.expectedAccountFingerprint ?? null;
    if (expected !== null && fingerprint !== expected) {
      const message = fingerprint
        ? "Claude is signed in to a different account than the session being resumed."
        : "Claude did not report enough account detail to confirm the resumed session's account.";
      throw refuse("resume_identity_mismatch", message);
    }
    const mismatch =
      this.identified !== undefined && frames.resumeMismatch(this.spec.resume, this.identified, this.initModel);
    if (mismatch) throw new ProviderFailure(mismatch);
  }

  // Reads the transcript to learn what became of the turn. Never sends input; empty is "unknown".
  async inspectTurn(_nativeTurnId: string | null, commandId: string, steerIds?: readonly string[]) {
    const unknown = (detail: string): P.TurnInspection => ({ state: "unknown", detail });
    const sessionId = this.spec.resume?.nativeSessionId ?? this.identified ?? this.sessionId;
    if (!sessionId) return unknown("Claude session ID is not known");
    const sdk = () => import("@anthropic-ai/claude-agent-sdk").then((module) => module.getSessionMessages);
    const own = this.deps.getSessionMessages;
    const read = own ?? (await sdk().catch(() => null));
    if (read === undefined) return unknown("this Claude SDK cannot read session transcripts");
    const reading = read && Promise.resolve().then(() => read(sessionId, { dir: this.spec.workdir }));
    const messages = await reading?.catch(() => null);
    if (!messages) return unknown("could not read the Claude session transcript");
    return frames.inspectClaudeTranscript(messages, commandId, new Set(steerIds ?? []));
  }

  // Re-reads the signed-in account and the model system/init last reported.
  async verifyIdentity(): Promise<{ accountFingerprint: string | null; effectiveModel: string | null }> {
    if (!this.query || !this.isUsable()) throw new ProviderFailure(this.failure ?? transport());
    const account = await Promise.race([this.query.accountInfo(), this.failed()]);
    return { accountFingerprint: claudeAccountFingerprint(account), effectiveModel: this.initModel ?? null };
  }

  private async shutdown(): Promise<void> {
    this.closed = true;
    if (this.active?.drain) clearTimeout(this.active.drain);
    this.streamFailure.resolve(transport());
    this.stopPrompts();
    this.abort.abort();
    try {
      this.query?.close();
    } finally {
      if (this.group) await reapGroup(this.group, 1750, true);
    }
  }
  private stopPrompts(): void {
    this.ready = false;
    this.prompts.length = 0;
    this.wakePrompt?.();
  }
  private async *promptStream(): AsyncIterable<Sdk.SDKUserMessage> {
    // Only startTurn can enqueue, and only a successful open enables startTurn.
    while (!this.closed && !this.failure) {
      const next = this.prompts.shift();
      if (next) {
        this.yielded.add(next.uuid!);
        yield next;
        continue;
      }
      await new Promise<void>((wake) => {
        this.wakePrompt = wake;
      });
      delete this.wakePrompt;
    }
  }

  private spawnClaude(options: Sdk.SpawnOptions): Sdk.SpawnedProcess {
    if (this.closed || this.group) throw new Error("Claude subprocess cannot be started.");
    const { command, args, env, signal, cwd = this.spec.workdir } = options;
    try {
      assertClaudeWritableSettings(this.spec, cwd, env);
    } catch (error) {
      if (error instanceof ProviderFailure) this.failStream(error);
      throw error;
    }
    const child = spawn(command, args, { cwd, env, signal, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    child.stderr.resume(); // drained, so settings or secrets never reach structured events
    child.on("exit", (code, exitSignal) => {
      this.exit = { code, signal: exitSignal };
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      const code = error.code ? { code: error.code } : {};
      if (!this.closed) this.failStream(classifyClaudeFailure({ transport: true, ...code }));
    });
    if (child.pid === undefined) return child;
    let identity: ReturnType<typeof processInfo> = null;
    try {
      identity = processInfo(child.pid);
    } finally {
      if (identity?.pgid !== child.pid) child.kill("SIGTERM");
    }
    if (!identity || identity.pgid !== child.pid) throw new Error("Could not verify Claude's detached process group.");
    this.group = { pid: child.pid, ...identity };
    this.hooks.emit({ type: "spawned", ...this.group });
    return child;
  }

  private canUseTool: Sdk.CanUseTool = async (tool, input, options) => {
    const turn = this.active;
    if (options.signal.aborted || !this.ready || !turn) return cancelled;
    const question = tool === "AskUserQuestion";
    const questions = question ? frames.claudeQuestions(input) : null;
    if (question && !questions) return { behavior: "deny", message: "Claude sent invalid questions." };
    const { jobDir, workdir } = this.spec;
    const target = input.file_path;
    const ids = { nativeId: options.requestId ?? options.toolUseID, nativeTurnId: turn.id };
    if (!options.matchedAskRule && allowsClaudeReportWrite(jobDir, tool, target) && logReportWrite(jobDir, target)) {
      this.hooks.policyDecision({ outcome: "approve", method: tool, ...ids });
      this.hooks.emit({ type: "notice", text: `Approved report write by policy: ${JSON.stringify(target)}` });
      return { behavior: "allow", updatedInput: input };
    }
    const draft = frames.claudeRequestDraft(tool, input, options, workdir)(ids, questions);
    const decision = await this.ask(draft, options.signal);
    if (!decision || options.signal.aborted || decision.kind === "cancel") return cancelled;
    if (decision.kind === "deny") return { behavior: "deny", message: decision.message ?? "Denied." };
    if (decision.kind === "approve" && !question) return { behavior: "allow", updatedInput: input };
    const texts = new Map(questions?.map(({ id, text }) => [id, text]));
    const answers = decision.kind === "answer" ? Object.entries(decision.answers) : [];
    if (answers.length && answers.every(([id, text]) => texts.has(id) && typeof text === "string")) {
      const nativeAnswers = Object.fromEntries(answers.map(([id, text]) => [texts.get(id), text]));
      return { behavior: "allow", updatedInput: { questions: input.questions, answers: nativeAnswers } };
    }
    return { behavior: "deny", message: "Decision does not match the Claude request." };
  };
  private async ask(draft: P.RequestDraft, signal: AbortSignal): Promise<P.Decision | undefined> {
    const withdraw = () => this.hooks.emit({ type: "request.withdrawn", nativeId: draft.nativeId });
    signal.addEventListener("abort", withdraw, { once: true });
    this.pendingRequests++;
    try {
      return await this.hooks.request(draft, signal).catch(() => undefined);
    } finally {
      this.pendingRequests--;
      signal.removeEventListener("abort", withdraw);
    }
  }

  private async consume(query: Running): Promise<void> {
    const drained = (async () => {
      for await (const frame of query) {
        if (this.closed || this.failure) return;
        this.receive(frame);
      }
    })();
    // A broken stream ends like a finished one: Claude went away.
    await drained.catch(() => undefined);
    if (!this.closed) this.failStream(transport(), "crash");
  }

  // `crash`: the SDK stream ended (Claude went away). `refuse`: a resumed session's identity was wrong.
  private failStream(reason: Failure, how: "fault" | "crash" | "refuse" = "fault"): void {
    if (this.failure) return;
    const wasReady = this.ready;
    this.failure = reason;
    this.streamFailure.resolve(reason);
    this.stopPrompts();
    // A mid-turn crash reports only the exit, so the host records the turn as interrupted and resumable.
    if (how === "crash" && wasReady && this.active) this.finishTurn("interrupted", undefined, undefined, false);
    else this.finishTurn("failed", reason);
    if (how === "refuse") this.abort.abort();
    if (wasReady) this.hooks.emit({ type: "exited", ...this.exit, stderrTail: "" });
  }

  private receiveInit(sessionId: string, initModel: unknown): boolean {
    const model = typeof initModel === "string" && initModel ? initModel : undefined;
    const changed = sessionId !== this.identified || (model !== undefined && model !== this.initModel);
    this.identified = sessionId;
    if (model !== undefined) this.initModel = model;
    const identified = { type: "session.identified", nativeSessionId: sessionId } as const;
    if (changed && this.ready) this.hooks.emit({ ...identified, ...(model ? { effectiveModel: model } : {}) });
    const mismatch = frames.resumeMismatch(this.spec.resume, sessionId, model);
    if (mismatch) this.failStream(mismatch, "refuse");
    return !mismatch;
  }
  private receive(frame: Sdk.SDKMessage): void {
    const init = frame.type === "system" && frame.subtype === "init" && frame.session_id;
    if (init && !this.receiveInit(frame.session_id, frame.model)) return;
    if (frame.type === "result") {
      this.receiveResult(frame);
      return;
    }
    const ids = "user_message_uuids" in frame || "user_message_uuid" in frame ? frames.sentIds(frame) : [];
    const turn = this.active;
    if (ids.length) this.echoed = (turn && ids.find((id) => turn.ids.has(id))) ?? ids.at(-1)!;
    // A frame with no IDs belongs to the active turn unless an earlier frame echoed another turn's ID.
    const echoedOther = this.echoed !== undefined && !turn?.ids.has(this.echoed);
    const mine = ids.length ? ids.some((id) => turn?.ids.has(id)) : !echoedOther;
    if (!turn || !mine) return;
    // Only a top-level reply that echoes the turn's own ID proves receipt. Synthetic error frames don't.
    const echo = ids.includes(turn.id);
    if (frame.type === "stream_event") {
      if (echo && frame.parent_tool_use_id === null) this.confirm(turn, "stream_echo");
      const { event } = frame;
      const delta = event.type === "content_block_delta" && event.delta.type === "text_delta" ? event.delta : null;
      if (delta) this.hooks.emit({ type: "text.delta", nativeTurnId: turn.id, text: delta.text });
    }
    const limit = frame.type === "rate_limit_event" ? frame.rate_limit_info : undefined;
    if (limit?.status === "rejected" && limit.resetsAt !== undefined) turn.rejectedResetAt = limit.resetsAt;
    if (frame.type === "assistant") this.receiveAssistant(turn, frame, echo);
    if (frame.type === "user") this.receiveToolResults(turn, frame);
  }
  private receiveAssistant(turn: Turn, frame: Extract<Sdk.SDKMessage, { type: "assistant" }>, echo: boolean): void {
    const nativeTurnId = turn.id;
    const { content, model, usage } = frame.message;
    if (frame.parent_tool_use_id === null) {
      if (echo && !frame.error && model !== "<synthetic>") this.confirm(turn, "assistant_echo");
      const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
      if (frame.error) turn.error = frame.error;
      if (frame.error && text) turn.errorText = text;
      if (model && model !== "<synthetic>" && model !== turn.model) {
        turn.model = model;
        this.hooks.emit({ type: "model", nativeTurnId, model });
      }
      const speed = asRecord(usage)?.speed;
      if (this.fast && typeof speed === "string" && speed) turn.usageSpeeds.add(speed);
    }
    for (const block of content) {
      if (block.type === "text") this.hooks.emit({ type: "message", nativeTurnId, text: block.text });
      if (block.type !== "tool_use") continue;
      const meta = frames.claudeToolMeta(block.name, block.input);
      this.tools.set(block.id, meta);
      const started = { nativeTurnId, id: block.id, title: meta.title, status: "started" } as const;
      this.hooks.emit({ type: "tool", ...started, ...meta.fields });
    }
  }
  private receiveToolResults(turn: Turn, frame: Extract<Sdk.SDKMessage, { type: "user" }>): void {
    const content = Array.isArray(frame.message.content) ? frame.message.content : [];
    const results = content.flatMap((block) => (block.type === "tool_result" ? [block] : []));
    // A frame-level tool_use_result describes a block only when the frame carries exactly one result.
    const raw = results.length === 1 ? asRecord(frame.tool_use_result) : undefined;
    const result = raw?.detachedToolCall === true ? undefined : raw;
    for (const block of results) {
      const meta = this.tools.get(block.tool_use_id);
      if (!meta) continue;
      this.tools.delete(block.tool_use_id);
      const done = frames.claudeToolCompletion(meta.title, block, result);
      const fields = sanitizeToolOptionalFields({ ...meta.fields, ...done });
      const event = { nativeTurnId: turn.id, id: block.tool_use_id, title: meta.title, ...fields };
      this.hooks.emit({ type: "tool", ...event, status: block.is_error ? "failed" : "completed" });
    }
  }
  private confirm(turn: Turn, evidence: P.TurnConfirmationEvidence): void {
    if (turn.confirmed) return;
    turn.confirmed = true;
    this.hooks.emit({ type: "turn.confirmed", nativeTurnId: turn.id, evidence });
  }

  private receiveResult(frame: Result): void {
    const turn = this.active;
    const hasEcho = frame.user_message_uuids !== undefined || frame.user_message_uuid !== undefined;
    const echoed = frames.sentIds(frame);
    // An echoed result for another turn is unrelated or a replay.
    if (!turn || (hasEcho && !echoed.some((id) => turn.ids.has(id)))) return;
    // Only a result can cover an ID. A replay of the original ID covers that ID alone.
    for (const id of echoed) if (turn.ids.has(id)) turn.covered.add(id);
    // A delivery failure can echo the queued ID too; only a clean success confirms receipt.
    const success = !frame.is_error && frame.subtype === "success";
    if (echoed.includes(turn.id) && success) this.confirm(turn, "result_echo");
    this.releaseDrain(turn);
    const code = turn.error ?? (frame.subtype !== "success" ? frame.startup_failure_reason : undefined);
    const apiStatus = "api_error_status" in frame ? frame.api_error_status : undefined;
    const status = typeof apiStatus === "number" ? apiStatus : undefined;
    const aborted = frame.terminal_reason === "aborted_streaming" || frame.terminal_reason === "aborted_tools";
    const interrupted = aborted || (turn.interrupted && frame.is_error && code === undefined && status === undefined);
    const { fast_mode_state: state, fast_mode_disabled_reason: reason } = frame;
    if (this.fast && ((state !== undefined && state !== "on") || reason)) {
      turn.downgrade ??= { state, reason };
      this.speedRefused = frames.fastDowngrade(state, reason);
    }
    if (turn.held) this.releaseHeld(turn);
    else if (hasEcho && interrupted) this.endTurn(turn, "interrupted");
    else if (!hasEcho || !success) this.endTurn(turn, "failed", frames.resultFailure(frame, turn, { code, status }));
    else if (this.fast || this.outstanding(turn).length > 0) this.finishSuccess(turn, frame);
    else this.finishTurn("completed");
  }

  // A success result waits while steers are outstanding. In fast mode an earlier result's downgrade in
  // this host turn still counts when the last result looks clean.
  private finishSuccess(turn: Turn, frame: Result): void {
    const resultSpeed = asRecord(frame.usage)?.speed;
    if (this.fast && typeof resultSpeed === "string" && resultSpeed) turn.usageSpeeds.add(resultSpeed);
    if (this.outstanding(turn).length > 0) {
      turn.deferred = frame;
      return;
    }
    const { fast_mode_state: state, fast_mode_disabled_reason: reason } = frame;
    const own = (state !== undefined && state !== "on") || reason;
    const seen = own || !turn.downgrade ? { state, reason } : turn.downgrade;
    const verdict = this.fast ? frames.fastTurnVerdict([...turn.usageSpeeds], seen.state, seen.reason) : null;
    if (verdict) this.speedRefused = verdict.failure;
    if (verdict) this.finishTurn("failed", verdict.failure, verdict.report);
    else this.finishTurn("completed", undefined, this.fast ? { speed: "fast" } : undefined);
  }

  // `report: false` clears the turn without a turn.ended: the provider's exit reports it instead.
  private finishTurn(status: Ending, reason?: Failure, speed?: frames.SpeedReport, report = true) {
    const turn = this.active;
    if (!turn) return;
    delete this.active;
    delete this.echoed;
    if (turn.drain) clearTimeout(turn.drain);
    for (const id of turn.ids) this.yielded.delete(id);
    this.tools.clear();
    const ended = { nativeTurnId: turn.id, status, ...(reason ? { failure: reason } : {}), ...speed };
    if (report) this.hooks.emit({ type: "turn.ended", ...ended });
  }
}
