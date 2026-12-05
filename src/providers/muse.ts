import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUIDv7 } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { delimiter, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { processInfo, reapGroup, within, type GroupIdentity } from "../host/hoststate.ts";
import type { HostSpec } from "../protocol/host.ts";
import {
  Failure, STEER_DEADLINE_MS, SteerRefused, sanitizeToolOptionalFields, transportFailure,
  type ProviderSession, type RequestDraft, type SessionHooks, type ToolKind, type ToolOptionalData,
} from "../protocol/session.ts";
import { z } from "zod";
import { JsonRpc, RpcError, RpcTransportError } from "./jsonrpc.ts";
import { isCanonicalReportPath, logReportWrite } from "./policy.ts";

const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
const effortTier = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const id = z.string().min(1);
const record = z.record(z.string(), z.unknown());
const sessionEvent = z.object({ sessionId: id });
const turnEvent = sessionEvent.extend({ turnId: id });
const errorData = z.object({
  kind: id.optional(), retryable: z.boolean().optional(),
  quota: z.object({ resetsAtMs: z.number() }).optional(), resetAt: z.iso.datetime({ offset: true }).optional(),
});
const turnComplete = turnEvent.extend({
  terminal: id, reason: z.string().optional(), error: errorData.extend({ message: z.string() }).optional(),
});
const ack = z.object({ commandId: id, status: z.literal("accepted") });
const turnStart = ack.extend({ turnId: id, disposition: z.literal("started") });
const catalog = z.object({
  models: z.array(z.object({
    modelId: id, variants: z.union([z.array(id), z.literal("unknown")]).optional(),
    defaultReasoningEffort: effortTier.optional(),
  })),
});
const sessionStart = z.object({
  session: sessionEvent.extend({ modelId: id.nullable(), providerId: id.nullable(),
    approvalMode: z.object({ mode: id }),
    permissionState: z.object({
      profileId: id, reviewerAuthority: id, reviewerAttached: z.boolean(),
      axes: z.object({ filesystem: id, approval: id }),
    }),
  }),
});
const itemEvent = sessionEvent.extend({
  item: z.object({
    kind: id, itemId: id, turnId: id.nullish(), status: id, text: z.string().optional(),
    tool: id.optional(), fallbackText: id.optional(), steered: z.boolean().optional(), commandId: id.optional(),
  }),
});
const deltaEvent = sessionEvent.extend({ itemId: id, delta: z.string(), field: id.optional() });

const approvalMethod = "approval/request";
const approval = turnEvent.extend({
  approvalId: id,
  currentRequirementId: z.looseObject({ approvalId: id, sourceIndex: z.number().int().nonnegative() }),
  availableChoices: z.array(z.object({
    choiceId: id, scope: id, decision: id, acceptsFeedback: z.boolean().optional(),
  })),
  subject: z.object({
    kind: id, command: id.optional(), workspaceRoot: id.optional(), path: id.optional(),
    access: id.optional(), host: id.optional(), target: id.optional(), toolName: id.optional(),
    origin: z.object({ command: id.optional() }).optional(),
  }),
  toolName: id, reviewerReason: id.optional(),
});
type Approval = z.infer<typeof approval>;

// A steer is confirmed only when MSP both acked it and showed it as a steered userMessage item.
interface Steer {
  commandId: string;
  acked: boolean;
  delivered: boolean;
  // Resolves the steer, or rejects it with error. Only the first call counts.
  settle(error?: Error): void;
}

interface Turn {
  id?: string;
  model?: string;
  early: Array<() => void>;
  messages: Set<string>;
  finished: PromiseWithResolvers<void>;
  interrupt?: Promise<void>;
  foregroundDone: boolean;
  steer?: Steer;
  // Items that already confirmed a steer. An item has two edges, so an anonymous second edge must
  // not confirm a later steer.
  steerItems: Set<string>;
}

function checked<T>(schema: z.ZodType<T>, value: unknown, method: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new RpcTransportError(`Invalid MSP payload (${method})`);
  return result.data;
}

function classify(error: unknown, fallback: Failure["class"] = "provider"): Failure {
  const failure = Failure.safeParse(error);
  if (failure.success) return failure.data;
  if (error instanceof RpcTransportError) return transportFailure(error.message);
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    return { class: "not_installed", message: "Muse is not installed", code: "ENOENT", retryable: false };
  }
  if (error instanceof RpcError) {
    return museFailure(error.message, String(error.code), errorData.safeParse(error.data).data, fallback);
  }
  return museFailure(error instanceof Error ? error.message : "Muse failed", null, undefined, fallback);
}

