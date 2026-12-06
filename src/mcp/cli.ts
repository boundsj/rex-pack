// `rex-pack mcp` and `rex-pack mcp service`: flag parsing and human-readable output.
import { parseArgs } from "node:util";
import type { loadConfig } from "../config.ts";
import type { McpHttpDeps, McpHttpOptions } from "./http.ts";
import type { InstallResult, ServiceDeps, ServiceStatus, TailscaleServeHint, UninstallResult } from "./service.ts";

/** Injectable pieces of `rex-pack mcp --http` and `rex-pack mcp service`, for tests. */
export interface McpCliDeps {
  runHttp?: (opts: McpHttpOptions, deps: McpHttpDeps) => Promise<number>;
  service?: Partial<ServiceDeps>;
}

export interface McpIo {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
  readConfig: typeof loadConfig;
  env?: NodeJS.ProcessEnv | undefined;
  mcp?: McpCliDeps | undefined;
}

const MCP_USAGE = `rex-pack mcp: serve rex-pack's commands as MCP tools.

  rex-pack mcp
      Serve over stdio, for an agent's MCP client in a Rex pane. Outside a Rex pane it serves no tools.

  rex-pack mcp --http [--host HOST] [--port PORT] [--path PATH] [--default-dir DIR] [--token-file FILE]
      Serve over Streamable HTTP until SIGINT/SIGTERM. Needs no REX_BLOCK: the first launch opens an
      on-demand Rex session. Each flag wins over its environment variable, which wins over the default.
        --host HOST          Bind address (REX_PACK_MCP_HOST, default 127.0.0.1). A non-loopback
                             host needs a bearer token.
        --port PORT          Port, 1-65535 (REX_PACK_MCP_PORT, default 7429).
        --path PATH          Endpoint path starting with / (REX_PACK_MCP_PATH, default /mcp).
        --default-dir DIR    Folder that tools' relative dir resolves against (REX_PACK_MCP_DEFAULT_DIR,
                             then config mcp.defaultDir, then ~/Developer if present, then ~).
        --token-file FILE    File holding the bearer token. Otherwise REX_PACK_MCP_TOKEN, then
                             REX_PACK_MCP_TOKEN_FILE. No token means loopback only, with no auth.

  rex-pack mcp service <install|uninstall|status> [...]
      Run the HTTP server as a launchd agent (macOS) or systemd --user unit (Linux).
      See rex-pack mcp service --help.

Exit 2 for bad flags or an unusable host, port, path, token, or default folder.`;

const MCP_SERVICE_USAGE = `rex-pack mcp service: run rex-pack mcp --http as a launchd agent (macOS) or systemd --user unit (Linux).

  rex-pack mcp service install [--host HOST] [--port PORT] [--path PATH] [--default-dir DIR]
                               [--token-file FILE] [--generate-token] [--no-auth] [--dry-run] [--json]
      Write the service file and start it. Defaults: 127.0.0.1, port 7429, path /mcp.
        --token-file FILE    Token file to use (default ~/.config/rex-pack/mcp-token, created 0600
                             with a new token when missing).
        --generate-token     Write a new token to the token file, replacing any old one.
        --no-auth            No token. Loopback hosts only.
        --dry-run            Print what would be written and run; change nothing.
  rex-pack mcp service uninstall [--dry-run] [--json]
      Stop the service and remove its file. The token file is kept.
  rex-pack mcp service status [--json]
      Whether the service is installed and running, where it listens, and its auth and logs.

The token itself is never printed. --json prints the full result as JSON.
Exit 0 ok, 2 bad flags or a service error.`;

const HTTP_ONLY_FLAGS = ["host", "port", "path", "default-dir", "token-file"] as const;

const COMMON = { help: { type: "boolean", short: "h" }, json: { type: "boolean" } } as const;
const DRY_RUN = { "dry-run": { type: "boolean" } } as const;

class CliUsageError extends Error {}

/** A port from a flag or environment variable: an integer from 1 to 65535. */
function parsePort(raw: string, source: string): number {
  const port = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new CliUsageError(`${source} must be an integer from 1 to 65535: ${JSON.stringify(raw)}`);
  }
  return port;
}

function checkPath(raw: string, source: string): string {
  if (raw.startsWith("/")) return raw;
  throw new CliUsageError(`${source} must start with /: ${JSON.stringify(raw)}`);
}

function checkNonEmpty(raw: string, source: string): string {
  if (raw.trim() === "") throw new CliUsageError(`${source} is empty`);
  return raw;
}

/** Run parseArgs, turning its errors (unknown flag, missing value, stray argument) into CliUsageError. */
function strictArgs<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }
}

const parseMcpArgs = (args: string[]) =>
  strictArgs(() =>
    parseArgs({
      args,
      strict: true,
      allowPositionals: false,
      options: {
        help: { type: "boolean", short: "h" },
        http: { type: "boolean" },
        host: { type: "string" },
        port: { type: "string" },
        path: { type: "string" },
        "default-dir": { type: "string" },
        "token-file": { type: "string" },
      },
    }),
  );

