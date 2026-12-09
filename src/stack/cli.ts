// `rex-pack stack`: track a stack of dependent PR branches, one linked worktree per step (no Rex pane needed).
import { parseArgs } from "node:util";
import { loadConfig } from "../config.ts";
import { detectRenderOptions, red } from "../ui/format.ts";
import { type HelpDoc, renderHelp } from "../ui/help.ts";
import {
  type StackBaseOptions,
  stackAddOp,
  stackCleanupOp,
  stackInitOp,
  stackListOp,
  stackRestackOp,
  stackStatusOp,
  stackSubmitOp,
} from "./ops.ts";
import {
  renderStackAdd,
  renderStackCleanup,
  renderStackInit,
  renderStackList,
  renderStackRestack,
  renderStackStatus,
  renderStackSubmit,
} from "./render.ts";
import { StackBackend, StackError } from "./types.ts";

const stackCmd = (command: string, args: string | undefined, summary: string) => ({
  prefix: "rex-pack stack",
  command,
  args,
  summary,
});

const STACK_HELP_DOC: HelpDoc = {
  name: "rex-pack stack",
  tagline: "stacked pull requests, one linked worktree per step, never touching your local base branch.",
  sections: [
    {
      title: "Commands",
      entries: [
        stackCmd(
          "init",
          "NAME [--base BRANCH] [--remote NAME] [--backend git|auto] [--json]",
          "Start a stack for this repo and make it active. --base defaults to <remote>/HEAD, else main or master.",
        ),
        stackCmd(
          "add",
          "BRANCH [--stack NAME] [--title TEXT] [--after STEP] [--from REF] [--json]",
          "Add a step on BRANCH off the top step (or <remote>/<base> for the first), in its own worktree. --after inserts it and moves the next step on top of it.",
        ),
        stackCmd(
          "status",
          "[--stack NAME | --all] [--no-pr] [--json] [--no-color] [--ascii]",
          "Each step's worktree state, commits ahead/behind its parent and remote, pull request (via gh), and active jobs. The default subcommand.",
        ),
        stackCmd("list", "[--json] [--no-color] [--ascii]", "Stacks tracked for this repo. Alias: ls."),
        stackCmd(
          "restack",
          "[--stack NAME] [--no-fetch] [--dry-run] [--json]",
          "Rebase each step onto its parent, bottom to top, after fetching <remote>/<base>. Refuses dirty or busy worktrees; stops at the first conflict.",
        ),
        stackCmd(
          "submit",
          "[--stack NAME] [--ready] [--no-restack] [--dry-run] [--json]",
          "Restack, push each step with --force-with-lease, open draft PRs (--ready for ready ones), and retarget PR bases.",
        ),
        stackCmd(
          "cleanup",
          "[--stack NAME] [--dry-run] [--delete-empty-stack] [--json]",
          "Remove clean steps whose PRs merged with their local head, reparent the steps above, and retarget their PRs.",
        ),
      ],
    },
  ],
  notes: [
    { label: "STEP", text: "A step id (s2), branch, #PR number, 1-based position, or worktree folder name." },
    {
      label: "Stack",
      text: "Without --stack: the stack owning this worktree, else the active one, else the only one.",
    },
    { label: "State", text: "$REX_PACK_STATE_DIR/stacks (default ~/.local/state/rex-pack/stacks)." },
    { label: "Exit codes", text: "0 ok · 1 refused or failed · 2 bad usage" },
  ],
};

