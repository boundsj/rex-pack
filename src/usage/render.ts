import * as fmt from "../ui/format.ts";
import { LOCAL_ACCENT, LOW_LEFT, MID_LEFT, USAGE_ACCENTS, type UsageGroup, type UsageReport } from "./types.ts";

const { bold, dim, displayWidth, paint, singleLine, stripTerminalEscapes, truncateWidth, wrapWidth } = fmt;
export type ChartOptions = { width: number; color: boolean; utf8: boolean; timeZone?: string; now: number };

/** Width, color, and glyphs from the environment: plain ASCII without color off a TTY unless forced. */
export function chartOptions(env: NodeJS.ProcessEnv, stdout: fmt.DetectStdout, flags: fmt.RenderFlags = {}) {
  const isTTY = Boolean(stdout.isTTY);
  const opts = fmt.detectRenderOptions(env, stdout, undefined, { ...flags, forceColor: true });
  const width = (isTTY ? opts.width : undefined) ?? fmt.positiveInt(env.COLUMNS) ?? 80;
  return { width, color: opts.color, utf8: isTTY && opts.utf8 };
}

const EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const [RED, YELLOW, GREEN] = ["\x1b[31m", "\x1b[33m", "\x1b[32m"];
const DATE_PARTS = { weekday: "short", year: "numeric", month: "numeric", day: "numeric", hour: "numeric" } as const;
const CLOCK = { ...DATE_PARTS, minute: "2-digit", hour12: true } as const;
const ascii = (text: string) =>
  text.normalize("NFKD").replace(/\p{M}|[^\x20-\x7e]/gu, (c) => (/\p{M}/u.test(c) ? "" : "?"));
const plain = (text: unknown, o: ChartOptions) => {
  const clean = typeof text === "string" ? singleLine(stripTerminalEscapes(text)) : "";
  return o.utf8 ? clean : ascii(clean);
};
const hueOf = (left: number) => (left < LOW_LEFT ? RED : left < MID_LEFT ? YELLOW : GREEN);
const padEnd = (text: string, width: number) => text + " ".repeat(Math.max(0, width - displayWidth(text)));
const fits = (C: number, ...parts: string[]) => parts.reduce((sum, p) => sum + displayWidth(p), 0) <= C;
const indent = (texts: string[], C: number, tint: (line: string) => string = (line) => line) =>
  texts.filter(Boolean).flatMap((text) => wrapWidth(text, Math.max(1, C - 2)).map((line) => tint(`  ${line}`)));

type Clock = { dayNumber: number; weekday: string; date: string; clock: string };
function clockParts(ms: number, timeZone: string | undefined): Clock | null {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", { ...CLOCK, timeZone }).formatToParts(new Date(ms));
  } catch {
    return timeZone === "UTC" ? null : clockParts(ms, "UTC");
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const [year, month, day] = [Number(get("year")), Number(get("month")), Number(get("day"))];
  const clock = `${get("hour")}:${get("minute")} ${get("dayPeriod").toUpperCase()}`;
  const dayNumber = Date.UTC(year, month - 1, day) / 86_400_000;
  return { dayNumber, weekday: get("weekday"), date: `${MONTHS[month - 1] ?? ""} ${day}`, clock };
}
const clockText = (ms: number, o: ChartOptions) => clockParts(ms, o.timeZone)?.clock ?? "";

/** Same day "11:00 PM", within 6 calendar days "Tue 9:00 AM", else "Dec 3 9:00 AM", in the target zone. */
function resetTime(iso: string | null, o: ChartOptions): string {
  const target = iso === null ? null : clockParts(Date.parse(iso), o.timeZone);
  const base = clockParts(o.now, o.timeZone);
  if (!target || !base) return "";
  const days = Math.abs(target.dayNumber - base.dayNumber);
  if (days === 0) return target.clock;
  return `${days <= 6 ? target.weekday : target.date} ${target.clock}`;
}

