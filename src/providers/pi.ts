// Pi's native RPC protocol: LF-delimited JSON records on stdin/stdout, correlated by an optional string id.

import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { HostSpec } from "../protocol/host.ts";
import {
  type Decision,
  type Failure,
  type ProviderSession,
  type RequestDraft,
  type SessionHooks,
  transportFailure,
} from "../protocol/session.ts";
import { classifyPiError, PiCommandError, ProviderFailure } from "./errors.ts";
import { JsonlProcess } from "./jsonl-process.ts";
import { RpcTimeoutError, RpcTransportError } from "./jsonrpc.ts";
import { PiDialogSet, piDialogCancelNotice, piDialogResponse, resolvePiDialogRequest } from "./pi-dialogs.ts";
import { checked, childEnv } from "./shared.ts";
import { namedToolMeta, summarizeSafeCommand } from "./tool-summary.ts";

const id = z.string().min(1);
const stateSchema = z.looseObject({
  sessionId: id,
  model: z.looseObject({ id, provider: z.string().optional() }).nullable().optional(),
  thinkingLevel: z.string().optional(),
});
const MIN_PI_VERSION = [1, 1, 0] as const;
const MIN_PI_VERSION_LABEL = MIN_PI_VERSION.join(".");
const promptAckSchema = z.looseObject({ disposition: z.enum(["started", "queued", "handled"]) });
const VERSION_LINE = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const MAX_PROBE_BYTES = 64 * 1024;
const LABEL = "Pi";

interface PiTimings {
  /** Pre-startup `--version` probe budget. */
  probeMs?: number;
  /** get_state budget; the host allows 60s for open, so stay below it. */
  openMs?: number;
  /** Prompt budget; compaction, auth and extension preflight can outrun a short one. */
  promptMs?: number;
  /** clear_queue budget; stay well inside the host's 5s interrupt budget. */
  clearQueueMs?: number;
  /** abort budget after clear_queue succeeds. */
  abortMs?: number;
}

type Rec = { type?: unknown; [key: string]: unknown };
type Turn = { nativeTurnId: string; acked: boolean; interrupting: boolean; failure?: Failure; prompt?: PendingCall };
type PendingCall = {
  id: string;
  command: string;
  timer?: NodeJS.Timeout;
  turn: Turn | undefined;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  remainingMs: number;
  deadline: number;
};
type PiDialog = { id: string; draft: RequestDraft; controller: AbortController; responded: boolean; turn: Turn | null };

const modelUnavailable = (message: string): Failure => ({
  class: "model_unavailable",
  message,
  code: null,
  retryable: false,
});

/** A detached `pi --mode rpc` child: JSONL commands out, responses and events in. */
export class PiSession implements ProviderSession {
  readonly capabilities = { approvals: false, questions: true, interrupt: true, modelList: "none" } as const;
  private readonly spec: HostSpec;
  private readonly hooks: SessionHooks;
  private readonly timings: Required<PiTimings>;
  private proc: JsonlProcess | undefined;
  private opened = false;
  private closed = false;
  private abortProbe: (() => void) | undefined;
  private sessionId: string | undefined;
  private active: Turn | undefined;
  private nextId = 0;
  private readonly pending = new Map<string, PendingCall>();
  private readonly dialogs = new PiDialogSet<PiDialog>();

  constructor(spec: HostSpec, hooks: SessionHooks, timings: PiTimings = {}) {
    this.spec = spec;
    this.hooks = hooks;
    this.timings = {
      probeMs: timings.probeMs ?? 5_000,
      openMs: timings.openMs ?? 30_000,
      promptMs: timings.promptMs ?? 60_000,
      clearQueueMs: timings.clearQueueMs ?? 2_000,
      abortMs: timings.abortMs ?? 2_500,
    };
  }

