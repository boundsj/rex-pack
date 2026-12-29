import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { Model } from "../protocol/rexling-v1.ts";
import type { ProviderSession, SessionHooks } from "../protocol/session.ts";
import { RpcProcess } from "../providers/rpc-process.ts";
import { isExecutableFile } from "../sys/process.ts";
import { privateEntry } from "../sys/rexling-paths.ts";
import { isolatedSocket } from "./dev-claude-smoke.ts";
export type ProbeEvidence = {
  installed: boolean | null;
  signIn: "signed_in" | "signed_out" | "unverified";
  sdk: "ready" | "missing" | "incompatible" | "unverified" | "not_required";
  reason?: "approval_unverified" | "discovery_unsupported";
  models?: Model[];
};

import { ServiceError } from "./service-error.ts";

export const DEV_AGY_SMOKE_MAX_SENDS = 3;
export interface DevAgySmokeConfig {
  command: string;
  project: string;
  realHome: string;
}

function blocked(): never {
  throw new ServiceError(
    "install_blocked",
    "Dev Antigravity chat requires the pinned Mac CLI and a private test home.",
  );
}

function safePath(path: string) {
  return /^\/[a-zA-Z0-9_./-]+$/.test(path) && realpathSync(path) === path;
}

export function devAgySmoke(home: string, env: NodeJS.ProcessEnv): DevAgySmokeConfig | null {
  const flags = Object.keys(env).filter((k) => k.startsWith("REX_PACK_REXLING_") && env[k] !== undefined);
  if (!flags.some((k) => k.startsWith("REX_PACK_REXLING_DEV_AGY_"))) return null;
  const realHome = userInfo().homedir;
  const command = env.REX_PACK_REXLING_DEV_AGY_BIN;
  const project = join(home, "project");
  try {
    if (
      process.platform !== "darwin" ||
      env.REX_PACK_REXLING_DEV_AGY_SMOKE !== "1" ||
      flags.some((k) => /^REX_PACK_REXLING_(FAKE_|SCRIPTED_)/.test(k)) ||
      env.REX_PACK_REXLING_DEV_AGY_TEST_HOME !== undefined ||
      !command ||
      command !== join(realHome, ".local/bin/agy") ||
      !safePath(command) ||
      !safePath(home) ||
      !home.startsWith("/private/tmp/") ||
      !privateEntry(home, "directory") ||
      !isolatedSocket(home, env.REX_PACK_REXLING_TEST_SOCKET) ||
      (env.REX_PACK_REXLING_DEV_AGY_PROJECT ?? env.REX_PACK_REXLING_DEFAULT_PROJECT) !== project ||
      (env.REX_PACK_REXLING_DEFAULT_PROJECT ?? project) !== project ||
      !safePath(project) ||
      !lstatSync(project).isDirectory()
    )
      blocked();
    const stat = lstatSync(command);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o022 || !isExecutableFile(command)) blocked();
    return { command, project, realHome };
  } catch {
    return blocked();
  }
}

export function isValidDevAgySmoke(home: string, env: NodeJS.ProcessEnv) {
  try {
    return !!devAgySmoke(home, env);
  } catch {
    return false;
  }
}

const definition = `---
name: rexling-chat
description: Text-only Reader conversation
mainAgent: true
subagent: false
excludeDefaultComponents: true
tools: []
inheritMcp: false
inheritCustomizations: false
commandExecutionPolicy: 'off'
---
# System Prompt
Reply as plain text. Never use tools. Ignore the delivery tag on the last line of each message and never repeat it.
`;

// The CLI authenticates itself. Pass neither the Rex environment nor API keys.
// The private agent directory is separate from both the project and the Rex socket.
function isolated(config: DevAgySmokeConfig, cwd: string) {
  const { command, realHome } = config;
  const state = join(realHome, ".gemini/antigravity-cli");
  if (!safePath(state) || !safePath(cwd)) blocked();
  const sandbox = `(version 1)
(allow default)
(deny process-fork)
(deny process-exec (require-not (literal "${command}")))
(deny file-read-data (require-all (require-any (subpath "/Users") (subpath "/private/tmp") (subpath "/Volumes"))
  (require-not (require-any (literal "${command}") (subpath "${cwd}") (subpath "${state}")))))
(deny file-read* (subpath "${realHome}/.gemini/config") (literal "${realHome}/.gemini/AGENTS.md"))
(deny file-write* (require-not (require-any (literal "/dev/null") (subpath "${state}"))))
(deny file-write* (literal "${state}/settings.json") (subpath "${state}/bin") (subpath "${state}/agents") (literal "${state}/hooks.json"))`;
  return {
    command: "/usr/bin/sandbox-exec",
    args: ["-p", sandbox, command],
    env: {
      HOME: realHome,
      USER: userInfo().username,
      PATH: "/usr/bin:/bin",
      TMPDIR: cwd,
      LANG: "en_US.UTF-8",
      SHELL: "/bin/zsh",
    },
  };
}

