// The MCP `wt` tool: one schema and handler over the same worktree ops as `rex-pack wt`.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import * as ops from "../ops.ts";
import { type CallerContext, type McpDeps, resolveDir } from "./context.ts";
import { okResult } from "./format.ts";

const nonBlank = z.string().refine((v) => v.trim().length > 0, { message: "must not be empty or only whitespace" });
const ACTIONS = ["list", "create", "cleanup", "cleanup_merged"] as const;
type Action = (typeof ACTIONS)[number];

/** The fields each action accepts beyond action and dir. */
const ALLOWED: Record<Action, readonly string[]> = {
  list: [],
  create: ["name", "from"],
  cleanup: ["name", "force"],
  cleanup_merged: ["dry_run"],
};
const OPTIONAL_FIELDS = ["name", "from", "force", "dry_run"] as const;

export function wtInput(dirBase: string) {
  return z
    .strictObject({
      action: z.enum(ACTIONS).optional().describe("list (default), create, cleanup, or cleanup_merged"),
      dir: z.string().optional().describe(`A folder in the git checkout to work on; ${dirBase}`),
      name: nonBlank.optional().describe("Branch or worktree folder name (create and cleanup)"),
      from: nonBlank.optional().describe("Ref to branch from when create makes a new branch (default HEAD)"),
      force: z.boolean().optional().describe("cleanup: remove even with uncommitted or unmerged work, or active jobs"),
      dry_run: z.boolean().optional().describe("cleanup_merged: report what would be removed without removing it"),
    })
    .superRefine((v, ctx) => {
      const action = v.action ?? "list";
      for (const field of OPTIONAL_FIELDS) {
        if (v[field] !== undefined && !ALLOWED[action].includes(field))
          ctx.addIssue({ code: "custom", message: `${action} takes no ${field}`, path: [field] });
      }
      if ((action === "create" || action === "cleanup") && v.name === undefined)
        ctx.addIssue({ code: "custom", message: `${action} needs a name`, path: ["name"] });
    });
}

export type WtInput = z.output<ReturnType<typeof wtInput>>;

interface WtCall {
  caller: CallerContext;
  deps: McpDeps;
  signal: AbortSignal;
  heartbeat: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
}

/** SAFETY: the folder comes only from resolveDir, never process.cwd(), so HTTP callers stay in the default folder. */
export async function runWtTool(v: WtInput, call: WtCall): Promise<CallToolResult> {
  const cwd = await resolveDir(call.caller, v.dir, call.signal);
  if (call.signal.aborted) {
    const reason = call.signal.reason;
    throw reason instanceof Error ? reason : new Error("cancelled before the worktree operation started");
  }
  const env = call.deps.env ?? process.env;
  const stateDir = ops.resolveStateDir(env, call.deps.stateDir?.());
  const base = { cwd, env, stateDir };
  const name = v.name ?? "";
  switch (v.action ?? "list") {
    case "create":
      return okResult({ ...ops.wtEnterOp({ cwd, env, name, from: v.from }) });
    case "cleanup":
      return okResult({ ...ops.wtCleanupOp({ ...base, name, force: v.force === true }) });
    case "cleanup_merged":
      return await call.heartbeat("removing merged worktrees", async () =>
        okResult({ ...(await ops.wtCleanupMergedOp({ ...base, dryRun: v.dry_run === true, signal: call.signal })) }),
      );
    default:
      return await call.heartbeat("listing worktrees", async () =>
        okResult({ ...(await ops.wtListOp({ ...base, signal: call.signal })) }),
      );
  }
}