  async open() {
    if (this.opened || this.proc || this.closed) throw transportFailure("Pi session can only be opened once");
    this.opened = true;
    await this.probeVersion();
    if (this.closed) throw transportFailure(`${LABEL} closed`);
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
    const turn: Turn = { nativeTurnId: commandId, acked: false, interrupting: false };
    this.active = turn;
    try {
      const ack = checked(
        promptAckSchema,
        await this.call("prompt", { message: text }, this.timings.promptMs, turn),
        "prompt",
        LABEL,
      );
      turn.acked = true;
      if (ack.disposition === "handled") this.handled();
      return { nativeTurnId: commandId, effective: {}, confirmed: true };
    } catch (error) {
      this.abortDialogs(turn);
      if (this.active === turn) this.active = undefined;
      const failure = classifyPiError(error);
      // SAFETY: a timed-out or broken prompt leaves the stream out of sync, so retire the session.
      if (failure.class === "transport") this.proc?.closeAfterFault();
      throw failure;
    }
  }

  async interrupt(): Promise<void> {
    const turn = this.active;
    if (!this.proc?.usable || !turn) return;
    turn.interrupting = true;
    this.abortDialogs(turn);
    // SAFETY: abort continues queued messages, so clear_queue must succeed for this still-active turn first.
    try {
      await this.call("clear_queue", {}, this.timings.clearQueueMs);
    } catch (error) {
      if (this.active !== turn) return;
      this.proc?.closeAfterFault();
      throw new ProviderFailure(classifyPiError(error));
    }
    if (this.active !== turn || !this.proc?.usable) return;
    try {
      await this.call("abort", {}, this.timings.abortMs);
    } catch (error) {
      if (this.active !== turn) return;
      this.proc?.closeAfterFault();
      throw new ProviderFailure(classifyPiError(error));
    }
    if (this.active !== turn) return;
    this.abortDialogs(turn);
  }

  close(): Promise<void> {
    this.closed = true;
    this.abortProbe?.();
    this.abortDialogs();
    this.failPending(new RpcTransportError(`${LABEL} closed`));
    return this.proc?.close() ?? Promise.resolve();
  }

  isUsable(): boolean {
    return !this.closed && !!this.proc?.usable;
  }

  private piEnv(): NodeJS.ProcessEnv {
    const env = childEnv();
    if (this.spec.configDirEnv === null) delete env.PI_CODING_AGENT_DIR;
    else env.PI_CODING_AGENT_DIR = this.spec.configDirEnv;
    return env;
  }

  private probeVersion(): Promise<void> {
    if (this.closed) return Promise.reject(new ProviderFailure(transportFailure(`${LABEL} closed`)));
    return new Promise((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(this.spec.command, ["--version"], {
          cwd: tmpdir(),
          env: this.piEnv(),
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        const enoent = (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
        reject(enoent ? new ProviderFailure(classifyPiError(error)) : unverifiablePiVersion());
        return;
      }

      const stdout: Buffer[] = [];
      let bytes = 0;
      let settled = false;

      const teardown = () => {
        tryKill(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      };

      const settle = (outcome: { ok: true } | { ok: false; error: ProviderFailure; kill?: boolean }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.abortProbe === abort) this.abortProbe = undefined;
        if (!outcome.ok && outcome.kill) teardown();
        if (outcome.ok) resolve();
        else reject(outcome.error);
      };

      const abort = () =>
        settle({ ok: false, error: new ProviderFailure(transportFailure(`${LABEL} closed`)), kill: true });
      this.abortProbe = abort;

      const timer = setTimeout(() => {
        settle({ ok: false, error: unverifiablePiVersion(), kill: true });
      }, this.timings.probeMs);

      const onData = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > MAX_PROBE_BYTES) {
          settle({ ok: false, error: unverifiablePiVersion(), kill: true });
          return;
        }
        if (stream === "stdout") stdout.push(chunk);
      };

      child.stdout?.on("error", ignore);
      child.stderr?.on("error", ignore);
      child.stdout?.on("data", onData("stdout"));
      child.stderr?.on("data", onData("stderr"));

      child.once("error", (error: NodeJS.ErrnoException) => {
        const failure = error.code === "ENOENT" ? new ProviderFailure(classifyPiError(error)) : unverifiablePiVersion();
        settle({ ok: false, error: failure, kill: true });
      });

      child.once("close", (code) => {
        const failure = code === 0 ? checkPiVersionOutput(stdout) : unverifiablePiVersion();
        settle(failure ? { ok: false, error: failure } : { ok: true });
      });
    });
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
      env: this.piEnv(),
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
  }

