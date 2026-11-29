// Pure display-width, sanitization, wrapping, color, and box formatting helpers (zero I/O).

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
const SAFE_CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const AMBIGUOUS_UNICODE_SPACE_RE = /[\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/g;
const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;
const ANSI_TOKEN_RE = /(\x1b\[[0-9;]*m)/g;

const ZERO_WIDTH_GRAPHEME_RE = /^[\p{Cc}\p{Mark}\p{Cf}\uFE00-\uFE0F\u{E0100}-\u{E01EF}]+$/u;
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

export function paint(text: string, code: string, color: boolean): string {
  if (!color || text.length === 0) return text;
  return `${code}${text}\x1b[0m`;
}

export function bold(text: string, color: boolean): string {
  return paint(text, "\x1b[1m", color);
}

export function dim(text: string, color: boolean): string {
  return paint(text, "\x1b[2m", color);
}

export function red(text: string, color: boolean): string {
  return paint(text, "\x1b[31m", color);
}

export function green(text: string, color: boolean): string {
  return paint(text, "\x1b[32m", color);
}

export function cyan(text: string, color: boolean): string {
  return paint(text, "\x1b[36m", color);
}

export function detectRenderOptions(
  env: Record<string, string | undefined> = {},
  stdout?: DetectStdout,
  home?: string,
): RenderOptions {
  const color = Boolean(stdout?.isTTY)
    && !(env.NO_COLOR && env.NO_COLOR.length > 0)
    && env.TERM !== "dumb";
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
  const utf8 = /utf-?8/i.test(locale);
  const width = typeof stdout?.columns === "number" && Number.isFinite(stdout.columns) && stdout.columns > 0
    ? Math.floor(stdout.columns)
    : undefined;
  const resolvedHome = home ?? (env.HOME && env.HOME.length > 0 ? env.HOME : undefined);

  const opts: RenderOptions = { color, utf8 };
  if (width !== undefined) opts.width = width;
  if (resolvedHome !== undefined) opts.home = resolvedHome;
  return opts;
}

function stripUnsafeControls(text: string): string {
  return text.replace(SAFE_CONTROL_RE, "");
}

export function singleLine(text: string): string {
  return stripUnsafeControls(text.replace(/[\r\n\t\u0085\u2028\u2029]+/g, " "))
    .replace(/ {2,}/g, " ")
    .trim();
}

export function sanitizeMultiline(text: string): string {
  const normalized = text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0085\u2028\u2029]/g, "\n")
    .replace(/\t/g, "  ");
  return stripUnsafeControls(normalized);
}

/**
 * Visibly encode ambiguous whitespace, hard line breaks, and literal backslashes in approval grant
 * fields so box wrapping and right-padding never collapse distinct grants to identical cards.
 */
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

  const hasTextSelector = grapheme.includes("\uFE0E") && !grapheme.includes("\uFE0F") && !grapheme.includes("\u200D");
  if (hasTextSelector) {
    if (EMOJI_PRESENTATION_RE.test(grapheme) || EXTENDED_PICTOGRAPHIC_RE.test(grapheme)) return 1;
  } else {
    if (EMOJI_PRESENTATION_RE.test(grapheme)) return 2;
    if (EXTENDED_PICTOGRAPHIC_RE.test(grapheme) && (grapheme.includes("\uFE0F") || grapheme.includes("\u200D"))) {
      return 2;
    }
  }

  const cp = grapheme.codePointAt(0);
  if (cp !== undefined && isEastAsianWide(cp)) return 2;
  return 1;
}

export function displayWidth(text: string): number {
  if (text.length === 0) return 0;
  const plain = text.replace(ANSI_SGR_RE, "");
  let width = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(plain)) {
    width += graphemeWidth(segment);
  }
  return width;
}

