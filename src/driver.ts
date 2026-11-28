// Thin wrapper over the vendored rex-orchestrator Bash driver, which calls only documented `rex` commands.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const DEFAULT_DRIVER = fileURLToPath(new URL("../vendor/rex-orchestrator/rex-orchestrator.sh", import.meta.url));

export interface DriverResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type RunDriver = (args: string[], opts?: { timeoutMs?: number }) => Promise<DriverResult>;

export function makeDriver(script = process.env.REX_PACK_DRIVER ?? DEFAULT_DRIVER): RunDriver {
  return (args, opts = {}) =>
    new Promise((resolve) => {
      execFile(
        "bash",
        [script, ...args],
        { timeout: opts.timeoutMs ?? 0, maxBuffer: 16 * 1024 * 1024, env: process.env },
        (err, stdout, stderr) => {
          const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
          resolve({ code, stdout: stdout.toString(), stderr: stderr.toString() });
        },
      );
    });
}

/** `status BLOCK` output. */
export const DriverStatus = z.object({
  state: z.string().nullable().optional(),
  kind: z.string().nullable().optional(),
  msg: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  alive: z.union([z.boolean(), z.string()]).nullable().optional(),
  cwd: z.string().nullable().optional(),
});
export type DriverStatus = z.infer<typeof DriverStatus>;

/** Exit codes of `launch`. */
export const LaunchExit = { ready: 0, rexFailed: 1, refused: 2, dialog: 3, exited: 12, timeout: 124 } as const;
/** Exit codes of `wait`. */
export const WaitExit = { done: 0, blocked: 10, error: 11, exited: 12, timeout: 124 } as const;
/** Exit codes of `send`. */
export const SendExit = { sent: 0, notReady: 4, exited: 12 } as const;
