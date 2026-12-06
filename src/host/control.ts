import { timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { SocketRequest } from "../protocol/host.ts";
import { writeFileAtomic } from "../sys/fs.ts";
import { isCurrentEpoch, readHostLease } from "./state.ts";

const MAX_SOCKET_FRAME = 4 * 1024 * 1024;
const socketIdentityPath = (hostDir: string): string => join(hostDir, "socket-identity");
type WithoutToken<T> = T extends SocketRequest ? Omit<T, "token"> : never;
export type ControlOperation = WithoutToken<SocketRequest>;
const Reply = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: z.unknown().optional() }),
  z.object({ ok: z.literal(false), error: z.string(), unknown: z.literal(true).exactOptional() }),
]);

/** The host refused the request; `unknown` means it could not confirm delivery. */
export class RejectedOperation extends Error {
  readonly unknown: boolean;
  constructor(message: string, unknown = false) {
    super(message);
    this.unknown = unknown;
  }
}

/** A host handler can't tell whether the input was taken; the reply carries `unknown: true`. */
export class UnknownOutcome extends Error {}

/** The request may have reached the host, but no answer came back. */
export class UnknownDelivery extends Error {}

export const isUnknownDelivery = (error: unknown): boolean =>
  error instanceof UnknownDelivery || (error instanceof RejectedOperation && error.unknown);

export function socketIdentity(path: string): string | null {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return entry?.isSocket() ? `${entry.dev}:${entry.ino}:${entry.birthtimeNs}` : null;
}

export function recordedSocketIdentity(hostDir: string): string | undefined {
  try {
    return readFileSync(socketIdentityPath(hostDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

export function writeHostToken(hostDir: string, token: string): void {
  writeFileAtomic(join(hostDir, "token"), `${token}\n`);
}

export interface ControlServer {
  close(): Promise<void>;
}

const failed = (error: unknown) => ({
  ok: false,
  error: error instanceof z.ZodError ? "invalid host request" : (error as Error).message,
  ...(error instanceof UnknownOutcome ? { unknown: true } : {}),
});

/** One LF-terminated JSON frame in, one reply line out. The handler throws or rejects to refuse. */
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
      const reply = (data: unknown) => {
        if (!client.destroyed) client.end(`${JSON.stringify(data)}\n`);
      };
      try {
        if (lf < 0 || lf > MAX_SOCKET_FRAME || lf + 1 !== frame.length) throw new Error("expected one JSONL frame");
        const op = SocketRequest.parse(JSON.parse(frame.subarray(0, lf).toString("utf8")));
        if (!timingSafeEqual(Buffer.from(op.token, "hex"), Buffer.from(token, "hex")))
          throw new Error("invalid host token");
        const value = handle(op);
        if (!(value instanceof Promise)) return reply({ ok: true, value });
        client.setTimeout(0);
        value.then(
          (resolved) => reply({ ok: true, value: resolved }),
          (error: unknown) => reply(failed(error)),
        );
      } catch (error) {
        reply(failed(error));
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
  chmodSync(socketPath, 0o600);
  const identity = socketIdentity(socketPath);
  if (!identity) throw new Error("cannot identify host socket");
  // Atomic replace: a later host epoch rotates the identity its predecessor recorded.
  writeFileAtomic(socketIdentityPath(hostDir), identity);
  return {
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of clients) client.end();
        server.close(() => resolve());
      }),
  };
}

/**
 * SAFETY: on exit, remove the token and this host's own socket. A superseded epoch leaves both to its
 * successor and removes only its own socket, and only when the current lease names another.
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

export async function callControl(
  hostDir: string,
  socketPath: string,
  op: ControlOperation,
  timeoutMs: number,
): Promise<unknown> {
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
      connection.write(`${JSON.stringify({ ...op, token })}\n`);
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