export function truncateWidth(text: string, maxWidth: number, utf8 = true): string {
  const limit = Math.floor(maxWidth);
  if (limit <= 0) return "";
  if (displayWidth(text) <= limit) return text;

  const ellipsis = utf8 ? "…" : "...";
  const ellipsisWidth = utf8 ? 1 : 3;
  if (limit <= ellipsisWidth) {
    return utf8 ? "…".slice(0, limit) : ".".repeat(limit);
  }

  const target = limit - ellipsisWidth;
  let used = 0;
  let out = "";
  let openAnsi = false;
  let stopped = false;

  for (const part of text.split(ANSI_TOKEN_RE)) {
    if (part.length === 0) continue;
    if (part.startsWith("\x1b[") && part.endsWith("m")) {
      out += part;
      openAnsi = part !== "\x1b[0m" && part !== "\x1b[m";
      continue;
    }
    for (const { segment } of GRAPHEME_SEGMENTER.segment(part)) {
      const w = graphemeWidth(segment);
      if (used + w > target) {
        stopped = true;
        break;
      }
      out += segment;
      used += w;
    }
    if (stopped) break;
  }

  if (openAnsi) out += "\x1b[0m";
  return out + ellipsis;
}

function breakLongWord(
  word: string,
  firstLimit: number,
  restLimit: number,
  prefix = "",
  preservePrefix = false,
): string[] {
  const out: string[] = [];
  let current = "";
  let currentW = 0;
  let usePrefix = prefix;

  for (const { segment } of GRAPHEME_SEGMENTER.segment(word)) {
    const w = graphemeWidth(segment);
    if (usePrefix.length > 0) {
      if (usePrefix.length + w <= firstLimit) {
        current = usePrefix + segment;
        currentW = usePrefix.length + w;
      } else {
        if (preservePrefix) out.push(usePrefix);
        current = segment;
        currentW = w;
      }
      usePrefix = "";
      continue;
    }
    const limit = out.length === 0 ? firstLimit : restLimit;
    if (currentW > 0 && currentW + w > limit) {
      out.push(current);
      current = segment;
      currentW = w;
    } else {
      current += segment;
      currentW += w;
    }
  }
  if (usePrefix.length > 0 && preservePrefix) out.push(usePrefix);
  if (current.length > 0) out.push(current);
  return out;
}

function wrapSingleParagraph(rawLine: string, firstLimit: number, restLimit: number): string[] {
  if (rawLine.length === 0) return [""];
  const tokens = rawLine.split(/( +)/).filter((t) => t.length > 0);
  if (tokens.length === 0) return [""];

  const firstToken = tokens[0];
  if (tokens.length === 1 && firstToken !== undefined && /^ +$/.test(firstToken)) {
    return [""];
  }

  const lines: string[] = [];
  let current = "";
  let currentW = 0;
  let pendingSpace = "";
  let leadingSpace = "";

  const currentLimit = () => (lines.length === 0 ? firstLimit : restLimit);

  for (const token of tokens) {
    if (/^ +$/.test(token)) {
      if (current.length === 0 && lines.length === 0) {
        leadingSpace += token;
      } else if (current.length > 0) {
        pendingSpace = token;
      }
      continue;
    }

    const limit = currentLimit();
    const wordW = displayWidth(token);

    if (current.length > 0) {
      const spaceW = pendingSpace.length;
      if (currentW + spaceW + wordW <= limit) {
        current += pendingSpace + token;
        currentW += spaceW + wordW;
        pendingSpace = "";
        continue;
      }
      lines.push(current);
      current = "";
      currentW = 0;
      pendingSpace = "";
    }

    const nextLimit = currentLimit();
    const prefix = lines.length === 0 && leadingSpace.length > 0 && leadingSpace.length < nextLimit
      ? leadingSpace
      : "";
    leadingSpace = "";
    const prefixW = prefix.length;

    if (prefixW + wordW <= nextLimit) {
      current = prefix + token;
      currentW = prefixW + wordW;
    } else {
      const chunks = breakLongWord(token, nextLimit, restLimit, prefix);
      for (let i = 0; i < chunks.length - 1; i++) {
        lines.push(chunks[i]!);
      }
      const last = chunks[chunks.length - 1] ?? "";
      current = last;
      currentW = displayWidth(last);
    }
  }

  if (current.length > 0) lines.push(current);
  return lines.length > 0 ? lines : [""];
}

