import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { evaluateTunnel } from "../protocol/rexling-tunnel.ts";
import { Bid, type Placement, Sid, Wid } from "../protocol/rexling-v1.ts";
import { processInfo, resolveCommand, searchPath } from "../sys/process.ts";
import { run } from "../sys/rex-command.ts";
import { privateEntry, type RexlingPaths } from "../sys/rexling-paths.ts";
import type { Pane } from "./db.ts";
import { devAgySmoke } from "./dev-agy-smoke.ts";
import { devClaudeSmoke, isolatedHome, isolatedSocket } from "./dev-claude-smoke.ts";
import { devPiSmoke } from "./dev-pi-smoke.ts";
import { productionProvidersEnabled, resolveProdBinary, trustedRexBinary } from "./prod-providers.ts";
import { ServiceError } from "./service-error.ts";

export { isolatedHome, isolatedSocket };

export function devSmokeFeatures(home: string, env: NodeJS.ProcessEnv): string[] {
  const valid = (check: () => unknown) => {
    try {
      return check() !== null;
    } catch {
      return false;
    }
  };
  return [
    ...(valid(() => devClaudeSmoke(home, env)) ? ["dev.claude_smoke"] : []),
    ...(valid(() => devPiSmoke(home, env)) ? ["dev.pi_smoke"] : []),
    ...(valid(() => devAgySmoke(home, env)) ? ["dev.agy_smoke"] : []),
  ];
}

const shell = "com.superlogical.terminal.shell";
const terminal = "com.superlogical.terminal.process";
const view = z.object({
  session_id: Sid,
  active_window_id: Wid.nullable(),
  windows: z.array(
    z.object({
      window_id: Wid,
      focused_block_id: Bid.nullable(),
      layers: z.array(
        z.object({
          blocks: z.array(z.object({ block_id: Bid, flavor: z.string(), host_id: z.string().nullish() })),
        }),
      ),
    }),
  ),
});
const child = z.object({
  pid: z.int().positive(),
  user_id: z.int(),
  path: z.string().nullish(),
  script: z.string().nullish(),
});
const result = z.object({ window_id: Wid, block_ids: z.tuple([Bid]) });
const createReply = z.object({ session_id: Sid, initial_windows: z.tuple([result]) });
const splitReply = z.object({ anchor_id: Bid, block_ids: z.tuple([Bid]) });
const worker = join(import.meta.dirname, "worker-main.js");
const version = z.object({ rex_version: z.string(), api_revision: z.int() });
const peer = ({ rex_version, api_revision }: z.output<typeof version>) => ({
  version: rex_version,
  apiRevision: api_revision,
});

export type Launch = (launchId: string) => Promise<Pane>;
export interface Launcher {
  prepare(placement: Placement): Promise<Launch | null>;
  verify(pane: Pane, pid: number): Promise<string | null>;
}

const properties = z.object({
  properties: z.record(
    z.string(),
    z.object({
      type: z.union([z.string(), z.array(z.string())]).optional(),
      enum: z.array(z.string()).optional(),
    }),
  ),
});
function supports(schema: unknown, fields: Record<string, string>) {
  const values: Record<string, string> = { direction: "horizontal", side: "after", shell: "none" };
  const props = properties.safeParse(schema).data?.properties;
  return Object.entries(fields).every(([name, type]) => {
    const field = props?.[name];
    return (
      field &&
      (field.type === type || (Array.isArray(field.type) && field.type.includes(type))) &&
      (!field.enum || field.enum.includes(values[name] ?? ""))
    );
  });
}

