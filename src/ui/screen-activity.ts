// Reduces a pane capture to what counts as progress: spinner frames, elapsed timers, and cursor churn drop out.
import { createHash } from "node:crypto";

const CHA_RE = /\x1b\[[01]?G/g;
const NON_ERASE_ESCAPE_RE = new RegExp(
  [
    "\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)",
    "\\x1b[PX^_][^\\x07\\x1b]*(?:\\x1b\\\\|\\x07)",
    "\\x1b\\[(?![0-2]?K)[0-?]*[ -/]*[@-~]",
    "\\x9b[0-?]*[ -/]*[@-~]",
    "\\x1b[ -/]+[@-~]",
    "\\x1b[0-?@-Z\\\\-_a-~]",
  ].join("|"),
  "g",
);
const OVERWRITE_RE = /\r|\x1b\[([0-2]?)K/g;
const INVISIBLE_RE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u061c]/g;
const SPIN_SET = "\\u2800-\\u28ff\\u25d0-\\u25d3\\u25dc-\\u25df\\u25f0-\\u25f7\\u2722-\\u274b";
const UNICODE_SPIN_RE = new RegExp(`(?<![^ \\t])[${SPIN_SET}]|[${SPIN_SET}](?![^ \\t])`, "gu");
const ASCII_SPIN_RE = /^([ \t]*)[|/\\-](?=[ \t])/;
const BULLET_SPIN_RE = /^([ \t]*)[\u00b7\u2022*\u25cf\u25cb\u25ce](?=[ \t]+[A-Za-z]+ing\b)/;
const WORKING_VERBS =
  "thinking|working|running|loading|waiting|generating|streaming|processing|searching|reading|writing|executing|analyzing|planning|pondering|brewing";
const STATUS_LINE_RE = new RegExp(`^[ \\t]*(?:<spin>|(?:${WORKING_VERBS})\\b)`, "i");
const ELLIPSIS_RE = /\b([A-Za-z]+ing)(?:\.{1,3}|\u2026)/g;
const COMPOUND_DURATION_RE = /\b(?:\d+h\s*)?\d+m\s*\d+(?:\.\d+)?s\b/g;
const CLOCK_RE = /(?<![\w.:/])\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AP]M)?\b/g;
const SINGLE_DURATION_RE = /\b\d+(?:\.\d+)?(?:ms|s)\b/g;
const BRACKETED_TIMER_RE = /[([]\s*<dur>\s*[)\]]/g;
const MINUTE_RE = /(?<=^|[\s(\u00b7|\u2022-])\d+m(?=$|[\s)\u00b7|\u2022,-])/g;

const segmenter = new Intl.Segmenter();

function resolveOverwrites(line: string): string {
  const cells: string[] = [];
  let col = 0;
  let from = 0;
  const write = (text: string) => {
    for (const { segment } of segmenter.segment(text)) cells[col++] = segment;
  };
  for (const m of line.matchAll(OVERWRITE_RE)) {
    write(line.slice(from, m.index));
    from = m.index + m[0].length;
    if (m[0] === "\r") col = 0;
    else if (m[1] === "2") cells.fill(" ");
    else if (m[1] === "1") cells.fill(" ", 0, Math.min(col + 1, cells.length));
    else cells.length = Math.min(cells.length, col);
  }
  write(line.slice(from));
  return Array.from(cells, (cell) => cell ?? " ").join("");
}

function trimEnd(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
  return line.slice(0, end);
}

function normalizeLine(raw: string): string {
  let line = raw.replace(CHA_RE, "\r").replace(NON_ERASE_ESCAPE_RE, "");
  if (line.includes("\r") || line.includes("\x1b[")) line = resolveOverwrites(line);
  line = line
    .replace(INVISIBLE_RE, "")
    .replace(UNICODE_SPIN_RE, "<spin>")
    .replace(ASCII_SPIN_RE, "$1<spin>")
    .replace(BULLET_SPIN_RE, "$1<spin>");
  if (STATUS_LINE_RE.test(line)) line = line.replace(ELLIPSIS_RE, "$1");
  line = line
    .replace(COMPOUND_DURATION_RE, "<dur>")
    .replace(CLOCK_RE, "<dur>")
    .replace(SINGLE_DURATION_RE, "<dur>")
    .replace(MINUTE_RE, "<dur>")
    .replace(BRACKETED_TIMER_RE, "<dur>");
  return trimEnd(line);
}

export function normalizePaneScreen(raw: string): string {
  const lines = raw.split(/\r?\n/).map(normalizeLine);
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start] === "") start++;
  while (end > start && lines[end - 1] === "") end--;
  return lines.slice(start, end).join("\n");
}

export function paneScreenFingerprint(raw: string): string {
  return createHash("sha256").update(normalizePaneScreen(raw)).digest("hex");
}
