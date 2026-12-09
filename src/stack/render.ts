// Human-readable output for `rex-pack stack`: the stack list, init/add notes, and the bottom-to-top status tree.
import { bold, cyan, dim, displayWidth, green, paint, red, singleLine, stripUnsafeControls } from "../ui/format.ts";
import type {
  StackAddResult,
  StackInitResult,
  StackListResult,
  StackStatus,
  StackStatusResult,
  StackStepStatus,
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