  private call(command: string, params: object = {}, timeoutMs = 15_000, turn?: Turn): Promise<unknown> {
    const proc = this.proc;
    if (!proc?.usable) return Promise.reject(new RpcTransportError(`${LABEL} is not running`));
    const requestId = `rp-${++this.nextId}`;
    return new Promise((resolve, reject) => {
      const call: PendingCall = { id: requestId, command, resolve, reject, turn, remainingMs: timeoutMs, deadline: 0 };
      this.pending.set(requestId, call);
      if (turn) turn.prompt = call;
      this.armTimeout(call);
      proc.send({ id: requestId, type: command, ...params });
    });
  }
  private armTimeout(call: PendingCall): void {
    call.deadline = Date.now() + call.remainingMs;
    call.timer = setTimeout(() => {
      this.pending.delete(call.id);
      if (call.turn?.prompt === call) delete call.turn.prompt;
      call.reject(new RpcTimeoutError(`${LABEL} ${call.command} timed out`));
    }, call.remainingMs);
  }
  private suspendPrompt(turn: Turn | null): void {
    const call = turn?.prompt;
    if (!call?.timer) return;
    clearTimeout(call.timer);
    delete call.timer;
    call.remainingMs = Math.max(0, call.deadline - Date.now());
  }
  private resumePrompt(turn: Turn | null): void {
    const call = turn?.prompt;
    if (this.dialogs.hasPreAck() || turn?.acked || !call || call.timer || this.pending.get(call.id) !== call) return;
    this.armTimeout(call);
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
    if (pending.turn && rec.command === pending.command && rec.success === true) {
      if (promptAckSchema.safeParse(rec.data).success) pending.turn.acked = true;
    }
    this.pending.delete(rec.id as string);
    if (pending.turn?.prompt === pending) delete pending.turn.prompt;
    if (pending.timer) clearTimeout(pending.timer);
    if (rec.command !== pending.command) {
      pending.reject(new RpcTransportError(`Unexpected ${LABEL} response command for ${pending.command}`));
    } else if (rec.success === false) {
      pending.reject(new PiCommandError(String(rec.error ?? `${LABEL} command failed`)));
    } else if (rec.success !== true) {
      pending.reject(new RpcTransportError(`Malformed ${LABEL} response for ${pending.command}`));
    } else {
      pending.resolve(rec.data);
    }
  }
  private uiRequest(rec: Rec): void {
    const turn = this.active ?? null;
    const duplicate = typeof rec.id === "string" && this.dialogs.has(rec.id);
    const resolved = resolvePiDialogRequest(rec, turn?.acked ? turn.nativeTurnId : null, {
      duplicate,
      interrupting: turn?.interrupting === true,
    });
    if (resolved.action === "ignore") return;
    if (resolved.action === "duplicate" || resolved.action === "cancel") {
      if (resolved.action === "cancel") this.cancelDialog(resolved.id, resolved.method);
      // SAFETY: a second response for one id could cancel the live dialog, so only the notice is emitted.
      else this.hooks.emit({ type: "notice", text: `Ignored a duplicate Pi extension dialog (${resolved.method})` });
      return;
    }
    const { id: nativeId, draft, timeout } = resolved;
    const dialog: PiDialog = { id: nativeId, draft, controller: new AbortController(), responded: false, turn };
    const preAck = turn !== null && draft.nativeTurnId === null;
    if (preAck) this.suspendPrompt(turn);
    this.dialogs.add(dialog, preAck, timeout, (expired) => this.expireDialog(expired));
    const withdraw = () => this.hooks.emit({ type: "request.withdrawn", nativeId });
    dialog.controller.signal.addEventListener("abort", withdraw, { once: true });
    void this.askDialog(dialog, withdraw);
  }
  private cancelDialog(id: string | undefined, method: string): void {
    if (id !== undefined && this.proc?.usable) this.proc.send({ type: "extension_ui_response", id, cancelled: true });
    this.hooks.emit({ type: "notice", text: piDialogCancelNotice(id, method) });
  }
  private async askDialog(dialog: PiDialog, withdraw: () => void): Promise<void> {
    try {
      let decision: Decision | undefined;
      try {
        decision = await this.hooks.request(dialog.draft, dialog.controller.signal);
      } catch {
        decision = undefined;
      }
      this.respondDialog(dialog, piDialogResponse(dialog.draft, decision));
    } finally {
      dialog.controller.signal.removeEventListener("abort", withdraw);
      if (dialog.responded) this.dialogs.take(dialog);
    }
  }
  private respondDialog(dialog: PiDialog, response?: ReturnType<typeof piDialogResponse>): void {
    if (dialog.responded) return;
    dialog.responded = true;
    this.dialogs.clearTimer(dialog);
    if (response && this.proc?.usable) this.proc.send(response);
    if (this.dialogs.take(dialog) && dialog.turn && dialog.draft.nativeTurnId === null) this.resumePrompt(dialog.turn);
  }
  /** PROTOCOL: Pi's own timer already settled the dialog, so withdraw it without sending a late reply. */
  private expireDialog(dialog: PiDialog): void {
    if (this.dialogs.get(dialog.id) !== dialog) return;
    this.respondDialog(dialog);
    dialog.controller.abort();
  }
  private abortDialogs(turn?: Turn): void {
    for (const dialog of [...this.dialogs.values()]) {
      if (turn !== undefined && dialog.turn !== turn) continue;
      dialog.controller.abort();
      this.respondDialog(dialog, piDialogResponse(dialog.draft, { kind: "cancel" }));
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
        if (rec.success === true) delete turn.failure;
        else if (rec.success === false)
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
    else if (msg.stopReason === "stop" || msg.stopReason === "toolUse" || msg.stopReason === "length")
      delete turn.failure;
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
    this.abortDialogs(turn);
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
    if (!turn) return;
    this.abortDialogs(turn);
    this.active = undefined;
    this.hooks.emit({ type: "notice", text: "Pi handled the input without starting a run" });
    this.hooks.emit({ type: "turn.ended", nativeTurnId: turn.nativeTurnId, status: "completed" });
  }
  private failPending(error: Error): void {
    this.abortDialogs();
    for (const { reject, timer } of this.pending.values()) {
      if (timer) clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }
}

const ignore = () => undefined;

function tryKill(child: ReturnType<typeof spawn>): void {
  try {
    child.kill("SIGKILL");
  } catch {
    return;
  }
}

function unverifiablePiVersion(): ProviderFailure {
  return new ProviderFailure({
    class: "provider",
    message: `Could not verify the installed Pi version (need >= ${MIN_PI_VERSION_LABEL} for --no-approve and native RPC). Update Pi or run \`rex-pack config set pi.transport pane\`.`,
    code: "pi_unsupported_version",
    retryable: false,
  });
}

function unsupportedPiVersion(version: string): ProviderFailure {
  return new ProviderFailure({
    class: "provider",
    message: `Pi ${version} is too old for structured RPC (need >= ${MIN_PI_VERSION_LABEL} for --no-approve and native RPC). Update Pi or run \`rex-pack config set pi.transport pane\`.`,
    code: "pi_unsupported_version",
    retryable: false,
  });
}

type Version = readonly [number, number, number];

function isVersionAtLeast(version: Version, prerelease: boolean, min: Version): boolean {
  for (let i = 0; i < min.length; i++) {
    if (version[i]! !== min[i]!) return version[i]! > min[i]!;
  }
  return !prerelease;
}

function checkPiVersionOutput(stdout: Buffer[]): ProviderFailure | undefined {
  const lines = Buffer.concat(stdout)
    .toString("utf8")
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const match = lines.length === 1 ? VERSION_LINE.exec(lines[0]!) : null;
  if (!match) return unverifiablePiVersion();
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const prerelease = match[4] ?? "";
  return isVersionAtLeast([major, minor, patch], prerelease.length > 0, MIN_PI_VERSION)
    ? undefined
    : unsupportedPiVersion(`${major}.${minor}.${patch}${prerelease}`);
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
