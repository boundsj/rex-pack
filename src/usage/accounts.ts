// Group saved workers into the accounts whose usage rex-pack reads (one probe per account).

import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import type { Config } from "../config.ts";
import { listWorkers, resolveWorker } from "../workers.ts";
import { isUsageProvider, type UsageAccount, type UsageProvider } from "./types.ts";

export interface UsageAccountsOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string | undefined;
}

/** Thrown for a bad worker selection. The message is fixed and never carries config text. */
export class UsageSelectionError extends Error {
  constructor() {
    super("unknown worker");
    this.name = "UsageSelectionError";
  }
}

const CONFIG_VARIABLES: Partial<Record<UsageProvider, string>> = {
  claude: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
  grok: "GROK_HOME",
  opencode: "OPENCODE_CONFIG_DIR",
};

/** Like `resolveCommand`, but looks in the given env's PATH and the given cwd. */
export function resolveCommandInEnv(command: string, env: NodeJS.ProcessEnv, cwd: string): string | null {
  const candidates = command.includes("/")
    ? [resolve(cwd, command)]
    : (env.PATH ?? "").split(delimiter).filter((d) => d.length > 0).map((d) => resolve(cwd, d, command));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // try the next one
    }
  }
  return null;
}

export function usageAccounts(config: Config, opts: UsageAccountsOptions = {}): UsageAccount[] {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const groups = new Map<string, UsageAccount>();
  for (const { name } of listWorkers(config)) {
    let worker;
    try {
      worker = resolveWorker(name, config);
    } catch {
      continue;
    }
    const provider = worker.adapter.name;
    if (!isUsageProvider(provider)) continue;
    const command = resolveCommandInEnv(worker.command, env, cwd);
    const variable = CONFIG_VARIABLES[provider];
    const raw = variable ? env[variable] : undefined;
    const configDir = raw === undefined ? null : raw === "" ? "" : resolve(cwd, raw);
    const saved = config.workers?.[name] ?? config.workers?.[worker.name];
    const customCommand = worker.command !== worker.adapter.command;
    const hasExtraArgs = (saved?.args?.length ?? 0) > 0;
    const declared = saved?.usage ?? null;
    const key = JSON.stringify([
      provider, command ?? worker.command, configDir, declared, customCommand, hasExtraArgs ? name : "",
    ]);
    const entry = { name, model: worker.model };
    const existing = groups.get(key);
    if (existing) {
      existing.workers.push(entry);
      if (name === provider) existing.title = name;
      continue;
    }
    groups.set(key, {
      key, provider, title: name, command, configDir, customCommand, hasExtraArgs, workers: [entry], declared,
    });
  }
  return [...groups.values()];
}

/** Select the accounts for the requested worker names. Saved workers win over built-in aliases. */
export function filterUsageAccounts(accounts: UsageAccount[], config: Config, names: string[]): UsageAccount[] {
  const picked = new Set<UsageAccount>();
  for (const requested of names) {
    const key = requested.toLowerCase();
    let found = accounts.find((a) => a.workers.some((w) => w.name.toLowerCase() === key));
    if (!found && !config.workers?.[key]) {
      let builtin: string | undefined;
      try {
        builtin = resolveWorker(key, config).adapter.name;
      } catch {
        // fixed error below
      }
      if (builtin) found = accounts.find((a) => a.workers.some((w) => w.name === builtin));
    }
    if (!found) throw new UsageSelectionError();
    picked.add(found);
  }
  return accounts.filter((a) => picked.has(a));
}