type Query = (...args: string[]) => Promise<unknown>;
async function inspect(query: Query, split: boolean) {
  const [local, remote, creators, create, processMethod, session, target] = await Promise.all([
    query("version", "--json"),
    query("server", "status", "--json"),
    query("api", "call", "block_creator.list"),
    ...["session.create", terminal, "session.view", ...(split ? ["session.new_split"] : [])].map((name) =>
      query("api", "describe", name, "--json"),
    ),
  ]);
  const server = version.extend({ host_id: z.string() }).parse(remote);
  const evidence = evaluateTunnel({
    cli: peer(version.parse(local)),
    server: peer(server),
    creators,
    methods: { "session.create": create, [terminal]: processMethod },
  });
  const flavor = z
    .object({
      creators: z.array(z.object({ flavors: z.array(z.object({ flavor: z.string(), options_schema: z.unknown() })) })),
    })
    .parse(creators)
    .creators.flatMap((c) => c.flavors)
    .find((f) => f.flavor === shell);
  const descriptor = (name: string, raw: unknown) =>
    z.object({ invoke: z.object({ method: z.literal(name) }), input_schema: z.unknown() }).parse(raw).input_schema;
  if (
    evidence.capabilities.revision.status !== "supported" ||
    evidence.capabilities[terminal].status !== "supported" ||
    evidence.initialWindows.status !== "supported" ||
    !supports(flavor?.options_schema, {
      command: "array",
      cwd: "string",
      shell: "string",
      login: "boolean",
      env: "object",
    }) ||
    !supports(descriptor("session.view", session), { session_id: "string" }) ||
    (split &&
      !supports(descriptor("session.new_split", target), {
        session_id: "string",
        anchor_id: "string",
        layout: "object",
        direction: "string",
        side: "string",
        idempotency_key: "string",
      }))
  )
    throw new Error("Unsupported Rex pane API.");
  return server.host_id;
}

type Window = z.output<typeof view>["windows"][number];
function member(w: Window, id: string) {
  return w.layers.flatMap((layer) => layer.blocks).find((b) => b.block_id === id);
}

export type ReaderProvider = "claude" | "agy" | "pi";
export function readerRoutes(env: NodeJS.ProcessEnv, paths?: RexlingPaths) {
  const production = paths ? productionProvidersEnabled(paths, env) : false;
  if (production && paths) {
    return {
      claude: true,
      agy: true,
      pi: true,
      production: true,
      devSmoke: false,
      devAgySmoke: false,
      devPiSmoke: false,
      commands: {
        claude: resolveProdBinary(paths.home, env, "claude") ?? undefined,
        agy: resolveProdBinary(paths.home, env, "agy") ?? undefined,
        pi: resolveProdBinary(paths.home, env, "pi") ?? undefined,
      },
    };
  }
  const smoke = env.REX_PACK_REXLING_DEV_CLAUDE_SMOKE === "1";
  const agySmoke = env.REX_PACK_REXLING_DEV_AGY_SMOKE === "1";
  const piSmoke = env.REX_PACK_REXLING_DEV_PI_SMOKE === "1";
  const claude = smoke ? env.REX_PACK_REXLING_DEV_CLAUDE_BIN : env.REX_PACK_REXLING_FAKE_CLAUDE_CLI;
  const agy = agySmoke ? env.REX_PACK_REXLING_DEV_AGY_BIN : env.REX_PACK_REXLING_FAKE_ACP_CLI;
  const pi = piSmoke ? env.REX_PACK_REXLING_DEV_PI_BIN : env.REX_PACK_REXLING_FAKE_PI_CLI;
  return {
    claude: smoke || claude !== undefined || env.REX_PACK_REXLING_SCRIPTED_CLAUDE === "1",
    agy: agySmoke || agy !== undefined || env.REX_PACK_REXLING_SCRIPTED_AGY === "1",
    pi: piSmoke || pi !== undefined || env.REX_PACK_REXLING_SCRIPTED_PI === "1",
    production: false,
    devSmoke: smoke,
    devAgySmoke: agySmoke,
    devPiSmoke: piSmoke,
    commands: { claude, agy, pi },
  };
}

export function readerCommand(home: string, env: NodeJS.ProcessEnv, provider: ReaderProvider) {
  const claude = devClaudeSmoke(home, env);
  const pi = devPiSmoke(home, env);
  const agy = devAgySmoke(home, env);
  if (claude || pi || agy) {
    const selected = provider === "claude" ? claude : provider === "pi" ? pi : agy;
    if (!selected) throw new ServiceError("install_blocked", `Dev smoke is not enabled for ${provider}.`);
    return selected.command;
  }
  if (productionProvidersEnabled(home, env)) {
    return resolveProdBinary(home, env, provider) ?? undefined;
  }
  const routes = readerRoutes(env);
  if (!routes[provider] || !isolatedSocket(home, env.REX_PACK_REXLING_TEST_SOCKET))
    throw new ServiceError("install_blocked", "Expected an isolated scripted fixture.");
  const path = routes.commands[provider];
  if (path === undefined) return;
  // Only the source checkout contains these entry points. Never resolve a provider from PATH.
  const helper = provider === "claude" ? "fake-claude-cli.ts" : provider === "agy" ? "fake-acp.ts" : "fake-pi.ts";
  if (
    path !== join(import.meta.dirname, "../../test/helpers", helper) ||
    realpathSync(path) !== path ||
    !statSync(path).isFile()
  )
    throw new ServiceError("install_blocked", "Expected an isolated scripted fixture.");
  return path;
}

