// `rex-pack wt`: create, enter, list, and clean up git worktrees for people (no Rex pane needed).
import { spawn } from "node:child_process";
import { closeSync, constants, openSync, statSync, writeSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { parseArgs } from "node:util";
import { type WtEnterResult, WtError, wtCleanupMergedOp, wtCleanupOp, wtEnterOp, wtListOp } from "../ops.ts";
import { detectRenderOptions, singleLine } from "../ui/format.ts";
import { renderWtCleanup, renderWtCleanupMerged, renderWtList } from "./render.ts";
import { renderZshInit } from "./zsh.ts";

export const WT_USAGE = `rex-pack wt: git worktrees under ~/.rex-pack/worktrees/<repo>/<name>, shared with launch --worktree.

  rex-pack wt NAME [--from REF] [--no-cd] [--json] [-- CMD...]
                         Enter the worktree for branch NAME, creating it (and the branch, from REF or
                         HEAD) when missing. feat/foo lives in feat--foo. Changes folder with shell
                         integration (unless --no-cd or WT_NO_CD=1), prints the folder otherwise, or
                         runs CMD there and exits with its status.
  rex-pack wt list [--json] [--no-color] [--ascii]
                         Worktrees of this repo with state, pull request (via gh), and rex-pack jobs. Alias: ls.
  rex-pack wt cleanup [-f|--force] [NAME] [--no-cd] [--json]
                         Remove NAME (default: the current worktree) and its branch. Refuses with
                         uncommitted changes, unmerged commits, or an active rex-pack job unless --force;
                         never removes a locked or main worktree.
  rex-pack wt cleanup --merged [--dry-run] [--no-cd] [--json]
                         Remove every clean worktree whose branch's pull request merged (needs gh).
  rex-pack wt init zsh   Print the zsh integration. Add after compinit in ~/.zshrc:
                           eval "$(rex-pack wt init zsh)"
                         Then \`wt NAME\` and \`rex-pack wt NAME\` change folder (saving WT_PREV_DIR),
                         \`wt NAME CMD...\` runs CMD there, and \`wt cleanup\` / \`rex-pack wt cleanup\`
                         returns you to WT_PREV_DIR (or the folder the worktree was made from).

The names list, ls, cleanup, init, and help are subcommands, so wt cannot create worktrees with them.
Folder: REX_PACK_WORKTREES_DIR, else WT_HOME, else $REX_PACK_STATE_DIR/worktrees, else ~/.rex-pack/worktrees.
Exit codes: 0 ok, 1 refused or failed, 2 bad usage.`;

export interface WtCliIo {
  stdout: { write(chunk: string): unknown; isTTY?: boolean | undefined; columns?: number | undefined };
  stderr: { write(chunk: string): unknown };
  cwd?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  chdir?: ((dir: string) => void) | undefined;
}

type Ctx = { io: WtCliIo; cwd: string; env: NodeJS.ProcessEnv };

const DIRECTIVE_ENV = "REX_PACK_WT_DIRECTIVE_FILE";
const noCd = (values: { "no-cd"?: boolean | undefined }, env: NodeJS.ProcessEnv): boolean => {
  if (values["no-cd"]) return true;
  const raw = env.WT_NO_CD?.trim().toLowerCase();
  return Boolean(raw && raw !== "0" && raw !== "false");
};
const usageError = (message: string) => new WtError(`${message}\n\n${WT_USAGE}`, 2);
const usage = (io: WtCliIo) => {
  io.stdout.write(`${WT_USAGE}\n`);
  return 0;
};
const json = (io: WtCliIo, value: unknown) => {
  io.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  return 0;
};

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

// INVARIANT: only writes into a regular file that already exists (the shell function's mktemp file) and never
// creates one, so a stale REX_PACK_WT_DIRECTIVE_FILE cannot make rex-pack drop files around the disk.
function writeDirective(env: NodeJS.ProcessEnv, dir: string): boolean {
  const file = env[DIRECTIVE_ENV];
  if (!file || !isFile(file)) return false;
  const fd = openSync(file, constants.O_WRONLY | constants.O_TRUNC);
  try {
    writeSync(fd, dir);
  } finally {
    closeSync(fd);
  }
  return true;
}

function createdNote(result: WtEnterResult): string {
  const base = result.base ? ` at ${result.base.slice(0, 12)}` : "";
  const branch = singleLine(result.branch ?? result.name);
  const how = result.branch_existed ? `existing branch ${branch}` : `new branch ${branch}${base}`;
  const dirty = result.origin_dirty
    ? "; note: your checkout has uncommitted changes, which the new worktree does not include"
    : "";
  return `rex-pack wt: created ${singleLine(result.path)} on ${how}${dirty}\n`;
}

function signalCode(signal: NodeJS.Signals | null): number {
  const n = signal ? osConstants.signals[signal] : undefined;
  return n === undefined ? 1 : 128 + n;
}

/** Run `cmd` in `cwd` with the terminal attached; the parent ignores ^C (the child gets it) and passes on SIGTERM. */
export function runInDir(cmd: string[], cwd: string, env: NodeJS.ProcessEnv, io: WtCliIo): Promise<number> {
  const [file = "", ...args] = cmd;
  const childEnv = { ...env };
  delete childEnv[DIRECTIVE_ENV];
  return new Promise((resolve) => {
    let settled = false;
    const ignore = () => undefined;
    const child = spawn(file, args, { cwd, env: childEnv, stdio: "inherit" });
    const forward = () => child.kill("SIGTERM");
    process.on("SIGINT", ignore);
    process.on("SIGTERM", forward);
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", ignore);
      process.off("SIGTERM", forward);
      resolve(code);
    };
    child.on("error", (error: NodeJS.ErrnoException) => {
      io.stderr.write(`rex-pack wt: ${singleLine(file)}: ${error.message}\n`);
      finish(error.code === "ENOENT" ? 127 : 126);
    });
    child.on("exit", (code, signal) => finish(code ?? signalCode(signal)));
  });
}

