import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { SessionEvent } from "../protocol/session.ts";
import { type GroupIdentity, processInfo, reapGroup } from "../sys/process.ts";
import { JsonRpc, type RpcId, RpcTransportError } from "./jsonrpc.ts";

export interface RpcProcessOptions {
  label: string;
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  versioned: boolean;
  emit(event: SessionEvent): void;
  notification(method: string, params: unknown): void;
  request(method: string, params: unknown, id: RpcId, signal: AbortSignal): unknown;
  /** Runs when the connection breaks, before teardown starts. */
  onFault?(error: RpcTransportError): void;
  /** Delay before a fault tears down, so a simultaneous exit can report its real status. */
  faultDelayMs?: number;
  /** Runs once when the process is gone, after the connection stopped. */
  onExited?(): void;
  onClose?(): void;
  /** Held before the exited event, so a terminal turn event is reported first. */
  beforeExitEvent?(): Promise<unknown> | undefined;
  /** How long stdin EOF may take to stop the server before the group is reaped. */
  graceMs?: number;
}

/** A detached JSON-RPC child in its own verified process group, with a stderr tail and group teardown. */
export class RpcProcess {
  readonly rpc: JsonRpc;
  readonly child: ChildProcessWithoutNullStreams;
  private readonly options: RpcProcessOptions;
  private group: GroupIdentity | undefined;
  private closing: Promise<void> | undefined;
  private stderrTail = "";
  exited = false;

  constructor(options: RpcProcessOptions) {
    this.options = options;
    const { label, command, args, cwd, env } = options;
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4096);
    });
    const fault = (error: RpcTransportError) => {
      options.onFault?.(error);
      if (options.faultDelayMs) setTimeout(() => this.closeAfterFault(), options.faultDelayMs).unref();
      else this.closeAfterFault();
    };
    const handlers = { notification: options.notification, request: options.request, fault };
    this.rpc = new JsonRpc(child.stdout, child.stdin, handlers, { versioned: options.versioned, label });
    child.once("spawn", () => this.verify());
    child.once("error", (error: NodeJS.ErrnoException) => {
      this.rpc.stop(error.code === "ENOENT" ? error : new RpcTransportError(error.message));
    });
    // A descendant can hold the pipes open after the group leader exits.
    child.once("exit", () => {
      setTimeout(() => {
        if (!this.exited) this.closeAfterFault();
      }, 100).unref();
    });
    child.once("close", (code, signal) => this.finish(code, signal));
  }

  /** False once the process exited, the connection failed, or close began. */
  get usable(): boolean {
    return !this.rpc.stopped && !this.exited && !this.closing;
  }

  close(): Promise<void> {
    if (!this.closing) this.options.onClose?.();
    this.closing ??= this.stop();
    return this.closing;
  }

  closeAfterFault(): void {
    void this.close().catch(() => {
      this.options.emit({
        type: "notice",
        text: `Could not confirm that the ${this.options.label} process group stopped`,
      });
    });
  }

  private verify(): void {
    const pid = this.child.pid;
    if (!pid) return;
    try {
      const identity = processInfo(pid);
      if (!identity || identity.pgid !== pid) throw new Error("Missing detached process identity");
      this.group = { pid, ...identity };
      this.options.emit({ type: "spawned", ...this.group });
    } catch {
      this.options.emit({ type: "spawn.unverified" });
      this.rpc.stop(new RpcTransportError(`Could not verify the ${this.options.label} process identity`));
      // SAFETY: this process still owns the child even when its group could not be verified.
      this.child.kill();
      this.closeAfterFault();
    }
  }

  private finish(code: number | null, signal: string | null): void {
    if (this.exited) return;
    this.exited = true;
    this.rpc.stop(new RpcTransportError(`${this.options.label} exited`));
    this.options.onExited?.();
    // A completion delivered in the same batch as stdout EOF is reported before the exit.
    setImmediate(() => {
      const emit = () => this.options.emit({ type: "exited", code, signal, stderrTail: this.stderrTail });
      const gate = this.options.beforeExitEvent?.();
      if (gate) void gate.then(emit, emit);
      else emit();
    });
  }

  private async stop(): Promise<void> {
    const { child, options } = this;
    this.rpc.stop(new RpcTransportError(`${options.label} closed`));
    if (this.exited) return;
    child.stdin.end();
    if (!child.pid) return;
    const leaderExited = () => child.exitCode !== null || child.signalCode !== null;
    if (options.graceMs && !leaderExited()) await sleep(options.graceMs);
    if (this.exited) return;
    if (this.group && !leaderExited() && (await reapGroup(this.group, 2000, false, leaderExited))) return;
    if (!leaderExited()) await sleep(100);
    if (this.exited) return;
    if (!leaderExited()) throw new Error(`Could not confirm that the ${options.label} process group stopped`);
    // The leader has exited. Descendants may still hold its pipes open.
    child.stdout.destroy();
    child.stderr.destroy();
    this.finish(child.exitCode, child.signalCode);
  }
}
