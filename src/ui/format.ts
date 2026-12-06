import { isEastAsianWide } from "./eaw.ts";

export interface RenderOptions {
  width?: number | undefined;
  color: boolean;
  utf8: boolean;
  workdir?: string | undefined;
  home?: string | undefined;
  timeZone?: string | undefined;
}

export interface DetectStdout {
  isTTY?: boolean | undefined;
  columns?: number | undefined;
}

export type BoxColor = "default" | "dim" | "yellow" | "green" | "red" | "cyan";

export interface BoxOptions {
  width?: number | undefined;
  utf8: boolean;
  color: boolean;
  title?: string | undefined;
  borderColor?: BoxColor | undefined;
  wrap?: boolean | undefined;
  preserveSpaces?: boolean | undefined;
  /** Size the box to its widest line instead of the full width, so a later pane shrink rarely reflows it. */
  fit?: boolean | undefined;
}

export const MIN_LIVE_WIDTH = 20;
export const MIN_BOX_WIDTH = 12;
export const MAX_CONTENT_WIDTH = 100;

export const SPINNER_UTF8 = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
export const SPINNER_ASCII = ["|", "/", "-", "\\"] as const;

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export const UNSAFE_CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
/** C0/C1 controls only. */
export const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
/** Controls, line separators, and bidi overrides: never allowed in a path or tool name. */
export const UNSAFE_NAME_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const AMBIGUOUS_UNICODE_SPACE_RE = /[\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/g;
const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;
export const ANSI_SGR_TOKEN_RE = /(\x1b\[[0-9;]*m)/g;
const TERMINAL_ESCAPE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

const ZERO_WIDTH_GRAPHEME_RE = /^[\p{Cc}\p{Mark}\p{Cf}]+$/u;
const KEYCAP_RE = /^[0-9#*]\uFE0F?\u20E3$/;
const REGIONAL_INDICATOR_PAIR_RE = /^\p{Regional_Indicator}{2}$/u;
const EMOJI_PRESENTATION_RE = /\p{Emoji_Presentation}/u;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;

const ANSI_CODES: Record<Exclude<BoxColor, "default">, string> = {
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
};

export const paint = (text: string, code: string, color: boolean): string =>
  !color || text.length === 0 ? text : `${code}${text}\x1b[0m`;
export const bold = (text: string, color: boolean): string => paint(text, "\x1b[1m", color);
export const dim = (text: string, color: boolean): string => paint(text, ANSI_CODES.dim, color);
export const red = (text: string, color: boolean): string => paint(text, ANSI_CODES.red, color);
export const green = (text: string, color: boolean): string => paint(text, ANSI_CODES.green, color);
export const cyan = (text: string, color: boolean): string => paint(text, ANSI_CODES.cyan, color);

export interface RenderFlags {
  noColor?: boolean | undefined;
  ascii?: boolean | undefined;
  /** Let a non-empty FORCE_COLOR other than "0" turn color on, even off a TTY. */
  forceColor?: boolean | undefined;
}

/** A positive whole number from a number or a digits-only string, else undefined. */
export function positiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === "string" && /^\d+$/.test(value.trim()) && Number(value) > 0) return Number(value.trim());
  return undefined;
}

export function detectRenderOptions(
  env: Record<string, string | undefined> = {},
  stdout?: DetectStdout,
  home?: string,
  flags: RenderFlags = {},
): RenderOptions {
  const forced = Boolean(flags.forceColor) && env.FORCE_COLOR !== undefined && !["", "0"].includes(env.FORCE_COLOR);
  const tty = Boolean(stdout?.isTTY) && !flags.ascii && env.TERM !== "dumb";
  const color = !flags.noColor && !env.NO_COLOR && (forced || tty);
  const utf8 = !flags.ascii && /utf-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || "");
  const width = typeof stdout?.columns === "number" ? positiveInt(stdout.columns) : undefined;
  const resolvedHome = home ?? (env.HOME || undefined);
  return { color, utf8, ...(width !== undefined ? { width } : {}), ...(resolvedHome ? { home: resolvedHome } : {}) };
}

/** Remove terminal escape sequences (colors, cursor moves, OSC titles and links). */
export function stripTerminalEscapes(text: string): string {
  return text.replace(TERMINAL_ESCAPE_RE, "");
}

