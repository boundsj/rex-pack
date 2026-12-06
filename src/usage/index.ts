import type { Config } from "../config.ts";
import { durationMs } from "../lifecycle.ts";
import { claudeUsage } from "./claude.ts";
import { agyUsage, grokUsage, museUsage } from "./cli-sources.ts";
import { codexUsage } from "./codex.ts";
import { type CollectUsageOptions, collectUsage, UsageSelectionError } from "./collect.ts";
import { type SourceRegistry, USAGE_PROVIDERS, type UsageReport, unsupportedSource } from "./types.ts";

export { chartOptions, renderUsageChart } from "./render.ts";
export { UsageSelectionError };

/** A provider without a source reports "<name> doesn't report usage." without spawning anything. */
const builtIn = { claude: claudeUsage, codex: codexUsage, agy: agyUsage, grok: grokUsage, muse: museUsage };
export const USAGE_SOURCES: Readonly<Partial<SourceRegistry>> = builtIn;
export const defaultSources = Object.fromEntries(
  USAGE_PROVIDERS.map((provider) => [provider, USAGE_SOURCES[provider] ?? unsupportedSource(provider)]),
) as SourceRegistry;

export const [DEFAULT_USAGE_TIMEOUT_MS, MIN_USAGE_TIMEOUT_MS, MAX_USAGE_TIMEOUT_MS] = [20_000, 100, 600_000];
export type UsageOptions = { [K in keyof CollectUsageOptions]?: CollectUsageOptions[K] | undefined };
export function usage(config: Config, opts: UsageOptions = {}): Promise<UsageReport> {
  const { timeoutMs = DEFAULT_USAGE_TIMEOUT_MS, sources = defaultSources, ...rest } = opts;
  return collectUsage(config, { ...rest, timeoutMs, sources });
}

/** A usage failure with a fixed message and the CLI exit code it maps to. */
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

export function usageTimeoutMs(timeout: string | number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  let ms = Number.NaN;
  try {
    ms = typeof timeout === "number" ? timeout : durationMs(timeout);
  } catch {
    ms = Number.NaN;
  }
  if (!(ms >= MIN_USAGE_TIMEOUT_MS && ms <= MAX_USAGE_TIMEOUT_MS)) {
    throw new UsageOpError("bad_timeout", "timeout must be between 100ms and 10m", 2);
  }
  return ms;
}

export type UsageOpOptions = Pick<UsageOptions, "timeoutMs" | "cwd" | "env" | "signal"> & {
  workers?: string[] | undefined;
  timeout?: string | undefined;
  usage?: typeof usage | undefined;
};

/** How much each worker has left. Errors are UsageOpErrors that carry no source detail. */
export async function usageOp(config: Config, opts: UsageOpOptions = {}): Promise<UsageReport> {
  const timeoutMs = usageTimeoutMs(opts.timeoutMs ?? opts.timeout);
  const names = opts.workers?.length ? opts.workers : undefined;
  try {
    return await (opts.usage ?? usage)(config, { names, timeoutMs, env: opts.env, cwd: opts.cwd, signal: opts.signal });
  } catch (error) {
    if (error instanceof UsageSelectionError) throw new UsageOpError("unknown_worker", "unknown worker", 2);
    throw new UsageOpError("failed", "couldn't read usage", 1);
  }
}
