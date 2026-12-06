import { tmpdir } from "node:os";
import { runSupervised } from "../sys/process.ts";
import * as T from "./types.ts";

const { asRecord, capLabel, makeWindowFromFraction, parseReset, safeLabel, unknownReading, WindowList } = T;
type Overrides = Record<string, string | null>;

async function runReadOnly(command: string, args: string[], ctx: T.SourceContext, set: Overrides = {}) {
  const env = Object.fromEntries(Object.entries(ctx.env).filter(([key]) => !key.startsWith("REX_PACK_")));
  for (const [key, value] of Object.entries(set)) {
    if (value === null) delete env[key];
    else env[key] = value;
  }
  const [output, { timeoutMs, signal }] = [{ cap: 256 * 1024, keep: "stop" } as const, ctx];
  const run = await runSupervised(command, args, { cwd: tmpdir(), env, timeoutMs, signal, output });
  return { ...run, aborted: run.timedOut || run.aborted || run.overflowed, text: `${run.stdout}\n${run.stderr}` };
}

const readAt = (ctx: T.SourceContext) => new Date(ctx.now()).toISOString();
const failWith = (source: string, ctx: T.SourceContext) => (reason: string) =>
  unknownReading(reason, source, readAt(ctx));
const COULDNT_READ = "couldn't read usage.";

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const AGY_VERSION_RE = /^(?:agy[ \t]+)?v?(\d+)\.(\d+)\.(\d+)$/;
const AGY_WINDOWS = new Map<unknown, [string, number, string, T.WindowKind]>([
  ["5h", ["5h", 300, "5h", "5h"]],
  ["weekly", ["weekly", 10080, "wk", "weekly"]],
  ["daily", ["day", 1440, "day", "daily"]],
  ["day", ["day", 1440, "day", "daily"]],
]);
const KEY = String.raw`(?:a|an|the)?\s*(?:GEMINI_API_KEY|api[ _-]?key)\b`;
const USE = String.raw`(?:\/usage|usage|quota)\s+`;
const AGY_API_KEY_RE = new RegExp(
  String.raw`(?:^|\r?\n)[ \t]*(?:error:[ \t]*)?(?:GEMINI_API_KEY\s+(?:is|was)\s+set\b|using\s+${KEY}|` +
    String.raw`${USE}(?:is\s+)?not\s+available\s+(?:with|when\s+using)\s+${KEY}|${USE}cannot\s+be\s+used\s+with\s+[^\n]*api[ _-]?key|` +
    String.raw`api[ _-]?key\s+mode\s+(?:is\s+)?(?:active|enabled|in\s+use)\b)`,
  "i",
);
const AGY_API_KEY_NEGATED_RE = /\b(?:disabled|not set|unset|missing|not using|without|no api key)\b/i;

/** Exactly one version line at or above 1.1.11, the first agy that answers /usage without a turn. */
function agyVersionOk(stdout: string): boolean | null {
  const trimmed = stdout.replace(/^[ \t]+/, "").replace(/[ \t\r\n]+$/, "");
  const m = /[\r\n]/.test(trimmed) ? null : AGY_VERSION_RE.exec(trimmed);
  if (!m) return null;
  const [major, minor, patch] = m.slice(1).map(Number) as [number, number, number];
  return major !== 1 ? major > 1 : minor !== 1 ? minor > 1 : patch >= 11;
}

function agyWindows(groups: unknown[]): T.WindowList {
  const list = new WindowList();
  groups.forEach((raw, g) => {
    const group = asRecord(raw);
    const buckets: unknown[] | null = Array.isArray(group?.buckets) ? group.buckets : null;
    if (!buckets) list.add(null);
    const scope = safeLabel(group?.name) ?? `group ${g + 1}`;
    const base = scope.replace(/\s+models$/i, "").replace(/\s+and\s+/gi, "+");
    buckets?.forEach((value, b) => {
      const bucket = asRecord(value) ?? {};
      const hit = AGY_WINDOWS.get(bucket.window);
      const [fallback, named] = [`agy:group:${g + 1}:${b + 1}`, `agy:group:${g + 1}:${hit?.[0]}`];
      const id = !hit || list.windows.some((w) => w.id === named) ? fallback : named;
      const [mins, suffix, kind] = hit ? [hit[1], hit[2], hit[3]] : [null, "win", "other" as const];
      const label = `${capLabel(base, Math.max(1, 13 - suffix.length))} ${suffix}`;
      const epochZero = typeof bucket.reset_time === "string" && Date.parse(bucket.reset_time) === 0;
      const reset = parseReset(epochZero ? null : bucket.reset_time, "iso");
      const common = { id, label, kind, durationMins: mins, scope, resetsAt: reset.value };
      list.add(
        makeWindowFromFraction({ ...common, remainingFraction: bucket.remaining_fraction as number }),
        reset.bad,
      );
    });
  });
  return list;
}

