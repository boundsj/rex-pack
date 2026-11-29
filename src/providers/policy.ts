import { appendFileSync, closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

export function allowsClaudeReportWrite(jobDir: string, tool: string, target: unknown): target is string {
  return (tool === "Write" || tool === "Edit") && isCanonicalReportPath(jobDir, target);
}

export function isCanonicalReportPath(jobDir: string, target: unknown): target is string {
  if (typeof target !== "string" || !isAbsolute(target) || target !== join(jobDir, "result.md")) return false;
  try {
    const parent = dirname(target);
    // Equality with the lexical parent rejects symlinks in any component of the job path.
    if (realpathSync(parent) !== parent || realpathSync(jobDir) !== parent) return false;
    const entry = lstatSync(target, { throwIfNoEntry: false });
    return entry === undefined || (entry.isFile() && entry.nlink === 1);
  } catch {
    return false;
  }
}

export function logReportWrite(jobDir: string, target: string): boolean {
  try {
    const fd = openSync(join(jobDir, "approvals.log"),
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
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
