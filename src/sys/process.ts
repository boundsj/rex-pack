import { type ChildProcess, execFileSync, type SpawnSyncReturns, spawn, spawnSync } from "node:child_process";
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

export type ProcessIdentity = { pid: number; startedAt: string };
export type GroupIdentity = ProcessIdentity & { pgid: number };
export type HostLiveness = "alive" | "dead" | "unknown";

const ignore = (): void => undefined;
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;

const UTC_TAG = " UTC";

/** `process.kill`, false when there is no such process (ESRCH). Other errors throw. */
export function signalProcess(target: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(target, sig);
    return true;
  } catch (error) {
    if (errno(error) === "ESRCH") return false;
    throw error;
  }
}

// INVARIANT: pgid and start time of pid, null if no such process; throws if it exists but can't be checked.
// `lstart` is read in UTC and tagged with UTC_TAG; utc = false reads the system zone untagged, as old records did.
export function processInfo(pid: number, utc = true): { pgid: number; startedAt: string } | null {
  if (!signalProcess(pid, 0)) return null;
  let line: string;
  try {
    const env = utc ? { LC_ALL: "C", TZ: "UTC" } : { LC_ALL: "C" };
    const args = ["-p", String(pid), "-o", "pgid=", "-o", "lstart="];
    line = execFileSync("/bin/ps", args, { encoding: "utf8", env, timeout: 1000, stdio: ["ignore", "pipe", "ignore"] });
  } catch (error) {
    if (!signalProcess(pid, 0)) return null;
    throw error;
  }
  const match = /^(\d+)\s+(.+)$/.exec(line.trim());
  if (!match?.[1] || !match[2]) throw new Error(`cannot verify process ${pid}`);
  return { pgid: Number(match[1]), startedAt: utc ? match[2].trim() + UTC_TAG : match[2].trim() };
}

const normal = (s: string) => s.trim().replace(/\s+/g, " ");

// INVARIANT: "dead" needs proof (no such PID, or a start time differing from a UTC-tagged record). An untagged
// legacy record matching neither the UTC nor the local reading, or anything uncheckable, is "unknown".
export function verifyIdentity(identity: ProcessIdentity): { liveness: HostLiveness; pgid?: number } {
  try {
    const live = processInfo(identity.pid);
    if (!live) return { liveness: "dead" };
    const recorded = normal(identity.startedAt);
    const now = normal(live.startedAt);
    if (recorded.endsWith(UTC_TAG)) return { liveness: now === recorded ? "alive" : "dead", pgid: live.pgid };
    if (now.slice(0, -UTC_TAG.length) === recorded) return { liveness: "alive", pgid: live.pgid };
    const local = processInfo(identity.pid, false);
    if (!local) return { liveness: "dead" };
    return normal(local.startedAt) === recorded ? { liveness: "alive", pgid: local.pgid } : { liveness: "unknown" };
  } catch {
    return { liveness: "unknown" };
  }
}

// SAFETY: signals only a group whose live leader matches the saved identity; an owner may instead wait for its
// orphaned group to go away. Resolves true once the group is gone.
export async function reapGroup(identity: GroupIdentity, waitMs = 2000, owned = false, exited?: () => boolean) {
  const { pid, pgid, startedAt } = identity;
  if (pid !== pgid || pgid <= 1 || pid === process.pid) return false;
  const gone = () => !signalProcess(-pgid, 0);
  const matches = () => {
    if (exited?.()) return false;
    const verified = verifyIdentity({ pid, startedAt });
    return verified.liveness === "alive" && verified.pgid === pgid;
  };
  try {
    if (gone()) return true;
    if (!matches()) return owned ? await groupGone(pgid, waitMs) : gone();
    signalProcess(-pgid, "SIGTERM");
    if (await groupGone(pgid, waitMs)) return true;
    if (!matches()) return gone();
    signalProcess(-pgid, "SIGKILL");
    return await groupGone(pgid, waitMs);
  } catch {
    return false;
  }
}

async function groupGone(pgid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  // macOS reports EPERM for a group whose members are all zombies; keep polling until ESRCH.
  const present = () => {
    try {
      return signalProcess(-pgid, 0);
    } catch (error) {
      if (errno(error) === "EPERM") return true;
      throw error;
    }
  };
  while (present()) {
    if (Date.now() >= deadline) return false;
    await sleep(25);
  }
  return true;
}

