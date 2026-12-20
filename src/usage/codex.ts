import { tmpdir } from "node:os";
import { delimiter, dirname } from "node:path";
import { JsonRpc, RpcError } from "../providers/jsonrpc.ts";
import { PACKAGE_VERSION } from "../providers/shared.ts";
import { type SupervisedChild, spawnSupervised } from "../sys/process.ts";
import { abortion, asRecord, safeLabel, type UsageSource, unknownReading, WindowList, windowNames } from "./types.ts";

const SOURCE = "codex app-server";
const PLANS = ["Free", "Go", "Plus", "Pro", "Pro Lite", "Pro Max", "Team", "Business", "Enterprise", "Edu"];
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const present = (value: unknown) => value !== null && value !== undefined;

function planName(planType: unknown): string | null {
  const key = nonEmpty(planType) ? planType.toLowerCase() : "unknown";
  const known = PLANS.find((plan) => plan.replace(" ", "").toLowerCase() === key);
  const safe = key === "unknown" ? null : safeLabel(planType);
  return known ? `ChatGPT ${known}` : safe && `ChatGPT (${safe})`;
}

/** The primary `codex` bucket first, then the per-model buckets in the provider's order. */
function buckets(read: Record<string, unknown>): [string, unknown][] {
  const entries = Object.entries(asRecord(read.rateLimitsByLimitId) ?? {});
  const legacy = asRecord(read.rateLimits);
  const key = nonEmpty(legacy?.limitId) ? legacy.limitId : "codex";
  if (legacy && !entries.some(([k]) => k === "codex" || k === key)) entries.unshift([key, legacy]);
  return entries.sort(([a], [b]) => Number(b === "codex") - Number(a === "codex"));
}

function mapSnapshots(read: Record<string, unknown>) {
  const list = new WindowList();
  let [blocked, scopedIndex, planType] = [read.ordinaryUsageAllowed === false, 0, null as unknown];
  for (const [key, raw] of buckets(read)) {
    const snap = asRecord(raw);
    if (!snap) {
      list.add(null);
      continue;
    }
    if (planType === null && nonEmpty(snap.planType)) planType = snap.planType;
    const reached = present(snap.rateLimitReachedType) && snap.rateLimitReachedType !== "none";
    blocked ||= snap.spendControlReached === true || (!present(read.ordinaryUsageAllowed) && reached);
    const scoped = key !== "codex";
    if (scoped) scopedIndex++;
    const prefix = scoped ? `codex:scoped:${scopedIndex}` : "codex";
    const name = safeLabel(snap.limitName) ?? safeLabel(snap.normalModelSlug) ?? `model ${scopedIndex}`;
    const scope = scoped ? name : null;
    for (const slot of ["primary", "secondary"] as const) {
      if (!present(snap[slot])) continue;
      const w = asRecord(snap[slot]);
      const mins = w?.windowDurationMins ?? null;
      if (!w || (mins !== null && !(typeof mins === "number" && mins > 0 && mins < Infinity))) {
        list.add(null);
        continue;
      }
      const [kind, accountLabel, suffix] = windowNames(mins);
      const base = { id: `${prefix}:${slot}`, label: scoped ? `${scope} ${suffix}` : accountLabel, kind, scope };
      list.parse({ ...base, durationMins: mins }, w.usedPercent, w.resetsAt, "epoch_s");
    }
    if (!present(snap.individualLimit)) continue;
    const spend = asRecord(snap.individualLimit);
    const left = spend?.remainingPercent;
    const base = { id: `${prefix}:spend_cap`, label: "spend cap", kind: "other", durationMins: null, scope } as const;
    if (typeof left === "number" && left >= 0 && left <= 100) list.parse(base, 100 - left, spend?.resetsAt, "epoch_s");
    else list.add(null);
  }
  return { list, blocked, planType };
}