function wrapSingleParagraphLossless(rawLine: string, limit: number): string[] {
  if (rawLine.length === 0) return [""];
  const tokens = rawLine.split(/( +)/).filter((t) => t.length > 0);
  if (tokens.length === 0) return [""];

  const lines: string[] = [];
  let current = "";
  let currentW = 0;
  let pendingSpace = "";

  for (const token of tokens) {
    if (/^ +$/.test(token)) {
      pendingSpace += token;
      continue;
    }

    const wordW = displayWidth(token);

    if (current.length > 0) {
      const spaceW = pendingSpace.length;
      if (currentW + spaceW + wordW <= limit) {
        current += pendingSpace + token;
        currentW += spaceW + wordW;
        pendingSpace = "";
        continue;
      }
      lines.push(current);
      current = "";
      currentW = 0;
    }

    // Preserve significant spaces across row boundaries by carrying them onto the next row(s).
    while (pendingSpace.length >= limit) {
      lines.push(pendingSpace.slice(0, limit));
      pendingSpace = pendingSpace.slice(limit);
    }

    const prefix = pendingSpace;
    pendingSpace = "";
    const prefixW = prefix.length;

    if (prefixW + wordW <= limit) {
      current = prefix + token;
      currentW = prefixW + wordW;
    } else {
      const chunks = breakLongWord(token, limit, limit, prefix, true);
      for (let i = 0; i < chunks.length - 1; i++) {
        lines.push(chunks[i]!);
      }
      const last = chunks[chunks.length - 1] ?? "";
      current = last;
      currentW = displayWidth(last);
    }
  }

  if (pendingSpace.length > 0) {
    if (current.length > 0 && currentW + pendingSpace.length <= limit) {
      current += pendingSpace;
      pendingSpace = "";
    } else {
      if (current.length > 0) {
        lines.push(current);
        current = "";
        currentW = 0;
      }
      while (pendingSpace.length > limit) {
        lines.push(pendingSpace.slice(0, limit));
        pendingSpace = pendingSpace.slice(limit);
      }
      if (pendingSpace.length > 0) {
        current = pendingSpace;
        currentW = pendingSpace.length;
        pendingSpace = "";
      }
    }
  }

  if (current.length > 0) lines.push(current);
  return lines.length > 0 ? lines : [""];
}

export function wrapWidth(text: string, maxWidth: number): string[] {
  const limit = Math.max(1, Math.floor(maxWidth));
  const clean = sanitizeMultiline(text);
  const out: string[] = [];
  for (const rawLine of clean.split("\n")) {
    out.push(...wrapSingleParagraph(rawLine, limit, limit));
  }
  return out;
}

export function wrapWidthLossless(text: string, maxWidth: number): string[] {
  const limit = Math.max(1, Math.floor(maxWidth));
  const clean = sanitizeMultiline(text);
  const out: string[] = [];
  for (const rawLine of clean.split("\n")) {
    out.push(...wrapSingleParagraphLossless(rawLine, limit));
  }
  return out;
}

export function wrapWidthWithFirstLine(text: string, firstMaxWidth: number, restMaxWidth: number): string[] {
  const firstLimit = Math.max(1, Math.floor(firstMaxWidth));
  const restLimit = Math.max(1, Math.floor(restMaxWidth));
  const clean = sanitizeMultiline(text);
  const out: string[] = [];
  const rawLines = clean.split("\n");
  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i]!;
    out.push(...wrapSingleParagraph(rawLine, i === 0 ? firstLimit : restLimit, restLimit));
  }
  return out;
}

export function formatDuration(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const tenths = Math.round(safeMs / 100);
  if (tenths < 600) {
    return `${(tenths / 10).toFixed(1)}s`;
  }
  const totalSeconds = Math.round(safeMs / 1000);
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return `${hours}h ${minutes}m`;
}

