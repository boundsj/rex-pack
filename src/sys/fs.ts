import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const UNSUPPORTED_DIRECTORY_SYNC = ["EINVAL", "EBADF", "ENOTSUP", "EOPNOTSUPP", "EISDIR"];

const code = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "";

/** fsync a folder so a rename or link inside it is durable. Systems that can't sync folders are skipped. */
export function syncDirectory(dir: string): void {
  let fd: number;
  try {
    fd = openSync(dir, constants.O_RDONLY);
  } catch (error) {
    // EACCES, EIO, and the like mean the record may not be durable: say so before anything relies on it.
    if (UNSUPPORTED_DIRECTORY_SYNC.includes(code(error))) return;
    throw error;
  }
  try {
    fsyncSync(fd);
  } catch (error) {
    if (!UNSUPPORTED_DIRECTORY_SYNC.includes(code(error))) throw error;
  } finally {
    closeSync(fd);
  }
}

/** Create `path` with `data` and fsync it. Fails with EEXIST when it already exists; never syncs the folder. */
export function writeFileExclusive(path: string, data: string | Uint8Array, mode = 0o600): void {
  const fd = openSync(path, "wx", mode);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Replace `path` with `data` atomically and durably: temp file, fsync, rename, folder fsync. */
export function writeFileAtomic(path: string, data: string, mode = 0o600): void {
  const dir = dirname(path);
  const temporary = join(dir, `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    writeFileExclusive(temporary, data, mode);
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  syncDirectory(dir);
}

export function inside(parent: string, path: string): boolean {
  const rel = relative(parent, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function realOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** `path` resolved, following symlinks through its deepest existing ancestor. */
export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  const real = realOrNull(absolute);
  if (real !== null) return real;
  const parent = dirname(absolute);
  return parent === absolute ? absolute : join(canonicalPath(parent), basename(absolute));
}

/** `~` and `~/x` only; `~user` is left as is. */
export function expandHome(path: string, home = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
