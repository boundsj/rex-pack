// SAFETY: the launchd plist or systemd unit never holds a secret; the daemon gets --token-file, and
// the token itself lives in a 0600 file.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome, writeFileAtomic } from "../sys/fs.ts";
import * as auth from "./auth.ts";

export { DEFAULT_HTTP_HOST, DEFAULT_HTTP_PATH, DEFAULT_HTTP_PORT, isLoopbackHost } from "./auth.ts";
export const LAUNCHD_LABEL = "dev.bounds.rex-pack.mcp";
export const SYSTEMD_UNIT_NAME = "rex-pack-mcp.service";
const NEVER_ENV = new Set(["REX_BLOCK", "REX_SESSION", "REX_PACK_MCP_TOKEN", "REX_PACK_MCP_TOKEN_FILE"]);
const PASSTHROUGH_ENV = [
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "REX_PACK_CONFIG",
  "REX_PACK_STATE_DIR",
  "WT_HOME",
  "REX_PACK_WORKTREES_DIR",
] as const;
const SYSTEMD_SHOW = ["--user", "show", SYSTEMD_UNIT_NAME, "--property=LoadState,ActiveState,SubState,MainPID"];

/** `<XDG config home or ~/.config>/rex-pack/mcp-token`, matching configPath(). */
export function defaultTokenFilePath(configDir?: string): string {
  return join(configDir || process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "rex-pack", "mcp-token");
}

export class ServiceError extends Error {
  readonly exitCode = 2;
}

export interface ServiceSpec {
  programArguments: string[];
  environment: Record<string, string>;
  workingDirectory: string;
  logPath?: string;
  errLogPath?: string;
}

