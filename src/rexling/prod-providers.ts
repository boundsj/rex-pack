import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type * as Sdk from "@anthropic-ai/claude-agent-sdk";
import { inside } from "../sys/fs.ts";
import { isExecutableFile, isShimPath } from "../sys/process.ts";
import { type RexlingPaths, rexlingPaths } from "../sys/rexling-paths.ts";
import { isolatedHome } from "./dev-claude-smoke.ts";
import { readInstallation } from "./store.ts";

export type ProdProvider = "claude" | "agy" | "pi";

function hasTestOrDevRoute(env: NodeJS.ProcessEnv): boolean {
  return (
    env.REX_PACK_REXLING_SCRIPTED_CLAUDE === "1" ||
    env.REX_PACK_REXLING_SCRIPTED_AGY === "1" ||
    env.REX_PACK_REXLING_SCRIPTED_PI === "1" ||
    env.REX_PACK_REXLING_FAKE_CLAUDE_CLI !== undefined ||
    env.REX_PACK_REXLING_FAKE_ACP_CLI !== undefined ||
    env.REX_PACK_REXLING_FAKE_PI_CLI !== undefined ||
    env.REX_PACK_REXLING_DEV_CLAUDE_SMOKE === "1" ||
    env.REX_PACK_REXLING_DEV_PI_SMOKE === "1" ||
    env.REX_PACK_REXLING_DEV_AGY_SMOKE === "1"
  );
}

// SAFETY: Production companion providers are off by default and activate only when the user
// explicitly approved `--providers on` in installation.json and no test/Dev mode env is active.
export function productionProvidersEnabled(paths: RexlingPaths | string, env: NodeJS.ProcessEnv): boolean {
  if (hasTestOrDevRoute(env)) return false;
  try {
    const resolved = typeof paths === "string" ? rexlingPaths({ ...env, HOME: paths }) : paths;
    return readInstallation(resolved)?.providers === true;
  } catch {
    return false;
  }
}

export function trustedFile(path: string): boolean {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return Boolean(
    st?.isFile() &&
      (st.uid === 0 || st.uid === process.getuid?.()) &&
      !(st.mode & 0o022) &&
      !isShimPath(path) &&
      realpathSync(path) === path,
  );
}

export function trustedBinary(candidate: string | undefined): string | null {
  if (!candidate || !isAbsolute(candidate) || isShimPath(candidate)) return null;
  try {
    const uid = process.getuid?.();
    const link = lstatSync(candidate);
    if (link.isSymbolicLink() && link.uid !== 0 && link.uid !== uid) return null;
    const real = realpathSync(candidate);
    const st = statSync(real);
    if (
      !st.isFile() ||
      !isExecutableFile(real) ||
      isShimPath(real) ||
      (st.uid !== 0 && st.uid !== uid) ||
      (st.mode & 0o022) !== 0
    ) {
      return null;
    }
    return real;
  } catch {
    return null;
  }
}

// SAFETY: Production Claude Reader (this milestone) restricts tools to Write inside the reviewed
// project directory: rejects non-Write tools, unknown paths, symlink ancestors/targets, and
// missing/outside parent directories, enforced both in PreToolUse and before+after phone approval.
export function prodClaudeWriteAllowed(project: string, tool: string, input: Record<string, unknown>): boolean {
  if (tool !== "Write") return false;
  const raw = input.file_path;
  if (typeof raw !== "string" || !raw) return false;
  let realProject: string;
  try {
    realProject = realpathSync(project);
    if (realProject !== project || !statSync(realProject).isDirectory()) return false;
  } catch {
    return false;
  }
  const candidate = resolve(realProject, raw);
  if (!inside(realProject, candidate) || candidate === realProject) return false;
  const rel = relative(realProject, candidate);
  if (!rel || rel.startsWith("..")) return false;
  // Walk every ancestor component inside realProject; reject any symlink ancestor or non-directory parent.
  const parts = rel.split("/").filter(Boolean);
  let cur = realProject;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]!);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  const parentReal = realpathSync(dirname(candidate));
  if (!inside(realProject, parentReal)) return false;
  const targetSt = lstatSync(candidate, { throwIfNoEntry: false });
  if (targetSt && (targetSt.isSymbolicLink() || !targetSt.isFile())) return false;
  return true;
}

export function wrapProdClaudeHooks(project: string, base?: Sdk.Options["hooks"]): NonNullable<Sdk.Options["hooks"]> {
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
        if (!prodClaudeWriteAllowed(project, tool, toolInput)) {
          return {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: "Blocked by production Reader Write policy.",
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

export function wrapProdClaudeCanUseTool(project: string, base: Sdk.CanUseTool): Sdk.CanUseTool {
  return async (tool, input, options) => {
    if (!prodClaudeWriteAllowed(project, tool, input)) {
      return { behavior: "deny", message: "Blocked by production Reader Write policy.", interrupt: true };
    }
    const res = await base(tool, input, options);
    if (res?.behavior !== "allow") return res;
    if (!prodClaudeWriteAllowed(project, tool, input)) {
      return { behavior: "deny", message: "Write target became unsafe after approval.", interrupt: true };
    }
    return res;
  };
}

function testBinDir(home: string, env: NodeJS.ProcessEnv): string | null {
  const dir = env.REX_PACK_REXLING_PROD_BIN_DIR;
  if (!dir || !isAbsolute(dir) || !isolatedHome(home)) return null;
  try {
    const realHome = realpathSync(home);
    const realDir = realpathSync(dir);
    if (realDir !== dir || !statSync(realDir).isDirectory() || !inside(realHome, realDir)) return null;
    return realDir;
  } catch {
    return null;
  }
}

export function resolveProdBinary(home: string, env: NodeJS.ProcessEnv, provider: ProdProvider): string | null {
  const override = testBinDir(home, env);
  if (override) {
    const names = provider === "pi" ? ["pi-inkling", "pi"] : [provider];
    for (const name of names) {
      const found = trustedBinary(join(override, name));
      if (found) return found;
    }
    return null;
  }
  const candidates: Record<ProdProvider, string[]> = {
    claude: [
      join(home, ".local/bin/claude"),
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
      join(home, ".claude/local/claude"),
    ],
    agy: [join(home, ".local/bin/agy"), "/opt/homebrew/bin/agy", "/usr/local/bin/agy"],
    pi: [join(home, ".local/bin/pi-inkling"), join(home, ".local/bin/pi"), "/opt/homebrew/bin/pi", "/usr/local/bin/pi"],
  };
  for (const path of candidates[provider]) {
    if (!existsSync(path)) continue;
    const verified = trustedBinary(path);
    if (verified) return verified;
  }
  return null;
}

export function trustedRexBinary(home: string): string | null {
  const candidates = [
    join(
      home,
      "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex",
    ),
    join(home, ".local/bin/rex"),
    "/opt/homebrew/bin/rex",
    "/usr/local/bin/rex",
    "/usr/bin/rex",
  ];
  for (const path of candidates) {
    const verified = trustedBinary(path);
    if (verified) return verified;
  }
  return null;
}
