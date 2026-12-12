// Human-readable output for `rex-pack stack`: the stack list, init/add notes, and the bottom-to-top status tree.
import {
  bold,
  cyan,
  dim,
  displayWidth,
  green,
  paint,
  red,
  sanitizeMultiline,
  singleLine,
  stripUnsafeControls,
} from "../ui/format.ts";
import type {
  GtInvocation,
  StackAddResult,
  StackCleanupResult,
  StackDiffResult,
  StackInitResult,
  StackListResult,
  StackOpenResult,
  StackRestackResult,
  StackStatus,
  StackStatusResult,
  StackStepStatus,
  StackSubmitResult,
} from "./types.ts";

export interface StackRenderOptions {
  color: boolean;
  utf8: boolean;
}

type Paint = (text: string, color: boolean) => string;
type Cell = { text: string; paint?: Paint | undefined };

const yellow: Paint = (text, color) => paint(text, "\x1b[33m", color);
const plain: Paint = (text) => text;
const safe = (text: string) => singleLine(stripUnsafeControls(text));
const shortRef = (ref: string) => ref.replace(/^refs\/(heads|remotes)\//, "");

/** Rows of cells as aligned columns, two spaces apart, the last column unpadded. */
function columns(rows: Cell[][], color: boolean, indent = ""): string[] {
  const widths: number[] = [];
  for (const row of rows)
    for (const [i, cell] of row.entries()) widths[i] = Math.max(widths[i] ?? 0, displayWidth(cell.text));
  return rows.map((row) => {
    const shown = row.map((cell, i) => {
      const pad = i === row.length - 1 ? "" : " ".repeat((widths[i] ?? 0) - displayWidth(cell.text));
      return (cell.paint ?? plain)(cell.text, color) + pad;
    });
    return `${indent}${shown.join("  ")}`.trimEnd();
  });
}

/** A table of the repo's stacks, `*` marking the active one. */
export function renderStackList(result: StackListResult, opts: StackRenderOptions): string {
  if (!result.stacks.length) return `no stacks in ${safe(result.repo)}; run \`rex-pack stack init NAME\``;
  const header = ["", "NAME", "BASE", "STEPS", "BACKEND"].map((text) => ({ text, paint: dim }));
  const rows = result.stacks.map((s) => [
    { text: s.active ? "*" : " " },
    { text: safe(s.name), paint: s.active ? bold : plain },
    { text: safe(`${s.remote}/${s.base}`) },
    { text: String(s.steps) },
    { text: s.backend, paint: dim },
  ]);
  return columns([header, ...rows], opts.color).join("\n");
}

export function renderStackInit(result: StackInitResult, opts: StackRenderOptions): string {
  const { stack } = result;
  const where = dim(`on ${safe(stack.remote)}/${safe(stack.base)} in ${safe(result.repo)}`, opts.color);
  return `${green("initialized stack", opts.color)} ${bold(safe(stack.name), opts.color)} ${where}`;
}

export function renderStackAdd(result: StackAddResult, opts: StackRenderOptions): string {
  const { step } = result;
  const how = result.created
    ? result.branch_existed
      ? "attached existing branch"
      : "new branch"
    : "existing worktree";
  const out = [
    `${green("added", opts.color)} ${step.id} ${bold(safe(step.branch), opts.color)} on ${safe(step.parent)} ${dim(`(${how})`, opts.color)}`,
    `  ${dim("worktree:", opts.color)} ${safe(result.worktree)}`,
  ];
  if (result.target_dir !== result.worktree) out.push(`  ${dim("target:", opts.color)} ${safe(result.target_dir)}`);
  if (result.reparented.length)
    out.push(`  ${dim("now on top of it:", opts.color)} ${result.reparented.map(safe).join(", ")}`);
  return out.join("\n");
}

function stateCell(step: StackStepStatus): Cell {
  const shown = step.worktree_state.replace("_", " ");
  if (step.worktree_state === "clean") return { text: shown, paint: green };
  return { text: shown, paint: step.worktree_state === "dirty" ? yellow : red };
}

function parentCell(step: StackStepStatus): Cell {
  if (step.ahead === null || step.behind === null) return { text: "?", paint: dim };
  const behind = step.behind ? ` -${step.behind}` : "";
  return step.needs_restack
    ? { text: `+${step.ahead}${behind} restack`, paint: yellow }
    : { text: `+${step.ahead}${behind}` };
}

function remoteCell(step: StackStepStatus): Cell {
  if (!step.remote) return { text: "unpushed", paint: dim };
  const { ahead, behind } = step.remote;
  if (!ahead && !behind) return { text: "pushed", paint: green };
  return { text: `+${ahead}${behind ? ` -${behind}` : ""}`, paint: yellow };
}

function prCell(step: StackStepStatus): Cell {
  if (step.pr_error) return { text: "?", paint: dim };
  if (!step.pr) return { text: "-", paint: dim };
  const state = step.pr.is_draft && step.pr.state === "OPEN" ? "DRAFT" : step.pr.state;
  const text = `#${step.pr.number} ${safe(state)}${step.pr.base_mismatch ? " base!" : ""}`;
  return { text, paint: step.pr.base_mismatch ? yellow : state === "MERGED" ? cyan : green };
}

function jobsCell(step: StackStepStatus): Cell {
  if (step.jobs === null) return { text: "?", paint: dim };
  if (!step.jobs.length) return { text: "-", paint: dim };
  return { text: step.jobs.map((job) => `${safe(job.id)} ${job.status}`).join(", ") };
}

function renderOne(stack: StackStatus, opts: StackRenderOptions): string[] {
  const { color } = opts;
  const marks = [stack.active ? "active" : "", `backend ${stack.backend}`].filter(Boolean).join(", ");
  const out = [`${bold(safe(stack.name), color)} ${dim(`(${marks})`, color)}`];
  out.push(`  ${opts.utf8 ? "\u25cb" : "o"} ${safe(shortRef(stack.base_ref))}`);
  if (!stack.steps.length) return [...out, dim("  no steps yet; add one with `rex-pack stack add BRANCH`", color)];
  const header = ["", "STEP", "BRANCH", "WORKTREE", "PARENT", "REMOTE", "PR", "JOBS"].map((text) => ({
    text,
    paint: dim,
  }));
  const rows = stack.steps.map((step, i) => {
    const last = i === stack.steps.length - 1;
    const branch = opts.utf8 ? (last ? "\u2514\u2500" : "\u251c\u2500") : last ? "`-" : "|-";
    const cells: Cell[] = [{ text: branch, paint: dim }, { text: step.id }, { text: safe(step.branch), paint: bold }];
    return [...cells, stateCell(step), parentCell(step), remoteCell(step), prCell(step), jobsCell(step)];
  });
  out.push(...columns([header, ...rows], color, "  "));
  for (const step of stack.steps.filter((s) => s.pr?.url))
    out.push(dim(`    ${step.id} ${safe(step.pr?.url ?? "")}`, color));
  return out;
}

/** Each stack as a tree from its base up, then pull request links and warnings. */
export function renderStackStatus(result: StackStatusResult, opts: StackRenderOptions): string {
  const out: string[] = [];
  if (!result.stacks.length) out.push(`no stacks in ${safe(result.repo)}; run \`rex-pack stack init NAME\``);
  for (const [i, stack] of result.stacks.entries()) out.push(...(i ? [""] : []), ...renderOne(stack, opts));
  const covered = (error: string) => result.warnings.some((warning) => warning.endsWith(`: ${error}`));
  for (const step of result.stacks.flatMap((s) => s.steps).filter((s) => s.pr_error && !covered(s.pr_error)))
    out.push(
      yellow(`warning: ${safe(step.branch)}: pull request lookup failed: ${safe(step.pr_error ?? "")}`, opts.color),
    );
  for (const warning of result.warnings) out.push(yellow(`warning: ${safe(warning)}`, opts.color));
  return out.join("\n");
}

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "?");
const words = (text: string) => text.replaceAll("_", " ");