const safeEnv = (env: Record<string, string>) => Object.entries(env).filter(([k]) => !NEVER_ENV.has(k));
const XML: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
const xmlEscape = (s: string) => s.replace(/[&<>"']/g, (c) => XML[c] ?? c);
const xmlUnescape = (s: string) =>
  s.replace(/&(lt|gt|quot|apos|amp);/g, (m) => Object.keys(XML).find((c) => XML[c] === m) ?? m);
function clean(value: string, what: string): string {
  if (auth.hasControlChar(value))
    throw new ServiceError(`${what} contains a control character: ${JSON.stringify(value)}`);
  return value;
}

export function renderLaunchdPlist(spec: ServiceSpec): string {
  const str = (s: string, what: string) => `<string>${xmlEscape(clean(s, what))}</string>`;
  const entry = (key: string, value: string | undefined) =>
    value ? [`  <key>${key}</key>`, `  ${str(value, key)}`] : [];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${[
  ...entry("Label", LAUNCHD_LABEL),
  "  <key>ProgramArguments</key>",
  "  <array>",
  ...spec.programArguments.map((a) => `    ${str(a, "argument")}`),
  "  </array>",
  "  <key>EnvironmentVariables</key>",
  "  <dict>",
  ...safeEnv(spec.environment).flatMap(([k, v]) => [`    <key>${xmlEscape(k)}</key>`, `    ${str(v, k)}`]),
  "  </dict>",
  ...entry("WorkingDirectory", spec.workingDirectory),
  ...entry("StandardOutPath", spec.logPath),
  ...entry("StandardErrorPath", spec.errLogPath),
].join("\n")}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
</dict>
</plist>
`;
}

const systemdEscape = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");

export function renderSystemdUnit(spec: ServiceSpec): string {
  const cwd = clean(spec.workingDirectory, "WorkingDirectory");
  if (!isAbsolute(cwd)) throw new ServiceError(`WorkingDirectory must be absolute: ${cwd}`);
  const env = safeEnv(spec.environment).map(([k, v]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new ServiceError(`invalid environment variable name: ${k}`);
    return `Environment="${systemdEscape(`${k}=${clean(v, k)}`)}"`;
  });
  const exec = spec.programArguments.map((a) => `"${systemdEscape(clean(a, "argument")).replace(/\$/g, "$$$$")}"`);
  return `[Unit]
Description=rex-pack HTTP MCP server
After=network.target

[Service]
Type=simple
Restart=on-failure
RestartSec=3
RestartPreventExitStatus=2
WorkingDirectory=${cwd.replace(/%/g, "%%")}
${[...env, `ExecStart=${exec.join(" ")}`].join("\n")}

[Install]
WantedBy=default.target
`;
}

export function parseLaunchdProgramArguments(plist: string): string[] | undefined {
  const m = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist);
  return m?.[1] === undefined
    ? undefined
    : [...m[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((x) => xmlUnescape(x[1] ?? ""));
}

export function parseSystemdExecStart(unit: string): string[] | undefined {
  const line = unit.split("\n").find((l) => l.startsWith("ExecStart="));
  if (!line) return undefined;
  const words = line.slice("ExecStart=".length).matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/g);
  return [...words].map(
    ([, quoted, bare]) => bare ?? (quoted ?? "").replace(/\\(.)|%%|\$\$/g, (m: string, c?: string) => c ?? m.charAt(0)),
  );
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ServiceDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  uid: number;
  user: string;
  nodePath: string;
  cliPath: string;
  /** A missing binary resolves with a non-zero code, never rejects. */
  run: (cmd: string, args: readonly string[]) => Promise<RunResult>;
  sleep: (ms: number) => Promise<void>;
  randomToken: () => string;
  verifyDelayMs: number;
}

function defaultRun(cmd: string, args: readonly string[]): Promise<RunResult> {
  const opts = { encoding: "utf8" as const, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 };
  return new Promise((done) => {
    execFile(cmd, [...args], opts, (err, stdout, stderr) => {
      if (!err) return done({ code: 0, stdout, stderr });
      done({
        code: typeof err.code === "number" ? err.code : 127,
        stdout: stdout ?? "",
        stderr: stderr || err.message,
      });
    });
  });
}

export function defaultServiceDeps(): ServiceDeps {
  const built = fileURLToPath(new URL("../cli.js", import.meta.url));
  const user = (() => {
    try {
      return userInfo().username;
    } catch {
      return process.env.USER ?? "";
    }
  })();
  return {
    platform: process.platform,
    env: process.env,
    homeDir: homedir(),
    uid: process.getuid?.() ?? 0,
    user,
    nodePath: process.execPath,
    cliPath: existsSync(built) ? built : fileURLToPath(new URL("../../dist/cli.js", import.meta.url)),
    run: defaultRun,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    randomToken: () => randomBytes(32).toString("hex"),
    verifyDelayMs: 1500,
  };
}

/** The installer's PATH, minus empty and duplicate entries, plus the pinned Node's folder. */
export function sanitizedPath(env: NodeJS.ProcessEnv, nodePath: string): string {
  const entries = (env.PATH ?? "").split(delimiter).filter((e) => e.trim() !== "");
  return [...new Set([...entries, ...(env.REX_BIN_DIR ? [env.REX_BIN_DIR] : []), dirname(nodePath)])].join(delimiter);
}

export function serviceEnvironment(env: NodeJS.ProcessEnv, homeDir: string, nodePath: string): Record<string, string> {
  const passed = PASSTHROUGH_ENV.flatMap((k) => (env[k] ? [[k, env[k]] as const] : []));
  return { HOME: homeDir, PATH: sanitizedPath(env, nodePath), ...Object.fromEntries(passed) };
}

/** The token never leaves this function: written atomically 0600, parent folder 0700. */
export function writeTokenFile(path: string, randomToken: () => string = () => randomBytes(32).toString("hex")): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic(path, `${randomToken()}\n`, 0o600);
}

export interface TailscaleServeHint {
  /** Only when auth is on and the server binds loopback. */
  command?: string;
  url?: string;
  note: string;
}

export async function tailscaleDnsName(run: ServiceDeps["run"]): Promise<string | undefined> {
  const r = await run("tailscale", ["status", "--json"]);
  if (r.code !== 0) return undefined;
  try {
    const name = (JSON.parse(r.stdout) as { Self?: { DNSName?: unknown } }).Self?.DNSName;
    return typeof name === "string" && name.replace(/\.$/, "") !== "" ? name.replace(/\.$/, "") : undefined;
  } catch {
    return undefined;
  }
}

export async function tailscaleServeHint(
  o: { host: string; port: number; path: string; authEnabled: boolean },
  deps: Partial<Pick<ServiceDeps, "run">> = {},
): Promise<TailscaleServeHint> {
  if (!o.authEnabled) {
    return {
      note: "Auth is off. Configure a token (reinstall without --no-auth) before exposing this server with tailscale serve.",
    };
  }
  if (!auth.isLoopbackHost(o.host)) {
    return {
      note: `The server binds ${o.host}, which is not loopback; tailscale serve is only needed for a loopback bind.`,
    };
  }
  const command = `tailscale serve --bg --set-path=${o.path} ${auth.formatHttpUrl(o)}`;
  const dns = await tailscaleDnsName(deps.run ?? defaultRun);
  if (!dns) return { command, note: "Run this to reach the server over your tailnet with HTTPS." };
  const url = `https://${dns}${o.path}`;
  return { command, url, note: `Run this to reach the server at ${url} over your tailnet.` };
}

type ServicePlatform = "darwin" | "linux";
type Live = { loaded: boolean; running: boolean; pid?: number; state?: string };
type Step = "write" | "remove" | { cmd: string; args: string[]; mode: "must" | "try" | "warn" | "retry" | "bootout" };
interface Paths {
  servicePath: string;
  logPath?: string;
  errLogPath?: string;
}

/** Parse `launchctl print`. `loaded` is false when launchctl reports no such service. */
export function parseLaunchctlPrint(r: RunResult): Live {
  if (r.code !== 0) return { loaded: false, running: false };
  const state = /^\s*state = (.+)$/m.exec(r.stdout)?.[1]?.trim();
  const pid = Number(/^\s*pid = (\d+)$/m.exec(r.stdout)?.[1] ?? 0);
  return { loaded: true, running: state === "running", ...(pid ? { pid } : {}), ...(state ? { state } : {}) };
}

/** Parse `systemctl --user show --property=LoadState,ActiveState,SubState,MainPID`. */
export function parseSystemctlShow(r: RunResult): Live {
  if (r.code !== 0) return { loaded: false, running: false };
  const pairs = r.stdout.split("\n").map((l) => l.trim().split(/=(.*)/s));
  const props = new Map(pairs.flatMap(([k, v]) => (k && v !== undefined ? [[k, v] as const] : [])));
  const pid = Number(props.get("MainPID") ?? 0);
  const [active, sub] = [props.get("ActiveState"), props.get("SubState")];
  const state = active && sub ? `${active} (${sub})` : active;
  return {
    loaded: props.get("LoadState") === "loaded",
    running: active === "active",
    ...(pid > 0 ? { pid } : {}),
    ...(state ? { state } : {}),
  };
}

const configHome = (deps: ServiceDeps) => deps.env.XDG_CONFIG_HOME || join(deps.homeDir, ".config");
const launchdTarget = (deps: ServiceDeps) => `gui/${deps.uid}/${LAUNCHD_LABEL}`;
const unit = (...args: string[]) => ({ cmd: "systemctl", args: ["--user", ...args] });

const PLATFORMS: Record<
  ServicePlatform,
  {
    paths: (deps: ServiceDeps) => Paths;
    render: (spec: ServiceSpec) => string;
    readArgs: (text: string) => string[] | undefined;
    probe: (deps: ServiceDeps) => Promise<Live>;
    install: (deps: ServiceDeps, path: string) => Step[];
    uninstall: (deps: ServiceDeps, installed: boolean) => Step[];
    logHint: (paths: Paths) => string;
    notes: (deps: ServiceDeps) => string[];
  }
> = {
  darwin: {
    paths: (deps) => {
      const logs = join(
        deps.env.REX_PACK_STATE_DIR ||
          join(deps.env.XDG_STATE_HOME || join(deps.homeDir, ".local", "state"), "rex-pack"),
        "logs",
      );
      const servicePath = join(deps.homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
      return { servicePath, logPath: join(logs, "mcp-http.log"), errLogPath: join(logs, "mcp-http.err.log") };
    },
    render: renderLaunchdPlist,
    readArgs: parseLaunchdProgramArguments,
    probe: async (deps) => parseLaunchctlPrint(await deps.run("launchctl", ["print", launchdTarget(deps)])),
    install: (deps, path) => [
      { cmd: "launchctl", args: ["bootout", launchdTarget(deps)], mode: "bootout" },
      "write",
      { cmd: "launchctl", args: ["bootstrap", `gui/${deps.uid}`, path], mode: "retry" },
    ],
    uninstall: (deps, _installed) => [
      { cmd: "launchctl", args: ["bootout", launchdTarget(deps)], mode: "bootout" },
      "remove",
    ],
    logHint: (paths) => paths.errLogPath ?? "",
    notes: () => [],
  },
  linux: {
    paths: (deps) => ({ servicePath: join(configHome(deps), "systemd", "user", SYSTEMD_UNIT_NAME) }),
    render: renderSystemdUnit,
    readArgs: parseSystemdExecStart,
    probe: async (deps) => parseSystemctlShow(await deps.run("systemctl", SYSTEMD_SHOW)),
    install: () => [
      "write",
      { ...unit("daemon-reload"), mode: "must" },
      { ...unit("enable", SYSTEMD_UNIT_NAME), mode: "must" },
      { ...unit("restart", SYSTEMD_UNIT_NAME), mode: "must" },
    ],
    uninstall: (_deps, installed) => [
      { ...unit("disable", "--now", SYSTEMD_UNIT_NAME), mode: installed ? "warn" : "try" },
      "remove",
      { ...unit("daemon-reload"), mode: "try" },
    ],
    logHint: () => `journalctl --user -u ${SYSTEMD_UNIT_NAME}`,
    notes: (deps) => [
      `To keep the service running after you log out, run: loginctl enable-linger ${deps.user || "$USER"}`,
      `Logs: journalctl --user -u ${SYSTEMD_UNIT_NAME}`,
    ],
  },
};

function platformOf(depsIn: Partial<ServiceDeps>) {
  const deps = { ...defaultServiceDeps(), ...depsIn };
  if (deps.platform !== "darwin" && deps.platform !== "linux") {
    throw new ServiceError(
      `rex-pack mcp service supports macOS (launchd) and Linux (systemd --user), not ${deps.platform}`,
    );
  }
  const adapter = PLATFORMS[deps.platform];
  return { deps, platform: deps.platform as ServicePlatform, adapter, paths: adapter.paths(deps) };
}

const cmdline = (cmd: string, args: readonly string[]) =>
  [cmd, ...args].map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");

/** One step list serves both --dry-run (commands only) and a live run, so the two can never drift. */
async function execPlan(
  deps: ServiceDeps,
  steps: Step[],
  dryRun: boolean,
  files: Record<"write" | "remove", () => void>,
) {
  const commands: string[] = [];
  const warnings: string[] = [];
  for (const step of steps) {
    if (typeof step === "string") {
      if (!dryRun) files[step]();
      continue;
    }
    const attempt = () => {
      commands.push(cmdline(step.cmd, step.args));
      return deps.run(step.cmd, step.args);
    };
    if (dryRun) {
      commands.push(cmdline(step.cmd, step.args));
      continue;
    }
    let r = await attempt();
    for (let i = 0; step.mode === "retry" && r.code !== 0 && i < 3; i++) {
      await deps.sleep(500);
      r = await attempt();
    }
    if (step.mode === "bootout") {
      let loaded = true;
      for (let i = 0; i < 10 && loaded; i++) {
        loaded = parseLaunchctlPrint(await deps.run(step.cmd, ["print", ...step.args.slice(1)])).loaded;
        if (loaded) await deps.sleep(150);
      }
      if (loaded) warnings.push(`${LAUNCHD_LABEL} was still loaded after launchctl bootout; continuing.`);
    }
    const verb = [step.cmd, step.args.find((a) => !a.startsWith("-"))].join(" ");
    const failure = `${verb} failed: ${r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`}`;
    if (r.code !== 0 && (step.mode === "must" || step.mode === "retry")) throw new Error(failure);
    if (r.code !== 0 && step.mode === "warn") warnings.push(failure);
  }
  return { commands, warnings };
}

export interface InstallOptions {
  host?: string;
  port?: number;
  path?: string;
  defaultDir?: string;
  tokenFile?: string;
  generateToken?: boolean;
  noAuth?: boolean;
  dryRun?: boolean;
}

export type TokenAction = "generated" | "reused" | "none" | "would-generate" | "would-reuse";
export type InstallResult = Awaited<ReturnType<typeof installService>>;
export type UninstallResult = Awaited<ReturnType<typeof uninstallService>>;
export type ServiceStatus = Awaited<ReturnType<typeof serviceStatus>>;

type Defined<T> = { [K in keyof T as undefined extends T[K] ? never : K]: T[K] } & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};
/** Optional result fields are absent, never undefined. */
const omitUndefined = <T extends object>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Defined<T>;

function asServiceError<T>(fn: () => T, wrap: (message: string) => string): T {
  try {
    return fn();
  } catch (error) {
    throw error instanceof auth.HttpConfigError ? new ServiceError(wrap(error.message)) : error;
  }
}

function bindOptions(opts: InstallOptions, homeDir: string) {
  const host = (opts.host ?? auth.DEFAULT_HTTP_HOST).trim();
  const port = opts.port ?? auth.DEFAULT_HTTP_PORT;
  const defaultDir = opts.defaultDir === undefined ? undefined : resolve(expandHome(opts.defaultDir, homeDir));
  const refuse = (bad: unknown, message: string) => {
    if (bad) throw new ServiceError(message);
  };
  refuse(host === "" || /\s/.test(host) || auth.hasControlChar(host), `invalid --host: ${JSON.stringify(opts.host)}`);
  refuse(!Number.isInteger(port) || port < 1 || port > 65535, `--port must be an integer from 1 to 65535: ${port}`);
  const path = asServiceError(
    () => auth.normalizeHttpPath(opts.path ?? auth.DEFAULT_HTTP_PATH),
    (m) => `--path: ${m}`,
  );
  const isDir = defaultDir === undefined || statSync(defaultDir, { throwIfNoEntry: false })?.isDirectory();
  refuse(!isDir, `--default-dir is not a folder: ${defaultDir}`);
  const mixed = opts.noAuth && (opts.tokenFile !== undefined || opts.generateToken);
  refuse(mixed, "--no-auth cannot be combined with --token-file or --generate-token");
  const exposed = opts.noAuth && !auth.isLoopbackHost(host);
  refuse(exposed, `refusing --no-auth on non-loopback host ${host}; use a token file (the default) instead`);
  return { host, port, path, defaultDir };
}

/** SAFETY: a reused token file passes the same checks as `mcp --http` (blank, whitespace, mode). */
function tokenPlan(opts: InstallOptions, deps: ServiceDeps, warnings: string[]) {
  if (opts.noAuth) return { tokenFile: undefined, tokenAction: "none" as TokenAction };
  const given = opts.tokenFile !== undefined ? resolve(expandHome(opts.tokenFile, deps.homeDir)) : undefined;
  const tokenFile = given ?? defaultTokenFilePath(configHome(deps));
  const exists = existsSync(tokenFile);
  const act = (done: "generated" | "reused", would: TokenAction) => ({
    tokenFile,
    tokenAction: opts.dryRun ? would : done,
  });
  if (opts.generateToken || (!exists && !given)) return act("generated", "would-generate");
  if (!exists) throw new ServiceError(`token file does not exist: ${tokenFile} (pass --generate-token to create it)`);
  const warn = (m: string) => warnings.push(m);
  asServiceError(
    () => auth.readTokenFile(tokenFile, warn),
    (m) => `${m} (pass --generate-token to replace it)`,
  );
  return act("reused", "would-reuse");
}

export async function installService(opts: InstallOptions = {}, depsIn: Partial<ServiceDeps> = {}) {
  const { deps, platform, adapter, paths } = platformOf(depsIn);
  const dryRun = opts.dryRun === true;
  const bind = bindOptions(opts, deps.homeDir);
  const { host, port, path, defaultDir } = bind;
  const early: string[] = [];
  const { tokenFile, tokenAction } = tokenPlan(opts, deps, early);
  const authEnabled = tokenFile !== undefined;
  const flags = ["--host", host, "--port", String(port), "--path", path];
  if (defaultDir !== undefined) flags.push("--default-dir", defaultDir);
  if (tokenFile !== undefined) flags.push("--token-file", tokenFile);
  const programArguments = [deps.nodePath, deps.cliPath, "mcp", "--http", ...flags];
  const environment = serviceEnvironment(deps.env, deps.homeDir, deps.nodePath);
  const serviceFile = adapter.render({ programArguments, environment, workingDirectory: deps.homeDir, ...paths });
  if (tokenAction === "generated" && tokenFile !== undefined) writeTokenFile(tokenFile, deps.randomToken);
  const write = () => {
    if (paths.logPath) mkdirSync(dirname(paths.logPath), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(paths.servicePath), { recursive: true });
    writeFileAtomic(paths.servicePath, serviceFile, 0o644);
  };
  const plan = await execPlan(deps, adapter.install(deps, paths.servicePath), dryRun, {
    write,
    remove: () => undefined,
  });
  if (!dryRun) await deps.sleep(deps.verifyDelayMs);
  const live = dryRun ? undefined : await adapter.probe(deps);
  const state = live?.state ?? "not loaded";
  if (live && !live.running)
    plan.warnings.push(`The service did not stay running (state: ${state}). Check ${adapter.logHint(paths)}`);
  const generated = tokenAction === "generated" || tokenAction === "would-generate";
  const written = `Bearer token ${dryRun ? "would be written" : "written"} to ${tokenFile}`;
  const notes = [
    ...adapter.notes(deps),
    ...(authEnabled ? [generated ? written : `Using the existing bearer token in ${tokenFile}`] : []),
  ];
  const hint = await tailscaleServeHint({ host, port, path, authEnabled }, deps);
  const auth_ = {
    authEnabled,
    tokenFile,
    tokenAction,
    running: live?.running,
    pid: live?.pid,
    notes,
    tailscaleServeHint: hint,
  };
  const done = { ...plan, warnings: [...early, ...plan.warnings] };
  return omitUndefined({ platform, dryRun, ...paths, serviceFile, programArguments, ...bind, ...auth_, ...done });
}

function installedArgs(adapter: (typeof PLATFORMS)[ServicePlatform], servicePath: string): string[] {
  const text = existsSync(servicePath) ? readFileSync(servicePath, "utf8") : "";
  return (text && adapter.readArgs(text)) || [];
}
const flag = (args: readonly string[], name: string) =>
  args.includes(name) ? args[args.indexOf(name) + 1] : undefined;

export async function uninstallService(opts: { dryRun?: boolean } = {}, depsIn: Partial<ServiceDeps> = {}) {
  const { deps, platform, adapter, paths } = platformOf(depsIn);
  const { servicePath } = paths;
  const [dryRun, removed] = [opts.dryRun === true, existsSync(servicePath)];
  const tokenFile = flag(installedArgs(adapter, servicePath), "--token-file");
  const files = { write: () => undefined, remove: () => rmSync(servicePath, { force: true }) };
  const plan = await execPlan(deps, adapter.uninstall(deps, removed), dryRun, files);
  return omitUndefined({ platform, dryRun, servicePath, removed, ...plan, tokenFile });
}

export async function serviceStatus(_opts: Record<string, never> = {}, depsIn: Partial<ServiceDeps> = {}) {
  const { deps, platform, adapter, paths } = platformOf(depsIn);
  const installed = existsSync(paths.servicePath);
  const args = installedArgs(adapter, paths.servicePath);
  const { running, pid, state } = await adapter.probe(deps);
  const host = flag(args, "--host") ?? auth.DEFAULT_HTTP_HOST;
  const port = Number(flag(args, "--port"));
  const bind = {
    host,
    port: Number.isInteger(port) && port > 0 ? port : auth.DEFAULT_HTTP_PORT,
    path: flag(args, "--path") ?? auth.DEFAULT_HTTP_PATH,
  };
  const tokenFile = flag(args, "--token-file");
  const authEnabled = tokenFile !== undefined;
  const hint = installed ? await tailscaleServeHint({ ...bind, authEnabled }, deps) : undefined;
  const fields = { ...bind, defaultDir: flag(args, "--default-dir"), authEnabled, tokenFile, ...paths };
  return omitUndefined({ platform, installed, running, pid, state, ...fields, tailscaleServeHint: hint });
}
