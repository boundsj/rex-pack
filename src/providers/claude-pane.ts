import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { safeText } from "../host/render.ts";
import type { Failure } from "../host/session.ts";
import {
  checkClaudeAuthStatus, checkClaudePaneSettings, claudeConfigDirEnv, claudeEnvironment, signIn,
} from "./claude-auth.ts";
import { readClaudeSettings } from "./claude-settings.ts";

function claudePaneProbe(command: string, args: string[], env: NodeJS.ProcessEnv): Failure | null {
  try {
    const failure = checkClaudePaneSettings(args, readClaudeSettings(process.cwd(), env));
    if (failure) return failure;
  } catch (error) {
    return signIn("auth_settings_unreadable", (error as Error).message);
  }
  const probe = spawnSync("/usr/bin/env", ["--", command, "auth", "status", "--json"], {
    env, encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL",
    maxBuffer: 128 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  if (probe.error) return signIn("auth_status_failed", "Could not run Claude auth status.");
  const failure = checkClaudeAuthStatus(probe.stdout ?? "");
  if (failure) return failure;
  return probe.status === 0 ? null : signIn("auth_status_failed", "Claude auth status failed.");
}

// The command a Rex pane runs: this module, which probes Claude and then execs it.
export function claudePaneCommand(
  command: string, args: string[], report: string,
): { command: string; args: string[] } {
  const entry = fileURLToPath(import.meta.url);
  return {
    command: process.execPath,
    args: [...(entry.endsWith(".ts") ? ["--experimental-strip-types"] : []),
      entry, JSON.stringify(claudeConfigDirEnv()), process.env.PATH ?? "/usr/bin:/bin", report, command, ...args],
  };
}

// Run inside the Rex pane. Probe and exec share the command, cwd and environment.
if (import.meta.main) {
  const [configDirArg, path, report, command, ...args] = process.argv.slice(2);
  if (configDirArg === undefined || path === undefined || !report || !command) {
    throw new Error("missing Claude pane launch arguments");
  }
  const configDirEnv = JSON.parse(configDirArg) as string | null;
  const env = claudeEnvironment(configDirEnv, { ...process.env, PATH: path });
  const failure = claudePaneProbe(command, args, env);
  if (failure) {
    try {
      writeFileSync(report, JSON.stringify(failure), { flag: "wx", mode: 0o600 });
    } catch {
      // The caller may have already timed out. The pane still shows the failure.
    }
    console.error(safeText(failure.message));
    process.exitCode = 1;
  } else {
    if (!process.execve) throw new Error("Claude pane launch requires execve");
    process.execve("/usr/bin/env", ["env", "--", command, ...args], env);
  }
}
