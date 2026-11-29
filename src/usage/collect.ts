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
  signal?: AbortSignal | undefined;
}

const TIMED_OUT = Symbol("timed out");
const INTERRUPTED = Symbol("interrupted");

async function probe(
  account: UsageAccount, opts: CollectUsageOptions, env: NodeJS.ProcessEnv, now: () => number,
): Promise<UsageReading> {
  const stamp = () => new Date(now()).toISOString();
  if (account.declared === "local") {
    return { status: "local", plan: null, windows: [], reason: null, source: "config", readAt: stamp(), asOf: null, flags: [] };
  }
  if (account.command === null) return unknownReading("not installed.", null, stamp());
  if (account.hasExtraArgs) return unknownReading("worker has custom args; usage not probed.", null, stamp());
  if (opts.signal?.aborted) return unknownReading("interrupted.", null, stamp());

  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const deadline = new Promise<typeof TIMED_OUT | typeof INTERRUPTED>((done) => {
    timer = setTimeout(() => {
      controller.abort();
      done(TIMED_OUT);
    }, opts.timeoutMs);
    if (opts.signal) {
      onAbort = () => {
        controller.abort();
        done(INTERRUPTED);
      };
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    const reading = (async () => opts.sources[account.provider](account, {
      timeoutMs: opts.timeoutMs, signal: controller.signal, now, env,
    }))();
    reading.catch(() => {}); // a late rejection after the deadline must not be unhandled
    const result = await Promise.race([reading, deadline]);
    if (result === TIMED_OUT) return unknownReading(`no answer within ${formatTimeout(opts.timeoutMs)}.`, null, stamp());
    if (result === INTERRUPTED) return unknownReading("interrupted.", null, stamp());
    return result.readAt ? result : { ...result, readAt: stamp() };
  } catch {
    return unknownReading("couldn't read usage.", null, stamp());
  } finally {
    clearTimeout(timer);
    if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
  }
}

function finish(account: UsageAccount, reading: UsageReading, now: number): UsageGroup {
  const readAt = reading.readAt ?? new Date(now).toISOString();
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
  const groups = await Promise.all(accounts.map(async (account) =>
    finish(account, await probe(account, opts, env, now), now())));
  return UsageReportSchema.parse({ version: 1, generatedAt: new Date(now()).toISOString(), groups });
}