const parseInstallArgs = (args: string[]) =>
  strictArgs(() =>
    parseArgs({
      args,
      strict: true,
      allowPositionals: false,
      options: {
        ...COMMON,
        ...DRY_RUN,
        host: { type: "string" },
        port: { type: "string" },
        path: { type: "string" },
        "default-dir": { type: "string" },
        "token-file": { type: "string" },
        "generate-token": { type: "boolean" },
        "no-auth": { type: "boolean" },
      },
    }),
  );

/** The HTTP server options: a flag wins over its environment variable, which wins over the server's default. */
function httpOptions(values: ReturnType<typeof parseMcpArgs>["values"], env: NodeJS.ProcessEnv) {
  const pick = (name: "host" | "port" | "path", envName: string): [string, string] | undefined => {
    const flagValue = values[name];
    if (flagValue !== undefined) return [flagValue, `--${name}`];
    const fromEnv = env[envName];
    return fromEnv !== undefined && fromEnv !== "" ? [fromEnv, envName] : undefined;
  };
  const host = pick("host", "REX_PACK_MCP_HOST");
  const port = pick("port", "REX_PACK_MCP_PORT");
  const path = pick("path", "REX_PACK_MCP_PATH");
  const defaultDir = values["default-dir"];
  const tokenFile = values["token-file"];
  return {
    ...(host ? { host: checkNonEmpty(host[0], host[1]) } : {}),
    ...(port ? { port: parsePort(port[0], port[1]) } : {}),
    ...(path ? { path: checkPath(path[0], path[1]) } : {}),
    ...(defaultDir !== undefined ? { defaultDir: checkNonEmpty(defaultDir, "--default-dir") } : {}),
    ...(tokenFile !== undefined ? { tokenFile: checkNonEmpty(tokenFile, "--token-file") } : {}),
  };
}

export async function runMcp(args: string[], io: McpIo): Promise<number> {
  if (args[0] === "service") return await runMcpService(args.slice(1), io);
  let opts: McpHttpOptions | null;
  try {
    const { values } = parseMcpArgs(args);
    if (values.help) {
      io.stdout.write(`${MCP_USAGE}\n`);
      return 0;
    }
    if (values.http === true) opts = httpOptions(values, io.env ?? process.env);
    else {
      const given = HTTP_ONLY_FLAGS.filter((name) => values[name] !== undefined);
      if (given.length) throw new CliUsageError(`${given.map((name) => `--${name}`).join(", ")} needs --http`);
      opts = null;
    }
  } catch (error) {
    if (!(error instanceof CliUsageError)) throw error;
    io.stderr.write(`rex-pack mcp: ${error.message}\n\n${MCP_USAGE}\n`);
    return 2;
  }
  // Loaded only here, so other commands don't pay for the MCP SDK.
  if (!opts) {
    const { runMcpServer } = await import("./index.ts");
    return await runMcpServer();
  }
  const { HttpConfigError, runMcpHttpServer } = await import("./http.ts");
  const runHttp = io.mcp?.runHttp ?? runMcpHttpServer;
  const httpDeps: McpHttpDeps = { loadConfig: io.readConfig, stderr: io.stderr, ...(io.env ? { env: io.env } : {}) };
  try {
    return await runHttp(opts, httpDeps);
  } catch (error) {
    if (error instanceof HttpConfigError) {
      io.stderr.write(`rex-pack mcp: ${error.message}\n`); // Never holds the token.
      return 2;
    }
    throw error;
  }
}

async function runMcpService(rest: string[], io: McpIo): Promise<number> {
  const [sub, ...args] = rest;
  const { stdout, stderr } = io;
  const usageError = (message: string) => {
    stderr.write(`rex-pack mcp service: ${message}\n\n${MCP_SERVICE_USAGE}\n`);
    return 2;
  };
  const help = () => {
    stdout.write(`${MCP_SERVICE_USAGE}\n`);
    return 0;
  };
  if (sub === "--help" || sub === "-h" || sub === "help") return help();
  if (sub === undefined) return usageError("missing subcommand (install, uninstall, or status)");
  if (sub !== "install" && sub !== "uninstall" && sub !== "status") {
    return usageError(`unknown subcommand ${JSON.stringify(sub)}`);
  }
  const service = await import("./service.ts");
  const serviceDeps = io.mcp?.service ?? {};
  const show = <T>(json: boolean | undefined, value: T, render: (value: T) => string) => {
    stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : render(value));
    return 0;
  };
  try {
    if (sub === "install") {
      const { values } = parseInstallArgs(args);
      if (values.help) return help();
      const result = await service.installService(
        {
          ...(values.host !== undefined ? { host: checkNonEmpty(values.host, "--host") } : {}),
          ...(values.port !== undefined ? { port: parsePort(values.port, "--port") } : {}),
          ...(values.path !== undefined ? { path: checkPath(values.path, "--path") } : {}),
          ...(values["default-dir"] !== undefined
            ? { defaultDir: checkNonEmpty(values["default-dir"], "--default-dir") }
            : {}),
          ...(values["token-file"] !== undefined
            ? { tokenFile: checkNonEmpty(values["token-file"], "--token-file") }
            : {}),
          ...(values["generate-token"] ? { generateToken: true } : {}),
          ...(values["no-auth"] ? { noAuth: true } : {}),
          ...(values["dry-run"] ? { dryRun: true } : {}),
        },
        serviceDeps,
      );
      return show(values.json, result, renderInstall);
    }
    if (sub === "uninstall") {
      const { values } = strictArgs(() =>
        parseArgs({ args, strict: true, allowPositionals: false, options: { ...COMMON, ...DRY_RUN } }),
      );
      if (values.help) return help();
      const result = await service.uninstallService({ ...(values["dry-run"] ? { dryRun: true } : {}) }, serviceDeps);
      return show(values.json, result, renderUninstall);
    }
    const { values } = strictArgs(() => parseArgs({ args, strict: true, allowPositionals: false, options: COMMON }));
    if (values.help) return help();
    return show(values.json, await service.serviceStatus({}, serviceDeps), renderStatus);
  } catch (error) {
    if (error instanceof CliUsageError) return usageError(error.message);
    if (error instanceof service.ServiceError) {
      stderr.write(`rex-pack mcp service: ${error.message}\n`); // Never holds the token.
      return 2;
    }
    throw error;
  }
}