function museFailure(message: string, code: string | null, data?: z.infer<typeof errorData>,
  fallback: Failure["class"] = "provider"): Failure {
  if (data?.quota || code === "429" || data?.kind === "usageLimit" || /usage[_ -]?limit|quota (?:exceeded|exhausted)/i.test(message)) {
    const reset = data?.quota?.resetsAtMs ?? data?.resetAt;
    const date = reset === undefined ? null : new Date(reset);
    return { class: "usage_limit", message, code, retryable: true,
      ...(date && Number.isFinite(date.getTime()) ? { resetAt: date.toISOString() } : {}) };
  }
  if (data?.kind === "authRequired" || /not (?:logged|signed) in|authentication required|unauthenticated/i.test(message)) {
    return { class: "sign_in", message: "Muse sign-in is required. Run muse login.", code, retryable: false };
  }
  if (data?.kind === "modelUnavailable" || /model .* (?:does not exist|is not available)|unknown model/i.test(message)) {
    return { class: "model_unavailable", message, code, retryable: false };
  }
  if (data?.kind === "overloaded") return { class: "overloaded", message, code, retryable: data.retryable ?? true };
  return { class: fallback, message, code, retryable: data?.retryable ?? false };
}

const STEER_FINISHED = "Muse turn already finished; send again to start a new turn";

// A steer that MSP rejected was not taken. Anything else (timeout, transport error, a bad ack)
// leaves delivery unknown.
function steerFailure(error: unknown): Error {
  if (error instanceof RpcError) {
    const reason = record.safeParse(error.data).data?.reason;
    return new SteerRefused(reason === "already_terminal" || reason === "missing_run" ? STEER_FINISHED : error.message);
  }
  return new Error(`Muse did not confirm the input (${error instanceof Error ? error.message : "unknown error"})`);
}

function unavailable(message: string): Failure {
  return { class: "model_unavailable", message, code: null, retryable: false };
}

function approvalDraft(request: Approval): RequestDraft {
  const { subject } = request;
  const command = subject.command ?? subject.origin?.command;
  const name = subject.toolName ?? request.toolName;
  const kind = subject.kind === "shell" ? "command"
    : subject.kind === "fileAccess" && subject.access === "write" ? "file_change" : "permission";
  const title = kind === "command" && command ? `Run ${command}`
    : subject.kind === "fileAccess" && subject.path
      ? `${subject.access === "write" ? "Write" : "Read"} ${subject.path}`
      : `Allow ${name}${subject.host || subject.target || subject.path ? ` for ${subject.host ?? subject.target ?? subject.path}` : ""}`;
  return {
    nativeId: request.approvalId, nativeTurnId: request.turnId, method: approvalMethod,
    kind, title, blocking: true, scope: "call",
    ...(command ? { command } : {}),
    ...(subject.workspaceRoot ? { cwd: subject.workspaceRoot } : {}),
    ...(subject.path ? { paths: [subject.path] } : {}),
    ...(request.reviewerReason ? { reason: request.reviewerReason } : {}),
  };
}

export class MuseSession implements ProviderSession {
  private readonly spec: HostSpec;
  private readonly hooks: SessionHooks;
  private child: ChildProcessWithoutNullStreams | undefined;
  private rpc: JsonRpc | undefined;
  private group: GroupIdentity | undefined;
  private closing: Promise<void> | undefined;
  private stderrTail = "";
  private exited = false;
  private sessionId: string | undefined;
  private effectiveEffort: z.infer<typeof effortTier> | undefined;
  private settingEffort: PromiseWithResolvers<z.infer<typeof effortTier>> | undefined;
  private active: Turn | undefined;
  private starting: Promise<unknown> | undefined;
  private readonly pending = new Map<string, { index: number; controller: AbortController }>();
  private readonly settled = new Set<string>();
  readonly capabilities = { approvals: true, questions: false, interrupt: true, modelList: "authoritative" } as const;

