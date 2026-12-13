// `rex-pack mcp` and `rex-pack mcp service`: flag parsing and human-readable output.
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import type { loadConfig } from "../config.ts";
import { detectRenderOptions } from "../ui/format.ts";
import { type HelpDoc, renderHelp } from "../ui/help.ts";
import { formatHttpUrl } from "./auth.ts";
import type { McpHttpDeps, McpHttpOptions } from "./http.ts";
import type { InstallResult, ServiceDeps, ServiceStatus, TailscaleServeHint, UninstallResult } from "./service.ts";

export interface McpCliDeps {
  runHttp?: (opts: McpHttpOptions, deps: McpHttpDeps) => Promise<number>;
  service?: Partial<ServiceDeps>;
}

interface McpIo {
  stdout: { write(chunk: string): unknown; isTTY?: boolean | undefined; columns?: number | undefined };
  stderr: { write(chunk: string): unknown; isTTY?: boolean | undefined; columns?: number | undefined };
  readConfig: typeof loadConfig;
  env?: NodeJS.ProcessEnv | undefined;
  mcp?: McpCliDeps | undefined;
}

const MCP_HELP_DOC: HelpDoc = {
  name: "rex-pack mcp",
  tagline: "serve rex-pack's commands as MCP tools.",
  sections: [
    {
      title: "Modes",
      entries: [
        {
          prefix: "rex-pack",
          command: "mcp",
          summary: "Serve over stdio for an agent's MCP client in a Rex pane. Outside a Rex pane it serves no tools.",
        },
        {
          prefix: "rex-pack",
          command: "mcp --http",
          args: "[--host HOST] [--port PORT] [--path PATH] [--default-dir DIR] [--token-file FILE]",
          summary:
            "Serve over Streamable HTTP until SIGINT/SIGTERM. Needs no REX_BLOCK (opens an on-demand Rex session).",
        },
        {
          prefix: "rex-pack",
          command: "mcp service",
          args: "<install|uninstall|status> [...]",
          summary:
            "Run the HTTP server as a launchd agent (macOS) or systemd --user unit (Linux). See `mcp service --help`.",
        },
      ],
    },
    {
      title: "HTTP Flags",
      note: "flag > env var > default",
      entries: [
        {
          prefix: "",
          command: "--host",
          args: "HOST",
          summary: "Bind address (REX_PACK_MCP_HOST, default 127.0.0.1).",
        },
        { prefix: "", command: "--port", args: "PORT", summary: "Port, 1-65535 (REX_PACK_MCP_PORT, default 7429)." },
        {
          prefix: "",
          command: "--path",
          args: "PATH",
          summary: "Endpoint path starting with / (REX_PACK_MCP_PATH, default /mcp).",
        },
        {
          prefix: "",
          command: "--default-dir",
          args: "DIR",
          summary: "Base folder for relative tool paths (REX_PACK_MCP_DEFAULT_DIR, config, ~/Developer, ~).",
        },
        {
          prefix: "",
          command: "--token-file",
          args: "FILE",
          summary:
            "Private bearer token file (0600). Required even on loopback unless REX_PACK_MCP_TOKEN or REX_PACK_MCP_TOKEN_FILE is set.",
        },
      ],
    },
  ],
  notes: [{ label: "Exit codes", text: "2 for bad flags or an unusable host, port, path, token, or default folder." }],
};

const MCP_SERVICE_HELP_DOC: HelpDoc = {
  name: "rex-pack mcp service",
  tagline: "run rex-pack mcp --http as a launchd agent (macOS) or systemd --user unit (Linux).",
  sections: [
    {
      title: "Commands",
      entries: [
        {
          prefix: "rex-pack mcp service",
          command: "install",
          args: "[--host HOST] [--port PORT] [--path PATH] [--default-dir DIR] [--token-file FILE] [--generate-token] [--dry-run] [--json]",
          summary:
            "Write the service file and start it. Defaults: 127.0.0.1, port 7429, path /mcp, token at ~/.config/rex-pack/mcp-token (0600).",
        },
        {
          prefix: "rex-pack mcp service",
          command: "uninstall",
          args: "[--dry-run] [--json]",
          summary: "Stop the service and remove its file. The token file is kept.",
        },
        {
          prefix: "rex-pack mcp service",
          command: "status",
          args: "[--json]",
          summary: "Whether the service is installed and running, where it listens, and its auth and logs.",
        },
      ],
    },
  ],
  notes: [
    { label: "Security", text: "The token itself is never printed. All HTTP binds require authentication." },
    { label: "Exit codes", text: "0 ok · 2 bad flags or a service error" },
  ],
};

const renderMcpHelp = (
  doc: HelpDoc,
  io: McpIo,
  stream: { isTTY?: boolean | undefined; columns?: number | undefined },
) => renderHelp(doc, detectRenderOptions(io.env ?? process.env, stream, undefined, { forceColor: true }));

