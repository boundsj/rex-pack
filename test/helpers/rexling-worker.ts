import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { grantPath } from "../../src/rexling/worker-registration.ts";
import { readPrivate, rexlingPaths } from "../../src/sys/rexling-paths.ts";

const paths = rexlingPaths();
const launchId = process.argv[2]!;
const { instanceId, proof } = JSON.parse(readPrivate(grantPath(paths, launchId))!);
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const context = {
  project: process.cwd(),
  provider: "claude",
  configDigest: digest(readFileSync("config", "utf8")),
  credentialDigest: digest(process.env.CREDENTIAL!),
};
const reconnectSecret = randomBytes(32).toString("base64url");
let method = "register";
function connect() {
  const socket = createConnection(paths.worker);
  socket.once("connect", () => {
    // A lost acknowledgment may already have consumed the token. Reconcile before sending anything.
    if (
      method === "register" &&
      JSON.parse(readPrivate(grantPath(paths, launchId)) ?? "null")?.proof.method === "reconnect"
    ) {
      delete proof.token;
      method = "reconnect";
    }
    const auth = method === "register" ? { secret: proof.token, reconnectSecret } : { secret: reconnectSecret };
    socket.write(`${JSON.stringify({ method, ...auth, instanceId, launchId, context })}\n`);
  });
  socket.on("error", () => socket.destroy());
  socket.once("close", () => setTimeout(connect, 75));
  createInterface({ input: socket })
    .on("error", () => socket.destroy())
    .once("line", (line) => {
      const reply = JSON.parse(line);
      if (reply.error) process.exit(1);
      delete proof.token;
      const disconnect = (message: unknown) => {
        if (message === "disconnect") socket.destroy();
      };
      process.on("message", disconnect);
      socket.once("close", () => process.off("message", disconnect));
      process.send!({ method, readerId: reply.readerId, pid: process.pid });
      method = "reconnect";
    });
}
process.on("disconnect", () => process.exit());
connect();
