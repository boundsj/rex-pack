// Pure chart renderer for `rex-pack usage` (zero I/O).

import {
  MAX_CONTENT_WIDTH,
  bold,
  detectRenderOptions,
  displayWidth,
  dim,
  paint,
  singleLine,
  truncateWidth,
  wrapWidth,
} from "../host/format.ts";
import { LOW_LEFT, MID_LEFT } from "./types.ts";
import type { UsageGroup, UsageProvider, UsageReport, UsageWindow } from "./types.ts";

export interface ChartOptions {
  width: number;
  color: boolean;
  utf8: boolean;
  timeZone?: string;
  now: number;
}

export interface ChartStdout {
  isTTY?: boolean | undefined;
  columns?: number | undefined;
}

export interface ChartFlags {
  noColor?: boolean | undefined;
  ascii?: boolean | undefined;
}

/** Width, color, and glyph decisions from the environment (plan-revisions P9). */
export function chartOptions(
  env: NodeJS.ProcessEnv,
  stdout: ChartStdout,
  flags: ChartFlags = {},
): Omit<ChartOptions, "now"> {
  const isTTY = Boolean(stdout.isTTY);

  let width = 80;
  const cols = stdout.columns;
  const envCols = env.COLUMNS;
  if (isTTY && typeof cols === "number" && Number.isFinite(cols) && cols > 0) {
    width = Math.floor(cols);
  } else if (typeof envCols === "string" && /^\d+$/.test(envCols.trim()) && Number(envCols) > 0) {
    width = Number(envCols.trim());
  }

  let color: boolean;
  if (flags.noColor) color = false;
  else if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") color = false;
  else if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "" && env.FORCE_COLOR !== "0") color = true;
  else if (flags.ascii) color = false;
  else color = isTTY && env.TERM !== "dumb";

  let utf8: boolean;
  if (flags.ascii) utf8 = false;
  else if (!isTTY) utf8 = false;
  else utf8 = detectRenderOptions(env, { isTTY, columns: cols }).utf8;

  return { width, color, utf8 };
}

// ---------------------------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------------------------

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const MAX_LABEL_WIDTH = 14;
const MAX_BAR = 40;
const EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const ACCENT: Record<UsageProvider | "local", string> = {
  claude: "38;5;208",
  codex: "38;5;252",
  agy: "38;5;33",
  grok: "38;5;141",
  opencode: "38;5;75",
  muse: "38;5;213",
  pi: "38;5;178",
  local: "38;5;108",
};

function asciiFold(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\x20-\x7e]/gu, "?");
}

function plainText(text: unknown, utf8: boolean): string {
  if (typeof text !== "string") return "";
  const clean = singleLine(text.replace(ANSI_RE, ""));
  return utf8 ? clean : asciiFold(clean);
}

function sgr(code: string): string {
  return `\x1b[${code}m`;
}

function leftColor(left: number): string {
  if (left < LOW_LEFT) return sgr("31");
  if (left < MID_LEFT) return sgr("33");
  return sgr("32");
}

function safePercent(n: number): number {
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0;
}

// ---------------------------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------------------------

