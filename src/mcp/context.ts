// Who is calling and where: the parent pane, its durable identity, the folder trust is judged from,
// and the folder a job runs in by default. Transport-agnostic: stdio fills it from the environment,
// HTTP from the server's default folder and a per-MCP-session Rex session.
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { configPath, loadConfig as defaultLoadConfig, type Config } from "../config.ts";
import { defaultStateDir, type Ctx } from "../jobs.ts";
import { pruneCtx } from "../ops.ts";
import {
  cliRex, inspectSession, sessionRex, type BlockVerification, type HttpRexSessionState, type Rex, type RexSessionInfo, type SessionRexOptions,
} from "../rex.ts";
import { Store, type Job } from "../store.ts";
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
  /** HTTP mode: build the session-aware Rex (default: sessionRex). Ignored when rexFactory is set. */
  sessionRexFactory?: (state: HttpRexSessionState, opts: SessionRexOptions) => Rex;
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

  // ---- HTTP only: every field below is undefined for stdio, so stdio behaves exactly as before. ----

  /** Tools accept a `session` argument naming an existing Rex session. */
  allowSessionArg?: boolean;
  /** What a relative `dir` is relative to, for tool descriptions (default: the client's first root, else the server's folder). */
  dirDescription?: string;
  /** The Rex session this MCP session works in, once created or attached. */
  activeSession?: () => RexSessionInfo | null;
  /** A job context whose panes open in the named, already open Rex session. Throws if it is not open. */
  openCtxForSession?: (sessionArg: string) => Promise<{ ctx: Ctx; target: RexSessionInfo; close: () => void }>;
  /** The named Rex session, which must be open. */
  resolveSessionTarget?: (sessionArg: string) => Promise<RexSessionInfo>;
  /**
   * The no-create prune context (read-only for a dry run) with a Rex that confirms the server by
   * itself, since the HTTP parent is not a pane. null when there is no state folder or job database.
   */
  openPruneCtx?: (dryRun: boolean) => { ctx: Ctx; close: () => void } | null;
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

/**
 * The HTTP server's default folder: `defaultDir` option, else REX_PACK_MCP_DEFAULT_DIR, else
 * config `mcp.defaultDir`, else ~/Developer when it is a folder, else the home folder. Never the
 * process's working folder. A leading `~` means the home folder. A configured folder that is
 * missing or not a folder is an error naming it. The result is the canonical real path.
 */
export function resolveHttpDefaultDir(
  opts: { defaultDir?: string; env?: NodeJS.ProcessEnv; config?: Config; homeDir?: string } = {},
): string {
  const home = opts.homeDir ?? homedir();
  const env = opts.env ?? process.env;
  const sources: Array<[string, string | undefined]> = [
    ["--default-dir", opts.defaultDir],
    ["REX_PACK_MCP_DEFAULT_DIR", env.REX_PACK_MCP_DEFAULT_DIR],
    ["config mcp.defaultDir", opts.config?.mcp?.defaultDir],
  ];
  const expand = (path: string) => (path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path);
  for (const [source, raw] of sources) {
    if (raw === undefined || raw.trim() === "") continue;
    const path = resolve(expand(raw));
    if (!isDir(path)) throw new Error(`default folder ${raw} (from ${source}) does not exist or is not a folder`);
    return realpathSync(path);
  }
  const developer = join(home, "Developer");
  return realpathSync(resolve(isDir(developer) ? developer : home));
}

export interface HttpCallerOptions {
  /** The MCP session's ID; jobs launched without an attached pane belong to `mcp:<id>`. */
  mcpSessionId: string;
  /** The server's verified default folder (resolveHttpDefaultDir). */
  defaultDir: string;
  /** This MCP session's Rex state, shared by every call in it. */
  rexState: HttpRexSessionState;
  inspectSession?: typeof inspectSession;
}

/** Jobs launched over HTTP: their parent is a synthetic `mcp:` parent, never a pane. */
export const httpLaunched = (job: Job): boolean => job.parent_block.startsWith("mcp:");

/**
 * The HTTP caller: identity from the MCP session (or the pane attached at initialize), folder from
 * the server's default folder. It never asks the client for roots and never uses the server's own
 * working folder, so no worker gets the parent-folder trust exception.
 */
export function httpCaller(_server: McpServer, opts: HttpCallerOptions, deps: McpDeps = {}): CallerContext {
  const { mcpSessionId, defaultDir, rexState } = opts;
  const synthetic = `mcp:${mcpSessionId}`;
  const parentBlock = rexState.attachedBlockId ?? synthetic;
  const identity = () => rexState.session?.sessionId ?? synthetic;
  const readConfig = safeConfigLoader(deps.loadConfig ?? (() => defaultLoadConfig()));
  const inspect = opts.inspectSession ?? inspectSession;
  const makeRex = (o: SessionRexOptions = {}): Rex =>
    deps.rexFactory ? deps.rexFactory(parentBlock) : (deps.sessionRexFactory ?? sessionRex)(rexState, o);

  const resolveSessionTarget = async (sessionArg: string): Promise<RexSessionInfo> => {
    const info = await inspect(sessionArg);
    if (info.status === "open") return { sessionId: info.sessionId, sessionLabel: info.sessionLabel };
    throw new Error(info.status === "gone"
      ? `Rex session ${sessionArg} was not found`
      : `Rex could not say whether session ${sessionArg} is open; is Rex Server running?`);
  };

  const open = (rex: () => Rex, parentIdentity: string): { ctx: Ctx; close: () => void } => {
    // Everything that can fail comes before the store is opened, so a failure leaves nothing open.
    const config = readConfig();
    const r = rex();
    const stateDir = (deps.stateDir ?? defaultStateDir)();
    const store = new Store(join(stateDir, "jobs.sqlite"));
    const ctx: Ctx = {
      store, rex: r, stateDir, parentBlock, config, parentIdentity,
      // No working folder: no worker counts as joining the parent's folder.
      cwd: null,
      // Every HTTP-launched job belongs to any HTTP caller, so recover works across reconnects.
      owns: httpLaunched,
      ...deps.ctxExtras,
    };
    return { ctx, close: () => store.close() };
  };

  const caller: CallerContext = {
    parentBlock,
    get parentIdentity() {
      return identity();
    },
    // Reported only; ctx.cwd is null in HTTP mode.
    parentCwd: defaultDir,
    // Never roots/list and never process.cwd(): the server's own default folder, which must still exist.
    resolveDefaultDir: async () => {
      if (!isDir(defaultDir)) throw new Error(`the server's default folder ${defaultDir} no longer exists or is not a folder`);
      return defaultDir;
    },
    config: readConfig,
    openCtx: () => open(() => makeRex(), identity()),
    allowSessionArg: true,
    dirDescription: "relative to the server's default folder",
    activeSession: () => rexState.session,
    resolveSessionTarget,
    openCtxForSession: async (sessionArg) => {
      const target = await resolveSessionTarget(sessionArg);
      const made = open(() => makeRex({ targetSession: target, explicitSession: true }), target.sessionId);
      return { ...made, target };
    },
    openPruneCtx: (dryRun) => {
      // pruneCtx opens nothing when the state folder or database is missing, and checks the config first.
      // The Rex is built first so nothing can fail once the database is open.
      const rex = makeRex();
      const ctx = pruneCtx(dryRun, { parentBlock, loadConfig: readConfig });
      return ctx ? { ctx: { ...ctx, rex }, close: () => ctx.store.close() } : null;
    },
  };
  return caller;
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
