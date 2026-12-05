// Entry point for `rex-pack usage`: the real sources and their defaults.
import type { Config } from "../config.ts";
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