export function stripUnsafeControls(text: string): string {
  return text.replace(UNSAFE_CONTROL_RE, "");
}

export function singleLine(text: string): string {
  return stripUnsafeControls(text.replace(/[\r\n\t\u0085\u2028\u2029]+/g, " "))
    .replace(/ {2,}/g, " ")
    .trim();
}

export const sanitizeMultiline = (text: string): string =>
  stripUnsafeControls(text.replace(/\r\n?|[\u0085\u2028\u2029]/g, "\n").replace(/\t/g, "  "));

// Visibly encode ambiguous whitespace, line breaks, and backslashes in approval grant fields, so
// wrapping and padding never collapse distinct grants to identical cards.
export function encodeGrantText(text: string): string {
  const escaped = text
    .replace(/\\/g, "\\\\")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    .replace(/\x0b/g, "\\x0b")
    .replace(/\x0c/g, "\\x0c")
    .replace(AMBIGUOUS_UNICODE_SPACE_RE, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return stripUnsafeControls(escaped).replace(/^ +| +$| {2,}/g, (run) => "\\x20".repeat(run.length));
}

export function trimDuplicateLeadingBlank(trailingNewlines: number, chunk: string): string {
  return trailingNewlines >= 2 && chunk.startsWith("\n") ? chunk.slice(1) : chunk;
}

export function countTrailingNewlines(prevTrailing: number, text: string): number {
  let count = prevTrailing;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) count += 1;
    else if (code !== 13) count = 0;
  }
  return count;
}

function graphemeWidth(grapheme: string): number {
  if (grapheme.length === 0) return 0;
  if (grapheme.length === 1) {
    const code = grapheme.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) return 1;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return 0;
  }
  if (ZERO_WIDTH_GRAPHEME_RE.test(grapheme)) return 0;
  if (KEYCAP_RE.test(grapheme) || REGIONAL_INDICATOR_PAIR_RE.test(grapheme)) return 2;

  const textStyle = grapheme.includes("\uFE0E") && !grapheme.includes("\uFE0F") && !grapheme.includes("\u200D");
  const presentation = EMOJI_PRESENTATION_RE.test(grapheme);
  const pictographic = EXTENDED_PICTOGRAPHIC_RE.test(grapheme);
  if (textStyle && (presentation || pictographic)) return 1;
  if (!textStyle && (presentation || (pictographic && (grapheme.includes("\uFE0F") || grapheme.includes("\u200D"))))) {
    return 2;
  }
  const cp = grapheme.codePointAt(0);
  if (cp !== undefined && isEastAsianWide(cp)) return 2;
  return 1;
}

export function displayWidth(text: string): number {
  let width = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text.replace(ANSI_SGR_RE, ""))) width += graphemeWidth(segment);
  return width;
}

export function truncateWidth(text: string, maxWidth: number, utf8 = true): string {
  const limit = Math.floor(maxWidth);
  if (limit <= 0) return "";
  if (displayWidth(text) <= limit) return text;
  const ellipsis = utf8 ? "…" : "...";
  if (limit <= ellipsis.length) return utf8 ? ellipsis : ".".repeat(limit);
  let budget = limit - ellipsis.length;
  let out = "";
  let openAnsi = false;
  for (const part of text.split(ANSI_SGR_TOKEN_RE)) {
    if (part.startsWith("\x1b[") && part.endsWith("m")) {
      out += part;
      openAnsi = part !== "\x1b[0m" && part !== "\x1b[m";
      continue;
    }
    for (const { segment } of GRAPHEME_SEGMENTER.segment(part)) {
      const w = graphemeWidth(segment);
      budget -= w;
      if (budget < 0) break;
      out += segment;
    }
    if (budget < 0) break;
  }
  return `${out}${openAnsi ? "\x1b[0m" : ""}${ellipsis}`;
}

