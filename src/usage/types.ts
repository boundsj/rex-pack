// Shared types, strict zod schemas, and pure helpers for `rex-pack usage` (zero I/O).

import { z } from "zod";
import { singleLine } from "../host/format.ts";

export const USAGE_PROVIDERS = ["claude", "codex", "agy", "grok", "opencode", "pi", "muse"] as const;
export type UsageProvider = (typeof USAGE_PROVIDERS)[number];

export function isUsageProvider(name: string): name is UsageProvider {
  return (USAGE_PROVIDERS as readonly string[]).includes(name);
}

export type WindowKind = "5h" | "daily" | "weekly" | "monthly" | "other";
export type ReadingStatus = "ok" | "partial" | "unknown" | "local";
/** cached: the provider served an earlier observation. stale: older than STALE_AFTER_MS, or a
 *  reset time has passed. blocked: the provider says ordinary usage is not allowed now. */
export type UsageFlag = "cached" | "stale" | "blocked";

export const STALE_AFTER_MS = 15 * 60_000;
/** Under this much left: red. */
export const LOW_LEFT = 20;
/** Under this much left: yellow; otherwise green. */
export const MID_LEFT = 50;

/** One account that several saved workers share. Probed once. */
export interface UsageAccount {
  /** JSON of the grouping tuple. Internal; never printed. */
  key: string;
  provider: UsageProvider;
  /** Group title: the built-in's name when it is in the group, else the first worker's name. */
  title: string;
  /** Resolved executable, or null when it is not installed. */
  command: string | null;
  /** Value of the provider's config variable (CLAUDE_CONFIG_DIR, CODEX_HOME, GROK_HOME, OPENCODE_CONFIG_DIR) when set. */
  configDir: string | null;
  /** True when the worker's configured command overrides the built-in adapter's default command. */
  customCommand: boolean;
  /** True when the saved worker has non-empty extra args. */
  hasExtraArgs: boolean;
  /** In `rex-pack workers` order. model is null for the CLI's default. */
  workers: { name: string; model: string | null }[];
  /** "local" when the workers in this group set usage: local. */
  declared: "local" | null;
}

export interface UsageWindow {
  id: string;
  /** Display label, at most 14 columns. */
  label: string;
  kind: WindowKind;
  durationMins: number | null;
  /** Model or model group the window limits, as the provider names it. Null: account-wide. */
  scope: string | null;
  /** As the provider reports it. May exceed 100. */
  usedPercent: number;
  /** clamp(100 - usedPercent, 0, 100). */
  leftPercent: number;
  /** ISO 8601 (UTC), or null when no window is running. */
  resetsAt: string | null;
}

export interface UsageReading {
  status: ReadingStatus;
  plan: string | null;
  windows: UsageWindow[];
  /** rex-pack's own words for unknown or partial. Never provider text. */
  reason: string | null;
  source: string | null;
  /** When rex-pack finished the read (ISO). */
  readAt: string | null;
  /** The provider's own observation time when it has one (ISO). */
  asOf: string | null;
  flags: UsageFlag[];
}

export interface UsageGroup extends UsageReading {
  title: string;
  provider: UsageProvider;
  /** model "cli-default" when none is picked (same as `rex-pack workers`). */
  workers: { name: string; model: string }[];
  /** Lowest leftPercent across windows. Null with no windows. */
  minLeftPercent: number | null;
}

export interface UsageReport {
  version: 1;
  generatedAt: string;
  groups: UsageGroup[];
}

export interface SourceContext {
  timeoutMs: number;
  /** Aborted on timeout. Sources must kill their child process group when it fires. */
  signal: AbortSignal;
  now: () => number;
  env: NodeJS.ProcessEnv;
}

export type UsageSource = (account: UsageAccount, ctx: SourceContext) => Promise<UsageReading>;
export type SourceRegistry = Record<UsageProvider, UsageSource>;

// ---------------------------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------------------------

const nullableString = z.string().nullable();

export const UsageWindowSchema = z.strictObject({
  id: z.string().min(1),
  label: z.string().min(1),
  kind: z.enum(["5h", "daily", "weekly", "monthly", "other"]),
  durationMins: z.number().finite().nullable(),
  scope: nullableString,
  usedPercent: z.number().finite().min(0),
  leftPercent: z.number().finite().min(0).max(100),
  resetsAt: nullableString,
});

export const UsageGroupSchema = z.strictObject({
  title: z.string(),
  provider: z.enum(USAGE_PROVIDERS),
  workers: z.array(z.strictObject({ name: z.string(), model: z.string() })),
  status: z.enum(["ok", "partial", "unknown", "local"]),
  plan: nullableString,
  windows: z.array(UsageWindowSchema),
  reason: nullableString,
  source: nullableString,
  readAt: nullableString,
  asOf: nullableString,
  flags: z.array(z.enum(["cached", "stale", "blocked"])),
  minLeftPercent: z.number().finite().min(0).max(100).nullable(),
});

export const UsageReportSchema = z.strictObject({
  version: z.literal(1),
  generatedAt: z.string(),
  groups: z.array(UsageGroupSchema),
});

// ---------------------------------------------------------------------------------------------
// Window helpers
// ---------------------------------------------------------------------------------------------

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/** Build a window from a used percent. Returns null for non-finite or negative input. */
export function makeWindow(input: Omit<UsageWindow, "leftPercent">): UsageWindow | null {
  const used = input.usedPercent;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return null;
  const usedPercent = round2(used);
  return { ...input, usedPercent, leftPercent: clamp(round2(100 - used), 0, 100) };
}

