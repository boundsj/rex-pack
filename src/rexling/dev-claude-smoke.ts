import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type * as Sdk from "@anthropic-ai/claude-agent-sdk";
import { inside } from "../sys/fs.ts";
import { isExecutableFile, isShimPath } from "../sys/process.ts";
import { privateEntry } from "../sys/rexling-paths.ts";
import { ServiceError } from "./service-error.ts";

function sameFile(a: string, b: string) {
  const left = statSync(a, { bigint: true });
  const right = statSync(b, { bigint: true, throwIfNoEntry: false });
  return !!right && left.dev === right.dev && left.ino === right.ino;
}

export function isolatedHome(home: string, personalHome = userInfo().homedir) {
  if (!statSync(home).isDirectory() || !statSync(personalHome).isDirectory()) return false;
  let path = realpathSync(personalHome);
  while (true) {
    if (sameFile(home, path)) return false;
    const parent = dirname(path);
    if (parent === path) return true;
    path = parent;
  }
}

export function isolatedSocket(home: string, file: string | undefined, personalHome = userInfo().homedir) {
  if (!file || !isAbsolute(file)) return null;
  try {
    if (!isolatedHome(home, personalHome) || !privateEntry(file, "socket")) return null;
    const path = realpathSync(file);
    if (!inside(realpathSync(home), path)) return null;
    for (const relative of ["Library/Application Support/rex/server.sock", ".local/share/rex/server.sock"]) {
      if (sameFile(path, join(personalHome, relative))) return null;
    }
    return path;
  } catch {
    return null;
  }
}

export const DEV_SMOKE_MAX_TURNS = 3;
export const DEV_SMOKE_MAX_SENDS = 3;
export const DEV_SMOKE_MAX_BUDGET_USD = 0.25;
export const DEV_SMOKE_MIN_CLAUDE_CLI = "2.1.268";
export const DEV_SMOKE_TESTED_CLAUDE_CLI = "2.1.358";

export interface DevClaudeSmokeConfig {
  command: string;
  project: string;
  realHome: string;
}

const DENIED_CONTENTS = new Set(["denied-smoke", "denied-smoke\n"]);
const ALLOWED_CONTENTS = new Set(["allowed-smoke", "allowed-smoke\n"]);

function hasSmokeEnv(env: NodeJS.ProcessEnv) {
  return (
    env.REX_PACK_REXLING_DEV_CLAUDE_SMOKE !== undefined ||
    env.REX_PACK_REXLING_DEV_CLAUDE_BIN !== undefined ||
    env.REX_PACK_REXLING_DEV_CLAUDE_PROJECT !== undefined ||
    env.REX_PACK_REXLING_DEV_CLAUDE_TEST_HOME !== undefined
  );
}

function hasConflictingMode(env: NodeJS.ProcessEnv) {
  return (
    env.REX_PACK_REXLING_SCRIPTED_CLAUDE === "1" ||
    env.REX_PACK_REXLING_SCRIPTED_AGY === "1" ||
    env.REX_PACK_REXLING_SCRIPTED_PI === "1" ||
    env.REX_PACK_REXLING_FAKE_CLAUDE_CLI !== undefined ||
    env.REX_PACK_REXLING_FAKE_ACP_CLI !== undefined ||
    env.REX_PACK_REXLING_FAKE_PI_CLI !== undefined
  );
}

function pinnedExecutable(bin: string | undefined): string {
  if (!bin || !isAbsolute(bin)) throw new ServiceError("install_blocked", "Pin REX_PACK_REXLING_DEV_CLAUDE_BIN.");
  let real: string;
  let st: ReturnType<typeof statSync>;
  try {
    real = realpathSync(bin);
    st = statSync(real);
  } catch {
    throw new ServiceError("install_blocked", "Pinned Claude binary is missing.");
  }
  const uid = process.getuid?.();
  if (
    real !== bin ||
    !st.isFile() ||
    !isExecutableFile(bin) ||
    isShimPath(bin) ||
    (st.uid !== 0 && st.uid !== uid) ||
    (st.mode & 0o022) !== 0
  ) {
    throw new ServiceError("install_blocked", "Pinned Claude binary must be a canonical, non-writable executable.");
  }
  return bin;
}

