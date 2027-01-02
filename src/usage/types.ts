import { z } from "zod";
import type { ProviderId } from "../protocol/common.ts";

export { asRecord } from "../providers/shared.ts";
export { safeLabel, sanitizeConfigText } from "../secrets.ts";

/** Chart accent per usage provider, in display order. */
export const USAGE_ACCENTS = {
  claude: "38;5;208",
  codex: "38;5;252",
  agy: "38;5;33",
  grok: "38;5;141",
  opencode: "38;5;75",
  pi: "38;5;178",
  muse: "38;5;213",
  dsh: "38;5;69",
} satisfies Record<ProviderId, string>;
export const LOCAL_ACCENT = "38;5;108";
export type UsageProvider = keyof typeof USAGE_ACCENTS;
export const USAGE_PROVIDERS = Object.keys(USAGE_ACCENTS) as [UsageProvider, ...UsageProvider[]];
export const isUsageProvider = (name: string): name is UsageProvider => Object.hasOwn(USAGE_ACCENTS, name);
export const STALE_AFTER_MS = 15 * 60_000;
export const [LOW_LEFT, MID_LEFT] = [20, 50];
export const COULDNT_READ = "couldn't read usage.";
const text = z.string().nullable();
const percent = z.number().finite().min(0).max(100);
export const UsageWindowSchema = z.strictObject({
  id: z.string().min(1),
  label: z.string().min(1),
  kind: z.enum(["5h", "daily", "weekly", "monthly", "other"]),
  durationMins: z.number().finite().nullable(),
  scope: text,
  usedPercent: z.number().finite().min(0),
  leftPercent: percent,
  resetsAt: text,
});
export const UsageGroupSchema = z.strictObject({
  title: z.string(),
  provider: z.enum(USAGE_PROVIDERS),
  workers: z.array(z.strictObject({ name: z.string(), model: z.string() })),
  status: z.enum(["ok", "partial", "unknown", "local"]),
  plan: text,
  windows: z.array(UsageWindowSchema),
  reason: text,
  source: text,
  readAt: text,
  asOf: text,
  flags: z.array(z.enum(["cached", "stale", "blocked"])),
  minLeftPercent: percent.nullable(),
});
export const UsageReportSchema = z.strictObject({
  version: z.literal(1),
  generatedAt: z.string(),
  groups: z.array(UsageGroupSchema),
});
export type UsageWindow = z.infer<typeof UsageWindowSchema>;
export type WindowKind = UsageWindow["kind"];
export type UsageGroup = z.infer<typeof UsageGroupSchema>;
export type UsageReading = Omit<UsageGroup, "title" | "provider" | "workers" | "minLeftPercent">;
export type UsageReport = z.infer<typeof UsageReportSchema>;

/** One account several saved workers share, probed once. `key` groups them and is never printed. */
export interface UsageAccount {
  key: string;
  provider: UsageProvider;
  title: string;
  command: string | null;
  configDir: string | null;
  customCommand: boolean;
  hasExtraArgs: boolean;
  workers: { name: string; model: string | null }[];
  declared: "local" | null;
}

/** INVARIANT: a source kills its child process group when `signal` aborts. */
export type SourceContext = { timeoutMs: number; signal: AbortSignal; now: () => number; env: NodeJS.ProcessEnv };
export type UsageSource = (account: UsageAccount, ctx: SourceContext) => Promise<UsageReading>;
export type SourceRegistry = Record<UsageProvider, UsageSource>;

const round2 = (n: number) => Math.round(n * 100) / 100;
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
export const stampOf = (ctx: { now: () => number }) => new Date(ctx.now()).toISOString();
export const capLabel = (label: string, max = 14) => Array.from(label).slice(0, max).join("").trimEnd();

export function makeWindow(input: Omit<UsageWindow, "leftPercent">): UsageWindow | null {
  const used = input.usedPercent;
  if (!finite(used) || used < 0) return null;
  const leftPercent = Math.min(100, Math.max(0, round2(100 - used)));
  return { ...input, label: capLabel(input.label), usedPercent: round2(used), leftPercent };
}

/** From a 0..1 remaining fraction, without float artifacts (0.58 is 58, not 57.99). */
type FractionInput = Omit<UsageWindow, "usedPercent" | "leftPercent"> & { remainingFraction: number };
export function makeWindowFromFraction(input: FractionInput): UsageWindow | null {
  const { remainingFraction: left, ...rest } = input;
  if (!finite(left) || left < 0 || left > 1) return null;
  const leftPercent = Math.round(left * 10000) / 100;
  return { ...rest, usedPercent: round2(100 - leftPercent), leftPercent };
}

