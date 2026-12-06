import { randomUUIDv7 } from "node:crypto";
import { realpathSync } from "node:fs";
import { z } from "zod";
import type { HostSpec } from "../protocol/host.ts";
import {
  type Failure,
  type ProviderSession,
  type RequestDraft,
  type SessionHooks,
  STEER_DEADLINE_MS,
  SteerRefused,
  transportFailure,
} from "../protocol/session.ts";
import { within } from "../sys/process.ts";
import { classifyMuse, museErrorData, museFailure } from "./errors.ts";
import { RpcError, RpcTransportError } from "./jsonrpc.ts";
import { RpcProcess } from "./rpc-process.ts";
import { checked, childEnv, isCanonicalReportPath, logReportWrite, PACKAGE_VERSION } from "./shared.ts";
import { namedToolMeta } from "./tool-summary.ts";

const effortTier = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
type Effort = z.infer<typeof effortTier>;
const id = z.string().min(1);
const record = z.record(z.string(), z.unknown());
const sessionEvent = z.object({ sessionId: id });
const turnEvent = sessionEvent.extend({ turnId: id });
const error = museErrorData.extend({ message: z.string() }).optional();
const turnComplete = turnEvent.extend({ terminal: id, reason: z.string().optional(), error });
const ack = z.object({ commandId: id, status: z.literal("accepted") });
const turnAck = ack.extend({ turnId: id });
const turnStart = turnAck.extend({ disposition: z.literal("started") });
const variants = z.union([z.array(id), z.literal("unknown")]).optional();
const modelRow = z.object({ modelId: id, variants, defaultReasoningEffort: effortTier.optional() });
const catalog = z.object({ models: z.array(modelRow) });
const initResult = z.object({ schema: z.object({ version: z.literal(1) }), sandboxAvailability: id.optional() });
const accountResult = z.object({ state: id, credentialRequired: z.boolean() });
const axes = z.object({ filesystem: id, approval: id });
const permissionState = z.object({ profileId: id, reviewerAuthority: id, reviewerAttached: z.boolean(), axes });
const approvalMode = z.object({ mode: id });
const nid = id.nullable();
const session = sessionEvent.extend({ modelId: nid, providerId: nid, approvalMode, permissionState });
const sessionStart = z.object({ session });
const itemFields = { tool: id.optional(), fallbackText: id.optional(), steered: z.boolean().optional() };
const item = z.object({ kind: id, itemId: id, turnId: id.nullish(), status: id, text: z.string().optional() });
const itemEvent = sessionEvent.extend({ item: item.extend({ ...itemFields, commandId: id.optional() }) });
const deltaEvent = sessionEvent.extend({ itemId: id, delta: z.string(), field: id.optional() });

const approvalMethod = "approval/request";
const choice = z.object({ choiceId: id, scope: id, decision: id, acceptsFeedback: z.boolean().optional() });
const opt = id.optional();
const subjectCore = z.object({ kind: id, command: opt, workspaceRoot: opt, path: opt, access: opt, host: opt });
const subject = subjectCore.extend({ target: opt, toolName: opt, origin: z.object({ command: opt }).optional() });
const approval = turnEvent.extend({
  approvalId: id,
  currentRequirementId: z.looseObject({ approvalId: id, sourceIndex: z.number().int().nonnegative() }),
  availableChoices: z.array(choice),
  subject,
  toolName: id,
  reviewerReason: id.optional(),
});
type Approval = z.infer<typeof approval>;
type ItemEvent = z.infer<typeof itemEvent>["item"];

const msp = <T>(schema: z.ZodType<T>, value: unknown, method: string): T => checked(schema, value, method, "MSP");

/** Confirmed only when MSP both acked it and showed a steered userMessage item; settle counts once. */
type Steer = { commandId: string; acked: boolean; delivered: boolean; settle(error?: Error): void };
/** steerItems: items that already confirmed a steer, so an anonymous second edge can't confirm a later one. */
type Turn = { id?: string; model?: string; early: Array<() => void>; messages: Set<string>; steer?: Steer };
type TurnState = Turn & { finished: PromiseWithResolvers<void>; interrupt?: Promise<void>; foregroundDone: boolean };
type ActiveTurn = TurnState & { steerItems: Set<string> };

