import { chmodSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { encodeNdjsonFrame, MAX_UNSENT_STREAM_BYTES, NdjsonFrameDecoder } from "../protocol/rexling-v1-frames.ts";

export function send(socket: Socket, frame: object) {
  if (!socket.writable) return;
  const bytes = encodeNdjsonFrame(frame);
  if (socket.writableLength + bytes.length > MAX_UNSENT_STREAM_BYTES) {
    socket.destroy();
    return;
  }
  socket.write(bytes);
}

export function receive(socket: Socket, handle: (frame: Record<string, unknown>) => void) {
  const decoder = new NdjsonFrameDecoder();
  socket.on("data", (chunk: Buffer) => {
    try {
      for (const frame of decoder.push(chunk)) {
        if (!socket.writable) break;
        handle(frame);
      }
    } catch {
      socket.destroy();
    }
  });
}

export async function listenPrivate(path: string, accept: (socket: Socket) => void) {
  const clients = new Set<Socket>();
  const server = createServer((socket) => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    socket.on("error", () => socket.destroy());
    accept(socket);
  });
  server.maxConnections = 64;
  const close = async () => {
    for (const socket of clients) socket.destroy();
    if (server.listening) await new Promise<void>((done) => server.close(() => done()));
  };
  try {
    await new Promise<void>((ready, fail) => {
      server.once("error", fail);
      const previous = process.umask(0o177);
      try {
        server.listen(path, () => {
          server.off("error", fail);
          // An accept error need not take down the other listeners or established streams.
          server.on("error", (err: NodeJS.ErrnoException) => {
            process.emitWarning(`Rexling socket accept failed (${err.code ?? "unknown"}).`);
          });
          ready();
        });
      } finally {
        process.umask(previous);
      }
    });
    chmodSync(path, 0o600);
    return close;
  } catch (err) {
    await close();
    throw err;
  }
}
