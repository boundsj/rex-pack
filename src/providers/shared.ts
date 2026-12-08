import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  type Stats,
  statSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { z } from "zod";
import { RpcTransportError } from "./jsonrpc.ts";

export const PACKAGE_VERSION = (
  JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
).version;

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export const safeInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;

export const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** Parses a provider payload, treating a malformed one as a broken connection. */
export function checked<T>(schema: z.ZodType<T>, value: unknown, method: string, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new RpcTransportError(`Invalid ${label} payload (${method})`);
  return result.data;
}

/** The environment for a provider child: no rex-pack variables, and this Node on PATH for npm shims. */
export function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("REX_PACK_")) delete env[key];
  env.PATH = [env.PATH, dirname(process.execPath)].filter(Boolean).join(delimiter);
  return env;
}

export function allowsClaudeReportWrite(jobDir: string, tool: string, target: unknown): target is string {
  return (tool === "Write" || tool === "Edit") && isCanonicalReportPath(jobDir, target);
}

export function isCanonicalReportPath(jobDir: string, target: unknown): target is string {
  if (typeof target !== "string" || !isAbsolute(target) || target !== join(jobDir, "result.md")) return false;
  try {
    const parent = dirname(target);
    // SAFETY: equality with the lexical parent rejects symlinks in any component of the job path.
    if (realpathSync(parent) !== parent || realpathSync(jobDir) !== parent) return false;
    const entry = lstatSync(target, { throwIfNoEntry: false });
    return entry === undefined || (entry.isFile() && entry.nlink === 1);
  } catch {
    return false;
  }
}

export function logReportWrite(jobDir: string, target: string): boolean {
  const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = constants;
  try {
    const fd = openSync(join(jobDir, "approvals.log"), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try {
      const entry = fstatSync(fd);
      if (!entry.isFile() || entry.nlink !== 1) return false;
      appendFileSync(fd, `${new Date().toISOString()} approved write ${JSON.stringify(target)} by:policy\n`);
      return true;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

const AGY_PROJECT_DIRS = [".agents", ".agent", "_agents", "_agent"] as const;
const AGY_PROJECT_CODE = [
  "hooks.json",
  "mcp_config.json",
  "plugins",
  "plugins.json",
  "agents",
  "agents.json",
  "settings.json",
] as const;

const statOf = (path: string) => statSync(path, { throwIfNoEntry: false });

function gitdirTarget(dir: string, dotGitPath: string, dotGit: Stats): string | undefined {
  if (!dotGit.isFile() || dotGit.size > 64 * 1024) return undefined;
  const target = /^gitdir:\s*(.+)$/.exec(readFileSync(dotGitPath, "utf8").trim())?.[1]?.trim();
  return target ? resolve(dir, target) : undefined;
}

// SAFETY: like git, follows .git and gitdir: symlinks; "error" (or a dangling link's throw) blocks.
function agyCheckoutRoot(workdir: string): string | null | "error" {
  for (let dir = workdir; ; dir = dirname(dir)) {
    const dotGitPath = join(dir, ".git");
    if (lstatSync(dotGitPath, { throwIfNoEntry: false })) {
      const dotGit = statSync(dotGitPath);
      const gitDir = dotGit.isDirectory() ? dotGitPath : gitdirTarget(dir, dotGitPath, dotGit);
      return gitDir && statOf(gitDir)?.isDirectory() && statOf(join(gitDir, "HEAD"))?.isFile() ? dir : "error";
    }
    if (dir === dirname(dir)) return null;
  }
}

/**
 * SAFETY: agy acp executes workspace hooks, plugins, custom agents, MCP servers, and customization
 * redirects up to the checkout's .git root (or only workdir outside git), with no CLI switch to
 * disable them. Fails closed on I/O errors or any .git entry whose checkout cannot be validated.
 */
export function hasAgyProjectConfig(workdir: string): boolean {
  try {
    const checkout = agyCheckoutRoot(workdir);
    if (checkout === "error") return true;
    const root = checkout ?? workdir;
    for (let layer = workdir; ; layer = dirname(layer)) {
      if (lstatSync(join(layer, ".gemini", "config.json"), { throwIfNoEntry: false })) return true;
      for (const dotDir of AGY_PROJECT_DIRS) {
        const base = join(layer, dotDir);
        if (AGY_PROJECT_CODE.some((name) => lstatSync(join(base, name), { throwIfNoEntry: false }))) return true;
      }
      if (layer === root || layer === dirname(layer)) return false;
    }
  } catch {
    return true;
  }
}
