// The host control socket, both sides: one LF-terminated JSON frame in, one reply line out.
import { timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { isCurrentEpoch, readHostLease, writeFileAtomic } from "./hoststate.ts";
import { SocketRequest } from "../protocol/host.ts";

export const MAX_SOCKET_FRAME = 4 * 1024 * 1024;
const socketIdentityPath = (hostDir: string): string => join(hostDir, "socket-identity");
type WithoutToken<T> = T extends SocketRequest ? Omit<T, "token"> : never;
export type ControlOperation = WithoutToken<SocketRequest>;
const Reply = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: z.unknown().optional() }),
  z.object({ ok: z.literal(false), error: z.string(), unknown: z.literal(true).exactOptional() }),
]);

/** The host answered the request with a refusal. `unknown` marks "delivery could not be confirmed" as its own outcome. */
export class RejectedOperation extends Error {
  readonly unknown: boolean;
  constructor(message: string, unknown = false) {
    super(message);
    this.unknown = unknown;
  }
}

/** Thrown by a host handler when it cannot tell whether the input was taken. The reply carries `unknown: true`. */
export class UnknownOutcome extends Error {}

/** The request may have reached the host but no answer came back. The input may or may not have been taken. */
export class UnknownDelivery extends Error {}

export const isUnknownDelivery = (error: unknown): boolean =>
  error instanceof UnknownDelivery || (error instanceof RejectedOperation && error.unknown);

export function socketIdentity(path: string): string | null {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return entry?.isSocket() ? `${entry.dev}:${entry.ino}:${entry.birthtimeNs}` : null;
}

// The identity the host recorded for its socket, if it got far enough to record one.
export function recordedSocketIdentity(hostDir: string): string | undefined {
  try {
    return readFileSync(socketIdentityPath(hostDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Write the host token atomically, replacing any earlier epoch's token. */
export function writeHostToken(hostDir: string, token: string): void {
  writeFileAtomic(join(hostDir, "token"), token + "\n");
}

export interface ControlServer {
  /** Ends open clients and stops listening. Resolves once the server has closed. */
  close(): Promise<void>;
}

/** The handler returns the reply value, or undefined for a bare `{ ok: true }`. It rejects a request by throwing, or by returning a promise that rejects. */
export async function serveControl(
  socketPath: string,
  hostDir: string,
  token: string,
  handle: (op: SocketRequest) => unknown,
): Promise<ControlServer> {
  const clients = new Set<Socket>();
  const server = createServer((client) => {
    clients.add(client);
    client.on("close", () => clients.delete(client));
    client.on("error", () => client.destroy());
    client.setTimeout(2000, () => client.destroy());
    let frame = Buffer.alloc(0);
    let handled = false;
    client.on("data", (chunk: Buffer) => {
      if (handled) return;
      frame = Buffer.concat([frame, chunk]);
      const lf = frame.indexOf(10);
      if (lf < 0 && frame.length <= MAX_SOCKET_FRAME) return;
      handled = true;
      const reply = (data: unknown) => { if (!client.destroyed) client.end(JSON.stringify(data) + "\n"); };
      try {
        if (lf < 0 || lf > MAX_SOCKET_FRAME || lf + 1 !== frame.length) throw new Error("expected one JSONL frame");
        const op = SocketRequest.parse(JSON.parse(frame.subarray(0, lf).toString("utf8")));
        if (!timingSafeEqual(Buffer.from(op.token, "hex"), Buffer.from(token, "hex"))) throw new Error("invalid host token");
        const value = handle(op);
        if (value instanceof Promise) {
          // The request is read. A slow handler must not be cut off by the idle timer.
          client.setTimeout(0);
          value.then((resolved) => reply({ ok: true, value: resolved }), (error: unknown) => {
            reply({ ok: false, error: (error as Error).message, ...(error instanceof UnknownOutcome ? { unknown: true } : {}) });
          });
          return;
        }
        reply({ ok: true, value });
      } catch (error) {
        reply({
          ok: false, error: error instanceof z.ZodError ? "invalid host request" : (error as Error).message,
          ...(error instanceof UnknownOutcome ? { unknown: true } : {}),
        });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  // The default path is under a private directory. The fallback needs its own mode.
  chmodSync(socketPath, 0o600);
  const identity = socketIdentity(socketPath);
  if (!identity) throw new Error("cannot identify host socket");
  // Atomic replace: a later host epoch rotates the identity its predecessor recorded.
  writeFileAtomic(socketIdentityPath(hostDir), identity);
  return {
    close: () => new Promise<void>((resolve) => {
      for (const client of clients) client.end();
      server.close(() => resolve());
    }),
  };
}

/**
 * A host calls this as it exits: remove the token and, if it is still the one this host made, the
 * socket. Closing the server usually unlinks the socket already; a replacement at a shared
 * fallback path is left alone.
 *
 * With `epoch`, a host that a newer epoch has superseded leaves the token and socket identity to
 * its successor, and removes only its own socket when that is not the current lease's socket.
 */
export function removeLiveFiles(hostDir: string, socketPath: string, epoch?: number): void {
  if (epoch !== undefined && !isCurrentEpoch(hostDir, epoch)) {
    const current = readHostLease(hostDir);
    if (current && current.socketPath !== socketPath && lstatSync(socketPath, { throwIfNoEntry: false })?.isSocket()) {
      rmSync(socketPath, { force: true });
    }
    return;
  }
  const expected = recordedSocketIdentity(hostDir);
  if (expected && socketIdentity(socketPath) === expected) rmSync(socketPath, { force: true });
  rmSync(join(hostDir, "token"), { force: true });
}

export async function callControl(hostDir: string, socketPath: string, op: ControlOperation, timeoutMs: number): Promise<unknown> {
  const expected = recordedSocketIdentity(hostDir);
  if (expected && socketIdentity(socketPath) !== expected) throw new Error("host socket identity changed");
  const token = readFileSync(join(hostDir, "token"), "utf8").trim();
  return new Promise((resolve, reject) => {
    const connection = createConnection(socketPath);
    const timer = setTimeout(() => finish(new Error("host socket timed out")), timeoutMs);
    let reply = "";
    let written = false;
    function finish(error: Error | null, value?: unknown): void {
      clearTimeout(timer);
      connection.destroy();
      // Once the frame is on the wire, a lost answer leaves the outcome unknown.
      if (error && written && !(error instanceof RejectedOperation)) reject(new UnknownDelivery(error.message));
      else if (error) reject(error);
      else resolve(value);
    }
    connection.setEncoding("utf8");
    connection.once("connect", () => {
      written = true;
      connection.write(JSON.stringify({ ...op, token }) + "\n");
    });
    connection.on("data", (chunk: string) => {
      reply += chunk;
      if (reply.length > MAX_SOCKET_FRAME) {
        finish(new Error("host reply too large"));
        return;
      }
      const lf = reply.indexOf("\n");
      if (lf < 0) return;
      try {
        const data = Reply.parse(JSON.parse(reply.slice(0, lf)));
        if (data.ok) finish(null, data.value);
        else finish(new RejectedOperation(data.error, data.unknown === true));
      } catch (error) {
        finish(error as Error);
      }
    });
    connection.once("error", (error) => finish(error));
    connection.once("end", () => finish(new Error("host closed before replying")));
  });
}