function pinnedProject(home: string, env: NodeJS.ProcessEnv, personalHome: string): string {
  const explicit = env.REX_PACK_REXLING_DEV_CLAUDE_PROJECT;
  const fallback = env.REX_PACK_REXLING_DEFAULT_PROJECT;
  if (explicit && fallback && explicit !== fallback) {
    throw new ServiceError(
      "install_blocked",
      "REX_PACK_REXLING_DEV_CLAUDE_PROJECT and REX_PACK_REXLING_DEFAULT_PROJECT must match.",
    );
  }
  const project = explicit ?? fallback;
  if (!project || !isAbsolute(project))
    throw new ServiceError(
      "install_blocked",
      "Pin REX_PACK_REXLING_DEFAULT_PROJECT or REX_PACK_REXLING_DEV_CLAUDE_PROJECT.",
    );
  let realHome: string;
  let realProject: string;
  let st: ReturnType<typeof statSync>;
  try {
    realHome = realpathSync(home);
    realProject = realpathSync(project);
    st = statSync(realProject);
  } catch {
    throw new ServiceError("install_blocked", "Pinned Dev smoke project directory is missing.");
  }
  if (
    realProject !== project ||
    !st.isDirectory() ||
    realProject === realHome ||
    !inside(realHome, realProject) ||
    inside(realpathSync(personalHome), realProject)
  ) {
    throw new ServiceError(
      "install_blocked",
      "Dev smoke project must be a canonical subdirectory inside the disposable HOME.",
    );
  }
  return project;
}

function resolveRealHome(home: string, env: NodeJS.ProcessEnv, personalHome: string): string {
  const testHome = env.REX_PACK_REXLING_DEV_CLAUDE_TEST_HOME;
  if (testHome === undefined) return personalHome;
  if (!isAbsolute(testHome)) throw new ServiceError("install_blocked", "Invalid Dev smoke test home.");
  let realDisposable: string;
  let realTest: string;
  try {
    realDisposable = realpathSync(home);
    realTest = realpathSync(testHome);
  } catch {
    throw new ServiceError("install_blocked", "Dev smoke test home is missing.");
  }
  if (realTest !== testHome || !statSync(realTest).isDirectory() || !inside(realDisposable, realTest)) {
    throw new ServiceError("install_blocked", "Dev smoke test home must stay inside disposable HOME.");
  }
  return testHome;
}

// SAFETY: Explicit Mac-only Dev supervised personal Claude smoke opt-in. Never enables production
// routes, rejects conflicting scripted/fake modes, requires an isolated disposable HOME + private
// Rex socket, and pins both the native Claude binary and the disposable test project directory.
export function devClaudeSmoke(
  home: string,
  env: NodeJS.ProcessEnv,
  personalHome = userInfo().homedir,
): DevClaudeSmokeConfig | null {
  if (!hasSmokeEnv(env)) return null;
  if (env.REX_PACK_REXLING_DEV_CLAUDE_SMOKE !== "1") {
    throw new ServiceError("install_blocked", "Set REX_PACK_REXLING_DEV_CLAUDE_SMOKE=1 to enable Dev Claude smoke.");
  }
  if (hasConflictingMode(env)) {
    throw new ServiceError("install_blocked", "Dev Claude smoke cannot be combined with scripted or fake modes.");
  }
  if (!isolatedSocket(home, env.REX_PACK_REXLING_TEST_SOCKET, personalHome)) {
    throw new ServiceError("install_blocked", "Dev Claude smoke requires an isolated HOME and private Rex socket.");
  }
  return {
    command: pinnedExecutable(env.REX_PACK_REXLING_DEV_CLAUDE_BIN),
    project: pinnedProject(home, env, personalHome),
    realHome: resolveRealHome(home, env, personalHome),
  };
}

