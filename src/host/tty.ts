import {
  MIN_LIVE_WIDTH,
  countTrailingNewlines,
  displayWidth,
  trimDuplicateLeadingBlank,
  truncateWidth,
} from "./format.ts";

export interface PaneStream {
  write(chunk: string): unknown;
  isTTY?: boolean | undefined;
  columns?: number | undefined;
}

export interface PaneWriterOptions {
  isTTY?: boolean | undefined;
  columns?: number | undefined;
  utf8?: boolean | undefined;
}

const ANSI_SGR_TOKEN_RE = /(\x1b\[[0-9;]*m)/g;
const UNSAFE_CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

function normalizeColumns(columns: number | undefined): number | undefined {
  if (typeof columns !== "number" || !Number.isFinite(columns) || columns <= 0) return undefined;
  return Math.floor(columns);
}

function normalizeLiveLine(text: string): string {
  const parts = text.split(ANSI_SGR_TOKEN_RE);
  let out = "";
  for (const part of parts) {
    if (part.length === 0) continue;
    if (part.startsWith("\x1b[") && part.endsWith("m")) {
      out += part;
      continue;
    }
    out += part
      .replace(/[\r\n\t\u0085\u2028\u2029]+/g, " ")
      .replace(UNSAFE_CONTROL_RE, "");
  }
  return out;
}

function formatLiveLine(text: string, columns: number, utf8: boolean): string {
  return truncateWidth(normalizeLiveLine(text), Math.max(1, columns - 1), utf8);
}

export class PaneWriter {
  readonly isTTY: boolean;

  private readonly stream: PaneStream;
  private readonly utf8: boolean;
  private columns: number | undefined;
  private lastWidth: number | undefined;
  private liveLines: string[] = [];
  private writtenWidths: number[] = [];
  private desiredLines: string[] = [];
  private trailingNewlines = 0;
  private paused = false;
  private stopped = false;

  constructor(stream: PaneStream, opts: PaneWriterOptions = {}) {
    this.stream = stream;
    this.isTTY = Boolean(opts.isTTY ?? stream.isTTY);
    this.columns = normalizeColumns(opts.columns ?? stream.columns);
    this.utf8 = opts.utf8 ?? true;
  }

  private eraseSequence(): string {
    if (this.liveLines.length === 0) return "";
    return "\r\x1b[2K" + "\x1b[1A\r\x1b[2K".repeat(this.liveLines.length - 1);
  }

  private clearActiveState(): void {
    this.liveLines = [];
    this.writtenWidths = [];
    this.lastWidth = undefined;
  }

  private formatLines(lines: ReadonlyArray<string>, columns: number): { formatted: string[]; widths: number[] } {
    const formatted = lines.map((line) => formatLiveLine(line, columns, this.utf8));
    const widths = formatted.map((line) => displayWidth(line));
    return { formatted, widths };
  }

  commit(text: string): void {
    this.commitAll([text]);
  }

  commitAll(chunks: ReadonlyArray<string>): void {
    let combined = "";
    let trailing = this.trailingNewlines;
    for (const chunk of chunks) {
      if (chunk.length === 0) continue;
      const normalized = trimDuplicateLeadingBlank(trailing, chunk);
      if (normalized.length === 0) continue;
      combined += normalized;
      trailing = countTrailingNewlines(trailing, normalized);
    }
    if (combined.length === 0) return;
    if (!this.isTTY || this.liveLines.length === 0) {
      this.trailingNewlines = trailing;
      this.stream.write(combined);
      return;
    }
    const erase = this.eraseSequence();
    const sep = combined.endsWith("\n") ? "" : "\n";
    const liveBlock = this.liveLines.join("\n");
    this.trailingNewlines = countTrailingNewlines(trailing, sep);
    this.stream.write(`${erase}${combined}${sep}${liveBlock}`);
  }

  commitRaw(text: string): void {
    if (text.length === 0) return;
    if (!this.isTTY || this.liveLines.length === 0) {
      this.trailingNewlines = countTrailingNewlines(this.trailingNewlines, text);
      this.stream.write(text);
      return;
    }
    const erase = this.eraseSequence();
    const sep = text.endsWith("\n") ? "" : "\n";
    const liveBlock = this.liveLines.join("\n");
    this.trailingNewlines = countTrailingNewlines(this.trailingNewlines, text + sep);
    this.stream.write(`${erase}${text}${sep}${liveBlock}`);
  }

  noteExternalOutput(text: string): void {
    if (text.length === 0) return;
    this.trailingNewlines = countTrailingNewlines(this.trailingNewlines, text);
  }

  updateLive(lines: ReadonlyArray<string>): void {
    if (!this.isTTY || this.stopped) return;
    this.desiredLines = [...lines];
    if (this.paused) return;
    if (lines.length === 0 || this.columns === undefined || this.columns < MIN_LIVE_WIDTH) {
      if (this.liveLines.length > 0) {
        const erase = this.eraseSequence();
        this.clearActiveState();
        this.stream.write(erase);
      }
      return;
    }
    const { formatted, widths } = this.formatLines(lines, this.columns);
    const payload = `${this.eraseSequence()}${formatted.join("\n")}`;
    this.liveLines = formatted;
    this.writtenWidths = widths;
    this.lastWidth = this.columns;
    this.stream.write(payload);
  }

  pauseLive(): void {
    if (!this.isTTY) return;
    this.paused = true;
    if (this.liveLines.length > 0) {
      const erase = this.eraseSequence();
      this.clearActiveState();
      this.stream.write(erase);
    }
  }

  resumeLive(): void {
    if (!this.isTTY || this.stopped || !this.paused) return;
    this.paused = false;
    if (this.desiredLines.length === 0 || this.columns === undefined || this.columns < MIN_LIVE_WIDTH) {
      return;
    }
    const { formatted, widths } = this.formatLines(this.desiredLines, this.columns);
    this.liveLines = formatted;
    this.writtenWidths = widths;
    this.lastWidth = this.columns;
    this.stream.write(formatted.join("\n"));
  }

  clearLive(): void {
    if (!this.isTTY) return;
    this.desiredLines = [];
    if (this.liveLines.length > 0) {
      const erase = this.eraseSequence();
      this.clearActiveState();
      this.stream.write(erase);
    }
  }

  resize(newColumns: number | undefined): void {
    if (!this.isTTY) return;
    const nextCols = normalizeColumns(newColumns);
    if (this.liveLines.length === 0) {
      this.columns = nextCols;
      return;
    }

    const prevWidth = this.lastWidth ?? this.columns ?? 0;
    const fitsSingleRow = nextCols !== undefined
      && (nextCols >= prevWidth || this.writtenWidths.every((w) => w <= nextCols));

    if (fitsSingleRow) {
      const erase = this.eraseSequence();
      this.columns = nextCols;
      if (this.stopped || this.paused || this.desiredLines.length === 0 || nextCols < MIN_LIVE_WIDTH) {
        this.clearActiveState();
        this.stream.write(erase);
        return;
      }
      const { formatted, widths } = this.formatLines(this.desiredLines, nextCols);
      this.liveLines = formatted;
      this.writtenWidths = widths;
      this.lastWidth = nextCols;
      this.stream.write(`${erase}${formatted.join("\n")}`);
      return;
    }

    // Ambiguous shrink (reflow vs clip): never cursor-up into potentially permanent rows above.
    this.columns = nextCols;
    this.clearActiveState();
    if (this.stopped || this.paused || this.desiredLines.length === 0 || nextCols === undefined || nextCols < MIN_LIVE_WIDTH) {
      this.stream.write("\r\x1b[2K\n");
      return;
    }
    const { formatted, widths } = this.formatLines(this.desiredLines, nextCols);
    this.liveLines = formatted;
    this.writtenWidths = widths;
    this.lastWidth = nextCols;
    this.stream.write(`\r\x1b[2K\n${formatted.join("\n")}`);
  }

  stop(): void {
    if (!this.isTTY) return;
    this.stopped = true;
    this.desiredLines = [];
    if (this.liveLines.length > 0) {
      const erase = this.eraseSequence();
      this.clearActiveState();
      this.stream.write(erase);
    }
  }
}
