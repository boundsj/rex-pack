// `rex-pack mcp`: serve the MCP server over stdio. stdout carries only the protocol; everything
// else goes to stderr. Exits cleanly when the client closes stdin or the process is signalled.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { McpDeps } from "./context.ts";
import { createRexPackMcpServer } from "./server.ts";

export { createRexPackMcpServer, INSTRUCTIONS, SKILL_URI, type RexPackMcpServer } from "./server.ts";
export { TOOL_NAMES } from "./tools.ts";

/** Serve until stdin ends or SIGINT/SIGTERM. Resolves with the exit code (0) once the server closed. */
export async function runMcpServer(deps: McpDeps = {}): Promise<number> {
  const { server, abortAll } = await createRexPackMcpServer(deps);
  const transport = new StdioServerTransport();
  let finish!: (code: number) => void;
  const done = new Promise<number>((resolve) => { finish = resolve; });
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    process.stdin.off("end", shutdown);
    process.stdin.off("close", shutdown);
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    abortAll();
    void server.close().catch(() => undefined).finally(() => {
      // Stop reading so a still-open stdin (after a signal) doesn't keep the process alive.
      process.stdin.pause();
      // If a stray handle (a slow rex child) would keep the process alive, exit anyway.
      setTimeout(() => process.exit(0), 2_000).unref();
      finish(0);
    });
  };
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  server.server.onclose = shutdown;
  await server.connect(transport);
  return await done;
}
