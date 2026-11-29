// Codex plan usage via `codex app-server`. Reads limits only: never starts a thread or a turn.

import { tmpdir } from "node:os";
import { delimiter, dirname } from "node:path";
import { z } from "zod";
import { JsonRpc, RpcError } from "../providers/jsonrpc.ts";
import { spawnSupervised, type SupervisedChild } from "./cli-sources.ts";
import {
  makeWindow, normalizeTimestamp, safeLabel, unknownReading, windowNames,
  type SourceContext, type UsageAccount, type UsageReading, type UsageSource, type UsageWindow,
} from "./types.ts";

const SOURCE = "codex app-server";

const PLAN_NAMES: Record<string, string | null> = {
  free: "ChatGPT Free", go: "ChatGPT Go", plus: "ChatGPT Plus", pro: "ChatGPT Pro",
  prolite: "ChatGPT Pro Lite", promax: "ChatGPT Pro Max", team: "ChatGPT Team",
  business: "ChatGPT Business", enterprise: "ChatGPT Enterprise", edu: "ChatGPT Edu", unknown: null,
};

// Allowlists. zod strips unknown keys, so nothing else survives parsing.
const AccountReadSchema = z.object({
  account: z.object({ type: z.string().optional(), planType: z.string().nullish() }).nullish(),
  requiresOpenaiAuth: z.boolean().nullish(),
  workspaceRouting: z.object({ chatgptAccountId: z.unknown().optional() }).nullish(),
});

const RateLimitsSchema = z.object({
  accountId: z.unknown().optional(),
  ordinaryUsageAllowed: z.boolean().nullish(),
  rateLimits: z.unknown().optional(),
  rateLimitsByLimitId: z.unknown().optional(),
});

const WindowSchema = z.object({
  usedPercent: z.number().finite().min(0),
  windowDurationMins: z.number().finite().positive().nullish(),
  resetsAt: z.unknown().optional(),
});

const SpendSchema = z.object({
  remainingPercent: z.number().finite().min(0).max(100),
  resetsAt: z.unknown().optional(),
});

const SnapshotSchema = z.object({
  limitName: z.unknown().optional(),
  normalModelSlug: z.unknown().optional(),
  primary: z.unknown().optional(),
  secondary: z.unknown().optional(),
  individualLimit: z.unknown().optional(),
  planType: z.unknown().optional(),
  rateLimitReachedType: z.unknown().optional(),
  spendControlReached: z.unknown().optional(),
});
type Snapshot = z.infer<typeof SnapshotSchema>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function planName(planType: unknown): string | null {
  if (typeof planType !== "string" || planType.length === 0) return null;
  const key = planType.toLowerCase();
  if (Object.hasOwn(PLAN_NAMES, key)) return PLAN_NAMES[key] ?? null;
  const safe = safeLabel(planType);
  return safe === null ? null : `ChatGPT (${safe})`;
}

function cap(label: string): string {
  return Array.from(label).slice(0, 14).join("").trimEnd();
}

interface Mapped {
  windows: UsageWindow[];
  dropped: number;
  blocked: boolean;
  planType: unknown;
}

/** Null/absent means no reset; a present value that doesn't parse is reported as incomplete. */
function reset(raw: unknown): { value: string | null; bad: boolean } {
  if (raw === null || raw === undefined) return { value: null, bad: false };
  const value = normalizeTimestamp(raw, "epoch_s");
  return { value, bad: value === null };
}