interface ClockParts {
  dayNumber: number;
  weekday: string;
  month: string;
  day: number;
  clock: string;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string | undefined): Intl.DateTimeFormat {
  const key = timeZone ?? "";
  const cached = formatters.get(key);
  if (cached) return cached;
  const make = (tz: string | undefined) =>
    new Intl.DateTimeFormat("en-US", {
      ...(tz === undefined ? {} : { timeZone: tz }),
      weekday: "short",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = make(timeZone);
  } catch {
    fmt = make("UTC");
  }
  formatters.set(key, fmt);
  return fmt;
}

function clockParts(ms: number, timeZone: string | undefined): ClockParts | null {
  if (!Number.isFinite(ms)) return null;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = formatterFor(timeZone).formatToParts(new Date(ms));
  } catch {
    return null;
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const year = Number(get("year"));
  const monthNum = Number(get("month"));
  const day = Number(get("day"));
  if (!Number.isFinite(year) || !Number.isFinite(monthNum) || !Number.isFinite(day)) return null;
  return {
    dayNumber: Date.UTC(year, monthNum - 1, day) / 86_400_000,
    weekday: get("weekday"),
    month: MONTHS[monthNum - 1] ?? "",
    day,
    clock: `${get("hour")}:${get("minute")} ${get("dayPeriod").toUpperCase()}`,
  };
}

function clockText(ms: number, timeZone: string | undefined): string {
  return clockParts(ms, timeZone)?.clock ?? "";
}

/** Same day: "11:00 PM". Within 6 calendar days: "Tue 9:00 AM". Else: "Dec 3 9:00 AM". */
function resetTime(iso: string | null, now: number, timeZone: string | undefined): string {
  if (iso === null) return "";
  const ms = Date.parse(iso);
  const target = clockParts(ms, timeZone);
  const base = clockParts(now, timeZone);
  if (target === null || base === null) return "";
  const diff = Math.abs(target.dayNumber - base.dayNumber);
  if (diff === 0) return target.clock;
  if (diff <= 6) return `${target.weekday} ${target.clock}`;
  return `${target.month} ${target.day} ${target.clock}`;
}

// ---------------------------------------------------------------------------------------------
// Bars
// ---------------------------------------------------------------------------------------------

function renderBar(left: number, width: number, utf8: boolean, color: boolean): string {
  const bar = Math.max(0, Math.floor(width));
  if (bar === 0) return "";
  const cells = (safePercent(left) / 100) * bar;
  let full = Math.min(bar, Math.floor(cells + 1e-9));
  let partial = "";
  if (utf8) {
    let eighths = Math.round((cells - full) * 8);
    if (eighths >= 8) {
      full = Math.min(bar, full + 1);
      eighths = 0;
    }
    if (left > 0 && full === 0 && eighths === 0) eighths = 1;
    if (eighths > 0 && full < bar) partial = EIGHTHS[eighths] ?? "";
  }
  const used = full + (partial ? 1 : 0);
  const empty = Math.max(0, bar - used);
  const fill = leftColor(left);
  const filled = (utf8 ? "█" : "#").repeat(full) + partial;
  return paint(filled, fill, color) + dim((utf8 ? "░" : "-").repeat(empty), color);
}

// ---------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------

interface Row {
  label: string;
  left: number;
  pct: string;
  out: boolean;
  time: string;
}

function percentText(left: number): string {
  if (left > 0 && left < 1) return "<1%";
  return `${Math.floor(left + 1e-9)}%`;
}

function makeRow(w: UsageWindow, o: ChartOptions): Row {
  const left = safePercent(w.leftPercent);
  const out = (Number.isFinite(w.usedPercent) && w.usedPercent >= 100) || left <= 0;
  const label = truncateWidth(plainText(w.label, o.utf8) || "window", MAX_LABEL_WIDTH, o.utf8);
  return { label, left, pct: percentText(left), out, time: resetTime(w.resetsAt, o.now, o.timeZone) };
}

function padEndW(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

function padStartW(text: string, width: number): string {
  return " ".repeat(Math.max(0, width - displayWidth(text))) + text;
}

type Mode = "full" | "compact" | "stacked";

interface Layout {
  mode: Mode;
  bar: number;
  labelW: number;
  timeW: number;
  anyOut: boolean;
}

function chooseLayout(rows: Row[], C: number): Layout {
  const labelW = Math.max(1, ...rows.map((r) => displayWidth(r.label)));
  const timeW = Math.max(0, ...rows.map((r) => displayWidth(r.time)));
  const anyOut = rows.some((r) => r.out);
  const outW = anyOut ? 4 : 0;
  const resetW = timeW > 0 ? 7 + timeW : 0;
  const fullFixed = 2 + labelW + 2 + 2 + 9 + outW + (resetW > 0 ? 2 + resetW : 0);
  if (C - fullFixed >= 10) {
    return { mode: "full", bar: Math.min(MAX_BAR, C - fullFixed), labelW, timeW, anyOut };
  }
  const compactFixed = 2 + labelW + 1 + 1 + 4 + outW + (timeW > 0 ? 1 + timeW : 0);
  if (C - compactFixed >= 6) {
    return { mode: "compact", bar: Math.min(MAX_BAR, C - compactFixed), labelW, timeW, anyOut };
  }
  return { mode: "stacked", bar: Math.max(0, Math.min(MAX_BAR, C - 4)), labelW, timeW, anyOut };
}

function renderRow(row: Row, lay: Layout, o: ChartOptions, C: number): string[] {
  const hue = leftColor(row.left);
  const pct = paint(padStartW(row.pct, 4), hue, o.color);
  const pctBare = paint(row.pct, hue, o.color);
  const outMark = row.out ? bold(paint("out", sgr("31"), o.color), o.color) : "";
  const bar = renderBar(row.left, lay.bar, o.utf8, o.color);
  const labelPad = padEndW(row.label, lay.labelW);

  if (lay.mode === "full") {
    const outCell = lay.anyOut ? (row.out ? ` ${outMark}` : "    ") : "";
    const reset = row.time ? `  ${dim(`resets ${row.time}`, o.color)}` : "";
    return [`  ${labelPad}  ${bar}  ${pct}${dim(" left", o.color)}${outCell}${reset}`];
  }
  if (lay.mode === "compact") {
    const outCell = lay.anyOut ? (row.out ? ` ${outMark}` : "    ") : "";
    const time = row.time ? ` ${dim(row.time, o.color)}` : "";
    return [`  ${labelPad} ${bar} ${pct}${outCell}${time}`];
  }

  // Stacked: label + percent, reset time, then the bar.
  const rightPlain = row.pct + (row.out ? " out" : "");
  const labelRoom = C - 2 - 1 - displayWidth(rightPlain);
  const label = labelRoom >= 1 ? `${truncateWidth(row.label, labelRoom, o.utf8)} ` : "";
  const lines = [`  ${label}${pctBare}${row.out ? ` ${outMark}` : ""}`];
  if (row.time) {
    const withWord = `resets ${row.time}`;
    if (2 + displayWidth(withWord) <= C) {
      lines.push(`  ${dim(withWord, o.color)}`);
    } else if (2 + displayWidth(row.time) <= C) {
      lines.push(`  ${dim(row.time, o.color)}`);
    } else {
      // Date prefix and clock on separate lines so the clock is never clipped.
      const tokens = row.time.split(" ");
      const clock = tokens.slice(-2).join(" ");
      const date = tokens.slice(0, -2).join(" ");
      if (date) lines.push(`  ${dim(date, o.color)}`);
      lines.push(`  ${dim(clock, o.color)}`);
    }
  }
  if (lay.bar > 0) lines.push(`  ${bar}`);
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------------------------

function provenanceParts(g: UsageGroup, o: ChartOptions): { source: string; read: string; asOf: string } {
  const source = plainText(g.source, o.utf8);
  const readMs = g.readAt === null ? NaN : Date.parse(g.readAt);
  const asOfMs = g.asOf === null ? NaN : Date.parse(g.asOf);
  let read = "";
  let asOf = "";
  if (Number.isFinite(readMs)) {
    read = clockText(readMs, o.timeZone);
    if (Number.isFinite(asOfMs) && Math.abs(asOfMs - readMs) > 60_000) asOf = `(as of ${clockText(asOfMs, o.timeZone)})`;
  } else if (Number.isFinite(asOfMs)) {
    asOf = `as of ${clockText(asOfMs, o.timeZone)}`;
  }
  return { source, read, asOf };
}

function provenance(g: UsageGroup, o: ChartOptions): string {
  const { source, read, asOf } = provenanceParts(g, o);
  const times = [read, asOf].filter(Boolean).join(" ");
  return [source, times].filter(Boolean).join(o.utf8 ? " · " : " - ");
}

/** Provenance lines (indented). Splits source / read time / as-of so the read time is never clipped. */
function provenanceLines(g: UsageGroup, o: ChartOptions, C: number): string[] {
  const whole = provenance(g, o);
  if (!whole) return [];
  if (2 + displayWidth(whole) <= C) return [`  ${whole}`];
  const { source, read, asOf } = provenanceParts(g, o);
  const out: string[] = [];
  if (source) out.push(...indentWrapped(source, C).map((l) => l));
  const times = [read, asOf].filter(Boolean).join(" ");
  if (times && 2 + displayWidth(times) <= C) out.push(`  ${times}`);
  else {
    if (read) out.push(...indentWrapped(read, C));
    if (asOf) out.push(...indentWrapped(asOf, C));
  }
  return out;
}

function workerEntries(g: UsageGroup, o: ChartOptions): string[] {
  const title = plainText(g.title, o.utf8);
  const entries: string[] = [];
  let skippedMain = false;
  for (const w of g.workers) {
    const name = plainText(w.name, o.utf8);
    const model = plainText(w.model, o.utf8);
    const explicit = model !== "" && model !== "cli-default";
    if (!skippedMain && name === title && !explicit) {
      skippedMain = true;
      continue;
    }
    entries.push(explicit ? `${name} (${model})` : name);
  }
  return entries;
}

function indentWrapped(text: string, C: number): string[] {
  return wrapWidth(text, Math.max(1, C - 2)).map((line) => `  ${line}`);
}

function renderGroup(g: UsageGroup, rows: Row[], lay: Layout, o: ChartOptions, C: number): string[] {
  const lines: string[] = [];
  const accentCode = ACCENT[g.status === "local" ? "local" : g.provider];
  const title = plainText(g.title, o.utf8);
  const plan = plainText(g.plan, o.utf8);
  const flags = g.flags.filter((f) => f === "cached" || f === "stale" || f === "blocked");

  let left = paint(title, `\x1b[1;${accentCode}m`, o.color);
  let leftPlain = title;
  if (plan) {
    left += `  ${dim(`(${plan})`, o.color)}`;
    leftPlain += `  (${plan})`;
  }
  const flagsPlain = flags.join("  ");
  const right = provenance(g, o);
  if (flags.length === 0 || displayWidth(leftPlain) + 2 + displayWidth(flagsPlain) <= C) {
    for (const f of flags) {
      left += `  ${paint(f, sgr("33"), o.color)}`;
      leftPlain += `  ${f}`;
    }
    if (right && displayWidth(leftPlain) + 2 + displayWidth(right) <= C) {
      const gap = " ".repeat(C - displayWidth(leftPlain) - displayWidth(right));
      lines.push(`${left}${gap}${dim(right, o.color)}`);
    } else {
      lines.push(left);
      for (const l of provenanceLines(g, o, C)) lines.push(dim(l, o.color));
    }
  } else {
    // Flags would clip: keep them on their own wrapped line(s).
    lines.push(left);
    for (const l of indentWrapped(flags.join(" "), C)) lines.push(paint(l, sgr("33"), o.color));
    for (const l of provenanceLines(g, o, C)) lines.push(dim(l, o.color));
  }

  if (g.status === "local") {
    lines.push(`  ${paint("local model: no limits", sgr(ACCENT.local), o.color)}`);
  } else if (rows.length === 0) {
    const reason = plainText(g.reason, o.utf8);
    const label = g.status === "partial" ? "partial" : "unknown";
    const text = reason ? `${label}: ${reason}` : g.status === "ok" ? "no usage windows reported" : label;
    for (const l of indentWrapped(text, C)) lines.push(paint(l, sgr("33"), o.color));
  } else {
    for (const row of rows) lines.push(...renderRow(row, lay, o, C));
    if (g.status === "partial" || g.status === "unknown") {
      const reason = plainText(g.reason, o.utf8);
      const label = g.status === "partial" ? "partial" : "unknown";
      for (const l of indentWrapped(reason ? `${label}: ${reason}` : label, C)) {
        lines.push(paint(l, sgr("33"), o.color));
      }
    }
  }

  const entries = workerEntries(g, o);
  if (g.workers.length > 1 && entries.length > 0) {
    for (const l of indentWrapped(`also ${entries.join(", ")}`, C)) lines.push(dim(l, o.color));
  } else if (g.workers.length === 1 && entries.length === 1 && entries[0]!.includes("(")) {
    const model = plainText(g.workers[0]!.model, o.utf8);
    for (const l of indentWrapped(`model ${model}`, C)) lines.push(dim(l, o.color));
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Chart
// ---------------------------------------------------------------------------------------------

export function renderUsageChart(report: UsageReport, opts: ChartOptions): string {
  const W = Number.isFinite(opts.width) ? Math.max(1, Math.floor(opts.width)) : 80;
  const C = Math.min(W, MAX_CONTENT_WIDTH);
  const o: ChartOptions = {
    ...opts,
    width: W,
    now: Number.isFinite(opts.now) ? opts.now : Date.now(),
  };

  const groupRows = report.groups.map((g) => g.windows.map((w) => makeRow(w, o)));
  const allRows = groupRows.flat();
  const lay = chooseLayout(allRows, C);

  const out: string[] = [];

  const title = o.utf8 ? "🦖 rex-pack usage" : "rex-pack usage";
  const asOf = `as of ${clockText(o.now, o.timeZone)}`;
  if (displayWidth(title) + 2 + displayWidth(asOf) <= C) {
    out.push(`${bold(title, o.color)}${" ".repeat(C - displayWidth(title) - displayWidth(asOf))}${dim(asOf, o.color)}`);
  } else {
    out.push(bold(title, o.color));
  }
  out.push("");

  if (report.groups.length === 0) {
    out.push(dim("  no workers to show", o.color));
  }
  report.groups.forEach((g, i) => {
    out.push(...renderGroup(g, groupRows[i] ?? [], lay, o, C));
  });

  return `${out.map((line) => truncateWidth(line.replace(/ +$/, ""), C, o.utf8)).join("\n")}\n`;
}
