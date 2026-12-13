import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { inspectBlock } from "../src/rex.ts";
import { runSupervised } from "../src/sys/process.ts";
import { run } from "../src/sys/rex-command.ts";
import { rexReleaseManifestUrl } from "../src/update/types.ts";

const repo = realpathSync(join(import.meta.dirname, ".."));
const pairs = ["stable-stable", "preview-preview", "stable-preview"] as const;
type Pair = (typeof pairs)[number];
type Channel = "stable" | "preview";
type Release = { version: string; sha256: string; bin: string };
const config = {
  retry: { usageLimits: false, afterInterruption: false },
  workers: {
    agy: { model: "gemini-4-neon-medium", transport: "pane" },
    codex: { transport: "pane" },
    "codex-host": { use: "codex", transport: "structured" },
    opus: { use: "claude", model: "claude-opus-5-5", transport: "structured" },
  },
};

function download(url: string) {
  return execFileSync("/usr/bin/curl", ["-q", "--proto", "=https", "-fsSL", "--max-time", "60", url], {
    env: {},
    maxBuffer: 64 << 20,
  });
}

export function release(dir: string, channel: Channel, get = download): Release {
  const manifest = z
    .object({
      product: z.literal("rex"),
      channel: z.literal(channel),
      version: z.string().regex(/^\d+\.\d+\.\d+(-[\w.-]+)?$/),
      commit: z.string().regex(/^[a-f0-9]{40}$/),
      artifacts: z.array(
        z.object({
          os: z.string(),
          arch: z.string(),
          filename: z.string(),
          downloadUrl: z.string(),
          sha256: z.string(),
        }),
      ),
    })
    .parse(JSON.parse(get(rexReleaseManifestUrl(channel)).toString()));
  const name = "rex-darwin-arm64.zip";
  const matches = manifest.artifacts.filter((a) => a.os === "darwin" && a.arch === "arm64" && a.filename === name);
  const artifact = matches[0];
  assert(artifact && matches.length === 1, "missing or ambiguous macOS arm64 archive");
  const url = `https://blob.superlogical.com/download/rex/${channel}/${manifest.commit}/${name}`;
  assert.equal(artifact.downloadUrl, url);
  const data = get(url);
  assert.equal(createHash("sha256").update(data).digest("hex"), artifact.sha256, "archive checksum mismatch");
  const folder = join(dir, channel);
  mkdirSync(folder);
  const bin = join(folder, "rex");
  const zip = join(folder, name);
  writeFileSync(zip, data);
  const bytes = execFileSync("/usr/bin/unzip", ["-p", zip, "rex"], { env: {}, maxBuffer: 128 << 20 });
  writeFileSync(bin, bytes, { flag: "wx", mode: 0o700 });
  return { version: manifest.version, sha256: artifact.sha256, bin };
}

function environment(dir: string, runtime: string, cli: Release): NodeJS.ProcessEnv {
  const { HOME, USER, LOGNAME, LANG, PATH, SHELL } = process.env;
  const rexConfig = join(dir, "rex.lua");
  const packConfig = join(dir, "config.json");
  mkdirSync(join(runtime, "tmp"));
  mkdirSync(join(dir, "server-state"));
  writeFileSync(rexConfig, "-- private matrix server\n");
  writeFileSync(packConfig, JSON.stringify(config));
  return {
    HOME,
    USER,
    LOGNAME,
    LANG,
    SHELL,
    PATH: `${dirname(cli.bin)}:${PATH}`,
    TMPDIR: join(runtime, "tmp"),
    REX_RUNTIME_DIR: runtime,
    REX_AUTOSTART: "false",
    REX_CONFIG: rexConfig,
    REX_PACK_CONFIG: packConfig,
    REX_PACK_STATE_DIR: join(dir, "state"),
    REX_PACK_LIVE: "1",
  };
}

