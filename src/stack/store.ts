// Repo-keyed stack state: <stateDir>/stacks/<repo>-<hash>.json, read without creating anything.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../sys/fs.ts";
import { takeLock } from "../sys/locks.ts";
import { StackError, StackRepoState } from "./types.ts";

export type StackStore = { stateDir: string; file: string; key: string; repoName: string; mainRoot: string };

export function stackStore(stateDir: string, mainRoot: string, repoName: string): StackStore {
  const slug = repoName.replace(/[^\w.-]/g, "_").slice(0, 64) || "repo";
  const key = `${slug}-${createHash("sha256").update(mainRoot).digest("hex").slice(0, 12)}`;
  return { stateDir, file: join(stateDir, "stacks", `${key}.json`), key, repoName, mainRoot };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function readState(store: StackStore): StackRepoState {
  const empty = { version: 1 as const, repo_name: store.repoName, repo_root: store.mainRoot, active_stack: null };
  if (!existsSync(store.file)) return { ...empty, stacks: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(store.file, "utf8"));
  } catch (error) {
    throw new StackError(`cannot read ${store.file}: ${messageOf(error)}`);
  }
  const parsed = StackRepoState.safeParse(raw);
  if (!parsed.success) throw new StackError(`${store.file}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

// INVARIANT: every write happens under the repo's lock, re-reads the state inside it, and replaces the file
// atomically; a change that throws writes nothing.
export async function mutateState<T>(
  store: StackStore,
  change: (state: StackRepoState) => T,
  signal?: AbortSignal,
): Promise<T> {
  return withRepoLock(store, signal, (held) => held.save(change));
}

/** `state` as read once the lock was taken; `save` re-reads, applies, and writes atomically under that lock. */
export type HeldRepo = {
  state: StackRepoState;
  save<T>(change: (state: StackRepoState) => T): T;
};

/** Run `work` holding the repo's stack lock for its whole duration; `save` never takes the lock again. */
export async function withRepoLock<T>(
  store: StackStore,
  signal: AbortSignal | undefined,
  work: (held: HeldRepo) => T | Promise<T>,
): Promise<T> {
  mkdirSync(join(store.stateDir, "stacks"), { recursive: true, mode: 0o700 });
  const release = await takeLock({ registry: realpathSync(store.stateDir), name: `stack/${store.key}` }, { signal });
  try {
    const save = <R>(change: (state: StackRepoState) => R): R => {
      const state = readState(store);
      const result = change(state);
      writeFileAtomic(store.file, `${JSON.stringify(StackRepoState.parse(state), null, 2)}\n`);
      return result;
    };
    return await work({ state: readState(store), save });
  } finally {
    release();
  }
}
