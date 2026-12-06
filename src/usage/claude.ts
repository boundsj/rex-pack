import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKMessage, SDKUserMessage, SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { claudeEnvironment } from "../providers/claude-auth.ts";
import { type SupervisedChild, spawnSupervised } from "../sys/process.ts";
import { abortion, asRecord, safeLabel, type UsageSource, unknownReading, WindowList } from "./types.ts";

const SOURCE = "Claude SDK";
/** The slice of the SDK's Query that usage needs. */
export interface ClaudeUsageQuery extends AsyncIterable<SDKMessage> {
  accountInfo?(): Promise<unknown>;
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?(opts?: { skipBehaviors?: boolean }): Promise<unknown>;
  close(): void;
}
type QueryParams = { prompt: AsyncIterable<SDKUserMessage>; options: Options };
export type ClaudeQueryLoader = (params: QueryParams) => ClaudeUsageQuery;
export type ClaudeUsageDeps = { loadQuery?: () => Promise<ClaudeQueryLoader | null> };

const defaultLoadQuery = () =>
  import("@anthropic-ai/claude-agent-sdk").then((sdk) => sdk.query as unknown as ClaudeQueryLoader);
/** The SDK's ApiKeySource members that mean an API key (not "oauth" or "none"). */
const API_KEY_SOURCES = "ANTHROPIC_API_KEY|apiKeyHelper|/login managed key|user|project|org|temporary".split("|");

function isNonPlanAuth(info: Record<string, unknown> | undefined): boolean {
  const { apiProvider, apiKeySource, subscriptionType } = info ?? {};
  if (apiProvider !== undefined && apiProvider !== null && apiProvider !== "firstParty") return true;
  if (typeof apiKeySource === "string" && API_KEY_SOURCES.includes(apiKeySource.trim())) return true;
  return typeof subscriptionType === "string" && /^api[_ -]?key$/i.test(subscriptionType.trim());
}

const FIXED_WINDOWS = [
  ["five_hour", "5-hour", "5h", 300, null],
  ["seven_day", "weekly", "weekly", 10080, null],
  ["seven_day_opus", "Opus wk", "weekly", 10080, "Opus"],
  ["seven_day_sonnet", "Sonnet wk", "weekly", 10080, "Sonnet"],
] as const;

function mapWindows(limits: Record<string, unknown>): WindowList {
  const list = new WindowList();
  for (const [id, label, kind, durationMins, scope] of FIXED_WINDOWS) {
    const raw = limits[id];
    const w = asRecord(raw);
    if (raw !== null && raw !== undefined)
      list.parse({ id, label, kind, durationMins, scope }, w?.utilization, w?.resets_at, "iso");
  }
  // INVARIANT: absent model_scoped coverage is incomplete; an empty array is a complete, empty answer.
  if (!Array.isArray(limits.model_scoped)) {
    list.dropped++;
    return list;
  }
  const seen = new Set(list.windows.flatMap((w) => (w.scope ? [w.scope.toLowerCase()] : [])));
  limits.model_scoped.forEach((value: unknown, index: number) => {
    const raw = asRecord(value);
    if (!raw || typeof raw.utilization !== "number" || !(raw.utilization >= 0 && raw.utilization < Infinity)) {
      list.add(null);
      return;
    }
    const name = safeLabel(raw.display_name);
    if (name !== null && seen.has(name.toLowerCase())) return;
    const scope = name ?? `model ${index + 1}`;
    seen.add(scope.toLowerCase());
    const base = { id: `model:${index + 1}`, label: `${scope} wk`, kind: "weekly" as const, scope };
    list.parse({ ...base, durationMins: 10080 }, raw.utilization, raw.resets_at, "iso");
  });
  return list;
}

function interpret(info: Record<string, unknown> | undefined, raw: unknown, readAt: string) {
  const usage = asRecord(raw);
  if (!usage) return unknownReading("couldn't read usage.", SOURCE, readAt);
  if (usage.rate_limits_available === false) {
    return unknownReading("Claude plan usage isn't available for this sign-in.", SOURCE, readAt);
  }
  const sub = safeLabel(usage.subscription_type);
  const plan = safeLabel(info?.subscriptionType) ?? (sub !== null ? `Claude ${sub}` : null);
  const limits = asRecord(usage.rate_limits);
  const list = limits ? mapWindows(limits) : new WindowList();
  return list.reading({ plan, source: SOURCE, readAt, asOf: null, flags: [] }, "Claude reported no limit windows.");
}

