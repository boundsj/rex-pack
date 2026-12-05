// Claude plan usage via the Agent SDK. SDK only: no ~/.claude.json fallback, so one account can
// never inherit another account's cached windows. Runs zero turns.

import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Options, SDKMessage, SDKUserMessage, SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { claudeEnvironment } from "../providers/claude-auth.ts";
import { spawnSupervised, type SupervisedChild } from "../sys/process.ts";
import {
  makeWindow, normalizeTimestamp, safeLabel, unknownReading,
  type SourceContext, type UsageAccount, type UsageReading, type UsageSource, type UsageWindow,
} from "./types.ts";

const SOURCE = "Claude SDK";

/** The slice of the SDK's Query that usage needs. */
export interface ClaudeUsageQuery extends AsyncIterable<SDKMessage> {
  accountInfo?(): Promise<unknown>;
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?(opts?: { skipBehaviors?: boolean }): Promise<unknown>;
  close(): void;
}

export type ClaudeQueryLoader = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
}) => ClaudeUsageQuery;

export type ClaudeUsageDeps = { loadQuery?: () => Promise<ClaudeQueryLoader | null> };

async function defaultLoadQuery(): Promise<ClaudeQueryLoader | null> {
  try {
    const sdk = await import("@anthropic-ai/claude-agent-sdk");
    return sdk.query as unknown as ClaudeQueryLoader;
  } catch {
    return null;
  }
}

// Allowlists: only these typed fields are read. Everything else is stripped by zod.
const AccountInfoSchema = z.object({
  apiProvider: z.unknown().optional(),
  apiKeySource: z.unknown().optional(),
  subscriptionType: z.unknown().optional(),
});

// Exact API-key members from Claude Agent SDK ApiKeySource (excludes "oauth" and "none").
const KNOWN_API_KEY_SOURCES = new Set([
  "ANTHROPIC_API_KEY",
  "apiKeyHelper",
  "/login managed key",
  "user",
  "project",
  "org",
  "temporary",
]);

/** Explicit non-plan auth: a third-party provider, a known API-key source, or an API-key subscription. */
function isNonPlanAuth(info: z.infer<typeof AccountInfoSchema> | null): boolean {
  if (!info) return false;
  const { apiProvider, apiKeySource, subscriptionType } = info;
  if (apiProvider !== undefined && apiProvider !== null && apiProvider !== "firstParty") return true;
  if (typeof apiKeySource === "string" && KNOWN_API_KEY_SOURCES.has(apiKeySource.trim())) {
    return true;
  }
  return typeof subscriptionType === "string" && /^api[_ -]?key$/i.test(subscriptionType.trim());
}

const UsageSchema = z.object({
  subscription_type: z.unknown().optional(),
  rate_limits_available: z.unknown().optional(),
  rate_limits: z.unknown().optional(),
});

const LimitsSchema = z.object({
  five_hour: z.unknown().optional(),
  seven_day: z.unknown().optional(),
  seven_day_opus: z.unknown().optional(),
  seven_day_sonnet: z.unknown().optional(),
  model_scoped: z.unknown().optional(),
});

const WindowSchema = z.object({
  utilization: z.number().finite().min(0),
  resets_at: z.unknown().optional(),
});

const ScopedSchema = WindowSchema.extend({ display_name: z.unknown().optional() });

function cap(label: string): string {
  return Array.from(label).slice(0, 14).join("").trimEnd();
}