async function checkServer(env: NodeJS.ProcessEnv, pid: number, version: string, signal: AbortSignal, empty: boolean) {
  const socket = join(env.REX_RUNTIME_DIR!, "server.sock");
  for (let i = 0; i < (empty ? 100 : 1); i++) {
    signal.throwIfAborted();
    if (lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) {
      const r = await run(["server", "status", "--autostart=false", "--json"], undefined, {
        env,
        timeoutMs: 2000,
        signal,
      });
      if (r.code === 0) {
        const status = JSON.parse(r.stdout);
        assert(
          status.pid === pid && status.endpoint === `unix://${socket}` && status.rex_version === version,
          "wrong Rex server",
        );
        if (empty) assert.equal(status.session_count, 0, "server must start empty");
        return;
      }
    }
    await sleep(100);
  }
  throw new Error("private server unavailable");
}

function traceMixed(env: NodeJS.ProcessEnv, dir: string, bin: string) {
  Object.assign(env, {
    MATRIX_DIR: dirname(dir),
    MATRIX_REX: bin,
    MATRIX_NODE: process.execPath,
    MATRIX_TRACE: join(repo, "scripts/live-matrix-trace.ts"),
    PATH: `${dir}:${env.PATH}`,
  });
  writeFileSync(
    join(dir, "rex"),
    `#!/bin/sh
case "$1:$5" in
  send:*|send-key:*|block:input|block:format) exec "$MATRIX_NODE" "$MATRIX_TRACE" "$@" ;;
  *) exec "$MATRIX_REX" "$@" ;;
esac
`,
    { mode: 0o700 },
  );
}

async function verify(pair: Pair, dir: string, env: NodeJS.ProcessEnv, signal: AbortSignal, script: string) {
  const full = pair !== "stable-preview";
  const workers = full ? Object.keys(config.workers) : ["codex"];
  const flags = full ? ["--http-mcp", "--update-dry-run"] : [];
  const result = await runSupervised(process.execPath, [script, "--matrix", ...flags, "--workers", workers.join(",")], {
    cwd: dir,
    env,
    signal,
    timeoutMs: 30 * 60_000,
    output: { cap: 64 << 10, keep: "stop" },
  });
  signal.throwIfAborted();
  process.stdout.write(result.stdout);
  assert(result.code === 0 && !result.timedOut && !result.overflowed, "live verifier failed");
  const receipt = JSON.parse(readFileSync(join(dir, "live.json"), "utf8"));
  assert(
    receipt.failed === 0 && receipt.gitDirty === false && receipt.passed === (full ? 24 : 7),
    "incomplete live receipt",
  );
  if (!full) {
    assert(receipt.delivery, "missing prompt evidence");
    if (receipt.rex.cli.apiRevision === 31 && receipt.rex.server.apiRevision === 41)
      assert.equal(receipt.delivery, "type active-echo enter");
  }
  assert.deepEqual(
    receipt.workerRuns,
    workers.map((worker) => ({ worker, transport: worker === "codex" || worker === "agy" ? "pane" : "host" })),
  );
}

