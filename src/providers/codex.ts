import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { processInfo, reapGroup, type GroupIdentity } from "../host/hoststate.ts";
import type { HostSpec } from "../host/protocol.ts";
import { Failure, type Capabilities, type Decision, type ProviderSession, type RequestDraft, type SessionHooks } from "../host/session.ts";
import { classifyCodexError } from "./codex-errors.ts";
import { JsonRpc, RpcError, RpcTransportError, type RpcId } from "./jsonrpc.ts";

const packageVersion = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  version: string;
}).version;

const text = z.string();
const optionalText = text.nullish();
const object = z.record(text, z.unknown());
const id = text.min(1);
const turnRef = z.object({ threadId: id, turnId: id });
const accountSchema = z.object({
  account: z.object({ type: id, planType: optionalText }).nullable(),
  requiresOpenaiAuth: z.boolean(),
});
const threadSchema = z.object({
  thread: z.object({ id }),
  model: id,
  modelProvider: id,
  cwd: optionalText,
  sandbox: z.looseObject({ type: id, networkAccess: z.boolean().optional() }),
  approvalPolicy: z.union([text, object]),
  approvalsReviewer: id,
  reasoningEffort: optionalText,
});
const modelListSchema = z.object({
  data: z.array(z.object({
    id,
    model: id,
    supportedReasoningEfforts: z.array(z.object({ reasoningEffort: id })),
  })),
  nextCursor: id.nullish(),
});
const turnStartSchema = z.object({ turn: z.object({ id }) });
const completedSchema = z.object({
  threadId: id,
  turn: z.object({ id, status: z.enum(["completed", "interrupted", "failed"]), error: object.nullish() }),
});
const questionSchema = z.object({
  id,
  question: text,
  isSecret: z.boolean(),
  options: z.array(z.object({ label: text })).nullish(),
});
const scopeFields = z.object({
  network: object.nullish(),
  fileSystem: object.nullish(),
});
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

function nativeRequestId(value: RpcId): string {
  // Preserve the distinction between server IDs 1 and "1".
  return JSON.stringify(value);
}