  constructor(spec: HostSpec, hooks: SessionHooks) {
    this.spec = spec;
    this.hooks = hooks;
  }

  async open(): Promise<{ model: string | null; account: string; effective: Record<string, unknown>; nativeSessionId: string }> {
    if (this.child || this.closing) throw transportFailure("Muse session can only be opened once");
    const requested = effortTier.safeParse(this.spec.effort);
    if (this.spec.effort !== null && !requested.success) {
      throw unavailable(`Unknown Muse reasoning effort ${this.spec.effort} (available: ${effortTier.options.join(", ")})`);
    }
    try {
      const rpc = this.spawnServer();
      const init = checked(z.object({
        schema: z.object({ version: z.literal(1) }), sandboxAvailability: id.optional(),
      }), await rpc.call("initialize", {
        clientInfo: { name: "rex_pack", title: "rex-pack", version },
        capabilities: { experimentalApi: true, userInputDialogs: false },
      }), "initialize");
      rpc.notify("initialized");
      if (init.sandboxAvailability !== "available") throw new Error("Muse could not confirm sandbox enforcement");

      const account = checked(z.object({ state: id, credentialRequired: z.boolean() }),
        await rpc.call("account/read"), "account/read");
      if (account.state === "loggedOut" && account.credentialRequired) throw new Error("Muse is not signed in");

      const { models } = checked(catalog, await rpc.call("model/list"), "model/list");
      const model = this.spec.model;
      if (model !== null && !models.some((row) => row.modelId === model)) {
        throw unavailable(`Muse does not offer model ${model}${models.length ? ` (available: ${models.map((row) => row.modelId).join(", ")})` : ""}`);
      }
      const cwd = realpathSync(this.spec.workdir);
      const workspaceRoots = [...new Set([cwd, realpathSync(this.spec.jobDir)])];
      const ask = this.spec.approvals === "ask";
      const approvalMode = ask ? "promptUnmatched" : "onRequest";
      const permissionProfile = ask ? ":ask-me" : ":auto-review";
      const reviewer = ask ? "human" : "autoReview";
      const { session } = checked(sessionStart, await rpc.call("session/start", {
        commandId: randomUUIDv7(), workspaceRoots, approvalMode, permissionProfile,
        ...(model === null ? {} : { modelId: model }),
      }), "session/start");
      const permissions = session.permissionState;
      if (session.approvalMode.mode !== approvalMode || permissions.profileId !== permissionProfile
        || permissions.reviewerAuthority !== reviewer || !permissions.reviewerAttached
        || permissions.axes.filesystem !== "sandboxed" || permissions.axes.approval === "allowAll") {
        throw new Error(`Muse did not activate ${permissionProfile} with ${approvalMode} and sandbox enforcement`);
      }
      if (model !== null && session.modelId !== model) throw unavailable(`Muse did not select model ${model}`);
      this.sessionId = session.sessionId;

      const row = models.find((entry) => entry.modelId === session.modelId);
      if (requested.success && Array.isArray(row?.variants) && !row.variants.includes(requested.data)) {
        throw unavailable(`Muse model ${session.modelId} does not offer reasoning effort ${requested.data} (available: ${row.variants.join(", ")})`);
      }
      // MSP does not publish the standing effort until a set lands. For a known
      // model with no caller override, set its advertised default and confirm it.
      const effort = requested.success ? requested.data : row?.defaultReasoningEffort;
      if (effort !== undefined) {
        const changed = this.settingEffort = Promise.withResolvers();
        try {
          const commandId = randomUUIDv7();
          const response = rpc.call("session/setReasoningEffort", {
            commandId, sessionId: session.sessionId, reasoningEffort: effort,
          }, 4000).catch((error: unknown) => { throw classify(error, "model_unavailable"); });
          const [accepted, confirmed] = await Promise.all([
            response, within(() => changed.promise, 4000, "Muse did not confirm its reasoning effort"),
          ]);
          if (checked(ack, accepted, "session/setReasoningEffort").commandId !== commandId) {
            throw new RpcTransportError("MSP acknowledged a different reasoning effort command");
          }
          if (confirmed !== effort) throw unavailable(`Muse selected reasoning effort ${confirmed} instead of ${effort}`);
        } finally {
          this.settingEffort = undefined;
        }
      }
      return { model: session.modelId, account: account.state, nativeSessionId: session.sessionId, effective: {
        protocolVersion: init.schema.version, sessionId: session.sessionId, modelProvider: session.providerId, cwd, workspaceRoots,
        approvalMode: session.approvalMode.mode, permissionState: permissions, sandboxAvailability: init.sandboxAvailability,
        reasoningEffort: this.effectiveEffort ?? null,
      } };
    } catch (error) {
      const failure = classify(error);
      this.closeAfterFault();
      throw failure;
    }
  }

