// `stack diff` and `stack open`: a step's diff viewer or shell in a Rex pane beside the caller, else a fallback.
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { cliRex, type OpenPane, type Rex, safeReplyText } from "../rex.ts";
import { canonicalPath, expandHome, inside } from "../sys/fs.ts";
import { resolveCommand, searchPath } from "../sys/process.ts";
import { singleLine } from "../ui/format.ts";
import { worktreeTarget } from "../worktrees.ts";
import * as git from "./git.ts";
import { findStep, openRepo, pickStack, type Repo, repoRef, type StackBaseOptions } from "./ops.ts";
import { readState } from "./store.ts";
import {
  type StackDiffResult,
  StackError,
  type StackOpenResult,
  type StackRecord,
  type StackSplit,
  type StackStep,
} from "./types.ts";

type PaneOptions = StackBaseOptions & {
  stack?: string | undefined;
  step?: string | undefined;
  split?: StackSplit | undefined;
  noPane?: boolean | undefined;
  /** The Rex that opens panes (the MCP server's); default: the `rex` CLI beside `$REX_BLOCK`. */
  rex?: Rex | undefined;
  /** The pane to open beside when `rex` is given; only a `block:` ID is ever used as an anchor. */
  anchor?: string | undefined;
};
export type StackDiffOptions = PaneOptions & { stat?: boolean | undefined; patch?: boolean | undefined };
export type StackOpenOptions = PaneOptions;

const PATCH_CAP = 256 * 1024;
const PLACEHOLDER = /\{(base|branch|worktree|agent)\}/g;
const NO_REX_BLOCK = "not running inside a Rex pane (REX_BLOCK is not set)";

const realBlock = (anchor: string | undefined) => (anchor?.startsWith("block:") ? anchor : null);
const shortRef = (ref: string) => ref.replace(/^refs\/(heads|remotes)\//, "");
const quote = (text: string) => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`);

/** The shell `stack open` runs: `$SHELL`, else /bin/sh. */
export const shellOf = (env: NodeJS.ProcessEnv) => env.SHELL?.trim() || "/bin/sh";

function stepAtCwd(repo: Repo, stack: StackRecord): StackStep {
  const holding = stack.steps.filter((step) => inside(canonicalPath(step.worktree), repo.cwd));
  if (holding.length === 1) return holding[0] as StackStep;
  const which = holding.length ? `inside several step worktrees (${holding.map((s) => s.id).join(", ")})` : "";
  throw new StackError(
    `${repo.cwd} is ${which || `not inside a step worktree of stack "${stack.name}"`}; pass STEP (an id, branch, #PR, or position)`,
    2,
  );
}

function target(opts: PaneOptions) {
  const repo = openRepo(opts);
  const stack = pickStack(repo, readState(repo.store), opts.stack);
  const step =
    opts.step === undefined ? stepAtCwd(repo, stack) : (stack.steps[findStep(stack, opts.step)] as StackStep);
  if (!existsSync(step.worktree)) throw new StackError(`${step.id}: worktree ${step.worktree} is missing`);
  return { repo, stack, step };
}

type Pane = { rex: Rex; block: string | null };

// SAFETY: outside an MCP server, only a `$REX_BLOCK` that names a real block gets a pane; anything else falls back.
function paneRex(opts: PaneOptions, env: NodeJS.ProcessEnv): Pane | { reason: string } {
  if (opts.rex) return { rex: opts.rex, block: realBlock(opts.anchor) };
  const block = env.REX_BLOCK?.trim() ?? "";
  if (!block) return { reason: NO_REX_BLOCK };
  if (!block.startsWith("block:")) return { reason: "not running inside a Rex pane (REX_BLOCK is not a block ID)" };
  return { rex: cliRex(block, { env }), block };
}

/** Opens the pane, first checking a Rex that can say so is up, so a dormant Rex Server is never started. */
async function openPane(pane: Pane, o: Omit<OpenPane, "anchor">): Promise<{ block: string } | { reason: string }> {
  try {
    if (pane.rex.reachable && !(await pane.rex.reachable())) return { reason: "Rex is not reachable" };
    return { block: await pane.rex.open({ ...o, anchor: pane.block ?? "" }) };
  } catch (error) {
    return { reason: `could not open Rex split pane: ${singleLine(safeReplyText(error))}` };
  }
}

type Values = { base: string; branch: string; worktree: string; agent: string | null };

/** Fills `stack.diffArgs` placeholders in one pass; without a real block the agent flag and its value go. */
function expandArgs(template: string[], values: Values): string[] {
  const out: string[] = [];
  for (let i = 0; i < template.length; i++) {
    const arg = template[i] as string;
    if (values.agent === null) {
      if (/^--?agent$/.test(arg) && template[i + 1] === "{agent}") {
        i++;
        continue;
      }
      if (arg === "{agent}" || /^--?agent=\{agent\}$/.test(arg)) continue;
    }
    out.push(arg.replace(PLACEHOLDER, (_, key: keyof Values) => values[key] ?? ""));
  }
  return out;
}

