import { createHash } from "node:crypto";
import { z } from "zod";
import type { HostSpec } from "../protocol/host.ts";
import type * as Session from "../protocol/session.ts";
import { Failure, STEER_DEADLINE_MS, SteerRefused, sanitizeToolOptionalFields } from "../protocol/session.ts";
import { UNSAFE_NAME_RE } from "../ui/format.ts";
import { type ApprovalMethod, isApprovalMethod, mcpElicitation, planRequest, threadConfig } from "./codex-requests.ts";
import { classifyCodexError } from "./errors.ts";
import { RpcError, type RpcId, RpcTransportError } from "./jsonrpc.ts";
import { parseResetTime } from "./reset-time.ts";
import { RpcProcess } from "./rpc-process.ts";
import { asRecord, checked, childEnv, PACKAGE_VERSION, str } from "./shared.ts";
import { collectSafePaths, exitDetails, isNoMatchSearchCommand, summarizeSafeCommand } from "./tool-summary.ts";

const LABEL = "Codex app-server";
const text = z.string();
const optionalText = text.nullish();
const object = z.record(text, z.unknown());
const id = text.min(1);
const account = z.object({ type: id, planType: optionalText, email: optionalText }).nullable();
const routing = z.object({ chatgptAccountId: z.unknown().optional() }).nullish();
const accountSchema = z.object({ account, requiresOpenaiAuth: z.boolean(), workspaceRouting: routing });

