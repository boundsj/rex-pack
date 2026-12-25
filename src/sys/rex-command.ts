import { execFile } from "node:child_process";
import { z } from "zod";
import * as terminal from "../protocol/terminal.ts";

/** Bounds for a read-only query: on abort or timeout the `rex` child is killed and reaped before it settles. */
export type RexCallOptions = { signal?: AbortSignal; timeoutMs?: number };

export type RexProcessOptions = { env?: NodeJS.ProcessEnv; rexBin?: string };

export type RunOptions = RexCallOptions & RexProcessOptions;
export type RunResult = { code: number; stdout: string; stderr: string };

const MAX_TIMER_MS = 0x7fffffff;
const EXEC_BOUNDS = { maxBuffer: 64 << 20, killSignal: "SIGKILL" as const };

/** Run `rex`. A cancelled child is SIGKILLed and reported as failed; this settles only once the child exited. */
export function run(args: string[], input?: string, opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    let result: RunResult | null = null;
    let exited = false;
    let inputFailed = false;
    const finish = (): void => {
      if (result && (exited || child.pid === undefined)) resolve(result);
    };
    const { env, signal, timeoutMs } = opts;
    const timeout = timeoutMs === undefined ? {} : { timeout: Math.max(1, Math.min(timeoutMs, MAX_TIMER_MS)) };
    const bounds = { ...EXEC_BOUNDS, ...timeout, ...(env && { env }), ...(signal && { signal }) };
    const child = execFile(opts.rexBin ?? "rex", args, bounds, (err, stdout, stderr) => {
      const code = typeof err?.code === "number" ? err.code : err || inputFailed ? 1 : 0;
      result = { code, stdout, stderr };
      finish();
    });
    child.once("exit", () => {
      exited = true;
      finish();
    });
    if (input !== undefined) {
      child.stdin?.on("error", () => {
        inputFailed = true;
      });
      // An empty write can hit EPIPE after a fast probe exits successfully. Only send EOF in that case.
      child.stdin?.end(input || undefined);
    }
  });
}

/** Missing methods are distinct from transport failures. Only confirmed support enables a fast path. */
export async function probeMethod(
  name: string,
  supports: (reply: unknown) => boolean | undefined,
  opts: RunOptions,
): Promise<boolean | undefined> {
  const r = await run(["api", "describe", name, "--json", "--autostart=false"], undefined, {
    timeoutMs: 5000,
    ...opts,
  });
  if (r.code === 3 && r.stderr.includes(`API method "${name}" not found`)) return false;
  if (r.code !== 0) return undefined;
  try {
    return supports(JSON.parse(r.stdout));
  } catch {
    return undefined;
  }
}

export const probeTerminal = (method: terminal.TerminalMethod, opts: RunOptions): Promise<boolean | undefined> =>
  probeMethod(terminal.methodName(method), (reply) => terminal.supports(method, reply), opts);

const version = z.object({
  rex_version: z
    .string()
    .max(80)
    .regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/),
  api_revision: z.int().nonnegative(),
});

async function identify(args: string[], opts: RunOptions) {
  const reply = await run([...args, "--json", "--autostart=false"], undefined, opts);
  if (reply.code !== 0) return null;
  try {
    const parsed = version.safeParse(JSON.parse(reply.stdout));
    return parsed.success ? { version: parsed.data.rex_version, apiRevision: parsed.data.api_revision } : null;
  } catch {
    return null;
  }
}

export async function rexVersions(opts: RunOptions) {
  const bounds = { timeoutMs: 5000, ...opts };
  const [cli, server] = await Promise.all([identify(["version"], bounds), identify(["server", "status"], bounds)]);
  return { cli, server };
}
