import { randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import { join } from "node:path";
import { isExecutableFile } from "../sys/process.ts";
import { probeTunnel } from "../sys/rexling-tunnel.ts";

export { probeTunnel, type TunnelProbeResult } from "../sys/rexling-tunnel.ts";

export async function discoverTunnel(home: string, trustedFile: (path: string) => boolean | undefined) {
  // Setup and status must never execute project PATH entries or auto-installing shims.
  const candidates = [
    join(
      home,
      "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex",
    ),
    join(home, ".local/bin/rex"),
    "/opt/homebrew/bin/rex",
    "/usr/local/bin/rex",
    "/usr/bin/rex",
  ];
  const rexBin = candidates.find((path) => isExecutableFile(path) && trustedFile(path));
  if (!rexBin) return {};
  const { cli, server, tunnel } = await probeTunnel({ rexBin, env: { HOME: home, PATH: "/usr/bin:/bin" } });
  return { rexCli: cli, rexServer: server, tunnel };
}

/** Only for a caller-owned test echo endpoint. The caller manages the forward and its lifetime. */
export function verifyEcho(path: string, timeoutMs = 2000): Promise<boolean> {
  const challenge = randomBytes(32);
  return new Promise((resolve) => {
    const socket = createConnection(path);
    let offset = 0;
    function finish(ok: boolean) {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    }
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("connect", () => socket.write(challenge));
    socket.once("error", () => finish(false));
    socket.once("close", () => finish(false));
    socket.on("data", (chunk: Buffer) => {
      if (!challenge.subarray(offset, offset + chunk.length).equals(chunk)) return finish(false);
      offset += chunk.length;
      if (offset === challenge.length) finish(true);
    });
  });
}