function approvalReply(method: string, decision: Decision): unknown {
  if (method === "execCommandApproval" || method === "applyPatchApproval") {
    if (decision.kind === "approve") return { decision: "approved" };
    if (decision.kind === "cancel") return { decision: "abort" };
    return { decision: { denied: { rejection: decision.kind === "deny" ? decision.message ?? "" : "" } } };
  }
  if (decision.kind === "cancel") return { decision: "cancel" };
  return { decision: decision.kind === "approve" ? "accept" : "decline" };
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
  private terminal: Promise<void> | undefined;
  private closing: Promise<void> | undefined;
  private modelList: Capabilities["modelList"] = "advisory";
  private stderrTail = "";
  private exited = false;
  private readonly filePaths = new Map<string, string[]>();

  constructor(spec: HostSpec, hooks: SessionHooks) {
    this.spec = spec;
    this.hooks = hooks;
  }

  get capabilities(): Capabilities {
    return { approvals: true, questions: true, interrupt: true, modelList: this.modelList };
  }

  async open(): Promise<{ model: string; account: string | null; effective: Record<string, unknown> }> {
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

      const { account, requiresOpenaiAuth } = checked(accountSchema, await rpc.call("account/read", {
        refreshToken: false,
      }), "account/read");
      if (account === null && requiresOpenaiAuth) {
        throw {
          class: "sign_in", message: "Codex is not signed in. Run codex login.",
          code: "unauthorized", retryable: false,
        } satisfies Failure;
      }
      const thread = checked(threadSchema, await rpc.call("thread/start", {
        cwd: this.spec.workdir,
        ...(this.spec.model === null ? {} : { model: this.spec.model }),
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandbox: "workspace-write",
      }), "thread/start");
      if (thread.approvalPolicy !== "on-request" || thread.approvalsReviewer !== "user"
        || thread.sandbox.type !== "workspaceWrite" || thread.sandbox.networkAccess !== false) {
        throw {
          class: "provider", message: "Codex did not enable on-request user approval with workspace-write sandboxing.",
          code: null, retryable: false,
        } satisfies Failure;
      }
      const warnings = await this.validateModel(rpc, thread);
      this.threadId = thread.thread.id;
      this.threadModel = thread.model;
      return {
        model: thread.model,
        account: account?.planType ?? account?.type ?? null,
        effective: {
          userAgent: server.userAgent,
          modelProvider: thread.modelProvider,
          cwd: thread.cwd ?? null,
          approvalPolicy: thread.approvalPolicy,
          approvalsReviewer: thread.approvalsReviewer,
          sandbox: thread.sandbox,
          reasoningEffort: thread.reasoningEffort ?? null,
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

  async startTurn(_turn: number, input: string, _commandId: string): Promise<{
    nativeTurnId: string;
    effective: Record<string, unknown>;
  }> {
    if (!this.threadId || !this.rpc || this.closing || this.exited) {
      throw classifyCodexError(new RpcTransportError("Codex session is closed"));
    }
    if (this.earlyFrames || this.activeTurn || this.terminal) {
      throw {
        class: "provider", message: "A Codex turn is already active", code: null, retryable: false,
      } satisfies Failure;
    }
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
      return { nativeTurnId: turn.id, effective };
    } catch (error) {
      this.flushEarlyFrames();
      const failure = await this.failure(error);
      if (failure.class === "transport") this.closeAfterFault();
      throw failure;
    } finally {
      this.starting = undefined;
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

  private closeAfterFault(): void {
    void this.close().catch(() => {
      this.hooks.emit({ type: "notice", text: "Could not confirm that the Codex app-server group stopped" });
    });
  }

  private spawnServer(): JsonRpc {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("REX_PACK_") || this.spec.scrubEnv.includes(key)) delete env[key];
    }
    // An absolute Codex npm shim can still use /usr/bin/env node.
    if (!this.spec.scrubEnv.includes("PATH")) {
      env.PATH = [env.PATH, dirname(process.execPath)].filter(Boolean).join(delimiter);
    }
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
    // The old leader or its identity is gone. Stop reading inherited pipes
    // without signaling a group whose ownership we cannot verify.
    child.stdout.destroy();
    child.stderr.destroy();
    this.finishServer(child.exitCode, child.signalCode);
    if (!leaderExited()) {
      child.unref();
      throw new Error("Could not confirm that the Codex app-server group stopped");
    }
  }

  private async validateModel(rpc: JsonRpc, thread: z.infer<typeof threadSchema>): Promise<string[]> {
    if (this.spec.model === null && this.spec.effort === null) return [];
    const warnings: string[] = [];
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
    if (failure.class !== "usage_limit" || !this.rpc) return failure;
    try {
      const response = await this.rpc.call("account/rateLimits/read", { excludeResetCreditDetails: true }, 1_500);
      const { rateLimits } = usageSchema.parse(response);
      const now = Date.now();
      const windows = [rateLimits.primary, rateLimits.secondary]
        .flatMap((window) => window && window.usedPercent >= 100 ? [window.resetsAt] : []);
      const resetTimes = [...windows, rateLimits.individualLimit?.remainingPercent === 0
        ? rateLimits.individualLimit.resetsAt : null];
      const exhausted = resetTimes.filter((time): time is number =>
        typeof time === "number" && time * 1_000 > now && time * 1_000 < 8.64e15);
      // An exhausted short window cannot recover usage while a longer one is still exhausted.
      if (exhausted.length > 0) failure.resetAt = new Date(Math.max(...exhausted) * 1_000).toISOString();
    } catch {
      // A missing quota snapshot does not change the original failure.
    }
    return failure;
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

  private dispatchNotification(method: string, value: unknown): void {
    if (method === "serverRequest/resolved") {
      const { requestId, threadId } = z.object({ requestId: z.union([text, z.number()]), threadId: id }).parse(value);
      if (threadId === this.threadId && this.rpc?.withdraw(requestId)) {
        this.hooks.emit({ type: "request.withdrawn", nativeId: nativeRequestId(requestId) });
      }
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
      if (turn.status === "failed") {
        this.terminal = this.failure(turn.error).then((failure) => {
          this.terminal = undefined;
          this.hooks.emit({ type: "turn.ended", nativeTurnId, status: "failed", failure });
        });
      } else {
        this.hooks.emit({ type: "turn.ended", nativeTurnId, status: turn.status });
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
    });
  }

  private request(method: string, value: unknown, requestId: RpcId, signal: AbortSignal): unknown {
    if (method === "mcpServer/elicitation/request") {
      const params = object.safeParse(value);
      const turn = params.success ? params.data.turnId : null;
      this.hooks.policyDecision({
        outcome: "deny", method,
        nativeId: nativeRequestId(requestId), nativeTurnId: typeof turn === "string" ? turn : null,
      });
      this.hooks.emit({ type: "notice", text: "Codex MCP elicitation declined by policy" });
      return { action: "decline", content: null, _meta: null };
    }
    switch (method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
      case "item/permissions/requestApproval":
      case "item/tool/requestUserInput":
      case "execCommandApproval":
      case "applyPatchApproval":
        return new Promise((resolve, reject) => this.enqueue(() => {
          void this.decide(method, value, requestId, signal).then(resolve, reject);
        }));
      default:
        this.hooks.emit({ type: "notice", text: `Unsupported Codex app-server request (${method})` });
        throw new RpcError(-32601, "Method not supported by rex-pack");
    }
  }

  private async decide(method: string, value: unknown, requestId: RpcId, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted) return;
    const nativeTurnId = this.activeTurn;
    const legacy = method === "execCommandApproval" || method === "applyPatchApproval";
    const params = object.parse(value);
    const matches = legacy ? params.conversationId === this.threadId
      : turnRef.safeParse(value).success && params.threadId === this.threadId && params.turnId === nativeTurnId;
    const draft = {
      nativeId: nativeRequestId(requestId), method, blocking: true,
      nativeTurnId: nativeTurnId ?? null,
    };
    const ask = (details: Omit<RequestDraft, "nativeId" | "method" | "nativeTurnId">) =>
      nativeTurnId && matches ? this.hooks.request({ ...draft, ...details }, signal) : { kind: "cancel" } as const;
    const reason = optionalText.parse(params.reason);
    const why = reason == null ? {} : { reason };
    switch (method) {
      case "item/commandExecution/requestApproval":
      case "execCommandApproval": {
        const available = legacy ? null : z.array(z.unknown()).nullish().parse(params.availableDecisions);
        if (available && !available.includes("accept")) {
          if (nativeTurnId && matches) {
            this.hooks.policyDecision({ outcome: "deny", method, nativeId: draft.nativeId, nativeTurnId });
            this.hooks.emit({ type: "notice", text: "Codex command declined because it offers no one-time approval." });
          }
          return { decision: "decline" };
        }
        const command = legacy
          ? z.array(text).parse(params.command).map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'").join(" ")
          : optionalText.parse(params.command);
        const cwd = optionalText.parse(params.cwd);
        const extra = [params.additionalPermissions, params.networkApprovalContext].filter((part) => part != null);
        const title = params.kind === "writeStdin" ? "Send terminal input" : "Run command";
        return approvalReply(method, await ask({
          kind: "command", blocking: true, title, ...why,
          ...(command == null ? {} : { command }),
          ...(cwd == null ? {} : { cwd }),
          ...(extra.length ? { reason: [reason, ...extra.map((part) => JSON.stringify(part))].filter(Boolean).join("\n") } : {}),
        }));
      }
      case "item/fileChange/requestApproval":
      case "applyPatchApproval": {
        const paths = legacy ? Object.keys(object.parse(params.fileChanges))
          : this.filePaths.get(id.parse(params.itemId));
        const grantRoot = optionalText.parse(params.grantRoot);
        return approvalReply(method, await ask({
          kind: "file_change", blocking: true, title: "Change files", ...why,
          ...(paths ? { paths } : {}),
          ...(grantRoot ? { reason: [reason, `Provider requested root: ${grantRoot}`].filter(Boolean).join("\n") } : {}),
        }));
      }
      case "item/permissions/requestApproval": {
        const profile = scopeFields.parse(params.permissions);
        const permissions = {
          ...(profile.network == null ? {} : { network: profile.network }),
          ...(profile.fileSystem == null ? {} : { fileSystem: profile.fileSystem }),
        };
        const decision = await ask({
          kind: "permission", blocking: true,
          title: `Grant permissions for the rest of this turn: ${JSON.stringify(permissions)}`,
          cwd: text.parse(params.cwd), ...why,
        });
        return { permissions: decision.kind === "approve" ? permissions : {}, scope: "turn" };
      }
      case "item/tool/requestUserInput": {
        const questions = z.array(questionSchema).parse(params.questions).map((question) => ({
          id: question.id, text: question.question, secret: question.isSecret,
          ...(question.options ? { options: question.options.map(({ label }) => label) } : {}),
        }));
        const decision = await ask({
          kind: "question", blocking: z.boolean().optional().parse(params.isBlocking) ?? true,
          title: "Codex needs input", questions,
        });
        return {
          answers: decision.kind === "answer"
            ? Object.fromEntries(questions
              .filter(({ id }) => Object.hasOwn(decision.answers, id))
              .map(({ id }) => [id, { answers: [decision.answers[id]] }]))
            : {},
        };
      }
    }
  }
}

export function createCodexSession(spec: HostSpec, hooks: SessionHooks): ProviderSession {
  return new CodexSession(spec, hooks);
}