  async startTurn(_turn: number, text: string, _hostCommandId: string): Promise<{
    nativeTurnId: string; effective: Record<string, unknown>; confirmed: boolean;
  }> {
    if (!this.rpc || !this.sessionId || this.closing || this.exited) throw transportFailure("Muse session is closed");
    if (this.active) throw new Error("A Muse turn is already active");
    const turn: Turn = { early: [], messages: new Set(), finished: Promise.withResolvers(), foregroundDone: false, steerItems: new Set() };
    const commandId = randomUUIDv7();
    const effective = { reasoningEffort: this.effectiveEffort ?? null };
    this.active = turn;
    this.starting = this.rpc.call("turn/start", {
      commandId, sessionId: this.sessionId, input: [{ type: "text", text }],
      // Pin this turn to the tier MSP confirmed for the session.
      ...(this.effectiveEffort === undefined ? {} : { reasoningEffort: this.effectiveEffort }),
    });
    try {
      const started = checked(turnStart, await this.starting, "turn/start");
      if (started.commandId !== commandId) throw new RpcTransportError("MSP acknowledged a different turn command");
      turn.id = started.turnId;
      for (const event of turn.early) event();
      turn.early.length = 0;
      // MSP acknowledged this command with its own turn ID, so it has the input.
      return { nativeTurnId: started.turnId, effective, confirmed: true };
    } catch (error) {
      this.active = undefined;
      const failure = classify(error);
      if (failure.class === "transport") this.closeAfterFault();
      throw failure;
    } finally {
      this.starting = undefined;
    }
  }

  async steer(nativeTurnId: string, text: string, _hostCommandId: string): Promise<void> {
    const turn = this.active;
    const { rpc, sessionId } = this;
    if (!rpc || !sessionId || this.closing || this.exited || !turn || turn.id !== nativeTurnId
      || turn.interrupt || turn.foregroundDone || turn.steer) {
      throw new SteerRefused("Muse turn can't take more input now; wait for it to end, then send again");
    }
    const commandId = randomUUIDv7();
    const done = Promise.withResolvers<void>();
    let timer: NodeJS.Timeout | undefined;
    const steer: Steer = {
      commandId, acked: false, delivered: false,
      settle(error) {
        if (turn.steer !== steer) return;
        delete turn.steer;
        clearTimeout(timer);
        if (error) done.reject(error);
        else done.resolve();
      },
    };
    // Register before the wire call: the item can arrive before the ack.
    turn.steer = steer;
    timer = setTimeout(() => steer.settle(new Error("Muse did not confirm the steered input in time")), STEER_DEADLINE_MS);
    void rpc.call("turn/steer", {
      commandId, sessionId, expectedTurnId: nativeTurnId, input: [{ type: "text", text }],
    }, STEER_DEADLINE_MS).then((response) => {
      // MSP 1.4.25 answers with the steer's own commandId as turnId, so only commandId is compared.
      const accepted = checked(ack.extend({ turnId: id }), response, "turn/steer");
      if (accepted.commandId !== commandId) throw new RpcTransportError("MSP acknowledged a different steer command");
      steer.acked = true;
      if (steer.delivered) steer.settle();
    }).catch((error: unknown) => steer.settle(steerFailure(error)));
    await done.promise;
  }