type TableRow = GroupIdentity & { ppid: number };

/** Every live process, with the start time `processInfo` records; throws when the table can't be read. */
function processTable(): TableRow[] {
  const env = { LC_ALL: "C", TZ: "UTC" };
  const args = ["-axo", "pid=,ppid=,pgid=,stat=,lstart="];
  const text = execFileSync("/bin/ps", args, {
    encoding: "utf8",
    env,
    timeout: 500,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return text.split("\n").flatMap((line) => {
    const [, pid, ppid, pgid, state, started] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line) ?? [];
    if (!started || state?.startsWith("Z")) return [];
    return [{ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), startedAt: started.trim() + UTC_TAG }];
  });
}

/** The live processes below `pid`, in any group. Read it while `pid` lives: its exit cuts their link to it. */
export function descendants(pid: number): GroupIdentity[] {
  const table = processTable();
  const found = new Map<number, GroupIdentity>();
  for (let parents = new Set([pid]); parents.size > 0; ) {
    const children = table.filter((row) => parents.has(row.ppid) && !found.has(row.pid));
    for (const { ppid: _, ...row } of children) found.set(row.pid, row);
    parents = new Set(children.map((row) => row.pid));
  }
  return [...found.values()];
}

// SAFETY: kills only processes whose PID and start time still match, with the group each one leads. True once all
// are gone; false when one outlives `waitMs` or the process table can't show that it is gone.
export async function killProcesses(targets: readonly ProcessIdentity[], waitMs: number): Promise<boolean> {
  if (targets.length === 0) return true;
  const deadline = Date.now() + waitMs;
  const remaining = () => {
    try {
      return processTable().filter((row) => targets.some((t) => t.pid === row.pid && t.startedAt === row.startedAt));
    } catch {
      return null;
    }
  };
  for (let left = remaining(); left === null || left.length > 0; left = remaining()) {
    for (const { pid, pgid } of left ?? []) killQuietly(pid === pgid ? -pgid : pid);
    if (Date.now() >= deadline) return false;
    await sleep(25);
  }
  return true;
}

function killQuietly(target: number): void {
  try {
    signalProcess(target, "SIGKILL");
  } catch {
    return;
  }
}

export async function within<T>(work: () => Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([Promise.resolve().then(work), late]);
  } finally {
    clearTimeout(timer);
  }
}

// PROTOCOL: a command under a `/bin/sh` supervisor that stays group leader until reaped, so the pgid can't be
// recycled while leftover helpers run. fd 0 = control pipe the supervisor blocks on, fd 3 = the command's stdin
// (closed at once unless `pipeStdin`), fd 4 = the supervisor writes the command's exit code there.
export interface SupervisedChild {
  child: ChildProcess;
  stdin: Writable | null;
  stdout: Readable;
  stderr: Readable;
  ended: Promise<number | null>;
  /** Settles once the command has ended and stdout has ended or had DRAIN_GRACE_MS to. */
  drained: Promise<void>;
  reap(): Promise<void>;
}

// SAFETY: the TERM trap keeps the verified leader alive (a signal-interrupted `read` loops) until
// reapGroup escalates to SIGKILL; EOF on the control pipe (parent gone) ends it.
const SUPERVISOR_SCRIPT = `trap ':' TERM INT
"$@" <&3 3<&- 4>&-
code=$?; printf '%s\\n' "$code" >&4; exec 4>&-
while true; do read _ && continue; rc=$?; [ "$rc" -le 128 ] && break; done
exit "$code"`;

const DRAIN_GRACE_MS = 150;

type SpawnOptions = { cwd: string; env: NodeJS.ProcessEnv };

