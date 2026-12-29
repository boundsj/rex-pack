import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { inside } from "./fs.ts";
import { LOCK_REGISTRY_FILE, type LockRelease, takeLock, tryTakeLockSync } from "./locks.ts";

export const REXLING_LABEL = "dev.bounds.rex-pack.rexling";
export const entry = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const uid = process.getuid?.();

function absolute(path: string) {
  if (!isAbsolute(path) || /\p{Cc}/u.test(path) || path.split("/").some((s) => s === "." || s === ".."))
    throw new Error("Expected an absolute Rexling path without controls or dot segments.");
  // macOS exposes system aliases for /tmp and /var. Reject all links below those roots.
  return resolve(process.platform === "darwin" ? path.replace(/^\/(tmp|var)(?=\/|$)/, "/private/$1") : path);
}

function checkParents(path: string) {
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    const st = entry(dir);
    if (!st) continue;
    const stickyRoot = st.uid === 0 && (st.mode & 0o1000) !== 0;
    if (!st.isDirectory() || (st.uid !== 0 && st.uid !== uid) || (!stickyRoot && st.mode & 0o022))
      throw new Error("Unsafe Rexling parent directory.");
  }
}

export function privateEntry(path: string, kind: "file" | "directory" | "socket" = "file") {
  const st = entry(path);
  if (!st) return undefined;
  const valid = kind === "directory" ? st.isDirectory() : kind === "socket" ? st.isSocket() : st.isFile();
  const mode = kind === "directory" ? 0o700 : 0o600;
  if (!valid || st.uid !== uid || (st.mode & 0o7777) !== mode || (kind !== "directory" && st.nlink !== 1))
    throw new Error(`Expected an owned private ${kind} (0${mode.toString(8)}) without links.`);
  return st;
}

export function readPrivate(path: string) {
  const stat = privateEntry(path);
  if (!stat) return null;
  if (stat.size > 1_048_576) throw new Error("Oversized Rexling file.");
  return readFileSync(path, "utf8");
}

export function registryPaths(env: NodeJS.ProcessEnv = process.env) {
  const home = absolute(env.HOME || homedir());
  const runtime = join(home, ".rexling/companion");
  checkParents(runtime);
  const userHome = entry(home);
  if (!userHome?.isDirectory() || userHome.uid !== uid) throw new Error("Expected an owned home directory.");
  privateEntry(runtime, "directory");
  const installation = join(runtime, "installation.json");
  const locks = join(runtime, LOCK_REGISTRY_FILE);
  privateEntry(installation);
  privateEntry(locks);
  return { home, runtime, installation, locks };
}
export type RegistryPaths = ReturnType<typeof registryPaths>;

export function rexlingPaths(env: NodeJS.ProcessEnv = process.env) {
  const registry = registryPaths(env);
  const { home, runtime } = registry;
  const base = absolute(env.REX_PACK_STATE_DIR || join(env.XDG_STATE_HOME || join(home, ".local/state"), "rex-pack"));
  const state = join(base, "rexling");
  const login = join(home, "Library/LaunchAgents", `${REXLING_LABEL}.plist`);
  if (inside(state, home) || inside(state, runtime) || inside(runtime, state) || inside(state, login))
    throw new Error("Overlapping Rexling directories.");
  for (const path of [home, runtime, state, login]) {
    if (Buffer.byteLength(path) >= 1024) throw new Error("Rexling path too long.");
    checkParents(path);
  }
  privateEntry(state, "directory");
  const socket = (name: string) => {
    const path = join(runtime, name);
    if (Buffer.byteLength(path) >= 104) throw new Error("Rexling socket path must be under 104 bytes.");
    privateEntry(path, "socket");
    return path;
  };
  const paths = {
    ...registry,
    base,
    state,
    login,
    transient: join(runtime, `${REXLING_LABEL}.plist`),
    marker: join(state, ".rexling-history"),
    lease: join(runtime, "running"),
    reader: socket("reader.sock"),
    worker: socket("worker.sock"),
    health: socket("health.sock"),
  };
  for (const file of [login, paths.transient, paths.marker, paths.lease]) privateEntry(file);
  return paths;
}

export type RexlingPaths = ReturnType<typeof rexlingPaths>;

export function ensurePrivateDirectory(dir: string) {
  checkParents(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!privateEntry(dir, "directory") || realpathSync(dir) !== dir) throw new Error("Unsafe Rexling directory.");
}

export async function withLifecycleLock<T>(paths: RegistryPaths, work: () => Promise<T>) {
  ensurePrivateDirectory(paths.runtime);
  const release = await takeLock(join(paths.runtime, "lifecycle"), { staleMs: 0, timeoutMs: 10_000 });
  try {
    return await work();
  } finally {
    release();
  }
}

export function takeSingleton(paths: RexlingPaths) {
  const release = tryTakeLockSync(join(paths.runtime, "coordinator"), { staleMs: 0 });
  if (!release) throw new Error("Rexling is already running or changing state.");
  return release;
}

