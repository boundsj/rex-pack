// An executable fake `claude` CLI that speaks the Claude Agent SDK stream-json wire protocol, so
// spawnClaude() and the real SDK query() can run against a real child process. Run directly, this
// file is the CLI; imported, fakeClaudeCli() installs a wrapper and returns handles for a test.
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

export interface FakeClaudeTool {
  title?: string;
  name: string;
  /** String values may hold `{report}`: the first `/.../result.md` path any prompt so far named. */
  input: Record<string, unknown>;
  /** Simulate an allow rule that skips can_use_tool unless a PreToolUse hook forces ask or deny. */
  allowRuleBypass?: boolean;
}

export interface FakeClaudeTurn {
  resultSpeed?: "on" | "off" | "cooldown";
  stream?: string;
  /** Assistant text for this turn. Default: `ok: <prompt>`. */
  text?: string;
  /** Ask the SDK for permission first; an allowed Write/Edit with a file_path really writes it. */
  tool?: FakeClaudeTool;
  /** Fire a ConfigChange hook mid-turn before running the tool. */
  configChange?: "user_settings" | "project_settings" | "local_settings" | "policy_settings" | "skills";
  /** Skip emitting system/init before running the tool to test pre-init tool gating. */
  omitInit?: boolean;
  /** End the turn as an error result with this message. */
  error?: string;
  /** With `error`: the API status the result reports, such as 429 for a usage limit. */
  errorStatus?: number;
  /** First echo the prompt's ID in a stream event, as a streaming reply does, which confirms receipt. */
  echo?: boolean;
  /** Wait this long before answering, so a test can steer or interrupt mid-turn. */
  delayMs?: number;
  /** Hold this turn in progress until the next `user` message arrives (or this bounded timeout elapses). */
  waitForNextUserMs?: number;
  /** Exit the process with this code instead of answering. */
  exitCode?: number;
  /** End the turn as SDK 0.3.337+ does when auto mode refused a call because its safety check could not run. */
  autoModeUnchecked?: "no_check_in_session" | "no_verdict" | "nobody_to_ask";
}

export interface FakeClaudeScript {
  sessionId?: string;
  model?: string;
  turns?: FakeClaudeTurn[];
  /** The `claude auth status --json` reply. */
  authStatus?: Record<string, unknown>;
  /** The `get_settings` control reply. */
  settings?: { effective: Record<string, unknown>; sources: unknown[] };
  /** Return an error for `get_settings` to test unverified-settings refusal. */
  failGetSettings?: boolean;
  /** Reported permissionMode on initialize reply (omitted when undefined). */
  initializePermissionMode?: unknown;
  /** Reported permissionMode on system/init frame (defaults to "default"; set omitInitPermissionMode to omit). */
  initPermissionMode?: unknown;
  /** Omit permissionMode on system/init to test fail-closed handling. */
  omitInitPermissionMode?: boolean;
  /** Reported in the initialize reply, and on each result frame when set. */
  fastModeState?: "on" | "off" | "cooldown";
  /** The account reported in the initialize reply. Default: a firstParty max plan. */
  account?: Record<string, unknown>;
  /** The `get_usage` control reply, for `rex-pack usage` reads. Default: an empty reply. */
  usage?: Record<string, unknown>;
  version?: string;
}

export interface FakeClaudeLaunch {
  args: string[];
  cwd: string;
  pid: number;
  /** Names (never values) of ANTHROPIC_*, CLAUDE*, and REX_* variables the process saw. */
  env: string[];
}

export const PLAN_AUTH_STATUS = {
  loggedIn: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  subscriptionType: "max",
};

const HELPER = fileURLToPath(import.meta.url);
type Frame = Record<string, unknown>;

