// Who is calling and where: stdio fills it from the environment, HTTP from the server's default
// folder and a per-MCP-session Rex session.
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type Config, configPath, loadConfig as defaultLoadConfig } from "../config.ts";
import { type Ctx, defaultStateDir, pruneCtx } from "../ops.ts";
import {
  type BlockVerification,
  cliRex,
  type HttpRexSessionState,
  inspectSession,
  type Rex,
  type RexSessionInfo,
  type SessionRexOptions,
  sessionRex,
  workerPlacement,
} from "../rex.ts";
import { type Job, Store } from "../store.ts";
import { expandHome } from "../sys/fs.ts";
import type { usage } from "../usage/index.ts";

/** Everything the server reads from its surroundings, injectable for tests. */
export interface McpDeps {
  env?: NodeJS.ProcessEnv;
  parentCwd?: string;
  parentBlock?: string;
  verifyBlock?: (block: string) => Promise<BlockVerification>;
  rexFactory?: (parentBlock: string) => Rex;
  sessionRexFactory?: (state: HttpRexSessionState, opts: SessionRexOptions) => Rex;
  stateDir?: () => string;
  loadConfig?: () => Config;
  playbooksDir?: string;
  progressIntervalMs?: number;
  rootsTimeoutMs?: number;
  usage?: typeof usage;
  ctxExtras?: Partial<Pick<Ctx, "clock" | "now" | "skipInstallCheck" | "hostOptions">>;
  version?: string;
}

export type OpenedCtx = { ctx: Ctx; close: () => void };

export interface CallerContext {
  parentBlock: string;
  parentIdentity: string | null;
  /** The parent's own folder; ctx.cwd is this over stdio and null over HTTP, never a root or `dir`. */
  parentCwd: string;
  resolveDefaultDir: (signal?: AbortSignal) => Promise<string>;
  openCtx: () => OpenedCtx;
  openWorker: (
    session?: string,
    block?: string,
    tab?: boolean,
  ) => Promise<OpenedCtx & { activeSession: () => RexSessionInfo | null }>;
  /** The caller's Rex alone, never opening the job database or creating the state folder. */
  openRex: () => Rex;
  /** The saved config; a failure is a ConfigReadError naming only the file. */
  config: () => Config;
  http?: HttpCallerApi;
}

interface HttpCallerApi {
  dirDescription: string;
  activeSession: () => RexSessionInfo | null;
  resolveSessionTarget: (sessionArg: string) => Promise<RexSessionInfo>;
  openCtxForSession: (sessionArg: string) => Promise<OpenedCtx & { target: RexSessionInfo }>;
  /** A Rex aimed at the named session, without the job database. */
  openRexForSession: (sessionArg: string) => Promise<{ rex: Rex; target: RexSessionInfo }>;
  /** Null when there is no state folder or job database. */
  openPruneCtx: (dryRun: boolean) => OpenedCtx | null;
}

class ConfigReadError extends Error {
  constructor(path: string) {
    super(
      `invalid rex-pack config: ${path} could not be read or parsed; run \`rex-pack config\` in a terminal to see why`,
    );
    this.name = "ConfigReadError";
  }
}

