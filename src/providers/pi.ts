// Pi's native RPC protocol: LF-delimited JSON records on stdin/stdout, correlated by an optional string id.

import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { HostSpec } from "../protocol/host.ts";
import { type Failure, type ProviderSession, type SessionHooks, transportFailure } from "../protocol/session.ts";
import { classifyPiError, PiCommandError, ProviderFailure } from "./errors.ts";
import { JsonlProcess } from "./jsonl-process.ts";
import { RpcTimeoutError, RpcTransportError } from "./jsonrpc.ts";
import { checked, childEnv } from "./shared.ts";
import { namedToolMeta, summarizeSafeCommand } from "./tool-summary.ts";

const id = z.string().min(1);
const stateSchema = z.looseObject({
  sessionId: id,
  model: z.looseObject({ id, provider: z.string().optional() }).nullable().optional(),
  thinkingLevel: z.string().optional(),
});
const dispositionSchema = z.looseObject({ disposition: z.enum(["started", "queued", "handled"]).optional() });
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const THINKING_SUFFIX = /:(?:off|minimal|low|medium|high|xhigh|max)$/i;
const LABEL = "Pi";

interface PiTimings {
  /** get_state budget; the host allows 60s for open, so stay below it. */
  openMs?: number;
  /** Prompt budget; compaction, auth and extension preflight can outrun a short one. */
  promptMs?: number;
}

type Rec = { type?: unknown; [key: string]: unknown };
type Turn = { nativeTurnId: string; failure?: Failure };

const modelUnavailable = (message: string): Failure => ({
  class: "model_unavailable",
  message,
  code: null,
  retryable: false,
});

