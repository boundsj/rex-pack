// `rex-pack mcp`: serve the MCP server over stdio. stdout carries only the protocol; everything
// else goes to stderr. Exits cleanly when the client closes stdin or the process is signalled.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { McpDeps } from "./context.ts";
import { createRexPackMcpServer } from "./server.ts";

export { createRexPackMcpServer, INSTRUCTIONS, SKILL_URI, type RexPackMcpServer } from "./server.ts";
export { TOOL_NAMES } from "./tools.ts";
export {
  HttpConfigError, isLoopbackHost, runMcpHttpServer, startMcpHttpServer,
  type HttpSession, type McpHttpDeps, type McpHttpOptions, type McpHttpServer,
} from "./http.ts";

/**
 * Serve until stdin ends or SIGINT/SIGTERM. Resolves with the exit code (0) once the server closed.
 * Shutdown aborts observation (wait, run's wait, resume, usage) at once, then lets every in-flight
 * call finish changing durable state and release its locks before the server closes.
 */
export async function runMcpServer(deps: McpDeps = {}): Promise<number> {
  const { server, abortAll, drain } = await createRexPackMcpServer(deps);
  const transport = new StdioServerTransport();
  let finish!: (code: number) => void;
  const done = new Promise<number>((resolve) => { finish = resolve; });
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    process.stdin.off("end", shutdown);
    process.stdin.off("close", shutdown);
    // The signal handlers stay installed (and idempotent) until the drain ends: an SDK client's
    // close() ends stdin, then sends SIGTERM two seconds later. Removing them now would let that
    // SIGTERM kill a split in progress while it holds layout.lock.
    // A client that already went away can't take a late reply: never crash writing one.
    process.stdout.on("error", () => undefined);
    abortAll();
    void (async () => {
      // Stop reading so a still-open stdin (after a signal) doesn't keep the process alive.
      process.stdin.pause();
      await drain();
      await server.close().catch(() => undefined);
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      // Every call has settled. Only a stray handle (a slow rex child) could still hold the process.
      setTimeout(() => process.exit(0), 2_000).unref();
      finish(0);
    })();
  };
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  server.server.onclose = shutdown;
  await server.connect(transport);
  return await done;
}