/** SAFETY: only the supervisor's reaper signals the group (TERM, then KILL while the leader is verified alive). */
function supervisedSpawn(tempDir: string, onChild: (child: SupervisedChild) => void) {
  return (options: SpawnOptions): SpawnedProcess => {
    const env = Object.fromEntries(Object.entries(options.env).filter(([, value]) => value !== undefined));
    const proc = spawnSupervised(options.command, options.args, { cwd: options.cwd ?? tempDir, env, pipeStdin: true });
    onChild(proc);
    proc.stderr.resume().on("error", () => undefined);
    const events = new EventEmitter();
    const state = { stdin: proc.stdin, stdout: proc.stdout, exitCode: null as number | null, killed: false };
    void proc.ended.then((code) => {
      state.exitCode = code;
      events.emit("exit", code, null);
    });
    proc.child.on("error", (error) => events.emit("error", error));
    const kill = () => {
      state.killed = true;
      void proc.reap().catch(() => undefined);
      return true;
    };
    const bind = (method: "on" | "once" | "off") => (event: string, fn: () => void) => events[method](event, fn);
    return Object.assign(state, { kill, on: bind("on"), once: bind("once"), off: bind("off") }) as never;
  };
}

/** Claude plan usage through the Agent SDK with zero turns; never a ~/.claude.json fallback. */
export function createClaudeUsage(deps: ClaudeUsageDeps = {}): UsageSource {
  const loadQuery = deps.loadQuery ?? defaultLoadQuery;
  return async (account, ctx) => {
    const unknown = (reason: string) => unknownReading(reason, SOURCE, new Date(ctx.now()).toISOString());
    if (account.command === null) return unknown("Claude isn't installed.");
    if (ctx.signal.aborted) return unknown("couldn't read usage.");
    const sdkQuery = await loadQuery().catch(() => null);
    if (!sdkQuery) return unknown("install @anthropic-ai/claude-agent-sdk to read Claude usage.");
    const tempDir = mkdtempSync(join(tmpdir(), "rex-usage-claude-"));
    const abortController = new AbortController();
    const aborted = abortion(ctx.signal);
    const ended = abortion(abortController.signal).promise.catch(() => ({ done: true as const, value: undefined }));
    const prompt: AsyncIterable<SDKUserMessage> = { [Symbol.asyncIterator]: () => ({ next: () => ended }) };
    let sup: SupervisedChild | undefined;
    let query: ClaudeUsageQuery | undefined;
    try {
      const options: Options = {
        cwd: tempDir,
        pathToClaudeCodeExecutable: account.command,
        env: claudeEnvironment(account.configDir, ctx.env),
        settingSources: [],
        persistSession: false,
        strictMcpConfig: true,
        mcpServers: {},
        abortController,
        spawnClaudeCodeProcess: supervisedSpawn(tempDir, (child) => {
          sup = child;
        }),
      };
      const q = sdkQuery({ prompt, options });
      query = q;
      void (async () => {
        for await (const message of q) void message;
      })().catch(() => undefined);
      const usageMethod = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
      if (typeof usageMethod !== "function") return unknown("this Claude Agent SDK can't read usage.");
      const info = q.accountInfo ? asRecord(await Promise.race([q.accountInfo(), aborted.promise])) : undefined;
      if (isNonPlanAuth(info)) return unknown("Claude isn't on a claude.ai plan: no plan limits.");
      const raw = await Promise.race([usageMethod.call(q, { skipBehaviors: true }), aborted.promise]);
      return interpret(info, raw, new Date(ctx.now()).toISOString());
    } catch {
      return unknown("couldn't read usage.");
    } finally {
      aborted.dispose();
      abortController.abort();
      await new Promise<void>((done) => done(query?.close())).catch(() => undefined);
      await sup?.reap();
      sup?.stdout.destroy();
      sup?.stderr.destroy();
      rmSync(tempDir, { recursive: true, force: true });
    }
  };
}

export const claudeUsage: UsageSource = createClaudeUsage();
