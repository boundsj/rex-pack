import "../sys/node-version.ts";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Failure } from "../protocol/session.ts";
import { stripUnsafeControls } from "../ui/format.ts";
import {
  checkClaudeAuthStatus,
  checkClaudePaneSettings,
  claudeConfigDirEnv,
  claudeEnvironment,
  signIn,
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
    env,
    encoding: "utf8",
    timeout: 10_000,
    killSignal: "SIGKILL",
    maxBuffer: 128 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (probe.error) return signIn("auth_status_failed", "Could not run Claude auth status.");
  const failure = checkClaudeAuthStatus(probe.stdout ?? "");
  if (failure) return failure;
  return probe.status === 0 ? null : signIn("auth_status_failed", "Claude auth status failed.");
}

/** Add rex-pack's own fast mode setting. Only call this after the user's args passed the --settings check. */
function withClaudeSpeed(args: string[], speed: string | undefined): string[] {
  if (!speed) return args;
  if (speed !== "fast") throw new Error("Claude speed must be fast (Claude offers fast mode only)");
  const separator = args.indexOf("--");
  const options = ["--settings", JSON.stringify({ fastMode: true })];
  return separator < 0 ? [...args, ...options] : [...args.slice(0, separator), ...options, ...args.slice(separator)];
}

// The command a Rex pane runs: this module, which probes Claude and then execs it.
export function claudePaneCommand(
  command: string,
  args: string[],
  report: string,
  speed?: string | null,
): { command: string; args: string[] } {
  const entry = fileURLToPath(import.meta.url);
  return {
    command: process.execPath,
    args: [
      ...(entry.endsWith(".ts") ? ["--experimental-strip-types"] : []),
      entry,
      JSON.stringify(claudeConfigDirEnv()),
      process.env.PATH ?? "/usr/bin:/bin",
      report,
      speed ?? "",
      command,
      ...args,
    ],
  };
}

// Run inside the Rex pane. Probe and exec share the command, cwd and environment.
if (import.meta.main) {
  const [configDirArg, path, report, speed, command, ...args] = process.argv.slice(2);
  if (configDirArg === undefined || path === undefined || !report || speed === undefined || !command) {
    throw new Error("missing Claude pane launch arguments");
  }
  const configDirEnv = JSON.parse(configDirArg) as string | null;
  const env = claudeEnvironment(configDirEnv, { ...process.env, PATH: path });
  // The probe sees only the user's args. The speed setting is added after it passes.
  const failure = claudePaneProbe(command, args, env);
  if (failure) {
    // The caller may have already timed out, so a failed report write still shows the failure in the pane.
    try {
      writeFileSync(report, JSON.stringify(failure), { flag: "wx", mode: 0o600 });
    } catch {
      process.exitCode = 1;
    }
    console.error(stripUnsafeControls(failure.message));
    process.exitCode = 1;
  } else {
    if (!process.execve) throw new Error("Claude pane launch requires execve");
    process.execve("/usr/bin/env", ["env", "--", command, ...withClaudeSpeed(args, speed || undefined)], env);
  }
}