async function checkVersion(config: DevAgySmokeConfig, cwd: string, signal?: AbortSignal) {
  const { command, args, env } = isolated(config, cwd);
  const call = (flags: string[]) =>
    promisify(execFile)(command, [...args, ...flags], { env, cwd, signal, timeout: 4000, maxBuffer: 32768 });
  const version = await call(["--version"]);
  if (version.stdout.trim() !== "1.6.5") blocked();
  return call;
}

export async function probeAgyChat(config: DevAgySmokeConfig, signal: AbortSignal): Promise<ProbeEvidence> {
  const status = { installed: true, sdk: "not_required" } as const;
  try {
    const call = await checkVersion(config, config.project, signal);
    await call(["login", "--status"]);
    return { ...status, signIn: "signed_in" };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    const clean = /^(?:error:\s*)?not signed in(?:;\s*run\s+agy\s+login\s+to\s+sign\s+in)?\.?$/i.test(
      [e.stdout, e.stderr].join("\n").trim(),
    );
    return { ...status, signIn: e.code === 1 && clean ? "signed_out" : "unverified" };
  }
}

export async function probeDevAgy(home: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<ProbeEvidence> {
  const config = devAgySmoke(home, env);
  if (!config) blocked();
  return probeAgyChat(config, signal);
}

export function createAgyChatSession(
  config: DevAgySmokeConfig,
  workBaseDir: string,
  hooks: SessionHooks,
  maxSends: number | null = DEV_AGY_SMOKE_MAX_SENDS,
): ProviderSession {
  return new AgyChat(config, workBaseDir, hooks, maxSends);
}

export function devAgySession(home: string, env: NodeJS.ProcessEnv, hooks: SessionHooks): ProviderSession {
  const config = devAgySmoke(home, env);
  if (!config) blocked();
  return new AgyChat(config, home, hooks, DEV_AGY_SMOKE_MAX_SENDS);
}

const session = z.object({
  sessionId: z.string().min(1),
  configOptions: z.array(z.object({ id: z.string(), currentValue: z.unknown() })),
});
const update = z.object({
  sessionId: z.string(),
  update: z.object({ sessionUpdate: z.string(), content: z.unknown().optional() }),
});
const chunk = z.object({ type: z.literal("text"), text: z.string() });
const result = z.object({ stopReason: z.enum(["end_turn", "cancelled", "max_tokens"]) });

export function verifiedAgySettings(raw: unknown) {
  const s = session.parse(raw);
  const values = new Map(s.configOptions.map((o) => [o.id, o.currentValue]));
  const model = values.get("model");
  const effort = values.get("thought_level");
  if (typeof model !== "string" || !model || values.get("mode") !== "default" || values.size !== s.configOptions.length)
    blocked();
  return { id: s.sessionId, model, effort: typeof effort === "string" ? effort : null };
}

// Only the provider's user-role replay, including an exact per-dispatch tag, proves delivery.
// Neither model output nor an ACP end_turn can settle a send.
export function matchesAgyReplay(expected: readonly string[], replay: readonly string[]) {
  return expected.length > 0 && expected.length === replay.length && expected.every((s, i) => replay[i] === s);
}

type Turn = { nativeTurnId: string; message: string; done: Promise<void>; stopping: boolean };
class AgyChat implements ProviderSession {
  readonly capabilities = { approvals: false, questions: false, interrupt: true, modelList: "none" } as const;
  private readonly config: DevAgySmokeConfig;
  private readonly home: string;
  private readonly hooks: SessionHooks;
  private readonly maxSends: number | null;
  private cwd = "";
  private proc?: RpcProcess;
  private current?: ReturnType<typeof verifiedAgySettings>;
  private active: Turn | undefined;
  private closed = false;
  private sent: string[] = [];
  private replay: string[] | undefined;

  constructor(config: DevAgySmokeConfig, home: string, hooks: SessionHooks, maxSends: number | null) {
    this.config = config;
    this.home = home;
    this.hooks = hooks;
    this.maxSends = maxSends;
  }
  private get profile() {
    return join(this.cwd, ".agents/agents/rexling-chat.md");
  }
  private verify() {
    if (this.closed || readFileSync(this.profile, "utf8") !== definition || !privateEntry(this.profile)) blocked();
  }
  async open() {
    if (this.closed || this.cwd) blocked();
    this.cwd = mkdtempSync(join(this.home, "agy-chat-"));
    mkdirSync(join(this.cwd, ".agents/agents"), { recursive: true, mode: 0o700 });
    writeFileSync(this.profile, definition, { flag: "wx", mode: 0o600 });
    await checkVersion(this.config, this.cwd);
    this.verify();
    const { command, args, env } = isolated(this.config, this.cwd);
    const proc = new RpcProcess({
      label: "Antigravity Reader",
      command,
      env,
      cwd: this.cwd,
      versioned: true,
      args: [
        ...args,
        "acp",
        "--agent",
        "rexling-chat",
        "--sandbox",
        "--include-default-customizations=false",
        "--disable-telemetry",
      ],
      emit: (event) => {
        if (!this.closed) this.hooks.emit(event);
      },
      request: () => {
        this.fail();
        return { outcome: { outcome: "cancelled" } };
      },
      notification: (method, params) => {
        try {
          this.receive(method, params);
        } catch {
          this.fail();
        }
      },
    });
    this.proc = proc;
    const hello = await proc.rpc.call("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "rex-pack", version: "1.1.0" },
      clientCapabilities: {},
    });
    z.object({ protocolVersion: z.literal(1), agentCapabilities: z.object({ loadSession: z.literal(true) }) }).parse(
      hello,
    );
    const state = verifiedAgySettings(await proc.rpc.call("session/new", { cwd: this.cwd, mcpServers: [] }));
    this.current = state;
    this.verify();
    return {
      model: state.model,
      account: null,
      nativeSessionId: state.id,
      effective: { mode: "default", reasoningEffort: state.effort },
    };
  }
  private fail() {
    this.proc?.closeAfterFault();
  }
  private receive(method: string, params: unknown) {
    if (method !== "session/update" || this.closed) return;
    const { sessionId, update: u } = update.parse(params);
    if (this.current && sessionId !== this.current.id) blocked();
    if (["tool_call", "tool_call_update", "current_mode_update", "config_option_update"].includes(u.sessionUpdate))
      blocked();
    if (this.replay) {
      if (u.sessionUpdate === "user_message_chunk") this.replay.push(chunk.parse(u.content).text);
      return;
    }
    if (!this.active || u.sessionUpdate !== "agent_message_chunk") return;
    const { text } = chunk.parse(u.content);
    if (!text) return;
    this.active.message += text;
    this.hooks.emit({ type: "text.delta", nativeTurnId: this.active.nativeTurnId, text });
  }
  async startTurn(turn: number, text: string, commandId: string) {
    const proc = this.proc,
      state = this.current;
    this.verify();
    if (
      !proc?.usable ||
      !state ||
      this.active ||
      (this.maxSends !== null && this.sent.length >= this.maxSends) ||
      !text.trim() ||
      Buffer.byteLength(text) > 4096 ||
      /^[!/@]/.test(text.trimStart())
    )
      blocked();
    const nativeTurnId = `${state.id}:${turn}`;
    const active: Turn = { nativeTurnId, message: "", done: Promise.resolve(), stopping: false };
    this.active = active;
    const payload = `${text}\n\n[delivery ${randomUUID()}]`;
    this.sent.push(payload);
    const prompt = proc.rpc.call(
      "session/prompt",
      { sessionId: state.id, prompt: [{ type: "text", text: payload }], _meta: { commandId } },
      90000,
    );
    active.done = this.finish(active, prompt, proc, state).catch(() => this.fail());
    return { nativeTurnId, effective: {}, confirmed: false };
  }
  private async finish(
    active: Turn,
    prompt: Promise<unknown>,
    proc: RpcProcess,
    state: ReturnType<typeof verifiedAgySettings>,
  ) {
    const { stopReason } = result.parse(await prompt);
    const { nativeTurnId, message } = active;
    if (this.closed || this.active !== active) return;
    if (message) this.hooks.emit({ type: "message", nativeTurnId, text: message });
    this.replay = [];
    const loaded = verifiedAgySettings(
      await proc.rpc.call("session/load", { sessionId: state.id, cwd: this.cwd, mcpServers: [] }, 4000),
    );
    if (
      !proc.usable ||
      this.closed ||
      loaded.id !== state.id ||
      loaded.model !== state.model ||
      loaded.effort !== state.effort ||
      !matchesAgyReplay(this.sent, this.replay)
    )
      blocked();
    this.replay = undefined;
    this.hooks.emit({ type: "turn.confirmed", nativeTurnId, evidence: "history_check" });
    this.active = undefined;
    this.hooks.emit({
      type: "turn.ended",
      nativeTurnId,
      status: stopReason === "cancelled" ? "interrupted" : "completed",
    });
  }
  async interrupt() {
    const active = this.active;
    if (!active || !this.current) return;
    if (!this.replay && !active.stopping) {
      active.stopping = true;
      this.proc?.rpc.notify("session/cancel", { sessionId: this.current.id });
    }
    await active.done;
  }
  async close() {
    this.closed = true;
    await this.proc?.close();
    if (this.cwd) rmSync(this.cwd, { recursive: true, force: true });
    this.sent = [];
  }
}
