import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readEvents } from "../src/host/eventlog.ts";
import { socketFor } from "../src/host/state.ts";
import { TOOL_NAMES } from "../src/mcp/tools.ts";
import { HostSpec } from "../src/protocol/host.ts";
import { CLAUDE_SDK_VERSION } from "../src/providers/errors.ts";

test("packed CLI and host work before and after installing the optional Claude SDK", async (t) => {
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const root = mkdtempSync(join(realpathSync(tmpdir()), "rex-pack-package-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const build = join(root, "build");
  const prefix = join(root, "prefix");
  const bin = join(root, "bin");
  const configHome = join(root, "claude-home");
  for (const path of [build, prefix, bin, configHome]) mkdirSync(path);
  for (const entry of ["src", "libexec", "extensions", "skills", "package.json", "tsconfig.json"]) {
    cpSync(join(repo, entry), join(build, entry), { recursive: true });
  }
  for (const file of ["CHANGELOG.md", "docs/install.md"]) cpSync(join(repo, file), join(build, file));
  symlinkSync(join(repo, "node_modules"), join(build, "node_modules"), "dir");
  const env = {
    HOME: root,
    PATH: `${bin}:${process.env.PATH}`,
    CLAUDE_CONFIG_DIR: configHome,
    REX_PACK_CONFIG: join(root, "config.json"),
    npm_config_cache: join(process.env.HOME!, ".npm"),
    npm_config_audit: "false",
    npm_config_logs_max: "0",
    npm_config_offline: process.env.npm_config_offline ?? "false",
    npm_config_prefer_offline: "true",
  };
  writeFileSync(env.REX_PACK_CONFIG, JSON.stringify({ workers: { codex: { command: join(bin, "absent-codex") } } }));
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
[ "$*" = "auth status --json" ] || exit 2
printf '%s\\n' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max","email":"fixture@example.invalid"}'
`,
    { mode: 0o700 },
  );
  const npm = (cwd: string, args: string[]) =>
    execFileSync("npm", args, { cwd, env, encoding: "utf8", timeout: 30_000 });
  npm(build, ["run", "build"]);
  const [{ filename }] = JSON.parse(npm(build, ["pack", "--json", "--pack-destination", root]));
  npm(root, [
    "install",
    "--prefix",
    prefix,
    "--omit=optional",
    "--omit=peer",
    "--ignore-scripts",
    join(root, filename),
  ]);

  const install = join(prefix, "node_modules", "rex-pack");
  const cli = join(prefix, "node_modules", ".bin", "rex-pack");
  const hostMain = join(install, "dist", "host", "main.js");
  const version = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version;
  const run = (command: string, args: string[]) =>
    execFileSync(command, args, { env, encoding: "utf8", timeout: 10_000 });
  assert.equal(run(process.execPath, [hostMain, "--version"]).trim(), version);
  assert.ok(readFileSync(join(install, "docs/install.md"), "utf8").includes("rex-pack install-skill"));
  run(cli, ["install-skill"]);
  for (const dir of [".agents", ".claude"]) {
    assert.equal(realpathSync(join(root, dir, "skills/rex-pack/SKILL.md")), join(install, "skills/rex-pack/SKILL.md"));
  }
  const check = () => {
    const output = run(cli, ["workers", "--check"]);
    assert.doesNotMatch(output, /fixture@example\.invalid/);
    return JSON.parse(output).find((worker: { name: string }) => worker.name === "claude").check;
  };
  assert.deepEqual(check(), { status: "signed_in", sdkInstalled: false });
  await checkInstalledMcp(root, cli, install, env);

  const jobId = "pack-fixture";
  const stateDir = join(root, "state");
  const hostDir = join(stateDir, "hosts", jobId);
  const jobDir = join(stateDir, "jobs", jobId);
  const workdir = join(root, "work");
  for (const path of [hostDir, jobDir, workdir]) mkdirSync(path, { recursive: true });
  const spec = HostSpec.parse({
    version: 1,
    jobId,
    stateDir,
    hostDir,
    jobDir,
    workdir,
    provider: "claude",
    command: join(bin, "claude"),
    model: null,
    effort: null,
    configHome,
    configDirEnv: configHome,
    cliDecisions: false,
    trust: { folder: true, hooks: true, reason: "fixture" },
  });
  const specFile = join(hostDir, "spec.json");
  writeFileSync(specFile, JSON.stringify(spec));
  writeFileSync(join(hostDir, "token"), "f".repeat(64));
  const host = spawn(process.execPath, [hostMain, "--spec", specFile], { env, cwd: workdir });
  const exited = once(host, "exit");
  host.stdout.resume();
  let stderr = "";
  host.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  try {
    const deadline = Date.now() + 5_000;
    while (
      host.exitCode === null &&
      Date.now() < deadline &&
      !readEvents(hostDir).some((event) => event.type === "session.failed")
    )
      await sleep(25);
    const startup = readEvents(hostDir).find((event) => event.type === "session.failed");
    assert.ok(startup, stderr);
    assert.equal(startup.failure.class, "not_installed");
    assert.equal(startup.failure.code, "claude_sdk_import");
    const sdk = `@anthropic-ai/claude-agent-sdk@${CLAUDE_SDK_VERSION}`;
    assert.ok(startup.failure.message.includes(`npm install --prefix ${install} --omit=optional --no-save ${sdk}`));
    // The host may already have shut down after session.failed; a closed pipe is not a failure.
    host.stdin.on("error", () => undefined);
    host.stdin.write("\n");
    npm(root, ["install", "--prefix", install, "--omit=optional", "--no-save", sdk]);
    assert.deepEqual(check(), { status: "signed_in", sdkInstalled: true });
  } finally {
    if (host.exitCode === null && host.signalCode === null) host.kill("SIGTERM");
    await exited;
    rmSync(socketFor(hostDir, jobId), { force: true });
  }
});

/**
 * The installed `rex-pack mcp`, without the optional Claude SDK: a fake `rex` confirms the pane, so
 * the server serves every tool in TOOL_NAMES, and both the skill resource and the `help` tool return
 * the packed skill file. The server then exits by itself on stdin EOF.
 */
async function checkInstalledMcp(root: string, cli: string, install: string, env: Record<string, string>) {
  const rexBin = join(root, "mcp-rex");
  mkdirSync(rexBin);
  const block = "block:pack-parent";
  writeFileSync(
    join(rexBin, "rex"),
    `#!/bin/sh
[ "$*" = "block inspect --autostart=false --json -- ${block}" ] || exit 3
printf '%s\\n' '{"block":{"block_id":"${block}"}}'
`,
    { mode: 0o700 },
  );
  const transport = new StdioClientTransport({
    command: cli,
    args: ["mcp"],
    cwd: root,
    stderr: "pipe",
    env: { ...env, PATH: `${rexBin}:${env.PATH}`, REX_BLOCK: block, REX_PACK_STATE_DIR: join(root, "mcp-state") },
  });
  let stderr = "";
  transport.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString();
  });
  const client = new Client({ name: "pack-test", version: "0.0.0" });
  const errors: Error[] = [];
  client.onerror = (e) => errors.push(e);
  await client.connect(transport);
  const child = (transport as unknown as { _process: import("node:child_process").ChildProcess })._process;
  const exited = once(child, "exit");
  const signals: unknown[] = [];
  const kill = child.kill.bind(child);
  child.kill = (signal?: NodeJS.Signals | number) => {
    signals.push(signal);
    return kill(signal);
  };
  try {
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    assert.deepEqual([...tools].sort(), [...TOOL_NAMES].sort(), stderr);
    assert.equal(tools.length, TOOL_NAMES.length);
    assert.ok(tools.includes("help"), "help tool is registered");
    const read = await client.readResource({ uri: "skill://rex-pack/SKILL.md" });
    const packed = readFileSync(join(install, "skills", "rex-pack", "SKILL.md"), "utf8");
    assert.equal((read.contents[0] as { text: string }).text, packed);
    assert(packed.length > 0);
    const help = await client.callTool({ name: "help", arguments: {} });
    assert.notEqual(help.isError, true);
    assert.equal((help.content as Array<{ type: string; text: string }>)[0]?.text, packed);
    assert.deepEqual(help.structuredContent, {
      uri: "skill://rex-pack/SKILL.md",
      mimeType: "text/markdown",
      text: packed,
    });
    const ls = await client.callTool({ name: "ls", arguments: {} });
    assert.deepEqual(ls.structuredContent, { jobs: [] });
    assert.deepEqual(errors, []);
  } finally {
    await client.close();
  }
  const [code, signal] = await exited;
  assert.deepEqual({ code, signal, signals }, { code: 0, signal: null, signals: [] }, stderr);
}
