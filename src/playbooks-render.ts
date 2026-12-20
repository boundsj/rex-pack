// Pure state and terminal rendering for the interactive `rex-pack playbooks` TUI.
import { basename } from "node:path";
import type { Config } from "./config.ts";
import type { PlaybookEntry, PlaybookListing, PlaybookRole } from "./playbooks.ts";
import {
  bold,
  cyan,
  dim,
  displayWidth,
  green,
  paint,
  red,
  shortenPath,
  singleLine,
  stripUnsafeControls,
  truncateWidth,
  wrapWidth,
} from "./ui/format.ts";
import { resolveWorker } from "./workers.ts";

export type TuiScreen = "list" | "detail" | "markdown";

export interface TuiState {
  screen: TuiScreen;
  selected: number;
  listOffset: number;
  detailScroll: number;
  mdScroll: number;
  mdText: string | null;
  mdError: string | null;
}

export interface TuiRenderOptions {
  width: number;
  height: number;
  color: boolean;
  utf8: boolean;
  home?: string | undefined;
}

export interface RenderedScreen {
  frame: string;
  listPageSize: number;
  maxDetailScroll: number;
  maxMdScroll: number;
}

const ROW_BG = "\x1b[48;5;237m";
const yellow = (text: string, color: boolean): string => paint(text, "\x1b[33m", color);
const safe = (text: string): string => singleLine(stripUnsafeControls(text));
const pad = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - displayWidth(text)));

export function createTuiState(_listing: PlaybookListing): TuiState {
  return {
    screen: "list",
    selected: 0,
    listOffset: 0,
    detailScroll: 0,
    mdScroll: 0,
    mdText: null,
    mdError: null,
  };
}