function mapWindows(limits: z.infer<typeof LimitsSchema>): { windows: UsageWindow[]; dropped: number } {
  const windows: UsageWindow[] = [];
  let dropped = 0;

  // A present reset that doesn't parse keeps the row but is reported as incomplete.
  const reset = (raw: unknown): string | null => {
    if (raw === null || raw === undefined) return null;
    const value = normalizeTimestamp(raw, "iso");
    if (value === null) dropped++;
    return value;
  };

  const add = (
    raw: unknown, id: string, label: string, kind: UsageWindow["kind"], durationMins: number, scope: string | null,
  ): void => {
    if (raw === null || raw === undefined) return;
    const parsed = WindowSchema.safeParse(raw);
    const built = parsed.success ? makeWindow({
      id, label, kind, durationMins, scope,
      usedPercent: parsed.data.utilization,
      resetsAt: reset(parsed.data.resets_at),
    }) : null;
    if (built) windows.push(built);
    else dropped++;
  };

  add(limits.five_hour, "five_hour", "5-hour", "5h", 300, null);
  add(limits.seven_day, "seven_day", "weekly", "weekly", 10080, null);
  add(limits.seven_day_opus, "seven_day_opus", "Opus wk", "weekly", 10080, "Opus");
  add(limits.seven_day_sonnet, "seven_day_sonnet", "Sonnet wk", "weekly", 10080, "Sonnet");

  const scoped = limits.model_scoped;
  // Absent coverage is incomplete; an empty array is a complete, empty answer.
  if (!Array.isArray(scoped)) {
    dropped++;
  } else {
    {
      const seen = new Set(windows.map((w) => w.scope?.toLowerCase()).filter((s): s is string => !!s));
      scoped.forEach((raw, index) => {
        const parsed = ScopedSchema.safeParse(raw);
        if (!parsed.success) {
          dropped++;
          return;
        }
        const name = safeLabel(parsed.data.display_name);
        if (name !== null && seen.has(name.toLowerCase())) return;
        const scope = name ?? `model ${index + 1}`;
        seen.add(scope.toLowerCase());
        const built = makeWindow({
          id: `model:${index + 1}`, label: cap(`${scope} wk`), kind: "weekly", durationMins: 10080, scope,
          usedPercent: parsed.data.utilization,
          resetsAt: reset(parsed.data.resets_at),
        });
        if (built) windows.push(built);
        else dropped++;
      });
    }
  }
  return { windows, dropped };
}

