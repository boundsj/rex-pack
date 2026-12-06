// Entry point for `rex-pack usage`: the real sources and their defaults.
import type { Config } from "../config.ts";
import { durationMs } from "../lifecycle.ts";
import { UsageSelectionError } from "./accounts.ts";
import { agyUsage, grokUsage, museUsage, opencodeUsage, piUsage } from "./cli-sources.ts";
import { claudeUsage } from "./claude.ts";
import { codexUsage } from "./codex.ts";
import { collectUsage } from "./collect.ts";
import type { SourceRegistry, UsageReport } from "./types.ts";

export { UsageSelectionError };
export { chartOptions, renderUsageChart } from "./render.ts";

export const DEFAULT_USAGE_TIMEOUT_MS = 20_000;
export const MIN_USAGE_TIMEOUT_MS = 100;
export const MAX_USAGE_TIMEOUT_MS = 600_000;

export const defaultSources: SourceRegistry = {
  claude: claudeUsage, codex: codexUsage, agy: agyUsage, grok: grokUsage,
  opencode: opencodeUsage, pi: piUsage, muse: museUsage,
};

export type UsageOptions = {
  names?: string[];
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  now?: () => number;
  sources?: SourceRegistry;
  signal?: AbortSignal | undefined;
};

export function usage(config: Config, opts: UsageOptions = {}): Promise<UsageReport> {
  return collectUsage(config, {
    timeoutMs: opts.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS,
    sources: opts.sources ?? defaultSources,
    ...(opts.names ? { names: opts.names } : {}),
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}

/** A usage failure with a sanitized message and the CLI exit code it maps to. */
export class UsageOpError extends Error {
  readonly kind: "bad_timeout" | "unknown_worker" | "failed";
  readonly exitCode: number;
  constructor(kind: UsageOpError["kind"], message: string, exitCode: number) {
    super(message);
    this.name = "UsageOpError";
    this.kind = kind;
    this.exitCode = exitCode;
  }
}

/** Parse and range-check a usage timeout. Undefined when none was given. */
export function usageTimeoutMs(timeout: string | number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  let ms: number;
  try {
    ms = typeof timeout === "number" ? timeout : durationMs(timeout);
  } catch {
    ms = Number.NaN;
  }
  if (!Number.isFinite(ms) || ms < MIN_USAGE_TIMEOUT_MS || ms > MAX_USAGE_TIMEOUT_MS) {
    throw new UsageOpError("bad_timeout", "timeout must be between 100ms and 10m", 2);
  }
  return ms;
}

export interface UsageOpOptions {
  workers?: string[];
  timeoutMs?: number;
  timeout?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  usage?: typeof usage;
}

/** How much each worker has left. Errors are UsageOpErrors with no detail from the sources. */
export async function usageOp(config: Config, opts: UsageOpOptions = {}): Promise<UsageReport> {
  const timeoutMs = usageTimeoutMs(opts.timeoutMs ?? opts.timeout);
  try {
    return await (opts.usage ?? usage)(config, {
      ...(opts.workers?.length ? { names: opts.workers } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      signal: opts.signal,
    });
  } catch (error) {
    if (error instanceof UsageSelectionError) throw new UsageOpError("unknown_worker", "unknown worker", 2);
    throw new UsageOpError("failed", "couldn't read usage", 1);
  }
}