  async interrupt(): Promise<void> {
    await this.starting?.catch(() => {});
    const turn = this.active;
    const sessionId = this.sessionId;
    if (!turn?.id || !sessionId || !this.rpc) return;
    const rpc = this.rpc;
    if (!turn.interrupt) {
      const commandId = randomUUIDv7();
      const turnId = turn.id;
      const halt = rpc.call("turn/interrupt", { commandId, sessionId, turnId }, 4000);
      this.withdrawAll();
      turn.interrupt = halt.then((response) => {
        const stopped = checked(ack.extend({ turnId: id }), response, "turn/interrupt");
        if (stopped.commandId !== commandId || stopped.turnId !== turnId) {
          throw transportFailure("MSP acknowledged a different interrupt");
        }
        return turn.finished.promise;
      }, (error: unknown) => {
        if (this.active === turn) throw classify(error);
      });
    }
    await turn.interrupt;
  }

  close(): Promise<void> {
    this.closing ??= this.stopServer();
    return this.closing;
  }

  private spawnServer(): JsonRpc {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("REX_PACK_")) delete env[key];
    }
    env.PATH = [env.PATH, dirname(process.execPath)].filter(Boolean).join(delimiter);
    const child = spawn(this.spec.command, [
      // Native permission profile selection requires a durable MSP host.
      "serve", "--disable-request-user-input",
      ...(this.spec.trust.folder ? ["--trust-workspace"] : []),
    ], { cwd: this.spec.workdir, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { this.stderrTail = (this.stderrTail + chunk).slice(-4096); });
    const rpc = new JsonRpc(child.stdout, child.stdin, {
      notification: (method, value) => this.notification(method, value),
      request: (method, value) => {
        if (method !== approvalMethod) throw new RpcError(-32601, "Unsupported MSP request");
        const request = checked(approval, value, method);
        // Send the presentation receipt before an immediate report-policy decision.
        setImmediate(() => this.forTurn(request.sessionId, (turn) => {
          if (turn.id === request.turnId && !turn.interrupt) this.presentApproval(request);
        }));
        return {};
      },
      fault: (error) => {
        this.settingEffort?.reject(error);
        this.finish("failed", transportFailure(error.message));
        this.closeAfterFault();
      },
    }, { versioned: true, label: "Muse MSP" });
    this.rpc = rpc;
    child.once("spawn", () => {
      if (!child.pid) return;
      try {
        const identity = processInfo(child.pid);
        if (!identity || identity.pgid !== child.pid) throw new Error("Missing detached process identity");
        this.group = { pid: child.pid, ...identity };
        this.hooks.emit({ type: "spawned", ...this.group });
      } catch {
        this.hooks.emit({ type: "spawn.unverified" });
        rpc.stop(new RpcTransportError("Could not verify the Muse process identity"));
        child.kill();
        this.closeAfterFault();
      }
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      rpc.stop(error.code === "ENOENT" ? error : new RpcTransportError(error.message));
    });
    child.once("exit", () => {
      // A descendant can retain the pipes after the process leader exits.
      setTimeout(() => { if (!this.exited) this.closeAfterFault(); }, 100).unref();
    });
    child.once("close", (code, signal) => {
      this.exited = true;
      const error = new RpcTransportError("Muse MSP exited");
      this.settingEffort?.reject(error);
      rpc.stop(error);
      this.finish("failed", transportFailure("Muse MSP exited"));
      setImmediate(() => this.hooks.emit({ type: "exited", code, signal, stderrTail: this.stderrTail }));
    });
    return rpc;
  }

  private closeAfterFault(): void {
    void this.close().catch(() => {
      this.hooks.emit({ type: "notice", text: "Could not confirm that the Muse process group stopped" });
    });
  }

  private async stopServer(): Promise<void> {
    this.finish("failed", transportFailure("Muse MSP closed"));
    this.rpc?.stop(new RpcTransportError("Muse MSP closed"));
    const child = this.child;
    if (!child || this.exited) return;
    const leaderExited = () => child.exitCode !== null || child.signalCode !== null;
    child.stdin.end();
    // Let the server process stdin EOF before falling back to group termination.
    if (!leaderExited()) await sleep(100);
    if (this.exited) return;
    if (this.group && !leaderExited() && await reapGroup(this.group, 2000, false, leaderExited)) return;
    if (!leaderExited()) await sleep(100);
    if (!leaderExited()) throw new Error("Could not confirm that the Muse process group stopped");
    child.stdout.destroy();
    child.stderr.destroy();
  }

  private forTurn(sessionId: string, handler: (turn: Turn) => void): void {
    const turn = this.active;
    if (sessionId !== this.sessionId || !turn) return;
    if (turn.id) handler(turn);
    else turn.early.push(() => { if (this.active === turn) handler(turn); });
  }

  private notification(method: string, value: unknown): void {
    const envelope = sessionEvent.safeParse(value);
    if (!envelope.success || envelope.data.sessionId !== this.sessionId) return;
    const sessionId = envelope.data.sessionId;
    switch (method) {
      case "session/reasoningEffortChanged": {
        const { reasoningEffort } = checked(z.object({ reasoningEffort: effortTier }), value, method);
        this.effectiveEffort = reasoningEffort;
        this.settingEffort?.resolve(reasoningEffort);
        break;
      }
      case "session/tokenUsage": {
        const { turnId, modelId } = checked(turnEvent.extend({ modelId: id.nullable() }), value, method);
        this.forTurn(sessionId, (turn) => {
          if (turn.id === turnId && modelId) this.reportModel(turn, modelId);
        });
        break;
      }
      case "turn/foregroundCompleted": {
        const event = checked(turnEvent, value, method);
        this.forTurn(sessionId, (turn) => {
          if (turn.id !== event.turnId) return;
          turn.foregroundDone = true;
          this.expireSteer(turn);
        });
        break;
      }
      case "turn/completed": {
        const event = checked(turnComplete, value, method);
        this.forTurn(sessionId, (turn) => {
          if (turn.id !== event.turnId) return;
          if (event.terminal === "completed") this.finish("completed");
          else if (event.terminal === "cancelled") this.finish("interrupted");
          else if (event.terminal === "failed" && !event.error && event.reason) {
            this.finish("failed", transportFailure(event.reason));
          } else this.finish("failed", museFailure(
            event.error?.message ?? event.reason ?? `Muse ended the turn (${event.terminal})`,
            event.error?.kind ?? event.terminal, event.error,
          ));
        });
        break;
      }
      case "approval/resolved": {
        const { approvalId, turnId } = checked(turnEvent.extend({ approvalId: id }), value, method);
        this.forTurn(sessionId, (turn) => {
          if (turn.id !== turnId) return;
          this.settled.add(approvalId);
          this.withdraw(approvalId);
        });
        break;
      }
      case "item/started":
      case "item/completed": {
        const { item } = checked(itemEvent, value, method);
        this.forTurn(sessionId, (turn) => {
          if (!turn.id || item.turnId !== turn.id) return;
          const started = method === "item/started";
          if (item.kind === "agentMessage") {
            if (started) turn.messages.add(item.itemId);
            else {
              turn.messages.delete(item.itemId);
              if (item.text) this.hooks.emit({ type: "message", nativeTurnId: turn.id, text: item.text });
            }
          } else if (item.kind === "userMessage") {
            const steer = turn.steer;
            // A matching commandId is positive evidence. Without one, accept an item only if it
            // has not already confirmed an earlier steer. A different commandId never confirms.
            const ours = item.commandId === undefined ? !turn.steerItems.has(item.itemId) : item.commandId === steer?.commandId;
            if (steer && item.steered === true && ours) {
              turn.steerItems.add(item.itemId);
              steer.delivered = true;
              if (steer.acked) steer.settle();
            }
          } else if (item.kind === "toolCall") {
            this.hooks.emit({ type: "tool", nativeTurnId: turn.id, id: item.itemId,
              status: started ? "started" : item.status === "completed" ? "completed" : "failed",
              title: item.fallbackText ?? item.tool ?? "Muse tool call",
              ...museToolMeta(item.tool, item.fallbackText),
            });
          }
        });
        break;
      }
      case "item/delta": {
        const { itemId, delta, field } = checked(deltaEvent, value, method);
        this.forTurn(sessionId, (turn) => {
          if (turn.id && turn.messages.has(itemId) && (field === undefined || field === "text")) {
            this.hooks.emit({ type: "text.delta", nativeTurnId: turn.id, text: delta });
          }
        });
        break;
      }
    }
  }

  private reportModel(turn: Turn, model: string): void {
    if (!turn.id || turn.model === model) return;
    turn.model = model;
    this.hooks.emit({ type: "model", nativeTurnId: turn.id, model });
  }

  // An unconfirmed steer is unknown once its turn can no longer take input. Wait one tick so an
  // ack that arrived in the same read as the item and the end can still confirm it.
  private expireSteer(turn: Turn): void {
    const steer = turn.steer;
    if (!steer) return;
    setImmediate(() => steer.settle(new Error("Muse turn ended before it confirmed the input")));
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
    const pending = this.pending.get(approvalId);
    this.pending.delete(approvalId);
    pending?.controller.abort();
  }

  private withdrawAll(): void {
    for (const id of this.pending.keys()) this.withdraw(id);
  }

  private presentApproval(request: Approval): void {
    const { approvalId, currentRequirementId } = request;
    const index = currentRequirementId.sourceIndex;
    if (this.settled.has(approvalId) || currentRequirementId.approvalId !== approvalId
      || (this.pending.get(approvalId)?.index ?? -1) >= index) return;
    this.withdraw(approvalId);
    const controller = new AbortController();
    this.pending.set(approvalId, { index, controller });
    void this.decideApproval(request, controller.signal).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      this.finish("failed", classify(error));
      this.closeAfterFault();
    });
  }

  private async decideApproval(request: Approval, signal: AbortSignal): Promise<void> {
    const { approvalId, currentRequirementId, sessionId, subject } = request;
    if (subject.kind === "shell" && !subject.command) throw new Error("Muse sent a shell approval without its command");
    const once = request.availableChoices.filter((choice) => choice.scope === "once");
    const allow = once.find((choice) => choice.decision === "approved");
    const reject = once.find((choice) => choice.decision === "denied" || choice.decision === "abort");
    if (!allow || !reject) throw new Error("Muse did not offer one-shot approval and denial choices");
    const draft = approvalDraft(request);
    const target = subject.kind === "fileAccess" && subject.access === "write" ? subject.path : undefined;
    const policy = isCanonicalReportPath(this.spec.jobDir, target) && logReportWrite(this.spec.jobDir, target);
    const decision = policy ? { kind: "approve" } as const : await this.hooks.request(draft, signal);
    if (signal.aborted || decision.kind === "cancel") return;
    const choice = decision.kind === "approve" ? allow : reject;
    if (policy) this.hooks.policyDecision({ outcome: "approve", method: approvalMethod,
      nativeId: approvalId, nativeTurnId: request.turnId });
    try {
      await this.rpc?.call("approval/decide", {
        sessionId, approvalId, commandId: randomUUIDv7(), requirementId: currentRequirementId, choiceId: choice.choiceId,
        ...(decision.kind === "deny" && choice.acceptsFeedback && decision.message ? { feedback: decision.message } : {}),
      });
    } catch (error) {
      const race = error instanceof RpcError && record.safeParse(error.data).data?.kind;
      // A native stop or a newer requirement may win while our click is in flight.
      if (race !== "approvalAlreadyResolved" && race !== "approvalRequirementStale") throw error;
    }
  }
}