const bool = { type: "boolean" } as const;
const BIND = {
  host: { type: "string" },
  port: { type: "string" },
  path: { type: "string" },
  "default-dir": { type: "string" },
  "token-file": { type: "string" },
} as const;
const BIND_ENV = { host: "REX_PACK_MCP_HOST", port: "REX_PACK_MCP_PORT", path: "REX_PACK_MCP_PATH" } as const;
const COMMON = { help: { ...bool, short: "h" }, json: bool } as const;
const SERVICE_FLAGS = {
  install: { ...COMMON, ...BIND, "dry-run": bool, "generate-token": bool, "no-auth": bool },
  uninstall: { ...COMMON, "dry-run": bool },
  status: COMMON,
} as const;

class CliUsageError extends Error {}

function parse<T extends ParseArgsOptionsConfig>(args: string[], options: T) {
  try {
    return parseArgs({ args, strict: true, allowPositionals: false, options });
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }
}

/** Bind flags, each checked; with `env`, host/port/path fall back to their environment variables. */
function bindOptions(values: Record<string, unknown>, env?: NodeJS.ProcessEnv) {
  const raw = (name: keyof typeof BIND): [string, string] | undefined => {
    const value = values[name];
    if (typeof value === "string") return [value, `--${name}`];
    const fromEnv = name in BIND_ENV && env ? env[BIND_ENV[name as keyof typeof BIND_ENV]] : undefined;
    return fromEnv ? [fromEnv, BIND_ENV[name as keyof typeof BIND_ENV]] : undefined;
  };
  const check = (name: keyof typeof BIND, ok: (v: string) => boolean, rule: string) => {
    const found = raw(name);
    if (found && !ok(found[0])) throw new CliUsageError(`${found[1]} ${rule}: ${JSON.stringify(found[0])}`);
    return found?.[0];
  };
  const nonEmpty = (v: string) => v.trim() !== "";
  const host = check("host", nonEmpty, "is empty");
  const port = check(
    "port",
    (v) => /^\d+$/.test(v.trim()) && +v >= 1 && +v <= 65535,
    "must be an integer from 1 to 65535",
  );
  const picked = {
    host,
    port: port === undefined ? undefined : Number(port.trim()),
    path: check("path", (v) => v.startsWith("/"), "must start with /"),
    defaultDir: check("default-dir", nonEmpty, "is empty"),
    tokenFile: check("token-file", nonEmpty, "is empty"),
  };
  return Object.fromEntries(Object.entries(picked).filter(([, v]) => v !== undefined)) as McpHttpOptions;
}

export async function runMcp(args: string[], io: McpIo): Promise<number> {
  if (args[0] === "service") return await runMcpService(args.slice(1), io);
  let opts: McpHttpOptions | null = null;
  try {
    const { values } = parse(args, { help: COMMON.help, http: bool, ...BIND });
    if (values.help) {
      io.stdout.write(`${renderMcpHelp(MCP_HELP_DOC, io, io.stdout)}\n`);
      return 0;
    }
    const given = Object.keys(BIND).filter((name) => values[name as keyof typeof BIND] !== undefined);
    if (!values.http && given.length)
      throw new CliUsageError(`${given.map((name) => `--${name}`).join(", ")} needs --http`);
    if (values.http) opts = bindOptions(values, io.env ?? process.env);
  } catch (error) {
    if (!(error instanceof CliUsageError)) throw error;
    io.stderr.write(`rex-pack mcp: ${error.message}\n\n${renderMcpHelp(MCP_HELP_DOC, io, io.stderr)}\n`);
    return 2;
  }
  if (!opts) return await (await import("./index.ts")).runMcpServer();
  const { HttpConfigError, runMcpHttpServer } = await import("./http.ts");
  const httpDeps: McpHttpDeps = { loadConfig: io.readConfig, stderr: io.stderr, ...(io.env ? { env: io.env } : {}) };
  try {
    return await (io.mcp?.runHttp ?? runMcpHttpServer)(opts, httpDeps);
  } catch (error) {
    if (!(error instanceof HttpConfigError)) throw error;
    io.stderr.write(`rex-pack mcp: ${error.message}\n`);
    return 2;
  }
}