/** A detached `pi --mode rpc` child: JSONL commands out, responses and events in. */
export class PiSession implements ProviderSession {
  readonly capabilities = { approvals: false, questions: false, interrupt: true, modelList: "none" } as const;
  private readonly spec: HostSpec;
  private readonly hooks: SessionHooks;
  private readonly timings: { openMs: number; promptMs: number };
  private proc: JsonlProcess | undefined;
  private closed = false;
  private sessionId: string | undefined;
  private active: Turn | undefined;
  private nextId = 0;
  private readonly pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }
  >();

  constructor(spec: HostSpec, hooks: SessionHooks, timings: PiTimings = {}) {
    this.spec = spec;
    this.hooks = hooks;
    this.timings = { openMs: timings.openMs ?? 30_000, promptMs: timings.promptMs ?? 60_000 };
  }

  async open() {
    if (this.proc || this.closed) throw transportFailure("Pi session can only be opened once");
    const proc = this.spawn();
    this.proc = proc;
    try {
      const state = checked(stateSchema, await this.call("get_state", {}, this.timings.openMs), "get_state", LABEL);
      this.sessionId = state.sessionId;
      this.validate(state);
      const effective = { thinkingLevel: state.thinkingLevel ?? null, model: state.model ?? null };
      return { model: state.model?.id ?? null, account: null, nativeSessionId: state.sessionId, effective };
    } catch (error) {
      proc.closeAfterFault();
      throw await this.startupFailure(error, proc);
    }
  }

  /** SAFETY: a bogus model or failed sign-in makes Pi exit before any reply; surface its stderr tail instead of a bare transport error. */
  private async startupFailure(error: unknown, proc: JsonlProcess): Promise<Failure> {
    const failure = classifyPiError(error);
    if (failure.class !== "transport") return failure;
    // The exit may still be in flight through the fault grace; give it a bounded moment to land.
    for (let waited = 0; !proc.exited && waited < 2_000; waited += 50) await sleep(50);
    if (!proc.exited) return failure;
    const tail = proc.stderr.trim();
    const mapped = tail ? classifyPiError(new Error(tail)) : undefined;
    return mapped && mapped.class !== "provider" && mapped.class !== "transport" ? mapped : failure;
  }

  async startTurn(_turn: number, text: string, commandId: string) {
    if (!this.proc?.usable || !this.sessionId) throw transportFailure("Pi session is closed");
    if (this.active)
      throw new ProviderFailure({
        class: "provider",
        message: "A Pi turn is already active",
        code: null,
        retryable: false,
      });
    this.active = { nativeTurnId: commandId };
    try {
      const data = await this.call("prompt", { message: text }, this.timings.promptMs);
      if (dispositionSchema.safeParse(data).data?.disposition === "handled") this.handled();
      return { nativeTurnId: commandId, effective: {}, confirmed: true };
    } catch (error) {
      this.active = undefined;
      const failure = classifyPiError(error);
      // SAFETY: a timed-out or broken prompt leaves the stream out of sync, so retire the session.
      if (failure.class === "transport") this.proc?.closeAfterFault();
      throw failure;
    }
  }

  async interrupt(): Promise<void> {
    if (!this.proc?.usable) return;
    // SAFETY: abort continues queued messages, so the queue is cleared before the abort is sent.
    await this.call("clear_queue", {}, 5_000).catch(() => undefined);
    await this.call("abort", {}, 10_000).catch(() => undefined);
  }

  close(): Promise<void> {
    this.closed = true;
    this.failPending(new RpcTransportError(`${LABEL} closed`));
    return this.proc?.close() ?? Promise.resolve();
  }

  isUsable(): boolean {
    return !this.closed && !!this.proc?.usable;
  }

  private spawn(): JsonlProcess {
    const { command, workdir, hostDir, model, effort, trust } = this.spec;
    const args = ["--mode", "rpc", "--session-dir", join(hostDir, "pi-sessions")];
    if (model !== null) args.push("--model", model);
    if (effort !== null) args.push("--thinking", effort);
    // SAFETY: project-local Pi resources are code; --no-approve suppresses them unless hooks were trusted.
    if (!trust.explicitHooks) args.push("--no-approve");
    return new JsonlProcess({
      label: LABEL,
      command,
      args,
      cwd: workdir,
      env: childEnv(),
      emit: (event) => this.hooks.emit(event),
      record: (value) => this.record(value),
      onFault: (error) => this.failPending(error),
      graceMs: 100,
    });
  }

  private validate(state: z.infer<typeof stateSchema>): void {
    const { model } = this.spec;
    if (model === null) return;
    const selected = state.model;
    if (selected === undefined || selected === null)
      throw modelUnavailable(`Pi did not select the requested model ${model}`);
    // PROTOCOL: Pi resolves --model as a case-insensitive pattern (optional ":<thinking>" suffix) and
    // clamps thinking to the levels the model supports, so compare loosely and report what Pi applied.
    const pattern = model.replace(THINKING_SUFFIX, "").toLowerCase();
    const resolved = [selected.id, selected.provider ? `${selected.provider}/${selected.id}` : selected.id].map((s) =>
      s.toLowerCase(),
    );
    if (!resolved.some((candidate) => candidate.includes(pattern) || pattern.includes(candidate)))
      throw modelUnavailable(
        `Pi resolved ${model} to ${selected.provider ? `${selected.provider}/` : ""}${selected.id}`,
      );
  }

  private call(command: string, params: object = {}, timeoutMs = 15_000): Promise<unknown> {
    const proc = this.proc;
    if (!proc?.usable) return Promise.reject(new RpcTransportError(`${LABEL} is not running`));
    const requestId = `rp-${++this.nextId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new RpcTimeoutError(`${LABEL} ${command} timed out`));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      proc.send({ id: requestId, type: command, ...params });
    });
  }

  private record(value: unknown): void {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return;
    const rec = value as Rec;
    if (rec.type === "response") {
      this.respond(rec);
      return;
    }
    if (rec.type === "extension_ui_request") {
      this.uiRequest(rec);
      return;
    }
    this.event(rec);
  }

  private respond(rec: Rec): void {
    const pending = typeof rec.id === "string" ? this.pending.get(rec.id) : undefined;
    if (!pending) return;
    this.pending.delete(rec.id as string);
    if (pending.timer) clearTimeout(pending.timer);
    if (rec.success === false) pending.reject(new PiCommandError(String(rec.error ?? `${LABEL} command failed`)));
    else pending.resolve(rec.data);
  }

  private uiRequest(rec: Rec): void {
    const method = typeof rec.method === "string" ? rec.method : "";
    // SAFETY: a headless worker cannot answer dialogs; cancelling keeps extensions from deadlocking it.
    if (DIALOG_METHODS.has(method) && typeof rec.id === "string") {
      this.proc?.send({ type: "extension_ui_response", id: rec.id, cancelled: true });
      this.hooks.emit({ type: "notice", text: `Cancelled a Pi extension dialog (${method})` });
    }
  }

  private event(rec: Rec): void {
    const turn = this.active;
    if (!turn) return;
    switch (rec.type) {
      case "message_update":
        this.textDelta(turn, rec);
        break;
      case "message_end":
        this.messageEnd(turn, rec);
        break;
      case "tool_execution_start":
      case "tool_execution_end":
        this.tool(turn, rec);
        break;
      case "auto_retry_end":
        if (rec.success === false)
          turn.failure = classifyPiError(new PiCommandError(errorMessage(rec.finalError, "Pi retry failed")));
        break;
      case "agent_settled":
        this.settled(turn, rec);
        break;
      default:
        break;
    }
  }

  private textDelta(turn: Turn, rec: Rec): void {
    const update = rec.assistantMessageEvent;
    if (typeof update !== "object" || update === null) return;
    const delta = (update as Rec).delta;
    if ((update as Rec).type === "text_delta" && typeof delta === "string" && delta)
      this.hooks.emit({ type: "text.delta", nativeTurnId: turn.nativeTurnId, text: delta });
  }

  private messageEnd(turn: Turn, rec: Rec): void {
    const message = rec.message;
    if (typeof message !== "object" || message === null) return;
    const msg = message as Rec;
    if (msg.role !== "assistant") return;
    const text = assistantText(msg.content);
    if (text) this.hooks.emit({ type: "message", nativeTurnId: turn.nativeTurnId, text });
    if (msg.stopReason === "error")
      turn.failure = classifyPiError(new PiCommandError(errorMessage(msg.errorMessage, "Pi reported a turn error")));
  }

  private tool(turn: Turn, rec: Rec): void {
    const callId = typeof rec.toolCallId === "string" ? rec.toolCallId : undefined;
    const toolName = typeof rec.toolName === "string" ? rec.toolName : undefined;
    if (!callId || !toolName) return;
    if (rec.type === "tool_execution_start") {
      const meta = namedToolMeta(toolName);
      const command = (rec.args as Rec | undefined)?.command;
      const summary = typeof command === "string" ? summarizeSafeCommand(command).summary : undefined;
      const title = summary ?? toolName;
      this.hooks.emit({ type: "tool", nativeTurnId: turn.nativeTurnId, id: callId, status: "started", title, ...meta });
      return;
    }
    const duration = typeof rec.durationMs === "number" && rec.durationMs >= 0 ? { durationMs: rec.durationMs } : {};
    this.hooks.emit({
      type: "tool",
      nativeTurnId: turn.nativeTurnId,
      id: callId,
      status: rec.isError === true ? "failed" : "completed",
      title: toolName,
      ...duration,
    });
  }

  private settled(turn: Turn, rec: Rec): void {
    this.active = undefined;
    const status = rec.aborted === true ? "interrupted" : turn.failure ? "failed" : "completed";
    this.hooks.emit({
      type: "turn.ended",
      nativeTurnId: turn.nativeTurnId,
      status,
      ...(turn.failure && status === "failed" ? { failure: turn.failure } : {}),
    });
  }

  /** PROTOCOL: a handled prompt starts no run, so the turn ends at once instead of waiting for agent_settled; concurrent extension events are ignored. */
  private handled(): void {
    const turn = this.active;
    this.active = undefined;
    if (!turn) return;
    this.hooks.emit({ type: "notice", text: "Pi handled the input without starting a run" });
    this.hooks.emit({ type: "turn.ended", nativeTurnId: turn.nativeTurnId, status: "completed" });
  }

  private failPending(error: Error): void {
    for (const { reject, timer } of this.pending.values()) {
      if (timer) clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }
}

function errorMessage(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function assistantText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is { type: string; text: string } =>
        typeof block === "object" &&
        block !== null &&
        (block as Rec).type === "text" &&
        typeof (block as Rec).text === "string",
    )
    .map((block) => block.text)
    .join("");
}