/** SAFETY: Node's JSON errors quote the rejected input, which may hold a credential redaction can't spot. */
function safeConfigLoader(read: () => Config): () => Config {
  return () => {
    try {
      return read();
    } catch {
      throw new ConfigReadError(configPath());
    }
  };
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function localPath(uri: string): string | null {
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

const LenientRoots = z.looseObject({ roots: z.array(z.unknown()) });

/** PROTOCOL: not listRoots(), whose schema rejects the whole list over one odd entry. Never throws. */
async function firstRootDir(server: McpServer, timeoutMs = 2_000, signal?: AbortSignal): Promise<string | null> {
  if (!server.server.getClientCapabilities()?.roots || signal?.aborted) return null;
  let roots: unknown[];
  try {
    const opts = { timeout: timeoutMs, ...(signal ? { signal } : {}) };
    roots = (await server.server.request({ method: "roots/list" }, LenientRoots, opts)).roots;
  } catch {
    return null;
  }
  for (const root of roots) {
    const uri = (root as { uri?: unknown } | null)?.uri;
    const path = typeof uri === "string" && uri.startsWith("file://") ? localPath(uri) : null;
    if (path !== null && isDir(path)) return path;
  }
  return null;
}

/** Load config and a Rex before the store opens, so a failure leaves nothing open. */
function openStoreCtx(deps: McpDeps, readConfig: () => Config, rex: () => Rex, base: Omit<Ctx, StoreKeys>): OpenedCtx {
  const config = readConfig();
  const r = rex();
  const stateDir = (deps.stateDir ?? defaultStateDir)();
  const store = new Store(join(stateDir, "jobs.sqlite"));
  return { ctx: { ...base, store, rex: r, stateDir, config, ...deps.ctxExtras }, close: () => store.close() };
}
type StoreKeys = "store" | "rex" | "stateDir" | "config";

function workerOpener(deps: McpDeps, read: () => Config, base: Omit<Ctx, StoreKeys>, inspect = inspectSession) {
  return async (session?: string, block?: string, tab?: boolean) => {
    const { state, options } = await workerPlacement(session, block, tab, inspect);
    const rex = () => (deps.sessionRexFactory ?? sessionRex)(state, options);
    const opened = openStoreCtx(deps, read, rex, { parentIdentity: state.session?.sessionId ?? null, ...base });
    return { ...opened, activeSession: () => state.session };
  };
}

export function stdioCaller(server: McpServer, deps: McpDeps = {}): CallerContext {
  const env = deps.env ?? process.env;
  const parentBlock = deps.parentBlock ?? env.REX_BLOCK?.trim() ?? "";
  const parentIdentity = env.REX_PACK_PARENT_ID || env.REX_SESSION || null;
  const parentCwd = deps.parentCwd ?? process.cwd();
  const readConfig = safeConfigLoader(deps.loadConfig ?? (() => defaultLoadConfig()));
  const rex = () => deps.rexFactory?.(parentBlock) ?? cliRex("");
  return {
    parentBlock,
    parentIdentity,
    parentCwd,
    resolveDefaultDir: async (signal) => (await firstRootDir(server, deps.rootsTimeoutMs, signal)) ?? parentCwd,
    config: readConfig,
    openCtx: () => openStoreCtx(deps, readConfig, rex, { parentBlock, parentIdentity, cwd: parentCwd }),
    openRex: rex,
    openWorker: workerOpener(deps, readConfig, {
      parentBlock,
      parentIdentity,
      cwd: parentCwd,
      keepParentIdentity: true,
    }),
  };
}

/** `defaultDir`, REX_PACK_MCP_DEFAULT_DIR, config `mcp.defaultDir`, ~/Developer, then ~; never process.cwd(). */
export function resolveHttpDefaultDir(
  opts: { defaultDir?: string; env?: NodeJS.ProcessEnv; config?: Config; homeDir?: string } = {},
): string {
  const home = opts.homeDir ?? homedir();
  const sources: Array<[string, string | undefined]> = [
    ["--default-dir", opts.defaultDir],
    ["REX_PACK_MCP_DEFAULT_DIR", (opts.env ?? process.env).REX_PACK_MCP_DEFAULT_DIR],
    ["config mcp.defaultDir", opts.config?.mcp?.defaultDir],
  ];
  for (const [source, raw] of sources) {
    if (raw === undefined || raw.trim() === "") continue;
    const path = resolve(expandHome(raw, home));
    if (!isDir(path)) throw new Error(`default folder ${raw} (from ${source}) does not exist or is not a folder`);
    return realpathSync(path);
  }
  const developer = join(home, "Developer");
  return realpathSync(isDir(developer) ? developer : home);
}

export interface HttpCallerOptions {
  mcpSessionId: string;
  defaultDir: string;
  rexState: HttpRexSessionState;
  inspectSession?: typeof inspectSession;
}

export const httpLaunched = (job: Job): boolean => job.parent_block.startsWith("mcp:");

/** SAFETY: every HTTP Ctx has cwd: null and no roots/list or process.cwd(), so no worker gets parent-folder trust. */
export function httpCaller(_server: McpServer, opts: HttpCallerOptions, deps: McpDeps = {}): CallerContext {
  const { mcpSessionId, defaultDir, rexState } = opts;
  const synthetic = `mcp:${mcpSessionId}`;
  const parentBlock = rexState.attachedBlockId ?? synthetic;
  const identity = () => rexState.session?.sessionId ?? synthetic;
  const readConfig = safeConfigLoader(deps.loadConfig ?? (() => defaultLoadConfig()));
  const inspect = opts.inspectSession ?? inspectSession;
  const makeRex = (o: SessionRexOptions = {}): Rex =>
    deps.rexFactory ? deps.rexFactory(parentBlock) : (deps.sessionRexFactory ?? sessionRex)(rexState, o);
  const open = (rex: () => Rex, parentIdentity: string) => {
    const ctx = { parentBlock, parentIdentity, cwd: null, owns: httpLaunched };
    return openStoreCtx(deps, readConfig, rex, ctx);
  };
  const resolveSessionTarget = async (sessionArg: string): Promise<RexSessionInfo> => {
    const info = await inspect(sessionArg);
    if (info.status === "open") return { sessionId: info.sessionId, sessionLabel: info.sessionLabel };
    throw new Error(
      info.status === "gone"
        ? `Rex session ${sessionArg} was not found`
        : `Rex could not say whether session ${sessionArg} is open; is Rex Server running?`,
    );
  };
  return {
    parentBlock,
    get parentIdentity() {
      return identity();
    },
    parentCwd: defaultDir,
    resolveDefaultDir: async () => {
      if (!isDir(defaultDir))
        throw new Error(`the server's default folder ${defaultDir} no longer exists or is not a folder`);
      return defaultDir;
    },
    config: readConfig,
    openCtx: () => open(() => makeRex(), identity()),
    openRex: () => makeRex(),
    openWorker: workerOpener(deps, readConfig, { parentBlock, cwd: null, owns: httpLaunched }, inspect),
    http: {
      dirDescription: "relative to the server's default folder",
      activeSession: () => rexState.session,
      resolveSessionTarget,
      openCtxForSession: async (sessionArg) => {
        const target = await resolveSessionTarget(sessionArg);
        return { ...open(() => makeRex({ targetSession: target, explicitSession: true }), target.sessionId), target };
      },
      openRexForSession: async (sessionArg) => {
        const target = await resolveSessionTarget(sessionArg);
        return { rex: makeRex({ targetSession: target, explicitSession: true }), target };
      },
      openPruneCtx: (dryRun) => {
        const rex = makeRex();
        const made = pruneCtx(dryRun, { parentBlock, loadConfig: readConfig });
        return made ? { ctx: { ...made, rex, cwd: null }, close: () => made.store.close() } : null;
      },
    },
  };
}

export async function resolveDir(
  caller: CallerContext,
  dir: string | undefined,
  signal?: AbortSignal,
): Promise<string> {
  if (dir !== undefined && isAbsolute(dir)) return resolve(dir);
  const base = await caller.resolveDefaultDir(signal);
  return dir === undefined ? base : resolve(base, dir);
}

export async function withCtx<T>(caller: CallerContext, fn: (ctx: Ctx) => Promise<T> | T): Promise<T> {
  const { ctx, close } = caller.openCtx();
  try {
    return await fn(ctx);
  } finally {
    close();
  }
}
