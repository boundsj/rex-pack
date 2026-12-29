import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Caps, type MethodResult } from "../../src/protocol/rexling-v1.ts";
import {
  DEV_PI_SMOKE_MAX_SENDS,
  devPiSmoke,
  devPiSmokeEnv,
  devPiSmokeSystemPrompt,
} from "../../src/rexling/dev-pi-smoke.ts";
import { probeProvider } from "../../src/rexling/provider-probe.ts";
import { startCoordinator } from "../../src/rexling/server.ts";
import { sandbox, setup } from "../helpers/rexling-reader.ts";

const timeout = { timeout: 25000 };
const helper = join(import.meta.dirname, "../helpers/fake-pi.ts");
const attempt = (key: object) => ({ ...key, operationId: randomUUID() });

function makePiWrapper(dir: string, logDir: string, name = "pi-inkling"): string {
  const bin = join(dir, name);
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  writeFileSync(
    bin,
    `#!/bin/sh\nFAKE_PI_DIR=${quote(logDir)} exec ${quote(process.execPath)} --experimental-strip-types --no-warnings ${quote(helper)} "$@"\n`,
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

test("devPiSmoke validates opt-in, supports pi-inkling binary, rejects conflicts and sanitizes env", async (t) => {
  const { env, paths } = await sandbox(t);
  const project = join(env.HOME, "project");
  const testHome = join(env.HOME, "fake-real-home");
  const logDir = join(env.HOME, "pi-logs");
  mkdirSync(project, { mode: 0o700 });
  mkdirSync(testHome, { mode: 0o700 });
  mkdirSync(logDir, { mode: 0o700 });
  const bin = makePiWrapper(env.HOME, logDir, "pi-inkling");
  const valid: NodeJS.ProcessEnv = {
    HOME: env.HOME,
    REX_PACK_REXLING_TEST_SOCKET: env.REX_PACK_REXLING_TEST_SOCKET,
    REX_PACK_REXLING_DEV_PI_SMOKE: "1",
    REX_PACK_REXLING_DEV_PI_BIN: bin,
    REX_PACK_REXLING_DEFAULT_PROJECT: project,
    REX_PACK_REXLING_DEV_PI_TEST_HOME: testHome,
  };

  assert.equal(devPiSmoke(env.HOME, { HOME: env.HOME }), null);
  assert.deepEqual(devPiSmoke(env.HOME, valid), { command: bin, project, realHome: testHome });

  for (const bad of [
    { ...valid, REX_PACK_REXLING_DEV_PI_SMOKE: "0" },
    { ...valid, REX_PACK_REXLING_SCRIPTED_PI: "1" },
    { ...valid, REX_PACK_REXLING_SCRIPTED_CLAUDE: "1" },
    { ...valid, REX_PACK_REXLING_FAKE_PI_CLI: helper },
    { ...valid, REX_PACK_REXLING_TEST_SOCKET: undefined },
    { ...valid, REX_PACK_REXLING_DEV_PI_PROJECT: join(env.HOME, "other") },
  ]) {
    assert.throws(() => devPiSmoke(env.HOME, bad), /install_blocked|cannot|pin|match|set|isolated/i);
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

  chmodSync(bin, 0o770);
  assert.throws(() => devPiSmoke(env.HOME, valid), /non-writable/);
  chmodSync(bin, 0o700);

  const priorUser = process.env.USER;
  let clean: NodeJS.ProcessEnv;
  try {
    process.env.USER = "spoofed-pi-user";
    clean = devPiSmokeEnv(testHome, env.HOME);
  } finally {
    if (priorUser === undefined) delete process.env.USER;
    else process.env.USER = priorUser;
  }
  assert.equal(clean.HOME, testHome);
  assert.equal(clean.USER, userInfo().username);
  assert.notEqual(clean.USER, "spoofed-pi-user");
  assert.equal(clean.TMPDIR, join(env.HOME, "tmp"));
  assert.equal(statSync(clean.TMPDIR!).isDirectory(), true);
  assert.equal(clean.PI_TELEMETRY, "0");
  assert.equal("ANTHROPIC_API_KEY" in clean, false);
  assert.equal("OPENAI_API_KEY" in clean, false);
  assert.equal("REX_PACK_MCP_TOKEN" in clean, false);
  assert.ok(devPiSmokeSystemPrompt(project).includes(project));

  // Probe classification: old version, missing --no-tools, signed_out, credential error, unsupported flag.
  for (const [mode, expected] of [
    ["pre-110-version", { signIn: "unverified", reason: "discovery_unsupported" }],
    ["missing-no-tools", { signIn: "unverified", reason: "discovery_unsupported" }],
    ["no-models", { signIn: "signed_out", reason: undefined }],
    ["credential-error", { signIn: "unverified", reason: undefined }],
    ["unsupported-flag", { signIn: "unverified", reason: "discovery_unsupported" }],
  ] as const) {
    writeFileSync(join(logDir, "mode"), mode);
    const ev = await probeProvider(env.HOME, valid, "pi", AbortSignal.timeout(5000));
    assert.equal(ev.signIn, expected.signIn, mode);
    assert.equal(ev.reason, expected.reason, mode);
  }
});

test(
  "Dev Pi smoke exposes chat-only actions, strict isolation flags, active-stream cancel, reattach and 3-send cap",
  timeout,
  async (t) => {
    let project = "";
    let logDir = "";
    let testHome = "";

    const f = await setup(t, undefined, {
      expectedLaunches: 1,
      provider: "pi",
      omitProject: true,
      env: {
        REX_PACK_REXLING_SCRIPTED_CLAUDE: "0",
        REX_PACK_REXLING_DEV_PI_SMOKE: "1",
        ANTHROPIC_API_KEY: "should-never-leak",
        OPENAI_API_KEY: "should-never-leak",
      },
      prepare: (home, env) => {
        project = join(home, "project");
        testHome = join(home, "real-home-fixture");
        logDir = join(home, "pi-logs");
        mkdirSync(project, { mode: 0o700 });
        mkdirSync(testHome, { mode: 0o700 });
        mkdirSync(logDir, { mode: 0o700 });
        env.REX_PACK_REXLING_DEV_PI_BIN = makePiWrapper(home, logDir, "pi-inkling");
        env.REX_PACK_REXLING_DEFAULT_PROJECT = project;
        env.REX_PACK_REXLING_DEV_PI_TEST_HOME = testHome;
      },
      beforeStart: async (a, home) => {
        const parsedCaps = Caps.parse(a.capabilities);
        assert.ok(parsedCaps.features.includes("dev.pi_smoke"));
        assert.equal(parsedCaps.features.includes("dev.claude_smoke"), false);

        // No auto-discovery before refresh:true, and start refused before probe.
        const before = (
          (await a.call("providers.list", { refresh: false })) as MethodResult<"providers.list">
        ).providers.find((p) => p.provider === "pi")!;
        assert.equal(before.checkedAt, null);
        assert.equal(before.ready, false);
        assert.equal(readJsonl(logDir, "launches.jsonl").length, 0);

        const early = await a.request("threads.start", { operationId: randomUUID(), provider: "pi" });
        assert.equal(early.error?.code, "provider_unavailable");

        // Explicit probe verifies chat-only actions (NO approve/deny/answer) and cached refresh:false.
        const probed = (
          (await a.call("providers.list", { refresh: true })) as MethodResult<"providers.list">
        ).providers.find((p) => p.provider === "pi")!;
        assert.equal(probed.ready, true);
        assert.equal(probed.sdk, "not_required");
        assert.equal(probed.catalog, "none");
        assert.deepEqual(probed.actions, ["start", "models", "attach", "history", "send", "cancel", "folder"]);
        const probeCount = readJsonl(logDir, "launches.jsonl").length;
        assert.equal(probeCount, 3); // --version, --help, --list-models

        const cached = (
          (await a.call("providers.list", { refresh: false })) as MethodResult<"providers.list">
        ).providers.find((p) => p.provider === "pi")!;
        assert.equal(cached.ready, true);
        assert.equal(cached.checkedAt, probed.checkedAt);
        assert.equal(readJsonl(logDir, "launches.jsonl").length, probeCount);

        // Wrong project or non-pi provider refused.
        const wrongProject = await a.request("threads.start", {
          operationId: randomUUID(),
          provider: "pi",
          project: home,
        });
        assert.equal(wrongProject.error?.code, "invalid_request");
        const wrongProvider = await a.request("threads.start", { operationId: randomUUID(), provider: "claude" });
        assert.equal(wrongProvider.error?.code, "unsupported_action");
      },
    });

    assert.equal(f.thread.project, project);
    const secondLaunch = await f.a.request("threads.start", { operationId: randomUUID(), provider: "pi" });
    assert.equal(secondLaunch.error?.code, "rate_limited");

    // Trust folder and follow thread.
    const { folder, pending } = await f.a.call("threads.attach", f.attach);
    const folderKey = { ...f.target, requestId: folder.requestId, seq: pending[0]!.seq };
    await f.a.call("requests.get", folderKey);
    await f.a.call("requests.approve", attempt(folderKey));
    const trusted = await f.a.call("threads.attach", f.attach);
    assert.equal(trusted.folder.state, "trusted");
    await f.a.call("threads.follow", { scope: "thread", ...f.target, cursor: trusted.cursor });

    // Turn 1: streaming + active cancel -> interrupted in history.
    writeFileSync(join(logDir, "mode"), "blocking");
    const send1 = await f.a.call("threads.send", { ...attempt(f.target), text: "stream and cancel" });
    assert.equal(send1.status, "confirmed");
    const delta1 = await findEvent(f.a, "text.delta");
    assert.equal(delta1.text, "working ");
    const cancelled = await f.a.call("threads.cancel", { ...attempt(f.target), turnId: send1.turnId });
    assert.equal(cancelled.status, "requested");
    const ended1 = await findEvent(f.a, "turn.ended");
    assert.equal(ended1.status, "interrupted");

    // Turn 2 & Turn 3: normal completions.
    writeFileSync(join(logDir, "mode"), "turn");
    const send2 = await f.a.call("threads.send", { ...attempt(f.target), text: "hello pi" });
    assert.equal(send2.status, "confirmed");
    assert.equal((await findEvent(f.a, "turn.ended")).status, "completed");

    const send3 = await f.a.call("threads.send", { ...attempt(f.target), text: "third message" });
    assert.equal(send3.status, "confirmed");
    assert.equal((await findEvent(f.a, "turn.ended")).status, "completed");

    // Turn 4: 4th user message is refused at DEV_PI_SMOKE_MAX_SENDS = 3.
    assert.equal(DEV_PI_SMOKE_MAX_SENDS, 3);
    const send4 = await f.a.call("threads.send", { ...attempt(f.target), text: "fourth message" });
    assert.equal(send4.status, "not_sent");

    // Reattach on a fresh client and verify interrupted + completed turns survive in history.
    const fresh = await f.phone(0);
    await fresh.call("threads.attach", f.attach);
    const hist = await fresh.call("threads.history", { ...f.target, limit: 50, maxBytes: 262144 });
    assert.deepEqual(
      hist.turns.map((turn) => ({ turnId: turn.turnId, state: turn.state })),
      [
        { turnId: send1.turnId, state: "interrupted" },
        { turnId: send2.turnId, state: "completed" },
        { turnId: send3.turnId, state: "completed" },
      ],
    );

    // Verify worker Pi RPC launch passed all isolation flags and zero leaked credentials.
    const launches = readJsonl(logDir, "launches.jsonl");
    const rpcLaunch = launches.find((entry) => (entry.args as string[]).includes("--mode"))!;
    assert.ok(rpcLaunch);
    assert.equal(rpcLaunch.cwd, project);
    const args = rpcLaunch.args as string[];
    for (const flag of [
      "--mode",
      "rpc",
      "--no-tools",
      "--exclude-tools",
      "*",
      "--no-mcp",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-approve",
      "--no-session",
    ]) {
      assert.ok(args.includes(flag), `missing flag ${flag}`);
    }
    const envKeys = rpcLaunch.env as string[];
    assert.equal(envKeys.includes("ANTHROPIC_API_KEY"), false);
    assert.equal(envKeys.includes("OPENAI_API_KEY"), false);
    assert.ok(envKeys.includes("PI_TELEMETRY"));
    // Positive zero-tools attestation ran via explicit --extension and blocked tool_call.
    const extFlag = args.indexOf("--extension");
    assert.ok(extFlag >= 0 && typeof args[extFlag + 1] === "string");
    assert.ok(args[extFlag + 1]!.startsWith(f.paths.runtime));
    assert.equal(args[extFlag + 1]!.startsWith(project), false);
    const attestLog = readJsonl(logDir, "attest.jsonl");
    assert.equal((attestLog[0]?.toolDecision as { block?: boolean } | undefined)?.block, true);
    void testHome;
  },
);

test("Dev Pi smoke fails closed and blocks policy if a tool_execution_start event ever arrives", timeout, async (t) => {
  let project = "";
  let logDir = "";
  let testHome = "";

  const f = await setup(t, undefined, {
    expectedLaunches: 1,
    provider: "pi",
    omitProject: true,
    env: {
      REX_PACK_REXLING_SCRIPTED_CLAUDE: "0",
      REX_PACK_REXLING_DEV_PI_SMOKE: "1",
    },
    prepare: (home, env) => {
      project = join(home, "project");
      testHome = join(home, "real-home-fixture");
      logDir = join(home, "pi-logs");
      mkdirSync(project, { mode: 0o700 });
      mkdirSync(testHome, { mode: 0o700 });
      mkdirSync(logDir, { mode: 0o700 });
      env.REX_PACK_REXLING_DEV_PI_BIN = makePiWrapper(home, logDir, "pi-inkling");
      env.REX_PACK_REXLING_DEFAULT_PROJECT = project;
      env.REX_PACK_REXLING_DEV_PI_TEST_HOME = testHome;
    },
    beforeStart: async (a) => {
      const probed = (
        (await a.call("providers.list", { refresh: true })) as MethodResult<"providers.list">
      ).providers.find((p) => p.provider === "pi")!;
      assert.equal(probed.ready, true);
    },
  });

  const { folder, pending } = await f.a.call("threads.attach", f.attach);
  const folderKey = { ...f.target, requestId: folder.requestId, seq: pending[0]!.seq };
  await f.a.call("requests.get", folderKey);
  await f.a.call("requests.approve", attempt(folderKey));
  const trusted = await f.a.call("threads.attach", f.attach);
  await f.a.call("threads.follow", { scope: "thread", ...f.target, cursor: trusted.cursor });

  writeFileSync(join(logDir, "mode"), "tools");
  await f.a.call("threads.send", { ...attempt(f.target), text: "trigger unexpected tool" });
  const changed = await findEvent(f.a, "folder.changed");
  assert.equal(changed.state, "changed");
  const unavailable = await f.wait(f.a, "unavailable");
  assert.equal(unavailable.reason, "provider_session_closed");
  assert.deepEqual(unavailable.actions, ["attach"]);
  void testHome;
});

test(
  "Dev Pi smoke rejects leading /, !, @ commands before dispatch and refuses mismatched/failed RPC acks",
  timeout,
  async (t) => {
    let project = "";
    let logDir = "";
    let testHome = "";

    const f = await setup(t, undefined, {
      expectedLaunches: 1,
      provider: "pi",
      omitProject: true,
      env: {
        REX_PACK_REXLING_SCRIPTED_CLAUDE: "0",
        REX_PACK_REXLING_DEV_PI_SMOKE: "1",
      },
      prepare: (home, env) => {
        project = join(home, "project");
        testHome = join(home, "real-home-fixture");
        logDir = join(home, "pi-logs");
        mkdirSync(project, { mode: 0o700 });
        mkdirSync(testHome, { mode: 0o700 });
        mkdirSync(logDir, { mode: 0o700 });
        env.REX_PACK_REXLING_DEV_PI_BIN = makePiWrapper(home, logDir, "pi-inkling");
        env.REX_PACK_REXLING_DEFAULT_PROJECT = project;
        env.REX_PACK_REXLING_DEV_PI_TEST_HOME = testHome;
      },
      beforeStart: async (a) => {
        const probed = (
          (await a.call("providers.list", { refresh: true })) as MethodResult<"providers.list">
        ).providers.find((p) => p.provider === "pi")!;
        assert.equal(probed.ready, true);
      },
    });

    const { folder, pending } = await f.a.call("threads.attach", f.attach);
    const folderKey = { ...f.target, requestId: folder.requestId, seq: pending[0]!.seq };
    await f.a.call("requests.get", folderKey);
    await f.a.call("requests.approve", attempt(folderKey));
    const trusted = await f.a.call("threads.attach", f.attach);
    await f.a.call("threads.follow", { scope: "thread", ...f.target, cursor: trusted.cursor });

    // Leading /, !, @ (with optional leading whitespace) must be refused before any prompt RPC.
    for (const badPrompt of ["/compact", "!id", "  @secret.txt"]) {
      const res = await f.a.call("threads.send", { ...attempt(f.target), text: badPrompt });
      assert.equal(res.status, "not_sent", badPrompt);
    }
    const promptsBefore = readJsonl(logDir, "received.jsonl").filter((cmd) => cmd.type === "prompt");
    assert.equal(promptsBefore.length, 0);

    // Mismatched command in RPC response must not confirm result_echo.
    writeFileSync(join(logDir, "mode"), "malformed-prompt-command");
    const badAck = await f.a.call("threads.send", { ...attempt(f.target), text: "plain text" });
    assert.equal(badAck.status, "not_sent");

    // Zero phantom user rows in history after all refusals.
    const hist = await f.a.call("threads.history", { ...f.target, limit: 50, maxBytes: 262144 });
    assert.equal(hist.turns.length, 0);
    void testHome;
  },
);

test("Dev Pi smoke refuses get_state reporting active tools before any prompt", timeout, async (t) => {
  let project = "";
  let logDir = "";
  let testHome = "";

  const f = await setup(t, undefined, {
    expectedLaunches: 1,
    provider: "pi",
    omitProject: true,
    env: {
      REX_PACK_REXLING_SCRIPTED_CLAUDE: "0",
      REX_PACK_REXLING_DEV_PI_SMOKE: "1",
    },
    prepare: (home, env) => {
      project = join(home, "project");
      testHome = join(home, "real-home-fixture");
      logDir = join(home, "pi-logs");
      mkdirSync(project, { mode: 0o700 });
      mkdirSync(testHome, { mode: 0o700 });
      mkdirSync(logDir, { mode: 0o700 });
      env.REX_PACK_REXLING_DEV_PI_BIN = makePiWrapper(home, logDir, "pi-inkling");
      env.REX_PACK_REXLING_DEFAULT_PROJECT = project;
      env.REX_PACK_REXLING_DEV_PI_TEST_HOME = testHome;
    },
    beforeStart: async (a) => {
      const probed = (
        (await a.call("providers.list", { refresh: true })) as MethodResult<"providers.list">
      ).providers.find((p) => p.provider === "pi")!;
      assert.equal(probed.ready, true);
    },
  });

  const { folder, pending } = await f.a.call("threads.attach", f.attach);
  const folderKey = { ...f.target, requestId: folder.requestId, seq: pending[0]!.seq };
  await f.a.call("requests.get", folderKey);
  await f.a.call("requests.approve", attempt(folderKey));
  const trusted = await f.a.call("threads.attach", f.attach);
  await f.a.call("threads.follow", { scope: "thread", ...f.target, cursor: trusted.cursor });

  writeFileSync(join(logDir, "mode"), "tools-active");
  const res = await f.a.call("threads.send", { ...attempt(f.target), text: "hello" });
  assert.equal(res.status, "not_sent");
  const prompts = readJsonl(logDir, "received.jsonl").filter((cmd) => cmd.type === "prompt");
  assert.equal(prompts.length, 0);
  void testHome;
});

for (const mode of ["missing-attestation", "nonzero-attestation"] as const) {
  test(`Dev Pi smoke fails closed on ${mode} and cleans up attestation files`, timeout, async (t) => {
    let project = "";
    let logDir = "";
    let testHome = "";

    const f = await setup(t, undefined, {
      expectedLaunches: 1,
      provider: "pi",
      omitProject: true,
      env: {
        REX_PACK_REXLING_SCRIPTED_CLAUDE: "0",
        REX_PACK_REXLING_DEV_PI_SMOKE: "1",
      },
      prepare: (home, env) => {
        project = join(home, "project");
        testHome = join(home, "real-home-fixture");
        logDir = join(home, "pi-logs");
        mkdirSync(project, { mode: 0o700 });
        mkdirSync(testHome, { mode: 0o700 });
        mkdirSync(logDir, { mode: 0o700 });
        env.REX_PACK_REXLING_DEV_PI_BIN = makePiWrapper(home, logDir, "pi-inkling");
        env.REX_PACK_REXLING_DEFAULT_PROJECT = project;
        env.REX_PACK_REXLING_DEV_PI_TEST_HOME = testHome;
      },
      beforeStart: async (a) => {
        const probed = (
          (await a.call("providers.list", { refresh: true })) as MethodResult<"providers.list">
        ).providers.find((p) => p.provider === "pi")!;
        assert.equal(probed.ready, true);
      },
    });

    const { folder, pending } = await f.a.call("threads.attach", f.attach);
    const folderKey = { ...f.target, requestId: folder.requestId, seq: pending[0]!.seq };
    await f.a.call("requests.get", folderKey);
    await f.a.call("requests.approve", attempt(folderKey));
    const trusted = await f.a.call("threads.attach", f.attach);
    await f.a.call("threads.follow", { scope: "thread", ...f.target, cursor: trusted.cursor });

    writeFileSync(join(logDir, "mode"), mode);
    const res = await f.a.call("threads.send", { ...attempt(f.target), text: "hello" });
    assert.equal(res.status, "not_sent");
    const prompts = readJsonl(logDir, "received.jsonl").filter((cmd) => cmd.type === "prompt");
    assert.equal(prompts.length, 0);
    const launches = readJsonl(logDir, "launches.jsonl");
    const rpc = launches.find((entry) => (entry.args as string[]).includes("--extension"))!;
    const extPath = (rpc.args as string[])[(rpc.args as string[]).indexOf("--extension") + 1]!;
    assert.equal(existsSync(extPath), false);
    void testHome;
  });
}

test(
  "Multi-provider Dev smoke runs Claude and Pi in one service with targeted refresh and 1 launch per provider",
  timeout,
  async (t) => {
    let project = "";
    let piLogDir = "";
    let claudeDir = "";
    const claudeHelper = join(import.meta.dirname, "../helpers/fake-claude-cli.ts");
    const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

    const f = await setup(t, undefined, {
      expectedLaunches: 2,
      provider: "claude",
      omitProject: true,
      env: {
        REX_PACK_REXLING_SCRIPTED_CLAUDE: "0",
        REX_PACK_REXLING_DEV_CLAUDE_SMOKE: "1",
        REX_PACK_REXLING_DEV_PI_SMOKE: "1",
      },
      prepare: (home, env) => {
        project = join(home, "project");
        const testHome = join(home, "real-home-fixture");
        piLogDir = join(home, "pi-logs");
        claudeDir = join(home, "claude-logs");
        mkdirSync(project, { mode: 0o700 });
        mkdirSync(testHome, { mode: 0o700 });
        mkdirSync(piLogDir, { mode: 0o700 });
        mkdirSync(claudeDir, { mode: 0o700 });
        const claudeBin = join(home, "claude-bin");
        writeFileSync(
          claudeBin,
          `#!/bin/sh\nFAKE_CLAUDE_DIR=${quote(claudeDir)} exec ${quote(process.execPath)} --experimental-strip-types --no-warnings ${quote(claudeHelper)} "$@"\n`,
          { mode: 0o700 },
        );
        writeFileSync(join(claudeDir, "script.json"), JSON.stringify({ turns: [{ echo: true, text: "Claude ok" }] }));
        env.REX_PACK_REXLING_DEV_CLAUDE_BIN = claudeBin;
        env.REX_PACK_REXLING_DEV_CLAUDE_TEST_HOME = testHome;
        env.REX_PACK_REXLING_DEV_PI_BIN = makePiWrapper(home, piLogDir, "pi-inkling");
        env.REX_PACK_REXLING_DEV_PI_TEST_HOME = testHome;
        env.REX_PACK_REXLING_DEFAULT_PROJECT = project;
      },
      beforeStart: async (a) => {
        const caps = Caps.parse(a.capabilities);
        assert.ok(caps.features.includes("dev.claude_smoke"));
        assert.ok(caps.features.includes("dev.pi_smoke"));

        // Targeted refresh:true for claude MUST NOT touch pi.
        const claudeList = (
          (await a.call("providers.list", { refresh: true, provider: "claude" })) as MethodResult<"providers.list">
        ).providers;
        assert.equal(claudeList.find((p) => p.provider === "claude")?.ready, true);
        assert.equal(claudeList.find((p) => p.provider === "pi")?.checkedAt, null);
        assert.equal(readJsonl(claudeDir, "launches.jsonl").length, 1);
        assert.equal(readJsonl(piLogDir, "launches.jsonl").length, 0);

        // Pi start is still blocked until pi itself is explicitly probed.
        const earlyPi = await a.request("threads.start", { operationId: randomUUID(), provider: "pi" });
        assert.equal(earlyPi.error?.code, "provider_unavailable");

        // Targeted refresh:true for pi probes ONLY pi (claude launch count stays 1).
        const piList = (
          (await a.call("providers.list", { refresh: true, provider: "pi" })) as MethodResult<"providers.list">
        ).providers;
        assert.equal(piList.find((p) => p.provider === "pi")?.ready, true);
        assert.equal(readJsonl(claudeDir, "launches.jsonl").length, 1);
        assert.equal(readJsonl(piLogDir, "launches.jsonl").length, 3);
      },
    });

    // Claude already launched by setup(); second Claude launch is refused, while Pi gets its own 1 launch!
    assert.equal(f.thread.provider, "claude");
    assert.equal(f.thread.project, project);
    const secondClaude = await f.a.request("threads.start", { operationId: randomUUID(), provider: "claude" });
    assert.equal(secondClaude.error?.code, "rate_limited");

    const piStart = await f.a.call("threads.start", { operationId: randomUUID(), provider: "pi" });
    assert.equal(piStart.status, "accepted");
    const secondPi = await f.a.request("threads.start", { operationId: randomUUID(), provider: "pi" });
    assert.equal(secondPi.error?.code, "rate_limited");
  },
);