const STEER_FINISHED = "Muse turn already finished; send again to start a new turn";

/** A steer MSP rejected was not taken. Any other failure leaves delivery unknown. */
function steerFailure(error: unknown): Error {
  if (error instanceof RpcError) {
    const reason = record.safeParse(error.data).data?.reason;
    return new SteerRefused(reason === "already_terminal" || reason === "missing_run" ? STEER_FINISHED : error.message);
  }
  return new Error(`Muse did not confirm the input (${error instanceof Error ? error.message : "unknown error"})`);
}

const unavailable = (message: string): Failure => ({
  class: "model_unavailable",
  message,
  code: null,
  retryable: false,
});

function approvalDraft(request: Approval): RequestDraft {
  const { subject } = request;
  const command = subject.command ?? subject.origin?.command;
  const write = subject.kind === "fileAccess" && subject.access === "write";
  const kind: RequestDraft["kind"] = subject.kind === "shell" ? "command" : write ? "file_change" : "permission";
  const target = subject.host ?? subject.target ?? subject.path;
  let title = `Allow ${subject.toolName ?? request.toolName}${target ? ` for ${target}` : ""}`;
  if (kind === "command" && command) title = `Run ${command}`;
  else if (subject.kind === "fileAccess" && subject.path) title = `${write ? "Write" : "Read"} ${subject.path}`;
  const optional = Object.entries({ command, cwd: subject.workspaceRoot, reason: request.reviewerReason });
  const base = { nativeId: request.approvalId, nativeTurnId: request.turnId, method: approvalMethod, kind, title };
  const paths = subject.path ? { paths: [subject.path] } : {};
  return { ...base, blocking: true, scope: "call", ...Object.fromEntries(optional.filter(([, v]) => v)), ...paths };
}

export class MuseSession implements ProviderSession {
  private readonly spec: HostSpec;
  private readonly hooks: SessionHooks;
  private proc: RpcProcess | undefined;
  private closed = false;
  private sessionId: string | undefined;
  private effectiveEffort: Effort | undefined;
  private settingEffort: PromiseWithResolvers<Effort> | undefined;
  private active: ActiveTurn | undefined;
  private starting: Promise<unknown> | undefined;
  private readonly pending = new Map<string, { index: number; controller: AbortController }>();
  private readonly settled = new Set<string>();
  readonly capabilities = { approvals: true, questions: false, interrupt: true, modelList: "authoritative" } as const;

  constructor(spec: HostSpec, hooks: SessionHooks) {
    this.spec = spec;
    this.hooks = hooks;
  }

  async open() {
    if (this.proc || this.closed) throw transportFailure("Muse session can only be opened once");
    const requested = effortTier.safeParse(this.spec.effort);
    const tiers = effortTier.options.join(", ");
    if (this.spec.effort !== null && !requested.success)
      throw unavailable(`Unknown Muse reasoning effort ${this.spec.effort} (available: ${tiers})`);
    let proc: RpcProcess | undefined;
    try {
      proc = this.spawnServer();
      const { rpc } = proc;
      const clientInfo = { name: "rex_pack", title: "rex-pack", version: PACKAGE_VERSION };
      const capabilities = { experimentalApi: true, userInputDialogs: false };
      const init = msp(initResult, await rpc.call("initialize", { clientInfo, capabilities }), "initialize");
      rpc.notify("initialized");
      if (init.sandboxAvailability !== "available") throw new Error("Muse could not confirm sandbox enforcement");
      const account = msp(accountResult, await rpc.call("account/read"), "account/read");
      if (account.state === "loggedOut" && account.credentialRequired) throw new Error("Muse is not signed in");
      const { models } = msp(catalog, await rpc.call("model/list"), "model/list");
      const model = this.spec.model;
      if (model !== null && !models.some((row) => row.modelId === model)) {
        const list = models.length ? ` (available: ${models.map((row) => row.modelId).join(", ")})` : "";
        throw unavailable(`Muse does not offer model ${model}${list}`);
      }
      const cwd = realpathSync(this.spec.workdir);
      const workspaceRoots = [...new Set([cwd, realpathSync(this.spec.jobDir)])];
      const session = await this.startSession(workspaceRoots, model);
      const row = models.find((entry) => entry.modelId === session.modelId);
      if (requested.success && Array.isArray(row?.variants) && !row.variants.includes(requested.data)) {
        const list = `${requested.data} (available: ${row.variants.join(", ")})`;
        throw unavailable(`Muse model ${session.modelId} does not offer reasoning effort ${list}`);
      }
      // PROTOCOL: MSP does not publish the standing effort until a set lands. For a known model with no
      // caller override, set its advertised default and confirm it.
      const effort = requested.success ? requested.data : row?.defaultReasoningEffort;
      if (effort !== undefined) await this.setEffort(session.sessionId, effort);
      const { sessionId, providerId: modelProvider, permissionState, approvalMode } = session;
      const effective = { protocolVersion: init.schema.version, sessionId, modelProvider, cwd, workspaceRoots };
      const { sandboxAvailability } = init;
      const extra = { approvalMode: approvalMode.mode, permissionState, sandboxAvailability };
      const result = { ...effective, ...extra, reasoningEffort: this.effectiveEffort ?? null };
      return { model: session.modelId, account: account.state, nativeSessionId: sessionId, effective: result };
    } catch (error) {
      const failure = classifyMuse(error);
      proc?.closeAfterFault();
      throw failure;
    }
  }

