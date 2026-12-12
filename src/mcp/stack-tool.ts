// The MCP `stack` tool: one schema and handler over the same stacked-PR ops as `rex-pack stack`.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Rex } from "../rex.ts";
import {
  StackBackend,
  type StackBaseOptions,
  stackAddOp,
  stackCleanupOp,
  stackDiffOp,
  stackInitOp,
  stackListOp,
  stackOpenOp,
  stackRestackOp,
  stackStatusOp,
  stackSubmitOp,
} from "../stack/index.ts";
import { type CallerContext, type McpDeps, resolveDir } from "./context.ts";
import { okResult } from "./format.ts";

const nonBlank = z.string().refine((v) => v.trim().length > 0, { message: "must not be empty or only whitespace" });
const ACTIONS = ["status", "list", "init", "add", "restack", "submit", "diff", "cleanup", "open"] as const;
type Action = (typeof ACTIONS)[number];

/** The fields each action accepts beyond action and dir. */
const ALLOWED: Record<Action, readonly string[]> = {
  status: ["stack", "all", "no_pr"],
  list: [],
  init: ["name", "base", "remote", "backend"],
  add: ["stack", "branch", "title", "after", "from"],
  restack: ["stack", "fetch", "dry_run"],
  submit: ["stack", "ready", "no_restack", "dry_run"],
  cleanup: ["stack", "dry_run", "delete_empty_stack"],
  diff: ["stack", "step", "split", "stat", "patch", "no_pane", "session"],
  open: ["stack", "step", "split", "no_pane", "session"],
};
const OPTIONAL_FIELDS = [
  ...["stack", "name", "base", "remote", "backend", "branch", "title", "after", "from", "all", "no_pr", "fetch"],
  ...["ready", "no_restack", "dry_run", "delete_empty_stack", "step", "split", "stat", "patch", "no_pane", "session"],
] as const;

/** Over stdio this is really `{}` (see registerTools), so its strict schema rejects `session` outright. */
type SessionShape = { session: z.ZodOptional<z.ZodString> };

export function stackInput(dirBase: string, session: SessionShape) {
  const flag = (what: string) => z.boolean().optional().describe(what);
  return z
    .strictObject({
      action: z
        .enum(ACTIONS)
        .optional()
        .describe(`${ACTIONS.join(", ")} (default status)`),
      dir: z.string().optional().describe(`A folder in the repo (or a step's worktree) to work on; ${dirBase}`),
      stack: nonBlank.optional().describe("Stack name (default: the one owning dir, else the active or only one)"),
      name: nonBlank.optional().describe("init: the new stack's name"),
      base: nonBlank.optional().describe("init: the base branch (default <remote>/HEAD, else main or master)"),
      remote: nonBlank.optional().describe("init: the git remote (default origin)"),
      backend: StackBackend.optional().describe("init: git (default), graphite, or auto for this stack"),
      branch: nonBlank.optional().describe("add: the step's branch, created off its parent when new"),
      title: nonBlank.optional().describe("add: the pull request title"),
      after: nonBlank.optional().describe("add: insert after this step and move the next step on top"),
      from: nonBlank.optional().describe("add: the ref a new branch starts from"),
      all: flag("status: every stack in the repo"),
      no_pr: flag("status: skip pull request lookups"),
      fetch: flag("restack: fetch <remote>/<base> first (default true)"),
      ready: flag("submit: open pull requests ready for review instead of draft"),
      no_restack: flag("submit: skip the restack before pushing"),
      dry_run: flag("restack, submit, cleanup: report what would happen without changing anything"),
      delete_empty_stack: flag("cleanup: delete the stack once no steps remain"),
      step: nonBlank.optional().describe("diff, open: id (s2), branch, #PR, or 1-based position (default: dir's step)"),
      split: z.enum(["right", "below"]).optional().describe("diff, open: where the Rex pane opens (default right)"),
      stat: flag("diff: return git diff --stat instead of opening a pane"),
      patch: flag("diff: return a capped unified patch instead of opening a pane"),
      no_pane: flag("diff, open: never open a Rex pane; return the diff stat or target_dir and cd_command"),
      ...session,
    })
    .superRefine((v, ctx) => {
      const action = v.action ?? "status";
      const given = v as Record<string, unknown>;
      for (const field of OPTIONAL_FIELDS) {
        if (given[field] !== undefined && !ALLOWED[action].includes(field))
          ctx.addIssue({ code: "custom", message: `${action} takes no ${field}`, path: [field] });
      }
      if (action === "init" && v.name === undefined)
        ctx.addIssue({ code: "custom", message: "init needs a name", path: ["name"] });
      if (action === "add" && v.branch === undefined)
        ctx.addIssue({ code: "custom", message: "add needs a branch", path: ["branch"] });
      if (action === "status" && v.all === true && v.stack !== undefined)
        ctx.addIssue({ code: "custom", message: "status takes either stack or all, not both", path: ["all"] });
    });
}

