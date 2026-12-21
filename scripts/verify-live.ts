#!/usr/bin/env node
// Live verification against the real Rex Server and signed-in CLIs on this machine.
// Run: REX_PACK_LIVE=1 npm run test:live -- [--http-mcp] [--update-dry-run] [--workers claude,codex]
// Works only inside a fresh mkdtemp folder and writes one receipt under .agent-artifacts/.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { DoctorReport } from "../src/doctor.ts";
import { redactSecrets } from "../src/secrets.ts";
import { UsageReportSchema } from "../src/usage/types.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(REPO, "dist", "cli.js");
const SKILL = join(REPO, "skills", "rex-pack", "SKILL.md");
const TASK = "Include LIVE_OK in your report and do nothing else.";

if (process.env.REX_PACK_LIVE !== "1") {
  console.log(`verify-live: skipped. This suite drives real Rex panes and signed-in CLIs, so it never runs by default.
Run it on a machine with Rex and signed-in workers:
  REX_PACK_LIVE=1 npm run test:live -- --http-mcp --update-dry-run [--workers claude,codex]
See docs/live-verification.md.`);
  process.exit(0);
}

const { values: flags } = parseArgs({
  options: {
    matrix: { type: "boolean" },
    "http-mcp": { type: "boolean" },
    "update-dry-run": { type: "boolean" },
    workers: { type: "string" },
  },
});
const workers = (flags.workers ?? "")
  .split(",")
  .map((w) => w.trim())
  .filter(Boolean);

const RECEIPT = flags.matrix
  ? join(process.cwd(), "live.json")
  : join(REPO, ".agent-artifacts", "reduce-reuse-recycle", "live-verify.json");
type Check = { name: string; ok: boolean; ms: number; detail: string };
const checks: Check[] = [];
let rex: DoctorReport | null = null;
let delivery: string | undefined;
const workerRuns: Array<{ worker: string; transport: "host" | "pane" }> = [];
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-live-")));
const childEnv = { ...process.env };
delete childEnv.REX_PACK_MCP_TOKEN;
delete childEnv.REX_PACK_MCP_TOKEN_FILE;

