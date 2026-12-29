import { randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import { Bid, Sid, Uuid } from "../protocol/rexling-v1.ts";
import { readPrivate, rexlingPaths } from "../sys/rexling-paths.ts";
import { receive, send } from "../sys/rexling-sockets.ts";
import { readerCommand } from "./launcher.ts";
import { workerReader } from "./worker-reader.ts";
import { Grant, grantPath, scriptedContext, WORKER_PROTOCOL } from "./worker-registration.ts";

let closeReader: ReturnType<typeof workerReader>["close"] | undefined;
let exiting = false;

function runWorker() {
  const paths = rexlingPaths();
  const launchId = Uuid.parse(process.argv[2]);
  const blockId = Bid.parse(process.env.REX_BLOCK);
  const path = grantPath(paths, launchId);
  const read = () => Grant.parse(JSON.parse(readPrivate(path) ?? "null"));
  const initial = read();
  if (!initial.scripted || initial.proof.method !== "register") throw new Error("Invalid launch.");
  const { instanceId, readerId } = initial;
  const { project, provider, selection } = initial.context;
  if ((provider !== "claude" && provider !== "agy" && provider !== "pi") || !selection) return fail();
  const command = readerCommand(paths.home, process.env, provider);
  const context = scriptedContext(project, provider, selection, command);
  const reader = workerReader({ paths, project, provider, selection }, !!command, () => {
    try {
      return (
        readerCommand(paths.home, process.env, provider) === command &&
        scriptedContext(project, provider, selection, command).configDigest === context.configDigest
      );
    } catch {
      return false;
    }
  });
  if (command) {
    closeReader = reader.close;
    const shutdown = () => exit(0);
    process.once("SIGTERM", shutdown);
    process.once("SIGHUP", shutdown);
    process.once("SIGINT", shutdown);
  }
  const reconnectSecret = randomBytes(32).toString("base64url");
  const identity = { instanceId, launchId, context, process: { pid: process.pid, blockId, protocol: WORKER_PROTOCOL } };
  let session: string | undefined;
  let delay = 75;
  function connect() {
    if (exiting) return;
    const socket = createConnection(paths.worker);
    let handle: ReturnType<typeof reader.connect> | undefined;
    socket.on("error", () => socket.destroy());
    socket.setTimeout(12000, () => socket.destroy());
    socket.once("connect", () => {
      try {
        const { proof } = read();
        if (proof.method === "register" && Date.now() >= proof.expires) return fail();
        const credentials =
          proof.method === "register" ? { secret: proof.token, reconnectSecret } : { secret: reconnectSecret };
        send(socket, {
          ...identity,
          ...credentials,
          method: proof.method,
          feed: reader.feed(),
        });
      } catch {
        fail();
      }
    });
    receive(socket, (reply) => {
      if (handle) return handle(reply);
      const sid = Sid.safeParse(reply.sessionId).data;
      if (
        !sid ||
        (session && session !== sid) ||
        reply.readerId !== readerId ||
        reply.binding !== 1 ||
        reply.blockId !== blockId
      )
        return fail();
      if (!session) reader.open();
      handle = reader.connect(socket);
      session = sid;
      delay = 75;
      socket.setTimeout(0);
    });
    socket.once("close", () => {
      if (exiting) return;
      try {
        if (!readPrivate(path)) return fail();
      } catch {
        return fail();
      }
      setTimeout(connect, delay);
      delay = Math.min(2000, delay * 2);
    });
  }
  connect();
}

function exit(code: number) {
  if (exiting) return;
  exiting = true;
  const done = () => process.exit(code);
  setTimeout(done, 5000);
  void Promise.resolve().then(closeReader).then(done, done);
}

function fail() {
  if (exiting) return;
  process.stderr.write("Rexling worker unavailable.\n");
  exit(1);
}

try {
  runWorker();
} catch {
  fail();
}