function bindUrl(o: { host: string; port: number; path: string }): string {
  const host = o.host.includes(":") && !o.host.startsWith("[") ? `[${o.host}]` : o.host;
  return `http://${host}:${o.port}${o.path}`;
}

function authLine(o: { authEnabled: boolean; tokenFile?: string }): string {
  return o.authEnabled ? `on (token file ${o.tokenFile ?? "?"})` : "off (loopback only)";
}

const runningText = (running: boolean | undefined, pid: number | undefined) =>
  running ? `yes${pid !== undefined ? ` (pid ${pid})` : ""}` : "no";

function hintLines(hint: TailscaleServeHint | undefined): string[] {
  if (!hint) return [];
  const lines = ["Tailscale:"];
  if (hint.command) lines.push(`  ${hint.command}`);
  if (hint.url) lines.push(`  URL: ${hint.url}`);
  lines.push(`  ${hint.note}`);
  return lines;
}

const TOKEN_NOTE: Record<InstallResult["tokenAction"], string> = {
  generated: " (new token written)",
  reused: " (existing token)",
  none: "",
  "would-generate": " (would write a new token)",
  "would-reuse": " (would use the existing token)",
};

function renderInstall(r: InstallResult): string {
  const lines = [
    r.dryRun ? "Dry run: nothing was written or started." : "Installed the rex-pack MCP service.",
    `  Service file: ${r.servicePath}`,
    `  URL:          ${bindUrl(r)}`,
    `  Default dir:  ${r.defaultDir ?? "(server default: ~/Developer if present, else ~)"}`,
    `  Auth:         ${authLine(r)}${r.authEnabled ? TOKEN_NOTE[r.tokenAction] : ""}`,
  ];
  if (!r.dryRun) lines.push(`  Running:      ${runningText(r.running, r.pid)}`);
  if (r.logPath) lines.push(`  Log:          ${r.logPath}`);
  if (r.errLogPath) lines.push(`  Error log:    ${r.errLogPath}`);
  if (r.dryRun && r.commands.length) lines.push("Would run:", ...r.commands.map((c) => `  ${c}`));
  lines.push(...r.warnings.map((w) => `Warning: ${w}`));
  lines.push(...r.notes.map((n) => `Note: ${n}`));
  lines.push(...hintLines(r.tailscaleServeHint));
  return `${lines.join("\n")}\n`;
}

function renderUninstall(r: UninstallResult): string {
  const removed = r.removed ? `Removed ${r.servicePath}.` : `Not installed (${r.servicePath} did not exist).`;
  const lines = [r.dryRun ? `Dry run: would remove ${r.servicePath}${r.removed ? "" : " (not installed)"}.` : removed];
  if (r.dryRun && r.commands.length) lines.push("Would run:", ...r.commands.map((c) => `  ${c}`));
  if (r.tokenFile) lines.push(`Kept the token file ${r.tokenFile}.`);
  lines.push(...r.warnings.map((w) => `Warning: ${w}`));
  return `${lines.join("\n")}\n`;
}

function renderStatus(s: ServiceStatus): string {
  const lines = [
    `Installed: ${s.installed ? `yes (${s.servicePath})` : `no (${s.servicePath})`}`,
    `Running:   ${runningText(s.running, s.pid)}${s.state ? ` [${s.state}]` : ""}`,
  ];
  if (s.installed) {
    lines.push(
      `URL:       ${bindUrl(s)}`,
      `Default:   ${s.defaultDir ?? "(server default: ~/Developer if present, else ~)"}`,
      `Auth:      ${authLine(s)}`,
    );
    if (s.logPath) lines.push(`Log:       ${s.logPath}`);
    if (s.errLogPath) lines.push(`Error log: ${s.errLogPath}`);
  }
  lines.push(...hintLines(s.tailscaleServeHint));
  return `${lines.join("\n")}\n`;
}
