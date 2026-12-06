// `rex-pack mcp` over stdio: stdout carries only the protocol; everything else goes to stderr.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { McpDeps } from "./context.ts";
import { createRexPackMcpServer, runUntilSignal } from "./server.ts";

export { isLoopbackHost } from "./auth.ts";
export {
  HttpConfigError,
  type HttpSession,
  type McpHttpDeps,
  type McpHttpOptions,
  type McpHttpServer,
  runMcpHttpServer,
  startMcpHttpServer,
} from "./http.ts";
export { createRexPackMcpServer, INSTRUCTIONS, type RexPackMcpServer, SKILL_URI } from "./server.ts";
export { TOOL_NAMES } from "./tools.ts";

/** INVARIANT: the signal handlers outlive stdin EOF, so a client's follow-up SIGTERM can't kill a split mid-lock. */
export async function runMcpServer(deps: McpDeps = {}): Promise<number> {
  const { server, abortAll, drain } = await createRexPackMcpServer(deps);
  const done = runUntilSignal(
    async () => {
      process.stdout.on("error", () => undefined);
      abortAll();
      process.stdin.pause();
      await drain();
      await server.close().catch(() => undefined);
    },
    (trigger) => {
      process.stdin.once("end", trigger).once("close", trigger);
      server.server.onclose = trigger;
    },
  );
  await server.connect(new StdioServerTransport());
  return await done;
}