export function spawnSupervised(command: string, args: string[], opts: SpawnOptions & { pipeStdin: boolean }) {
  const stdio = Array<"pipe">(5).fill("pipe");
  const { cwd, env } = opts;
  const child = spawn("/bin/sh", ["-c", SUPERVISOR_SCRIPT, "_", command, ...args], { cwd, env, detached: true, stdio });
  const pid = child.pid;
  let exited = false;
  let identity: GroupIdentity | null = null;
  try {
    const info = pid === undefined ? null : processInfo(pid);
    identity = info && pid !== undefined ? { pid, ...info } : null;
  } catch {
    identity = null;
  }
  const control = child.stdio[4] as Readable | null | undefined;
  const ended = new Promise<number | null>((done) => {
    let buffer = "";
    control?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      const parsed = newline >= 0 ? Number(buffer.slice(0, newline)) : Number.NaN;
      if (newline >= 0) done(Number.isInteger(parsed) ? parsed : null);
    });
    control?.on("error", ignore);
    const exit = (status: number | null) => {
      exited = true;
      done(status);
    };
    child.on("error", () => exit(null));
    child.on("exit", exit);
  });
  let reaping: Promise<void> | undefined;
  const reapOnce = async (): Promise<void> => {
    try {
      const killed = identity ? await reapGroup(identity, 200, true, () => exited).catch(() => false) : false;
      if (!killed && pid !== undefined && !exited) signalProcess(-pid, "SIGKILL");
    } catch {
      return;
    } finally {
      child.stdin?.destroy();
      control?.destroy();
    }
  };
  const reap = () => {
    reaping ??= reapOnce();
    return reaping;
  };
  const drainStdout = (done: () => void) => {
    const timer = setTimeout(done, DRAIN_GRACE_MS);
    child.stdout?.once("end", () => {
      clearTimeout(timer);
      done();
    });
  };
  const drained = ended.then(() => new Promise<void>(drainStdout));
  void drained.then(reap);
  const stdin = (child.stdio[3] as Writable | null | undefined) ?? null;
  stdin?.on("error", ignore);
  if (!opts.pipeStdin) stdin?.end();
  const [stdout, stderr] = [child.stdout as Readable, child.stderr as Readable];
  const sup: SupervisedChild = { child, stdin: opts.pipeStdin ? stdin : null, stdout, stderr, ended, drained, reap };
  return sup;
}

/** Output kept per stream: the first `cap` characters, the last `cap` bytes, or stop the run past `cap` bytes. */
type OutputLimit = { cap: number; keep: "head" | "tail" | "stop" };
type RunOptions = SpawnOptions & { timeoutMs: number; signal?: AbortSignal | undefined; output: OutputLimit };
type Flag = "timedOut" | "aborted" | "overflowed";
type RunOutput = Record<"stdout" | "stderr", string>;
type SupervisedRun = Record<Flag, boolean> & RunOutput & { code: number | null; spawnError: unknown };

function collector({ cap, keep }: OutputLimit) {
  const chunks: Buffer[] = [];
  let size = 0;
  let kept = 0;
  const push = (chunk: Buffer) => {
    size += chunk.length;
    if (keep === "tail") {
      if (cap > 0) {
        chunks.push(chunk);
        while (size > cap && chunks.length > 1) size -= (chunks.shift() as Buffer).length;
      }
    } else if (keep === "head") {
      const rem = cap - kept;
      if (rem > 0) {
        const slice = chunk.length > rem ? chunk.subarray(0, rem) : chunk;
        chunks.push(slice);
        kept += slice.length;
      }
    } else if (size <= cap) {
      chunks.push(chunk);
    }
    return keep !== "stop" || size <= cap;
  };
  return {
    push,
    text: () => {
      if (chunks.length === 0 || (keep === "tail" && cap <= 0)) return "";
      const buf = Buffer.concat(chunks);
      return (keep === "tail" ? buf.subarray(-cap) : buf).toString("utf8");
    },
  };
}