function layout(paths: RexlingPaths, launchId: string, env: NodeJS.ProcessEnv) {
  return {
    block: {
      flavor: shell,
      label: "Rexling",
      options: {
        shell: "none",
        login: false,
        cwd: paths.home,
        command: [process.execPath, worker, launchId],
        env: {
          HOME: paths.home,
          REX_PACK_REXLING_SCRIPTED_CLAUDE: env.REX_PACK_REXLING_SCRIPTED_CLAUDE ?? null,
          REX_PACK_REXLING_SCRIPTED_AGY: env.REX_PACK_REXLING_SCRIPTED_AGY ?? null,
          REX_PACK_REXLING_SCRIPTED_PI: env.REX_PACK_REXLING_SCRIPTED_PI ?? null,
          REX_PACK_REXLING_FAKE_CLAUDE_CLI: env.REX_PACK_REXLING_FAKE_CLAUDE_CLI ?? null,
          REX_PACK_REXLING_FAKE_ACP_CLI: env.REX_PACK_REXLING_FAKE_ACP_CLI ?? null,
          REX_PACK_REXLING_FAKE_PI_CLI: env.REX_PACK_REXLING_FAKE_PI_CLI ?? null,
          REX_PACK_REXLING_DEV_CLAUDE_SMOKE: env.REX_PACK_REXLING_DEV_CLAUDE_SMOKE ?? null,
          REX_PACK_REXLING_DEV_CLAUDE_BIN: env.REX_PACK_REXLING_DEV_CLAUDE_BIN ?? null,
          REX_PACK_REXLING_DEV_CLAUDE_PROJECT: env.REX_PACK_REXLING_DEV_CLAUDE_PROJECT ?? null,
          REX_PACK_REXLING_DEV_CLAUDE_TEST_HOME: env.REX_PACK_REXLING_DEV_CLAUDE_TEST_HOME ?? null,
          REX_PACK_REXLING_DEV_PI_SMOKE: env.REX_PACK_REXLING_DEV_PI_SMOKE ?? null,
          REX_PACK_REXLING_DEV_PI_BIN: env.REX_PACK_REXLING_DEV_PI_BIN ?? null,
          REX_PACK_REXLING_DEV_PI_PROJECT: env.REX_PACK_REXLING_DEV_PI_PROJECT ?? null,
          REX_PACK_REXLING_DEV_PI_TEST_HOME: env.REX_PACK_REXLING_DEV_PI_TEST_HOME ?? null,
          REX_PACK_REXLING_DEV_AGY_SMOKE: env.REX_PACK_REXLING_DEV_AGY_SMOKE ?? null,
          REX_PACK_REXLING_DEV_AGY_BIN: env.REX_PACK_REXLING_DEV_AGY_BIN ?? null,
          REX_PACK_REXLING_DEV_AGY_PROJECT: env.REX_PACK_REXLING_DEV_AGY_PROJECT ?? null,
          REX_PACK_REXLING_DEV_AGY_TEST_HOME: env.REX_PACK_REXLING_DEV_AGY_TEST_HOME ?? null,
          REX_PACK_REXLING_DEFAULT_PROJECT: env.REX_PACK_REXLING_DEFAULT_PROJECT ?? null,
          REX_PACK_REXLING_PROD_BIN_DIR: isolatedHome(paths.home) ? (env.REX_PACK_REXLING_PROD_BIN_DIR ?? null) : null,
          REX_PACK_REXLING_TEST_SOCKET: env.REX_PACK_REXLING_TEST_SOCKET ?? null,
          REX_PACK_REXLING_SCRIPTED_FIXTURE: env.REX_PACK_REXLING_SCRIPTED_FIXTURE ?? null,
          REX_PACK_STATE_DIR: paths.base,
          NODE_OPTIONS: null,
          NODE_PATH: null,
          REX_PACK_MCP_TOKEN: null,
          ANTHROPIC_API_KEY: null,
          CLAUDE_CODE_OAUTH_TOKEN: null,
        },
      },
    },
  };
}