export function formatClock(iso: string, timeZone = "UTC"): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "--:--";
  const date = new Date(ms);
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone,
    }).formatToParts(date);
    const hour = parts.find((p) => p.type === "hour")?.value;
    const minute = parts.find((p) => p.type === "minute")?.value;
    if (hour !== undefined && minute !== undefined) return `${hour}:${minute}`;
  } catch {
    // Fall back to UTC if an invalid timezone identifier is supplied.
  }
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function renderProgressBar(
  current: number,
  total: number | undefined,
  width: number,
  utf8: boolean,
): string {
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

function paintBoxBorder(text: string, borderColor: BoxColor | undefined, color: boolean): string {
  if (!color || !borderColor || borderColor === "default") return text;
  return paint(text, ANSI_CODES[borderColor], true);
}

export function renderBox(lines: ReadonlyArray<string>, opts: BoxOptions): string {
  const width = opts.width ?? 80;
  const wrap = opts.wrap === true;
  const wrapLine = opts.preserveSpaces === true ? wrapWidthLossless : wrapWidth;

  if (width < MIN_BOX_WIDTH) {
    const contentWidth = Math.max(1, Math.floor(width));
    const out: string[] = [];
    if (opts.title) {
      if (wrap) {
        out.push(...wrapLine(opts.title, contentWidth));
      } else {
        out.push(truncateWidth(singleLine(opts.title), contentWidth, opts.utf8));
      }
    }
    for (const line of lines) {
      if (wrap) {
        out.push(...wrapLine(line, contentWidth));
      } else {
        const flat = line.replace(/[\r\n\t]+/g, " ");
        out.push(truncateWidth(flat, contentWidth, opts.utf8));
      }
    }
    return out.join("\n");
  }

  const maxBoxWidth = Math.min(Math.floor(width), MAX_CONTENT_WIDTH);
  const boxWidth = opts.fit && !opts.title
    ? Math.min(maxBoxWidth, Math.max(...lines.map((line) => displayWidth(line))) + 4)
    : maxBoxWidth;
  const innerWidth = boxWidth - 4;
  const tl = opts.utf8 ? "╭" : "+";
  const tr = opts.utf8 ? "╮" : "+";
  const bl = opts.utf8 ? "╰" : "+";
  const br = opts.utf8 ? "╯" : "+";
  const h = opts.utf8 ? "─" : "-";
  const v = opts.utf8 ? "│" : "|";

  const b = (s: string) => paintBoxBorder(s, opts.borderColor, opts.color);
  const rows: string[] = [];

  const cleanTitle = opts.title ? singleLine(opts.title) : "";
  if (cleanTitle.length > 0) {
    const maxTitleWidth = Math.max(0, boxWidth - 6);
    const label = truncateWidth(cleanTitle, maxTitleWidth, opts.utf8);
    const labelW = displayWidth(label);
    if (labelW > 0) {
      const rightFill = Math.max(1, boxWidth - 5 - labelW);
      const styledLabel = opts.borderColor && opts.borderColor !== "default"
        ? paintBoxBorder(label, opts.borderColor, opts.color)
        : bold(label, opts.color);
      rows.push(`${b(tl + h)} ${styledLabel} ${b(h.repeat(rightFill) + tr)}`);
    } else {
      rows.push(b(tl + h.repeat(boxWidth - 2) + tr));
    }
  } else {
    rows.push(b(tl + h.repeat(boxWidth - 2) + tr));
  }

  const physicalLines: string[] = [];
  for (const line of lines) {
    if (wrap) {
      physicalLines.push(...wrapLine(line, innerWidth));
    } else {
      const flat = line.replace(/[\r\n\t]+/g, " ");
      physicalLines.push(truncateWidth(flat, innerWidth, opts.utf8));
    }
  }

  for (const row of physicalLines) {
    const pad = Math.max(0, innerWidth - displayWidth(row));
    rows.push(`${b(v)} ${row}${" ".repeat(pad)} ${b(v)}`);
  }

  rows.push(b(bl + h.repeat(boxWidth - 2) + br));
  return rows.join("\n");
}