function breakLongWord(word: string, firstLimit: number, restLimit: number, prefix: string, keepPrefix: boolean) {
  const out: string[] = [];
  let current = "";
  let currentW = 0;
  let usePrefix = prefix;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(word)) {
    const w = graphemeWidth(segment);
    if (usePrefix.length > 0) {
      const fits = usePrefix.length + w <= firstLimit;
      if (!fits && keepPrefix) out.push(usePrefix);
      [current, currentW] = fits ? [usePrefix + segment, usePrefix.length + w] : [segment, w];
      usePrefix = "";
    } else if (currentW > 0 && currentW + w > (out.length === 0 ? firstLimit : restLimit)) {
      out.push(current);
      [current, currentW] = [segment, w];
    } else {
      current += segment;
      currentW += w;
    }
  }
  if (usePrefix.length > 0 && keepPrefix) out.push(usePrefix);
  if (current.length > 0) out.push(current);
  return out;
}

// Plain mode drops spaces at row breaks (leading ones only kept when they fit the first row);
// lossless mode carries every space across rows, so distinct inputs never wrap identically.
function wrapParagraph(rawLine: string, firstLimit: number, restLimit: number, lossless: boolean): string[] {
  const lines: string[] = [];
  let current = "";
  let currentW = 0;
  let pending = "";
  const limitNow = () => (lines.length === 0 ? firstLimit : restLimit);
  const placeAfterSpaces = (token: string, wordW: number) => {
    if (lossless) {
      while (pending.length >= restLimit) {
        lines.push(pending.slice(0, restLimit));
        pending = pending.slice(restLimit);
      }
    }
    const limit = limitNow();
    const prefix = pending.length < limit ? pending : "";
    pending = "";
    if (prefix.length + wordW <= limit) {
      current = prefix + token;
      currentW = prefix.length + wordW;
      return;
    }
    const chunks = breakLongWord(token, limit, restLimit, prefix, lossless);
    current = chunks.pop() ?? "";
    currentW = displayWidth(current);
    lines.push(...chunks);
  };
  for (const token of rawLine.split(/( +)/)) {
    if (token.length === 0) continue;
    if (/^ +$/.test(token)) {
      if (lossless || (current.length === 0 && lines.length === 0)) pending += token;
      else if (current.length > 0) pending = token;
      continue;
    }
    const wordW = displayWidth(token);
    if (current.length > 0) {
      if (currentW + pending.length + wordW <= limitNow()) {
        current += pending + token;
        currentW += pending.length + wordW;
        pending = "";
        continue;
      }
      lines.push(current);
      current = "";
      currentW = 0;
      if (!lossless) pending = "";
    }
    placeAfterSpaces(token, wordW);
  }
  if (lossless && pending.length > 0) {
    if (current.length > 0 && currentW + pending.length <= restLimit) current += pending;
    else {
      if (current.length > 0) lines.push(current);
      while (pending.length > restLimit) {
        lines.push(pending.slice(0, restLimit));
        pending = pending.slice(restLimit);
      }
      current = pending;
    }
  }
  if (current.length > 0) lines.push(current);
  return lines.length > 0 ? lines : [""];
}

function wrapText(text: string, firstMaxWidth: number, restMaxWidth: number, lossless: boolean): string[] {
  const firstLimit = Math.max(1, Math.floor(firstMaxWidth));
  const restLimit = Math.max(1, Math.floor(restMaxWidth));
  return sanitizeMultiline(text)
    .split("\n")
    .flatMap((rawLine, i) => wrapParagraph(rawLine, i === 0 ? firstLimit : restLimit, restLimit, lossless));
}

export const wrapWidth = (text: string, maxWidth: number): string[] => wrapText(text, maxWidth, maxWidth, false);

export const wrapWidthLossless = (text: string, maxWidth: number): string[] => wrapText(text, maxWidth, maxWidth, true);

export const wrapWidthWithFirstLine = (text: string, firstMaxWidth: number, restMaxWidth: number): string[] =>
  wrapText(text, firstMaxWidth, restMaxWidth, false);