/** A private, stable digest of the signed-in account and workspace. Null when Codex reports too little. */
function codexAccountFingerprint(read: z.infer<typeof accountSchema>): string | null {
  const routed = read.workspaceRouting?.chatgptAccountId;
  const chatgptAccountId = typeof routed === "string" && routed !== "" ? routed : null;
  const email = read.account?.email || null;
  if (chatgptAccountId === null && email === null) return null;
  const parts = ["codex", read.account?.type ?? null, read.account?.planType ?? null, email, chatgptAccountId];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
const sandbox = z.looseObject({ type: id, networkAccess: z.boolean().optional() });
const settings = { approvalPolicy: z.union([text, object]), approvalsReviewer: id, reasoningEffort: optionalText };
const threadFields = { thread: z.object({ id }), model: id, modelProvider: id, cwd: optionalText, sandbox };
const threadSchema = z.object({ ...threadFields, ...settings, serviceTier: optionalText });
type Thread = z.infer<typeof threadSchema>;
const efforts = z.array(z.object({ reasoningEffort: id }));
const tiers = { serviceTiers: z.array(z.object({ id })).optional(), additionalSpeedTiers: z.array(text).optional() };
const catalogEntry = z.object({ id, model: id, supportedReasoningEfforts: efforts, ...tiers });
type Catalog = z.infer<typeof catalogEntry>[];
const modelListSchema = z.object({ data: z.array(catalogEntry), nextCursor: id.nullish() });
const turnStatus = z.enum(["completed", "interrupted", "failed"]);
const completedSchema = z.object({ threadId: id, turn: z.object({ id, status: turnStatus, error: object.nullish() }) });
const readTurn = z.looseObject({ id, status: text, error: object.nullish() });
const readThread = z.looseObject({ model: optionalText, turns: z.array(readTurn).nullish() });
const threadReadSchema = z.object({ thread: readThread });
const [PROBE_TIMEOUT_MS, HISTORY_PAGE_LIMIT] = [10_000, 100];
// PROTOCOL: Codex 0.172 history. A turn's `itemsView` says how much of `items` it carries; anything short
// of "full" is listed with thread/items/list, whose entries wrap each item in `item`. Turns without
// `itemsView` count as full only when they carry items.
const historyItem = z.looseObject({ type: text, clientId: optionalText });
type HistoryItem = z.infer<typeof historyItem>;
const itemsView = z.enum(["notLoaded", "summary", "full"]).nullish().catch(null);
const historyTurn = readTurn.extend({ items: z.array(historyItem).nullish(), itemsView });
type HistoryTurn = z.infer<typeof historyTurn>;
const turnsPageSchema = z.looseObject({ data: z.array(historyTurn), nextCursor: id.nullish() });
const resumedThread = z.looseObject({ turns: z.array(historyTurn).nullish() });
const resumeHistorySchema = z
  .looseObject({ thread: resumedThread, turnsBackwardsCursor: id.nullish() })
  .extend({ initialTurnsPage: turnsPageSchema.nullish() });
const itemEntry = z.looseObject({ item: historyItem });
const itemsPageSchema = z.looseObject({ data: z.array(itemEntry), nextCursor: id.nullish() });
const toolItem = z.looseObject({ id, type: id, status: optionalText });
type ToolItem = z.infer<typeof toolItem>;
const patches = z.array(z.object({ path: text, kind: z.object({ move_path: optionalText }).optional() }));
const windowSchema = z.object({ usedPercent: z.number(), resetsAt: z.number().nullish() });
const individualLimit = z.object({ remainingPercent: z.number(), resetsAt: z.number() }).nullish();
const limits = z.object({ primary: windowSchema.nullish(), secondary: windowSchema.nullish(), individualLimit });
const settingsSchema = z.object({ threadId: id, threadSettings: object });
type Page<T> = { data: T[]; nextCursor?: string | null | undefined };
type Found = { turn?: HistoryTurn; complete: boolean };

const fail = (kind: Failure["class"], message: string, code: string | null = null): Failure =>
  ({ class: kind, message, code, retryable: false }) as Failure;
const resumeMismatch = (message: string) => fail("provider", message, "resume_identity_mismatch");
const transport = (message: string) => classifyCodexError(new RpcTransportError(message));
const notRunning = () => transport(`${LABEL} is not running`);
const unreadable = (error: unknown) => `Could not read Codex thread history: ${classifyCodexError(error).message}`;
// Codex documents "fast" as the legacy spelling of the "priority" tier.
const satisfiesSpeed = (req: string, tier: string | null) =>
  !!tier && (tier === req || (req === "fast" && tier === "priority"));
const nativeRequestId = (value: RpcId) => JSON.stringify(value);
const inputOf = (input: string) => [{ type: "text", text: input, text_elements: [] }];
const find = (models: Catalog, name: string) => models.find((entry) => entry.id === name || entry.model === name);
const rethrow = (error: unknown) => Promise.reject(classifyCodexError(error));
const refusal = (e: unknown) => (e instanceof RpcError ? new SteerRefused(classifyCodexError(e).message) : e);
const CAPABILITIES = { approvals: true, questions: true, interrupt: true };
const said = (what: string) => `Codex reports the turn ${what}`;
const withFailure = (failure: Failure | undefined) => (failure ? { failure } : {});

class CodexSession implements Session.ProviderSession {
  private readonly spec: HostSpec;
  private readonly hooks: Session.SessionHooks;
  private proc: RpcProcess | undefined;
  private closed = false;
  private threadId: string | undefined;
  private threadModel: string | undefined;
  private rerouted = false;
  private starting: Promise<unknown> | undefined;
  private activeTurn: string | undefined;
  private earlyFrames: (() => void)[] | undefined;
  private reconciling = false;
  private resumedHistory: z.infer<typeof resumeHistorySchema> | undefined;
  private terminal: Promise<void> | undefined;
  private readonly filePaths = new Map<string, string[]>();
  private readonly requestedSpeed: string | null;
  private currentServiceTier: string | null = null;
  private turnServiceTier: string | null = null;
  private readonly startupTiers = new Map<string, string | null>();
  private catalog: Catalog | undefined;
  constructor(spec: HostSpec, hooks: Session.SessionHooks) {
    this.spec = spec;
    this.hooks = hooks;
    this.requestedSpeed = spec.speed ?? null;
  }
  readonly capabilities: Session.Capabilities = { ...CAPABILITIES, modelList: "advisory" };
  private async call<T>(schema: z.ZodType<T>, method: string, params: unknown, timeoutMs?: number): Promise<T> {
    const rpc = this.proc?.rpc;
    if (!rpc) throw new RpcTransportError(`${LABEL} is not running`);
    return checked(schema, await rpc.call(method, params, timeoutMs), method, LABEL);
  }
  async open() {
    if (this.proc || this.closed) throw transport("Codex session can only be opened once");
    const env = childEnv();
    if (this.spec.configDirEnv === null) delete env.CODEX_HOME;
    else env.CODEX_HOME = this.spec.configDirEnv;
    const { command, workdir: cwd } = this.spec;
    const proc = new RpcProcess({
      ...{ label: LABEL, command, args: ["app-server"], cwd, env, versioned: false, faultDelayMs: 25 },
      emit: (event) => this.hooks.emit(event),
      notification: (method, params) => this.notification(method, params),
      request: (method, params, requestId, signal) => this.request(method, params, requestId, signal),
      onFault: (error) => this.hooks.emit({ type: "notice", text: error.message }),
      beforeExitEvent: () => this.terminal,
    });
    this.proc = proc;
    try {
      const clientInfo = { name: "rex-pack", title: "rex-pack", version: PACKAGE_VERSION };
      const capabilities = { experimentalApi: true, requestAttestation: false };
      const server = await this.call(z.object({ userAgent: text }), "initialize", { clientInfo, capabilities });
      proc.rpc.notify("initialized");
      const accountRead = await this.call(accountSchema, "account/read", { refreshToken: false });
      const { account } = accountRead;
      if (account === null && accountRead.requiresOpenaiAuth)
        throw fail("sign_in", "Codex is not signed in. Run codex login.", "unauthorized");
      const accountFingerprint = codexAccountFingerprint(accountRead);
      const thread = await this.startThread(accountFingerprint);
      const warnings = await this.validateModel(thread);
      const applied = this.currentServiceTier;
      if (this.requestedSpeed !== null && !satisfiesSpeed(this.requestedSpeed, applied)) {
        // The catalog only adds context. A lookup failure must not hide the speed error.
        const entry = find(await this.loadCatalog().catch(() => []), thread.model);
        const offered = [...(entry?.serviceTiers ?? []).map((tier) => tier.id), ...(entry?.additionalSpeedTiers ?? [])];
        const offers = offered.length > 0 ? ` (offers: ${[...new Set(offered)].join(", ")})` : "";
        const message = `Codex did not apply service tier ${this.requestedSpeed} to model ${thread.model}`;
        throw fail("model_unavailable", `${message} (applied: ${applied ?? "none"})${offers}`, "speed_unavailable");
      }
      this.threadModel = thread.model;
      const { model, modelProvider, approvalPolicy, approvalsReviewer, sandbox } = thread;
      const reported = { cwd: thread.cwd ?? null, approvalPolicy, approvalsReviewer, sandbox };
      const extra = { ...(applied !== null ? { serviceTier: applied } : {}), ...(warnings.length ? { warnings } : {}) };
      const reasoningEffort = thread.reasoningEffort ?? null;
      const effective = { userAgent: server.userAgent, modelProvider, ...reported, reasoningEffort, ...extra };
      const ids = { nativeSessionId: thread.thread.id, accountFingerprint, effectiveModel: model };
      const speed = this.requestedSpeed !== null || applied !== null ? { speed: applied } : {};
      return { model, ...ids, ...speed, account: account?.planType ?? account?.type ?? null, effective };
    } catch (error) {
      const parsed = Failure.safeParse(error);
      const failure = parsed.success ? parsed.data : await this.failure(error);
      proc.closeAfterFault();
      throw failure;
    }
  }
  private async startThread(accountFingerprint: string | null): Promise<Thread> {
    const approvalsReviewer = this.spec.approvals === "ask" ? "user" : "auto_review";
    const resume = this.spec.resume;
    const expected = resume?.expectedAccountFingerprint ?? null;
    const vague = "Codex did not report enough account detail to confirm the resumed thread's account.";
    const other = "Codex is signed in to a different account or workspace than the thread being resumed.";
    if (expected !== null && accountFingerprint !== expected) throw resumeMismatch(accountFingerprint ? other : vague);
    if (resume) [this.earlyFrames, this.reconciling] = [[], true];
    const method = resume ? "thread/resume" : "thread/start";
    const target = resume ? { threadId: resume.nativeSessionId } : {};
    const model = this.spec.model === null ? {} : { model: this.spec.model };
    const tier = this.requestedSpeed !== null ? { serviceTier: this.requestedSpeed } : {};
    const config = threadConfig(this.spec.boardQuestions);
    const policy = { approvalPolicy: "on-request", approvalsReviewer, sandbox: "workspace-write", config };
    const params = { ...target, cwd: this.spec.workdir, ...model, ...policy, ...tier };
    const started = await this.call(z.unknown(), method, params);
    const thread = checked(threadSchema, started, method, LABEL);
    if (resume && thread.thread.id !== resume.nativeSessionId)
      throw resumeMismatch(`Codex resumed thread ${thread.thread.id}, not ${resume.nativeSessionId}.`);
    const expectedModel = resume?.expectedEffectiveModel ?? null;
    if (expectedModel !== null && thread.model !== expectedModel)
      throw resumeMismatch(`Codex now runs model ${thread.model}, not ${expectedModel} as the resumed thread did.`);
    if (resume) this.resumedHistory = resumeHistorySchema.safeParse(started).data;
    const { approvalPolicy, sandbox } = thread;
    const workspaceWrite = sandbox.type === "workspaceWrite" && sandbox.networkAccess === false;
    if (approvalPolicy !== "on-request" || thread.approvalsReviewer !== approvalsReviewer || !workspaceWrite) {
      const policy = `on-request approval with reviewer ${approvalsReviewer} and workspace-write sandboxing`;
      throw fail("provider", `Codex did not enable ${policy}.`);
    }
    // Settings notifications can arrive in the same chunk as the thread/start response.
    const early = this.startupTiers.get(thread.thread.id);
    this.currentServiceTier = early !== undefined ? early : thread.serviceTier || null;
    this.startupTiers.clear();
    this.threadId = thread.thread.id;
    return thread;
  }
  async startTurn(_turn: number, input: string, commandId: string) {
    if (!this.isUsable()) throw transport("Codex session is closed");
    if (this.reconciling && !this.activeTurn) this.endReconciliation();
    if (this.earlyFrames || this.activeTurn || this.terminal) throw fail("provider", "A Codex turn is already active");
    if (this.requestedSpeed !== null && !satisfiesSpeed(this.requestedSpeed, this.currentServiceTier)) {
      const now = this.currentServiceTier ?? "none";
      const message = `Codex service tier ${this.requestedSpeed} is no longer applied (now ${now}). No turn was sent.`;
      throw fail("model_unavailable", message, "speed_unavailable");
    }
    this.turnServiceTier = this.currentServiceTier;
    const tmp = { excludeSlashTmp: false, excludeTmpdirEnvVar: false };
    const sandboxPolicy = { type: "workspaceWrite", writableRoots: [this.spec.jobDir], networkAccess: false, ...tmp };
    const effective = { ...(this.spec.effort === null ? {} : { effort: this.spec.effort }), sandboxPolicy };
    this.earlyFrames = [];
    // Codex stores clientUserMessageId on the user message, so history can show whether this input arrived.
    const params = { threadId: this.threadId, input: inputOf(input), clientUserMessageId: commandId, ...effective };
    const starting = this.call(z.object({ turn: z.object({ id }) }), "turn/start", params);
    this.starting = starting;
    try {
      const { turn } = await starting;
      this.activeTurn = turn.id;
      setImmediate(() => {
        if (this.rerouted && this.threadModel) {
          this.rerouted = false;
          this.hooks.emit({ type: "model", nativeTurnId: turn.id, model: this.threadModel });
        }
        this.flushEarlyFrames();
      });
      return { nativeTurnId: turn.id, effective, confirmed: true };
    } catch (error) {
      this.flushEarlyFrames();
      const failure = await this.failure(error);
      if (failure.class === "transport") this.proc?.closeAfterFault();
      throw failure;
    } finally {
      this.starting = undefined;
    }
  }
  // Resolves only when Codex confirms the input joined this exact turn. Codex checks expectedTurnId,
  // so an RPC refusal means the input was not taken; a timeout or transport error is unknown.
  async steer(nativeTurnId: string, input: string, _commandId: string): Promise<void> {
    if (!this.isUsable() || this.starting || this.terminal || this.activeTurn !== nativeTurnId)
      throw new SteerRefused("Codex turn is not running; send again to start a new turn");
    const params = { threadId: this.threadId, expectedTurnId: nativeTurnId, input: inputOf(input) };
    const steered = this.call(z.object({ turnId: id }), "turn/steer", params, STEER_DEADLINE_MS);
    const { turnId } = await steered.catch((error) => Promise.reject(refusal(error)));
    if (turnId !== nativeTurnId) throw new Error(`Codex took the input for turn ${turnId}, not ${nativeTurnId}`);
  }
  async interrupt(): Promise<void> {
    await this.starting?.catch(() => undefined);
    if (!this.activeTurn || !this.proc?.usable) return;
    const params = { threadId: this.threadId, turnId: this.activeTurn };
    await this.proc.rpc.call("turn/interrupt", params, 4_000).catch(rethrow);
  }
  async archive(): Promise<void> {
    if (this.threadId && this.proc?.usable)
      await this.proc.rpc.call("thread/archive", { threadId: this.threadId }, 1_500);
  }
  close(): Promise<void> {
    this.closed = true;
    return this.proc?.close() ?? Promise.resolve();
  }
  isUsable(): boolean {
    return !this.closed && this.threadId !== undefined && !!this.proc?.usable;
  }
  async probeTurn(nativeTurnId: string): Promise<Session.TurnProbeResult> {
    if (!this.isUsable()) return { state: "failed", detail: `${LABEL} is not running`, failure: notRunning() };
    const params = { threadId: this.threadId, includeTurns: true };
    const read = await this.call(threadReadSchema, "thread/read", params, PROBE_TIMEOUT_MS).catch(unreadable);
    if (typeof read === "string") return { state: "unknown", detail: read };
    const turn = read.thread.turns?.find((entry) => entry.id === nativeTurnId);
    if (!turn) return { state: "unknown", detail: "Codex thread history does not list this turn" };
    if (turn.status === "inProgress") return { state: "active", detail: said("is still in progress") };
    const known = ["failed", "interrupted", "completed"].includes(turn.status);
    if (!known) return { state: "unknown", detail: `Codex reports turn status ${turn.status}` };
    const failure = turn.status === "failed" && turn.error ? await this.failure(turn.error) : undefined;
    const wasActive = this.activeTurn === nativeTurnId;
    if (wasActive) this.endTurn();
    if (turn.status === "failed") return { state: "failed", detail: said("failed"), ...withFailure(failure) };
    if (turn.status === "interrupted") return { state: "failed", detail: said("was interrupted") };
    // The completion was lost. Deliver it after the host logs this probe, so the next turn can start.
    if (wasActive) setImmediate(() => this.hooks.emit({ type: "turn.ended", nativeTurnId, status: "completed" }));
    return { state: "unknown", detail: "Codex reports the turn completed, but its completion never arrived" };
  }
  // PROTOCOL: matches the turn by native ID or by the clientUserMessageId sent with it. Never sends input.
  // A turn still in progress on a resumed thread becomes the active turn, so its buffered events flow.
  async inspectTurn(nativeTurnId: string | null, commandId: string): Promise<Session.TurnInspection> {
    let found: Found | string = `${LABEL} is not running`;
    if (this.isUsable()) found = await this.findHistoryTurn(nativeTurnId, commandId).catch(unreadable);
    const turn = typeof found === "string" ? undefined : found.turn;
    if (turn?.status === "inProgress") {
      if (this.reconciling && !this.activeTurn) {
        this.activeTurn = turn.id;
        this.reconciling = false;
        setImmediate(() => this.flushEarlyFrames());
      }
      return { state: "running", nativeTurnId: turn.id, detail: said("is still in progress") };
    }
    this.endReconciliation();
    if (typeof found === "string") return { state: "unknown", detail: found };
    if (!turn && found.complete)
      return { state: "not_found", detail: "Codex thread history has no turn for this input" };
    if (!turn) return { state: "unknown", detail: "Codex thread history could not be read in full" };
    const ids = { nativeTurnId: turn.id };
    if (turn.status === "completed") return { state: "completed", ...ids };
    if (turn.status === "interrupted") return { state: "interrupted", ...ids, detail: said("was interrupted") };
    if (turn.status !== "failed")
      return { state: "unknown", ...ids, detail: `Codex reports turn status ${turn.status}` };
    const failure = turn.error ? await this.failure(turn.error) : undefined;
    return { state: "failed", ...ids, detail: said("failed"), ...withFailure(failure) };
  }
  private endReconciliation(): void {
    if (!this.reconciling) return;
    this.reconciling = false;
    this.flushEarlyFrames();
  }
  // PROTOCOL: searches history newest first: the turns the thread/resume reply carried, then pages backwards
  // with thread/turns/list from its turnsBackwardsCursor, or from the newest turn when there is none.
  private async findHistoryTurn(nativeTurnId: string | null, commandId: string): Promise<Found> {
    const resumed = this.resumedHistory;
    this.resumedHistory = undefined;
    const checkedTurns = new Set<string>();
    let complete = true;
    const scan = async (newestFirst: HistoryTurn[]) => {
      const fresh = newestFirst.filter((turn) => !checkedTurns.has(turn.id));
      for (const turn of fresh) checkedTurns.add(turn.id);
      const match = await this.matchTurn(fresh, nativeTurnId, commandId);
      complete &&= match.complete;
      return match.turn;
    };
    const carried = [...(resumed?.thread.turns ?? [])].reverse();
    const initial = resumed?.initialTurnsPage;
    let found = (await scan(carried)) ?? (initial ? await scan(initial.data) : undefined);
    if (found) return { turn: found, complete: true };
    const cursor = (initial ? initial.nextCursor : resumed?.turnsBackwardsCursor) ?? undefined;
    // Full turns with no cursor are the whole history; anything else is read page by page.
    if (cursor === undefined && (initial || carried.length > 0)) return { complete };
    const params = { threadId: this.threadId, sortDirection: "desc", itemsView: "full" };
    for await (const turns of this.pages(turnsPageSchema, "thread/turns/list", params, cursor)) {
      found = await scan(turns);
      if (found) return { turn: found, complete: true };
    }
    return { complete };
  }
  private async matchTurn(turns: HistoryTurn[], nativeTurnId: string | null, commandId: string): Promise<Found> {
    const byId = nativeTurnId === null ? undefined : turns.find((turn) => turn.id === nativeTurnId);
    if (byId) return { turn: byId, complete: true };
    const matches = (items: HistoryItem[]) => items.some((i) => i.type === "userMessage" && i.clientId === commandId);
    let complete = true;
    for (const turn of turns) {
      const carried = turn.items ?? [];
      if (matches(carried)) return { turn, complete: true };
      // A full item list without the input settles it; anything else is listed in full first.
      if (turn.itemsView === "full" || (turn.itemsView == null && carried.length > 0)) continue;
      const listed = await this.listTurnItems(turn.id).catch(() => undefined);
      if (listed && matches(listed)) return { turn, complete: true };
      complete &&= listed !== undefined;
    }
    return { complete };
  }
  private async listTurnItems(turnId: string): Promise<HistoryItem[]> {
    const items: HistoryItem[] = [];
    const pages = this.pages(itemsPageSchema, "thread/items/list", { threadId: this.threadId, turnId });
    for await (const page of pages) items.push(...page.map((entry) => entry.item));
    return items;
  }
  private async *pages<T>(schema: z.ZodType<Page<T>>, method: string, params: object, cursor?: string) {
    const seen = new Set(cursor === undefined ? [] : [cursor]);
    for (let page = 0; page < HISTORY_PAGE_LIMIT; page++) {
      const next = await this.call(schema, method, { ...params, cursor }, PROBE_TIMEOUT_MS);
      yield next.data;
      cursor = next.nextCursor ?? undefined;
      if (cursor === undefined) return;
      if (seen.has(cursor)) break;
      seen.add(cursor);
    }
    throw new RpcTransportError(`Codex ${method} did not finish`);
  }
  private endTurn(): void {
    this.activeTurn = undefined;
    this.filePaths.clear();
  }
  async verifyIdentity() {
    if (!this.isUsable()) throw notRunning();
    const read = async () => {
      const account = await this.call(accountSchema, "account/read", { refreshToken: false });
      const thread = await this.call(threadReadSchema, "thread/read", { threadId: this.threadId, includeTurns: false });
      return { accountFingerprint: codexAccountFingerprint(account), effectiveModel: thread.thread.model || null };
    };
    return read().catch(rethrow);
  }
  private async loadCatalog(): Promise<Catalog> {
    if (this.catalog) return this.catalog;
    const models: Catalog = [];
    for await (const page of this.pages(modelListSchema, "model/list", { includeHidden: true })) models.push(...page);
    this.catalog = models;
    return models;
  }
  private async validateModel(thread: Thread): Promise<string[]> {
    const { model, effort } = this.spec;
    if (model === null && effort === null) return [];
    const warnings: string[] = [];
    const models = await this.loadCatalog();
    const authoritative = thread.modelProvider === "openai";
    this.capabilities.modelList = authoritative ? "authoritative" : "advisory";
    const check = (message: string) => {
      if (authoritative) throw fail("model_unavailable", message);
      const warning = `${message}. The Codex model list is advisory for ${thread.modelProvider}.`;
      warnings.push(warning);
      this.hooks.emit({ type: "notice", text: warning });
    };
    if (model !== null && !find(models, model)) check(`Codex model ${model} is absent from model/list`);
    const supported = find(models, thread.model)?.supportedReasoningEfforts ?? [];
    if (effort !== null && !supported.some(({ reasoningEffort }) => reasoningEffort === effort))
      check(`Codex model ${thread.model} does not list effort ${effort}`);
    return warnings;
  }
  private async failure(error: unknown): Promise<Failure> {
    const failure = classifyCodexError(error);
    if (failure.class !== "usage_limit") return failure;
    const params = { excludeResetCreditDetails: true };
    const read = this.call(z.object({ rateLimits: limits }), "account/rateLimits/read", params, 1_500);
    const { primary, secondary, individualLimit } = (await read.catch(() => undefined))?.rateLimits ?? {};
    const windows = [primary, secondary].map((w) => (w && w.usedPercent >= 100 ? w.resetsAt : null));
    const individual = individualLimit?.remainingPercent === 0 ? individualLimit.resetsAt : null;
    const valid = (time: unknown): time is number => typeof time === "number" && time > 0 && time * 1_000 < 8.64e15;
    const exhausted = [...windows, individual].filter(valid);
    // The latest exhausted reset, else the time Codex's error text names. Never guess.
    const latest = exhausted.length ? new Date(Math.max(...exhausted) * 1_000).toISOString() : null;
    const resetAt = latest ?? parseResetTime(failure.message);
    if (resetAt !== null) failure.resetAt = resetAt;
    return failure;
  }
  private enqueue(frame: () => void): void {
    if (!this.earlyFrames) frame();
    else if (this.earlyFrames.length < 1024) this.earlyFrames.push(frame);
    else this.fault("Too many Codex events before turn/start");
  }
  private fault(message: string): void {
    this.proc?.rpc.stop(new RpcTransportError(message));
    this.proc?.closeAfterFault();
  }
  private flushEarlyFrames(): void {
    const frames = this.earlyFrames ?? [];
    this.earlyFrames = undefined;
    for (const frame of frames) frame();
  }
  private notification(method: string, value: unknown): void {
    this.enqueue(() => {
      try {
        this.dispatchNotification(method, value);
      } catch {
        this.hooks.emit({ type: "notice", text: `Invalid Codex notification (${method})` });
        this.fault("Invalid Codex app-server notification");
      }
    });
  }
  private applySettings(value: unknown): void {
    const { threadId, threadSettings: set } = settingsSchema.safeParse(value).data ?? {};
    if (!threadId || !set || !("serviceTier" in set)) return;
    const tier = typeof set.serviceTier === "string" && set.serviceTier !== "" ? set.serviceTier : null;
    if (!this.threadId && this.startupTiers.size < 64) this.startupTiers.set(threadId, tier);
    else if (threadId === this.threadId) this.currentServiceTier = tier;
  }
  private dispatchNotification(method: string, value: unknown): void {
    if (method === "serverRequest/resolved") {
      const { requestId, threadId } = z.object({ requestId: z.union([text, z.number()]), threadId: id }).parse(value);
      if (threadId === this.threadId && this.proc?.rpc.withdraw(requestId))
        this.hooks.emit({ type: "request.withdrawn", nativeId: nativeRequestId(requestId) });
      return;
    }
    if (method === "thread/settings/updated") this.applySettings(value);
    const p = object.safeParse(value).data ?? {};
    const nativeTurnId = this.activeTurn;
    if (!nativeTurnId || p.threadId !== this.threadId) return;
    if (method === "turn/completed" && asRecord(p.turn)?.id === nativeTurnId) this.completeTurn(nativeTurnId, value);
    if (p.turnId !== nativeTurnId) return;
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
  private completeTurn(nativeTurnId: string, value: unknown): void {
    const { turn } = completedSchema.parse(value);
    this.endTurn();
    const tier = this.turnServiceTier;
    const unconfirmed = { speed: null, speedNote: "Codex did not confirm the service tier" };
    const speed = tier !== null ? { speed: tier } : this.requestedSpeed !== null ? unconfirmed : {};
    if (turn.status !== "failed") this.hooks.emit({ type: "turn.ended", nativeTurnId, status: turn.status, ...speed });
    else
      this.terminal = this.failure(turn.error).then((failure) => {
        this.terminal = undefined;
        this.hooks.emit({ type: "turn.ended", nativeTurnId, status: "failed", failure, ...speed });
      });
  }
  private emitItem(nativeTurnId: string, started: boolean, item: ToolItem): void {
    const message = item.type === "agentMessage" && !started ? text.parse(item.text) : undefined;
    if (message !== undefined) this.hooks.emit({ type: "message", nativeTurnId, text: message });
    const title = this.toolTitle(started, item);
    if (title === undefined) return;
    const failed = item.status === "failed" || item.status === "declined";
    const status = started ? "started" : failed ? "failed" : "completed";
    const meta = sanitizeToolOptionalFields(toolMeta(started, item, title));
    this.hooks.emit({ type: "tool", nativeTurnId, id: item.id, status, title, ...meta });
  }
  private toolTitle(started: boolean, item: ToolItem): string | undefined {
    if (item.type === "commandExecution") return text.parse(item.command);
    if (item.type === "mcpToolCall") return `${text.parse(item.server)}/${text.parse(item.tool)}`;
    if (item.type === "dynamicToolCall" || item.type === "collabAgentToolCall") return text.parse(item.tool);
    if (item.type !== "fileChange") return undefined;
    const moved = (k: { move_path?: string | null | undefined } | undefined) => (k?.move_path ? [k.move_path] : []);
    const paths = patches.parse(item.changes).flatMap(({ path, kind }) => [path, ...moved(kind)]);
    if (started) this.filePaths.set(item.id, paths);
    else this.filePaths.delete(item.id);
    return paths.length ? `Change files: ${paths.join(", ")}` : "Change files";
  }
  private request(method: string, value: unknown, requestId: RpcId, signal: AbortSignal): unknown {
    if (!isApprovalMethod(method)) {
      this.hooks.emit({ type: "notice", text: `Unsupported Codex app-server request (${method})` });
      throw new RpcError(-32601, "Method not supported by rex-pack");
    }
    const decide = () => this.decide(method, value, requestId, signal);
    return new Promise((resolve, reject) => this.enqueue(() => void decide().then(resolve, reject)));
  }
  private async decide(method: ApprovalMethod, value: unknown, requestId: RpcId, signal: AbortSignal) {
    if (signal.aborted) return;
    const nativeTurnId = this.activeTurn;
    const isElicitation = method === mcpElicitation;
    const params = isElicitation ? (object.safeParse(value).data ?? {}) : object.parse(value);
    // MCP can omit its turn ID. A matching thread has at most one active turn in this host.
    const matchesTurn = params.turnId === nativeTurnId || (isElicitation && params.turnId == null);
    const matches = !!nativeTurnId && params.threadId === this.threadId && matchesTurn;
    const nativeId = nativeRequestId(requestId);
    const plan = planRequest(method, params, (itemId) => this.filePaths.get(itemId));
    if (plan.type === "policy") {
      if (isElicitation || matches) {
        const turnId = isElicitation ? params.turnId : nativeTurnId;
        this.hooks.policyDecision({ outcome: "deny", method, nativeId, nativeTurnId: str(turnId) ?? null });
        this.hooks.emit({ type: "notice", text: plan.notice });
      }
      return plan.reply;
    }
    const draft = { nativeId, method, nativeTurnId: nativeTurnId ?? null, ...plan.details };
    const decision = matches ? await this.hooks.request(draft, signal) : ({ kind: "cancel" } as const);
    return plan.reply(decision);
  }
}

const KINDS: Record<string, string[]> = { read: ["read", ""], search: ["search", "in "] };
KINDS.listFiles = ["search", "files in "];

function toolMeta(started: boolean, item: ToolItem, title: string): Record<string, unknown> {
  const done = started ? {} : exitDetails(item);
  if (item.type === "fileChange") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const paths = collectSafePaths(changes.map((change) => asRecord(change)?.path));
    const extra = paths.length - 1;
    const more = extra > 0 ? ` (+${extra} ${extra === 1 ? "file" : "files"})` : "";
    return { kind: "edit", ...(paths[0] === undefined ? {} : { summary: paths[0] + more, paths }) };
  }
  if (item.type === "mcpToolCall") {
    const named = [item.server, item.tool].every((part) => typeof part === "string" && part.trim());
    const summary = named && !UNSAFE_NAME_RE.test(title) ? title : undefined;
    return { kind: "other", summary, durationMs: done.durationMs };
  }
  if (item.type === "dynamicToolCall") return { kind: "other", durationMs: done.durationMs };
  if (item.type === "collabAgentToolCall") return { kind: "agent" };
  if (item.type !== "commandExecution") return {};
  const listed = Array.isArray(item.commandActions) ? item.commandActions.map(asRecord) : [];
  const actions = listed.every((action) => typeof action?.type === "string") ? listed : [];
  const types = new Set(actions.map((action) => String(action?.type)));
  const lead = types.has("search") ? "search" : types.size === 1 ? [...types][0] : undefined;
  const [kind, prefix] = lead && Object.hasOwn(KINDS, lead) ? (KINDS[lead] ?? []) : [];
  if (!kind) return { ...summarizeSafeCommand(title), ...done };
  const paths = collectSafePaths(actions.filter((a) => Object.hasOwn(KINDS, String(a?.type))).map((a) => a?.path));
  const quiet = (cmd: unknown) => typeof cmd !== "string" || isNoMatchSearchCommand(cmd);
  const searchOnly = types.size === 1 && lead === "search" && actions.every((action) => quiet(action?.command));
  const noMatches = searchOnly && isNoMatchSearchCommand(title) && done.exitCode === 1 && item.status !== "declined";
  const located = paths[0] === undefined ? {} : { summary: prefix + paths[0], paths };
  return { kind, ...located, ...done, noMatches: noMatches || undefined };
}

export function createCodexSession(spec: HostSpec, hooks: Session.SessionHooks): Session.ProviderSession {
  return new CodexSession(spec, hooks);
}
