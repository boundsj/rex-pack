// The rex-pack MCP server. Over stdio it serves tools only to a caller in a Rex pane that Rex
// confirms is open; anywhere else it is an empty server, so a client outside Rex sees no tools at
// all. Over HTTP the transport authenticates the caller, so every MCP session gets the tools.
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { verifyBlock } from "../rex.ts";
import { httpCaller, stdioCaller, type CallerContext, type HttpCallerOptions, type McpDeps } from "./context.ts";
import { sanitizeText } from "./format.ts";
import { registerTools, type ToolEnv } from "./tools.ts";

export const INSTRUCTIONS =
  "Delegate bounded tasks to coding-agent workers in Rex panes; read resource skill://rex-pack/SKILL.md (or call the help tool) before launching jobs or using playbooks.";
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
  /**
   * Resolves once no tool call is in flight. After abortAll, observation ends at once; a call that
   * is changing durable state (a launch opening its pane, a store write, a lock release) finishes
   * first, so shutdown never leaves a half-recorded job or a held lock.
   */
  drain: () => Promise<void>;
}

/** Shutdown bookkeeping shared by both transports: abort every observation, and wait for calls to settle. */
function lifecycle() {
  const shutdown = new AbortController();
  const abortAll = () => shutdown.abort();
  const active = new Set<Promise<unknown>>();
  const track = (call: Promise<unknown>) => {
    active.add(call);
    void call.finally(() => active.delete(call)).catch(() => undefined);
  };
  const drain = async () => {
    do {
      while (active.size) await Promise.allSettled([...active]);
      // The SDK sends a settled call's reply a few promise steps later: let it go out before the
      // caller closes the transport, which would otherwise drop it.
      await new Promise((resolve) => setImmediate(resolve));
    } while (active.size);
  };
  return { shutdown, abortAll, track, drain };
}

/** Register the redaction hook, the skill resource, and all 20 tools for `caller`. */
export function wireMcpServer(
  server: McpServer, caller: CallerContext, deps: McpDeps, shutdown: AbortSignal, track: NonNullable<ToolEnv["track"]>,
): void {
  sanitizeToolErrors(server);
  const readSkill = () => readFileSync(SKILL_FILE, "utf8");

  server.registerResource("rex-pack-skill", SKILL_URI, {
    title: "rex-pack skill",
    description: "How to delegate tasks, pick workers, handle approvals, and use playbooks with rex-pack",
    mimeType: "text/markdown",
  }, (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: readSkill() }] }));

  registerTools(server, { caller, deps, shutdown, track, skillUri: SKILL_URI, readSkill });
}

export async function createRexPackMcpServer(deps: McpDeps = {}): Promise<RexPackMcpServer> {
  const env = deps.env ?? process.env;
  const parentBlock = deps.parentBlock ?? env.REX_BLOCK?.trim() ?? "";
  // No pane to check: don't run rex at all.
  const verified = parentBlock !== "" && (await (deps.verifyBlock ?? verifyBlock)(parentBlock)) === "open";
  const { shutdown, abortAll, track, drain } = lifecycle();
  const info = { name: "rex-pack", version: deps.version ?? packageVersion() };

  if (!verified) {
    // No instructions, tools, or resources: the server advertises no capabilities beyond the protocol's own.
    return { server: new McpServer(info), verified: false, caller: null, abortAll, drain };
  }

  const server = new McpServer(info, { instructions: INSTRUCTIONS });
  const caller = stdioCaller(server, { ...deps, parentBlock });
  wireMcpServer(server, caller, deps, shutdown.signal, track);
  return { server, verified: true, caller, abortAll, drain };
}

/**
 * One MCP server for one HTTP MCP session. There is no pane gate: the HTTP transport has already
 * authenticated the caller, and jobs belong to the MCP session (or the pane attached at initialize).
 */
export function createRexPackHttpMcpServer(httpOpts: HttpCallerOptions, deps: McpDeps = {}): RexPackMcpServer {
  const { shutdown, abortAll, track, drain } = lifecycle();
  const server = new McpServer({ name: "rex-pack", version: deps.version ?? packageVersion() }, { instructions: INSTRUCTIONS });
  const caller = httpCaller(server, httpOpts, deps);
  wireMcpServer(server, caller, deps, shutdown.signal, track);
  return { server, verified: true, caller, abortAll, drain };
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
