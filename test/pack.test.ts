import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readEvents } from "../src/host/eventlog.ts";
import { socketFor } from "../src/host/hoststate.ts";
import { HostSpec } from "../src/host/protocol.ts";
import { CLAUDE_SDK_VERSION } from "../src/providers/claude-errors.ts";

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
  symlinkSync(join(repo, "node_modules"), join(build, "node_modules"), "dir");
  const env = {
    HOME: root, PATH: `${bin}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: configHome,
    REX_PACK_CONFIG: join(root, "config.json"),
    npm_config_cache: join(process.env.HOME!, ".npm"), npm_config_audit: "false", npm_config_logs_max: "0",
    npm_config_offline: process.env.npm_config_offline ?? "false", npm_config_prefer_offline: "true",
  };
  writeFileSync(env.REX_PACK_CONFIG, JSON.stringify({ workers: { codex: { command: join(bin, "absent-codex") } } }));
  writeFileSync(join(bin, "claude"), `#!/bin/sh
[ "$*" = "auth status --json" ] || exit 2
printf '%s\\n' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max","email":"fixture@example.invalid"}'
`, { mode: 0o700 });
  const npm = (cwd: string, args: string[]) => execFileSync("npm", args, { cwd, env, encoding: "utf8", timeout: 30_000 });
  npm(build, ["run", "build"]);
  const [{ filename }] = JSON.parse(npm(build, ["pack", "--json", "--pack-destination", root]));
  npm(root, ["install", "--prefix", prefix, "--omit=optional", "--omit=peer", "--ignore-scripts", join(root, filename)]);

  const install = join(prefix, "node_modules", "rex-pack");
  const cli = join(prefix, "node_modules", ".bin", "rex-pack");
  const hostMain = join(install, "dist", "host", "main.js");
  const version = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version;
  const run = (command: string, args: string[]) => execFileSync(command, args, { env, encoding: "utf8", timeout: 10_000 });
  assert.equal(run(process.execPath, [hostMain, "--version"]).trim(), version);
  const check = () => {
    const output = run(cli, ["workers", "--check"]);
    assert.doesNotMatch(output, /fixture@example\.invalid/);
    return JSON.parse(output).find((worker: { name: string }) => worker.name === "claude").check;
  };
  assert.deepEqual(check(), { status: "signed_in", sdkInstalled: false });

  const jobId = "pack-fixture";
  const stateDir = join(root, "state");
  const hostDir = join(stateDir, "hosts", jobId);
  const jobDir = join(stateDir, "jobs", jobId);
  const workdir = join(root, "work");
  for (const path of [hostDir, jobDir, workdir]) mkdirSync(path, { recursive: true });
  const spec = HostSpec.parse({
    version: 1, jobId, stateDir, hostDir, jobDir, workdir, provider: "claude",
    command: join(bin, "claude"), model: null, effort: null, configHome, configDirEnv: configHome, cliDecisions: false,
    trust: { folder: true, hooks: true, reason: "fixture" },
  });
  const specFile = join(hostDir, "spec.json");
  writeFileSync(specFile, JSON.stringify(spec));
  writeFileSync(join(hostDir, "token"), "f".repeat(64));
  const host = spawn(process.execPath, [hostMain, "--spec", specFile], { env, cwd: workdir });
  const exited = once(host, "exit");
  host.stdout.resume();
  let stderr = "";
  host.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  try {
    const deadline = Date.now() + 5_000;
    while (host.exitCode === null && Date.now() < deadline
      && !readEvents(hostDir).some((event) => event.type === "session.failed")) await sleep(25);
    const startup = readEvents(hostDir).find((event) => event.type === "session.failed");
    assert.ok(startup, stderr);
    assert.equal(startup.failure.class, "not_installed");
    assert.equal(startup.failure.code, "claude_sdk_import");
    const sdk = `@anthropic-ai/claude-agent-sdk@${CLAUDE_SDK_VERSION}`;
    assert.ok(startup.failure.message.includes(`npm install --prefix ${install} --omit=optional --no-save ${sdk}`));
    // The host may already have shut down after session.failed; a closed pipe is not a failure.
    host.stdin.on("error", () => {});
    host.stdin.write("\n");
    npm(root, ["install", "--prefix", install, "--omit=optional", "--no-save", sdk]);
    assert.deepEqual(check(), { status: "signed_in", sdkInstalled: true });
  } finally {
    if (host.exitCode === null && host.signalCode === null) host.kill("SIGTERM");
    await exited;
    rmSync(socketFor(hostDir, jobId), { force: true });
  }
});