export function waitForSingleton(paths: RexlingPaths) {
  return takeLock(join(paths.runtime, "coordinator"), { staleMs: 0, timeoutMs: 5000 });
}

export async function probeSocket(path: string, health = false): Promise<string | null> {
  if (!privateEntry(path, "socket")) return null;
  return new Promise((done, fail) => {
    const socket = createConnection(path);
    const timer = setTimeout(() => socket.destroy(new Error("Rexling health check timed out.")), 750);
    let data = "";
    socket.on("close", () => clearTimeout(timer));
    socket.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ECONNREFUSED" || err.code === "ENOENT") done(null);
      else fail(err);
    });
    socket.on("connect", () => {
      if (!health) {
        done("live");
        socket.destroy();
      }
    });
    socket.on("data", (chunk) => {
      data += chunk;
      if (data.length > 128) socket.destroy(new Error("Invalid Rexling health response."));
    });
    socket.on("end", () => {
      if (/^\d+\.\d+\.\d+[-+.\w]*$/.test(data)) done(data);
      else {
        try {
          // A concurrent stop can unlink the listener before this probe is accepted.
          if (!data && !entry(path)) done(null);
          else fail(new Error("Invalid Rexling health response."));
        } catch (error) {
          fail(error);
        }
      }
    });
  });
}

export async function cleanStaleSockets(paths: RexlingPaths, lock: LockRelease) {
  for (const path of [paths.health, paths.reader, paths.worker]) {
    const before = privateEntry(path, "socket");
    if (!before) continue;
    if ((await probeSocket(path)) !== null) throw new Error("A Rexling socket is still active.");
    const after = privateEntry(path, "socket");
    if (!after) continue;
    if (before.dev !== after.dev || before.ino !== after.ino || !lock.held())
      throw new Error("Rexling socket changed while checking ownership.");
    unlinkSync(path);
  }
}

export interface LaunchSpec {
  nodePath: string;
  cliPath: string;
}

const launchArgs = (spec: LaunchSpec) => [spec.nodePath, spec.cliPath, "rexling", "start", "--foreground"];

export function launchPlist(paths: RexlingPaths, spec: LaunchSpec) {
  const string = (s: string) => {
    if (/\p{Cc}/u.test(s)) throw new Error("Invalid launch path.");
    return `<string>${s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</string>`;
  };
  const args = launchArgs(spec);
  const env = {
    HOME: paths.home,
    PATH: [dirname(spec.nodePath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    REX_PACK_STATE_DIR: paths.base,
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key>${string(REXLING_LABEL)}
<key>ProgramArguments</key><array>${args.map(string).join("")}</array>
<key>WorkingDirectory</key>${string(paths.home)}
<key>EnvironmentVariables</key><dict>
${Object.entries(env)
  .map(([k, v]) => `<key>${k}</key>${string(v)}`)
  .join("\n")}
</dict>
<key>RunAtLoad</key><true/>
<key>Umask</key><integer>63</integer>
</dict></plist>
`;
}

export type Launchctl = (args: string[]) => { code: number | null; stdout: string };

export const gui = `gui/${uid}`;
export const target = `${gui}/${REXLING_LABEL}`;

function matchesJob(paths: RexlingPaths, file: string, spec: LaunchSpec) {
  const stat = privateEntry(file);
  if (!stat || stat.size > 1_048_576) return false;
  if (process.platform !== "darwin") return readPrivate(file) === launchPlist(paths, spec);
  const result = spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", file], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin" },
    timeout: 3000,
    maxBuffer: 1_048_576,
  });
  if (result.status !== 0) return false;
  try {
    const job = JSON.parse(result.stdout);
    return (
      job.Label === REXLING_LABEL &&
      (job.Program === undefined || job.Program === spec.nodePath) &&
      JSON.stringify(job.ProgramArguments) === JSON.stringify(launchArgs(spec))
    );
  } catch {
    return false;
  }
}

export function ownedPlist(paths: RexlingPaths, spec: LaunchSpec | null) {
  const found = [paths.login, paths.transient].filter((path) => privateEntry(path));
  const file = found[0];
  if (!file) return null;
  if (!spec || found.length !== 1 || !matchesJob(paths, file, spec))
    throw new Error("Unrecognized Rexling startup file. Inspect it before continuing.");
  return file;
}

export function loadedJob(run: Launchctl, plist: string | null) {
  const result = run(["print", target]);
  if (result.code === 113 || result.code === 125) return false;
  if (result.code !== 0) throw new Error("Could not inspect the Rexling launchd job.");
  if (!plist || /^\s*path = (.+)$/m.exec(result.stdout)?.[1]?.trim() !== plist)
    throw new Error("The launchd job belongs to another installation.");
  return true;
}

export const launchctl: Launchctl = (args) => {
  const { status, stdout } = spawnSync("/bin/launchctl", args, {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    timeout: 3000,
    maxBuffer: 4_194_304,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return { code: status, stdout: stdout ?? "" };
};