async function check(name: string, body: () => Promise<string | undefined>): Promise<void> {
  const started = performance.now();
  let ok = true;
  let detail: string;
  try {
    detail = (await body()) ?? "ok";
  } catch (error) {
    ok = false;
    detail = error instanceof Error ? error.message : String(error);
  }
  const ms = Math.round(performance.now() - started);
  const clean = redactSecrets(detail).slice(0, 400);
  checks.push({ name, ok, ms, detail: clean });
  console.log(`${ok ? "pass" : "FAIL"} ${name} (${ms}ms)${ok ? "" : `: ${clean}`}`);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

type Exec = { code: number; stdout: string; stderr: string };
function exec(cmd: string, args: string[], timeoutMs = 60_000): Promise<Exec> {
  return new Promise((resolve) => {
    const opts = { cwd: scratch, env: childEnv, timeout: timeoutMs, maxBuffer: 32 << 20 };
    execFile(cmd, args, opts, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

const cli = (args: string[], timeoutMs?: number) => exec(process.execPath, [CLI, ...args], timeoutMs);

function assertNoSecrets(label: string, text: string): void {
  assert(redactSecrets(text) === text, `${label} output contains credential-shaped text`);
}

function parseJson(label: string, r: Exec): unknown {
  assert(r.code === 0, `${label} exited ${r.code}: ${r.stderr.slice(0, 300)}`);
  assertNoSecrets(label, r.stdout + r.stderr);
  return JSON.parse(r.stdout);
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  await once(server, "close");
  assert(address !== null && typeof address !== "string", "no TCP port");
  return address.port;
}

async function preflight(): Promise<void> {
  await check("doctor --json", async () => {
    const result = await cli(["doctor", "--json"]);
    assertNoSecrets("doctor", result.stdout + result.stderr);
    rex = JSON.parse(result.stdout) as DoctorReport;
    assert(result.code === 0 && rex.cli && rex.server && rex.pane, "Rex CLI or server unavailable");
    assert(rex.capabilities.activeArea !== null && rex.capabilities.input !== null, "incomplete terminal probes");
    if (flags.matrix) {
      assert(
        rex.cli.version === childEnv.MATRIX_CLI_VERSION && rex.server.version === childEnv.MATRIX_SERVER_VERSION,
        "unexpected Rex pair",
      );
      assert(
        typeof rex.capabilities.activeArea === "boolean" && typeof rex.capabilities.input === "boolean",
        "unknown capabilities",
      );
      assert(
        Number.isInteger(rex.cli.apiRevision) && Number.isInteger(rex.server.apiRevision),
        "missing API revisions",
      );
      if (childEnv.MATRIX_DIR) {
        childEnv.MATRIX_SUBMIT = rex.pane.submit;
        childEnv.MATRIX_CAPTURE = rex.pane.capture;
      }
      if (rex.cli.apiRevision === 31 && rex.server.apiRevision === 41)
        assert(
          rex.capabilities.activeArea && rex.pane.capture === "active" && rex.pane.submit === "type-echo-enter",
          "wrong mixed path",
        );
    }
    return `CLI ${rex.cli.version}, server ${rex.server.version}, ${rex.pane.capture}, ${rex.pane.submit}`;
  });
  if (flags.matrix && checks.some((c) => !c.ok)) return;
  if (process.env.REX_BLOCK) {
    await check("rex whoami --json", async () => {
      const r = await exec("rex", ["whoami", "--json"]);
      assert(r.code === 0, `rex whoami exited ${r.code}: ${r.stderr.slice(0, 200)}`);
      JSON.parse(r.stdout);
      return undefined;
    });
  }
  await check("workers --check", async () => {
    const list = parseJson("workers --check", await cli(["workers", "--check"], 120_000));
    assert(Array.isArray(list) && list.length > 0, "no workers listed");
    if (flags.matrix)
      for (const name of workers) {
        const worker = list.find((w) => w.name === name);
        assert(
          worker?.installed &&
            worker.check?.status === "signed_in" &&
            ((name !== "opus" && name !== "claude") || worker.check.ready === true),
          `${name} not ready`,
        );
      }
    return `${list.length} workers`;
  });
  await check("usage --json", async () => {
    const report = UsageReportSchema.parse(parseJson("usage --json", await cli(["usage", "--json"], 120_000)));
    return `${report.groups.length} usage groups`;
  });
  if (flags["update-dry-run"]) {
    await check("update --local --dry-run --json", async () => {
      const plan = parseJson("update", await cli(["update", "--local", "--dry-run", "--json"], 180_000));
      const p = plan as { dryRun?: unknown; hosts?: unknown[] };
      assert(p.dryRun === true, "update plan is not marked dryRun");
      assert(Array.isArray(p.hosts) && p.hosts.length > 0, "update plan lists no hosts");
      return `${p.hosts.length} hosts planned`;
    });
  }
}

async function httpMcp(): Promise<void> {
  const token = `live-${crypto.randomUUID()}`;
  const tokenFile = join(scratch, "mcp-token");
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  const port = await freePort();
  const args = [CLI, "mcp", "--http", "--port", String(port), "--token-file", tokenFile];
  const child = spawn(process.execPath, args, { cwd: scratch, env: childEnv, stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  let stderr = "";
  let url = "";
  let client: Client | null = null;
  try {
    await check("mcp --http starts", async () => {
      url = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no "listening on" line:\n${stderr}`)), 15_000);
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr += chunk;
          const match = /listening on (\S+)/.exec(stderr);
          if (match?.[1]) {
            clearTimeout(timer);
            resolve(match[1]);
          }
        });
        child.on("exit", (code) => reject(new Error(`exited ${code} before listening:\n${stderr}`)));
      });
      return url;
    });
    if (!url) return;
    await check("mcp --http rejects a missing token (401)", async () => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      assert(res.status === 401, `expected 401, got ${res.status}`);
      return undefined;
    });
    await check("mcp --http accepts the token file credential", async () => {
      const transport = new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      });
      client = new Client({ name: "rex-pack-live", version: "0.0.0" });
      await client.connect(transport);
      return undefined;
    });
    const c = client as Client | null;
    if (c) {
      const call = async (name: string) => {
        const result = await c.callTool({ name, arguments: {} });
        const content = result.content as Array<{ type: string; text?: string }>;
        const text = content.map((p) => p.text ?? "").join("");
        assert(result.isError !== true, `${name} returned an error: ${text.slice(0, 300)}`);
        assertNoSecrets(name, text);
        return text;
      };
      await check("mcp help matches SKILL.md", async () => {
        assert((await call("help")) === readFileSync(SKILL, "utf8"), "help text differs from skills/rex-pack/SKILL.md");
        return undefined;
      });
      await check("mcp workers", async () => `${(await call("workers")).length} bytes`);
      await check("mcp usage", async () => `${(await call("usage")).length} bytes`);
      await c.close();
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await check("mcp --http exits cleanly on SIGTERM", async () => {
      const [code, signal] = await exited;
      assert(code === 0 || signal === "SIGTERM", `exit code ${code}, signal ${signal}`);
      assert(!stderr.includes(token), "server stderr echoed the bearer token");
      return `code ${code}, signal ${signal}`;
    });
  }
}

async function workerRoundTrip(worker: string): Promise<void> {
  const dir = mkdtempSync(join(scratch, `${worker}-`));
  let job: { id?: string; block_id?: string | null; transport?: string } = {};
  await check(`run ${worker}`, async () => {
    const r = await cli(
      ["run", "--keep", "-w", worker, "-d", dir, "--trust", "-t", TASK, "--timeout", "120s"],
      240_000,
    );
    assertNoSecrets(`run ${worker}`, r.stdout + r.stderr);
    const split = r.stdout.indexOf("\n}\n");
    job = JSON.parse(split === -1 ? r.stdout : r.stdout.slice(0, split + 2));
    assert(job.transport === "host" || job.transport === "pane", "job has no recognized transport");
    const report = split === -1 ? "" : r.stdout.slice(split + 3);
    assert(r.code === 0, `exited ${r.code}: ${r.stderr.slice(0, 300)}`);
    assert(/^Model:/m.test(report), "report has no Model: line");
    const local = join(dir, "result.md");
    const text = existsSync(local) ? readFileSync(local, "utf8") : report;
    assert(text.includes("LIVE_OK"), "LIVE_OK not found in result.md");
    assert(job.id, "run returned no job ID");
    if (flags.matrix) {
      assert(job.transport === (worker === "agy" || worker === "codex" ? "pane" : "host"), "wrong worker transport");
      if (childEnv.MATRIX_DIR) {
        const trace = readFileSync(join(childEnv.MATRIX_DIR, "delivery"), "utf8").trim().split("\n");
        const events = trace.map((line) => {
          const [block, event] = line.split(" ");
          assert(block === job.block_id, "prompt went to another pane");
          return event;
        });
        const expected =
          rex?.pane?.submit === "atomic"
            ? "atomic"
            : rex?.pane?.capture === "active"
              ? "type active-echo enter"
              : "type enter";
        assert(events.join(" ") === expected, `expected one prompt via ${expected}`);
        delivery = expected;
      }
    }
    workerRuns.push({ worker, transport: job.transport });
    return `job ${job.id}`;
  });
  if (!job.id) return;
  let closed = false;
  await check(`result ${worker} closed its pane`, async () => {
    assert(job.block_id, "run --keep returned no pane ID");
    const result = await cli(["result", job.id ?? ""]);
    assertNoSecrets("result", result.stdout + result.stderr);
    assert(result.code === 0, "result failed to collect the report");
    const r = await exec("rex", ["block", "inspect", "--autostart=false", "--json", "--", job.block_id]);
    assert(r.code === 3, `could not confirm pane closure (inspect exited ${r.code})`);
    closed = true;
    return undefined;
  });
  await check(`cleanup ${worker}`, async () => {
    const r = await cli(["cleanup", job.id ?? "", ...(closed ? ["--done"] : [])]);
    assert(r.code === 0, `cleanup exited ${r.code}: ${r.stderr.slice(0, 300)}`);
    if (!closed && job.block_id) {
      const after = await exec("rex", ["block", "inspect", "--autostart=false", "--json", "--", job.block_id]);
      assert(after.code === 3, "cleanup could not confirm pane closure");
    }
    return undefined;
  });
}

async function gitSha(): Promise<string | null> {
  const r = await exec("git", ["-C", REPO, "rev-parse", "HEAD"]);
  return r.code === 0 ? r.stdout.trim() : null;
}

const sha = await gitSha();
const status = await exec("git", ["-C", REPO, "status", "--porcelain"]);
try {
  assert(existsSync(CLI), "dist/cli.js is missing; run npm run build");
  if (flags.matrix)
    assert(
      sha && status.code === 0 && !status.stdout && childEnv.REX_BLOCK && childEnv.REX_SESSION,
      "missing matrix parent or clean commit",
    );
  await preflight();
  const proceed = () => !flags.matrix || checks.every((c) => c.ok);
  if (flags["http-mcp"] && proceed()) await httpMcp();
  for (const worker of workers) {
    if (!proceed()) break;
    await workerRoundTrip(worker);
  }
} catch (error) {
  if (!flags.matrix) throw error;
  await check("matrix verifier", async () => {
    throw error;
  });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

const failed = checks.filter((c) => !c.ok).length;
const receipt = {
  timestamp: new Date().toISOString(),
  gitSha: sha,
  gitDirty: status.code === 0 ? status.stdout.length > 0 : null,
  platform: `${process.platform}-${process.arch}`,
  rex,
  workerRuns,
  delivery,
  node: process.version,
  flags: { httpMcp: flags["http-mcp"] === true, updateDryRun: flags["update-dry-run"] === true, workers },
  passed: checks.length - failed,
  failed,
  checks,
};
const body = `${JSON.stringify(receipt, null, 2)}\n`;
assertNoSecrets("receipt", body);
mkdirSync(join(RECEIPT, ".."), { recursive: true });
writeFileSync(RECEIPT, body, { flag: flags.matrix ? "wx" : "w" });
console.log(`verify-live: ${receipt.passed} passed, ${failed} failed; receipt at ${RECEIPT}`);
process.exitCode = failed ? 1 : 0;
