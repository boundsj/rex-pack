// Who is calling and where: the parent pane, its durable identity, the folder trust is judged from,
// and the folder a job runs in by default. Transport-agnostic so a future HTTP transport can fill it
// from a header instead of the environment without touching the tool handlers.
import { statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { configPath, loadConfig as defaultLoadConfig, type Config } from "../config.ts";
import { defaultStateDir, type Ctx } from "../jobs.ts";
import { cliRex, type BlockVerification, type Rex } from "../rex.ts";
import { Store } from "../store.ts";
import type { usage } from "../usage/index.ts";

/** Everything the server reads from its surroundings, injectable for tests. */
export interface McpDeps {
  env?: NodeJS.ProcessEnv;
  /** The parent's working folder (default: process.cwd()). Pinned for the trust check. */
  parentCwd?: string;
  /** The parent pane (default: env.REX_BLOCK). */
  parentBlock?: string;
  verifyBlock?: (block: string) => Promise<BlockVerification>;
  rexFactory?: (parentBlock: string) => Rex;
  /** The state folder (default: defaultStateDir(), which creates it). Only tools that need jobs call it. */
  stateDir?: () => string;
  loadConfig?: () => Config;
  /** The saved playbooks folder. */
  playbooksDir?: string;
  /** Progress heartbeat interval for wait, run, and resume (default 15s). */
  progressIntervalMs?: number;
  /** How long to wait for the client's roots/list (default 2s). */
  rootsTimeoutMs?: number;
  usage?: typeof usage;
  /** Extra Ctx fields for tests (a fake clock, skipInstallCheck, hostOptions). */
  ctxExtras?: Partial<Pick<Ctx, "clock" | "now" | "skipInstallCheck" | "hostOptions">>;
  /** Server version (default: package.json). */
  version?: string;
}

export interface CallerContext {
  parentBlock: string;
  parentIdentity: string | null;
  /** The parent's own folder. ctx.cwd is always this, never a client root or a `dir` argument. */
  parentCwd: string;
  /** The default folder for this call: the first usable client root, else parentCwd. Stops asking when `signal` aborts. */
  resolveDefaultDir: (signal?: AbortSignal) => Promise<string>;
  /** Load config, then open the job store. Call `close` in a finally. */
  openCtx: () => { ctx: Ctx; close: () => void };
  /** The saved config. A file that can't be read or parsed is a ConfigReadError naming only the file. */
  config: () => Config;
}

/** The config file could not be read or parsed. The message never carries the file's contents. */
export class ConfigReadError extends Error {
  constructor(path: string) {
    super(`invalid rex-pack config: ${path} could not be read or parsed; run \`rex-pack config\` in a terminal to see why`);
    this.name = "ConfigReadError";
  }
}

/**
 * A config loader whose failures can't echo the file: Node's JSON parser quotes the input it
 * rejects, and a credential-bearing excerpt may lack the key that pattern redaction looks for.
 */
export function safeConfigLoader(read: () => Config): () => Config {
  return () => {
    try {
      return read();
    } catch {
      throw new ConfigReadError(configPath());
    }
  };
}

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

const LenientRoots = z.looseObject({ roots: z.array(z.unknown()) });

/** The first `file://` root that is an existing local folder, or null. Never throws; null once `signal` aborts. */
export async function firstRootDir(server: McpServer, timeoutMs = 2_000, signal?: AbortSignal): Promise<string | null> {
  if (!server.server.getClientCapabilities()?.roots || signal?.aborted) return null;
  let roots: unknown[];
  try {
    // Not listRoots(): the SDK rejects the whole list if any one root isn't a well-formed file://
    // root, and a single odd entry must not hide the usable ones. Each entry is checked below instead.
    roots = (await server.server.request({ method: "roots/list" }, LenientRoots, { timeout: timeoutMs, ...(signal ? { signal } : {}) })).roots;
  } catch {
    return null;
  }
  for (const root of roots) {
    if (root === null || typeof root !== "object") continue;
    const uri = (root as { uri?: unknown }).uri;
    if (typeof uri !== "string" || !uri.startsWith("file://")) continue;
    let path: string;
    try {
      path = fileURLToPath(uri);
    } catch {
      continue;
    }
    if (isDir(path)) return path;
  }
  return null;
}

/** The stdio caller: identity from the environment, folder from the process. */
export function stdioCaller(server: McpServer, deps: McpDeps = {}): CallerContext {
  const env = deps.env ?? process.env;
  const parentBlock = deps.parentBlock ?? env.REX_BLOCK?.trim() ?? "";
  const parentIdentity = env.REX_PACK_PARENT_ID || env.REX_SESSION || null;
  const parentCwd = deps.parentCwd ?? process.cwd();
  const readConfig = safeConfigLoader(deps.loadConfig ?? (() => defaultLoadConfig()));
  const rexFactory = deps.rexFactory ?? cliRex;
  return {
    parentBlock,
    parentIdentity,
    parentCwd,
    // Snapshot per call: a client can change its roots between calls.
    resolveDefaultDir: async (signal) => (await firstRootDir(server, deps.rootsTimeoutMs, signal)) ?? parentCwd,
    config: readConfig,
    openCtx: () => {
      // Everything that can fail comes before the store is opened, so a failure leaves nothing open.
      const config = readConfig();
      const rex = rexFactory(parentBlock);
      const stateDir = (deps.stateDir ?? defaultStateDir)();
      const store = new Store(join(stateDir, "jobs.sqlite"));
      const ctx: Ctx = {
        store, rex, stateDir, parentBlock, config, parentIdentity,
        // The trust exception for "the parent's own folder" is judged from the parent, never from a root or `dir`.
        cwd: parentCwd,
        ...deps.ctxExtras,
      };
      return { ctx, close: () => store.close() };
    },
  };
}

/** A tool's `dir` resolved against this call's default folder. */
export async function resolveDir(caller: CallerContext, dir: string | undefined, signal?: AbortSignal): Promise<string> {
  // An absolute dir needs no base, so don't ask the client for roots.
  if (dir !== undefined && isAbsolute(dir)) return resolve(dir);
  const base = await caller.resolveDefaultDir(signal);
  return dir === undefined ? base : resolve(base, dir);
}

/** Run `fn` with a fresh job store that is always closed afterwards. */
export async function withCtx<T>(caller: CallerContext, fn: (ctx: Ctx) => Promise<T> | T): Promise<T> {
  const { ctx, close } = caller.openCtx();
  try {
    return await fn(ctx);
  } finally {
    close();
  }
}
