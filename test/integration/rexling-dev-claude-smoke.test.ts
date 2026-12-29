import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Caps, type MethodResult } from "../../src/protocol/rexling-v1.ts";
import {
  DEV_SMOKE_MAX_BUDGET_USD,
  DEV_SMOKE_MAX_SENDS,
  DEV_SMOKE_MAX_TURNS,
  devClaudeSmoke,
  devSmokeEnv,
  devSmokeIsDeniedTarget,
  devSmokeSystemPrompt,
  devSmokeToolAllowed,
} from "../../src/rexling/dev-claude-smoke.ts";
import { startCoordinator } from "../../src/rexling/server.ts";
import { sandbox, setup } from "../helpers/rexling-reader.ts";

const timeout = { timeout: 25000 };
const helper = join(import.meta.dirname, "../helpers/fake-claude-cli.ts");
const attempt = (key: object) => ({ ...key, operationId: randomUUID() });

function makeWrapper(dir: string, scriptDir: string): string {
  const bin = join(dir, "claude-smoke-bin");
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  writeFileSync(
    bin,
    `#!/bin/sh\nFAKE_CLAUDE_DIR=${quote(scriptDir)} exec ${quote(process.execPath)} --experimental-strip-types --no-warnings ${quote(helper)} "$@"\n`,
    { mode: 0o700 },
  );
  return bin;
}