  async startTurn(_turn: number, text: string, _hostCommandId: string) {
    const rpc = this.proc?.rpc;
    if (!rpc || !this.proc?.usable || !this.sessionId) throw transportFailure("Muse session is closed");
    if (this.active) throw new Error("A Muse turn is already active");
    const finished = Promise.withResolvers<void>();
    const turn: ActiveTurn = { early: [], messages: new Set(), finished, foregroundDone: false, steerItems: new Set() };
    const commandId = randomUUIDv7();
    const effective = { reasoningEffort: this.effectiveEffort ?? null };
    this.active = turn;
    // Pin this turn to the tier MSP confirmed for the session.
    const pin = this.effectiveEffort === undefined ? {} : { reasoningEffort: this.effectiveEffort };
    const input = [{ type: "text", text }];
    this.starting = rpc.call("turn/start", { commandId, sessionId: this.sessionId, input, ...pin });
    try {
      const started = msp(turnStart, await this.starting, "turn/start");
      if (started.commandId !== commandId) throw new RpcTransportError("MSP acknowledged a different turn command");
      turn.id = started.turnId;
      for (const event of turn.early) event();
      turn.early.length = 0;
      return { nativeTurnId: started.turnId, effective, confirmed: true };
    } catch (error) {
      this.active = undefined;
      const failure = classifyMuse(error);
      if (failure.class === "transport") this.proc?.closeAfterFault();
      throw failure;
    } finally {
      this.starting = undefined;
    }
  }

  async steer(nativeTurnId: string, text: string, _hostCommandId: string): Promise<void> {
    const turn = this.active;
    const { sessionId } = this;
    const rpc = this.proc?.rpc;
    const open = rpc && sessionId && this.proc?.usable && turn?.id === nativeTurnId;
    if (!open || !turn || turn.interrupt || turn.foregroundDone || turn.steer) {
      throw new SteerRefused("Muse turn can't take more input now; wait for it to end, then send again");
    }
    const commandId = randomUUIDv7();
    const done = Promise.withResolvers<void>();
    let timer: NodeJS.Timeout | undefined;
    const settle = (error?: Error) => {
      if (turn.steer !== steer) return;
      delete turn.steer;
      clearTimeout(timer);
      if (error) done.reject(error);
      else done.resolve();
    };
    const steer: Steer = { commandId, acked: false, delivered: false, settle };
    // Register before the wire call: the item can arrive before the ack.
    turn.steer = steer;
    const late = () => steer.settle(new Error("Muse did not confirm the steered input in time"));
    timer = setTimeout(late, STEER_DEADLINE_MS);
    const params = { commandId, sessionId, expectedTurnId: nativeTurnId, input: [{ type: "text", text }] };
    void rpc
      .call("turn/steer", params, STEER_DEADLINE_MS)
      .then((response) => {
        // MSP 1.4.25 answers with the steer's own commandId as turnId, so only commandId is compared.
        const accepted = msp(turnAck, response, "turn/steer");
        if (accepted.commandId !== commandId) throw new RpcTransportError("MSP acknowledged a different steer command");
        steer.acked = true;
        if (steer.delivered) steer.settle();
      })
      .catch((error: unknown) => steer.settle(steerFailure(error)));
    await done.promise;
  }

