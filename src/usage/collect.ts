// Read every account's usage in parallel, with hard deadlines and no provider text in the result.

import type { Config } from "../config.ts";
import { CLI_DEFAULT } from "../workers.ts";
import { filterUsageAccounts, usageAccounts } from "./accounts.ts";
import {
  formatTimeout, sanitizeConfigText, STALE_AFTER_MS, unknownReading, UsageGroupSchema, UsageReportSchema,
  type SourceRegistry, type UsageAccount, type UsageGroup, type UsageReading, type UsageReport,
} from "./types.ts";

export interface CollectUsageOptions {
  names?: string[];
  timeoutMs: number;
  sources: SourceRegistry;
  env?: NodeJS.ProcessEnv;
  cwd?: string | undefined;
  now?: () => number;
}

const TIMED_OUT = Symbol("timed out");

async function probe(
  account: UsageAccount, opts: CollectUsageOptions, env: NodeJS.ProcessEnv, now: () => number, readAt: string,
): Promise<UsageReading> {
  if (account.declared === "local") {
    return { status: "local", plan: null, windows: [], reason: null, source: "config", readAt, asOf: null, flags: [] };
  }
  if (account.command === null) return unknownReading("not installed.", null, readAt);
  if (account.hasExtraArgs) return unknownReading("worker has custom args; usage not probed.", null, readAt);

  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((done) => {
    timer = setTimeout(() => {
      controller.abort();
      done(TIMED_OUT);
    }, opts.timeoutMs);
  });
  try {
    const reading = (async () => opts.sources[account.provider](account, {
      timeoutMs: opts.timeoutMs, signal: controller.signal, now, env,
    }))();
    reading.catch(() => {}); // a late rejection after the deadline must not be unhandled
    const result = await Promise.race([reading, deadline]);
    if (result === TIMED_OUT) return unknownReading(`no answer within ${formatTimeout(opts.timeoutMs)}.`, null, readAt);
    return result;
  } catch {
    return unknownReading("couldn't read usage.", null, readAt);
  } finally {
    clearTimeout(timer);
  }
}

function finish(account: UsageAccount, reading: UsageReading, now: number, readAt: string): UsageGroup {
  const title = sanitizeConfigText(account.title);
  const workers = account.workers.map((w) => ({
    name: sanitizeConfigText(w.name), model: sanitizeConfigText(w.model ?? CLI_DEFAULT),
  }));
  const fallback: UsageGroup = {
    title, provider: account.provider, workers, ...unknownReading("couldn't read usage.", null, readAt), minLeftPercent: null,
  };
  try {
    const windows = reading.windows;
    const flags = [...reading.flags];
    const asOf = reading.asOf === null ? NaN : Date.parse(reading.asOf);
    const old = asOf < now - STALE_AFTER_MS || windows.some((w) => w.resetsAt !== null && Date.parse(w.resetsAt) < now);
    if (old && !flags.includes("stale")) flags.push("stale");
    const group: UsageGroup = {
      title,
      provider: account.provider,
      workers,
      status: reading.status,
      plan: reading.plan,
      windows,
      reason: reading.reason,
      source: reading.source,
      readAt: reading.readAt ?? readAt,
      asOf: reading.asOf,
      flags,
      minLeftPercent: windows.length ? Math.min(...windows.map((w) => w.leftPercent)) : null,
    };
    const parsed = UsageGroupSchema.safeParse(group);
    if (parsed.success) return parsed.data;
    return { ...fallback, source: typeof reading.source === "string" ? reading.source : null };
  } catch {
    return fallback;
  }
}

export async function collectUsage(config: Config, opts: CollectUsageOptions): Promise<UsageReport> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  let accounts = usageAccounts(config, { env, cwd: opts.cwd });
  if (opts.names && opts.names.length > 0) accounts = filterUsageAccounts(accounts, config, opts.names);
  const readAt = new Date(now()).toISOString();
  const groups = await Promise.all(accounts.map(async (account) =>
    finish(account, await probe(account, opts, env, now, readAt), now(), readAt)));
  return UsageReportSchema.parse({ version: 1, generatedAt: new Date(now()).toISOString(), groups });
}