function rexRequester(paths: RexlingPaths, env: NodeJS.ProcessEnv, production: boolean) {
  const socket = isolatedSocket(paths.home, env.REX_PACK_REXLING_TEST_SOCKET);
  if (!production && !socket) return null;
  const rexBin = socket
    ? resolveCommand("rex", paths.home, searchPath(env.PATH).filter(isAbsolute))
    : trustedRexBinary(paths.home);
  const original = socket ? privateEntry(socket, "socket") : null;
  if (!rexBin || (socket && !original)) return null;
  const endpoint = socket ? pathToFileURL(socket).href.replace(/^file:/, "unix:") : null;
  return async (args: string[], input?: string) => {
    if (socket && original) {
      const current = privateEntry(socket, "socket");
      if (current?.dev !== original.dev || current.ino !== original.ino) throw new Error("Rex socket changed.");
    }
    const serverArgs = endpoint ? ["--server", endpoint] : [];
    const response = await run([...serverArgs, "--autostart=false", ...args], input, {
      rexBin,
      timeoutMs: 4000,
      env: {
        HOME: paths.home,
        PATH: socket ? (env.PATH ?? "/usr/bin:/bin") : "/usr/bin:/bin",
        ...(socket ? { REX_SOCKET: socket } : {}),
      },
    });
    if (response.code !== 0) throw new Error("Rex unavailable.");
    return JSON.parse(response.stdout) as unknown;
  };
}

export function scriptedLauncher(paths: RexlingPaths, env: NodeJS.ProcessEnv): Launcher | null {
  const routes = readerRoutes(env, paths);
  if (!routes.claude && !routes.agy && !routes.pi) return null;
  const request = rexRequester(paths, env, routes.production);
  if (!request) return null;
  const query: Query = (...args) => request(args);
  const call = (method: string, params: object) => request(["api", "call", method, "-"], JSON.stringify(params));
  async function windows(session_id: string) {
    const current = view.parse(await call("session.view", { session_id }));
    if (current.session_id !== session_id) throw new Error("Unexpected Rex session.");
    return current;
  }
  return {
    async prepare(p) {
      await inspect(query, p.kind === "new_pane");
      if (p.kind === "new_session") {
        if (p.label && [...p.label].length > 128) return null;
        return async (id) => {
          const created = createReply.parse(
            await call("session.create", {
              label: p.label ?? "Rexling",
              idempotency_key: id,
              initial_windows: [{ layout: layout(paths, id, env) }],
            }),
          );
          const [
            {
              window_id,
              block_ids: [blockId],
            },
          ] = created.initial_windows;
          const live = await windows(created.session_id);
          if (!live.windows.some((w) => w.window_id === window_id && member(w, blockId)))
            throw new Error("Missing worker pane.");
          return { sessionId: created.session_id, blockId };
        };
      }
      const { sessionId, windowId, splitFrom } = p;
      const live = await windows(sessionId);
      const target = live.windows.find((w) =>
        splitFrom ? member(w, splitFrom) : w.window_id === (windowId ?? live.active_window_id),
      );
      const anchor = splitFrom ?? target?.focused_block_id;
      if (!target || !anchor || (windowId && windowId !== target.window_id) || !member(target, anchor)) return null;
      return async (id) => {
        const reply = splitReply.parse(
          await call("session.new_split", {
            session_id: sessionId,
            anchor_id: anchor,
            direction: "horizontal",
            side: "after",
            idempotency_key: id,
            layout: layout(paths, id, env),
          }),
        );
        const [blockId] = reply.block_ids;
        if (reply.anchor_id !== anchor || blockId === anchor) throw new Error("Unexpected split.");
        const placed = await windows(sessionId);
        if (!placed.windows.some((w) => w.window_id === target.window_id && member(w, blockId)))
          throw new Error("Unexpected window.");
        return { sessionId, blockId };
      };
    },
    async verify({ sessionId, blockId }, pid) {
      const host = await inspect(query, false);
      const live = await windows(sessionId);
      const block = live.windows.map((w) => member(w, blockId)).find(Boolean);
      if (block?.flavor !== shell || block.host_id !== host) return null;
      const info = z
        .object({ child })
        .parse(await call(terminal, { session_id: sessionId, block_id: blockId, args: {} })).child;
      if (
        info.pid !== pid ||
        info.user_id !== process.getuid?.() ||
        (info.path && info.path !== process.execPath) ||
        (info.script && info.script !== worker)
      )
        return null;
      return processInfo(pid)?.startedAt ?? null;
    },
  };
}