async function enter(c: Ctx, head: string[], cmd: string[] | null): Promise<number> {
  const { values, positionals } = parseArgs({
    args: head,
    options: {
      from: { type: "string" },
      "no-cd": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });
  if (values.help) return usage(c.io);
  const [name, ...extra] = positionals;
  if (!name || extra.length)
    throw usageError(`wt takes one worktree NAME${extra.length ? `, got ${extra.length + 1}` : ""}`);
  if (values.json && cmd) throw usageError("--json cannot be combined with -- CMD");
  const result = wtEnterOp({ cwd: c.cwd, env: c.env, name, from: values.from });
  if (values.json) return json(c.io, result);
  if (result.created) c.io.stderr.write(createdNote(result));
  if (cmd) return runInDir(cmd, result.target_dir, c.env, c.io);
  if (noCd(values, c.env) || !writeDirective(c.env, result.target_dir)) c.io.stdout.write(`${result.target_dir}\n`);
  return 0;
}

async function list(c: Ctx, args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { json: { type: "boolean" }, "no-color": { type: "boolean" }, ascii: { type: "boolean" } },
  });
  const result = await wtListOp({ cwd: c.cwd, env: c.env });
  if (values.json) return json(c.io, result);
  const flags = { noColor: values["no-color"], ascii: values.ascii };
  const render = detectRenderOptions(c.env, c.io.stdout, undefined, flags);
  c.io.stdout.write(`${renderWtList(result, render)}\n`);
  return 0;
}

const CLEANUP_OPTIONS = {
  force: { type: "boolean", short: "f" },
  merged: { type: "boolean" },
  "dry-run": { type: "boolean" },
  "no-cd": { type: "boolean" },
  json: { type: "boolean" },
} as const;

async function cleanup(c: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, options: CLEANUP_OPTIONS, allowPositionals: true });
  const skipCd = noCd(values, c.env);
  const beforeRemove = (mainRoot: string) => {
    if (c.io.chdir) c.io.chdir(mainRoot);
    else process.chdir(mainRoot);
  };
  if (values.merged) {
    if (positionals.length || values.force) throw usageError("cleanup --merged takes no NAME and no --force");
    const result = await wtCleanupMergedOp({ cwd: c.cwd, env: c.env, dryRun: values["dry-run"], beforeRemove });
    if (values.json) return json(c.io, result);
    const moved = !skipCd && result.cd_target ? writeDirective(c.env, result.cd_target) : false;
    c.io.stdout.write(`${renderWtCleanupMerged(result, { cdHint: !moved })}\n`);
    return 0;
  }
  if (values["dry-run"]) throw usageError("--dry-run only applies to cleanup --merged");
  if (positionals.length > 1) throw usageError("cleanup takes at most one NAME");
  const [name] = positionals;
  const result = wtCleanupOp({ cwd: c.cwd, env: c.env, name, force: values.force, beforeRemove });
  if (values.json) {
    json(c.io, result);
    return result.removed ? 0 : 1;
  }
  if (!result.removed) {
    c.io.stderr.write(`${renderWtCleanup(result)}\n`);
    return 1;
  }
  const moved = !skipCd && result.cd_target ? writeDirective(c.env, result.cd_target) : false;
  c.io.stdout.write(`${renderWtCleanup(result, { cdHint: !moved })}\n`);
  return 0;
}

const HELP_FLAGS = new Set(["-h", "--help"]);
const SUBCOMMANDS = new Set(["list", "ls", "cleanup", "init"]);

async function dispatch(c: Ctx, raw: string[]): Promise<number> {
  const split = raw.indexOf("--");
  const head = split < 0 ? raw : raw.slice(0, split);
  const tail = split < 0 ? [] : raw.slice(split + 1);
  const [sub, ...rest] = head;
  if (sub === undefined) throw usageError("wt needs a worktree NAME or a subcommand");
  const isSub = SUBCOMMANDS.has(sub);
  if (sub === "help" || HELP_FLAGS.has(sub) || (isSub && rest.some((arg) => HELP_FLAGS.has(arg)))) return usage(c.io);
  if (isSub && split >= 0) throw usageError(`wt ${sub} does not run a command`);
  if (sub === "list" || sub === "ls") return list(c, rest);
  if (sub === "cleanup") return cleanup(c, rest);
  if (sub === "init") {
    if (rest.length !== 1 || rest[0] !== "zsh") throw usageError("wt init supports only zsh: rex-pack wt init zsh");
    c.io.stdout.write(renderZshInit());
    return 0;
  }
  return enter(c, head, tail.length ? tail : null);
}

const isParseError = (error: unknown) =>
  typeof (error as { code?: unknown })?.code === "string" &&
  (error as { code: string }).code.startsWith("ERR_PARSE_ARGS");

/** Run `rex-pack wt` with its arguments; returns the exit code. */
export async function runWt(raw: string[], io: WtCliIo): Promise<number> {
  const c: Ctx = { io, cwd: io.cwd ?? process.cwd(), env: io.env ?? process.env };
  try {
    return await dispatch(c, raw);
  } catch (error) {
    if (error instanceof WtError) {
      io.stderr.write(`rex-pack wt: ${error.message}\n`);
      return error.exitCode;
    }
    const message = error instanceof Error ? error.message : String(error);
    io.stderr.write(`rex-pack wt: ${message}\n`);
    return isParseError(error) ? 2 : 1;
  }
}