/** The `gt` command the graphite backend verified with `--dry-run`, and where it ran. */
function gtLines(gt: GtInvocation | undefined, opts: StackRenderOptions): string[] {
  if (!gt) return [];
  return [`  ${dim("gt:", opts.color)} ${safe(gt.command.join(" "))} ${dim(`(in ${safe(gt.cwd)})`, opts.color)}`];
}

function conflictLines(result: StackRestackResult, opts: StackRenderOptions): string[] {
  if (result.status !== "conflict") return [];
  const out = [
    red(`conflict: ${safe(result.conflicting_step ?? "?")} stopped in ${safe(result.worktree ?? "?")}`, opts.color),
  ];
  for (const file of result.conflicting_files) out.push(`    ${yellow(safe(file), opts.color)}`);
  const rest = result.remaining.length ? ` (still to restack: ${result.remaining.map(safe).join(", ")})` : "";
  out.push(`  resolve it there, run \`git rebase --continue\`, then \`rex-pack stack restack\` again${rest}`);
  return out;
}

/** Each step's restack outcome, then any conflict with the worktree and files to resolve. */
export function renderStackRestack(result: StackRestackResult, opts: StackRenderOptions): string {
  const verb = result.dry_run ? "would restack" : result.status === "conflict" ? "restack paused" : "restacked";
  const where = dim(`on ${safe(shortRef(result.base_ref))}${result.fetched ? " (fetched)" : ""}`, opts.color);
  const out = [`${green(verb, opts.color)} ${bold(safe(result.stack), opts.color)} ${where}`];
  const rows = result.completed.map((step) => {
    const moved = step.head_after && step.head_after !== step.head_before;
    const change = moved ? `${short(step.head_before)} -> ${short(step.head_after)}` : short(step.head_before);
    const changed = step.action === "rebased" || step.action === "would_rebase";
    return [
      { text: step.id },
      { text: safe(step.branch), paint: bold },
      { text: words(step.action), paint: changed ? yellow : dim },
      { text: change, paint: dim },
    ];
  });
  out.push(...columns(rows, opts.color, "  "), ...gtLines(result.gt, opts), ...conflictLines(result, opts));
  return out.join("\n");
}