function highlightRow(text: string, width: number, color: boolean): string {
  const padded = pad(truncateWidth(text, width, true), width);
  if (!color) return padded;
  return `${ROW_BG}${padded.replaceAll("\x1b[0m", `\x1b[0m${ROW_BG}`)}\x1b[0m`;
}

function chars(utf8: boolean) {
  return utf8
    ? { tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│", ml: "├", mr: "┤", ptr: "▸", sep: "›", dot: "·" }
    : { tl: "+", tr: "+", bl: "+", br: "+", h: "-", v: "|", ml: "+", mr: "+", ptr: ">", sep: ">", dot: "-" };
}

function statusBadge(entry: PlaybookEntry, opts: TuiRenderOptions): { plain: string; styled: string } {
  if (entry.errors.length > 0) {
    const label = entry.errors.length === 1 ? "1 error" : `${entry.errors.length} errors`;
    return { plain: label, styled: red(label, opts.color) };
  }
  if (entry.shadowed_by) return { plain: "shadowed", styled: yellow("shadowed", opts.color) };
  if (entry.scope === "project" && !entry.here) return { plain: "other repo", styled: dim("other repo", opts.color) };
  if (entry.scope === "project") return { plain: "project", styled: green("project", opts.color) };
  if (entry.scope === "global") return { plain: "global", styled: cyan("global", opts.color) };
  return { plain: "invalid", styled: red("invalid", opts.color) };
}

function renderHeader(left: string, right: string, subtitle: string, opts: TuiRenderOptions): string[] {
  const c = chars(opts.utf8);
  const w = Math.max(20, opts.width);
  const rightW = displayWidth(right);
  const leftAvail = Math.max(8, w - rightW - 2);
  const leftTrimmed = truncateWidth(left, leftAvail, opts.utf8);
  const gap = " ".repeat(Math.max(1, w - displayWidth(leftTrimmed) - rightW));
  const sub = truncateWidth(subtitle, w, opts.utf8);
  return [`${leftTrimmed}${gap}${right}`, dim(sub, opts.color), dim(c.h.repeat(w), opts.color)];
}

function renderFooter(hints: ReadonlyArray<[string, string]>, opts: TuiRenderOptions): string[] {
  const c = chars(opts.utf8);
  const w = Math.max(20, opts.width);
  const joined = hints
    .map(([key, label]) => `${bold(cyan(key, opts.color), opts.color)} ${dim(label, opts.color)}`)
    .join("   ");
  return [dim(c.h.repeat(w), opts.color), truncateWidth(` ${joined}`, w, opts.utf8)];
}

function boxedTable(
  headerRow: string,
  bodyRows: ReadonlyArray<string>,
  width: number,
  opts: TuiRenderOptions,
): string[] {
  const c = chars(opts.utf8);
  const boxW = Math.max(20, width);
  const inner = boxW - 4;
  const border = (s: string) => dim(s, opts.color);
  const out = [
    border(c.tl + c.h.repeat(boxW - 2) + c.tr),
    `${border(c.v)} ${pad(truncateWidth(headerRow, inner, opts.utf8), inner)} ${border(c.v)}`,
    border(c.ml + c.h.repeat(boxW - 2) + c.mr),
  ];
  for (const row of bodyRows) out.push(`${border(c.v)} ${row} ${border(c.v)}`);
  out.push(border(c.bl + c.h.repeat(boxW - 2) + c.br));
  return out;
}

function renderListBody(
  listing: PlaybookListing,
  state: TuiState,
  bodyHeight: number,
  opts: TuiRenderOptions,
): { lines: string[]; pageSize: number } {
  const c = chars(opts.utf8);
  const w = Math.max(24, opts.width);
  const out: string[] = [];
  for (const warning of listing.warnings) {
    out.push(yellow(truncateWidth(`warning: ${safe(warning)}`, w, opts.utf8), opts.color));
  }
  if (listing.playbooks.length === 0) {
    const dir = shortenPath(listing.dir, undefined, opts.home);
    const empty = [
      bold("No saved playbooks yet.", opts.color),
      "",
      `Playbooks live as Markdown files in ${cyan(dir, opts.color)}.`,
      dim("Ask your agent to save a playbook or add a .md file with YAML front matter.", opts.color),
    ];
    const inner = Math.max(16, w - 4);
    const border = (s: string) => dim(s, opts.color);
    out.push(border(c.tl + c.h.repeat(w - 2) + c.tr));
    for (const line of empty) {
      for (const wrapped of wrapWidth(line, inner)) {
        out.push(`${border(c.v)} ${pad(wrapped, inner)} ${border(c.v)}`);
      }
    }
    out.push(border(c.bl + c.h.repeat(w - 2) + c.br));
    return { lines: out, pageSize: 1 };
  }

  const overhead = out.length + 4 + (listing.playbooks.length > Math.max(1, bodyHeight - out.length - 4) ? 1 : 0);
  const pageSize = Math.max(1, bodyHeight - overhead);
  const maxOffset = Math.max(0, listing.playbooks.length - pageSize);
  const offset = Math.max(0, Math.min(state.listOffset, maxOffset));
  const inner = w - 4;
  const showScope = inner >= 60;
  const scopeW = showScope ? 10 : 0;
  const maxName = Math.max(4, ...listing.playbooks.map((p) => displayWidth(safe(p.name))));
  const nameW = Math.min(Math.max(12, maxName), Math.max(12, Math.floor(inner * 0.28)));
  const descW = Math.max(10, inner - 2 - nameW - 2 - (showScope ? scopeW + 2 : 0));

  const headerParts = [
    `  ${dim(pad("NAME", nameW), opts.color)}`,
    dim(pad("DESCRIPTION", descW), opts.color),
    ...(showScope ? [dim(pad("SCOPE", scopeW), opts.color)] : []),
  ];
  const visible = listing.playbooks.slice(offset, offset + pageSize);
  const rows = visible.map((entry, idx) => {
    const active = offset + idx === state.selected;
    const ptr = active ? bold(cyan(c.ptr, opts.color), opts.color) : " ";
    const rawName = truncateWidth(safe(entry.name), nameW, opts.utf8);
    const styledName = active
      ? bold(cyan(pad(rawName, nameW), opts.color), opts.color)
      : entry.errors.length > 0
        ? red(pad(rawName, nameW), opts.color)
        : entry.wins
          ? bold(pad(rawName, nameW), opts.color)
          : dim(pad(rawName, nameW), opts.color);
    const descText = entry.description
      ? safe(entry.description)
      : entry.errors[0]
        ? safe(entry.errors[0])
        : "(no description)";
    const rawDesc = truncateWidth(descText, descW, opts.utf8);
    const styledDesc = entry.description
      ? active
        ? pad(rawDesc, descW)
        : entry.wins
          ? pad(rawDesc, descW)
          : dim(pad(rawDesc, descW), opts.color)
      : entry.errors[0]
        ? red(pad(rawDesc, descW), opts.color)
        : dim(pad(rawDesc, descW), opts.color);
    const badge = statusBadge(entry, opts);
    const scopePart = showScope ? [pad(badge.styled, scopeW)] : [];
    const line = [`${ptr} ${styledName}`, styledDesc, ...scopePart].join("  ");
    return active ? highlightRow(line, inner, opts.color) : pad(truncateWidth(line, inner, opts.utf8), inner);
  });

  out.push(...boxedTable(headerParts.join("  "), rows, w, opts));
  if (listing.playbooks.length > pageSize) {
    const above = offset > 0 ? `▲ ${offset} above` : "";
    const remaining = listing.playbooks.length - (offset + visible.length);
    const below = remaining > 0 ? `▼ ${remaining} below` : "";
    const pos = `${state.selected + 1}/${listing.playbooks.length}`;
    const info = [pos, above, below].filter(Boolean).join(` ${c.dot} `);
    out.push(dim(`  ${info}`, opts.color));
  }
  return { lines: out, pageSize };
}

function rawField(value: PlaybookRole["model"]): string | undefined {
  if (typeof value === "string" && value !== "") return value;
  if (value !== undefined && value !== null) return JSON.stringify(value);
  return undefined;
}

type ResolvedRoleRow = {
  role: string;
  worker: string;
  modelPlain: string;
  modelStyled: string;
  effortPlain: string;
  effortStyled: string;
  speedPlain: string;
  speedStyled: string;
};

function resolveRoleRow(name: string, role: PlaybookRole, config: Config, opts: TuiRenderOptions): ResolvedRoleRow {
  const dash = opts.utf8 ? "—" : "-";
  const givenModel = rawField(role.model);
  const givenEffort = rawField(role.effort);
  const givenSpeed = rawField(role.speed);
  let resolved: ReturnType<typeof resolveWorker> | null = null;
  try {
    resolved = resolveWorker(role.worker, config, givenModel, givenEffort, undefined, givenSpeed);
  } catch {
    resolved = null;
  }
  const resolvedModel = resolved?.model ?? null;
  const resolvedEffort = resolved?.effort ?? null;
  const resolvedSpeed = resolved?.speed ?? null;
  const modelPlain = givenModel ?? (resolvedModel ? `${resolvedModel} (default)` : "CLI default");
  const modelStyled = givenModel ? cyan(safe(givenModel), opts.color) : dim(safe(modelPlain), opts.color);
  const effortPlain = givenEffort ?? (resolvedEffort ? `${resolvedEffort} (default)` : dash);
  const effortStyled = givenEffort ? safe(givenEffort) : dim(safe(effortPlain), opts.color);
  const speedPlain = givenSpeed ?? (resolvedSpeed ? `${resolvedSpeed} (default)` : dash);
  const speedStyled = givenSpeed ? safe(givenSpeed) : dim(safe(speedPlain), opts.color);
  return {
    role: safe(name),
    worker: safe(role.worker),
    modelPlain: safe(modelPlain),
    modelStyled,
    effortPlain: safe(effortPlain),
    effortStyled,
    speedPlain: safe(speedPlain),
    speedStyled,
  };
}

function renderRolesTable(entry: PlaybookEntry, config: Config, width: number, opts: TuiRenderOptions): string[] {
  const entries = Object.entries(entry.roles);
  const inner = Math.max(16, width - 4);
  if (entries.length === 0) {
    const c = chars(opts.utf8);
    const border = (s: string) => dim(s, opts.color);
    const msg = "No roles defined — uses the parent agent's default worker and model settings.";
    return [
      border(c.tl + c.h.repeat(width - 2) + c.tr),
      ...wrapWidth(msg, inner).map((l) => `${border(c.v)} ${dim(pad(l, inner), opts.color)} ${border(c.v)}`),
      border(c.bl + c.h.repeat(width - 2) + c.br),
    ];
  }
  const rows = entries.map(([name, role]) => resolveRoleRow(name, role, config, opts));
  const roleW = Math.min(20, Math.max(4, ...rows.map((r) => displayWidth(r.role))));
  const workerW = Math.min(16, Math.max(6, ...rows.map((r) => displayWidth(r.worker))));
  const effortW = Math.min(14, Math.max(6, ...rows.map((r) => displayWidth(r.effortPlain))));
  const speedW = Math.min(12, Math.max(5, ...rows.map((r) => displayWidth(r.speedPlain))));
  const showExtras = inner >= roleW + workerW + effortW + speedW + 24;
  const fixedW = roleW + workerW + (showExtras ? effortW + speedW + 8 : 4);
  const modelW = Math.max(11, inner - fixedW);

  const hdr = [
    dim(pad("ROLE", roleW), opts.color),
    dim(pad("WORKER", workerW), opts.color),
    dim(pad("MODEL", modelW), opts.color),
    ...(showExtras ? [dim(pad("EFFORT", effortW), opts.color), dim(pad("SPEED", speedW), opts.color)] : []),
  ].join("  ");
  const body = rows.map((r) => {
    const cells = [
      bold(pad(truncateWidth(r.role, roleW, opts.utf8), roleW), opts.color),
      green(pad(truncateWidth(r.worker, workerW, opts.utf8), workerW), opts.color),
      pad(truncateWidth(r.modelStyled, modelW, opts.utf8), modelW),
      ...(showExtras
        ? [
            pad(truncateWidth(r.effortStyled, effortW, opts.utf8), effortW),
            pad(truncateWidth(r.speedStyled, speedW, opts.utf8), speedW),
          ]
        : []),
    ];
    return pad(truncateWidth(cells.join("  "), inner, opts.utf8), inner);
  });
  return boxedTable(hdr, body, width, opts);
}

function buildDetailLines(entry: PlaybookEntry, config: Config, opts: TuiRenderOptions): string[] {
  const c = chars(opts.utf8);
  const w = Math.max(24, opts.width);
  const lines: string[] = [];
  const badge = statusBadge(entry, opts);
  const statusNote = entry.wins ? green("active", opts.color) : badge.styled;
  lines.push(
    `${bold(cyan(safe(entry.name), opts.color), opts.color)}  ${dim("[", opts.color)}${statusNote}${dim("]", opts.color)}`,
  );
  lines.push("");
  if (entry.description) {
    for (const line of wrapWidth(safe(entry.description), Math.max(16, w - 2))) lines.push(`  ${line}`);
    lines.push("");
  }
  const meta: [string, string][] = [
    ["Scope", entry.scope ?? "unknown"],
    ...(entry.repo ? ([["Repo", shortenPath(entry.repo, undefined, opts.home)]] as [string, string][]) : []),
    ["File", shortenPath(entry.path, undefined, opts.home)],
    ...(entry.shadowed_by
      ? ([["Winner", shortenPath(entry.shadowed_by, undefined, opts.home)]] as [string, string][])
      : []),
  ];
  for (const [label, value] of meta) {
    lines.push(`  ${dim(pad(label, 8), opts.color)}  ${truncateWidth(safe(value), Math.max(12, w - 12), opts.utf8)}`);
  }
  if (entry.errors.length > 0) {
    lines.push("");
    lines.push(bold(red("ERRORS", opts.color), opts.color));
    for (const err of entry.errors) {
      for (const wrapped of wrapWidth(safe(err), Math.max(16, w - 4))) {
        lines.push(`  ${red(c.dot, opts.color)} ${red(wrapped, opts.color)}`);
      }
    }
  }
  lines.push("");
  lines.push(bold(yellow("MODELS & ROLES", opts.color), opts.color));
  lines.push(...renderRolesTable(entry, config, w, opts));
  return lines;
}

function styleInlineMarkdown(text: string, color: boolean): string {
  if (!color) return text;
  return text
    .replace(/`([^`]+)`/g, (_, code: string) => cyan(code, true))
    .replace(/\*\*([^*]+)\*\*/g, (_, strong: string) => bold(strong, true));
}

function renderMarkdownLines(raw: string, width: number, opts: TuiRenderOptions): string[] {
  const c = chars(opts.utf8);
  const contentW = Math.max(20, width - 2);
  const rawLines = stripUnsafeControls(raw.replace(/\r\n?/g, "\n")).split("\n");
  const out: string[] = [];
  let inFrontMatter = rawLines[0]?.trim() === "---";
  let inCode = false;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i] ?? "";
    if (inFrontMatter) {
      if (i > 0 && line.trim() === "---") {
        out.push(dim(` ${c.h.repeat(Math.min(contentW, 40))}`, opts.color));
        inFrontMatter = false;
        continue;
      }
      if (i === 0) {
        out.push(dim(" front matter", opts.color));
        continue;
      }
      const colon = line.indexOf(":");
      const gutter = dim(opts.utf8 ? " ┆ " : " | ", opts.color);
      if (colon > 0) {
        const key = cyan(line.slice(0, colon), opts.color);
        const val = dim(line.slice(colon), opts.color);
        out.push(truncateWidth(`${gutter}${key}${val}`, width, opts.utf8));
      } else {
        out.push(truncateWidth(`${gutter}${dim(line, opts.color)}`, width, opts.utf8));
      }
      continue;
    }
    if (/^\s*```/.test(line)) {
      inCode = !inCode;
      out.push(dim(` ${line}`, opts.color));
      continue;
    }
    if (inCode) {
      const gutter = dim(opts.utf8 ? " │ " : " | ", opts.color);
      out.push(truncateWidth(`${gutter}${cyan(line, opts.color)}`, width, opts.utf8));
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]?.length ?? 1;
      const text = heading[2] ?? "";
      const paintHeading =
        level === 1
          ? (s: string) => bold(cyan(s, opts.color), opts.color)
          : level === 2
            ? (s: string) => bold(yellow(s, opts.color), opts.color)
            : (s: string) => bold(s, opts.color);
      for (const wrapped of wrapWidth(text, contentW)) out.push(` ${paintHeading(wrapped)}`);
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const body = line.replace(/^\s*>\s?/, "");
      const gutter = dim(opts.utf8 ? " ▎ " : " > ", opts.color);
      for (const wrapped of wrapWidth(body, Math.max(12, contentW - 3))) {
        out.push(`${gutter}${dim(styleInlineMarkdown(wrapped, opts.color), opts.color)}`);
      }
      continue;
    }
    const bullet = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(line);
    if (bullet) {
      const indent = bullet[1] ?? "";
      const marker = bullet[2] ?? "-";
      const rest = bullet[3] ?? "";
      const prefix = ` ${indent}${cyan(marker, opts.color)} `;
      const cont = " ".repeat(displayWidth(` ${indent}${marker} `));
      const avail = Math.max(12, width - displayWidth(cont));
      const wrapped = wrapWidth(rest, avail);
      wrapped.forEach((part, idx) => {
        out.push(`${idx === 0 ? prefix : cont}${styleInlineMarkdown(part, opts.color)}`);
      });
      continue;
    }
    if (line.trim() === "") {
      out.push("");
      continue;
    }
    for (const wrapped of wrapWidth(line, contentW)) out.push(` ${styleInlineMarkdown(wrapped, opts.color)}`);
  }
  return out;
}