// SAFETY: a timeout, abort, or overflow kills the whole group; after the command exits, a helper holding its
// pipes is reaped after a short drain, so an inherited pipe can't hold the call past its deadline.
export function runSupervised(command: string, args: string[], opts: RunOptions): Promise<SupervisedRun> {
  const flags = { timedOut: false, aborted: false, overflowed: false };
  const run: SupervisedRun = { code: null, stdout: "", stderr: "", spawnError: null, ...flags };
  return new Promise((done) => {
    if (opts.signal?.aborted) return done({ ...run, aborted: true });
    let sup: SupervisedChild;
    try {
      sup = spawnSupervised(command, args, { cwd: opts.cwd, env: opts.env, pipeStdin: false });
    } catch (error) {
      return done({ ...run, spawnError: error });
    }
    const streams = [sup.stdout, sup.stderr];
    const sinks = [collector(opts.output), collector(opts.output)];
    let finished = false;
    let drain: NodeJS.Timeout | undefined;
    const finish = (flag?: Flag): void => {
      if (finished) return;
      finished = true;
      if (flag) run[flag] = true;
      clearTimeout(timer);
      clearTimeout(drain);
      opts.signal?.removeEventListener("abort", onAbort);
      // Keep draining until the group is gone so the supervisor never blocks on a full pipe or SIGPIPE.
      for (const stream of streams) stream.removeAllListeners("data").resume();
      const settle = () => {
        for (const stream of streams) stream.destroy();
        done({ ...run, stdout: sinks[0]?.text() ?? "", stderr: sinks[1]?.text() ?? "" });
      };
      void sup.reap().catch(ignore).finally(settle);
    };
    const onAbort = () => finish("aborted");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => finish("timedOut"), Math.max(1, opts.timeoutMs));
    sup.child.on("error", (error) => {
      run.spawnError = error;
      finish();
    });
    let streamsEnded = 0;
    let commandDone = false;
    streams.forEach((stream, i) => {
      stream.on("data", (chunk: Buffer) => sinks[i]?.push(chunk) || finish("overflowed"));
      stream.on("error", ignore);
      stream.on("end", () => ++streamsEnded === 2 && commandDone && finish());
    });
    void sup.ended.then((status) => {
      run.code = status;
      commandDone = true;
      if (streamsEnded === 2) finish();
      else drain = setTimeout(finish, DRAIN_GRACE_MS);
    });
  });
}

/** PATH's folders: the platform default when PATH is absent, none when it is empty; an empty entry is the cwd. */
export function searchPath(path = process.env.PATH): string[] {
  if (path === undefined) return process.platform === "win32" ? [] : ["/usr/bin", "/bin"];
  return path === "" ? [] : path.split(delimiter);
}

export function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The executable `command` names: a path relative to `cwd`, or the first match in `dirs` (each resolved from `cwd`). */
export function resolveCommand(command: string, cwd = process.cwd(), dirs = searchPath()): string | undefined {
  const candidates = command.includes("/") ? [resolve(cwd, command)] : dirs.map((dir) => resolve(cwd, dir, command));
  return candidates.find(isExecutableFile);
}

const SHIM_PATH = /\/(?:mise|rtx|asdf|\.asdf)\/shims\/|\/mise\/command-wrappers\//;
const SHIM_DIR = /(?:^|\/)(?:mise|rtx|asdf|\.asdf)\/shims\/?$/;

export const isShimPath = (path: string): boolean => SHIM_PATH.test(path);

function isShimLike(path: string): boolean {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    real = path;
  }
  return isShimPath(path) || isShimPath(real) || /\/(?:mise|rtx)$/.test(real);
}

// SAFETY: finds `bin` on PATH without running anything, skipping version-manager shims (by PATH spelling and
// resolved file) so a lazy shim never runs. A command with a slash is used as given.
export function resolveNonShimCommand(bin: string, pathEnv: string | undefined) {
  if (bin.includes("/")) return isShimLike(bin) ? { path: null, shimOnly: true } : { path: bin, shimOnly: false };
  let shimOnly = false;
  for (const dir of (pathEnv ?? "").split(delimiter)) {
    const candidate = join(dir, bin);
    if (dir === "" || !isExecutableFile(candidate)) continue;
    if (!SHIM_DIR.test(dir) && !isShimLike(candidate)) return { path: candidate, shimOnly: false };
    shimOnly = true;
  }
  return { path: null, shimOnly };
}

/** Variables that point git at a repository other than the one holding `dir` (git's `--local-env-vars` plus discovery limits). */
const GIT_LOCATION_ENV = (
  "ALTERNATE_OBJECT_DIRECTORIES CONFIG CONFIG_PARAMETERS CONFIG_COUNT OBJECT_DIRECTORY DIR WORK_TREE IMPLICIT_WORK_TREE " +
  "GRAFT_FILE INDEX_FILE NO_REPLACE_OBJECTS REPLACE_REF_BASE PREFIX SHALLOW_FILE COMMON_DIR CEILING_DIRECTORIES " +
  "DISCOVERY_ACROSS_FILESYSTEM"
).split(" ");