export function fakeClaudeCli(t: TestContext, script: FakeClaudeScript = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-fake-claude-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const path = join(bin, "claude");
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  writeFileSync(
    path,
    `#!/bin/sh\nFAKE_CLAUDE_DIR=${quote(dir)} exec ${quote(process.execPath)} --experimental-strip-types --no-warnings ${quote(HELPER)} "$@"\n`,
    { mode: 0o755 },
  );
  const setScript = (next: FakeClaudeScript) => writeFileSync(join(dir, "script.json"), JSON.stringify(next));
  setScript(script);
  const lines = <T = Frame>(name: string): T[] => {
    try {
      return readFileSync(join(dir, name), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  return {
    dir,
    bin,
    path,
    setScript,
    /** Every frame the SDK wrote to the CLI's stdin, in order. */
    received: () => lines("received.jsonl"),
    /** One record per process start: argv, cwd, pid, and credential-relevant variable names. */
    launches: () => lines<FakeClaudeLaunch>("launches.jsonl"),
    /** Permission decisions the SDK returned for scripted tool calls. */
    decisions: () => lines("decisions.jsonl"),
  };
}

function cli(dir: string): void {
  const script = JSON.parse(readFileSync(join(dir, "script.json"), "utf8")) as FakeClaudeScript;
  const args = process.argv.slice(2);
  const log = (name: string, value: unknown) => appendFileSync(join(dir, name), `${JSON.stringify(value)}\n`);
  log("launches.jsonl", {
    args,
    cwd: process.cwd(),
    pid: process.pid,
    env: Object.keys(process.env)
      .filter((k) => /^(ANTHROPIC_|CLAUDE|REX_)/.test(k))
      .sort(),
  });
  if (args.join(" ") === "--version") {
    process.stdout.write(`${script.version ?? "2.1.0"} (Claude Code)\n`);
    return;
  }
  if (args.join(" ") === "auth status --json") {
    process.stdout.write(`${JSON.stringify(script.authStatus ?? PLAN_AUTH_STATUS)}\n`);
    return;
  }
  if (!args.includes("--input-format")) {
    process.stderr.write(`fake claude: unsupported arguments: ${args.join(" ")}\n`);
    process.exitCode = 2;
    return;
  }
  // The SDK passes some flags as `--flag=value`, others as two arguments.
  const flag = (name: string) => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
  };
  const sessionId = flag("--resume") ?? script.sessionId ?? flag("--session-id") ?? crypto.randomUUID();
  const modelAt = args.indexOf("--model");
  const model = (modelAt >= 0 ? args[modelAt + 1] : undefined) ?? script.model ?? "claude-fake-1";
  const send = (frame: Frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
  const pending = new Map<string, (response: Frame) => void>();
  const prompts: Frame[] = [];
  let wake: (() => void) | null = null;
  let interrupted = false;
  let cutDelay: (() => void) | null = null;
  let releaseNextUser: (() => void) | null = null;
  let turnIndex = 0;
  let requestSeq = 0;
  let reportPath = "";
  let preToolUseHookId: string | undefined;
  let configChangeHookId: string | undefined;

  const currentScript = (): FakeClaudeScript => {
    try {
      return JSON.parse(readFileSync(join(dir, "script.json"), "utf8")) as FakeClaudeScript;
    } catch {
      return script;
    }
  };

  const reply = (requestId: unknown, response: Frame = {}) =>
    send({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
  const ask = (request: Frame) =>
    new Promise<Frame>((resolve) => {
      const id = `fake-${++requestSeq}`;
      pending.set(id, resolve);
      send({ type: "control_request", request_id: id, request });
    });

  const control = (frame: Frame) => {
    const request = (frame.request ?? {}) as Frame;
    switch (request.subtype) {
      case "initialize": {
        const hooks = request.hooks as Record<string, Array<{ hookCallbackIds?: string[] }>> | undefined;
        preToolUseHookId = hooks?.PreToolUse?.[0]?.hookCallbackIds?.[0];
        configChangeHookId = hooks?.ConfigChange?.[0]?.hookCallbackIds?.[0];
        reply(frame.request_id, {
          commands: [],
          output_style: "default",
          ...(request.settings ? { settings_applied: true } : {}),
          ...("initializePermissionMode" in script ? { permissionMode: script.initializePermissionMode } : {}),
          available_output_styles: ["default"],
          models: [{ value: model, displayName: model, description: "fake", supportsFastMode: true }],
          account: script.account ?? { subscriptionType: "max", apiProvider: "firstParty" },
          fast_mode_state: script.fastModeState ?? "off",
        });
        break;
      }
      case "get_settings":
        if (currentScript().failGetSettings) {
          send({
            type: "control_response",
            response: { subtype: "error", request_id: frame.request_id, error: "get_settings unavailable" },
          });
        } else {
          reply(frame.request_id, currentScript().settings ?? { effective: {}, sources: [] });
        }
        break;
      case "get_usage":
        reply(frame.request_id, script.usage ?? {});
        break;
      case "interrupt":
        interrupted = true;
        cutDelay?.();
        reply(frame.request_id);
        break;
      default:
        reply(frame.request_id);
        break;
    }
  };

  const promptText = (frame: Frame): string => {
    const content = (frame.message as { content?: unknown } | undefined)?.content;
    if (typeof content === "string") return content;
    return Array.isArray(content)
      ? content.map((part: { text?: unknown }) => (typeof part.text === "string" ? part.text : "")).join("")
      : "";
  };

  const runTool = async (scripted: FakeClaudeTool): Promise<boolean> => {
    const fill = (value: unknown) => (typeof value === "string" ? value.replaceAll("{report}", reportPath) : value);
    const input = Object.fromEntries(Object.entries(scripted.input).map(([key, value]) => [key, fill(value)]));
    const tool = { ...scripted, input };
    const toolUseId = `toolu_fake_${turnIndex}`;
    if (tool.title)
      send({
        type: "assistant",
        session_id: sessionId,
        parent_tool_use_id: null,
        uuid: crypto.randomUUID(),
        message: {
          id: "tool",
          role: "assistant",
          model,
          content: [{ type: "tool_use", id: toolUseId, name: tool.name, input: tool.input }],
        },
      });
    let forceAsk = false;
    if (preToolUseHookId) {
      const hookResult = await ask({
        subtype: "hook_callback",
        callback_id: preToolUseHookId,
        input: {
          hook_event_name: "PreToolUse",
          session_id: sessionId,
          transcript_path: "",
          cwd: process.cwd(),
          tool_name: tool.name,
          tool_input: tool.input,
          tool_use_id: toolUseId,
        },
        tool_use_id: toolUseId,
      });
      const hookOut = (hookResult.response as Frame | undefined)?.hookSpecificOutput as Frame | undefined;
      if (hookOut?.permissionDecision === "deny") {
        log("decisions.jsonl", { tool: tool.name, hookDecision: "deny" });
        return false;
      }
      if (hookOut?.permissionDecision === "ask") forceAsk = true;
    }
    let allowed = false;
    if (tool.allowRuleBypass && !forceAsk) {
      allowed = true;
      log("decisions.jsonl", { tool: tool.name, bypassed: true });
    } else {
      const decision = await ask({
        title: tool.title,
        subtype: "can_use_tool",
        tool_name: tool.name,
        input: tool.input,
        tool_use_id: toolUseId,
        permission_suggestions: [],
      });
      log("decisions.jsonl", { tool: tool.name, decision });
      allowed = (decision.response as Frame | undefined)?.behavior === "allow";
    }
    if (tool.title)
      send({
        type: "user",
        session_id: sessionId,
        parent_tool_use_id: null,
        uuid: crypto.randomUUID(),
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: !allowed, content: "done" }],
        },
      });
    const file = tool.input.file_path;
    const home = process.env.HOME;
    const writable =
      Boolean(process.env.FAKE_CLAUDE_DIR) ||
      (typeof home === "string" && typeof file === "string" && file.startsWith(`${home}/`));
    if (writable && allowed && /^(Write|Edit)$/.test(tool.name) && typeof file === "string") {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, String(tool.input.content ?? ""));
    }
    return allowed;
  };

  const turn = async (frame: Frame) => {
    const scripted = script.turns?.[turnIndex] ?? {};
    turnIndex++;
    reportPath ||= /\/\S*\/result\.md/.exec(promptText(frame))?.[0] ?? "";
    interrupted = false;
    const started = Date.now();
    if (!scripted.omitInit) {
      const live = currentScript();
      send({
        type: "system",
        subtype: "init",
        session_id: sessionId,
        model,
        cwd: process.cwd(),
        tools: "initTools" in live ? live.initTools : [],
        mcp_servers: "initMcpServers" in live ? live.initMcpServers : [],
        plugins: "initPlugins" in live ? live.initPlugins : [],
        skills: "initSkills" in live ? live.initSkills : [],
        agents: "initAgents" in live ? live.initAgents : [],
        ...(live.omitInitPermissionMode
          ? {}
          : { permissionMode: "initPermissionMode" in live ? live.initPermissionMode : "default" }),
        uuid: crypto.randomUUID(),
      });
    }
    if (scripted.exitCode !== undefined) process.exit(scripted.exitCode);
    if (scripted.echo) {
      const event = {
        type: "message_start",
        message: { id: `msg_${turnIndex}`, role: "assistant", model, content: [] },
      };
      send({
        type: "stream_event",
        event,
        parent_tool_use_id: null,
        user_message_uuid: frame.uuid,
        uuid: crypto.randomUUID(),
        session_id: sessionId,
      });
    }
    if (scripted.stream) {
      const text = scripted.stream;
      send({
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
        parent_tool_use_id: null,
        user_message_uuid: frame.uuid,
        uuid: crypto.randomUUID(),
        session_id: sessionId,
      });
      send({
        type: "assistant",
        session_id: sessionId,
        parent_tool_use_id: null,
        uuid: crypto.randomUUID(),
        message: { id: "stream", role: "assistant", model, content: [{ type: "text", text }] },
      });
    }
    if (scripted.delayMs) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, scripted.delayMs);
        cutDelay = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      cutDelay = null;
    }
    if (scripted.waitForNextUserMs && !interrupted && prompts.length === 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, scripted.waitForNextUserMs);
        const release = () => {
          clearTimeout(timer);
          resolve();
        };
        cutDelay = release;
        releaseNextUser = release;
      });
      cutDelay = null;
      releaseNextUser = null;
    }
    if (!interrupted && scripted.configChange && configChangeHookId) {
      const hookResult = await ask({
        subtype: "hook_callback",
        callback_id: configChangeHookId,
        input: {
          hook_event_name: "ConfigChange",
          session_id: sessionId,
          transcript_path: "",
          cwd: process.cwd(),
          source: scripted.configChange,
        },
      });
      if ((hookResult.response as Frame | undefined)?.continue === false) interrupted = true;
    }
    if (!interrupted && scripted.tool) await runTool(scripted.tool);
    const text = scripted.text ?? `ok: ${promptText(frame)}`;
    if (!interrupted && !scripted.error) {
      send({
        type: "assistant",
        session_id: sessionId,
        parent_tool_use_id: null,
        uuid: crypto.randomUUID(),
        message: { id: `msg_${turnIndex}`, role: "assistant", model, content: [{ type: "text", text }] },
      });
    }
    const unchecked = interrupted ? undefined : scripted.autoModeUnchecked;
    const failed = interrupted || scripted.error !== undefined || unchecked !== undefined;
    const denial = { tool_name: "Bash", tool_use_id: `toolu_${turnIndex}`, tool_input: { command: "true" } };
    send({
      type: "result",
      subtype: interrupted ? "error_during_execution" : "success",
      is_error: failed,
      result: scripted.error ?? (interrupted ? "" : text),
      ...(interrupted ? { errors: [] } : {}),
      ...(unchecked ? { permission_denials: [{ ...denial, auto_mode_unchecked: unchecked }] } : {}),
      ...(scripted.errorStatus ? { api_error_status: scripted.errorStatus } : {}),
      ...(typeof frame.uuid === "string" ? { user_message_uuid: frame.uuid } : {}),
      session_id: sessionId,
      duration_ms: Date.now() - started,
      duration_api_ms: 0,
      num_turns: 1,
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
      ...(script.fastModeState ? { fast_mode_state: scripted.resultSpeed ?? script.fastModeState } : {}),
      uuid: crypto.randomUUID(),
    });
  };

  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    if (!line.trim()) return;
    const frame = JSON.parse(line) as Frame;
    log("received.jsonl", frame);
    if (frame.type === "control_request") control(frame);
    else if (frame.type === "control_response") {
      const response = frame.response as Frame;
      pending.get(String(response.request_id))?.(response);
      pending.delete(String(response.request_id));
    } else if (frame.type === "user") {
      prompts.push(frame);
      releaseNextUser?.();
      wake?.();
    }
  });
  input.on("close", () => {
    process.exit(0);
  });
  void (async () => {
    for (;;) {
      const next = prompts.shift();
      if (next) await turn(next);
      else await new Promise<void>((resolve) => (wake = resolve));
    }
  })();
}

if (import.meta.main) cli(process.env.FAKE_CLAUDE_DIR ?? join(process.env.HOME!, "reader-claude"));