function earlyReason(account: Record<string, unknown>): string | null {
  const signedIn = asRecord(account.account);
  if (!signedIn && account.requiresOpenaiAuth === true) return "Codex is not signed in.";
  return signedIn?.type === "apiKey" ? "Codex uses an API key: no plan limits." : null;
}

function buildReading(accountRead: unknown, limitsRead: unknown, readAt: string) {
  const [account, limits] = [asRecord(accountRead), asRecord(limitsRead)];
  if (!account || !limits) return unknownReading("couldn't read usage.", SOURCE, readAt);
  const early = earlyReason(account);
  if (early) return unknownReading(early, SOURCE, readAt);
  const routed = asRecord(account.workspaceRouting)?.chatgptAccountId;
  if (nonEmpty(routed) && nonEmpty(limits.accountId) && routed !== limits.accountId) {
    return unknownReading("Codex account changed during read.", SOURCE, readAt);
  }
  const { list, blocked, planType } = mapSnapshots(limits);
  const accountPlan = asRecord(account.account)?.planType;
  const plan = planName(nonEmpty(accountPlan) ? accountPlan : planType);
  const base = { plan, source: SOURCE, readAt, asOf: readAt, flags: blocked ? ["blocked" as const] : [] };
  return list.reading(base, "Codex reported no limit windows.");
}

/** Reads limits over `codex app-server` without ever starting a thread or a turn. */
export const codexUsage: UsageSource = async (account, ctx) => {
  const stamp = () => new Date(ctx.now()).toISOString();
  if (account.command === null) return unknownReading("Codex isn't installed.", SOURCE, stamp());
  if (ctx.signal.aborted) return unknownReading("couldn't read usage.", SOURCE, stamp());
  const env = Object.fromEntries(Object.entries(ctx.env).filter(([key]) => !key.startsWith("REX_PACK_")));
  env.PATH = [env.PATH, dirname(process.execPath)].filter(Boolean).join(delimiter);
  if (account.configDir === null) delete env.CODEX_HOME;
  else env.CODEX_HOME = account.configDir;
  const aborted = abortion(ctx.signal);
  let rpc: JsonRpc | undefined;
  let sup: SupervisedChild | undefined;
  try {
    const proc = spawnSupervised(account.command, ["app-server"], { cwd: tmpdir(), env, pipeStdin: true });
    sup = proc;
    proc.stderr.resume().on("error", () => undefined);
    // SAFETY: once the server has ended and its output drained, stop waiting even if a helper holds the pipes.
    const exited = new Promise<never>((_, reject) => {
      void proc.drained.then(() => {
        rpc?.stop(new Error("Codex exited"));
        reject(new Error("codex exited"));
      });
      proc.child.on("error", () => reject(new Error("spawn failed")));
    });
    exited.catch(() => undefined);
    if (!proc.stdin) throw new Error("missing pipes");
    const reject = () => {
      throw new RpcError(-32601, "Method not supported");
    };
    const ignore = () => undefined;
    const server = new JsonRpc(proc.stdout, proc.stdin, { notification: ignore, request: reject, fault: ignore });
    rpc = server;
    const call = (method: string, params: unknown) =>
      Promise.race([server.call(method, params, ctx.timeoutMs), exited, aborted.promise]);
    await call("initialize", { clientInfo: { name: "rex-pack", version: PACKAGE_VERSION } });
    server.notify("initialized");
    const accountRead = await call("account/read", { refreshToken: false });
    const early = earlyReason(asRecord(accountRead) ?? {});
    if (early) return unknownReading(early, SOURCE, stamp());
    const limitsRead = await call("account/rateLimits/read", { excludeResetCreditDetails: true });
    return buildReading(accountRead, limitsRead, stamp());
  } catch {
    return unknownReading("couldn't read usage.", SOURCE, stamp());
  } finally {
    aborted.dispose();
    rpc?.stop(new Error("Codex usage read finished"));
    sup?.stdin?.end();
    await sup?.reap();
    sup?.stdout.destroy();
    sup?.stderr.destroy();
  }
};
