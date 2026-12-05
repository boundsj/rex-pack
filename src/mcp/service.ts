// `rex-pack mcp service install|uninstall|status`: run the HTTP MCP server in the background as a
// macOS launchd LaunchAgent or a Linux `systemd --user` unit. Secrets never go into the plist or
// unit: the daemon gets `--token-file <path>`, and the token itself lives in a 0600 file.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 7429;
export const DEFAULT_HTTP_PATH = "/mcp";
export const LAUNCHD_LABEL = "dev.bounds.rex-pack.mcp";
export const SYSTEMD_UNIT_NAME = "rex-pack-mcp.service";

/** Environment variables that must never reach the service, even if a caller asks for them. */
const NEVER_ENV = new Set(["REX_BLOCK", "REX_SESSION", "REX_PACK_MCP_TOKEN", "REX_PACK_MCP_TOKEN_FILE"]);
/** Non-secret path settings carried into the service so it finds the same config and state as the installer. */
const PASSTHROUGH_ENV = ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "REX_PACK_CONFIG", "REX_PACK_STATE_DIR"] as const;

/** True for `localhost`, `::1` / `[::1]`, and any `127.0.0.0/8` address. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  const octet = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
  return h === "localhost" || h === "::1" || new RegExp(`^127\\.${octet}\\.${octet}\\.${octet}$`).test(h);
}

/**
 * Default bearer token file: `<config home>/rex-pack/mcp-token`. `configDir` is the XDG config
 * home (defaults to `$XDG_CONFIG_HOME`, else `~/.config`), matching `configPath()` in `src/config.ts`.
 */
export function defaultTokenFilePath(configDir?: string): string {
  return join(configDir ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "rex-pack", "mcp-token");
}

/** A usage error the CLI should report with exit code 2. */
export class ServiceError extends Error {
  readonly exitCode = 2;
}

// ---------------------------------------------------------------------------------------------
// Rendering

export interface ServiceSpec {
  /** Full daemon command line: node, cli.js, then rex-pack arguments. Must not contain secrets. */
  programArguments: string[];
  /** Service environment. Keys in NEVER_ENV are dropped by the renderers as a last line of defense. */
  environment: Record<string, string>;
  workingDirectory: string;
  /** launchd only. */
  logPath?: string;
  /** launchd only. */
  errLogPath?: string;
}

