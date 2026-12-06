import { resolve } from "node:path";
import type { Config } from "../config.ts";
import { providerFor } from "../providers/registry.ts";
import { resolveCommand, searchPath } from "../sys/process.ts";
import { CLI_DEFAULT, listWorkers, resolveWorker } from "../workers.ts";
import * as T from "./types.ts";

/** A bad worker selection. The message is fixed and never carries config text. */
export class UsageSelectionError extends Error {
  constructor() {
    super("unknown worker");
    this.name = "UsageSelectionError";
  }
}

const tryResolve = (name: string, config: Config): ReturnType<typeof resolveWorker> | undefined => {
  try {
    return resolveWorker(name, config);
  } catch {
    return undefined;
  }
};

/** Saved workers grouped into the accounts whose usage is read, one probe per account. */
export function usageAccounts(config: Config, opts: { env?: NodeJS.ProcessEnv; cwd?: string | undefined } = {}) {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const dirs = searchPath(env.PATH ?? "").filter(Boolean);
  const groups = new Map<string, T.UsageAccount>();
  for (const { name } of listWorkers(config)) {
    const worker = tryResolve(name, config);
    const provider = worker?.adapter.name ?? "";
    if (!worker || !T.isUsageProvider(provider)) continue;
    const command = resolveCommand(worker.command, cwd, dirs) ?? null;
    const variable = providerFor(provider)?.configDirEnv;
    const raw = variable ? env[variable] : undefined;
    const configDir = raw === undefined ? null : raw === "" ? "" : resolve(cwd, raw);
    const saved = config.workers?.[name] ?? config.workers?.[worker.name];
    const customCommand = worker.command !== worker.adapter.command;
    const hasExtraArgs = (saved?.args?.length ?? 0) > 0;
    const declared = saved?.usage ?? null;
    const tuple = [provider, command ?? worker.command, configDir, declared, customCommand, hasExtraArgs ? name : ""];
    const key = JSON.stringify(tuple);
    const entry = { name, model: worker.model };
    const account = { key, provider, title: name, command, configDir, customCommand, hasExtraArgs, declared };
    const existing = groups.get(key);
    if (existing && name === provider) existing.title = name;
    if (existing) existing.workers.push(entry);
    else groups.set(key, { ...account, workers: [entry] });
  }
  return [...groups.values()];
}

/** The accounts for the requested names. Saved workers win over built-in aliases. */
export function filterUsageAccounts(accounts: T.UsageAccount[], config: Config, names: string[]): T.UsageAccount[] {
  const holding = (name: string | undefined) => accounts.find((a) => a.workers.some((w) => w.name === name));
  const picked = new Set<T.UsageAccount>();
  for (const requested of names) {
    const key = requested.toLowerCase();
    let found = accounts.find((a) => a.workers.some((w) => w.name.toLowerCase() === key));
    if (!found && !config.workers?.[key]) found = holding(tryResolve(key, config)?.adapter.name);
    if (!found) throw new UsageSelectionError();
    picked.add(found);
  }
  return accounts.filter((a) => picked.has(a));
}

type Optional<O> = { [K in keyof O]?: O[K] | undefined };
type Inputs = { names: string[]; env: NodeJS.ProcessEnv; cwd: string; now: () => number; signal: AbortSignal };
export type CollectUsageOptions = { timeoutMs: number; sources: T.SourceRegistry } & Optional<Inputs>;

async function probe(account: T.UsageAccount, opts: CollectUsageOptions, env: NodeJS.ProcessEnv, now: () => number) {
  const unknown = (reason: string) => T.unknownReading(reason, null, new Date(now()).toISOString());
  if (account.declared === "local") return { ...unknown(""), status: "local" as const, reason: null, source: "config" };
  if (account.command === null) return unknown("not installed.");
  if (account.hasExtraArgs) return unknown("worker has custom args; usage not probed.");
  if (opts.signal?.aborted) return unknown("interrupted.");
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(`no answer within ${T.formatTimeout(opts.timeoutMs)}.`),
    opts.timeoutMs,
  );
  const interrupt = () => controller.abort("interrupted.");
  opts.signal?.addEventListener("abort", interrupt, { once: true });
  const stopped = T.abortion(controller.signal);
  try {
    const ctx = { timeoutMs: opts.timeoutMs, signal: controller.signal, now, env };
    const reading = (async () => opts.sources[account.provider](account, ctx))();
    reading.catch(() => undefined);
    const result = await Promise.race([reading, stopped.promise]);
    return result.readAt ? result : { ...result, readAt: new Date(now()).toISOString() };
  } catch {
    const reason = controller.signal.reason;
    return unknown(typeof reason === "string" ? reason : "couldn't read usage.");
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", interrupt);
    stopped.dispose();
  }
}

function finish(account: T.UsageAccount, reading: T.UsageReading, now: number) {
  const readAt = reading.readAt ?? new Date(now).toISOString();
  const clean = T.sanitizeConfigText;
  const workers = account.workers.map((w) => ({ name: clean(w.name), model: clean(w.model ?? CLI_DEFAULT) }));
  const head = { title: clean(account.title), provider: account.provider, workers };
  const fallback = { ...head, ...T.unknownReading("couldn't read usage.", null, readAt), minLeftPercent: null };
  try {
    const { windows } = reading;
    const flags = [...reading.flags];
    const asOf = reading.asOf === null ? Number.NaN : Date.parse(reading.asOf);
    const expired = windows.some((w) => w.resetsAt !== null && Date.parse(w.resetsAt) < now);
    if ((asOf < now - T.STALE_AFTER_MS || expired) && !flags.includes("stale")) flags.push("stale");
    const minLeftPercent = windows.length ? Math.min(...windows.map((w) => w.leftPercent)) : null;
    const parsed = T.UsageGroupSchema.safeParse({ ...reading, ...head, readAt, flags, minLeftPercent });
    return parsed.success
      ? parsed.data
      : { ...fallback, source: typeof reading.source === "string" ? reading.source : null };
  } catch {
    return fallback;
  }
}

export async function collectUsage(config: Config, opts: CollectUsageOptions) {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  let accounts = usageAccounts(config, { env, cwd: opts.cwd });
  if (opts.names?.length) accounts = filterUsageAccounts(accounts, config, opts.names);
  const read = async (account: T.UsageAccount) => finish(account, await probe(account, opts, env, now), now());
  const groups = await Promise.all(accounts.map(read));
  return T.UsageReportSchema.parse({ version: 1, generatedAt: new Date(now()).toISOString(), groups });
}