export async function runPair(
  pair: Pair,
  dir: string,
  cli: Release,
  server: Release,
  abort: AbortSignal,
  script = join(repo, "scripts/verify-live.ts"),
  temp = process.platform === "darwin" ? "/private/tmp" : "/tmp",
) {
  let stage = "setup";
  const receipt = {
    pair,
    timestamp: new Date().toISOString(),
    cli: cli.version,
    server: server.version,
    cliSha256: cli.sha256,
    serverSha256: server.sha256,
  };
  const save = (status: string) =>
    writeFileSync(join(dir, "matrix.json"), JSON.stringify({ ...receipt, status, stage }, null, 2));
  save("running");
  try {
    using work = mkdtempDisposableSync(join(dir, "work-"));
    using runtime = mkdtempDisposableSync(join(temp, "rpm-"));
    const env = environment(work.path, runtime.path, cli);
    stage = "private server";
    abort.throwIfAborted();
    const child = spawn(
      server.bin,
      ["server", "run", "--state-dir", join(work.path, "server-state"), "--config", env.REX_CONFIG!, "--restore=false"],
      { env, stdio: "ignore", cwd: dir },
    );
    const stopped = new AbortController();
    const closed = once(child, "close")
      .catch(() => undefined)
      .then(() => stopped.abort(new Error("server exited")));
    const signal = AbortSignal.any([abort, stopped.signal]);
    let session: string | undefined;
    try {
      assert(child.pid, "server spawn failed");
      await checkServer(env, child.pid, server.version, signal, true);
      stage = "parent pane";
      const result = await run(
        ["new", `matrix-${randomUUID()}`, "--shell=none", "--json", "--", "/bin/cat"],
        undefined,
        { env, signal, timeoutMs: 10000 },
      );
      assert.equal(result.code, 0, "could not create session");
      const { session_id: id, initial_windows } = JSON.parse(result.stdout);
      const block = initial_windows?.[0]?.block_ids?.[0];
      assert(/^session:[\da-f-]{36}$/i.test(id) && /^block:[\da-f-]{36}$/i.test(block), "invalid session or block");
      const parent = await inspectBlock(block, { env, signal });
      assert(parent.status === "open" && parent.sessionId === id, "wrong parent pane");
      session = id;
      env.REX_BLOCK = block;
      env.REX_SESSION = id;
      env.MATRIX_CLI_VERSION = cli.version;
      env.MATRIX_SERVER_VERSION = server.version;
      await checkServer(env, child.pid, server.version, signal, false);
      if (pair === "stable-preview") traceMixed(env, work.path, cli.bin);
      stage = "live verification";
      await verify(pair, dir, env, signal, script);
      stage = "cleanup";
    } finally {
      try {
        if (session && child.pid && !stopped.signal.aborted) {
          await checkServer(env, child.pid, server.version, stopped.signal, false);
          const killed = await run(["kill", session, "--autostart=false"], undefined, { env, timeoutMs: 5000 });
          assert.equal(killed.code, 0, "session cleanup failed");
        }
      } finally {
        child.kill();
        const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
        await closed;
        clearTimeout(timer);
      }
    }
    abort.throwIfAborted();
  } catch (error) {
    save("failed");
    throw error;
  }
  save("passed");
}

async function main() {
  if (process.env.REX_PACK_LIVE !== "1") {
    console.log("Skipped. With approval for nine turns, run REX_PACK_LIVE=1 npm run test:live:matrix");
    return;
  }
  assert(process.platform === "darwin" && process.arch === "arm64", "requires macOS arm64");
  assert(process.argv.length === 2, "the matrix takes no arguments");
  const base = join(repo, ".agent-artifacts/live-matrix");
  mkdirSync(base, { recursive: true });
  assert(
    realpathSync(base) === base && !base.startsWith("/private/tmp/") && !base.includes(":"),
    "requires a private checkout outside /tmp without symlinked artifacts or PATH separators",
  );
  const root = mkdtempSync(join(base, "run-"));
  console.log("Matrix receipts", root);
  const stop = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => stop.abort());
  using work = mkdtempDisposableSync(join(root, "downloads-"));
  for (const pair of pairs) {
    mkdirSync(join(root, pair));
    writeFileSync(join(root, pair, "matrix.json"), JSON.stringify({ pair, status: "skipped" }));
  }
  stop.signal.throwIfAborted();
  assert(!execFileSync("git", ["status", "--porcelain"], { cwd: repo }).length, "requires a clean checkout");
  execFileSync("npm", ["run", "build"], { cwd: repo, stdio: "inherit" });
  const stable = release(work.path, "stable");
  const preview = release(work.path, "preview");
  for (const pair of pairs) {
    stop.signal.throwIfAborted();
    const dir = join(root, pair);
    const cli = pair === "preview-preview" ? preview : stable;
    const server = pair === "stable-stable" ? stable : preview;
    console.log(pair);
    await runPair(pair, dir, cli, server, stop.signal);
  }
}
if (import.meta.main) await main();
