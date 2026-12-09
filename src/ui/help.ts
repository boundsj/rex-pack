// Styled, width-aware CLI help renderer. Plain text off a TTY or under NO_COLOR; colored and grouped on a TTY.
import { bold, cyan, dim, displayWidth, green, paint, type RenderOptions, wrapWidth } from "./format.ts";

export interface HelpEntry {
  /** Command prefix, e.g. "rex-pack". */
  prefix: string;
  /** Primary command or subcommand name, e.g. "launch" or "wt cleanup". */
  command: string;
  /** Arguments / flags signature after the command name. */
  args?: string | undefined;
  /** Short description (wrapped cleanly to terminal width). */
  summary: string;
}

export interface HelpSection {
  title: string;
  note?: string | undefined;
  entries: readonly HelpEntry[];
}

export interface HelpNote {
  label: string;
  text: string;
}

export interface HelpDoc {
  name: string;
  tagline: string;
  sections: readonly HelpSection[];
  notes?: readonly HelpNote[] | undefined;
  footer?: readonly string[] | undefined;
}

const yellow = (text: string, color: boolean) => paint(text, "\x1b[33m", color);
const pad = (text: string, width: number) => text + " ".repeat(Math.max(0, width - displayWidth(text)));

function renderHeader(doc: HelpDoc, opts: RenderOptions): string {
  if (!opts.color) return `${doc.name}: ${doc.tagline}`;
  const icon = opts.utf8 ? "🦖 " : "";
  const sep = opts.utf8 ? " — " : ": ";
  return `${icon}${bold(cyan(doc.name, true), true)}${dim(sep, true)}${doc.tagline}`;
}

function formatSignature(entry: HelpEntry, color: boolean): { plain: string; styled: string } {
  const lead = entry.prefix ? `${entry.prefix} ` : "";
  const args = entry.args ? ` ${entry.args}` : "";
  const plain = `${lead}${entry.command}${args}`;
  if (!color) return { plain, styled: plain };
  const styled = `${dim(lead, true)}${bold(cyan(entry.command, true), true)}${dim(args, true)}`;
  return { plain, styled };
}

function renderEntry(entry: HelpEntry, colWidth: number | null, totalWidth: number, color: boolean): string[] {
  const { plain, styled } = formatSignature(entry, color);
  if (colWidth !== null) {
    const gap = " ".repeat(colWidth - displayWidth(plain) + 2);
    const wrapped = wrapWidth(entry.summary, totalWidth - 2 - colWidth - 2);
    const indent = " ".repeat(2 + colWidth + 2);
    return wrapped.map((line, i) => (i === 0 ? `  ${styled}${gap}${line}` : `${indent}${line}`));
  }
  const wrapped = wrapWidth(entry.summary, Math.max(24, totalWidth - 6));
  return [`  ${styled}`, ...wrapped.map((line) => `      ${line}`)];
}

function renderSection(section: HelpSection, totalWidth: number, opts: RenderOptions): string[] {
  const heading = opts.color ? bold(yellow(section.title.toUpperCase(), true), true) : section.title.toUpperCase();
  const note = section.note ? ` ${dim(opts.utf8 ? `· ${section.note}` : `(${section.note})`, opts.color)}` : "";
  const out = [`${heading}${note}`];
  const widths = section.entries.map((entry) => displayWidth(formatSignature(entry, false).plain));
  const maxWidth = widths.length ? Math.max(...widths) : 0;
  const canInline = maxWidth <= Math.min(44, Math.floor(totalWidth * 0.48)) && totalWidth - 2 - maxWidth - 2 >= 28;
  const colWidth = canInline ? maxWidth : null;
  for (const entry of section.entries) out.push(...renderEntry(entry, colWidth, totalWidth, opts.color));
  return out;
}

function renderNotes(notes: readonly HelpNote[], totalWidth: number, opts: RenderOptions): string[] {
  const out: string[] = [];
  const labelWidth = Math.max(...notes.map((n) => displayWidth(n.label)));
  const avail = Math.max(24, totalWidth - 2 - labelWidth - 2);
  const indent = " ".repeat(2 + labelWidth + 2);
  for (const note of notes) {
    const label = opts.color ? green(pad(note.label, labelWidth), true) : pad(note.label, labelWidth);
    const lines = wrapWidth(note.text, avail);
    out.push(
      ...lines.map((line, i) =>
        i === 0 ? `  ${label}  ${dim(line, opts.color)}` : `${indent}${dim(line, opts.color)}`,
      ),
    );
  }
  return out;
}

/** Render a structured HelpDoc with color and wrapping when on a TTY, or clean plain text when piped. */
export function renderHelp(doc: HelpDoc, opts: RenderOptions): string {
  const width = Math.max(60, Math.min(104, opts.width ?? 92));
  const blocks: string[] = [renderHeader(doc, opts)];
  for (const section of doc.sections) blocks.push(renderSection(section, width, opts).join("\n"));
  if (doc.notes?.length) blocks.push(renderNotes(doc.notes, width, opts).join("\n"));
  if (doc.footer?.length) {
    blocks.push(
      doc.footer.flatMap((line) => wrapWidth(line, width).map((wrapped) => dim(wrapped, opts.color))).join("\n"),
    );
  }
  return blocks.join("\n\n");
}
