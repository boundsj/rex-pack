import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { inside } from "../sys/fs.ts";
import { isExecutableFile, isShimPath } from "../sys/process.ts";
import { isolatedSocket } from "./dev-claude-smoke.ts";
import { ServiceError } from "./service-error.ts";

export const DEV_PI_SMOKE_MAX_SENDS = 3;
export const DEV_PI_MIN_VERSION = "1.1.0";
export const DEV_PI_TESTED_VERSION = "1.6.0";

export interface DevPiSmokeConfig {
  command: string;
  project: string;
  realHome: string;
}

function hasPiSmokeEnv(env: NodeJS.ProcessEnv) {
  return (
    env.REX_PACK_REXLING_DEV_PI_SMOKE !== undefined ||
    env.REX_PACK_REXLING_DEV_PI_BIN !== undefined ||
    env.REX_PACK_REXLING_DEV_PI_PROJECT !== undefined ||
    env.REX_PACK_REXLING_DEV_PI_TEST_HOME !== undefined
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
  if (!bin || !isAbsolute(bin)) throw new ServiceError("install_blocked", "Pin REX_PACK_REXLING_DEV_PI_BIN.");
  let real: string;
  let st: ReturnType<typeof statSync>;
  try {
    real = realpathSync(bin);
    st = statSync(real);
  } catch {
    throw new ServiceError("install_blocked", "Pinned Pi binary is missing.");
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
    throw new ServiceError("install_blocked", "Pinned Pi binary must be a canonical, non-writable executable.");
  }
  return bin;
}

function pinnedProject(home: string, env: NodeJS.ProcessEnv, personalHome: string): string {
  const explicit = env.REX_PACK_REXLING_DEV_PI_PROJECT;
  const fallback = env.REX_PACK_REXLING_DEFAULT_PROJECT;
  if (explicit && fallback && explicit !== fallback) {
    throw new ServiceError(
      "install_blocked",
      "REX_PACK_REXLING_DEV_PI_PROJECT and REX_PACK_REXLING_DEFAULT_PROJECT must match.",
    );
  }
  const project = explicit ?? fallback;
  if (!project || !isAbsolute(project))
    throw new ServiceError(
      "install_blocked",
      "Pin REX_PACK_REXLING_DEFAULT_PROJECT or REX_PACK_REXLING_DEV_PI_PROJECT.",
    );
  let realHome: string;
  let realProject: string;
  let st: ReturnType<typeof statSync>;
  try {
    realHome = realpathSync(home);
    realProject = realpathSync(project);
    st = statSync(realProject);
  } catch {
    throw new ServiceError("install_blocked", "Pinned Dev Pi smoke project directory is missing.");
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
      "Dev Pi smoke project must be a canonical subdirectory inside the disposable HOME.",
    );
  }
  return project;
}

function resolveRealHome(home: string, env: NodeJS.ProcessEnv, personalHome: string): string {
  const testHome = env.REX_PACK_REXLING_DEV_PI_TEST_HOME;
  if (testHome === undefined) return personalHome;
  if (!isAbsolute(testHome)) throw new ServiceError("install_blocked", "Invalid Dev Pi smoke test home.");
  let realDisposable: string;
  let realTest: string;
  try {
    realDisposable = realpathSync(home);
    realTest = realpathSync(testHome);
  } catch {
    throw new ServiceError("install_blocked", "Dev Pi smoke test home is missing.");
  }
  if (realTest !== testHome || !statSync(realTest).isDirectory() || !inside(realDisposable, realTest)) {
    throw new ServiceError("install_blocked", "Dev Pi smoke test home must stay inside disposable HOME.");
  }
  return testHome;
}