function renderBar(left: number, width: number, o: ChartOptions): string {
  if (width <= 0) return "";
  const cells = (left / 100) * width;
  let full = Math.min(width, Math.floor(cells + 1e-9));
  let eighths = o.utf8 ? Math.round((cells - full) * 8) : 0;
  if (eighths >= 8) [full, eighths] = [Math.min(width, full + 1), 0];
  if (o.utf8 && left > 0 && full === 0 && eighths === 0) eighths = 1;
  const partial = eighths > 0 && full < width ? (EIGHTHS[eighths] ?? "") : "";
  const filled = paint((o.utf8 ? "█" : "#").repeat(full) + partial, hueOf(left), o.color);
  return filled + dim((o.utf8 ? "░" : "-").repeat(width - full - (partial ? 1 : 0)), o.color);
}

type Row = { label: string; left: number; pct: string; out: boolean; time: string };
type Layout = { wide: boolean; bar: number; labelW: number; anyOut: boolean };

function makeRows(g: UsageGroup, o: ChartOptions): Row[] {
  return g.windows.map((w) => {
    const left = Number.isFinite(w.leftPercent) ? Math.min(100, Math.max(0, w.leftPercent)) : 0;
    const pct = left > 0 && left < 1 ? "<1%" : `${Math.floor(left + 1e-9)}%`;
    const label = truncateWidth(plain(w.label, o) || "window", 14, o.utf8);
    return { label, left, pct, out: w.usedPercent >= 100 || left <= 0, time: resetTime(w.resetsAt, o) };
  });
}

/** Wide keeps every row on one line with aligned bars of at least 10 cells; narrow stacks each row. */
function chooseLayout(rows: Row[], C: number): Layout {
  const labelW = Math.max(1, ...rows.map((r) => displayWidth(r.label)));
  const timeW = Math.max(0, ...rows.map((r) => displayWidth(r.time)));
  const anyOut = rows.some((r) => r.out);
  const fixed = 2 + labelW + 2 + 2 + 9 + (anyOut ? 4 : 0) + (timeW > 0 ? 9 + timeW : 0);
  const wide = C - fixed >= 10;
  return { wide, bar: Math.max(0, Math.min(40, wide ? C - fixed : C - 4)), labelW, anyOut };
}

function renderRow(row: Row, lay: Layout, o: ChartOptions, C: number): string[] {
  const outMark = row.out ? ` ${bold(paint("out", RED, o.color), o.color)}` : "";
  const bar = renderBar(row.left, lay.bar, o);
  if (lay.wide) {
    const pct = paint(row.pct.padStart(4), hueOf(row.left), o.color);
    const outCell = lay.anyOut && !row.out ? "    " : outMark;
    const reset = row.time ? `  ${dim(`resets ${row.time}`, o.color)}` : "";
    return [`  ${padEnd(row.label, lay.labelW)}  ${bar}  ${pct}${dim(" left", o.color)}${outCell}${reset}`];
  }
  const room = C - 3 - displayWidth(row.pct + (row.out ? " out" : ""));
  const label = room >= 1 ? `${truncateWidth(row.label, room, o.utf8)} ` : "";
  const lines = [`  ${label}${paint(row.pct, hueOf(row.left), o.color)}${outMark}`];
  const words = row.time.split(" ");
  let times = [words.slice(0, -2).join(" "), words.slice(-2).join(" ")];
  if (fits(C, "  ", row.time)) times = [fits(C, "  resets ", row.time) ? `resets ${row.time}` : row.time];
  if (row.time) lines.push(...times.filter(Boolean).map((t) => `  ${dim(t, o.color)}`));
  return lay.bar > 0 ? [...lines, `  ${bar}`] : lines;
}

/** The whole provenance line, else source and times on their own lines so the read time is never clipped. */
function provenance(g: UsageGroup, o: ChartOptions, C: number) {
  const [readMs, asOfMs] = [Date.parse(g.readAt ?? ""), Date.parse(g.asOf ?? "")];
  const read = Number.isFinite(readMs) ? clockText(readMs, o) : "";
  let asOf = Number.isFinite(asOfMs) ? `as of ${clockText(asOfMs, o)}` : "";
  if (read && asOf) asOf = Math.abs(asOfMs - readMs) > 60_000 ? `(${asOf})` : "";
  const times = [read, asOf].filter(Boolean).join(" ");
  const source = plain(g.source, o);
  const whole = [source, times].filter(Boolean).join(o.utf8 ? " · " : " - ");
  const parts = fits(C, "  ", whole) ? [whole] : [source, ...(fits(C, "  ", times) ? [times] : [read, asOf])];
  return { whole, lines: indent(parts, C, (line) => dim(line, o.color)) };
}

