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