/** Each step's push and pull request outcome, with links. */
export function renderStackSubmit(result: StackSubmitResult, opts: StackRenderOptions): string {
  if (result.status === "conflict" && result.restack) return renderStackRestack(result.restack, opts);
  const out = result.restack ? [renderStackRestack(result.restack, opts)] : [];
  out.push(
    `${green(result.dry_run ? "would submit" : "submitted", opts.color)} ${bold(safe(result.stack), opts.color)}`,
  );
  const rows = result.steps.map((step) => {
    const pr = step.pr ? `#${step.pr.number}${step.pr.is_draft ? " draft" : ""} -> ${safe(step.pr.base)}` : "-";
    return [
      { text: step.id },
      { text: safe(step.branch), paint: bold },
      { text: words(step.push), paint: step.push === "up_to_date" ? dim : green },
      { text: words(step.pr_action), paint: step.pr_action === "unchanged" ? dim : cyan },
      { text: pr },
    ];
  });
  out.push(...columns(rows, opts.color, "  "), ...gtLines(result.gt, opts));
  for (const step of result.steps.filter((s) => s.pr?.url))
    out.push(dim(`    ${step.id} ${safe(step.pr?.url ?? "")}`, opts.color));
  for (const warning of result.warnings) out.push(yellow(`warning: ${safe(warning)}`, opts.color));
  return out.join("\n");
}

