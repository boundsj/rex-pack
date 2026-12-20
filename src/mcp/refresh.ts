import { lstatSync, readFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute } from "node:path";
import { type PathCheck, UPDATE } from "../install.ts";
import { writeFileAtomic } from "../sys/fs.ts";
import { PASSTHROUGH_ENV, platformOf, type ServiceDeps, xmlUnescape } from "./service.ts";

function readEnvironment(text: string, darwin: boolean): Record<string, string> {
  const entries = darwin
    ? [...text.matchAll(/^ {4}<key>(\w+)<\/key>\n {4}<string>(.*)<\/string>$/gm)].map(([, key, value]) => [
        key!,
        xmlUnescape(value!),
      ])
    : [...text.matchAll(/^Environment="(\w+)=(.*)"$/gm)].map(([, key, value]) => [
        key!,
        value!.replace(/\\(.)|%%/g, (match, c) => c ?? match[0]),
      ]);
  return Object.fromEntries(entries);
}

function generatedArgs(args: string[]) {
  const flags = ["mcp", "--http", "--host", args[5], "--port", args[7], "--path", args[9]];
  if (args[10] === "--default-dir") flags.push("--default-dir", args[11]);
  flags.push("--token-file", args.at(-1));
  return args.length === flags.length + 2 && flags.every((v, i) => v === args[i + 2]) && isAbsolute(args.at(-1)!);
}

export function refreshService(
  env: NodeJS.ProcessEnv,
  node: string,
  apply: boolean,
  overrides: Partial<ServiceDeps> = {},
): PathCheck {
  const { deps, paths, adapter, platform } = platformOf({ env, ...overrides });
  const path = paths.servicePath;
  const conflict = {
    path,
    status: "conflict",
    fix: "Check service ownership and settings before rex-pack mcp service install with the original options.",
  };
  if (!isAbsolute(path)) return conflict;
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return { path, status: "not installed" };
  if (!stat.isFile() || stat.size > 65536 || stat.nlink !== 1) return conflict;
  const text = readFileSync(path, "utf8");
  const args = adapter.readArgs(text);
  const pin = args?.[0];
  if (!args || !pin || !isAbsolute(pin) || args[1] !== deps.cliPath || !generatedArgs(args)) return conflict;
  const environment = readEnvironment(text, platform === "darwin");
  const allowed = new Set(["HOME", "PATH", ...PASSTHROUGH_ENV]);
  if (environment.HOME !== deps.homeDir || !environment.PATH || Object.keys(environment).some((k) => !allowed.has(k)))
    return conflict;
  const spec = { programArguments: args, environment, workingDirectory: deps.homeDir, ...paths };
  if (adapter.render(spec) !== text) return conflict;
  if (pin === node) return { path, status: "current" };
  if (!apply) return { path, status: "stale", fix: UPDATE };
  args[0] = node;
  const dirs = environment.PATH.split(delimiter).map((dir) => (dir === dirname(pin) ? dirname(node) : dir));
  environment.PATH = [...new Set([...dirs, dirname(node)])].join(delimiter);
  writeFileAtomic(path, adapter.render(spec), stat.mode & 0o777);
  const reload =
    platform === "darwin"
      ? 'Run launchctl bootout "gui/$(id -u)/dev.bounds.rex-pack.mcp" && launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/dev.bounds.rex-pack.mcp.plist".'
      : "Run systemctl --user daemon-reload && systemctl --user restart rex-pack-mcp.service.";
  return {
    path,
    status: "refreshed",
    fix: `After workers finish, reload the service. ${reload} Check rex-pack mcp service status.`,
  };
}
