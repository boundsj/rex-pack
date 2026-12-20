import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { renderLauncher } from "./install-cli.ts";
import { canonicalPath, isFile } from "./sys/fs.ts";
import { MIN_NODE, supportsNode } from "./sys/node-version.ts";
import { cleanGitEnv, gitRepoRoot, isExecutableFile, resolveCommand, searchPath } from "./sys/process.ts";

export const ROOT = resolve(import.meta.dirname, "..");
export const CLI = join(ROOT, "dist/cli.js");
export const UPDATE = "rex-pack update --only rex-pack --yes";
export const SKILL = join(ROOT, "skills/rex-pack");
const entry = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const home = (env: NodeJS.ProcessEnv) => env.HOME || homedir();

export function skillLinks(env: NodeJS.ProcessEnv, install = false, dryRun = false) {
  const available = isFile(join(SKILL, "SKILL.md"));
  if (install && !available) throw new Error("Missing bundled skills/rex-pack/SKILL.md. Reinstall rex-pack.");
  return [".agents", ".claude"].map((dir) => {
    const path = join(home(env), dir, "skills/rex-pack");
    try {
      const stat = entry(path);
      if (stat?.isSymbolicLink() && available && canonicalPath(path) === SKILL) return { path, status: "linked" };
      if (stat)
        return { path, status: "conflict", fix: "Inspect and move the existing skill before rex-pack install-skill." };
      if (!install) return { path, status: "missing", fix: "rex-pack install-skill" };
      if (dryRun) return { path, status: "would-link" };
      mkdirSync(dirname(path), { recursive: true });
      symlinkSync(SKILL, path, "dir");
      return { path, status: "created" };
    } catch {
      return { path, status: "error", fix: "Check permissions and retry rex-pack install-skill." };
    }
  });
}

export interface PathCheck {
  path: string;
  status: string;
  fix?: string;
}
export type ServiceCheck = (env: NodeJS.ProcessEnv, node: string, apply: boolean) => PathCheck;

export function packageVersion() {
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  if (
    manifest.name !== "rex-pack" ||
    typeof manifest.version !== "string" ||
    manifest.bin?.["rex-pack"] !== "dist/cli.js"
  )
    throw new Error("Unrecognized rex-pack package.");
  return manifest.version as string;
}

// Only the generated body changed when the major-version check became a full version check.
function legacyLauncher(current: string) {
  const offset = current.indexOf(`\nMIN_NODE=${MIN_NODE}\n`);
  return (
    current.slice(0, offset) +
    current
      .slice(offset)
      .replace(`MIN_NODE=${MIN_NODE}`, "MIN_NODE_MAJOR=26")
      .replaceAll("$MIN_NODE", "$MIN_NODE_MAJOR")
      .replace("  # Reject legacy interpreters here. The CLI checks the full version on both paths.\n", "")
      .replace(`-ge "${MIN_NODE.split(".")[0]}"`, '-ge "$MIN_NODE_MAJOR"')
  );
}

function readLauncher(path: string) {
  const stat = entry(path);
  if (!stat?.isFile() || stat.size > 16384 || stat.nlink !== 1) return;
  const script = readFileSync(path, "utf8");
  const pin = /^PINNED_NODE='(.*)'$/m.exec(script)?.[1]?.replaceAll("'\\''", "'");
  if (!pin || !isAbsolute(pin)) return;
  const current = renderLauncher(pin, CLI);
  if (script !== current && script !== legacyLauncher(current)) return;
  return { pin, legacy: script !== current, ino: stat.ino, dev: stat.dev, mode: stat.mode, ctime: stat.ctimeMs };
}

function globalLink(path: string) {
  return entry(path)?.isSymbolicLink() && isFile(path) && realpathSync(path) === CLI;
}

export function installation(env: NodeJS.ProcessEnv) {
  const version = packageVersion();
  const prefix = resolve(ROOT, "../../..");
  const npmLayout = ROOT === join(prefix, "lib/node_modules/rex-pack");
  const npmBin = join(prefix, "bin/rex-pack");
  const onPath = resolveCommand("rex-pack", process.cwd(), searchPath(env.PATH));
  const git = !npmLayout && gitRepoRoot(ROOT);
  const gitRoot = git && git.checkout === ROOT;
  const fallback = join(home(env), ".local/bin/rex-pack");
  const launcher = npmLayout ? npmBin : onPath && readLauncher(onPath) ? onPath : fallback;
  const snapshot = npmLayout ? undefined : readLauncher(launcher);
  const linked = onPath && globalLink(onPath);
  const worktree = gitRoot && git.main !== ROOT;
  const method = npmLayout
    ? "npm-global"
    : worktree
      ? "git-worktree"
      : linked
        ? "npm-link"
        : gitRoot
          ? "git"
          : "unknown";
  const managed = npmLayout ? globalLink(npmBin) : !!snapshot;
  return { method, version, root: ROOT, prefix, launcher, snapshot, managed, onPath };
}

export type Installation = ReturnType<typeof installation>;

export function checkLauncher(install: Installation, node: string): PathCheck {
  const { launcher: path, snapshot, managed, method } = install;
  if (method === "npm-link")
    return {
      path: install.onPath!,
      status: "development only",
      fix: "Use npm run install-cli in a dedicated checkout.",
    };
  if (!managed) {
    const fix =
      method === "npm-global"
        ? "Check the prefix and reinstall with npm install -g --prefix PREFIX rex-pack."
        : "Inspect the launcher and run npm run install-cli in the checkout.";
    return { path, status: entry(path) ? "conflict" : "missing", fix };
  }
  if (snapshot && (snapshot.legacy || snapshot.pin !== node || !isExecutableFile(path)))
    return { path, status: "stale", fix: UPDATE };
  return { path, status: "current" };
}

export function staleBuild() {
  const built = statSync(CLI).mtimeMs;
  for (const path of ["package.json", "tsconfig.json"]) {
    if (statSync(join(ROOT, path)).mtimeMs > built) return true;
  }
  return readdirSync(join(ROOT, "src"), { recursive: true, encoding: "utf8" }).some((name) => {
    if (!name.endsWith(".ts")) return false;
    const output = statSync(join(ROOT, "dist", `${name.slice(0, -3)}.js`), { throwIfNoEntry: false });
    return !output || statSync(join(ROOT, "src", name)).mtimeMs > output.mtimeMs;
  });
}

export function updateEnv(env: NodeJS.ProcessEnv) {
  const clean = cleanGitEnv(env);
  clean.PATH = searchPath(env.PATH).filter(isAbsolute).join(":");
  for (const key of Object.keys(clean)) {
    if (/^(?:npm_config_|npm_package_|npm_lifecycle_|REX_PACK_MCP_TOKEN|NODE_OPTIONS$|NODE_PATH$)/i.test(key))
      delete clean[key];
  }
  return clean;
}

export function pathNode(env: NodeJS.ProcessEnv) {
  const r = spawnSync("node", ["-p", "JSON.stringify([process.execPath,process.versions.node])"], {
    cwd: ROOT,
    env: updateEnv(env),
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (r.status !== 0) return null;
  try {
    const [path, version] = JSON.parse(r.stdout);
    return typeof path === "string" && isAbsolute(path) && isExecutableFile(path) && supportsNode(version)
      ? path
      : null;
  } catch {
    return null;
  }
}