function viewerOf(repo: Repo, values: Values) {
  const command = expandHome(repo.config.stack?.diffCommand ?? "rexdiff", repo.home);
  const template = repo.config.stack?.diffArgs;
  const agent = values.agent === null ? [] : ["-agent", values.agent];
  const args = template
    ? expandArgs(template, values)
    : ["-scope", "branch", "-base", values.base, ...agent, values.worktree];
  if (command.includes("/") && !isAbsolute(command))
    return { command, args, resolved: null, problem: `stack.diffCommand ${command} is neither a name nor absolute` };
  // SAFETY: only absolute PATH folders are searched, from "/", so nothing inside the step's worktree can run.
  const resolved = resolveCommand(command, "/", searchPath(repo.env.PATH).filter(isAbsolute)) ?? null;
  return { command, args, resolved, problem: resolved ? null : `${command} is not installed or not on PATH` };
}

function forkPoint(repo: Repo, stack: StackRecord, step: StackStep) {
  const { env, mainRoot } = repo;
  const parentRef = git.parentRef(env, mainRoot, stack, step.parent);
  const onto = git.commitOf(env, mainRoot, parentRef);
  const head = git.commitOf(env, step.worktree, "HEAD");
  if (!onto) throw new StackError(`${step.id}: parent ${step.parent} (${parentRef}) does not name a commit`);
  if (!head) throw new StackError(`${step.id}: ${step.worktree} has no commit checked out`);
  const fork = git.stepForkPoint(env, mainRoot, step.parent_sha, onto, head);
  if (!fork.start) throw new StackError(`${step.id}: ${step.branch} shares no history with ${step.parent}`);
  return { base: shortRef(parentRef), start: fork.start, needsRestack: fork.needsRestack };
}

function gitDiff(repo: Repo, step: StackStep, fork: string, patch: boolean) {
  const stat = git.diffOutput(repo.env, step.worktree, ["--stat", fork], PATCH_CAP);
  const full = patch ? git.diffOutput(repo.env, step.worktree, [fork], PATCH_CAP) : null;
  if (!stat || (patch && !full)) throw new StackError(`git diff ${fork} failed in ${step.worktree}`);
  return { stat: stat.text, patch: full?.text ?? null, patch_truncated: full?.truncated ?? false };
}

const explicitReason = (opts: StackDiffOptions) =>
  opts.noPane ? "--no-pane was given" : opts.patch ? "--patch was given" : opts.stat ? "--stat was given" : null;

/** Opens the step's diff viewer beside the caller, or reports `git diff --stat` (and a capped patch) instead. */
export async function stackDiffOp(opts: StackDiffOptions): Promise<StackDiffResult> {
  const { repo, stack, step } = target(opts);
  const fork = forkPoint(repo, stack, step);
  const block = opts.rex ? realBlock(opts.anchor) : realBlock(repo.env.REX_BLOCK?.trim());
  const values = { base: fork.base, branch: step.branch, worktree: step.worktree, agent: block };
  const viewer = viewerOf(repo, values);
  const shown = { command: viewer.resolved ?? viewer.command, args: viewer.args };
  const result = {
    ...repoRef(repo),
    ...{ stack: stack.name, step_id: step.id, branch: step.branch, base: fork.base, worktree: step.worktree },
    ...{ fork_point: fork.start, viewer: shown, needs_restack: fork.needsRestack },
    git_command: `git -C ${quote(step.worktree)} diff ${opts.patch ? "" : "--stat "}${fork.start}`,
  };
  let reason = explicitReason(opts) ?? viewer.problem;
  if (reason === null && viewer.resolved) {
    const pane = paneRex(opts, repo.env);
    const label = `diff:${step.branch}`;
    const split = opts.split ?? "right";
    const opened =
      "reason" in pane
        ? pane
        : await openPane(pane, { dir: step.worktree, label, command: viewer.resolved, args: viewer.args, split });
    if ("block" in opened) {
      const none = { fallback_reason: null, stat: null, patch: null, patch_truncated: false };
      return { ...result, mode: "pane", block_id: opened.block, ...none };
    }
    reason = opened.reason;
  }
  const diff = gitDiff(repo, step, fork.start, !!opts.patch);
  return { ...result, mode: "fallback", block_id: null, fallback_reason: reason ?? NO_REX_BLOCK, ...diff };
}

/** Opens a shell in the step's worktree beside the caller, or returns the path and a `cd` line to use. */
export async function stackOpenOp(opts: StackOpenOptions): Promise<StackOpenResult> {
  const { repo, stack, step } = target(opts);
  const checkout = git.topLevel(repo.env, repo.cwd);
  const targetDir = worktreeTarget(step.worktree, checkout ?? repo.cwd, repo.cwd);
  const result = {
    ...repoRef(repo),
    ...{ stack: stack.name, step_id: step.id, branch: step.branch, worktree: step.worktree },
    target_dir: targetDir,
    cd_command: `cd ${quote(targetDir)}`,
  };
  let reason = "--no-pane was given";
  if (!opts.noPane) {
    const pane = paneRex(opts, repo.env);
    const split = opts.split ?? "right";
    const shell = { dir: targetDir, label: `shell:${step.branch}`, command: shellOf(repo.env), args: [], split };
    const opened = "reason" in pane ? pane : await openPane(pane, shell);
    if ("block" in opened) return { ...result, mode: "pane", block_id: opened.block, fallback_reason: null };
    reason = opened.reason;
  }
  return { ...result, mode: "path", block_id: null, fallback_reason: reason };
}