function safeEnv(env: Record<string, string>): [string, string][] {
  return Object.entries(env).filter(([k]) => !NEVER_ENV.has(k));
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function xmlUnescape(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

function assertNoControl(value: string, what: string): void {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new ServiceError(`${what} contains a control character: ${JSON.stringify(value)}`);
}

/** A macOS LaunchAgent plist. Every string is XML-escaped. */
export function renderLaunchdPlist(spec: ServiceSpec): string {
  const str = (s: string, what: string): string => {
    assertNoControl(s, what);
    return `<string>${xmlEscape(s)}</string>`;
  };
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  ${str(LAUNCHD_LABEL, "label")}`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...spec.programArguments.map((a) => `    ${str(a, "argument")}`),
    `  </array>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    ...safeEnv(spec.environment).flatMap(([k, v]) => [`    <key>${xmlEscape(k)}</key>`, `    ${str(v, k)}`]),
    `  </dict>`,
    `  <key>WorkingDirectory</key>`,
    `  ${str(spec.workingDirectory, "WorkingDirectory")}`,
    ...(spec.logPath ? [`  <key>StandardOutPath</key>`, `  ${str(spec.logPath, "StandardOutPath")}`] : []),
    ...(spec.errLogPath ? [`  <key>StandardErrorPath</key>`, `  ${str(spec.errLogPath, "StandardErrorPath")}`] : []),
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    `  <key>KeepAlive</key>`,
    `  <true/>`,
    `  <key>ThrottleInterval</key>`,
    `  <integer>5</integer>`,
    `</dict>`,
    `</plist>`,
  ];
  return lines.join("\n") + "\n";
}

/** Quote one word for a systemd unit: backslash and quote escaped, `%` and `$` doubled. */
function systemdQuote(s: string, what: string): string {
  assertNoControl(s, what);
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

/** A `systemd --user` unit. Every value is quoted and escaped. */
export function renderSystemdUnit(spec: ServiceSpec): string {
  assertNoControl(spec.workingDirectory, "WorkingDirectory");
  if (!isAbsolute(spec.workingDirectory)) throw new ServiceError(`WorkingDirectory must be absolute: ${spec.workingDirectory}`);
  const env = safeEnv(spec.environment).map(([k, v]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new ServiceError(`invalid environment variable name: ${k}`);
    // `$` is not expanded in Environment=, so only `%`, `\`, and `"` need escaping.
    assertNoControl(v, k);
    return `Environment="${`${k}=${v}`.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
  });
  return [
    `[Unit]`,
    `Description=rex-pack HTTP MCP server`,
    `After=network.target`,
    ``,
    `[Service]`,
    `Type=simple`,
    `Restart=on-failure`,
    `RestartSec=3`,
    // Exit 2 is a configuration error (port in use, missing folder, bad token): restarting won't help.
    `RestartPreventExitStatus=2`,
    `WorkingDirectory=${spec.workingDirectory.replace(/%/g, "%%")}`,
    ...env,
    `ExecStart=${spec.programArguments.map((a) => systemdQuote(a, "argument")).join(" ")}`,
    ``,
    `[Install]`,
    `WantedBy=default.target`,
    ``,
  ].join("\n");
}

/** Read `ProgramArguments` back out of a plist written by `renderLaunchdPlist`. */
export function parseLaunchdProgramArguments(plist: string): string[] | undefined {
  const m = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist);
  if (!m) return undefined;
  return [...m[1]!.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((x) => xmlUnescape(x[1]!));
}

/** Read `ExecStart` back out of a unit written by `renderSystemdUnit`. */
export function parseSystemdExecStart(unit: string): string[] | undefined {
  const line = unit.split("\n").find((l) => l.startsWith("ExecStart="));
  if (!line) return undefined;
  const src = line.slice("ExecStart=".length);
  const out: string[] = [];
  let i = 0;
  while (i < src.length) {
    while (src[i] === " ") i++;
    if (i >= src.length) break;
    let word = "";
    if (src[i] === '"') {
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && i + 1 < src.length) { word += src[i + 1]; i += 2; continue; }
        if ((src[i] === "%" || src[i] === "$") && src[i + 1] === src[i]) { word += src[i]; i += 2; continue; }
        word += src[i++];
      }
      i++;
    } else {
      while (i < src.length && src[i] !== " ") word += src[i++];
    }
    out.push(word);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Dependencies (injectable for tests)

export interface RunResult { code: number; stdout: string; stderr: string }

export interface ServiceDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  uid: number;
  user: string;
  /** Pinned Node binary for the daemon. */
  nodePath: string;
  /** Pinned `dist/cli.js` for the daemon. */
  cliPath: string;
  /** Run a command. A missing binary resolves with a non-zero code, never rejects. */
  run: (cmd: string, args: readonly string[]) => Promise<RunResult>;
  sleep: (ms: number) => Promise<void>;
  /** New bearer token value. Never logged. */
  randomToken: () => string;
  /** Wait after `bootstrap` / `restart` before checking the service stayed up. */
  verifyDelayMs: number;
}

function defaultCliPath(): string {
  const built = fileURLToPath(new URL("../cli.js", import.meta.url));
  if (existsSync(built)) return built;
  // Running from `src/` under --experimental-strip-types: point at the built CLI.
  return fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
}

function defaultRun(cmd: string, args: readonly string[]): Promise<RunResult> {
  return new Promise((done) => {
    execFile(cmd, [...args], { encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return done({ code: 0, stdout, stderr });
      const code = typeof err.code === "number" ? err.code : 127;
      done({ code, stdout: stdout ?? "", stderr: stderr || err.message });
    });
  });
}

export function defaultServiceDeps(): ServiceDeps {
  let user = process.env.USER ?? "";
  try { user = userInfo().username; } catch { /* keep $USER */ }
  return {
    platform: process.platform,
    env: process.env,
    homeDir: homedir(),
    uid: process.getuid?.() ?? 0,
    user,
    nodePath: process.execPath,
    cliPath: defaultCliPath(),
    run: defaultRun,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    randomToken: () => randomBytes(32).toString("hex"),
    verifyDelayMs: 1500,
  };
}

function withDefaults(deps: Partial<ServiceDeps>): ServiceDeps {
  return { ...defaultServiceDeps(), ...deps };
}

type ServicePlatform = "darwin" | "linux";

function platformOf(deps: ServiceDeps): ServicePlatform {
  if (deps.platform === "darwin" || deps.platform === "linux") return deps.platform;
  throw new ServiceError(`rex-pack mcp service supports macOS (launchd) and Linux (systemd --user), not ${deps.platform}`);
}

interface Paths {
  servicePath: string;
  logPath?: string;
  errLogPath?: string;
  defaultTokenFile: string;
}

function configHome(deps: ServiceDeps): string {
  return deps.env.XDG_CONFIG_HOME || join(deps.homeDir, ".config");
}

function stateDir(deps: ServiceDeps): string {
  return deps.env.REX_PACK_STATE_DIR || join(deps.env.XDG_STATE_HOME || join(deps.homeDir, ".local", "state"), "rex-pack");
}

function pathsFor(platform: ServicePlatform, deps: ServiceDeps): Paths {
  const defaultTokenFile = defaultTokenFilePath(configHome(deps));
  if (platform === "darwin") {
    const logs = join(stateDir(deps), "logs");
    return {
      servicePath: join(deps.homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`),
      logPath: join(logs, "mcp-http.log"),
      errLogPath: join(logs, "mcp-http.err.log"),
      defaultTokenFile,
    };
  }
  return { servicePath: join(configHome(deps), "systemd", "user", SYSTEMD_UNIT_NAME), defaultTokenFile };
}

/** The installer's PATH, minus empty and duplicate entries, plus the pinned Node's folder. */
export function sanitizedPath(env: NodeJS.ProcessEnv, nodePath: string): string {
  const entries = (env.PATH ?? "").split(delimiter).filter((e) => e.trim() !== "");
  if (env.REX_BIN_DIR) entries.push(env.REX_BIN_DIR);
  entries.push(dirname(nodePath));
  return [...new Set(entries)].join(delimiter);
}

/** HOME, sanitized PATH, and non-secret path settings. Never REX_BLOCK, REX_SESSION, or tokens. */
export function serviceEnvironment(env: NodeJS.ProcessEnv, homeDir: string, nodePath: string): Record<string, string> {
  const out: Record<string, string> = { HOME: homeDir, PATH: sanitizedPath(env, nodePath) };
  for (const k of PASSTHROUGH_ENV) {
    const v = env[k];
    if (v) out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Token file

/** Write a new random token to `path` atomically with mode 0600 (parent created 0700). Returns nothing: the token never leaves this function. */
export function writeTokenFile(path: string, randomToken: () => string = () => randomBytes(32).toString("hex")): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, randomToken() + "\n", { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function tokenFileUsable(path: string): boolean {
  try {
    return readFileSync(path, "utf8").trim() !== "";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Tailscale Serve hint

export interface TailscaleServeHint {
  /** `tailscale serve ...` command. Only present when auth is on and the server binds loopback. */
  command?: string;
  /** `https://<node>.<tailnet>.ts.net<path>`, when Tailscale reports this machine's DNS name. */
  url?: string;
  note: string;
}

/** This machine's MagicDNS name from `tailscale status --json` (`Self.DNSName`, trailing dot removed). */
export async function tailscaleDnsName(run: ServiceDeps["run"]): Promise<string | undefined> {
  const r = await run("tailscale", ["status", "--json"]);
  if (r.code !== 0) return undefined;
  try {
    const name = (JSON.parse(r.stdout) as { Self?: { DNSName?: unknown } }).Self?.DNSName;
    if (typeof name !== "string") return undefined;
    const trimmed = name.replace(/\.$/, "");
    return trimmed === "" ? undefined : trimmed;
  } catch {
    return undefined;
  }
}

export async function tailscaleServeHint(
  o: { host: string; port: number; path: string; authEnabled: boolean },
  deps: Partial<Pick<ServiceDeps, "run">> = {},
): Promise<TailscaleServeHint> {
  if (!o.authEnabled) {
    return { note: "Auth is off. Configure a token (reinstall without --no-auth) before exposing this server with tailscale serve." };
  }
  if (!isLoopbackHost(o.host)) {
    return { note: `The server binds ${o.host}, which is not loopback; tailscale serve is only needed for a loopback bind.` };
  }
  const urlHost = o.host.includes(":") && !o.host.startsWith("[") ? `[${o.host}]` : o.host;
  const command = `tailscale serve --bg --set-path=${o.path} http://${urlHost}:${o.port}${o.path}`;
  const dns = await tailscaleDnsName(deps.run ?? defaultRun);
  if (!dns) return { command, note: "Run this to reach the server over your tailnet with HTTPS." };
  const url = `https://${dns}${o.path}`;
  return { command, url, note: `Run this to reach the server at ${url} over your tailnet.` };
}

// ---------------------------------------------------------------------------------------------
// Lifecycle

export interface InstallOptions {
  host?: string;
  port?: number;
  path?: string;
  /** Folder remote callers' relative `dir` resolves against. Passed to the daemon as `--default-dir`. */
  defaultDir?: string;
  /** Existing token file to reuse (or to create with `generateToken`). */
  tokenFile?: string;
  /** Write a new token even if the token file exists. */
  generateToken?: boolean;
  /** Run without auth. Loopback only. */
  noAuth?: boolean;
  /** Render and report only: write no files and run no launchctl/systemctl. */
  dryRun?: boolean;
}

export type TokenAction = "generated" | "reused" | "none" | "would-generate" | "would-reuse";

export interface InstallResult {
  platform: ServicePlatform;
  dryRun: boolean;
  servicePath: string;
  /** Rendered plist or unit. Contains no secrets. */
  serviceFile: string;
  programArguments: string[];
  host: string;
  port: number;
  path: string;
  defaultDir?: string;
  authEnabled: boolean;
  tokenFile?: string;
  tokenAction: TokenAction;
  logPath?: string;
  errLogPath?: string;
  /** Commands run (or, with dryRun, that would run). */
  commands: string[];
  running?: boolean;
  pid?: number;
  warnings: string[];
  notes: string[];
  tailscaleServeHint: TailscaleServeHint;
}

function normalizePath(p: string): string {
  if (!p.startsWith("/")) throw new ServiceError(`--path must start with "/": ${p}`);
  return p.length > 1 ? p.replace(/\/+$/, "") || "/" : p;
}

function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return resolve(p);
}

function cmdline(cmd: string, args: readonly string[]): string {
  return [cmd, ...args].map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
}

async function must(deps: ServiceDeps, commands: string[], cmd: string, args: string[]): Promise<RunResult> {
  commands.push(cmdline(cmd, args));
  const r = await deps.run(cmd, args);
  if (r.code !== 0) throw new Error(`${cmdline(cmd, args)} failed: ${r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`}`);
  return r;
}

async function tryRun(deps: ServiceDeps, commands: string[], cmd: string, args: string[]): Promise<RunResult> {
  commands.push(cmdline(cmd, args));
  return deps.run(cmd, args);
}

const launchdTarget = (deps: ServiceDeps): string => `gui/${deps.uid}/${LAUNCHD_LABEL}`;

/** Parse `launchctl print` output. `loaded` is false when launchctl reports no such service. */
export function parseLaunchctlPrint(r: RunResult): { loaded: boolean; running: boolean; pid?: number; state?: string } {
  if (r.code !== 0) return { loaded: false, running: false };
  const state = /^\s*state = (.+)$/m.exec(r.stdout)?.[1]?.trim();
  const pidMatch = /^\s*pid = (\d+)$/m.exec(r.stdout);
  const pid = pidMatch ? Number(pidMatch[1]) : undefined;
  return { loaded: true, running: state === "running", ...(pid ? { pid } : {}), ...(state ? { state } : {}) };
}

/** Parse `systemctl --user show --property=LoadState,ActiveState,SubState,MainPID`. */
export function parseSystemctlShow(r: RunResult): { loaded: boolean; running: boolean; pid?: number; state?: string } {
  if (r.code !== 0) return { loaded: false, running: false };
  const props = new Map(r.stdout.split("\n").map((l) => l.trim()).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)] as const));
  const pid = Number(props.get("MainPID") ?? 0);
  const active = props.get("ActiveState");
  const sub = props.get("SubState");
  return {
    loaded: (props.get("LoadState") ?? "not-found") === "loaded",
    running: active === "active",
    ...(pid > 0 ? { pid } : {}),
    ...(active ? { state: sub ? `${active} (${sub})` : active } : {}),
  };
}

/** Bootout, then poll `launchctl print` until launchd lets go of the label (bounded). */
async function launchdBootout(deps: ServiceDeps, commands: string[], warnings: string[]): Promise<void> {
  await tryRun(deps, commands, "launchctl", ["bootout", launchdTarget(deps)]);
  for (let i = 0; i < 10; i++) {
    if (!parseLaunchctlPrint(await deps.run("launchctl", ["print", launchdTarget(deps)])).loaded) return;
    await deps.sleep(150);
  }
  warnings.push(`${LAUNCHD_LABEL} was still loaded after launchctl bootout; continuing.`);
}

function writeServiceFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp${process.pid}`;
  writeFileSync(tmp, content, { mode: 0o644 });
  renameSync(tmp, path);
}

export async function installService(opts: InstallOptions = {}, depsIn: Partial<ServiceDeps> = {}): Promise<InstallResult> {
  const deps = withDefaults(depsIn);
  const platform = platformOf(deps);
  const paths = pathsFor(platform, deps);
  const dryRun = opts.dryRun === true;

  const host = (opts.host ?? DEFAULT_HTTP_HOST).trim();
  if (host === "" || /\s/.test(host)) throw new ServiceError(`invalid --host: ${JSON.stringify(opts.host)}`);
  const port = opts.port ?? DEFAULT_HTTP_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ServiceError(`--port must be an integer from 1 to 65535: ${port}`);
  const path = normalizePath(opts.path ?? DEFAULT_HTTP_PATH);

  let defaultDir: string | undefined;
  if (opts.defaultDir !== undefined) {
    defaultDir = expandHome(opts.defaultDir, deps.homeDir);
    let isDir = false;
    try { isDir = statSync(defaultDir).isDirectory(); } catch { /* missing */ }
    if (!isDir) throw new ServiceError(`--default-dir is not a folder: ${defaultDir}`);
  }

  // Auth: a token file by default; --no-auth only on loopback.
  if (opts.noAuth && (opts.tokenFile !== undefined || opts.generateToken)) {
    throw new ServiceError("--no-auth cannot be combined with --token-file or --generate-token");
  }
  if (opts.noAuth && !isLoopbackHost(host)) {
    throw new ServiceError(`refusing --no-auth on non-loopback host ${host}; use a token file (the default) instead`);
  }
  let tokenFile: string | undefined;
  let tokenAction: TokenAction = "none";
  if (!opts.noAuth) {
    tokenFile = opts.tokenFile !== undefined ? expandHome(opts.tokenFile, deps.homeDir) : paths.defaultTokenFile;
    const exists = existsSync(tokenFile);
    if (opts.generateToken || (!exists && opts.tokenFile === undefined)) {
      tokenAction = dryRun ? "would-generate" : "generated";
    } else if (exists) {
      if (!tokenFileUsable(tokenFile)) throw new ServiceError(`token file is empty or unreadable: ${tokenFile} (pass --generate-token to replace it)`);
      tokenAction = dryRun ? "would-reuse" : "reused";
    } else {
      throw new ServiceError(`token file does not exist: ${tokenFile} (pass --generate-token to create it)`);
    }
  }
  const authEnabled = tokenFile !== undefined;

  const programArguments = [
    deps.nodePath, deps.cliPath, "mcp", "--http",
    "--host", host, "--port", String(port), "--path", path,
    ...(defaultDir !== undefined ? ["--default-dir", defaultDir] : []),
    ...(tokenFile !== undefined ? ["--token-file", tokenFile] : []),
  ];
  const spec: ServiceSpec = {
    programArguments,
    environment: serviceEnvironment(deps.env, deps.homeDir, deps.nodePath),
    workingDirectory: deps.homeDir,
    ...(paths.logPath ? { logPath: paths.logPath } : {}),
    ...(paths.errLogPath ? { errLogPath: paths.errLogPath } : {}),
  };
  const serviceFile = platform === "darwin" ? renderLaunchdPlist(spec) : renderSystemdUnit(spec);

  const commands: string[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  let running: boolean | undefined;
  let pid: number | undefined;

  if (dryRun) {
    if (platform === "darwin") {
      commands.push(cmdline("launchctl", ["bootout", launchdTarget(deps)]), cmdline("launchctl", ["bootstrap", `gui/${deps.uid}`, paths.servicePath]));
    } else {
      commands.push(
        cmdline("systemctl", ["--user", "daemon-reload"]),
        cmdline("systemctl", ["--user", "enable", SYSTEMD_UNIT_NAME]),
        cmdline("systemctl", ["--user", "restart", SYSTEMD_UNIT_NAME]),
      );
    }
  } else {
    if (tokenAction === "generated") writeTokenFile(tokenFile!, deps.randomToken);
    if (platform === "darwin") {
      mkdirSync(dirname(paths.logPath!), { recursive: true, mode: 0o700 });
      await launchdBootout(deps, commands, warnings);
      writeServiceFile(paths.servicePath, serviceFile);
      let boot = await tryRun(deps, commands, "launchctl", ["bootstrap", `gui/${deps.uid}`, paths.servicePath]);
      // launchd can still be tearing the old job down; retry briefly.
      for (let i = 0; boot.code !== 0 && i < 3; i++) {
        await deps.sleep(500);
        boot = await tryRun(deps, commands, "launchctl", ["bootstrap", `gui/${deps.uid}`, paths.servicePath]);
      }
      if (boot.code !== 0) throw new Error(`launchctl bootstrap failed: ${boot.stderr.trim() || `exit ${boot.code}`}`);
      await deps.sleep(deps.verifyDelayMs);
      const st = parseLaunchctlPrint(await deps.run("launchctl", ["print", launchdTarget(deps)]));
      running = st.running;
      pid = st.pid;
      if (!st.running) warnings.push(`The service did not stay running (state: ${st.state ?? "not loaded"}). Check ${paths.errLogPath}`);
    } else {
      writeServiceFile(paths.servicePath, serviceFile);
      await must(deps, commands, "systemctl", ["--user", "daemon-reload"]);
      await must(deps, commands, "systemctl", ["--user", "enable", SYSTEMD_UNIT_NAME]);
      // `enable --now` is a no-op on an active unit; restart picks up a new port, folder, or token (and starts a stopped unit).
      await must(deps, commands, "systemctl", ["--user", "restart", SYSTEMD_UNIT_NAME]);
      await deps.sleep(deps.verifyDelayMs);
      const st = parseSystemctlShow(await deps.run("systemctl", ["--user", "show", SYSTEMD_UNIT_NAME, "--property=LoadState,ActiveState,SubState,MainPID"]));
      running = st.running;
      pid = st.pid;
      if (!st.running) warnings.push(`The service did not stay running (state: ${st.state ?? "unknown"}). Check journalctl --user -u ${SYSTEMD_UNIT_NAME}`);
    }
  }

  if (platform === "linux") {
    notes.push(`To keep the service running after you log out, run: loginctl enable-linger ${deps.user || "$USER"}`);
    notes.push(`Logs: journalctl --user -u ${SYSTEMD_UNIT_NAME}`);
  }
  if (tokenFile !== undefined) {
    notes.push(tokenAction === "generated" || tokenAction === "would-generate"
      ? `Bearer token ${dryRun ? "would be written" : "written"} to ${tokenFile}`
      : `Using the existing bearer token in ${tokenFile}`);
  }

  return {
    platform, dryRun, servicePath: paths.servicePath, serviceFile, programArguments,
    host, port, path, ...(defaultDir !== undefined ? { defaultDir } : {}),
    authEnabled, ...(tokenFile !== undefined ? { tokenFile } : {}), tokenAction,
    ...(paths.logPath ? { logPath: paths.logPath } : {}),
    ...(paths.errLogPath ? { errLogPath: paths.errLogPath } : {}),
    commands,
    ...(running !== undefined ? { running } : {}),
    ...(pid !== undefined ? { pid } : {}),
    warnings, notes,
    tailscaleServeHint: await tailscaleServeHint({ host, port, path, authEnabled }, deps),
  };
}

export interface UninstallOptions {
  dryRun?: boolean;
}

export interface UninstallResult {
  platform: ServicePlatform;
  dryRun: boolean;
  servicePath: string;
  /** Whether a plist/unit was present (and, unless dryRun, removed). */
  removed: boolean;
  commands: string[];
  /** Kept on disk; delete it yourself if you no longer need it. */
  tokenFile?: string;
  warnings: string[];
}

function readArgs(platform: ServicePlatform, servicePath: string): string[] | undefined {
  let text: string;
  try { text = readFileSync(servicePath, "utf8"); } catch { return undefined; }
  return platform === "darwin" ? parseLaunchdProgramArguments(text) : parseSystemdExecStart(text);
}

function flag(args: readonly string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export async function uninstallService(opts: UninstallOptions = {}, depsIn: Partial<ServiceDeps> = {}): Promise<UninstallResult> {
  const deps = withDefaults(depsIn);
  const platform = platformOf(deps);
  const { servicePath } = pathsFor(platform, deps);
  const dryRun = opts.dryRun === true;
  const installed = existsSync(servicePath);
  const tokenFile = flag(readArgs(platform, servicePath) ?? [], "--token-file");
  const commands: string[] = [];
  const warnings: string[] = [];

  if (dryRun) {
    if (platform === "darwin") commands.push(cmdline("launchctl", ["bootout", launchdTarget(deps)]));
    else commands.push(cmdline("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT_NAME]), cmdline("systemctl", ["--user", "daemon-reload"]));
  } else if (platform === "darwin") {
    await launchdBootout(deps, commands, warnings);
    rmSync(servicePath, { force: true });
  } else {
    const r = await tryRun(deps, commands, "systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT_NAME]);
    if (r.code !== 0 && installed) warnings.push(`systemctl --user disable --now failed: ${r.stderr.trim() || `exit ${r.code}`}`);
    rmSync(servicePath, { force: true });
    await tryRun(deps, commands, "systemctl", ["--user", "daemon-reload"]);
  }
  return { platform, dryRun, servicePath, removed: installed, commands, ...(tokenFile !== undefined ? { tokenFile } : {}), warnings };
}

export interface ServiceStatus {
  platform: ServicePlatform;
  installed: boolean;
  running: boolean;
  pid?: number;
  /** launchd `state` or systemd `ActiveState (SubState)`. */
  state?: string;
  servicePath: string;
  host: string;
  port: number;
  path: string;
  defaultDir?: string;
  /** Whether the installed service uses a token file. Never the token itself. */
  authEnabled: boolean;
  tokenFile?: string;
  logPath?: string;
  errLogPath?: string;
  tailscaleServeHint?: TailscaleServeHint;
}

export async function serviceStatus(_opts: Record<string, never> = {}, depsIn: Partial<ServiceDeps> = {}): Promise<ServiceStatus> {
  const deps = withDefaults(depsIn);
  const platform = platformOf(deps);
  const paths = pathsFor(platform, deps);
  const installed = existsSync(paths.servicePath);
  const args = installed ? readArgs(platform, paths.servicePath) ?? [] : [];

  const live = platform === "darwin"
    ? parseLaunchctlPrint(await deps.run("launchctl", ["print", launchdTarget(deps)]))
    : parseSystemctlShow(await deps.run("systemctl", ["--user", "show", SYSTEMD_UNIT_NAME, "--property=LoadState,ActiveState,SubState,MainPID"]));

  const host = flag(args, "--host") ?? DEFAULT_HTTP_HOST;
  const portRaw = Number(flag(args, "--port"));
  const port = Number.isInteger(portRaw) && portRaw > 0 ? portRaw : DEFAULT_HTTP_PORT;
  const path = flag(args, "--path") ?? DEFAULT_HTTP_PATH;
  const defaultDir = flag(args, "--default-dir");
  const tokenFile = flag(args, "--token-file");
  const authEnabled = tokenFile !== undefined;

  return {
    platform, installed,
    running: live.running,
    ...(live.pid !== undefined ? { pid: live.pid } : {}),
    ...(live.state !== undefined ? { state: live.state } : {}),
    servicePath: paths.servicePath,
    host, port, path,
    ...(defaultDir !== undefined ? { defaultDir } : {}),
    authEnabled,
    ...(tokenFile !== undefined ? { tokenFile } : {}),
    ...(paths.logPath ? { logPath: paths.logPath } : {}),
    ...(paths.errLogPath ? { errLogPath: paths.errLogPath } : {}),
    ...(installed ? { tailscaleServeHint: await tailscaleServeHint({ host, port, path, authEnabled }, deps) } : {}),
  };
}
