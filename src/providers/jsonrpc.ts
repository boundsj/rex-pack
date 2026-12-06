// Codex omits the version field. ACP uses standard JSON-RPC 2.0 envelopes.
import type { Readable, Writable } from "node:stream";
import { z } from "zod";

export type RpcId = string | number;

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export class RpcTransportError extends Error {}

// A request got no reply in time. The peer may still have acted on it, so the outcome is unknown.
// It stays a transport error for callers that only care that the connection misbehaved.
export class RpcTimeoutError extends RpcTransportError {}

const idSchema = z.union([z.string(), z.number()]);
const errorSchema = z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() });
const frameSchema = z.looseObject({
  jsonrpc: z.literal("2.0").optional(),
  id: idSchema.nullable().optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: errorSchema.optional(),
});

interface Handlers {
  notification(method: string, params: unknown): void;
  request(method: string, params: unknown, id: RpcId, signal: AbortSignal): unknown;
  fault(error: RpcTransportError): void;
}

const maxFrameLength = 32 * 1024 * 1024;

export class JsonRpc {
  private readonly writable: Writable;
  private readonly handlers: Handlers;
  private readonly versioned: boolean;
  private readonly label: string;
  private nextId = 0;
  private partial = "";
  private stoppedError: Error | undefined;
  private readonly pending = new Map<
    RpcId,
    {
      resolve: (result: unknown) => void;
      reject: (error: Error) => void;
      timer?: NodeJS.Timeout;
    }
  >();
  private readonly incoming = new Map<RpcId, AbortController>();

  constructor(
    readable: Readable,
    writable: Writable,
    handlers: Handlers,
    options?: {
      versioned: boolean;
      label: string;
    },
  ) {
    this.writable = writable;
    this.handlers = handlers;
    this.versioned = options?.versioned ?? false;
    this.label = options?.label ?? "Codex app-server";
    readable.setEncoding("utf8");
    readable.on("data", (chunk: string) => this.read(chunk));
    readable.on("error", (error) => this.fail(error.message));
    readable.on("end", () => {
      if (this.partial) this.fail(`Truncated ${this.label} frame`);
      else this.fail(`${this.label} closed stdout`);
    });
    writable.on("error", (error) => this.fail(error.message));
  }

  call(method: string, params?: unknown, timeoutMs: number | null = 15_000): Promise<unknown> {
    if (this.stoppedError) return Promise.reject(this.stoppedError);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              this.pending.delete(id);
              reject(new RpcTimeoutError(`${this.label} request timed out (${method})`));
            }, timeoutMs);
      this.pending.set(id, { resolve, reject, ...(timer ? { timer } : {}) });
      this.write({ id, method, params });
    });
  }

  // True once the connection failed or was stopped. Every later call rejects.
  get stopped(): boolean {
    return this.stoppedError !== undefined;
  }

  notify(method: string, params?: unknown): void {
    this.write({ method, params });
  }

  withdraw(id: RpcId): boolean {
    const request = this.incoming.get(id);
    if (!request) return false;
    this.incoming.delete(id);
    request.abort();
    return true;
  }

  stop(error: Error): void {
    if (this.stoppedError) return;
    this.stoppedError = error;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
    // The host settles active approvals on turn end, stop or death. The abort
    // signal represents an explicit provider withdrawal while connected.
    this.incoming.clear();
  }

  private fail(message: string): void {
    if (this.stoppedError) return;
    const error = new RpcTransportError(message);
    this.stop(error);
    this.handlers.fault(error);
  }

  private write(frame: Record<string, unknown>): void {
    if (this.stoppedError) return;
    this.writable.write(`${JSON.stringify(this.versioned ? { jsonrpc: "2.0", ...frame } : frame)}\n`);
  }

  private read(chunk: string): void {
    let offset = 0;
    while (!this.stoppedError) {
      const lf = chunk.indexOf("\n", offset);
      this.partial += chunk.slice(offset, lf === -1 ? undefined : lf);
      if (this.partial.length > maxFrameLength) {
        this.fail(`${this.label} frame exceeds the size limit`);
        return;
      }
      if (lf === -1) return;
      const line = this.partial;
      this.partial = "";
      offset = lf + 1;
      if (!line.trim()) continue;
      try {
        this.dispatch(JSON.parse(line));
      } catch {
        this.fail(`Invalid ${this.label} frame`);
      }
    }
  }

  private dispatch(value: unknown): void {
    const frame = frameSchema.parse(value);
    const { method, id, params, result, error } = frame;
    const hasResult = Object.hasOwn(frame, "result");
    if (method !== undefined) {
      if (hasResult || error || id === null) throw new Error("Invalid method frame");
      if (id === undefined) this.handlers.notification(method, params);
      else this.serverRequest(id, method, params);
      return;
    }
    if (id === undefined || hasResult === Boolean(error)) throw new Error("Invalid response frame");
    if (id === null) {
      if (error) throw new Error("Uncorrelated app-server error");
      throw new Error("Invalid response ID");
    }
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (error) pending.reject(new RpcError(error.code, error.message, error.data));
    else pending.resolve(result);
  }

  private serverRequest(id: RpcId, method: string, params: unknown): void {
    if (this.incoming.has(id)) throw new Error("Duplicate app-server request ID");
    const controller = new AbortController();
    this.incoming.set(id, controller);
    let result: unknown;
    try {
      result = this.handlers.request(method, params, id, controller.signal);
    } catch (error) {
      result = Promise.reject(error);
    }
    void Promise.resolve(result).then(
      (reply) => this.reply(id, controller, { result: reply ?? null }),
      (error: unknown) =>
        this.reply(id, controller, {
          error:
            error instanceof RpcError
              ? { code: error.code, message: error.message }
              : { code: -32603, message: `Could not handle ${this.label} request` },
        }),
    );
  }

  private reply(id: RpcId, controller: AbortController, frame: Record<string, unknown>): void {
    if (this.incoming.get(id) !== controller) return;
    this.incoming.delete(id);
    this.write({ id, ...frame });
  }
}