/** `env` for a git that sees only the repository it is pointed at, in the C locale, never prompting. */
export function cleanGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" };
  for (const name of GIT_LOCATION_ENV) delete clean[`GIT_${name}`];
  return clean;
}

/** `git -C dir rev-parse ...args` for the repository holding `dir` only, in the C locale, bounded to 5s. */
export function gitRevParse(dir: string, args: string[]): SpawnSyncReturns<string> {
  const env = cleanGitEnv();
  const stdio: ("ignore" | "pipe")[] = ["ignore", "pipe", "pipe"];
  return spawnSync("git", ["-C", dir, "rev-parse", ...args], { encoding: "utf8", env, stdio, timeout: 5_000 });
}

export type GitRoots = { checkout: string; main: string | null };
const entry = (path: string) => lstatSync(path, { throwIfNoEntry: false });
/** A small git metadata file (.git, gitdir, commondir), never one behind a symlink. */
const gitFile = (path: string) => {
  const stat = entry(path);
  return stat?.isFile() && stat.size <= 64 * 1024 ? readFileSync(path, "utf8").trim() : undefined;
};
const gitdirPointer = (dotGit: string) => {
  const target = /^gitdir:\s*(.+)$/.exec(gitFile(dotGit) ?? "")?.[1]?.trim();
  return target ? resolve(dirname(dotGit), target) : undefined;
};

/**
 * SAFETY: the checkout holding dir, and the main repository's root when it is a linked worktree, read
 * from git's files without running git. Every link between worktree and main repository must point
 * back the other way, so a forged .git pointer gives no main root.
 */
export function gitRepoRoot(dir: string): GitRoots | null {
  try {
    let checkout = dir;
    // A .git folder without HEAD isn't a repository; keep looking above it.
    for (let dotGit = entry(join(checkout, ".git")); ; dotGit = entry(join(checkout, ".git"))) {
      if (dotGit && (!dotGit.isDirectory() || entry(join(checkout, ".git", "HEAD")))) break;
      if (checkout === dirname(checkout)) return null;
      checkout = dirname(checkout);
    }
    const dotGit = join(checkout, ".git");
    if (lstatSync(dotGit).isDirectory()) return { checkout, main: checkout };
    const unlinked = { checkout, main: null };
    const gitDir = gitdirPointer(dotGit);
    const realGitDir = gitDir && entry(gitDir)?.isDirectory() ? realpathSync(gitDir) : "";
    if (!gitDir || basename(dirname(realGitDir)) !== "worktrees") return unlinked;
    const commonDir = dirname(dirname(realGitDir));
    const [registered, common] = [gitFile(join(realGitDir, "gitdir")), gitFile(join(realGitDir, "commondir"))];
    const back = registered && resolve(realGitDir, registered);
    if (!back || !common || basename(back) !== ".git" || realpathSync(dirname(back)) !== realpathSync(checkout)) {
      return unlinked;
    }
    if (realpathSync(resolve(realGitDir, common)) !== commonDir) return unlinked;
    // The main checkout must own that common folder, through its .git folder or a gitdir pointer.
    const main = dirname(dirname(dirname(gitDir)));
    const mainGitDir = entry(join(main, ".git"))?.isDirectory()
      ? join(main, ".git")
      : gitdirPointer(join(main, ".git"));
    return { checkout, main: mainGitDir && realpathSync(mainGitDir) === commonDir ? main : null };
  } catch {
    return null;
  }
}

/** The checked-out branch, else the short HEAD commit, else null (outside git, unborn HEAD, no git). */
export function gitBranch(workdir: string): string | null {
  const git = (...args: string[]) => {
    try {
      const stdio: ("ignore" | "pipe")[] = ["ignore", "pipe", "ignore"];
      return execFileSync("git", ["-C", workdir, ...args], { encoding: "utf8", timeout: 500, stdio }).trim();
    } catch {
      return "";
    }
  };
  return git("symbolic-ref", "--short", "HEAD") || git("rev-parse", "--short", "HEAD") || null;
}