export function isValidDevClaudeSmoke(home: string, env: NodeJS.ProcessEnv): boolean {
  try {
    return devClaudeSmoke(home, env) !== null;
  } catch {
    return false;
  }
}

export function devSmokeEnv(realHome: string, disposableHome: string, osUser = userInfo().username): NodeJS.ProcessEnv {
  const tmp = join(disposableHome, "tmp");
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  return {
    HOME: realHome,
    USER: osUser,
    PATH: "/usr/bin:/bin",
    TMPDIR: tmp,
    GIT_CONFIG_GLOBAL: "/dev/null",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  };
}

export function devSmokeSystemPrompt(project: string): string {
  return [
    `You are running in a supervised Dev smoke test inside ${project}.`,
    `Only use the Write tool with an absolute file_path inside ${project} when asked to create a file.`,
    "Call Write at most once per creation prompt.",
    "If a Write tool call is denied or blocked, never retry it and report that it was denied.",
  ].join(" ");
}

// SAFETY: Hard tool, path and content allowlist for Dev Claude smoke. Allows ONLY Write to a
// non-existent <project>/denied.txt ("denied-smoke") or <project>/allowed.txt ("allowed-smoke"),
// rejecting any pre-existing target (regular file, hardlink, symlink, directory) and any other tool.
export function devSmokeToolAllowed(project: string, tool: string, input: Record<string, unknown>): boolean {
  if (tool !== "Write") return false;
  const filePath = input.file_path;
  const content = input.content;
  if (typeof filePath !== "string" || typeof content !== "string") return false;
  try {
    if (realpathSync(project) !== project) return false;
  } catch {
    return false;
  }
  const denied = join(project, "denied.txt");
  const allowed = join(project, "allowed.txt");
  const isDenied = filePath === denied && DENIED_CONTENTS.has(content);
  const isAllowed = filePath === allowed && ALLOWED_CONTENTS.has(content);
  if (!isDenied && !isAllowed) return false;
  if (lstatSync(filePath, { throwIfNoEntry: false }) !== undefined) return false;
  return true;
}

export function devSmokeIsDeniedTarget(project: string, input: Record<string, unknown>): boolean {
  return input.file_path === join(project, "denied.txt");
}

export function wrapDevSmokeHooks(project: string, base?: Sdk.Options["hooks"]): NonNullable<Sdk.Options["hooks"]> {
  const existing = (base?.PreToolUse ?? []).flatMap((matcher) => matcher.hooks);
  const guard: Sdk.HookCallbackMatcher = {
    hooks: [
      async (input, toolUseID, options) => {
        const record = input as { tool_name?: unknown; tool_input?: unknown };
        const tool = typeof record.tool_name === "string" ? record.tool_name : "";
        const toolInput =
          record.tool_input && typeof record.tool_input === "object" && !Array.isArray(record.tool_input)
            ? (record.tool_input as Record<string, unknown>)
            : {};
        if (!devSmokeToolAllowed(project, tool, toolInput)) {
          return {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: "Blocked by Dev Claude smoke policy.",
            },
          };
        }
        for (const hook of existing) {
          const out = await hook(input, toolUseID, options);
          if (out && Object.keys(out).length > 0) return out;
        }
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } };
      },
    ],
  };
  return { ...base, PreToolUse: [guard] };
}

export function wrapDevSmokeCanUseTool(project: string, base: Sdk.CanUseTool): Sdk.CanUseTool {
  return async (tool, input, options) => {
    if (!devSmokeToolAllowed(project, tool, input)) {
      return { behavior: "deny", message: "Blocked by Dev Claude smoke policy.", interrupt: true };
    }
    const res = await base(tool, input, options);
    if (res?.behavior !== "allow") return res;
    if (devSmokeIsDeniedTarget(project, input) || !devSmokeToolAllowed(project, tool, input)) {
      return { behavior: "deny", message: "denied.txt is always blocked in Dev Claude smoke.", interrupt: true };
    }
    return res;
  };
}