function mapSnapshots(read: z.infer<typeof RateLimitsSchema>): Mapped {
  const entries: { key: string; raw: unknown }[] = [];
  const byId = isRecord(read.rateLimitsByLimitId) ? read.rateLimitsByLimitId : null;
  if (byId) for (const [key, raw] of Object.entries(byId)) entries.push({ key, raw });
  if (entries.length === 0 || !entries.some((e) => e.key === "codex")) {
    if (isRecord(read.rateLimits)) {
      const id = read.rateLimits.limitId;
      const key = nonEmptyString(id) ? id : "codex";
      if (!entries.some((e) => e.key === key)) entries.unshift({ key, raw: read.rateLimits });
    }
  }
  // Primary bucket first, then the others in the provider's order.
  entries.sort((a, b) => Number(b.key === "codex") - Number(a.key === "codex"));

  const windows: UsageWindow[] = [];
  let dropped = 0;
  let blocked = false;
  let planType: unknown = null;
  let scopedIndex = 0;
  const allowedNull = read.ordinaryUsageAllowed === undefined || read.ordinaryUsageAllowed === null;

  for (const { key, raw } of entries) {
    const parsed = SnapshotSchema.safeParse(raw);
    if (!parsed.success) {
      dropped++;
      continue;
    }
    const snap: Snapshot = parsed.data;
    if (planType === null && nonEmptyString(snap.planType)) planType = snap.planType;
    if (snap.spendControlReached === true) blocked = true;
    if (allowedNull && snap.rateLimitReachedType !== null && snap.rateLimitReachedType !== undefined
      && snap.rateLimitReachedType !== "none") blocked = true;

    const scoped = key !== "codex";
    let scope: string | null = null;
    let prefix = "codex";
    if (scoped) {
      scopedIndex++;
      prefix = `codex:scoped:${scopedIndex}`;
      scope = safeLabel(snap.limitName) ?? safeLabel(snap.normalModelSlug) ?? `model ${scopedIndex}`;
    }

    for (const slot of ["primary", "secondary"] as const) {
      const value = snap[slot];
      if (value === null || value === undefined) continue;
      const w = WindowSchema.safeParse(value);
      if (!w.success) {
        dropped++;
        continue;
      }
      const mins = w.data.windowDurationMins ?? null;
      const [kind, accountLabel, suffix] = windowNames(mins);
      const r = reset(w.data.resetsAt);
      if (r.bad) dropped++;
      const built = makeWindow({
        id: `${prefix}:${slot}`,
        label: scoped ? cap(`${scope} ${suffix}`) : accountLabel,
        kind, durationMins: mins, scope,
        usedPercent: w.data.usedPercent,
        resetsAt: r.value,
      });
      if (built) windows.push(built);
      else dropped++;
    }

    const limitValue = snap.individualLimit;
    if (limitValue !== null && limitValue !== undefined) {
      const s = SpendSchema.safeParse(limitValue);
      const r = s.success ? reset(s.data.resetsAt) : { value: null, bad: false };
      if (r.bad) dropped++;
      const built = s.success ? makeWindow({
        id: `${prefix}:spend_cap`, label: "spend cap", kind: "other", durationMins: null, scope,
        usedPercent: 100 - s.data.remainingPercent,
        resetsAt: r.value,
      }) : null;
      if (built) windows.push(built);
      else dropped++;
    }
  }
  if (read.ordinaryUsageAllowed === false) blocked = true;
  return { windows, dropped, blocked, planType };
}

function buildReading(accountRead: unknown, limitsRead: unknown, readAt: string): UsageReading {
  const account = AccountReadSchema.safeParse(accountRead);
  const limits = RateLimitsSchema.safeParse(limitsRead);
  if (!account.success || !limits.success) return unknownReading("couldn't read usage.", SOURCE, readAt);

  if (!account.data.account && account.data.requiresOpenaiAuth === true) {
    return unknownReading("Codex is not signed in.", SOURCE, readAt);
  }
  if (account.data.account?.type === "apiKey") {
    return unknownReading("Codex uses an API key: no plan limits.", SOURCE, readAt);
  }
  // Compared here only. Never exported.
  const routed = account.data.workspaceRouting?.chatgptAccountId;
  const reported = limits.data.accountId;
  if (nonEmptyString(routed) && nonEmptyString(reported) && routed !== reported) {
    return unknownReading("Codex account changed during read.", SOURCE, readAt);
  }

  const mapped = mapSnapshots(limits.data);
  const accountPlan = account.data.account?.planType;
  const plan = nonEmptyString(accountPlan) ? planName(accountPlan) : planName(mapped.planType);
  const flags: UsageReading["flags"] = mapped.blocked ? ["blocked"] : [];
  if (mapped.windows.length === 0) {
    return { status: "partial", plan, windows: [], reason: "Codex reported no limit windows.", source: SOURCE, readAt, asOf: readAt, flags };
  }
  const partial = mapped.dropped > 0;
  return {
    status: partial ? "partial" : "ok", plan, windows: mapped.windows,
    reason: partial ? "some usage windows were unavailable." : null,
    source: SOURCE, readAt, asOf: readAt, flags,
  };
}