export interface StackCliIo {
  stdout: { write(chunk: string): unknown; isTTY?: boolean | undefined; columns?: number | undefined };
  stderr: { write(chunk: string): unknown; isTTY?: boolean | undefined; columns?: number | undefined };
  cwd?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

type Ctx = { io: StackCliIo; cwd: string; env: NodeJS.ProcessEnv };
type Stream = { isTTY?: boolean | undefined; columns?: number | undefined };

const formatUsage = (c: Ctx, stream: Stream) =>
  renderHelp(STACK_HELP_DOC, detectRenderOptions(c.env, stream, undefined, { forceColor: true }));
const usageError = (c: Ctx, message: string) => new StackError(`${message}\n\n${formatUsage(c, c.io.stderr)}`, 2);
const json = (c: Ctx, value: unknown) => {
  c.io.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  return 0;
};
const base = (c: Ctx): StackBaseOptions => ({ cwd: c.cwd, env: c.env, config: loadConfig() });
const render = (c: Ctx, values: { "no-color"?: boolean | undefined; ascii?: boolean | undefined }) =>
  detectRenderOptions(c.env, c.io.stdout, undefined, { noColor: values["no-color"], ascii: values.ascii });
const VIEW = { json: { type: "boolean" }, "no-color": { type: "boolean" }, ascii: { type: "boolean" } } as const;

async function init(c: Ctx, args: string[]): Promise<number> {
  const options = {
    base: { type: "string" },
    remote: { type: "string" },
    backend: { type: "string" },
    ...VIEW,
  } as const;
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  const [name, ...extra] = positionals;
  if (!name || extra.length) throw usageError(c, "stack init takes one stack NAME");
  const backend = values.backend === undefined ? undefined : StackBackend.safeParse(values.backend);
  if (backend && !backend.success) throw usageError(c, "--backend must be git, graphite, or auto");
  const opts = { ...base(c), name, base: values.base, remote: values.remote, backend: backend?.data };
  const result = await stackInitOp(opts);
  if (values.json) return json(c, result);
  c.io.stdout.write(`${renderStackInit(result, render(c, values))}\n`);
  return 0;
}

async function add(c: Ctx, args: string[]): Promise<number> {
  const options = {
    stack: { type: "string" },
    title: { type: "string" },
    after: { type: "string" },
    from: { type: "string" },
    ...VIEW,
  } as const;
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  const [branch, ...extra] = positionals;
  if (!branch || extra.length) throw usageError(c, "stack add takes one BRANCH");
  const { stack, title, after, from } = values;
  const result = await stackAddOp({ ...base(c), branch, stack, title, after, from });
  if (values.json) return json(c, result);
  c.io.stdout.write(`${renderStackAdd(result, render(c, values))}\n`);
  return 0;
}

async function status(c: Ctx, args: string[]): Promise<number> {
  const options = {
    stack: { type: "string" },
    all: { type: "boolean" },
    "no-pr": { type: "boolean" },
    ...VIEW,
  } as const;
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  if (positionals.length) throw usageError(c, "stack status takes no arguments");
  const result = await stackStatusOp({ ...base(c), stack: values.stack, all: values.all, noPr: values["no-pr"] });
  if (values.json) return json(c, result);
  c.io.stdout.write(`${renderStackStatus(result, render(c, values))}\n`);
  return 0;
}

function list(c: Ctx, args: string[]): number {
  const { values } = parseArgs({ args, options: VIEW });
  const result = stackListOp(base(c));
  if (values.json) return json(c, result);
  c.io.stdout.write(`${renderStackList(result, render(c, values))}\n`);
  return 0;
}

const CHANGE = { stack: { type: "string" }, "dry-run": { type: "boolean" }, ...VIEW } as const;

function noPositionals(c: Ctx, name: string, positionals: string[]) {
  if (positionals.length) throw usageError(c, `stack ${name} takes no arguments`);
}

async function restack(c: Ctx, args: string[]): Promise<number> {
  const options = { ...CHANGE, "no-fetch": { type: "boolean" } } as const;
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  noPositionals(c, "restack", positionals);
  const opts = { ...base(c), stack: values.stack, dryRun: values["dry-run"], fetch: !values["no-fetch"] };
  const result = await stackRestackOp(opts);
  const code = result.status === "conflict" ? 1 : 0;
  if (values.json) return json(c, result) + code;
  c.io.stdout.write(`${renderStackRestack(result, render(c, values))}\n`);
  return code;
}

async function submit(c: Ctx, args: string[]): Promise<number> {
  const options = { ...CHANGE, ready: { type: "boolean" }, "no-restack": { type: "boolean" } } as const;
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  noPositionals(c, "submit", positionals);
  const result = await stackSubmitOp({
    ...base(c),
    stack: values.stack,
    dryRun: values["dry-run"],
    ready: values.ready,
    restack: !values["no-restack"],
  });
  const code = result.status === "conflict" ? 1 : 0;
  if (values.json) return json(c, result) + code;
  c.io.stdout.write(`${renderStackSubmit(result, render(c, values))}\n`);
  return code;
}

async function cleanup(c: Ctx, args: string[]): Promise<number> {
  const options = { ...CHANGE, "delete-empty-stack": { type: "boolean" } } as const;
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  noPositionals(c, "cleanup", positionals);
  const deleteEmptyStack = values["delete-empty-stack"];
  const result = await stackCleanupOp({ ...base(c), stack: values.stack, dryRun: values["dry-run"], deleteEmptyStack });
  if (values.json) return json(c, result);
  c.io.stdout.write(`${renderStackCleanup(result, render(c, values))}\n`);
  return 0;
}

const HELP_FLAGS = new Set(["-h", "--help"]);

async function dispatch(c: Ctx, raw: string[]): Promise<number> {
  const [sub, ...rest] = raw;
  if (sub === "help" || raw.some((arg) => HELP_FLAGS.has(arg))) {
    c.io.stdout.write(`${formatUsage(c, c.io.stdout)}\n`);
    return 0;
  }
  if (sub === undefined || sub.startsWith("-")) return status(c, raw);
  if (sub === "init") return init(c, rest);
  if (sub === "add") return add(c, rest);
  if (sub === "status") return status(c, rest);
  if (sub === "list" || sub === "ls") return list(c, rest);
  if (sub === "restack") return restack(c, rest);
  if (sub === "submit") return submit(c, rest);
  if (sub === "cleanup") return cleanup(c, rest);
  throw usageError(c, `unknown stack subcommand "${sub}"`);
}

const isParseError = (error: unknown) =>
  typeof (error as { code?: unknown })?.code === "string" &&
  (error as { code: string }).code.startsWith("ERR_PARSE_ARGS");

/** Run `rex-pack stack` with its arguments; returns the exit code. */
export async function runStack(raw: string[], io: StackCliIo): Promise<number> {
  const c: Ctx = { io, cwd: io.cwd ?? process.cwd(), env: io.env ?? process.env };
  try {
    return await dispatch(c, raw);
  } catch (error) {
    const prefix = red("rex-pack stack:", detectRenderOptions(c.env, io.stderr).color);
    const message = error instanceof Error ? error.message : String(error);
    io.stderr.write(`${prefix} ${message}\n`);
    if (error instanceof StackError) return error.exitCode;
    return isParseError(error) ? 2 : 1;
  }
}
