// SAFETY: over stdio, tools exist only for a caller in a Rex pane that Rex confirms is open; HTTP authenticates first.
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { verifyBlock } from "../rex.ts";
import { type CallerContext, type HttpCallerOptions, httpCaller, type McpDeps, stdioCaller } from "./context.ts";
import { sanitizeText } from "./format.ts";
import { registerTools, type ToolEnv } from "./tools.ts";

export const INSTRUCTIONS =
  "Delegate bounded tasks to coding-agent workers in Rex panes; read resource skill://rex-pack/SKILL.md (or call the help tool) before launching jobs or using playbooks.";
export const SKILL_URI = "skill://rex-pack/SKILL.md";
const SKILL_FILE = new URL("../../skills/rex-pack/SKILL.md", import.meta.url);
const PACKAGE_FILE = new URL("../../package.json", import.meta.url);

export interface RexPackMcpServer {
  server: McpServer;
  verified: boolean;
  caller: CallerContext | null;
  /** Abort every in-flight observation (wait, run, resume, usage). */
  abortAll: () => void;
  /** Resolves once no call is in flight; durable state changes and lock releases finish first. */
  drain: () => Promise<void>;
}

function packageVersion(): string {
  try {
    const { version } = JSON.parse(readFileSync(PACKAGE_FILE, "utf8")) as { version?: unknown };
    return typeof version === "string" ? version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function lifecycle() {
  const shutdown = new AbortController();
  const active = new Set<Promise<unknown>>();
  const track = (call: Promise<unknown>) => {
    active.add(call);
    void call.finally(() => active.delete(call)).catch(() => undefined);
  };
  const drain = async () => {
    do {
      while (active.size) await Promise.allSettled([...active]);
      await new Promise((resolve) => setImmediate(resolve));
    } while (active.size);
  };
  return { shutdown, abortAll: () => shutdown.abort(), track, drain };
}

/** SAFETY: SDK input-validation errors go through the same redaction as every tool error, or startup fails. */
function sanitizeToolErrors(server: McpServer): void {
  const target = server as unknown as { createToolError?: (message: string) => unknown };
  const original = target.createToolError;
  if (typeof original !== "function") throw new Error("MCP SDK lacks McpServer.createToolError; refusing to serve");
  target.createToolError = (message: string) => original.call(server, sanitizeText(message));
}

export function wireMcpServer(
  server: McpServer,
  caller: CallerContext,
  deps: McpDeps,
  env: Omit<ToolEnv, "caller" | "deps">,
) {
  sanitizeToolErrors(server);
  const readSkill = () => readFileSync(SKILL_FILE, "utf8");
  const meta = { title: "rex-pack skill", mimeType: "text/markdown" };
  const description = "How to delegate tasks, pick workers, handle approvals, and use playbooks with rex-pack";
  server.registerResource("rex-pack-skill", SKILL_URI, { ...meta, description }, (uri) => ({
    contents: [{ uri: uri.href, mimeType: "text/markdown", text: readSkill() }],
  }));
  registerTools(server, { caller, deps, ...env, skillUri: SKILL_URI, readSkill });
}

export async function createRexPackMcpServer(deps: McpDeps = {}): Promise<RexPackMcpServer> {
  const parentBlock = deps.parentBlock ?? (deps.env ?? process.env).REX_BLOCK?.trim() ?? "";
  const verified = parentBlock !== "" && (await (deps.verifyBlock ?? verifyBlock)(parentBlock)) === "open";
  const { shutdown, abortAll, track, drain } = lifecycle();
  const info = { name: "rex-pack", version: deps.version ?? packageVersion() };
  if (!verified) return { server: new McpServer(info), verified: false, caller: null, abortAll, drain };
  const server = new McpServer(info, { instructions: INSTRUCTIONS });
  const caller = stdioCaller(server, { ...deps, parentBlock });
  wireMcpServer(server, caller, deps, { shutdown: shutdown.signal, track });
  return { server, verified: true, caller, abortAll, drain };
}

export function createRexPackHttpMcpServer(httpOpts: HttpCallerOptions, deps: McpDeps = {}): RexPackMcpServer {
  const { shutdown, abortAll, track, drain } = lifecycle();
  const info = { name: "rex-pack", version: deps.version ?? packageVersion() };
  const server = new McpServer(info, { instructions: INSTRUCTIONS });
  const caller = httpCaller(server, httpOpts, deps);
  wireMcpServer(server, caller, deps, { shutdown: shutdown.signal, track });
  return { server, verified: true, caller, abortAll, drain };
}

/** Resolve 0 once `stop` settles after SIGINT, SIGTERM, or `hook`'s trigger; a stray handle can't hold exit past 2s. */
export function runUntilSignal(stop: () => Promise<unknown>, hook?: (trigger: () => void) => void): Promise<number> {
  return new Promise((resolve) => {
    let stopping = false;
    const trigger = () => {
      if (stopping) return;
      stopping = true;
      void stop().finally(() => {
        process.off("SIGINT", trigger);
        process.off("SIGTERM", trigger);
        setTimeout(() => process.exit(0), 2_000).unref();
        resolve(0);
      });
    };
    process.on("SIGINT", trigger);
    process.on("SIGTERM", trigger);
    hook?.(trigger);
  });
}
