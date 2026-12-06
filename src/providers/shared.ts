import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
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
