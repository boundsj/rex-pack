// Stack state schema (one JSON file per repository) and the result shapes the CLI and MCP facade share.
import { z } from "zod";

export const StackBackend = z.enum(["git", "graphite", "auto"]);
export type StackBackend = z.infer<typeof StackBackend>;
export type ResolvedBackend = "git" | "graphite";

export const StackPr = z.object({
  number: z.number().int(),
  url: z.string(),
  title: z.string(),
  state: z.string(),
  is_draft: z.boolean(),
  base: z.string(),
});
export type StackPr = z.infer<typeof StackPr>;

export const StackStep = z.object({
  id: z.string().regex(/^s\d+$/),
  branch: z.string().min(1),
  parent: z.string().min(1),
  parent_sha: z.string().nullable(),
  worktree: z.string().min(1),
  title: z.string().nullable(),
  pr: StackPr.nullable(),
  /** The commit this tool last pushed to `<remote>/<branch>`; "" when it must not exist yet, null when unknown. */
  last_pushed_sha: z.string().nullable().optional(),
  created_at: z.string(),
});
export type StackStep = z.infer<typeof StackStep>;

export const StackRecord = z.object({
  name: z.string().min(1),
  base: z.string().min(1),
  remote: z.string().min(1),
  backend: StackBackend.nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  steps: z.array(StackStep),
});
export type StackRecord = z.infer<typeof StackRecord>;

export const StackRepoState = z.object({
  version: z.literal(1),
  repo_name: z.string(),
  repo_root: z.string(),
  active_stack: z.string().nullable(),
  stacks: z.record(z.string(), StackRecord),
});
export type StackRepoState = z.infer<typeof StackRepoState>;

/** A stack command failure; exitCode 2 is a usage error, 1 everything else. */
export class StackError extends Error {
  readonly exitCode: 1 | 2;
  constructor(message: string, exitCode: 1 | 2 = 1) {
    super(message);
    this.name = "StackError";
    this.exitCode = exitCode;
  }
}

type RepoRef = { repo: string; main_root: string };

export type StackInitResult = RepoRef & { state_file: string; stack: StackRecord; active: boolean };