/** [kind, account-wide label, scoped suffix] for a window length. */
export function windowNames(mins: number | null): [WindowKind, string, string] {
  if (!finite(mins) || mins <= 0) return ["other", "window", "win"];
  if (mins === 300) return ["5h", "5-hour", "5h"];
  if (mins === 1440) return ["daily", "daily", "day"];
  if (mins === 10080) return ["weekly", "weekly", "wk"];
  const label = mins % 1440 === 0 ? `${mins / 1440}d` : `${Math.round((mins / 60) * 10) / 10}h`;
  return ["other", label, label];
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i;
type TimeUnit = "iso" | "epoch_s" | "epoch_ms";

function validIso(input: string): boolean {
  const m = ISO_RE.exec(input);
  if (!m) return false;
  const [Y, M, D, hh, mm, ss] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const cal = new Date(Date.UTC(Y, M - 1, D));
  return hh < 24 && mm < 60 && ss < 60 && cal.getUTCMonth() === M - 1 && cal.getUTCDate() === D;
}

/** A UTC ISO string for a plausible timestamp (1971..2100), else null. Never throws. */
export function normalizeTimestamp(input: unknown, unit?: TimeUnit): string | null {
  const epoch = finite(input) && Math.abs(input) < 1e11 ? "epoch_s" : "epoch_ms";
  const mode = unit ?? (typeof input === "string" ? "iso" : epoch);
  let ms = Number.NaN;
  if (mode === "iso" && typeof input === "string" && validIso(input.trim())) ms = Date.parse(input.trim());
  else if (mode !== "iso" && finite(input)) ms = mode === "epoch_s" ? input * 1000 : input;
  return ms >= Date.UTC(1971, 0, 1) && ms < Date.UTC(2100, 0, 1) ? new Date(ms).toISOString() : null;
}

/** An absent reset is no reset; a present one that doesn't parse is `bad`. */
export function parseReset(raw: unknown, unit: TimeUnit): { value: string | null; bad: boolean } {
  if (raw === null || raw === undefined) return { value: null, bad: false };
  const value = normalizeTimestamp(raw, unit);
  return { value, bad: value === null };
}

export function unknownReading(reason: string, source: string | null = null, at: string | null = null): UsageReading {
  return { status: "unknown", plan: null, windows: [], reason, source, readAt: at, asOf: null, flags: [] };
}

type WindowBase = Omit<UsageWindow, "usedPercent" | "leftPercent" | "resetsAt">;
/** Windows read so far: one that doesn't parse, or a present reset that doesn't, makes the reading partial. */
export class WindowList {
  readonly windows: UsageWindow[] = [];
  dropped = 0;
  add(window: UsageWindow | null, badReset = false): void {
    if (window) this.windows.push(window);
    this.dropped += window ? Number(badReset) : 1;
  }
  parse(base: WindowBase, used: unknown, reset: unknown, unit: TimeUnit): void {
    const { value, bad } = parseReset(reset, unit);
    this.add(makeWindow({ ...base, usedPercent: used as number, resetsAt: value }), bad);
  }
  /** With no windows: partial for `empty`, unknown when it is null. */
  reading(base: Omit<UsageReading, "status" | "reason" | "windows">, empty: string | null): UsageReading {
    const { windows, dropped } = this;
    if (!windows.length && !empty) return unknownReading(COULDNT_READ, base.source, base.readAt);
    const reason = !windows.length ? empty : dropped ? "some usage windows were unavailable." : null;
    return { ...base, windows, status: reason ? "partial" : "ok", reason };
  }
}

/** Rejects once `signal` aborts; `dispose` drops the listener. */
export function abortion(signal: AbortSignal) {
  let onAbort: () => void = () => undefined;
  const promise = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  promise.catch(() => undefined);
  return { promise, dispose: () => signal.removeEventListener("abort", onAbort) };
}

export function unsupportedSource(name: string): UsageSource {
  return async (_account, ctx) => unknownReading(`${name} doesn't report usage.`, null, stampOf(ctx));
}

/** 20000 is "20s", 500 is "500ms", 90000 is "1m30s". */
export function formatTimeout(ms: number): string {
  const whole = Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
  if (whole < 1000 || (whole < 60_000 && whole % 1000 !== 0)) return `${whole}ms`;
  const total = Math.round(whole / 1000);
  const [minutes, seconds] = [Math.floor(total / 60), total % 60];
  return minutes === 0 ? `${seconds}s` : seconds === 0 ? `${minutes}m` : `${minutes}m${seconds}s`;
}
