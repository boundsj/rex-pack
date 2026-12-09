// Human-readable output for `rex-pack wt list` and `rex-pack wt cleanup`.
import type { WtCleanupMergedResult, WtCleanupResult, WtListEntry, WtListResult } from "../ops.ts";
import { bold, cyan, dim, displayWidth, green, paint, red, singleLine, stripUnsafeControls } from "../ui/format.ts";

export interface WtRenderOptions {
  color: boolean;
  utf8: boolean;
}

const yellow = (text: string, color: boolean) => paint(text, "\x1b[33m", color);
const safe = (text: string) => singleLine(stripUnsafeControls(text));
const pad = (text: string, width: number) => text + " ".repeat(Math.max(0, width - displayWidth(text)));

function stateCell(wt: WtListEntry): { text: string; paint: (t: string, c: boolean) => string } {
  if (wt.prunable) return { text: "prunable", paint: red };
  if (wt.locked) return { text: wt.dirty ? "locked,dirty" : "locked", paint: yellow };
  if (wt.dirty === null) return { text: "?", paint: dim };
  return wt.dirty ? { text: "dirty", paint: yellow } : { text: "clean", paint: green };
}

function prCell(wt: WtListEntry): string {
  if (wt.pr_error) return "?";
  if (!wt.pr) return "-";
  const state = wt.pr.is_draft && wt.pr.state === "OPEN" ? "DRAFT" : wt.pr.state;
  return `#${wt.pr.number} ${safe(state)}`;
}

function jobsCell(wt: WtListEntry): string {
  if (!wt.jobs.length) return "-";
  const active = wt.jobs.filter((job) => job.active);
  if (active.length) return active.map((job) => `${safe(job.id)} ${job.status}`).join(", ");
  const last = wt.jobs[wt.jobs.length - 1];
  const more = wt.jobs.length > 1 ? ` (+${wt.jobs.length - 1})` : "";
  return last ? `${safe(last.id)} ${last.status}${more}` : "-";
}

type Row = { cells: string[]; colored: string[] };

function listRow(wt: WtListEntry, opts: WtRenderOptions): Row {
  const marker = wt.is_current ? "*" : " ";
  const name = safe(wt.name);
  const branch = wt.branch ? safe(wt.branch) : "(detached)";
  const state = stateCell(wt);
  const pr = prCell(wt);
  const jobs = jobsCell(wt);
  const cells = [marker, name, branch, state.text, pr, jobs];
  const prColor = pr.includes("MERGED") ? cyan : pr.includes("OPEN") ? green : dim;
  const colored = [
    marker,
    wt.is_main ? bold(name, opts.color) : name,
    branch,
    state.paint(state.text, opts.color),
    pr === "-" ? dim(pr, opts.color) : prColor(pr, opts.color),
    jobs === "-" ? dim(jobs, opts.color) : jobs,
  ];
  return { cells, colored };
}

/** An aligned table of worktrees, `*` marking the current one, then any warnings. */
export function renderWtList(result: WtListResult, opts: WtRenderOptions): string {
  const header = ["", "NAME", "BRANCH", "STATE", "PR", "JOBS"];
  const rows = result.worktrees.map((wt) => listRow(wt, opts));
  const widths = header.map((h, i) => Math.max(displayWidth(h), ...rows.map((r) => displayWidth(r.cells[i] ?? ""))));
  const line = (cells: string[], shown: string[]) =>
    shown
      .map((text, i) =>
        i === shown.length - 1 ? text : text + " ".repeat((widths[i] ?? 0) - displayWidth(cells[i] ?? "")),
      )
      .join("  ")
      .trimEnd();
  const out = [dim(line(header, header), opts.color)];
  for (const row of rows) out.push(line(row.cells, row.colored));
  const urls = result.worktrees.filter((wt) => wt.pr?.url);
  for (const wt of urls)
    out.push(dim(`  ${pad(safe(wt.name), widths[1] ?? 0)}  ${safe(wt.pr?.url ?? "")}`, opts.color));
  const covered = (error: string) => result.warnings.some((warning) => warning.endsWith(`: ${error}`));
  for (const wt of result.worktrees.filter((w) => w.pr_error && !covered(w.pr_error)))
    out.push(yellow(`warning: ${safe(wt.name)}: pull request lookup failed: ${safe(wt.pr_error ?? "")}`, opts.color));
  for (const warning of result.warnings) out.push(yellow(`warning: ${safe(warning)}`, opts.color));
  return out.join("\n");
}

const shellQuote = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`;

/** What `wt cleanup` did, or why it refused; `cdHint` adds a `cd` line when the caller's folder was removed. */
export function renderWtCleanup(
  result: WtCleanupResult,
  opts: { cdHint: boolean; color?: boolean | undefined } = { cdHint: true },
): string {
  const color = opts.color ?? false;
  const label = `${bold(safe(result.name), color)} ${dim(`(${safe(result.path)})`, color)}`;
  if (!result.removed)
    return [
      `${red("refused to remove", color)} ${label}:`,
      ...result.reasons.map((reason) => `  ${red("-", color)} ${safe(reason)}`),
    ].join("\n");
  const out = [`${green("removed", color)} ${label}${result.forced ? yellow(" (forced)", color) : ""}`];
  if (result.branch) out.push(result.branch_deleted ? dim(`deleted branch ${safe(result.branch)}`, color) : "");
  for (const warning of result.warnings) out.push(yellow(`warning: ${safe(warning)}`, color));
  if (result.cd_target && opts.cdHint)
    out.push(dim(`your folder was removed; run: cd ${shellQuote(result.cd_target)}`, color));
  return out.filter(Boolean).join("\n");
}

/** The worktrees `wt cleanup --merged` removed (or would remove), then those kept and why; `cdHint` as above. */
export function renderWtCleanupMerged(
  result: WtCleanupMergedResult,
  opts: { cdHint: boolean; color?: boolean | undefined } = { cdHint: true },
): string {
  const color = opts.color ?? false;
  const verb = result.dry_run ? "would remove" : "removed";
  const out: string[] = [];
  if (!result.removed.length) out.push(dim(`${verb}: none`, color));
  for (const wt of result.removed)
    out.push(
      `${green(verb, color)} ${bold(safe(wt.name), color)} ${cyan(`(PR #${wt.pr})`, color)} ${dim(safe(wt.path), color)}`,
    );
  for (const wt of result.kept) out.push(`${dim("kept", color)} ${safe(wt.name)}: ${dim(safe(wt.reason), color)}`);
  for (const warning of result.warnings) out.push(yellow(`warning: ${safe(warning)}`, color));
  if (result.cd_target && opts.cdHint)
    out.push(dim(`your folder was removed; run: cd ${shellQuote(result.cd_target)}`, color));
  return out.join("\n");
}