export function createClaudeUsage(deps: ClaudeUsageDeps = {}): UsageSource {
  const loadQuery = deps.loadQuery ?? defaultLoadQuery;
  return async (account: UsageAccount, ctx: SourceContext): Promise<UsageReading> => {
    // Stamped when the read completes, not when it starts.
    const readAt = (): string => new Date(ctx.now()).toISOString();
    const unknown = (reason: string) => unknownReading(reason, SOURCE, readAt());
    if (account.command === null) return unknown("Claude isn't installed.");
    if (ctx.signal.aborted) return unknown("couldn't read usage.");

    let sdkQuery: ClaudeQueryLoader | null;
    try {
      sdkQuery = await loadQuery();
    } catch {
      sdkQuery = null;
    }
    if (!sdkQuery) return unknown("install @anthropic-ai/claude-agent-sdk to read Claude usage.");

    const tempDir = mkdtempSync(join(tmpdir(), "rex-usage-claude-"));
    const abort = new AbortController();
    let wake: () => void = () => {};
    const woken = new Promise<void>((resolve) => { wake = resolve; });
    let sup: SupervisedChild | undefined;
    let query: ClaudeUsageQuery | undefined;
    let onAbort: (() => void) | undefined;
    let cleaned: Promise<void> | undefined;

    // Zero turns: this stream never yields. It ends when the read is over or aborted.
    const prompt: AsyncIterable<SDKUserMessage> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          await woken;
          return { done: true, value: undefined };
        },
      }),
    };

    const cleanup = (): Promise<void> => {
      cleaned ??= (async () => {
        if (onAbort) ctx.signal.removeEventListener("abort", onAbort);
        wake();
        abort.abort();
        try { query?.close(); } catch { /* already closed */ }
        // The supervisor outlives the CLI, so the whole group (helpers included) is always reaped.
        await sup?.reap();
        sup?.stdout.destroy();
        sup?.stderr.destroy();
        rmSync(tempDir, { recursive: true, force: true });
      })();
      return cleaned;
    };

    try {
      const failed = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error("aborted"));
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        if (ctx.signal.aborted) onAbort();
      });
      failed.catch(() => {});

      const spawnClaudeCodeProcess = (options: SpawnOptions): SpawnedProcess => {
        const env: NodeJS.ProcessEnv = {};
        for (const [key, value] of Object.entries(options.env)) if (value !== undefined) env[key] = value;
        const proc = spawnSupervised(options.command, options.args, {
          cwd: options.cwd ?? tempDir, env, pipeStdin: true,
        });
        sup = proc;
        proc.stderr.resume();
        proc.stderr.on("error", () => {});
        const events = new EventEmitter();
        const state = { exitCode: null as number | null, killed: false };
        void proc.ended.then((code) => {
          state.exitCode = code;
          events.emit("exit", code, null);
        });
        proc.child.on("error", (error) => events.emit("error", error));
        const spawned = {
          stdin: proc.stdin as NonNullable<SupervisedChild["stdin"]>,
          stdout: proc.stdout,
          get killed() { return state.killed; },
          get exitCode() { return state.exitCode; },
          // The reaper alone signals the group (TERM, then KILL while the leader is verified alive).
          kill: (_signal: NodeJS.Signals): boolean => {
            state.killed = true;
            void proc.reap().catch(() => {});
            return true;
          },
          on: (event: string, listener: (...args: never[]) => void) => { events.on(event, listener as never); },
          once: (event: string, listener: (...args: never[]) => void) => { events.once(event, listener as never); },
          off: (event: string, listener: (...args: never[]) => void) => { events.off(event, listener as never); },
        };
        return spawned as unknown as SpawnedProcess;
      };

      query = sdkQuery({
        prompt,
        options: {
          cwd: tempDir,
          pathToClaudeCodeExecutable: account.command,
          env: claudeEnvironment(account.configDir, ctx.env),
          settingSources: [],
          persistSession: false,
          strictMcpConfig: true,
          mcpServers: {},
          abortController: abort,
          spawnClaudeCodeProcess,
        },
      });
      const q = query;
      // Nothing is read from the output. Drain it so the SDK never blocks.
      void (async () => {
        try { for await (const message of q) void message; } catch { /* ignored */ }
      })();

      const usageMethod = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
      if (typeof usageMethod !== "function") return unknown("this Claude Agent SDK can't read usage.");

      let info: z.infer<typeof AccountInfoSchema> | null = null;
      if (typeof q.accountInfo === "function") {
        const parsed = AccountInfoSchema.safeParse(await Promise.race([q.accountInfo(), failed]));
        if (parsed.success) info = parsed.data;
      }
      // Explicit API-key auth wins over whatever limits the response carries.
      if (isNonPlanAuth(info)) return unknown("Claude isn't on a claude.ai plan: no plan limits.");

      const raw = await Promise.race([usageMethod.call(q, { skipBehaviors: true }), failed]);
      const usage = UsageSchema.safeParse(raw);
      if (!usage.success) return unknown("couldn't read usage.");
      if (usage.data.rate_limits_available === false) {
        return unknown("Claude plan usage isn't available for this sign-in.");
      }

      const sub = safeLabel(usage.data.subscription_type);
      const plan = safeLabel(info?.subscriptionType) ?? (sub !== null ? `Claude ${sub}` : null);

      const limits = LimitsSchema.safeParse(usage.data.rate_limits);
      const { windows, dropped } = limits.success ? mapWindows(limits.data) : { windows: [], dropped: 0 };
      if (windows.length === 0) {
        return { status: "partial", plan, windows: [], reason: "Claude reported no limit windows.", source: SOURCE, readAt: readAt(), asOf: null, flags: [] };
      }
      const partial = dropped > 0;
      return {
        status: partial ? "partial" : "ok", plan, windows,
        reason: partial ? "some usage windows were unavailable." : null,
        source: SOURCE, readAt: readAt(), asOf: null, flags: [],
      };
    } catch {
      return unknown("couldn't read usage.");
    } finally {
      await cleanup();
    }
  };
}

export const claudeUsage: UsageSource = createClaudeUsage();