  async interrupt(): Promise<void> {
    await this.starting?.catch(() => undefined);
    const turn = this.active;
    const { sessionId } = this;
    const rpc = this.proc?.rpc;
    if (!turn?.id || !sessionId || !rpc) return;
    if (!turn.interrupt) {
      const commandId = randomUUIDv7();
      const turnId = turn.id;
      const halt = rpc.call("turn/interrupt", { commandId, sessionId, turnId }, 4000);
      this.withdrawAll();
      const stopped = (response: unknown) => {
        const ack = msp(turnAck, response, "turn/interrupt");
        if (ack.commandId === commandId && ack.turnId === turnId) return turn.finished.promise;
        throw transportFailure("MSP acknowledged a different interrupt");
      };
      const failed = (error: unknown) => (this.active === turn ? Promise.reject(classifyMuse(error)) : undefined);
      turn.interrupt = halt.then(stopped, failed);
    }
    await turn.interrupt;
  }

  close(): Promise<void> {
    this.closed = true;
    return this.proc?.close() ?? Promise.resolve();
  }

  private spawnServer() {
    const fail = (error: RpcTransportError) => {
      this.settingEffort?.reject(error);
      this.finish("failed", transportFailure(error.message));
    };
    // Native permission profile selection requires a durable MSP host.
    const args = ["serve", "--disable-request-user-input", ...(this.spec.trust.folder ? ["--trust-workspace"] : [])];
    const base = { label: "Muse MSP", command: this.spec.command, args, cwd: this.spec.workdir, env: childEnv() };
    const onExited = () => fail(new RpcTransportError("Muse MSP exited"));
    const onClose = () => this.finish("failed", transportFailure("Muse MSP closed"));
    const handlers = {
      onFault: fail,
      onExited,
      onClose,
      emit: (event: Parameters<SessionHooks["emit"]>[0]) => this.hooks.emit(event),
    };
    const notification = (method: string, value: unknown) => this.notification(method, value);
    const request = (method: string, value: unknown) => this.request(method, value);
    this.proc = new RpcProcess({ ...base, versioned: true, graceMs: 100, notification, request, ...handlers });
    return this.proc;
  }

  private async startSession(workspaceRoots: string[], model: string | null) {
    const ask = this.spec.approvals === "ask";
    const mode = ask ? "promptUnmatched" : "onRequest";
    const profile = ask ? ":ask-me" : ":auto-review";
    const reviewer = ask ? "human" : "autoReview";
    const params = { commandId: randomUUIDv7(), workspaceRoots, approvalMode: mode, permissionProfile: profile };
    const modelId = model === null ? {} : { modelId: model };
    const { session } = msp(
      sessionStart,
      await this.proc?.rpc.call("session/start", { ...params, ...modelId }),
      "session/start",
    );
    const state = session.permissionState;
    const sandboxed = state.axes.filesystem === "sandboxed" && state.axes.approval !== "allowAll";
    const reviewed = state.reviewerAuthority === reviewer && state.reviewerAttached;
    if (session.approvalMode.mode !== mode || state.profileId !== profile || !reviewed || !sandboxed)
      throw new Error(`Muse did not activate ${profile} with ${mode} and sandbox enforcement`);
    if (model !== null && session.modelId !== model) throw unavailable(`Muse did not select model ${model}`);
    this.sessionId = session.sessionId;
    return session;
  }

  private async setEffort(sessionId: string, effort: Effort): Promise<void> {
    const changed = Promise.withResolvers<Effort>();
    this.settingEffort = changed;
    try {
      const commandId = randomUUIDv7();
      const params = { commandId, sessionId, reasoningEffort: effort };
      const call = this.proc?.rpc.call("session/setReasoningEffort", params, 4000);
      const response = call?.catch((error: unknown) => Promise.reject(classifyMuse(error, "model_unavailable")));
      const confirm = within(() => changed.promise, 4000, "Muse did not confirm its reasoning effort");
      const [accepted, confirmed] = await Promise.all([response, confirm]);
      const sameCommand = msp(ack, accepted, "session/setReasoningEffort").commandId === commandId;
      if (!sameCommand) throw new RpcTransportError("MSP acknowledged a different reasoning effort command");
      if (confirmed !== effort) throw unavailable(`Muse selected reasoning effort ${confirmed} instead of ${effort}`);
    } finally {
      this.settingEffort = undefined;
      changed.resolve(effort); // Clears the confirm timer when the call itself failed.
    }
  }

