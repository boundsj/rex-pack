import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CLI, checkLauncher, installation, pathNode, ROOT, type ServiceCheck, updateEnv } from "../install.ts";
import { MIN_NODE } from "../sys/node-version.ts";
import { isExecutableFile } from "../sys/process.ts";
import { withSelfUpdateLock } from "../sys/rexling-drain.ts";
import { rexlingPaths } from "../sys/rexling-paths.ts";
import { singleLine } from "../ui/format.ts";

export const WARNING = "Warning: rex-pack updates replace files in place. Let active workers finish before updating.";
const RESTART =
  "Restart long-lived workers and MCP servers and reload the MCP service when ready. Nothing was restarted.";

function execute(env: NodeJS.ProcessEnv, command: string, args: string[], check = false) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    env,
    encoding: "utf8",
    timeout: check ? 10000 : 300000,
    stdio: ["ignore", check ? "pipe" : "ignore", "ignore"],
  });
  if (result.status !== 0)
    throw new Error(`${command} ${args[0]} failed. Check the installation at ${ROOT} before retrying.`);
  return result.stdout?.trim() ?? "";
}

function checkCheckout(env: NodeJS.ProcessEnv) {
  const git = (...args: string[]) => execute(env, "git", args, true);
  if (
    git("rev-parse", "--show-toplevel") !== ROOT ||
    git("symbolic-ref", "HEAD") !== "refs/heads/main" ||
    git("rev-parse", "--symbolic-full-name", "@{upstream}") !== "refs/remotes/origin/main"
  )
    throw new Error("Use a dedicated main checkout tracking origin/main.");
  if (
    !/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)boundsj\/rex-pack(?:\.git)?$/.test(
      git("remote", "get-url", "--all", "origin"),
    )
  )
    throw new Error("Expected origin to point to github.com/boundsj/rex-pack.");
  if (git("status", "--porcelain", "--untracked-files=normal"))
    throw new Error("Checkout has local changes. Use a clean dedicated checkout.");
  if (git("rev-list", "--count", "origin/main..HEAD") !== "0")
    throw new Error("Checkout has local commits. Use a clean dedicated checkout.");
  for (const name of ["dist", "node_modules"]) {
    const stat = lstatSync(join(ROOT, name), { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error(`Refusing to replace ${name}. Use a dedicated checkout.`);
  }
}

function updateCheckout(env: NodeJS.ProcessEnv) {
  execute(env, "git", ["fetch", "--no-tags", "--no-recurse-submodules", "origin", "refs/heads/main"]);
  execute(env, "git", ["merge-base", "--is-ancestor", "HEAD", "FETCH_HEAD"], true);
  execute(env, "git", ["merge", "--ff-only", "FETCH_HEAD"]);
  let step = "npm ci";
  try {
    execute(env, "npm", ["--prefix", ROOT, "ci", "--include=dev", "--ignore-scripts"]);
    step = "npm run build";
    execute(env, "npm", ["--prefix", ROOT, "run", "build"]);
  } catch {
    throw new Error(
      `${step} failed after fast-forward. From ${ROOT}, run npm ci && npm run install-cli, then retry the update.`,
    );
  }
}

export function updateSelf(env: NodeJS.ProcessEnv, service: ServiceCheck, dryRun: boolean) {
  const before = installation(env);
  const { method, managed, prefix } = before;
  if (method === "npm-link")
    throw new Error("npm link is for development only. Use npm run install-cli in a dedicated checkout.");
  if (method !== "npm-global" && method !== "git")
    throw new Error("Use a global npm install or a dedicated Git checkout, not a worktree or local dependency.");
  if (!managed) throw new Error("No matching launcher for this installation. Run rex-pack doctor.");
  const node = pathNode(env);
  if (!node) throw new Error(`Put Node >= ${MIN_NODE} and npm on PATH before updating.`);
  const clean = updateEnv(env);
  clean.GIT_OPTIONAL_LOCKS = "0";
  if (method === "git") checkCheckout(clean);
  try {
    execute(clean, "npm", ["--version"], true);
  } catch {
    throw new Error("npm is unavailable. Put a working npm on PATH before updating.");
  }
  const rexling = rexlingPaths(env);
  const action =
    method === "git"
      ? "Fast-forward origin/main, npm ci and npm run build"
      : `npm install -g --prefix ${prefix} rex-pack@latest`;
  return withSelfUpdateLock(rexling, dryRun, () => {
    if (!dryRun) {
      if (method === "git") updateCheckout(clean);
      else execute(clean, "npm", ["install", "-g", "--prefix", prefix, "--ignore-scripts", "rex-pack@latest"]);
    }
    const after = installation(env);
    if (!isExecutableFile(CLI) || !after.managed || after.method !== method || before.launcher !== after.launcher)
      throw new Error("Installation changed or incomplete. Run rex-pack doctor before retrying.");
    const launcher = checkLauncher(after, node);
    if (method === "git" && !dryRun) {
      if (!isDeepStrictEqual(before.snapshot, after.snapshot))
        throw new Error("Launcher changed during update. Run rex-pack doctor.");
      try {
        execute(clean, node, [CLI, "install-cli", "--dir", dirname(after.launcher)]);
      } catch {
        throw new Error(`Launcher refresh failed. Inspect ${after.launcher} and run npm run install-cli from ${ROOT}.`);
      }
      launcher.status = "refreshed";
      delete launcher.fix;
    }
    const mcp = service(env, node, !dryRun);
    return {
      method,
      dryRun,
      root: ROOT,
      version: before.version,
      installedVersion: after.version,
      node,
      action,
      launcher,
      service: mcp,
      warning: WARNING,
      restart: RESTART,
    };
  });
}

export function formatSelf(result: ReturnType<typeof updateSelf>) {
  const { dryRun, version, installedVersion, method, root, action, launcher, service, restart } = result;
  return [
    `${dryRun ? "Dry run" : "Updated"} rex-pack (${method}) ${version}${dryRun ? "" : ` -> ${installedVersion}`} in ${root}`,
    action,
    ...[launcher, service].map((item) => `${item.path}  ${item.status} ${item.fix ?? ""}`),
    restart,
  ]
    .map(singleLine)
    .join("\n");
}