// SAFETY: Explicit Mac-only Dev supervised Pi smoke opt-in (chat-only with all tools disabled).
// Never enables production routes, rejects conflicting scripted/fake/Claude smoke modes, requires
// an isolated disposable HOME + private Rex socket, and pins both the Pi binary (pi or pi-inkling)
// and the disposable test project directory.
export function devPiSmoke(
  home: string,
  env: NodeJS.ProcessEnv,
  personalHome = userInfo().homedir,
): DevPiSmokeConfig | null {
  if (!hasPiSmokeEnv(env)) return null;
  if (env.REX_PACK_REXLING_DEV_PI_SMOKE !== "1") {
    throw new ServiceError("install_blocked", "Set REX_PACK_REXLING_DEV_PI_SMOKE=1 to enable Dev Pi smoke.");
  }
  if (hasConflictingMode(env)) {
    throw new ServiceError("install_blocked", "Dev Pi smoke cannot be combined with scripted, fake, or Claude modes.");
  }
  if (!isolatedSocket(home, env.REX_PACK_REXLING_TEST_SOCKET, personalHome)) {
    throw new ServiceError("install_blocked", "Dev Pi smoke requires an isolated HOME and private Rex socket.");
  }
  return {
    command: pinnedExecutable(env.REX_PACK_REXLING_DEV_PI_BIN),
    project: pinnedProject(home, env, personalHome),
    realHome: resolveRealHome(home, env, personalHome),
  };
}

export function isValidDevPiSmoke(home: string, env: NodeJS.ProcessEnv): boolean {
  try {
    return devPiSmoke(home, env) !== null;
  } catch {
    return false;
  }
}

export function devPiSmokeEnv(
  realHome: string,
  disposableHome: string,
  osUser = userInfo().username,
): NodeJS.ProcessEnv {
  const tmp = join(disposableHome, "tmp");
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  return {
    HOME: realHome,
    USER: osUser,
    PATH: "/usr/bin:/bin",
    TMPDIR: tmp,
    GIT_CONFIG_GLOBAL: "/dev/null",
    PI_TELEMETRY: "0",
  };
}

export function devPiSmokeSystemPrompt(project: string): string {
  return [
    `You are running in a capability-limited Reader chat-only session for ${project}.`,
    "All tools, shell commands, file access, extensions, and MCP servers are disabled.",
    "Reply in plain text only.",
  ].join(" ");
}

export interface PiAttestation {
  extPath: string;
  verify: () => boolean;
  cleanup: () => void;
}

// SAFETY: Private built-in Pi extension placed inside disposable runtime (separate from project).
// Positively attests zero active tools on session_start before any prompt and blocks tool_call.
export function createPiAttestation(runtimeDir: string): PiAttestation {
  const realRuntime = realpathSync(runtimeDir);
  const dir = join(realRuntime, `pi-attest-${randomUUID()}`);
  mkdirSync(dir, { mode: 0o700 });
  const realDir = realpathSync(dir);
  const nonce = randomUUID();
  const reportPath = join(realDir, `report-${randomUUID()}.json`);
  const extPath = join(realDir, "attest.ts");
  const source = [
    'import { writeFileSync } from "node:fs";',
    "export default function (pi: { on: (event: string, fn: () => unknown) => void; getActiveTools: () => unknown[] }) {",
    '  pi.on("session_start", () => {',
    `    writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({ activeTools: pi.getActiveTools().length, token: ${JSON.stringify(nonce)} }), { flag: "wx", mode: 0o600 });`,
    "  });",
    '  pi.on("tool_call", () => ({ block: true, reason: "Tools are disabled in Reader chat-only mode." }));',
    "}",
    "",
  ].join("\n");
  writeFileSync(extPath, source, { flag: "wx", mode: 0o600 });
  return {
    extPath: realpathSync(extPath),
    verify: () => {
      let fd: number | undefined;
      try {
        fd = openSync(reportPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const st = fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || st.size <= 0 || st.size > 4096) return false;
        const parsed = JSON.parse(readFileSync(fd, "utf8")) as { activeTools?: unknown; token?: unknown };
        return parsed.token === nonce && parsed.activeTools === 0;
      } catch {
        return false;
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    },
    cleanup: () => {
      rmSync(realDir, { recursive: true, force: true });
    },
  };
}