  private request(method: string, value: unknown): unknown {
    if (method !== approvalMethod) throw new RpcError(-32601, "Unsupported MSP request");
    const request = msp(approval, value, method);
    // Send the presentation receipt before an immediate report-policy decision.
    setImmediate(() =>
      this.forTurn(request.sessionId, (turn) => {
        if (turn.id === request.turnId && !turn.interrupt) this.presentApproval(request);
      }),
    );
    return {};
  }

  private forTurn(sessionId: string, handler: (turn: ActiveTurn) => void): void {
    const turn = this.active;
    if (sessionId !== this.sessionId || !turn) return;
    if (turn.id) handler(turn);
    else turn.early.push(() => this.active === turn && handler(turn));
  }

  private notification(method: string, value: unknown): void {
    const envelope = sessionEvent.safeParse(value);
    if (!envelope.success || envelope.data.sessionId !== this.sessionId) return;
    const on = (turnId: string | null | undefined, handler: (turn: ActiveTurn & { id: string }) => void) =>
      this.forTurn(envelope.data.sessionId, (turn) => {
        if (turn.id && turn.id === turnId) handler(turn as ActiveTurn & { id: string });
      });
    if (method === "session/reasoningEffortChanged") {
      const { reasoningEffort } = msp(z.object({ reasoningEffort: effortTier }), value, method);
      this.effectiveEffort = reasoningEffort;
      this.settingEffort?.resolve(reasoningEffort);
    } else if (method === "session/tokenUsage") {
      const { turnId, modelId } = msp(turnEvent.extend({ modelId: id.nullable() }), value, method);
      on(turnId, (turn) => {
        if (!modelId || turn.model === modelId) return;
        turn.model = modelId;
        this.hooks.emit({ type: "model", nativeTurnId: turn.id, model: modelId });
      });
    } else if (method === "turn/foregroundCompleted") {
      on(msp(turnEvent, value, method).turnId, (turn) => {
        turn.foregroundDone = true;
        this.expireSteer(turn);
      });
    } else if (method === "turn/completed") {
      const event = msp(turnComplete, value, method);
      on(event.turnId, () => this.complete(event));
    } else if (method === "approval/resolved") {
      const { approvalId, turnId } = msp(turnEvent.extend({ approvalId: id }), value, method);
      on(turnId, () => {
        this.settled.add(approvalId);
        this.withdraw(approvalId);
      });
    } else if (method === "item/started" || method === "item/completed") {
      const { item } = msp(itemEvent, value, method);
      on(item.turnId, (turn) => this.item(turn, item, method === "item/started"));
    } else if (method === "item/delta") {
      const { itemId, delta, field } = msp(deltaEvent, value, method);
      this.forTurn(envelope.data.sessionId, (turn) => {
        if (turn.id && turn.messages.has(itemId) && (field === undefined || field === "text")) {
          this.hooks.emit({ type: "text.delta", nativeTurnId: turn.id, text: delta });
        }
      });
    }
  }

  private complete(event: z.infer<typeof turnComplete>): void {
    const { terminal, error, reason } = event;
    if (terminal === "completed") this.finish("completed");
    else if (terminal === "cancelled") this.finish("interrupted");
    else if (terminal === "failed" && !error && reason) this.finish("failed", transportFailure(reason));
    else {
      const message = error?.message ?? reason ?? `Muse ended the turn (${terminal})`;
      this.finish("failed", museFailure(message, error?.kind ?? terminal, error));
    }
  }