/** Build a window from a 0..1 remaining fraction, avoiding float artifacts (0.58 -> 58, not 57.999...). */
export function makeWindowFromFraction(
  input: Omit<UsageWindow, "usedPercent" | "leftPercent"> & { remainingFraction: number },
): UsageWindow | null {
  const { remainingFraction, ...rest } = input;
  if (typeof remainingFraction !== "number" || !Number.isFinite(remainingFraction)) return null;
  if (remainingFraction < 0 || remainingFraction > 1) return null;
  const leftPercent = Math.round(remainingFraction * 10000) / 100;
  const usedPercent = Math.round((100 - leftPercent) * 100) / 100;
  return { ...rest, usedPercent, leftPercent };
}

/** Returns [kind, accountLabel, scopedSuffix]. */
export function windowNames(mins: number | null): [WindowKind, string, string] {
  if (mins === null || typeof mins !== "number" || !Number.isFinite(mins) || mins <= 0) {
    return ["other", "window", "win"];
  }
  if (mins === 300) return ["5h", "5-hour", "5h"];
  if (mins === 1440) return ["daily", "daily", "day"];
  if (mins === 10080) return ["weekly", "weekly", "wk"];
  if (mins % 1440 === 0) {
    const label = `${mins / 1440}d`;
    return ["other", label, label];
  }
  const label = `${Math.round((mins / 60) * 10) / 10}h`;
  return ["other", label, label];
}

// ---------------------------------------------------------------------------------------------
// Timestamps
// ---------------------------------------------------------------------------------------------

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i;
const MIN_TS = Date.UTC(1971, 0, 1);
const MAX_TS = Date.UTC(2100, 0, 1);

/** Returns a UTC ISO string for a plausible timestamp (1971..2100), else null. Never throws. */
export function normalizeTimestamp(input: unknown, unit?: "iso" | "epoch_s" | "epoch_ms"): string | null {
  let ms: number;
  const mode = unit ?? (typeof input === "string" ? "iso" : typeof input === "number" && Math.abs(input) < 1e11 ? "epoch_s" : "epoch_ms");
  if (mode === "iso") {
    if (typeof input !== "string") return null;
    const m = ISO_RE.exec(input.trim());
    if (m === null) return null;
    const [Y, M, D, hh, mm, ss] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
    if (M < 1 || M > 12 || D < 1 || D > 31 || hh > 23 || mm > 59 || ss > 59) return null;
    const cal = new Date(Date.UTC(Y, M - 1, D));
    if (cal.getUTCFullYear() !== Y || cal.getUTCMonth() !== M - 1 || cal.getUTCDate() !== D) return null;
    ms = Date.parse(input.trim());
  } else {
    if (typeof input !== "number" || !Number.isFinite(input)) return null;
    ms = mode === "epoch_s" ? input * 1000 : input;
  }
  if (!Number.isFinite(ms) || ms < MIN_TS || ms >= MAX_TS) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Provider and config text
// ---------------------------------------------------------------------------------------------

const MAX_LABEL = 40;
const ANSI_SEQ_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x9b[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g;
const INVISIBLE_RE = /[​-‏‪-‮⁠-⁩﻿؜]/g;
const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const TOKEN_PREFIX_RE = /(?:^|[^A-Za-z0-9])(?:sk-|sk_|pk-|ghp_|gho_|ghs_|github_pat_|glpat-|xox[abprs]-|AKIA[0-9A-Z]{8}|eyJ)/;
const HEX_TOKEN_RE = /[0-9a-f]{20,}/i;

function cleanText(text: string): string {
  return singleLine(text.replace(ANSI_SEQ_RE, "").replace(INVISIBLE_RE, ""));
}

function limit(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("").trimEnd();
}

function secretShaped(text: string): boolean {
  if (EMAIL_RE.test(text) || UUID_RE.test(text) || TOKEN_PREFIX_RE.test(text) || HEX_TOKEN_RE.test(text)) {
    return true;
  }
  return /[A-Za-z0-9]{20,}/.test(text);
}

function pathOrUrlShaped(text: string): boolean {
  return /:\/\//.test(text)
    || /^(?:www\.)/i.test(text)
    || /^[~.]{0,2}[\\/]/.test(text)
    || /^[a-z]:[\\/]/i.test(text)
    || /\w[\\/]\w+[\\/]\w/.test(text);
}

/** Provider text for display: single line, no ANSI/control/bidi, at most 40 chars.
 *  Null for anything shaped like an email, UUID, token, URL, or path. */
export function safeLabel(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const clean = cleanText(text);
  if (clean.length === 0) return null;
  if (secretShaped(clean) || pathOrUrlShaped(clean)) return null;
  const out = limit(clean, MAX_LABEL);
  return out.length > 0 ? out : null;
}

/** Project config-owned names and models for display: never throws, never leaks secret-shaped text. */
export function sanitizeConfigText(text: string): string {
  const clean = cleanText(typeof text === "string" ? text : "");
  if (secretShaped(clean)) return "[redacted]";
  return limit(clean, MAX_LABEL);
}

/** Reading for a group that could not be read. reason is a fixed rex-pack sentence. */
export function unknownReading(reason: string, source: string | null = null, readAt: string | null = null): UsageReading {
  return { status: "unknown", plan: null, windows: [], reason, source, readAt, asOf: null, flags: [] };
}

/** 20000 -> "20s", 500 -> "500ms", 90000 -> "1m30s". */
export function formatTimeout(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  const whole = Math.round(ms);
  if (whole < 1000 || (whole < 60_000 && whole % 1000 !== 0)) return `${whole}ms`;
  const totalSeconds = Math.round(whole / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds}s`;
  return seconds === 0 ? `${minutes}m` : `${minutes}m${seconds}s`;
}