export function createCodexUsage(): UsageSource {
  return async (account: UsageAccount, ctx: SourceContext): Promise<UsageReading> => {
    // Stamped when the read completes, not when it starts.
    const stamp = (): string => new Date(ctx.now()).toISOString();
    if (account.command === null) return unknownReading("Codex isn't installed.", SOURCE, stamp());
    if (ctx.signal.aborted) return unknownReading("couldn't read usage.", SOURCE, stamp());

    const env: NodeJS.ProcessEnv = { ...ctx.env };
    for (const key of Object.keys(env)) if (key.startsWith("REX_PACK_")) delete env[key];
    env.PATH = [env.PATH, dirname(process.execPath)].filter(Boolean).join(delimiter);
    if (account.configDir === null) delete env.CODEX_HOME;
    else env.CODEX_HOME = account.configDir;

    let onAbort: (() => void) | undefined;
    let rpc: JsonRpc | undefined;
    let sup: SupervisedChild | undefined;
    let cleaned: Promise<void> | undefined;

    const cleanup = (): Promise<void> => {
      cleaned ??= (async () => {
        if (onAbort) ctx.signal.removeEventListener("abort", onAbort);
        rpc?.stop(new Error("Codex usage read finished"));
        try { sup?.stdin?.end(); } catch { /* already closed */ }
        await sup?.reap();
        sup?.stdout.destroy();
        sup?.stderr.destroy();
      })();
      return cleaned;
    };

    try {
      const proc = spawnSupervised(account.command, ["app-server"], { cwd: tmpdir(), env, pipeStdin: true });
      sup = proc;
      proc.stderr.on("data", () => {});
      proc.stderr.on("error", () => {});
      const failed = new Promise<never>((_, reject) => {
        // The server is gone (even if a helper still holds its pipes): stop waiting right away.
        void proc.ended.then(async () => {
          // Let already-written output drain; a helper holding the pipe open can't stall us.
          await new Promise<void>((done) => {
            const timer = setTimeout(done, 150);
            proc.stdout.once("end", () => { clearTimeout(timer); done(); });
          });
          rpc?.stop(new Error("Codex exited"));
          reject(new Error("codex exited"));
        });
        proc.child.on("error", () => reject(new Error("spawn failed")));
        onAbort = () => reject(new Error("aborted"));
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        if (ctx.signal.aborted) onAbort();
      });
      failed.catch(() => {});
      if (!proc.stdin) throw new Error("missing pipes");

      const server = new JsonRpc(proc.stdout, proc.stdin, {
        notification: () => {},
        request: () => { throw new RpcError(-32601, "Method not supported"); },
        fault: (error) => { void error; },
      });
      rpc = server;
      const call = (method: string, params: unknown) =>
        Promise.race([server.call(method, params, ctx.timeoutMs), failed]);

      await call("initialize", { clientInfo: { name: "rex-pack", version: "0.1.0" } });
      server.notify("initialized");
      const accountRead = await call("account/read", { refreshToken: false });
      const parsedAccount = AccountReadSchema.safeParse(accountRead);
      if (parsedAccount.success) {
        const early = !parsedAccount.data.account && parsedAccount.data.requiresOpenaiAuth === true
          ? "Codex is not signed in."
          : parsedAccount.data.account?.type === "apiKey" ? "Codex uses an API key: no plan limits." : null;
        if (early) return unknownReading(early, SOURCE, stamp());
      }
      const limitsRead = await call("account/rateLimits/read", { excludeResetCreditDetails: true });
      return buildReading(accountRead, limitsRead, stamp());
    } catch {
      return unknownReading("couldn't read usage.", SOURCE, stamp());
    } finally {
      await cleanup();
    }
  };
}

export const codexUsage: UsageSource = createCodexUsage();
