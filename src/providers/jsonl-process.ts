// LF-delimited JSON process runner for protocols that are not JSON-RPC 2.0 (Pi RPC, dsh headless).
// PROTOCOL: split records on LF only. readline also splits on U+2028/U+2029, which are valid inside JSON strings.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { SessionEvent } from "../protocol/session.ts";
import { type GroupIdentity, processInfo, reapGroup } from "../sys/process.ts";
import { RpcTransportError } from "./jsonrpc.ts";

interface JsonlProcessOptions {
  label: string;
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  emit(event: SessionEvent): void;
  /** Each parsed stdout record, in order. */
  record(value: unknown): void;
  /** Runs when the connection breaks, before teardown starts. */
  onFault?(error: Error): void;
  /** Delay before a fault tears down, so a simultaneous exit can report its real status. */
  faultDelayMs?: number;
  /** How long stdin EOF may take to stop the server before the group is reaped. */
  graceMs?: number;
  /** How long the group may take to go after SIGTERM, and again after SIGKILL. */
  reapMs?: number;
}

export const STDERR_TAIL = 4096;
const maxRecordLength = 32 * 1024 * 1024;

/** A detached JSONL child in its own verified process group, with a stderr tail and group teardown. */
export class JsonlProcess {
  readonly child: ChildProcessWithoutNullStreams;
  private readonly options: JsonlProcessOptions;
  private group: GroupIdentity | undefined;
  private closing: Promise<void> | undefined;
  private stderrTail = "";
  private partial = "";
  private stopped = false;
  private faultNotified = false;
  exited = false;

  constructor(options: JsonlProcessOptions) {
    this.options = options;
    const { label, command, args, cwd, env } = options;
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.read(chunk));
    child.stdout.on("error", (error: Error) => this.fault(new RpcTransportError(error.message)));
    child.stdout.on("end", () => {
      if (this.partial.trim()) this.fault(new RpcTransportError(`Truncated ${label} record`));
      else this.fault(new RpcTransportError(`${label} closed stdout`));
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL);
    });
    child.stdin.on("error", (error: Error) => this.fault(new RpcTransportError(error.message)));
    child.once("spawn", () => this.verify());
    child.once("error", (error: NodeJS.ErrnoException) =>
      this.fault(error.code === "ENOENT" ? error : new RpcTransportError(error.message)),
    );
    // A descendant can hold the pipes open after the group leader exits.
    child.once("exit", () => {
      setTimeout(() => {
        if (!this.exited) this.closeAfterFault();
      }, 100).unref();
    });
    child.once("close", (code, signal) => this.finish(code, signal));
  }

  /** False once the process exited, the stream failed, or close began. */
  get usable(): boolean {
    return !this.stopped && !this.exited && !this.closing;
  }

  /** The last few KiB of stderr, so an early exit can be classified from what the child printed. */
  get stderr(): string {
    return this.stderrTail;
  }

  send(value: unknown): void {
    if (this.stopped || this.exited) return;
    this.child.stdin.write(`${JSON.stringify(value)}\n`);
  }

  close(): Promise<void> {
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

  private fault(error: Error): void {
    if (this.stopped || this.exited) return;
    this.stopped = true;
    this.notifyFault(error);
    if (this.options.faultDelayMs) setTimeout(() => this.closeAfterFault(), this.options.faultDelayMs).unref();
    else this.closeAfterFault();
  }

  /** INVARIANT: pending callers are released exactly once, whether the stream broke or the child exited. */
  private notifyFault(error: Error): void {
    if (this.faultNotified) return;
    this.faultNotified = true;
    this.options.onFault?.(error);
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
      // SAFETY: this process still owns the child even when its group could not be verified.
      this.child.kill();
      this.closeAfterFault();
    }
  }

  private read(chunk: string): void {
    let offset = 0;
    while (!this.stopped && !this.exited) {
      const lf = chunk.indexOf("\n", offset);
      this.partial += chunk.slice(offset, lf === -1 ? undefined : lf);
      if (this.partial.length > maxRecordLength) {
        this.fault(new Error(`${this.options.label} record exceeds the size limit`));
        return;
      }
      if (lf === -1) return;
      const line = this.partial;
      this.partial = "";
      offset = lf + 1;
      if (!line.trim()) continue;
      try {
        this.options.record(JSON.parse(line.endsWith("\r") ? line.slice(0, -1) : line));
      } catch {
        this.fault(new RpcTransportError(`Invalid ${this.options.label} record`));
        return;
      }
    }
  }

  private finish(code: number | null, signal: string | null): void {
    if (this.exited) return;
    this.exited = true;
    this.stopped = true;
    this.notifyFault(new RpcTransportError(`${this.options.label} exited`));
    setImmediate(() => this.options.emit({ type: "exited", code, signal, stderrTail: this.stderrTail }));
  }

  private async stop(): Promise<void> {
    const { child, options } = this;
    this.stopped = true;
    if (this.exited) return;
    child.stdin.end();
    if (!child.pid) return;
    const leaderExited = () => child.exitCode !== null || child.signalCode !== null;
    if (options.graceMs && !leaderExited()) await sleep(options.graceMs);
    if (this.exited) return;
    const reapMs = options.reapMs ?? 2000;
    if (this.group && !leaderExited() && (await reapGroup(this.group, reapMs, false, leaderExited))) return;
    if (!leaderExited()) await sleep(100);
    if (this.exited) return;
    if (!leaderExited()) throw new Error(`Could not confirm that the ${options.label} process group stopped`);
    // The leader has exited. Descendants may still hold its pipes open.
    child.stdout.destroy();
    child.stderr.destroy();
    this.finish(child.exitCode, child.signalCode);
  }
}
