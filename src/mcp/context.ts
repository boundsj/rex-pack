// Who is calling and where: the parent pane, its durable identity, the folder trust is judged from,
// and the folder a job runs in by default. Transport-agnostic so a future HTTP transport can fill it
// from a header instead of the environment without touching the tool handlers.
import { statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadConfig as defaultLoadConfig, type Config } from "../config.ts";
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
  /** The default folder for this call: the first usable client root, else parentCwd. */
  resolveDefaultDir: () => Promise<string>;
  /** Load config, then open the job store. Call `close` in a finally. */
  openCtx: () => { ctx: Ctx; close: () => void };
  config: () => Config;
}

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

const LenientRoots = z.looseObject({ roots: z.array(z.looseObject({ uri: z.unknown() })) });

/** The first `file://` root that is an existing local folder, or null. Never throws. */
export async function firstRootDir(server: McpServer, timeoutMs = 2_000): Promise<string | null> {
  if (!server.server.getClientCapabilities()?.roots) return null;
  let roots: { uri: unknown }[];
  try {
    // Not listRoots(): the SDK rejects the whole list if any one root isn't file://, and a single
    // odd root must not hide the usable ones. Each root is checked below instead.
    roots = (await server.server.request({ method: "roots/list" }, LenientRoots, { timeout: timeoutMs })).roots;
  } catch {
    return null;
  }
  for (const root of roots) {
    if (typeof root.uri !== "string" || !root.uri.startsWith("file://")) continue;
    let path: string;
    try {
      path = fileURLToPath(root.uri);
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
  const readConfig = deps.loadConfig ?? (() => defaultLoadConfig());
  const rexFactory = deps.rexFactory ?? cliRex;
  return {
    parentBlock,
    parentIdentity,
    parentCwd,
    // Snapshot per call: a client can change its roots between calls.
    resolveDefaultDir: async () => (await firstRootDir(server, deps.rootsTimeoutMs)) ?? parentCwd,
    config: readConfig,
    openCtx: () => {
      // A bad config file must fail before a store is opened, so nothing leaks.
      const config = readConfig();
      const stateDir = (deps.stateDir ?? defaultStateDir)();
      const store = new Store(join(stateDir, "jobs.sqlite"));
      const ctx: Ctx = {
        store, rex: rexFactory(parentBlock), stateDir, parentBlock, config, parentIdentity,
        // The trust exception for "the parent's own folder" is judged from the parent, never from a root or `dir`.
        cwd: parentCwd,
        ...deps.ctxExtras,
      };
      return { ctx, close: () => store.close() };
    },
  };
}

/** A tool's `dir` resolved against this call's default folder. */
export async function resolveDir(caller: CallerContext, dir: string | undefined): Promise<string> {
  // An absolute dir needs no base, so don't ask the client for roots.
  if (dir !== undefined && isAbsolute(dir)) return resolve(dir);
  const base = await caller.resolveDefaultDir();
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