function header(g: UsageGroup, o: ChartOptions, C: number): string[] {
  const accent = g.status === "local" ? LOCAL_ACCENT : USAGE_ACCENTS[g.provider];
  const [title, plan] = [plain(g.title, o), plain(g.plan, o)];
  let left = paint(title, `\x1b[1;${accent}m`, o.color) + (plan ? `  ${dim(`(${plan})`, o.color)}` : "");
  let leftPlain = title + (plan ? `  (${plan})` : "");
  const prov = provenance(g, o, C);
  if (g.flags.length > 0 && !fits(C, leftPlain, "  ", g.flags.join("  "))) {
    return [left, ...indent([g.flags.join(" ")], C, (line) => paint(line, YELLOW, o.color)), ...prov.lines];
  }
  for (const f of g.flags) [left, leftPlain] = [`${left}  ${paint(f, YELLOW, o.color)}`, `${leftPlain}  ${f}`];
  if (!prov.whole || !fits(C, leftPlain, "  ", prov.whole)) return [left, ...prov.lines];
  return [`${left}${" ".repeat(C - displayWidth(leftPlain) - displayWidth(prov.whole))}${dim(prov.whole, o.color)}`];
}

function renderGroup(g: UsageGroup, rows: Row[], lay: Layout, o: ChartOptions, C: number): string[] {
  const lines = header(g, o, C);
  const [reason, label] = [plain(g.reason, o), g.status === "partial" ? "partial" : "unknown"];
  const note = reason ? `${label}: ${reason}` : rows.length || g.status !== "ok" ? label : "no usage windows reported";
  if (g.status === "local") lines.push(`  ${paint("local model: no limits", `\x1b[${LOCAL_ACCENT}m`, o.color)}`);
  else lines.push(...rows.flatMap((row) => renderRow(row, lay, o, C)));
  if (g.status !== "local" && (rows.length === 0 || g.status !== "ok")) {
    lines.push(...indent([note], C, (line) => paint(line, YELLOW, o.color)));
  }
  const entries = g.workers.map((w) => ({ name: plain(w.name, o), model: plain(w.model, o) }));
  const explicit = (model: string) => model !== "" && model !== "cli-default";
  const main = entries.findIndex((w) => w.name === plain(g.title, o) && !explicit(w.model));
  const others = entries.filter((_, i) => i !== main);
  const named = others.map((w) => (explicit(w.model) ? `${w.name} (${w.model})` : w.name));
  let extra = entries.length > 1 && named.length > 0 ? `also ${named.join(", ")}` : "";
  if (entries.length === 1 && others[0] && explicit(others[0].model)) extra = `model ${others[0].model}`;
  return [...lines, ...indent([extra], C, (line) => dim(line, o.color))];
}

export function renderUsageChart(report: UsageReport, opts: ChartOptions): string {
  const W = Number.isFinite(opts.width) ? Math.max(1, Math.floor(opts.width)) : 80;
  const C = Math.min(W, fmt.MAX_CONTENT_WIDTH);
  const o: ChartOptions = { ...opts, width: W, now: Number.isFinite(opts.now) ? opts.now : Date.now() };
  const groupRows = report.groups.map((g) => makeRows(g, o));
  const lay = chooseLayout(groupRows.flat(), C);
  const title = o.utf8 ? "\u{1f996} rex-pack usage" : "rex-pack usage";
  const asOf = `as of ${clockText(o.now, o)}`;
  const gap = " ".repeat(Math.max(0, C - displayWidth(title) - displayWidth(asOf)));
  const top = fits(C, title, "  ", asOf) ? `${bold(title, o.color)}${gap}${dim(asOf, o.color)}` : bold(title, o.color);
  const body = report.groups.flatMap((g, i) => renderGroup(g, groupRows[i] ?? [], lay, o, C));
  const out = [top, "", ...(report.groups.length ? body : [dim("  no workers to show", o.color)])];
  return `${out.map((line) => truncateWidth(line.replace(/ +$/, ""), C, o.utf8)).join("\n")}\n`;
}