export function renderPlaybooksScreen(
  listing: PlaybookListing,
  config: Config,
  state: TuiState,
  opts: TuiRenderOptions,
): RenderedScreen {
  const c = chars(opts.utf8);
  const width = Math.max(24, opts.width);
  const height = Math.max(10, opts.height);
  const icon = opts.utf8 ? "🦖 " : "";
  const titleBase = `${icon}${bold(cyan("rex-pack playbooks", opts.color), opts.color)}`;
  const entry = listing.playbooks[state.selected];
  const bodyHeight = Math.max(3, height - 5);

  let header: string[];
  let body: string[];
  let footer: string[];
  let listPageSize = 1;
  let maxDetailScroll = 0;
  let maxMdScroll = 0;

  if (state.screen === "detail" && entry) {
    const badge = statusBadge(entry, opts);
    header = renderHeader(
      `${titleBase} ${dim(c.sep, opts.color)} ${bold(safe(entry.name), opts.color)}`,
      badge.styled,
      shortenPath(entry.path, undefined, opts.home),
      opts,
    );
    const allLines = buildDetailLines(entry, config, { ...opts, width });
    const contentHeight = Math.max(1, bodyHeight - 2);
    maxDetailScroll = Math.max(0, allLines.length - contentHeight);
    const scroll = Math.max(0, Math.min(state.detailScroll, maxDetailScroll));
    const slice = allLines.slice(scroll, scroll + contentHeight);
    while (slice.length < contentHeight) slice.push("");
    const actionLabel = `${bold(cyan(c.ptr, opts.color), opts.color)} ${bold(`Read ${basename(entry.path)}`, opts.color)}  ${dim("(press Enter)", opts.color)}`;
    body = [...slice, "", highlightRow(` ${actionLabel}`, width, opts.color)];
    footer = renderFooter(
      [
        ["Enter", "read markdown"],
        ...(maxDetailScroll > 0 ? ([["↑/↓", "scroll"]] as [string, string][]) : []),
        ["Esc/←", "back"],
        ["q", "quit"],
      ],
      opts,
    );
  } else if (state.screen === "markdown" && entry) {
    const fileName = basename(entry.path);
    const allLines = state.mdError
      ? [red(`Could not read ${entry.path}: ${safe(state.mdError)}`, opts.color)]
      : renderMarkdownLines(state.mdText ?? "", width, opts);
    maxMdScroll = Math.max(0, allLines.length - bodyHeight);
    const scroll = Math.max(0, Math.min(state.mdScroll, maxMdScroll));
    const endLine = Math.min(allLines.length, scroll + bodyHeight);
    const pct = allLines.length <= bodyHeight ? 100 : Math.round((endLine / allLines.length) * 100);
    const right = dim(`${scroll + 1}-${endLine}/${allLines.length} ${c.dot} ${pct}%`, opts.color);
    header = renderHeader(
      `${titleBase} ${dim(c.sep, opts.color)} ${safe(entry.name)} ${dim(c.sep, opts.color)} ${bold(fileName, opts.color)}`,
      right,
      shortenPath(entry.path, undefined, opts.home),
      opts,
    );
    body = allLines.slice(scroll, scroll + bodyHeight);
    footer = renderFooter(
      [
        ["↑/↓", "scroll"],
        ["PgUp/PgDn", "page"],
        ["g/G", "top/bottom"],
        ["Esc/←", "back"],
        ["q", "quit"],
      ],
      opts,
    );
  } else {
    const count = listing.playbooks.length === 1 ? "1 playbook" : `${listing.playbooks.length} playbooks`;
    const dir = shortenPath(listing.dir, undefined, opts.home);
    const repoNote = listing.repo ? `  ${c.dot}  repo: ${shortenPath(listing.repo, undefined, opts.home)}` : "";
    header = renderHeader(titleBase, dim(count, opts.color), `${dir}${repoNote}`, opts);
    const rendered = renderListBody(listing, state, bodyHeight, { ...opts, width });
    body = rendered.lines.slice(0, bodyHeight);
    listPageSize = rendered.pageSize;
    footer = renderFooter(
      [
        ["↑/↓", "navigate"],
        ["Enter", "inspect"],
        ["q", "quit"],
      ],
      opts,
    );
  }

  const paddedBody = [...body];
  while (paddedBody.length < bodyHeight) paddedBody.push("");
  const frame = [...header, ...paddedBody, ...footer].join("\n");
  return { frame, listPageSize, maxDetailScroll, maxMdScroll };
}