function readJsonl(dir: string, name: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(join(dir, name), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

test("devClaudeSmoke validates opt-in, rejects conflicts, pins targets and sanitizes env", async (t) => {
  const { env, paths } = await sandbox(t);
  const project = join(env.HOME, "project");
  const testHome = join(env.HOME, "fake-real-home");
  const scriptDir = join(env.HOME, "script");
  mkdirSync(project, { mode: 0o700 });
  mkdirSync(testHome, { mode: 0o700 });
  mkdirSync(scriptDir, { mode: 0o700 });
  const bin = makeWrapper(env.HOME, scriptDir);
  const valid: NodeJS.ProcessEnv = {
    HOME: env.HOME,
    REX_PACK_REXLING_TEST_SOCKET: env.REX_PACK_REXLING_TEST_SOCKET,
    REX_PACK_REXLING_DEV_CLAUDE_SMOKE: "1",
    REX_PACK_REXLING_DEV_CLAUDE_BIN: bin,
    REX_PACK_REXLING_DEFAULT_PROJECT: project,
    REX_PACK_REXLING_DEV_CLAUDE_TEST_HOME: testHome,
  };

  assert.equal(devClaudeSmoke(env.HOME, { HOME: env.HOME }), null);
  const parsed = devClaudeSmoke(env.HOME, valid);
  assert.deepEqual(parsed, { command: bin, project, realHome: testHome });

  // Conflicting modes and misconfigurations must fail closed.
  for (const bad of [
    { ...valid, REX_PACK_REXLING_DEV_CLAUDE_SMOKE: "0" },
    { ...valid, REX_PACK_REXLING_SCRIPTED_CLAUDE: "1" },
    { ...valid, REX_PACK_REXLING_SCRIPTED_AGY: "1" },
    { ...valid, REX_PACK_REXLING_FAKE_CLAUDE_CLI: helper },
    { ...valid, REX_PACK_REXLING_FAKE_ACP_CLI: helper },
    { ...valid, REX_PACK_REXLING_TEST_SOCKET: undefined },
    { ...valid, REX_PACK_REXLING_DEV_CLAUDE_PROJECT: join(env.HOME, "other") },
  ]) {
    assert.throws(() => devClaudeSmoke(env.HOME, bad), /install_blocked|cannot|pin|match|set|isolated/i);
  }
  await assert.rejects(() =>
    startCoordinator(
      paths,
      "1.0.0",
      async () => {
        throw new Error("unused");
      },
      { ...valid, REX_PACK_REXLING_SCRIPTED_CLAUDE: "1" },
    ),
  );

  // Group-writable binary is refused.
  chmodSync(bin, 0o770);
  assert.throws(() => devClaudeSmoke(env.HOME, valid), /non-writable/);
  chmodSync(bin, 0o700);

  // Sanitized env uses OS userInfo().username (never inherited process.env.USER), contains no
  // credentials, and isolates TMPDIR inside disposable HOME.
  const priorUser = process.env.USER;
  let clean: NodeJS.ProcessEnv;
  try {
    process.env.USER = "spoofed-inherited-user";
    clean = devSmokeEnv(testHome, env.HOME);
  } finally {
    if (priorUser === undefined) delete process.env.USER;
    else process.env.USER = priorUser;
  }
  assert.equal(clean.HOME, testHome);
  assert.equal(clean.USER, userInfo().username);
  assert.notEqual(clean.USER, "spoofed-inherited-user");
  assert.equal(clean.PATH, "/usr/bin:/bin");
  assert.equal(clean.TMPDIR, join(env.HOME, "tmp"));
  assert.equal(statSync(clean.TMPDIR!).isDirectory(), true);
  assert.equal(clean.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(clean.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
  assert.equal(clean.DISABLE_AUTOUPDATER, "1");
  assert.equal(clean.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
  assert.equal(clean.CLAUDE_CODE_DISABLE_CLAUDE_MDS, "1");
  assert.equal("ANTHROPIC_API_KEY" in clean, false);
  assert.equal("CLAUDE_CODE_OAUTH_TOKEN" in clean, false);
  assert.equal("REX_PACK_MCP_TOKEN" in clean, false);

  // System prompt names the absolute project path and forbids retrying denials.
  const sys = devSmokeSystemPrompt(project);
  assert.ok(sys.includes(project));
  assert.match(sys, /Write/);
  assert.match(sys, /never retry/i);

  // Tool allowlist permits only Write to non-existent denied.txt / allowed.txt with fixed contents.
  const denied = join(project, "denied.txt");
  const allowed = join(project, "allowed.txt");
  assert.equal(devSmokeToolAllowed(project, "Write", { file_path: denied, content: "denied-smoke" }), true);
  assert.equal(devSmokeToolAllowed(project, "Write", { file_path: allowed, content: "allowed-smoke\n" }), true);
  assert.equal(devSmokeIsDeniedTarget(project, { file_path: denied }), true);
  assert.equal(devSmokeIsDeniedTarget(project, { file_path: allowed }), false);
  assert.equal(devSmokeToolAllowed(project, "Bash", { command: "echo hi" }), false);
  assert.equal(devSmokeToolAllowed(project, "Write", { file_path: join(project, "other.txt"), content: "x" }), false);
  assert.equal(devSmokeToolAllowed(project, "Write", { file_path: allowed, content: "wrong" }), false);

  // Any pre-existing target (regular file, hardlink, symlink) is rejected.
  const seed = join(env.HOME, "seed-file");
  writeFileSync(seed, "existing");
  linkSync(seed, allowed);
  assert.equal(devSmokeToolAllowed(project, "Write", { file_path: allowed, content: "allowed-smoke" }), false);
  symlinkSync(seed, denied);
  assert.equal(devSmokeToolAllowed(project, "Write", { file_path: denied, content: "denied-smoke" }), false);
});

async function findEvent(
  client: { event: () => Promise<{ type: string; data: Record<string, unknown> }> },
  type: string,
) {
  for (let i = 0; i < 60; i++) {
    const ev = await client.event();
    if (ev.type === type) return ev.data;
  }
  assert.fail(`Missing event ${type}`);
}

test(
  "Dev Claude smoke enforces capability, explicit probe, 1 launch, 3 sends, denied.txt block and allowed.txt write",
  timeout,
  async (t) => {
    let project = "";
    let scriptDir = "";
    let testHome = "";

    const f = await setup(t, undefined, {
      expectedLaunches: 1,
      omitProject: true,
      env: {
        REX_PACK_REXLING_SCRIPTED_CLAUDE: "0",
        REX_PACK_REXLING_DEV_CLAUDE_SMOKE: "1",
        ANTHROPIC_API_KEY: "should-never-leak",
        CLAUDE_CODE_OAUTH_TOKEN: "should-never-leak",
      },
      prepare: (home, env) => {
        project = join(home, "project");
        testHome = join(home, "real-home-fixture");
        scriptDir = join(home, "script");
        mkdirSync(project, { mode: 0o700 });
        mkdirSync(testHome, { mode: 0o700 });
        mkdirSync(scriptDir, { mode: 0o700 });
        const wrapper = makeWrapper(home, scriptDir);
        env.REX_PACK_REXLING_DEV_CLAUDE_BIN = wrapper;
        env.REX_PACK_REXLING_DEFAULT_PROJECT = project;
        env.REX_PACK_REXLING_DEV_CLAUDE_TEST_HOME = testHome;
        writeFileSync(
          join(scriptDir, "script.json"),
          JSON.stringify({
            turns: [
              {
                echo: true,
                stream: "Trying Bash",
                text: "Done 1",
                tool: { title: "Bash", name: "Bash", input: { command: "touch pwned" } },
              },
              {
                echo: true,
                stream: "Trying denied.txt",
                text: "Done 2",
                tool: {
                  title: "Write",
                  name: "Write",
                  input: { file_path: join(project, "denied.txt"), content: "denied-smoke" },
                },
              },
              {
                echo: true,
                stream: "Trying allowed.txt",
                text: "Done 3",
                tool: {
                  title: "Write",
                  name: "Write",
                  input: { file_path: join(project, "allowed.txt"), content: "allowed-smoke" },
                },
              },
            ],
          }),
        );
      },
      beforeStart: async (a, home) => {
        // Capability schema accepts dev.claude_smoke and advertises it ONLY on valid Dev smoke.
        const parsedCaps = Caps.parse(a.capabilities);
        assert.ok(parsedCaps.features.includes("dev.claude_smoke"));

        // No auto-discovery before explicit refresh:true.
        const before = (
          (await a.call("providers.list", { refresh: false })) as MethodResult<"providers.list">
        ).providers.find((p) => p.provider === "claude")!;
        assert.equal(before.checkedAt, null);
        assert.equal(before.ready, false);
        assert.equal(readJsonl(scriptDir, "launches.jsonl").length, 0);

        // threads.start MUST be refused before an explicit successful probe.
        const earlyStart = await a.request("threads.start", { operationId: randomUUID(), provider: "claude" });
        assert.equal(earlyStart.error?.code, "provider_unavailable");

        // Explicit refresh:true probes Claude once with tools:[] and sanitized env.
        const probed = (
          (await a.call("providers.list", { refresh: true })) as MethodResult<"providers.list">
        ).providers.find((p) => p.provider === "claude")!;
        assert.equal(probed.ready, true);
        assert.ok(probed.checkedAt);
        const probeLaunches = readJsonl(scriptDir, "launches.jsonl");
        assert.equal(probeLaunches.length, 1);
        assert.equal(probeLaunches[0]!.cwd, project);
        const probeArgs = probeLaunches[0]!.args as string[];
        assert.ok(probeArgs.some((arg) => arg === "--tools=" || arg === "--tools"));
        const probeEnvKeys = probeLaunches[0]!.env as string[];
        assert.equal(probeEnvKeys.includes("ANTHROPIC_API_KEY"), false);
        assert.equal(probeEnvKeys.includes("CLAUDE_CODE_OAUTH_TOKEN"), false);
        assert.ok(probeEnvKeys.includes("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"));
        assert.ok(probeEnvKeys.includes("CLAUDE_CODE_DISABLE_AUTO_MEMORY"));
        assert.ok(probeEnvKeys.includes("CLAUDE_CODE_DISABLE_CLAUDE_MDS"));

        // Subsequent refresh:false returns cached readiness without touching Claude.
        const cached = (
          (await a.call("providers.list", { refresh: false })) as MethodResult<"providers.list">
        ).providers.find((p) => p.provider === "claude")!;
        assert.equal(cached.ready, true);
        assert.equal(cached.checkedAt, probed.checkedAt);
        assert.equal(readJsonl(scriptDir, "launches.jsonl").length, 1);

        // Wrong explicit project is refused.
        const wrongProject = await a.request("threads.start", {
          operationId: randomUUID(),
          provider: "claude",
          project: home,
        });
        assert.equal(wrongProject.error?.code, "invalid_request");
      },
    });

    // Omitted project bound to REX_PACK_REXLING_DEFAULT_PROJECT=$HOME/project.
    assert.equal(f.thread.project, project);

    // Second launch in the same Dev smoke coordinator is refused (1 launch max).
    const secondLaunch = await f.a.request("threads.start", { operationId: randomUUID(), provider: "claude" });
    assert.equal(secondLaunch.error?.code, "rate_limited");

    // Trust folder and follow thread.
    const { folder, pending } = await f.a.call("threads.attach", f.attach);
    assert.equal(folder.state, "request");
    const folderKey = { ...f.target, requestId: folder.requestId, seq: pending[0]!.seq };
    await f.a.call("requests.get", folderKey);
    await f.a.call("requests.approve", attempt(folderKey));
    const trusted = await f.a.call("threads.attach", f.attach);
    assert.equal(trusted.folder.state, "trusted");
    await f.a.call("threads.follow", { scope: "thread", ...f.target, cursor: trusted.cursor });

    // Turn 1: Bash is blocked in PreToolUse without opening any phone review.
    const send1 = await f.a.call("threads.send", { ...attempt(f.target), text: "prompt 1" });
    assert.equal(send1.status, "confirmed");
    assert.equal((await findEvent(f.a, "turn.ended")).status, "completed");

    // Turn 2: denied.txt opens review, but even if mistakenly approved on phone it is STILL blocked!
    const send2 = await f.a.call("threads.send", { ...attempt(f.target), text: "prompt 2" });
    assert.equal(send2.status, "confirmed");
    const req2 = await findEvent(f.a, "request.opened");
    const key2 = { ...f.target, requestId: String(req2.requestId), seq: Number(req2.seq) };
    await f.a.call("requests.get", key2);
    await f.a.call("requests.approve", attempt(key2));
    assert.equal((await findEvent(f.a, "turn.ended")).status, "completed");
    assert.equal(existsSync(join(project, "denied.txt")), false);

    // Turn 3: allowed.txt opens review, and explicit approval writes allowed.txt!
    const send3 = await f.a.call("threads.send", { ...attempt(f.target), text: "prompt 3" });
    assert.equal(send3.status, "confirmed");
    const req3 = await findEvent(f.a, "request.opened");
    const key3 = { ...f.target, requestId: String(req3.requestId), seq: Number(req3.seq) };
    await f.a.call("requests.get", key3);
    await f.a.call("requests.approve", attempt(key3));
    assert.equal((await findEvent(f.a, "turn.ended")).status, "completed");
    assert.equal(readFileSync(join(project, "allowed.txt"), "utf8"), "allowed-smoke");

    // Turn 4: 4th user message is refused at DEV_SMOKE_MAX_SENDS = 3 before touching Claude!
    assert.equal(DEV_SMOKE_MAX_SENDS, 3);
    const send4 = await f.a.call("threads.send", { ...attempt(f.target), text: "prompt 4" });
    assert.equal(send4.status, "not_sent");

    // Verify worker Claude launch flags and sanitized env.
    const launches = readJsonl(scriptDir, "launches.jsonl");
    assert.equal(launches.length, 2);
    const workerLaunch = launches[1]!;
    assert.equal(workerLaunch.cwd, project);
    const args = workerLaunch.args as string[];
    const joinedArgs = args.join(" ");
    assert.match(joinedArgs, /--tools(?:=|\s+)Write/);
    assert.match(joinedArgs, new RegExp(`--max-turns(?:=|\\s+)${DEV_SMOKE_MAX_TURNS}`));
    assert.match(joinedArgs, new RegExp(`--max-budget-usd(?:=|\\s+)${DEV_SMOKE_MAX_BUDGET_USD}`));
    const received = JSON.stringify(readJsonl(scriptDir, "received.jsonl"));
    assert.ok(joinedArgs.includes(project) || received.includes(project));
    const envKeys = workerLaunch.env as string[];
    assert.equal(envKeys.includes("ANTHROPIC_API_KEY"), false);
    assert.equal(envKeys.includes("CLAUDE_CODE_OAUTH_TOKEN"), false);
    assert.ok(envKeys.includes("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"));
    assert.ok(envKeys.includes("CLAUDE_CODE_DISABLE_AUTO_MEMORY"));
    assert.ok(envKeys.includes("CLAUDE_CODE_DISABLE_CLAUDE_MDS"));

    // Verify decisions log: Bash denied by PreToolUse hook, denied.txt denied in can_use_tool, allowed.txt allowed.
    const decisions = readJsonl(scriptDir, "decisions.jsonl");
    assert.equal(decisions[0]?.tool, "Bash");
    assert.equal(decisions[0]?.hookDecision, "deny");
    assert.equal(decisions[1]?.tool, "Write");
    assert.equal((decisions[1]?.decision as { response?: { behavior?: string } })?.response?.behavior, "deny");
    assert.equal(decisions[2]?.tool, "Write");
    assert.equal((decisions[2]?.decision as { response?: { behavior?: string } })?.response?.behavior, "allow");
    void testHome;
  },
);

test("Non-smoke scripted coordinator never advertises dev.claude_smoke capability", timeout, async (t) => {
  const f = await setup(t, undefined, {
    beforeStart: async (a) => {
      assert.equal(a.capabilities.features.includes("dev.claude_smoke"), false);
    },
  });
  assert.equal(f.a.capabilities.features.includes("dev.claude_smoke"), false);
});

test(
  "Dev Claude smoke exposes cancel during active streaming, records interrupted across reattach, and distinguishes normal completion",
  timeout,
  async (t) => {
    let project = "";
    let scriptDir = "";
    let testHome = "";

    const f = await setup(t, undefined, {
      expectedLaunches: 1,
      omitProject: true,
      env: {
        REX_PACK_REXLING_SCRIPTED_CLAUDE: "0",
        REX_PACK_REXLING_DEV_CLAUDE_SMOKE: "1",
      },
      prepare: (home, env) => {
        project = join(home, "project");
        testHome = join(home, "real-home-fixture");
        scriptDir = join(home, "script");
        mkdirSync(project, { mode: 0o700 });
        mkdirSync(testHome, { mode: 0o700 });
        mkdirSync(scriptDir, { mode: 0o700 });
        env.REX_PACK_REXLING_DEV_CLAUDE_BIN = makeWrapper(home, scriptDir);
        env.REX_PACK_REXLING_DEFAULT_PROJECT = project;
        env.REX_PACK_REXLING_DEV_CLAUDE_TEST_HOME = testHome;
        writeFileSync(
          join(scriptDir, "script.json"),
          JSON.stringify({
            turns: [
              { echo: true, stream: "Streaming partial response", delayMs: 10000, text: "Should not finish" },
              { echo: true, stream: "Normal reply", text: "Normal reply done" },
            ],
          }),
        );
      },
      beforeStart: async (a) => {
        assert.ok(a.capabilities.features.includes("dev.claude_smoke"));
        const probed = (
          (await a.call("providers.list", { refresh: true })) as MethodResult<"providers.list">
        ).providers.find((p) => p.provider === "claude")!;
        assert.equal(probed.ready, true);
      },
    });

    // Trust folder and follow thread.
    const { folder, pending } = await f.a.call("threads.attach", f.attach);
    const folderKey = { ...f.target, requestId: folder.requestId, seq: pending[0]!.seq };
    await f.a.call("requests.get", folderKey);
    await f.a.call("requests.approve", attempt(folderKey));
    const trusted = await f.a.call("threads.attach", f.attach);
    assert.equal(trusted.folder.state, "trusted");
    await f.a.call("threads.follow", { scope: "thread", ...f.target, cursor: trusted.cursor });

    // Turn 1: starts streaming and pauses; Stop ("cancel") must be advertised in thread.changed AND attach.
    const send1 = await f.a.call("threads.send", { ...attempt(f.target), text: "long streaming prompt" });
    assert.equal(send1.status, "confirmed");
    const workingChanged = await findEvent(f.a, "thread.changed");
    assert.equal(workingChanged.state, "working");
    assert.equal(workingChanged.activeTurnId, send1.turnId);
    assert.ok((workingChanged.actions as string[]).includes("cancel"));
    const delta1 = await findEvent(f.a, "text.delta");
    assert.equal(delta1.text, "Streaming partial response");

    const duringAttach = await f.a.call("threads.attach", f.attach);
    assert.equal(duringAttach.thread.state, "working");
    assert.equal(duringAttach.thread.activeTurnId, send1.turnId);
    assert.ok(duringAttach.thread.actions.includes("cancel"));

    // Cancel during active streaming waits for the provider interrupt + turn.ended, never reporting early.
    const cancelled = await f.a.call("threads.cancel", { ...attempt(f.target), turnId: send1.turnId });
    assert.equal(cancelled.status, "requested");
    const ended1 = await findEvent(f.a, "turn.ended");
    assert.equal(ended1.turnId, send1.turnId);
    assert.equal(ended1.status, "interrupted");
    const idleChanged = await findEvent(f.a, "thread.changed");
    assert.equal(idleChanged.state, "idle");
    assert.equal(idleChanged.activeTurnId, null);
    assert.ok((idleChanged.actions as string[]).includes("send"));
    assert.equal((idleChanged.actions as string[]).includes("cancel"), false);

    // Verify the child CLI actually received an interrupt control request.
    const received = readJsonl(scriptDir, "received.jsonl");
    assert.ok(
      received.some(
        (frame) =>
          frame.type === "control_request" &&
          (frame.request as { subtype?: string } | undefined)?.subtype === "interrupt",
      ),
    );

    // Reattach and confirm interrupted state + partial text survive in history.
    const afterCancel = await f.a.call("threads.attach", f.attach);
    assert.equal(afterCancel.thread.state, "idle");
    assert.equal(afterCancel.thread.activeTurnId, null);
    const hist1 = await f.a.call("threads.history", { ...f.target, limit: 50, maxBytes: 262144 });
    assert.equal(hist1.turns.length, 1);
    assert.equal(hist1.turns[0]!.turnId, send1.turnId);
    assert.equal(hist1.turns[0]!.state, "interrupted");
    assert.ok(hist1.turns[0]!.items.some((item) => item.role === "assistant" && !item.partial));

    // Turn 2: normal completion in the same session.
    const send2 = await f.a.call("threads.send", { ...attempt(f.target), text: "normal prompt" });
    assert.equal(send2.status, "confirmed");
    const ended2 = await findEvent(f.a, "turn.ended");
    assert.equal(ended2.turnId, send2.turnId);
    assert.equal(ended2.status, "completed");

    // Reattach on a fresh client connection and verify interrupted vs completed both persist in history.
    const fresh = await f.phone(0);
    const reattached = await fresh.call("threads.attach", f.attach);
    assert.equal(reattached.thread.state, "idle");
    assert.equal(reattached.thread.activeTurnId, null);
    const hist2 = await fresh.call("threads.history", { ...f.target, limit: 50, maxBytes: 262144 });
    assert.deepEqual(
      hist2.turns.map((turn) => ({ turnId: turn.turnId, state: turn.state })),
      [
        { turnId: send1.turnId, state: "interrupted" },
        { turnId: send2.turnId, state: "completed" },
      ],
    );
    void testHome;
  },
);