  private item(turn: ActiveTurn & { id: string }, item: ItemEvent, started: boolean): void {
    if (item.kind === "agentMessage" && started) turn.messages.add(item.itemId);
    else if (item.kind === "agentMessage") {
      turn.messages.delete(item.itemId);
      if (item.text) this.hooks.emit({ type: "message", nativeTurnId: turn.id, text: item.text });
    } else if (item.kind === "userMessage") {
      const steer = turn.steer;
      // A matching commandId is positive evidence. Without one, accept an item only if it has not already
      // confirmed an earlier steer. A different commandId never confirms.
      const ours =
        item.commandId === undefined ? !turn.steerItems.has(item.itemId) : item.commandId === steer?.commandId;
      if (steer && item.steered === true && ours) {
        turn.steerItems.add(item.itemId);
        steer.delivered = true;
        if (steer.acked) steer.settle();
      }
    } else if (item.kind === "toolCall") {
      const status = started ? "started" : item.status === "completed" ? "completed" : "failed";
      const title = item.fallbackText ?? item.tool ?? "Muse tool call";
      const meta = namedToolMeta(item.tool, item.fallbackText);
      this.hooks.emit({ type: "tool", nativeTurnId: turn.id, id: item.itemId, status, title, ...meta });
    }
  }

  /** An unconfirmed steer is unknown once its turn can't take input. One tick lets a same-read ack confirm it. */
  private expireSteer(turn: ActiveTurn): void {
    const steer = turn.steer;
    if (steer) setImmediate(() => steer.settle(new Error("Muse turn ended before it confirmed the input")));
  }

  private finish(status: "completed" | "interrupted" | "failed", failure?: Failure): void {
    const turn = this.active;
    if (!turn?.id) return;
    this.active = undefined;
    this.expireSteer(turn);
    this.withdrawAll();
    this.settled.clear();
    turn.finished.resolve();
    this.hooks.emit({ type: "turn.ended", nativeTurnId: turn.id, status, ...(failure ? { failure } : {}) });
  }

  private withdraw(approvalId: string): void {
    this.pending.get(approvalId)?.controller.abort();
    this.pending.delete(approvalId);
  }

  private withdrawAll(): void {
    for (const key of this.pending.keys()) this.withdraw(key);
  }

  private presentApproval(request: Approval): void {
    const { approvalId, currentRequirementId } = request;
    const index = currentRequirementId.sourceIndex;
    const stale = (this.pending.get(approvalId)?.index ?? -1) >= index;
    if (this.settled.has(approvalId) || currentRequirementId.approvalId !== approvalId || stale) return;
    this.withdraw(approvalId);
    const controller = new AbortController();
    this.pending.set(approvalId, { index, controller });
    void this.decideApproval(request, controller.signal).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      this.finish("failed", classifyMuse(error));
      this.proc?.closeAfterFault();
    });
  }

  private async decideApproval(request: Approval, signal: AbortSignal): Promise<void> {
    const { approvalId, currentRequirementId, sessionId, subject } = request;
    if (subject.kind === "shell" && !subject.command) throw new Error("Muse sent a shell approval without its command");
    const once = request.availableChoices.filter((choice) => choice.scope === "once");
    const allow = once.find((choice) => choice.decision === "approved");
    const reject = once.find((choice) => choice.decision === "denied" || choice.decision === "abort");
    if (!allow || !reject) throw new Error("Muse did not offer one-shot approval and denial choices");
    const target = subject.kind === "fileAccess" && subject.access === "write" ? subject.path : undefined;
    const policy = isCanonicalReportPath(this.spec.jobDir, target) && logReportWrite(this.spec.jobDir, target);
    const decision = policy ? ({ kind: "approve" } as const) : await this.hooks.request(approvalDraft(request), signal);
    if (signal.aborted || decision.kind === "cancel") return;
    const choice = decision.kind === "approve" ? allow : reject;
    const nativeTurnId = request.turnId;
    const auto = { outcome: "approve", method: approvalMethod, nativeId: approvalId, nativeTurnId } as const;
    if (policy) this.hooks.policyDecision(auto);
    const feedback = decision.kind === "deny" && choice.acceptsFeedback && decision.message;
    try {
      const ids = { sessionId, approvalId, commandId: randomUUIDv7(), requirementId: currentRequirementId };
      const params = { ...ids, choiceId: choice.choiceId, ...(feedback ? { feedback } : {}) };
      await this.proc?.rpc.call("approval/decide", params);
    } catch (error) {
      const race = error instanceof RpcError && record.safeParse(error.data).data?.kind;
      // A native stop or a newer requirement may win while our click is in flight.
      if (race !== "approvalAlreadyResolved" && race !== "approvalRequirementStale") throw error;
    }
  }
}
