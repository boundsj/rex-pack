// Shared real-process MCP harness: start `rex-pack mcp` over stdio or `rex-pack mcp --http` as a
// child process, connect a real SDK Client, and tear everything down when the test ends.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const REPO = fileURLToPath(new URL("../../", import.meta.url));
export const DIST_CLI = join(REPO, "dist", "cli.js");

/** A fresh real (symlink-resolved) temp folder, removed after the test. */
export function tempDir(t: TestContext, prefix = "rex-pack-test-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export interface McpChildOptions {
  /** The CLI entry to run with Node (default: the built dist/cli.js). */
  cli?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface StdioMcp {
  client: Client;
  child: ChildProcess;
  stderr: () => string;
  /** Close the client (stdin EOF) and wait for the server to exit. */
  close: () => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export async function startStdioMcp(t: TestContext, opts: McpChildOptions = {}): Promise<StdioMcp> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [opts.cli ?? DIST_CLI, "mcp"],
    cwd: opts.cwd ?? REPO,
    stderr: "pipe",
    env: stringEnv(opts.env ?? process.env),
  });
  let stderr = "";
  transport.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString();
  });
  const client = new Client({ name: "rex-pack-test", version: "0.0.0" });
  await client.connect(transport);
  const child = (transport as unknown as { _process: ChildProcess })._process;
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  let closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | null = null;
  const close = () => {
    closed ??= client.close().then(async () => {
      const [code, signal] = await exited;
      return { code, signal };
    });
    return closed;
  };
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) await close();
  });
  return { client, child, stderr: () => stderr, close };
}

export interface HttpMcpOptions extends McpChildOptions {
  /** Bearer token written to a 0600 token file and passed with --token-file. Null: supply credentials via env or extraArgs. */
  token?: string | null;
  host?: string;
  /** Default: a port that was free a moment ago (the CLI refuses --port 0). */
  port?: number;
  path?: string;
  defaultDir?: string;
  extraArgs?: string[];
  /** How long to wait for the "listening on" line (default 15s). */
  startupMs?: number;
}

export interface HttpMcp {
  url: string;
  child: ChildProcess;
  stderr: () => string;
  /** A connected client; `token` overrides the server's token (null sends no Authorization). */
  connect: (token?: string | null, headers?: Record<string, string>) => Promise<Client>;
  /** Send SIGTERM and wait for the server to exit. */
  stop: () => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export async function startHttpMcp(t: TestContext, opts: HttpMcpOptions = {}): Promise<HttpMcp> {
  const startupMs = opts.startupMs ?? 15_000;
  const port = opts.port ?? (await freePort());
  const args = [opts.cli ?? DIST_CLI, "mcp", "--http", "--port", String(port), ...(opts.extraArgs ?? [])];
  if (opts.host) args.push("--host", opts.host);
  if (opts.path) args.push("--path", opts.path);
  if (opts.defaultDir) args.push("--default-dir", opts.defaultDir);
  const token = opts.token === undefined ? "test-token-0123456789abcdef" : opts.token;
  if (token !== null) {
    const file = join(tempDir(t, "rex-pack-mcp-token-"), "token");
    writeFileSync(file, `${token}\n`, { mode: 0o600 });
    args.push("--token-file", file);
  }
  const child = spawn(process.execPath, args, {
    cwd: opts.cwd ?? REPO,
    env: opts.env ?? process.env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  const clients: Client[] = [];
  let stopped: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | null = null;
  const stop = () => {
    stopped ??= (async () => {
      await Promise.allSettled(clients.map((c) => c.close()));
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      const [code, signal] = await exited;
      return { code, signal };
    })();
    return stopped;
  };
  // Registered before startup can fail or hang, so the child never outlives the test.
  t.after(async () => {
    await stop();
  });
  let stderr = "";
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`mcp --http did not report listening within ${startupMs}ms:\n${stderr}`));
    }, startupMs);
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
      const match = /listening on (\S+)/.exec(stderr);
      if (match?.[1]) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      reject(new Error(`mcp --http exited ${code} before listening:\n${stderr}`));
    });
  });
  const connect = async (as: string | null = token, headers: Record<string, string> = {}) => {
    const auth: Record<string, string> = as === null ? {} : { Authorization: `Bearer ${as}` };
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { ...auth, ...headers } },
    });
    const client = new Client({ name: "rex-pack-test", version: "0.0.0" });
    await client.connect(transport);
    clients.push(client);
    return client;
  };
  return { url, child, stderr: () => stderr, connect, stop };
}

/** A loopback port the OS just handed out and released. */
export async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  await once(server, "close");
  if (address === null || typeof address === "string") throw new Error("no TCP port");
  return address.port;
}

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined));
}
