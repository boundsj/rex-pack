import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig, saveConfig } from "../src/config.ts";
import { readEvents } from "../src/host/eventlog.ts";
import { hostDirectory, socketFor } from "../src/host/hoststate.ts";
import { HostSpec } from "../src/host/protocol.ts";
import { defaultStateDir, launch, transportFor, wait, type Ctx } from "../src/jobs.ts";
import { Store } from "../src/store.ts";
import { resolveWorker } from "../src/workers.ts";
import { FakeClock, FakeRex } from "./fake-rex.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "rex-pack-integration-"));
  const workdir = join(root, "work");
  const configHome = join(root, "provider-home");
  const configFile = join(root, "rex-pack.json");
  function setEnv(key: string, value: string | undefined) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  setEnv("REX_PACK_STATE_DIR", join(root, "state"));
  const stateDir = defaultStateDir();
  for (const path of [workdir, configHome]) mkdirSync(path);
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const ctx: Ctx = { rex, clock, stateDir, parentBlock: "parent", store: new Store(":memory:"), config: {} };
  let host: ChildProcessWithoutNullStreams | undefined;
  let stderr = "";
  const alive = () => !!host && host.exitCode === null && host.signalCode === null;
  function startHost(afterSpec?: () => void) {
    const open = rex.open.bind(rex);
    const close = rex.close.bind(rex);
    rex.open = async (opts) => {
      const block = await open(opts);
      afterSpec?.();
      host = spawn(opts.command, opts.args, { cwd: opts.dir, env: { PATH: "/usr/bin:/bin", TMPDIR: "/tmp" } });
      host.stdout.resume();
      host.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      return block;
    };
    rex.alive = async () => alive();
    rex.close = async (block) => {
      await close(block);
      host?.kill("SIGHUP");
    };
  }
  t.after(async () => {
    try {
      for (const job of ctx.store.list()) {
        if (alive()) await transportFor(job, ctx).stop(job);
        rmSync(socketFor(hostDirectory(stateDir, job.id), job.id), { force: true });
      }
    } finally {
      if (host && alive()) {
        host.kill("SIGKILL");
        await once(host, "exit");
      }
      ctx.store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  return { root, workdir, configHome, configFile, ctx, rex, setEnv, startHost, stderr: () => stderr };
}

test("a named Claude wrapper and migrated effort survive edits to the CLI config", async (t) => {
  const f = fixture(t);
  f.setEnv("CLAUDE_CONFIG_DIR", f.configHome);
  const command = join(f.root, "opus-wrapper");
  const child = join(f.root, "claude-fixture.mjs");
  const wire = join(f.configHome, "wire.jsonl");
  writeFileSync(command, `#!/bin/sh
exec "${process.execPath}" "${child}" "$@"
`, { mode: 0o700 });
  writeFileSync(child, `
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
assert.equal(process.env.CLAUDE_CONFIG_DIR, ${JSON.stringify(f.configHome)});
appendFileSync(${JSON.stringify(wire)}, JSON.stringify(process.argv.slice(2)) + "\\n");
let turn;
let report;
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  const reply = (event) => console.log(JSON.stringify(event));
  if (frame.type === "control_request") {
    reply({ type: "control_response", response: { subtype: "success", request_id: frame.request_id,
      response: frame.request.subtype === "get_settings" ? { effective: {}, sources: [] }
        : { account: { apiProvider: "firstParty", subscriptionType: "max" }, models: [] },
    } });
  } else if (frame.type === "user") {
    turn = frame.uuid;
    // The brief arrives inline and names its report file on an indented line.
    report = frame.message.content.match(/^ +([^ ]+result[.]md)$/m)[1];
    reply({ type: "control_request", request_id: "report-write", request: {
      subtype: "can_use_tool", tool_name: "Write", tool_use_id: "tool-write",
      input: { file_path: report, content: "fixture report" }, permission_suggestions: [],
    } });
  } else if (frame.type === "control_response" && frame.response.request_id === "report-write") {
    assert.equal(frame.response.response.behavior, "allow");
    writeFileSync(report, "fixture report");
    reply({ type: "result", subtype: "success", is_error: false, user_message_uuid: turn });
  }
}
`);
  saveConfig({ workers: { opus: { use: "claude", command, args: ["--effort", "high"] } } }, f.configFile);
  f.ctx.config = loadConfig(f.configFile);
  f.startHost(() => {
    saveConfig({ workers: { opus: { use: "claude", command: "/edited", effort: "low", approvals: "ask" } } }, f.configFile);
  });
  const worker = resolveWorker("opus", f.ctx.config);
  assert.match(worker.launchDetail ?? "", /rex-pack config set opus\.effort high && rex-pack config unset opus\.args/);
  const job = await launch(f.ctx, { worker: "opus", task: "fixture", workdir: f.workdir, trust: true });
  assert.equal(job.status, "running", `${job.detail}\n${f.stderr()}`);
  assert.equal(job.transport, "host");
  const dir = hostDirectory(f.ctx.stateDir, job.id);
  const spec = HostSpec.parse(JSON.parse(readFileSync(join(dir, "spec.json"), "utf8")));
  assert.deepEqual([spec.command, spec.configHome, spec.configDirEnv, spec.effort, spec.approvals, spec.cliDecisions],
    [command, f.configHome, f.configHome, "high", "auto", false]);
  assert.equal(loadConfig(f.configFile).workers?.opus?.command, "/edited");
  const args: string[] = JSON.parse(readFileSync(wire, "utf8"));
  assert.equal((await wait(f.ctx, job.id, "3s")).status, "done");
  assert.ok(args.includes("--effort=high"), JSON.stringify(args));
  const events = readEvents(dir);
  assert.equal(events.find((event) => event.type === "session.ready")?.effective.permissionMode, "auto");
  assert.equal(events.some((event) => event.type === "request.opened"), false);
  const policy = events.find((event) => event.type === "request.resolved" && event.by === "policy");
  assert.equal(policy?.type, "request.resolved");
  assert.equal(policy.outcome, "approve");
  assert.deepEqual(policy.native, { method: "Write", nativeId: "report-write", nativeTurnId: job.command_id });
});

test("Codex uses the saved command and CODEX_HOME in a host with a different PATH", async (t) => {
  const f = fixture(t);
  f.setEnv("CODEX_HOME", f.configHome);
  f.setEnv("PATH", `${f.root}:${process.env.PATH}`);
  const fixtureCommand = fileURLToPath(new URL("./fake-codex.ts", import.meta.url));
  const command = join(f.root, "custom-codex");
  writeFileSync(command, `#!/bin/sh
exec "${fixtureCommand}" "$@"
`, { mode: 0o700 });
  writeFileSync(join(f.configHome, "fake.json"), JSON.stringify({ scenario: "requests" }));
  f.ctx.config = { workers: { codex: { command: "custom-codex" } } };
  f.startHost();
  const job = await launch(f.ctx, { worker: "codex", task: "fixture", workdir: f.workdir, trust: true });
  assert.equal(job.status, "running", `${job.detail}\n${f.stderr()}`);
  const dir = hostDirectory(f.ctx.stateDir, job.id);
  const spec = HostSpec.parse(JSON.parse(readFileSync(join(dir, "spec.json"), "utf8")));
  assert.deepEqual([spec.command, spec.configHome, spec.configDirEnv, spec.cliDecisions],
    [command, f.configHome, f.configHome, false]);
  const [environment] = readFileSync(join(f.configHome, "wire.jsonl"), "utf8").split("\n");
  assert.equal(JSON.parse(environment!).env.configHome, f.configHome);
  const blocked = await wait(f.ctx, job.id, "3s");
  assert.equal(blocked.status, "blocked");
  assert.ok(blocked.requests?.[0]);
  await assert.rejects(transportFor(job, f.ctx).respond(job, blocked.requests[0].id, { kind: "approve" }, blocked.requests[0].seq), /answer it in the worker pane/);
  const events = readEvents(dir);
  const policy = events.find((event) => event.type === "request.resolved" && event.by === "policy");
  assert.equal(policy?.type, "request.resolved");
  assert.equal(policy.outcome, "deny");
  assert.deepEqual(policy.native, { method: "mcpServer/elicitation/request", nativeId: "27", nativeTurnId: null });
  assert.ok(!events.some((event) => event.type === "request.opened" && event.request.nativeId === "27"));
  const app = blocked.requests.find((request) => request.nativeId === "32");
  assert.equal(app?.title, 'Allow Computer Use to use "Calculator"?');
  assert.equal(app.scope, "call");
});

function runPaneAtStartup(rex: FakeRex, env: NodeJS.ProcessEnv) {
  const open = rex.open.bind(rex);
  rex.open = async (opts) => {
    const block = await open(opts);
    const pane = spawnSync(opts.command, opts.args, { cwd: opts.dir, env, encoding: "utf8" });
    assert.ifError(pane.error);
    rex.isAlive = pane.status === 0;
    if (!rex.isAlive) rex.screenText = pane.stderr;
    return block;
  };
}

test("additional Claude args use the pane with the same scrubbed preflight settings", async (t) => {
  const f = fixture(t);
  f.setEnv("CLAUDE_CONFIG_DIR", f.configHome);
  f.setEnv("ANTHROPIC_API_KEY", "fixture");
  const command = join(f.root, "pane-claude");
  writeFileSync(command, `#!/bin/sh
[ "$PWD" = "${f.workdir}" ] && [ "$CLAUDE_CONFIG_DIR" = "${f.configHome}" ] || exit 2
[ -z "\${ANTHROPIC_API_KEY+x}" ] || exit 3
if [ "$*" = "auth status --json" ]; then
  printf '%s\\n' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}'
else
  printf '%s\\n' "$@"
fi
`, { mode: 0o700 });
  f.ctx.config = { workers: { opus: { use: "claude", command, args: ["--effort", "high", "--verbose"] } } };
  const job = await launch(f.ctx, { worker: "opus", task: "fixture", workdir: f.workdir });
  assert.equal(job.status, "running", job.detail ?? "");
  assert.equal(job.transport, "pane");
  assert.match(job.detail ?? "", /additional args require the pane transport/);
  assert.match(job.detail ?? "", /opus\.args '\["--verbose"\]'/);
  const pane = f.rex.opened[0]!;
  assert.equal(execFileSync(pane.command, pane.args, { cwd: pane.dir, encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: "/other", ANTHROPIC_API_KEY: "fixture" },
  }), `--permission-mode\nauto\n--add-dir\n${job.job_dir}\n--verbose\n--effort\nhigh\n`);

  mkdirSync(join(f.workdir, ".claude"));
  writeFileSync(join(f.workdir, ".claude", "settings.local.json"), '{"env":{"ANTHROPIC_AUTH_TOKEN":"fixture"}}');
  runPaneAtStartup(f.rex, { PATH: "/usr/bin:/bin", HOME: f.root });
  const refused = await launch(f.ctx, { worker: "opus", task: "fixture", workdir: f.workdir });
  assert.equal(refused.failure?.class, "sign_in");
  assert.equal(refused.failure?.code, "auth_settings_env");
  assert.equal(f.rex.opened.length, 2);
});

test("Claude pane preflight and wrapper keep the default config override unset", async (t) => {
  const f = fixture(t);
  f.setEnv("HOME", f.root);
  f.setEnv("CLAUDE_CONFIG_DIR", undefined);
  const command = join(f.root, "pane-claude");
  writeFileSync(command, `#!/bin/sh
[ -z "\${CLAUDE_CONFIG_DIR+x}" ] || exit 2
printf '%s\\n' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}'
`, { mode: 0o700 });
  f.ctx.config = { workers: { claude: { command, transport: "pane" } } };

  const defaultHome = join(f.root, ".claude");
  mkdirSync(defaultHome);
  const settings = join(defaultHome, "settings.json");
  writeFileSync(settings, '{"apiKeyHelper":"fixture"}');
  runPaneAtStartup(f.rex, { PATH: "/usr/bin:/bin", HOME: f.root });
  const blocked = await launch(f.ctx, { worker: "claude", task: "fixture", workdir: f.workdir });
  assert.equal(blocked.failure?.code, "auth_settings_key_helper");
  rmSync(settings);

  const job = await launch(f.ctx, { worker: "claude", task: "fixture", workdir: f.workdir });
  assert.equal(job.status, "running", job.detail ?? "");
  const pane = f.rex.opened.at(-1)!;
  execFileSync(pane.command, pane.args, {
    cwd: pane.dir, env: { PATH: "/usr/bin:/bin", HOME: f.root, CLAUDE_CONFIG_DIR: "/inherited" },
  });
});

test("Claude pane checks the home and sign-in of the actual Rex process", async (t) => {
  const f = fixture(t);
  f.setEnv("HOME", f.root);
  f.setEnv("CLAUDE_CONFIG_DIR", undefined);
  const paneHome = join(f.root, "rex-home");
  mkdirSync(join(paneHome, ".claude"), { recursive: true });
  const settings = join(paneHome, ".claude", "settings.json");
  writeFileSync(settings, '{"apiKeyHelper":"fixture"}');
  const command = join(f.root, "pane-claude");
  writeFileSync(command, `#!/bin/sh
if [ "$*" = "auth status --json" ]; then
  [ "$HOME" != "${paneHome}" ] || exit 1
  printf '%s\\n' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}'
else
  printf '%s\\n' started
fi
`, { mode: 0o700 });
  f.ctx.config = { workers: { claude: { command, transport: "pane" } } };
  const job = await launch(f.ctx, { worker: "claude", task: "fixture", workdir: f.workdir });
  assert.equal(job.status, "running");
  const pane = f.rex.opened[0]!;
  const env = { PATH: "/usr/bin:/bin", HOME: paneHome };
  assert.throws(() => execFileSync(pane.command, pane.args, { cwd: pane.dir, env, stdio: "pipe" }),
    (error) => /apiKeyHelper/.test(String((error as { stderr?: Buffer }).stderr)));
  rmSync(settings);
  assert.throws(() => execFileSync(pane.command, pane.args, { cwd: pane.dir, env, stdio: "pipe" }),
    (error) => /auth status/i.test(String((error as { stderr?: Buffer }).stderr)));
});

test("structured Claude refuses a settings root that contains host state before spawning", async (t) => {
  const f = fixture(t);
  f.setEnv("CLAUDE_CONFIG_DIR", f.configHome);
  const started = join(f.root, "worker-started");
  const command = join(f.root, "structured-claude");
  writeFileSync(command, `#!/bin/sh
touch "${started}"
exit 1
`, { mode: 0o700 });
  f.ctx.config = { workers: { claude: { command } } };
  writeFileSync(join(f.configHome, "settings.json"), JSON.stringify({
    permissions: { additionalDirectories: [f.root] },
  }));
  f.startHost();
  const job = await launch(f.ctx, { worker: "claude", task: "fixture", workdir: f.workdir, trust: true });
  assert.equal(job.failure?.class, "provider", f.stderr());
  assert.equal(job.failure?.code, "claude_host_state_writable");
  assert.match(job.failure?.message ?? "", /permissions\.additionalDirectories/);
  assert.throws(() => readFileSync(started), { code: "ENOENT" });
});

test("structured Claude refuses managed roots reported during initialization before sending a prompt", async (t) => {
  const f = fixture(t);
  f.setEnv("CLAUDE_CONFIG_DIR", f.configHome);
  const command = join(f.root, "structured-claude");
  const wire = join(f.root, "wire");
  writeFileSync(command, `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  appendFileSync(${JSON.stringify(wire)}, JSON.stringify(frame) + "\\n");
  if (frame.type !== "control_request") continue;
  const managed = { sandbox: { filesystem: { allowWrite: [${JSON.stringify(f.root)}] } } };
  const response = frame.request.subtype === "get_settings"
    ? { effective: managed, sources: [{ source: "policySettings", settings: managed }] }
    : { account: { apiProvider: "firstParty", subscriptionType: "max" }, models: [] };
  console.log(JSON.stringify({ type: "control_response", response: {
    subtype: "success", request_id: frame.request_id, response,
  } }));
}
`, { mode: 0o700 });
  f.ctx.config = { workers: { claude: { command } } };
  f.startHost();
  const job = await launch(f.ctx, { worker: "claude", task: "fixture", workdir: f.workdir, trust: true });
  assert.equal(job.failure?.code, "claude_host_state_writable", f.stderr());
  assert.match(job.failure?.message ?? "", /policySettings/);
  const frames = readFileSync(wire, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(frames.some((frame) => frame.request?.subtype === "get_settings"));
  assert.ok(frames.every((frame) => frame.type !== "user"));
});
