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
import { fakeClaudeCli, PLAN_AUTH_STATUS } from "./helpers/fake-claude-cli.ts";

test("global package supports structured Claude after install and reinstall and diagnoses a broken SDK", async (t) => {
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
    PATH: `${bin}:${prefix}/bin:/usr/bin:/bin`,
    CLAUDE_CONFIG_DIR: configHome,
    REX_PACK_CONFIG: join(root, "config.json"),
    npm_config_cache: join(process.env.HOME!, ".npm"),
    npm_config_audit: "false",
    npm_config_logs_max: "0",
    npm_config_offline: process.env.npm_config_offline ?? "false",
    npm_config_prefer_offline: "true",
  };
  writeFileSync(env.REX_PACK_CONFIG, JSON.stringify({ workers: { codex: { command: join(bin, "absent-codex") } } }));
  const fake = fakeClaudeCli(t, { authStatus: { ...PLAN_AUTH_STATUS, email: "fixture@example.invalid" } });
  symlinkSync(process.execPath, join(bin, "node"));
  symlinkSync(fake.path, join(bin, "claude"));
  writeFileSync(
    join(bin, "rex"),
    `#!/bin/sh
echo '{"rex_version":"1.0.1","api_revision":31}'
`,
    { mode: 0o700 },
  );
  const npm = (cwd: string, args: string[]) =>
    execFileSync("npm", args, { cwd, env: { ...env, PATH: process.env.PATH }, encoding: "utf8", timeout: 180_000 });
  npm(build, ["run", "build"]);
  const [{ filename, files }] = JSON.parse(npm(build, ["pack", "--json", "--pack-destination", root]));
  assert.deepEqual(
    files.map(({ path }: { path: string }) => path).filter((path: string) => path.startsWith("docs/")),
    ["docs/install.md"],
  );
  const installPackage = (...flags: string[]) =>
    npm(root, ["install", "-g", "--prefix", prefix, ...flags, join(root, filename)]);
  installPackage();
  const install = join(prefix, "lib/node_modules/rex-pack");
  const cli = join(prefix, "bin/rex-pack");
  const sdkName = "@anthropic-ai/claude-agent-sdk";
  const sdkDir = join(install, "node_modules", sdkName);
  assert.equal(
    JSON.parse(readFileSync(join(install, "package.json"), "utf8")).dependencies[sdkName],
    CLAUDE_SDK_VERSION,
  );
  const hostMain = join(install, "dist", "host", "main.js");
  const version = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version;
  const run = (command: string, args: string[]) =>
    execFileSync(command, args, { cwd: root, env, encoding: "utf8", timeout: 10_000 });
  assert.equal(run(process.execPath, [hostMain, "--version"]).trim(), version);
  assert.ok(readFileSync(join(install, "docs/install.md"), "utf8").includes("rex-pack install-skill"));
  const boardLua = readFileSync(join(install, "extensions/pack/init.lua"), "utf8");
  assert.match(boardLua, /dev\.rexpack\.board/);
  assert.match(boardLua, /Board\.methods\.down/);
  assert.doesNotMatch(boardLua, /Board\.keys/);
  assert.match(readFileSync(join(install, "skills/rex-pack/SKILL.md"), "utf8"), /config set layout consolidated/);
  const layout = () => JSON.parse(run(cli, ["config"])).config.layout;
  assert.equal(layout(), undefined);
  run(cli, ["config", "set", "layout", "consolidated"]);
  assert.equal(layout(), "consolidated");
  run(cli, ["config", "unset", "layout"]);
  assert.equal(layout(), undefined);
  run(cli, ["install-skill"]);
  for (const dir of [".agents", ".claude"]) {
    assert.equal(realpathSync(join(root, dir, "skills/rex-pack/SKILL.md")), join(install, "skills/rex-pack/SKILL.md"));
  }
  const check = () => {
    const output = run(cli, ["workers", "--check"]);
    assert.doesNotMatch(output, /fixture@example\.invalid/);
    return JSON.parse(output).find((worker: { name: string }) => worker.name === "claude").check;
  };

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
    command: join(install, "libexec/claude-worker"),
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
  const prompt = (text: string) => {
    assert.equal(JSON.parse(readFileSync(join(sdkDir, "package.json"), "utf8")).version, CLAUDE_SDK_VERSION);
    assert.deepEqual(check(), { status: "signed_in", transport: "structured", sdkInstalled: true, ready: true });
    run(process.execPath, [
      "--input-type=module",
      "-e",
      `
      import { ClaudeSession } from "./prefix/lib/node_modules/rex-pack/dist/providers/claude.js";
      const done = Promise.withResolvers();
      const session = new ClaudeSession(${JSON.stringify(spec)}, {
        emit(event) { if(event.type === "turn.ended") done.resolve(); }
      });
      try {
        await session.open();
        await session.startTurn(1, ${JSON.stringify(text)}, crypto.randomUUID());
        await done.promise;
      } finally { await session.close(); }
    `,
    ]);
    assert.ok(fake.received().some((frame) => frame.type === "user" && JSON.stringify(frame).includes(text)));
  };
  prompt("fresh-install");
  installPackage("--ignore-scripts");
  prompt("after-reinstall");

  const broken = () => {
    const result = check();
    assert.equal(result.status, "signed_in");
    assert.equal(result.sdkInstalled, false);
    assert.equal(result.ready, false);
    assert.match(result.fix, /claude.transport pane/);
    assert.ok(result.fix.includes(CLAUDE_SDK_VERSION));
    assert.ok(result.fix.includes(`npm install -g --prefix ${prefix} rex-pack@${version}`));
    assert.match(run(cli, ["doctor"]), /claude.transport pane/);
    assert.match(run(cli, ["doctor", "--json"]), /claude.transport pane/);
  };
  const manifest = join(sdkDir, "package.json");
  const original = readFileSync(manifest, "utf8");
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(original), version: "0.0.0" }));
  broken();
  writeFileSync(manifest, original);
  writeFileSync(join(sdkDir, "sdk.mjs"), 'throw new Error("broken import");');
  broken();
  rmSync(sdkDir, { recursive: true });
  broken();
  run(cli, ["config", "set", "claude.transport", "pane"]);
  assert.deepEqual(check(), { status: "signed_in", transport: "pane", ready: true });
  assert.doesNotMatch(run(cli, ["doctor"]), /claude.transport pane|claude-agent-sdk/);
  run(cli, ["config", "unset", "claude.transport"]);
  await checkInstalledMcp(root, cli, install, env);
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
    assert.ok(startup.failure.message.includes(CLAUDE_SDK_VERSION));
    assert.match(startup.failure.message, /claude.transport pane/);
    // The host may already have shut down after session.failed; a closed pipe is not a failure.
    host.stdin.on("error", () => undefined);
    host.stdin.write("\n");
    installPackage("--ignore-scripts");
    assert.equal(check().ready, true);
  } finally {
    if (host.exitCode === null && host.signalCode === null) host.kill("SIGTERM");
    await exited;
    rmSync(socketFor(hostDir, jobId), { force: true });
  }
});

/**
 * The installed `rex-pack mcp`, with the Claude SDK removed: a fake `rex` confirms the pane, so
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
