import {
  ANSI_SGR_TOKEN_RE,
  countTrailingNewlines,
  displayWidth,
  MIN_LIVE_WIDTH,
  stripUnsafeControls,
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

function normalizeColumns(columns: number | undefined): number | undefined {
  if (typeof columns !== "number" || !Number.isFinite(columns) || columns <= 0) return undefined;
  return Math.floor(columns);
}

function formatLiveLine(text: string, columns: number, utf8: boolean): string {
  let out = "";
  for (const part of text.split(ANSI_SGR_TOKEN_RE)) {
    if (part.startsWith("\x1b[") && part.endsWith("m")) out += part;
    else out += stripUnsafeControls(part.replace(/[\r\n\t\u0085\u2028\u2029]+/g, " "));
  }
  return truncateWidth(out, Math.max(1, columns - 1), utf8);
}

/** Permanent output plus a redrawable block of live status lines at the bottom of a terminal pane. */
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
    return `\r\x1b[2K${"\x1b[1A\r\x1b[2K".repeat(this.liveLines.length - 1)}`;
  }

  private clearActiveState(): void {
    this.liveLines = [];
    this.writtenWidths = [];
    this.lastWidth = undefined;
  }

  private eraseLive(): void {
    if (this.liveLines.length === 0) return;
    const erase = this.eraseSequence();
    this.clearActiveState();
    this.stream.write(erase);
  }

  private canDraw(columns: number | undefined): columns is number {
    return !this.stopped && !this.paused && this.desiredLines.length > 0 && (columns ?? 0) >= MIN_LIVE_WIDTH;
  }

  private draw(prefix: string, columns: number): void {
    this.liveLines = this.desiredLines.map((line) => formatLiveLine(line, columns, this.utf8));
    this.writtenWidths = this.liveLines.map((line) => displayWidth(line));
    this.lastWidth = columns;
    this.stream.write(`${prefix}${this.liveLines.join("\n")}`);
  }

  commit(text: string): void {
    this.commitAll([text]);
  }

  commitAll(chunks: ReadonlyArray<string>): void {
    let combined = "";
    let trailing = this.trailingNewlines;
    for (const chunk of chunks) {
      const normalized = trimDuplicateLeadingBlank(trailing, chunk);
      combined += normalized;
      trailing = countTrailingNewlines(trailing, normalized);
    }
    this.commitRaw(combined);
  }

  commitRaw(text: string): void {
    if (text.length === 0) return;
    if (!this.isTTY || this.liveLines.length === 0) {
      this.noteExternalOutput(text);
      this.stream.write(text);
      return;
    }
    const sep = text.endsWith("\n") ? "" : "\n";
    this.trailingNewlines = countTrailingNewlines(this.trailingNewlines, text + sep);
    this.stream.write(`${this.eraseSequence()}${text}${sep}${this.liveLines.join("\n")}`);
  }

  noteExternalOutput(text: string): void {
    this.trailingNewlines = countTrailingNewlines(this.trailingNewlines, text);
  }

  updateLive(lines: ReadonlyArray<string>): void {
    if (!this.isTTY || this.stopped) return;
    this.desiredLines = [...lines];
    if (this.paused) return;
    if (this.canDraw(this.columns)) this.draw(this.eraseSequence(), this.columns);
    else this.eraseLive();
  }

  pauseLive(): void {
    if (!this.isTTY) return;
    this.paused = true;
    this.eraseLive();
  }

  resumeLive(): void {
    if (!this.isTTY || this.stopped || !this.paused) return;
    this.paused = false;
    if (this.canDraw(this.columns)) this.draw("", this.columns);
  }

  clearLive(): void {
    if (!this.isTTY) return;
    this.desiredLines = [];
    this.eraseLive();
  }

  resize(newColumns: number | undefined): void {
    if (!this.isTTY) return;
    const nextCols = normalizeColumns(newColumns);
    const prevWidth = this.lastWidth ?? this.columns ?? 0;
    const hadLive = this.liveLines.length > 0;
    this.columns = nextCols;
    if (!hadLive) return;
    const fitsSingleRow =
      nextCols !== undefined && (nextCols >= prevWidth || this.writtenWidths.every((w) => w <= nextCols));
    // Ambiguous shrink (reflow vs clip): never cursor-up into potentially permanent rows above.
    const prefix = fitsSingleRow ? this.eraseSequence() : "\r\x1b[2K\n";
    this.clearActiveState();
    if (this.canDraw(nextCols)) this.draw(prefix, nextCols);
    else this.stream.write(prefix);
  }

  stop(): void {
    if (!this.isTTY) return;
    this.stopped = true;
    this.desiredLines = [];
    this.eraseLive();
  }
}