export interface StackListEntry {
  name: string;
  base: string;
  remote: string;
  backend: ResolvedBackend;
  steps: number;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export type StackListResult = RepoRef & { state_file: string; active_stack: string | null; stacks: StackListEntry[] };

export type StackAddResult = RepoRef & {
  stack: string;
  step: StackStep;
  index: number;
  worktree: string;
  target_dir: string;
  created: boolean;
  branch_existed: boolean;
  reparented: string[];
};

export type WorktreeState = "clean" | "dirty" | "missing" | "wrong_branch" | "unknown";
export type StackJobRef = { id: string; status: string; label: string; provider: string; workdir: string };
export type StackStatusPr = StackPr & { base_mismatch: boolean };

export interface StackStepStatus {
  index: number;
  id: string;
  branch: string;
  parent: string;
  parent_ref: string;
  parent_sha: string | null;
  title: string | null;
  worktree: string;
  worktree_state: WorktreeState;
  dirty: boolean | null;
  head: string | null;
  ahead: number | null;
  behind: number | null;
  needs_restack: boolean;
  remote: { ref: string; ahead: number; behind: number } | null;
  pr: StackStatusPr | null;
  pr_error: string | null;
  /** Active rex-pack jobs working in the step's worktree; null when the jobs database could not be read. */
  jobs: StackJobRef[] | null;
}

export interface StackStatus {
  name: string;
  base: string;
  base_ref: string;
  remote: string;
  backend: ResolvedBackend;
  active: boolean;
  needs_restack: boolean;
  steps: StackStepStatus[];
}

export type StackStatusResult = RepoRef & { active_stack: string | null; stacks: StackStatus[]; warnings: string[] };

/** What a backend needs from its caller: the repo, where jobs live, and how to persist one step's change. */
export interface BackendCtx {
  env: NodeJS.ProcessEnv;
  /** The caller's working directory; the graphite backend requires its checkout to be clean. */
  cwd: string;
  mainRoot: string;
  stateDir: string;
  signal?: AbortSignal | undefined;
  persist(stack: string, stepId: string, patch: Partial<StackStep>): Promise<void>;
}

export type RestackAction = "rebased" | "up_to_date" | "would_rebase" | "would_skip";

export interface StackRestackStep {
  id: string;
  branch: string;
  action: RestackAction;
  onto: string;
  upstream: string | null;
  head_before: string;
  head_after: string | null;
}

export interface StackRestackResult {
  stack: string;
  backend: ResolvedBackend;
  dry_run: boolean;
  fetched: boolean;
  base_ref: string;
  status: "ok" | "conflict";
  completed: StackRestackStep[];
  remaining: string[];
  conflicting_step: string | null;
  worktree: string | null;
  conflicting_files: string[];
  gt?: GtInvocation | undefined;
}

/** The `gt` command the graphite backend ran (or would run), where, and what its `--dry-run` printed. */
export interface GtInvocation {
  command: string[];
  cwd: string;
  dry_run_output: string[];
}

export type PushAction = "pushed" | "up_to_date" | "would_push";
export type PrAction = "created" | "retargeted" | "unchanged" | "would_create" | "would_retarget" | "merged" | "closed";

export interface StackSubmitStep {
  id: string;
  branch: string;
  parent: string;
  head: string;
  push: PushAction;
  pr_action: PrAction;
  pr: StackPr | null;
}

export interface StackSubmitResult {
  stack: string;
  backend: ResolvedBackend;
  dry_run: boolean;
  status: "ok" | "conflict";
  restack: StackRestackResult | null;
  steps: StackSubmitStep[];
  warnings: string[];
  gt?: GtInvocation | undefined;
}

export interface StackBackendDriver {
  readonly name: ResolvedBackend;
  restack(ctx: BackendCtx, stack: StackRecord, opts: { fetch: boolean; dryRun: boolean }): Promise<StackRestackResult>;
  submit(
    ctx: BackendCtx,
    stack: StackRecord,
    opts: { ready: boolean; restack: boolean; dryRun: boolean },
  ): Promise<StackSubmitResult>;
}

export type StackCleanupRemoved = { id: string; branch: string; pr: number; worktree: string; branch_deleted: string };
export type StackCleanupKept = { id: string; branch: string; reason: string };
export type StackCleanupReparent = { id: string; branch: string; from: string; to: string; parent_sha: string | null };
export type StackCleanupRetarget = {
  id: string;
  pr: number;
  from: string;
  to: string;
  ok: boolean;
  error: string | null;
};

export type StackCleanupResult = RepoRef & {
  stack: string;
  dry_run: boolean;
  fetched: boolean;
  removed: StackCleanupRemoved[];
  kept: StackCleanupKept[];
  reparented: StackCleanupReparent[];
  retargeted: StackCleanupRetarget[];
  stack_deleted: boolean;
  warnings: string[];
};

export type StackRestackOpResult = RepoRef & StackRestackResult;

export type StackSplit = "right" | "below";

export type StackDiffResult = RepoRef & {
  stack: string;
  mode: "pane" | "fallback";
  block_id: string | null;
  step_id: string;
  branch: string;
  base: string;
  worktree: string;
  /** Where the step's own commits start: `parent_sha`, advanced past commits its parent already holds. */
  fork_point: string;
  viewer: { command: string; args: string[] };
  fallback_reason: string | null;
  stat: string | null;
  patch: string | null;
  patch_truncated: boolean;
  git_command: string;
  needs_restack: boolean;
};

export type StackOpenResult = RepoRef & {
  stack: string;
  mode: "pane" | "path";
  block_id: string | null;
  step_id: string;
  branch: string;
  worktree: string;
  target_dir: string;
  fallback_reason: string | null;
  cd_command: string;
};
export type StackSubmitOpResult = RepoRef & StackSubmitResult;