async function runMcpService([sub, ...args]: string[], io: McpIo): Promise<number> {
  const { stdout, stderr, mcp } = io;
  const usageError = (message: string) => {
    stderr.write(`rex-pack mcp service: ${message}\n\n${renderMcpHelp(MCP_SERVICE_HELP_DOC, io, stderr)}\n`);
    return 2;
  };
  const help = () => {
    stdout.write(`${renderMcpHelp(MCP_SERVICE_HELP_DOC, io, stdout)}\n`);
    return 0;
  };
  if (sub === "--help" || sub === "-h" || sub === "help") return help();
  if (sub === undefined) return usageError("missing subcommand (install, uninstall, or status)");
  if (sub !== "install" && sub !== "uninstall" && sub !== "status")
    return usageError(`unknown subcommand ${JSON.stringify(sub)}`);
  const service = await import("./service.ts");
  const deps = mcp?.service ?? {};
  try {
    const { values } = parse(args, SERVICE_FLAGS[sub]);
    const v = values as Record<string, unknown>;
    if (v.help) return help();
    const flags = { ...(v["dry-run"] ? { dryRun: true } : {}) };
    const install = {
      ...bindOptions(v),
      ...flags,
      ...(v["generate-token"] ? { generateToken: true } : {}),
      ...(v["no-auth"] ? { noAuth: true } : {}),
    };
    const result =
      sub === "install"
        ? renderOr(await service.installService(install, deps), renderInstall)
        : sub === "uninstall"
          ? renderOr(await service.uninstallService(flags, deps), renderUninstall)
          : renderOr(await service.serviceStatus({}, deps), renderStatus);
    stdout.write(v.json ? `${JSON.stringify(result.value, null, 2)}\n` : result.text());
    return 0;
  } catch (error) {
    if (error instanceof CliUsageError) return usageError(error.message);
    if (!(error instanceof service.ServiceError)) throw error;
    stderr.write(`rex-pack mcp service: ${error.message}\n`);
    return 2;
  }
}

const renderOr = <T>(value: T, render: (value: T) => string) => ({ value, text: () => render(value) });
const authLine = (o: { authEnabled: boolean; tokenFile?: string }) =>
  o.authEnabled ? `on (token file ${o.tokenFile ?? "?"})` : "off (unsupported, reinstall the service with a token)";
const runningText = (running: boolean | undefined, pid: number | undefined) =>
  running ? `yes${pid !== undefined ? ` (pid ${pid})` : ""}` : "no";
const SERVER_DEFAULT = "(server default: ~/Developer if present, else ~)";
const hintLines = (h?: TailscaleServeHint) =>
  h
    ? ["Tailscale:", ...(h.command ? [`  ${h.command}`] : []), ...(h.url ? [`  URL: ${h.url}`] : []), `  ${h.note}`]
    : [];
const would = (r: { dryRun: boolean; commands: string[] }) =>
  r.dryRun && r.commands.length ? ["Would run:", ...r.commands.map((c) => `  ${c}`)] : [];
const logLines = (r: { logPath?: string; errLogPath?: string }, pad: string, width: number) => [
  ...(r.logPath ? [`${pad}${"Log:".padEnd(width)}${r.logPath}`] : []),
  ...(r.errLogPath ? [`${pad}${"Error log:".padEnd(width)}${r.errLogPath}`] : []),
];
const TOKEN_NOTE: Record<InstallResult["tokenAction"], string> = {
  generated: " (new token written)",
  reused: " (existing token)",
  "would-generate": " (would write a new token)",
  "would-reuse": " (would use the existing token)",
};

function renderInstall(r: InstallResult): string {
  return `${[
    r.dryRun ? "Dry run: nothing was written or started." : "Installed the rex-pack MCP service.",
    `  Service file: ${r.servicePath}`,
    `  URL:          ${formatHttpUrl(r)}`,
    `  Default dir:  ${r.defaultDir ?? SERVER_DEFAULT}`,
    `  Auth:         ${authLine(r)}${TOKEN_NOTE[r.tokenAction]}`,
    ...(r.dryRun ? [] : [`  Running:      ${runningText(r.running, r.pid)}`]),
    ...logLines(r, "  ", 14),
    ...would(r),
    ...r.warnings.map((w) => `Warning: ${w}`),
    ...r.notes.map((n) => `Note: ${n}`),
    ...hintLines(r.tailscaleServeHint),
  ].join("\n")}\n`;
}

function renderUninstall(r: UninstallResult): string {
  const done = r.removed ? `Removed ${r.servicePath}.` : `Not installed (${r.servicePath} did not exist).`;
  const head = r.dryRun ? `Dry run: would remove ${r.servicePath}${r.removed ? "" : " (not installed)"}.` : done;
  const kept = r.tokenFile ? [`Kept the token file ${r.tokenFile}.`] : [];
  return `${[head, ...would(r), ...kept, ...r.warnings.map((w) => `Warning: ${w}`)].join("\n")}\n`;
}

function renderStatus(s: ServiceStatus): string {
  const details = [
    `URL:       ${formatHttpUrl(s)}`,
    `Default:   ${s.defaultDir ?? SERVER_DEFAULT}`,
    `Auth:      ${authLine(s)}`,
  ];
  return `${[
    `Installed: ${s.installed ? "yes" : "no"} (${s.servicePath})`,
    `Running:   ${runningText(s.running, s.pid)}${s.state ? ` [${s.state}]` : ""}`,
    ...(s.installed ? [...details, ...logLines(s, "", 11)] : []),
    ...hintLines(s.tailscaleServeHint),
  ].join("\n")}\n`;
}
