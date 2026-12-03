// The rex-pack MCP server. It serves tools only to a caller in a Rex pane that Rex confirms is
// open; anywhere else it is an empty server, so a client outside Rex sees no tools at all.
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { verifyBlock } from "../rex.ts";
import { stdioCaller, type CallerContext, type McpDeps } from "./context.ts";
import { sanitizeText } from "./format.ts";
import { registerTools } from "./tools.ts";

export const INSTRUCTIONS =
  "Delegate bounded tasks to coding-agent workers in Rex panes; read resource skill://rex-pack/SKILL.md before launching jobs or using playbooks.";
export const SKILL_URI = "skill://rex-pack/SKILL.md";

// Both src/mcp/server.ts and dist/mcp/server.js sit two levels below the package root.
const SKILL_FILE = new URL("../../skills/rex-pack/SKILL.md", import.meta.url);
const PACKAGE_FILE = new URL("../../package.json", import.meta.url);

function packageVersion(): string {
  try {
    const parsed = JSON.parse(readFileSync(PACKAGE_FILE, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export interface RexPackMcpServer {
  server: McpServer;
  /** Whether Rex confirmed the caller's pane, so tools were registered. */
  verified: boolean;
  /** Null for an empty server. */
  caller: CallerContext | null;
  /** Abort every in-flight wait, run, resume, and usage call (server shutdown). */
  abortAll: () => void;
}

export async function createRexPackMcpServer(deps: McpDeps = {}): Promise<RexPackMcpServer> {
  const env = deps.env ?? process.env;
  const parentBlock = deps.parentBlock ?? env.REX_BLOCK?.trim() ?? "";
  // No pane to check: don't run rex at all.
  const verified = parentBlock !== "" && (await (deps.verifyBlock ?? verifyBlock)(parentBlock)) === "open";
  const shutdown = new AbortController();
  const abortAll = () => shutdown.abort();
  const info = { name: "rex-pack", version: deps.version ?? packageVersion() };

  if (!verified) {
    // No instructions, tools, or resources: the server advertises no capabilities beyond the protocol's own.
    return { server: new McpServer(info), verified: false, caller: null, abortAll };
  }

  const server = new McpServer(info, { instructions: INSTRUCTIONS });
  const caller = stdioCaller(server, { ...deps, parentBlock });
  sanitizeToolErrors(server);

  server.registerResource("rex-pack-skill", SKILL_URI, {
    title: "rex-pack skill",
    description: "How to delegate tasks, pick workers, handle approvals, and use playbooks with rex-pack",
    mimeType: "text/markdown",
  }, (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: readFileSync(SKILL_FILE, "utf8") }] }));

  registerTools(server, { caller, deps, shutdown: shutdown.signal });
  return { server, verified: true, caller, abortAll };
}

/**
 * The SDK turns input-validation failures into tool errors itself, before a handler runs. Zod v4
 * messages name keys and expected types, not the values sent, but route them through the same
 * redaction as every other error so no caller-supplied text can come back unredacted.
 */
function sanitizeToolErrors(server: McpServer): void {
  const target = server as unknown as { createToolError?: (message: string) => unknown };
  const original = target.createToolError;
  if (typeof original !== "function") return;
  target.createToolError = (message: string) => original.call(server, sanitizeText(message));
}