/** Removed, kept, reparented, and retargeted steps. */
export function renderStackCleanup(result: StackCleanupResult, opts: StackRenderOptions): string {
  const { color } = opts;
  const would = result.dry_run ? "would " : "";
  const out = [
    `${green(`${result.dry_run ? "would clean up" : "cleaned up"}`, color)} ${bold(safe(result.stack), color)}`,
  ];
  for (const step of result.removed)
    out.push(
      `  ${green(`${would}remove`, color)} ${step.id} ${safe(step.branch)} ${dim(`(PR #${step.pr} merged; branch ${words(step.branch_deleted)})`, color)}`,
    );
  for (const step of result.reparented)
    out.push(
      `  ${cyan(`${would}reparent`, color)} ${step.id} ${safe(step.branch)} ${dim(`${safe(step.from)} -> ${safe(step.to)}`, color)}`,
    );
  for (const pr of result.retargeted)
    out.push(
      `  ${cyan(`${would}retarget`, color)} PR #${pr.pr} ${dim(`${safe(pr.from)} -> ${safe(pr.to)}`, color)}${pr.ok ? "" : red(" failed", color)}`,
    );
  for (const step of result.kept)
    out.push(`  ${dim(`keep ${step.id} ${safe(step.branch)}: ${safe(step.reason)}`, color)}`);
  if (result.stack_deleted) out.push(`  ${would}deleted the now empty stack`);
  for (const warning of result.warnings) out.push(yellow(`warning: ${safe(warning)}`, color));
  return out.join("\n");
}

const block = (text: string, indent: string) =>
  sanitizeMultiline(text)
    .trimEnd()
    .split("\n")
    .map((line) => `${indent}${line}`);

/** The opened diff pane, or why none opened, then the step's `git diff --stat`, any patch, and the git command. */
export function renderStackDiff(result: StackDiffResult, opts: StackRenderOptions): string {
  const { color } = opts;
  const what = `${result.step_id} ${bold(safe(result.branch), color)} against ${safe(result.base)}`;
  const restackNote = `  ${yellow(`needs a restack onto ${safe(result.base)}; showing only this step's own changes`, color)}`;
  if (result.mode === "pane") {
    const opened = `${green("opened diff", color)} of ${what} ${dim(`in ${safe(result.block_id ?? "?")}`, color)}`;
    return result.needs_restack ? `${opened}\n${restackNote}` : opened;
  }
  const out = [`${cyan("diff", color)} of ${what} ${dim(`(since ${short(result.fork_point)})`, color)}`];
  if (result.fallback_reason) out.push(`  ${dim(`no diff pane: ${safe(result.fallback_reason)}`, color)}`);
  if (result.needs_restack) out.push(restackNote);
  out.push(...(result.stat?.trim() ? block(result.stat, "  ") : [`  ${dim("no changes", color)}`]));
  if (result.patch !== null) out.push("", ...block(result.patch, ""));
  if (result.patch_truncated) out.push(yellow("patch cut at 256 KiB; run the command below for all of it", color));
  out.push(`  ${dim("run:", color)} ${safe(result.git_command)}`);
  return out.join("\n");
}

/** The opened shell pane, or the step's worktree path and a `cd` line. */
export function renderStackOpen(result: StackOpenResult, opts: StackRenderOptions): string {
  const { color } = opts;
  const what = `${result.step_id} ${bold(safe(result.branch), color)}`;
  if (result.mode === "pane")
    return `${green("opened shell", color)} for ${what} in ${safe(result.target_dir)} ${dim(`(${safe(result.block_id ?? "?")})`, color)}`;
  const out = [`${what}: ${safe(result.target_dir)}`];
  if (result.fallback_reason) out.push(`  ${dim(`no shell pane: ${safe(result.fallback_reason)}`, color)}`);
  out.push(`  ${safe(result.cd_command)}`);
  return out.join("\n");
}