export type StackInput = z.output<ReturnType<typeof stackInput>>;

interface StackCall {
  caller: CallerContext;
  deps: McpDeps;
  signal: AbortSignal;
  heartbeat: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
}

function throwIfAborted(signal: AbortSignal) {
  if (!signal.aborted) return;
  const reason = signal.reason;
  throw reason instanceof Error ? reason : new Error("cancelled before the stack operation started");
}

/** SAFETY: a named session is resolved by the HTTP server, so a stdio caller can never reach another session. */
async function openPaneRex(caller: CallerContext, session: string | undefined): Promise<Rex> {
  if (session === undefined) return caller.openRex();
  if (!caller.http) throw new Error("the session argument is only available over HTTP");
  return (await caller.http.openRexForSession(session)).rex;
}

/** Runs `diff` or `open` with the caller's Rex, only opening one when a pane may actually be wanted. */
// INVARIANT: read-only, so it never opens the job database or creates anything in the state folder.
async function withPane<T extends Record<string, unknown>>(
  call: StackCall,
  v: StackInput,
  wantsPane: boolean,
  fn: (pane: { rex?: Rex; anchor?: string }) => Promise<T>,
): Promise<CallToolResult> {
  if (!wantsPane) return okResult({ ...(await fn({})) });
  const rex = await openPaneRex(call.caller, v.session);
  const result = await fn({ rex, anchor: call.caller.parentBlock });
  const sessionId = call.caller.http ? rex.sessionId?.() : null;
  return okResult({ ...result, ...(sessionId ? { session_id: sessionId } : {}) });
}

/** SAFETY: the folder comes only from resolveDir, never process.cwd(), so HTTP callers stay in the default folder. */
export async function runStackTool(v: StackInput, call: StackCall): Promise<CallToolResult> {
  const cwd = await resolveDir(call.caller, v.dir, call.signal);
  throwIfAborted(call.signal);
  const env = call.deps.env ?? process.env;
  const base: StackBaseOptions = { cwd, env, stateDir: call.deps.stateDir?.(), config: call.caller.config() };
  const { signal, heartbeat } = call;
  const { stack, dry_run: dryRun } = v;
  const pane = { stack, step: v.step, split: v.split };
  switch (v.action ?? "status") {
    case "list":
      return okResult({ ...stackListOp(base) });
    case "init": {
      const opts = { name: v.name ?? "", base: v.base, remote: v.remote, backend: v.backend };
      return okResult({ ...(await stackInitOp({ ...base, ...opts })) });
    }
    case "add": {
      const opts = { branch: v.branch ?? "", stack, title: v.title, after: v.after, from: v.from };
      return okResult({ ...(await stackAddOp({ ...base, ...opts })) });
    }
    case "restack":
      return await heartbeat("restacking", async () =>
        okResult({ ...(await stackRestackOp({ ...base, stack, dryRun, fetch: v.fetch !== false, signal })) }),
      );
    case "submit": {
      const opts = { stack, dryRun, ready: v.ready === true, restack: v.no_restack !== true, signal };
      return await heartbeat("submitting", async () => okResult({ ...(await stackSubmitOp({ ...base, ...opts })) }));
    }
    case "cleanup": {
      const opts = { stack, dryRun, deleteEmptyStack: v.delete_empty_stack === true, signal };
      return await heartbeat("cleaning up merged steps", async () =>
        okResult({ ...(await stackCleanupOp({ ...base, ...opts })) }),
      );
    }
    case "diff": {
      const wantsPane = !v.stat && !v.patch && !v.no_pane;
      const opts = { ...base, ...pane, stat: v.stat, patch: v.patch, noPane: v.no_pane };
      return await withPane(call, v, wantsPane, (rex) => stackDiffOp({ ...opts, ...rex }));
    }
    case "open":
      return await withPane(call, v, !v.no_pane, (rex) => stackOpenOp({ ...base, ...pane, noPane: v.no_pane, ...rex }));
    default:
      return await heartbeat("reading stack status", async () =>
        okResult({ ...(await stackStatusOp({ ...base, stack, all: v.all, noPr: v.no_pr, signal })) }),
      );
  }
}