export const agyUsage: T.UsageSource = async (account, ctx) => {
  const fail = failWith("agy /usage", ctx);
  if (account.customCommand) return fail("custom agy command isn't probed for safety.");
  if (!account.command) return fail("agy isn't installed.");
  const version = await runReadOnly(account.command, ["--version"], ctx);
  const ok = version.code === 0 && !version.aborted ? agyVersionOk(version.stdout) : null;
  if (ok === null) return fail("couldn't verify the agy version, so usage wasn't read.");
  if (!ok) return fail("agy can't report usage without a turn (needs 1.1.11 or later).");
  const run = await runReadOnly(account.command, ["-p", "/usage", "--output-format", "json"], ctx);
  if (run.aborted) return fail(COULDNT_READ);
  const apiKey = AGY_API_KEY_RE.test(run.text) && !AGY_API_KEY_NEGATED_RE.test(run.text);
  if (run.code === 2 && apiKey) return fail("agy uses an API key: no account quota.");
  const parsed = run.code === 0 ? asRecord(parseJson(run.stdout)) : undefined;
  if (!parsed) return fail(COULDNT_READ);
  const command = asRecord(parsed.command);
  // SAFETY: a reply that spent a turn or tokens is a model answer, not the /usage command's data.
  if (parsed.num_turns !== 0 || asRecord(parsed.usage)?.total_tokens !== 0 || command?.name !== "usage") {
    return fail("agy answered /usage with a model turn, so rex-pack ignored it.");
  }
  const groups = asRecord(command.data)?.groups;
  const list = Array.isArray(groups) ? agyWindows(groups) : new WindowList();
  return list.reading({ plan: null, source: "agy /usage", readAt: readAt(ctx), asOf: null, flags: [] }, null);
};

export const museUsage: T.UsageSource = async (account, ctx) => {
  const fail = failWith("muse usage", ctx);
  if (!account.command) return fail("Muse isn't installed.");
  const run = await runReadOnly(account.command, ["usage", "--json"], ctx);
  if (run.aborted) return fail(COULDNT_READ);
  if (/not logged in/i.test(run.text)) return fail("Muse is not signed in.");
  const parsed = run.code === 0 ? asRecord(parseJson(run.stdout)) : undefined;
  if (parsed?.schemaVersion !== 1 || !("allowance" in parsed)) return fail(COULDNT_READ);
  if (parsed.allowance === null) return fail("Muse reported no allowance.");
  const allowance = asRecord(parsed.allowance);
  if (!allowance) return fail(COULDNT_READ);
  const list = new WindowList();
  for (const weekly of [false, true]) {
    const w = allowance[weekly ? "weekly" : "window"];
    if (w === null || w === undefined) continue;
    const raw = asRecord(w);
    const five = !weekly && raw?.windowDurationMins === 300;
    const [id, label] = weekly ? ["muse:weekly", "weekly"] : ["muse:window", five ? "5-hour" : "window"];
    const fiveHour = five ? (["5h", 300] as const) : (["other", null] as const);
    const [kind, durationMins] = weekly ? (["weekly", 10080] as const) : fiveHour;
    if (!raw || parseReset(raw.resetsAtMs, "epoch_ms").bad) list.add(null);
    else list.parse({ id, label, kind, durationMins, scope: null }, raw.usedPercent, raw.resetsAtMs, "epoch_ms");
  }
  const asOf = parseReset(allowance.asOfMs, "epoch_ms").value;
  return list.reading(
    { plan: safeLabel(allowance.tier), source: "muse usage", readAt: readAt(ctx), asOf, flags: [] },
    null,
  );
};

const GROK_REFUSALS: [RegExp, string][] = [
  [/can't show your plan's usage here yet|\/usage inside grok/i, "grok shows plan usage only inside its TUI (/usage)."],
  [/managed by your team/i, "grok usage limits are managed by your team."],
  [/not (?:logged|signed) in/i, "grok is not signed in."],
];

export const grokUsage: T.UsageSource = async (account, ctx) => {
  const fail = failWith("grok usage", ctx);
  if (!account.command) return fail("grok isn't installed.");
  const run = await runReadOnly(account.command, ["usage", "--json"], ctx, { GROK_HOME: account.configDir });
  if (run.aborted) return fail(COULDNT_READ);
  const refusal = GROK_REFUSALS.find(([pattern]) => pattern.test(run.text));
  if (refusal) return fail(refusal[1]);
  const json = run.code === 0 && parseJson(run.stdout) !== undefined;
  return fail(json ? "grok's usage format isn't verified yet." : COULDNT_READ);
};

export const piUsage = T.unsupportedSource("pi");
export const opencodeUsage = T.unsupportedSource("opencode");