export function formatDuration(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const tenths = Math.round(safeMs / 100);
  const total = Math.round(safeMs / 1000);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m ${total % 60}s`;
  return `${Math.floor(total / 3600)}h ${Math.floor((total % 3600) / 60)}m`;
}

export function formatClock(iso: string, timeZone = "UTC"): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "--:--";
  const date = new Date(ms);
  let parts: Intl.DateTimeFormatPart[];
  try {
    const format = { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone } as const;
    parts = new Intl.DateTimeFormat("en-GB", format).formatToParts(date);
  } catch {
    parts = [];
  }
  const hour = parts.find((p) => p.type === "hour")?.value;
  const minute = parts.find((p) => p.type === "minute")?.value;
  if (hour !== undefined && minute !== undefined) return `${hour}:${minute}`;
  // An invalid timezone identifier falls back to UTC.
  return [date.getUTCHours(), date.getUTCMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
}

export function renderProgressBar(current: number, total: number | undefined, width: number, utf8: boolean): string {
  const barWidth = Math.max(1, Math.floor(width));
  const filledChar = utf8 ? "▰" : "#";
  const emptyChar = utf8 ? "▱" : "-";
  if (total === undefined || !Number.isFinite(total) || total <= 0) {
    const safeCurrent = Number.isFinite(current) ? Math.max(0, Math.floor(current)) : 0;
    const pos = safeCurrent % barWidth;
    return emptyChar.repeat(pos) + filledChar + emptyChar.repeat(barWidth - pos - 1);
  }
  const ratio = Number.isFinite(current) ? Math.max(0, Math.min(1, current / total)) : 0;
  const filled = Math.round(ratio * barWidth);
  return filledChar.repeat(filled) + emptyChar.repeat(barWidth - filled);
}

export function renderBox(lines: ReadonlyArray<string>, opts: BoxOptions): string {
  const width = opts.width ?? 80;
  const wrapLine = opts.preserveSpaces === true ? wrapWidthLossless : wrapWidth;
  const fitLine = (line: string, w: number): string[] =>
    opts.wrap === true ? wrapLine(line, w) : [truncateWidth(line.replace(/[\r\n\t]+/g, " "), w, opts.utf8)];
  if (width < MIN_BOX_WIDTH) {
    const w = Math.max(1, Math.floor(width));
    const title = !opts.title
      ? []
      : opts.wrap === true
        ? wrapLine(opts.title, w)
        : [truncateWidth(singleLine(opts.title), w, opts.utf8)];
    return [...title, ...lines.flatMap((line) => fitLine(line, w))].join("\n");
  }
  const maxBoxWidth = Math.min(Math.floor(width), MAX_CONTENT_WIDTH);
  const boxWidth =
    opts.fit && !opts.title ? Math.min(maxBoxWidth, Math.max(...lines.map((l) => displayWidth(l))) + 4) : maxBoxWidth;
  const innerWidth = boxWidth - 4;
  const [tl, tr, bl, br, h, v] = opts.utf8 ? ["╭", "╮", "╰", "╯", "─", "│"] : ["+", "+", "+", "+", "-", "|"];
  const tinted = opts.borderColor !== undefined && opts.borderColor !== "default";
  const b = (s: string) => (opts.color && tinted ? paint(s, ANSI_CODES[opts.borderColor as "dim"], true) : s);
  const label = opts.title ? truncateWidth(singleLine(opts.title), Math.max(0, boxWidth - 6), opts.utf8) : "";
  const labelW = displayWidth(label);
  const top =
    labelW > 0
      ? `${b(tl + h)} ${tinted ? b(label) : bold(label, opts.color)} ${b(h.repeat(Math.max(1, boxWidth - 5 - labelW)) + tr)}`
      : b(tl + h.repeat(boxWidth - 2) + tr);
  const body = lines
    .flatMap((line) => fitLine(line, innerWidth))
    .map((row) => `${b(v)} ${row}${" ".repeat(Math.max(0, innerWidth - displayWidth(row)))} ${b(v)}`);
  return [top, ...body, b(bl + h.repeat(boxWidth - 2) + br)].join("\n");
}

/** A path relative to workdir, else to home as ~, else unchanged; sibling folders never match. */
export function shortenPath(path: string, workdir?: string, home?: string): string {
  const trim = (dir: string) => (dir === "/" ? "/" : dir.replace(/\/+$/, ""));
  const wd = workdir ? trim(workdir) : "";
  if ((wd.length > 1 || wd === "/") && path === wd) return ".";
  if (wd.length > 1 && path.startsWith(`${wd}/`)) return path.slice(wd.length + 1) || ".";
  const hm = home ? trim(home) : "";
  if (hm.length > 1 && path === hm) return "~";
  if (hm.length > 1 && path.startsWith(`${hm}/`)) return `~${path.slice(hm.length)}`;
  return path;
}