const UNSAFE_TOOL_NAME_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

const MUSE_TOOL_KINDS = new Map<string, { kind: ToolKind; summary?: string }>([
  ["read", { kind: "read" }],
  ["read_file", { kind: "read" }],
  ["readfile", { kind: "read" }],
  ["view", { kind: "read" }],
  ["view_file", { kind: "read" }],
  ["open_file", { kind: "read" }],
  ["edit", { kind: "edit" }],
  ["edit_file", { kind: "edit" }],
  ["editfile", { kind: "edit" }],
  ["write", { kind: "edit" }],
  ["write_file", { kind: "edit" }],
  ["writefile", { kind: "edit" }],
  ["create_file", { kind: "edit" }],
  ["replace_in_file", { kind: "edit" }],
  ["search_replace", { kind: "edit" }],
  ["str_replace_editor", { kind: "edit" }],
  ["multi_edit", { kind: "edit" }],
  ["multiedit", { kind: "edit" }],
  ["notebook_edit", { kind: "edit" }],
  ["notebookedit", { kind: "edit" }],
  ["apply_patch", { kind: "edit" }],
  ["patch", { kind: "edit" }],
  ["delete", { kind: "edit", summary: "Deleted file" }],
  ["delete_file", { kind: "edit", summary: "Deleted file" }],
  ["remove_file", { kind: "edit", summary: "Deleted file" }],
  ["move", { kind: "edit", summary: "Moved file" }],
  ["move_file", { kind: "edit", summary: "Moved file" }],
  ["rename_file", { kind: "edit", summary: "Moved file" }],
  ["bash", { kind: "run" }],
  ["shell", { kind: "run" }],
  ["sh", { kind: "run" }],
  ["exec", { kind: "run" }],
  ["execute", { kind: "run" }],
  ["run", { kind: "run" }],
  ["run_command", { kind: "run" }],
  ["command", { kind: "run" }],
  ["terminal", { kind: "run" }],
  ["grep", { kind: "search" }],
  ["ripgrep", { kind: "search" }],
  ["rg", { kind: "search" }],
  ["glob", { kind: "search" }],
  ["find", { kind: "search" }],
  ["find_files", { kind: "search" }],
  ["search", { kind: "search" }],
  ["search_files", { kind: "search" }],
  ["code_search", { kind: "search" }],
  ["list_dir", { kind: "search" }],
  ["list_files", { kind: "search" }],
  ["ls", { kind: "search" }],
  ["web_search", { kind: "web" }],
  ["websearch", { kind: "web" }],
  ["search_web", { kind: "web" }],
  ["web_fetch", { kind: "web", summary: "URL" }],
  ["webfetch", { kind: "web", summary: "URL" }],
  ["fetch", { kind: "web", summary: "URL" }],
  ["fetch_url", { kind: "web", summary: "URL" }],
  ["agent", { kind: "agent" }],
  ["task", { kind: "agent" }],
  ["subagent", { kind: "agent" }],
  ["spawn_agent", { kind: "agent" }],
  ["delegate", { kind: "agent" }],
]);

function museToolMeta(tool?: string, fallbackText?: string): ToolOptionalData {
  try {
    const raw = tool ?? fallbackText;
    if (typeof raw !== "string") return sanitizeToolOptionalFields({ kind: "other" });
    const trimmed = raw.trim();
    const known = MUSE_TOOL_KINDS.get(trimmed.toLowerCase());
    if (known) {
      return sanitizeToolOptionalFields(known);
    }
    if (tool !== undefined && tool.startsWith("mcp__") && !UNSAFE_TOOL_NAME_CHARS.test(tool)) {
      const rest = tool.slice(5);
      const sep = rest.indexOf("__");
      const server = sep > 0 ? rest.slice(0, sep) : "";
      const name = sep > 0 ? rest.slice(sep + 2) : "";
      if (server.length > 0 && name.length > 0) {
        return sanitizeToolOptionalFields({ kind: "other", summary: `${server}/${name}` });
      }
    }
    return sanitizeToolOptionalFields({ kind: "other" });
  } catch {
    return {};
  }
}
