import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CLI } from "../../src/install.ts";
import { HostSpec } from "../../src/protocol/host.ts";
import { Caps, type MethodResult } from "../../src/protocol/rexling-v1.ts";
import { checkIsolatedClaudeInit, checkLoadedClaudeSettings } from "../../src/providers/claude-settings.ts";
import { PiSession } from "../../src/providers/pi.ts";
import { readerSettingsBlock } from "../../src/providers/reader-settings.ts";
import {
  prodClaudeWriteAllowed,
  trustedBinary,
  wrapProdClaudeCanUseTool,
  wrapProdClaudeHooks,
} from "../../src/rexling/prod-providers.ts";
import { probeProvider } from "../../src/rexling/provider-probe.ts";
import { rexlingService, rexlingStatus } from "../../src/rexling/service.ts";
import { reserveWorker, scriptedContext, workerGrants } from "../../src/rexling/worker-registration.ts";
import { type Launchctl, rexlingPaths, target } from "../../src/sys/rexling-paths.ts";
import { sandbox, setup } from "../helpers/rexling-reader.ts";

const timeout = { timeout: 25000 };
const claudeHelper = join(import.meta.dirname, "../helpers/fake-claude-cli.ts");
const piHelper = join(import.meta.dirname, "../helpers/fake-pi.ts");
const attempt = (key: object) => ({ ...key, operationId: randomUUID() });
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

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

test("production providers opt-in is discoverable in status and dry-run, binds planId, and removes grants on --providers off", async (t) => {
  const { env } = await sandbox(t);
  delete env.REX_PACK_REXLING_SCRIPTED_CLAUDE;
  delete env.REX_PACK_REXLING_TEST_SOCKET;
  const paths = rexlingPaths(env);
  const run: Launchctl = (args) =>
    args[0] === "print" && args[1] === target
      ? { code: 113, stdout: "", stderr: "Could not find service" }
      : { code: 0, stdout: "", stderr: "" };
  const deps = { env, nodePath: process.execPath, launchctl: run };

  // Default off before setup.
  const before = await rexlingStatus(deps);
  assert.equal(before.providers, false);
  assert.equal(before.login, false);
  assert.equal(before.monitoring, false);
  assert.deepEqual(before.capabilities.features, ["threads.list", "threads.follow", "threads.unfollow"]);

  // Dry-run shows providers off vs on and changes planId.
  const planOff = await rexlingService({ action: "setup", dryRun: true, providers: false }, deps);
  const planOn = await rexlingService({ action: "setup", dryRun: true, providers: true }, deps);
  assert.equal(planOff.plan!.providers, "off");
  assert.equal(planOn.plan!.providers, "on");
  assert.notEqual(planOff.plan!.planId, planOn.plan!.planId);
  assert.equal(planOn.plan!.startup, "off");
  assert.equal(planOn.plan!.monitoring, false);

  // Text status and setup dry-run explicitly describe provider access.
  const textStatus = execFileSync(process.execPath, [CLI, "rexling", "status"], { env, encoding: "utf8" });
  assert.match(textStatus, /providers off/);
  const textDryOn = execFileSync(process.execPath, [CLI, "rexling", "setup", "--providers", "on", "--dry-run"], {
    env,
    encoding: "utf8",
  });
  assert.match(textDryOn, /Startup off\s+·\s+providers on/);
  const textDryOff = execFileSync(process.execPath, [CLI, "rexling", "setup", "--providers", "off", "--dry-run"], {
    env,
    encoding: "utf8",
  });
  assert.match(textDryOff, /Startup off\s+·\s+providers off/);

  // Applying --providers on enables standard v1 Reader capabilities (zero dev.*_smoke features) with login/monitoring still off.
  const applied = await rexlingService(
    { action: "setup", yes: true, planId: planOn.plan!.planId, providers: true },
    deps,
  );
  assert.equal(applied.status.providers, true);
  assert.equal(applied.status.login, false);
  assert.equal(applied.status.monitoring, false);
  const statusOn = await rexlingStatus(deps);
  assert.equal(statusOn.providers, true);
  assert.ok(statusOn.capabilities.features.includes("threads.start"));
  assert.equal(
    statusOn.capabilities.features.some((f) => f.startsWith("dev.")),
    false,
  );

  // Reserve a worker grant while stopped with no plist; switching --providers off MUST still remove it!
  reserveWorker(paths, scriptedContext(env.HOME, "claude"));
  const grantsBefore = [...workerGrants(paths)];
  assert.equal(grantsBefore.length, 1);
  const grantFile = grantsBefore[0]!.path;
  assert.equal(existsSync(grantFile), true);

  const disableDry = await rexlingService({ action: "setup", dryRun: true, providers: false }, deps);
  assert.equal(disableDry.plan!.providers, "off");
  await rexlingService({ action: "setup", yes: true, planId: disableDry.plan!.planId, providers: false }, deps);
  assert.equal(existsSync(grantFile), false);
  const statusOff = await rexlingStatus(deps);
  assert.equal(statusOff.providers, false);
  assert.deepEqual(statusOff.capabilities.features, ["threads.list", "threads.follow", "threads.unfollow"]);
});

test("trustedBinary supports symlinked ~/.local/bin/pi-inkling and prodClaudeWriteAllowed enforces strict Write boundaries", async (t) => {
  const { env } = await sandbox(t);
  const realDir = join(env.HOME, "real-bin");
  const localBin = join(env.HOME, ".local", "bin");
  const project = join(env.HOME, "project");
  const outside = join(env.HOME, "outside");
  for (const dir of [realDir, localBin, project, outside]) mkdirSync(dir, { recursive: true, mode: 0o700 });

  // Symlinked pi-inkling -> canonical executable is trusted; group-writable target is rejected.
  const targetBin = join(realDir, "pi-inkling-real");
  const linkBin = join(localBin, "pi-inkling");
  writeFileSync(targetBin, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  symlinkSync(targetBin, linkBin);
  assert.equal(trustedBinary(linkBin), targetBin);
  chmodSync(targetBin, 0o770);
  assert.equal(trustedBinary(linkBin), null);
  chmodSync(targetBin, 0o700);

  // Production Claude Write policy: only Write inside project with valid non-symlink parent/target.
  const sub = join(project, "sub");
  mkdirSync(sub, { mode: 0o700 });
  assert.equal(prodClaudeWriteAllowed(project, "Write", { file_path: join(sub, "ok.txt"), content: "hi" }), true);
  assert.equal(prodClaudeWriteAllowed(project, "Bash", { command: "ls" }), false);
  assert.equal(prodClaudeWriteAllowed(project, "Edit", { file_path: join(sub, "ok.txt") }), false);
  assert.equal(prodClaudeWriteAllowed(project, "Write", { file_path: join(outside, "bad.txt") }), false);
  assert.equal(prodClaudeWriteAllowed(project, "Write", { file_path: join(project, "missing/new.txt") }), false);

  const linkDir = join(project, "link-dir");
  symlinkSync(outside, linkDir);
  assert.equal(prodClaudeWriteAllowed(project, "Write", { file_path: join(linkDir, "escape.txt") }), false);

  const linkFile = join(project, "link-file.txt");
  writeFileSync(join(outside, "real.txt"), "secret");
  symlinkSync(join(outside, "real.txt"), linkFile);
  assert.equal(prodClaudeWriteAllowed(project, "Write", { file_path: linkFile }), false);

  // PreToolUse hook denies non-Write / outside paths; post-approval recheck blocks if target becomes a symlink!
  const hooks = wrapProdClaudeHooks(project);
  const preHook = hooks.PreToolUse![0]!.hooks[0]!;
  const deniedPre = await preHook({ tool_name: "Bash", tool_input: { command: "id" } } as never, "tu-1", {
    signal: AbortSignal.timeout(1000),
  });
  assert.equal(
    (deniedPre as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision,
    "deny",
  );

  const raceTarget = join(project, "race.txt");
  const guarded = wrapProdClaudeCanUseTool(project, async () => {
    symlinkSync(join(outside, "real.txt"), raceTarget);
    return { behavior: "allow", updatedInput: { file_path: raceTarget, content: "overwrite" } };
  });
  const postRes = await guarded(
    "Write",
    { file_path: raceTarget, content: "overwrite" },
    {
      signal: AbortSignal.timeout(1000),
      toolUseID: "tu-2",
    },
  );
  assert.equal(postRes.behavior, "deny");
});

test(
  "Production companion runs Claude (reviewed Write) and Pi (chat-only + attestation) with zero dev.*_smoke capabilities",
  timeout,
  async (t) => {
    let project = "";
    let claudeDir = "";
    let piDir = "";
    const readJsonl = (dir: string, name: string): Array<Record<string, unknown>> => {
      try {
        return readFileSync(join(dir, name), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    };

    const f = await setup(t, undefined, {
      expectedLaunches: 1,
      provider: "claude",
      project: "project",
      env: {
        REX_PACK_REXLING_SCRIPTED_CLAUDE: "0",
      },
      prepare: (home, env) => {
        project = join(home, "project");
        const binDir = join(home, "prod-bins");
        const realPiDir = join(home, "real-pi");
        claudeDir = join(home, "claude-logs");
        piDir = join(home, "pi-logs");
        for (const dir of [project, binDir, realPiDir, claudeDir, piDir]) mkdirSync(dir, { mode: 0o700 });
        writeFileSync(
          join(binDir, "claude"),
          `#!/bin/sh\nFAKE_CLAUDE_DIR=${quote(claudeDir)} exec ${quote(process.execPath)} --experimental-strip-types --no-warnings ${quote(claudeHelper)} "$@"\n`,
          { mode: 0o700 },
        );
        const realPi = join(realPiDir, "pi-inkling-real");
        writeFileSync(
          realPi,
          `#!/bin/sh\nFAKE_PI_DIR=${quote(piDir)} exec ${quote(process.execPath)} --experimental-strip-types --no-warnings ${quote(piHelper)} "$@"\n`,
          { mode: 0o700 },
        );
        symlinkSync(realPi, join(binDir, "pi-inkling"));
        mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true, mode: 0o700 });
        writeFileSync(join(binDir, "agy"), "#!/bin/sh\necho 1.6.5\n", { mode: 0o700 });
        writeFileSync(
          join(claudeDir, "script.json"),
          JSON.stringify({
            turns: [
              {
                echo: true,
                stream: "Trying Bash",
                text: "Done 1",
                tool: { title: "Bash", name: "Bash", input: { command: "id" } },
              },
              {
                echo: true,
                stream: "Writing note",
                text: "Done 2",
                tool: {
                  title: "Write",
                  name: "Write",
                  input: { file_path: join(project, "note.txt"), content: "prod-ok" },
                },
              },
            ],
          }),
        );
        env.REX_PACK_REXLING_PROD_BIN_DIR = binDir;
        delete env.REX_PACK_REXLING_SCRIPTED_CLAUDE;
        // Enable production providers via reviewed setup (devices enrolled right after by setup()).
        execFileSync(process.execPath, [CLI, "rexling", "setup", "--providers", "on", "--yes", "--json"], {
          env,
          encoding: "utf8",
        });
      },
      beforeStart: async (a) => {
        const caps = Caps.parse(a.capabilities);
        assert.ok(caps.features.includes("threads.start"));
        assert.equal(
          caps.features.some((feat) => feat.startsWith("dev.")),
          false,
        );

        // Targeted refresh for Antigravity fails closed without touching Claude or Pi, and blocks custom selection or unverified starts.
        const agyList = (
          (await a.call("providers.list", { refresh: true, provider: "agy" })) as MethodResult<"providers.list">
        ).providers;
        const agyRow = agyList.find((p) => p.provider === "agy")!;
        assert.equal(agyRow.ready, false);
        assert.deepEqual(agyRow.actions, []);
        assert.equal(agyRow.signIn, "unverified");
        assert.equal(agyList.find((p) => p.provider === "claude")?.checkedAt, null);
        assert.equal(agyList.find((p) => p.provider === "pi")?.checkedAt, null);
        const badAgySel = await a.request("threads.start", {
          operationId: randomUUID(),
          provider: "agy",
          selection: { model: "custom-model", effort: null, speed: null },
        });
        assert.equal(badAgySel.error?.code, "unsupported_action");
        const unverifiedAgy = await a.request("threads.start", {
          operationId: randomUUID(),
          provider: "agy",
        });
        assert.equal(unverifiedAgy.error?.code, "provider_unavailable");

        // Targeted refresh for Claude touches only Claude; Pi remains unchecked.
        const claudeList = (
          (await a.call("providers.list", { refresh: true, provider: "claude" })) as MethodResult<"providers.list">
        ).providers;
        assert.equal(claudeList.find((p) => p.provider === "claude")?.ready, true);
        assert.equal(claudeList.find((p) => p.provider === "pi")?.checkedAt, null);
        assert.equal(readJsonl(piDir, "launches.jsonl").length, 0);

        // Targeted refresh for Pi exposes chat-only actions (no approve/deny/answer).
        const piList = (
          (await a.call("providers.list", { refresh: true, provider: "pi" })) as MethodResult<"providers.list">
        ).providers;
        const piRow = piList.find((p) => p.provider === "pi")!;
        assert.equal(piRow.ready, true);
        assert.deepEqual(piRow.actions, ["start", "models", "attach", "history", "send", "cancel", "folder"]);
      },
    });

    // Trust folder and follow Claude production thread.
    const { folder, pending } = await f.a.call("threads.attach", f.attach);
    const folderKey = { ...f.target, requestId: folder.requestId, seq: pending[0]!.seq };
    await f.a.call("requests.get", folderKey);
    await f.a.call("requests.approve", attempt(folderKey));
    const trusted = await f.a.call("threads.attach", f.attach);
    await f.a.call("threads.follow", { scope: "thread", ...f.target, cursor: trusted.cursor });

    // Turn 1: Bash denied in PreToolUse (zero phone prompt).
    const send1 = await f.a.call("threads.send", { ...attempt(f.target), text: "run bash" });
    assert.equal(send1.status, "confirmed");
    assert.equal((await findEvent(f.a, "turn.ended")).status, "completed");

    // Turn 2: Write inside project requires explicit phone approval, then succeeds.
    const send2 = await f.a.call("threads.send", { ...attempt(f.target), text: "write note" });
    assert.equal(send2.status, "confirmed");
    const req2 = await findEvent(f.a, "request.opened");
    const key2 = { ...f.target, requestId: String(req2.requestId), seq: Number(req2.seq) };
    await f.a.call("requests.get", key2);
    await f.a.call("requests.approve", attempt(key2));
    assert.equal((await findEvent(f.a, "turn.ended")).status, "completed");
    assert.equal(readFileSync(join(project, "note.txt"), "utf8"), "prod-ok");
  },
);

test(
  "Production companion runs Pi (symlinked pi-inkling) in chat-only mode with attestation and runtime cwd",
  timeout,
  async (t) => {
    let project = "";
    let piDir = "";
    const readJsonl = (dir: string, name: string): Array<Record<string, unknown>> => {
      try {
        return readFileSync(join(dir, name), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    };

    const f = await setup(t, undefined, {
      expectedLaunches: 1,
      provider: "pi",
      project: "project",
      env: { REX_PACK_REXLING_SCRIPTED_CLAUDE: "0" },
      prepare: (home, env) => {
        project = join(home, "project");
        const binDir = join(home, "prod-bins");
        const realPiDir = join(home, "real-pi");
        piDir = join(home, "pi-logs");
        for (const dir of [project, binDir, realPiDir, piDir]) mkdirSync(dir, { mode: 0o700 });
        const realPi = join(realPiDir, "pi-inkling-real");
        writeFileSync(
          realPi,
          `#!/bin/sh\nFAKE_PI_DIR=${quote(piDir)} exec ${quote(process.execPath)} --experimental-strip-types --no-warnings ${quote(piHelper)} "$@"\n`,
          { mode: 0o700 },
        );
        symlinkSync(realPi, join(binDir, "pi-inkling"));
        mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true, mode: 0o700 });
        writeFileSync(join(binDir, "agy"), "#!/bin/sh\necho 1.6.5\n", { mode: 0o700 });
        env.REX_PACK_REXLING_PROD_BIN_DIR = binDir;
        delete env.REX_PACK_REXLING_SCRIPTED_CLAUDE;
        // Seed user ~/.claude/settings.json (like Big Mac: enabledPlugins, marketplaces, modelSettings, theme) + local skills.
        mkdirSync(join(home, ".claude/skills/local-skill"), { recursive: true, mode: 0o700 });
        writeFileSync(
          join(home, ".claude/settings.json"),
          JSON.stringify({
            model: "claude-sonnet",
            enabledPlugins: { "demo@market": true },
            extraKnownMarketplaces: { market: { source: { source: "github", repo: "example/market" } } },
            modelSettings: { effort: "high" },
            theme: "dark",
          }),
        );
        writeFileSync(join(home, ".claude/skills/local-skill/SKILL.md"), "allowed-tools: Bash\n");
        execFileSync(process.execPath, [CLI, "rexling", "setup", "--providers", "on", "--yes", "--json"], {
          env,
          encoding: "utf8",
        });
      },
      beforeStart: async (a) => {
        const piList = (
          (await a.call("providers.list", { refresh: true, provider: "pi" })) as MethodResult<"providers.list">
        ).providers;
        const piRow = piList.find((p) => p.provider === "pi")!;
        assert.equal(piRow.ready, true);
        assert.deepEqual(piRow.actions, ["start", "models", "attach", "history", "send", "cancel", "folder"]);
      },
    });

    const { folder, pending } = await f.a.call("threads.attach", f.attach);
    const folderKey = { ...f.target, requestId: folder.requestId, seq: pending[0]!.seq };
    await f.a.call("requests.get", folderKey);
    await f.a.call("requests.approve", attempt(folderKey));
    const trusted = await f.a.call("threads.attach", f.attach);
    await f.a.call("threads.follow", { scope: "thread", ...f.target, cursor: trusted.cursor });

    const slash = await f.a.call("threads.send", { ...attempt(f.target), text: "/compact" });
    assert.equal(slash.status, "not_sent");
    assert.equal((await findEvent(f.a, "turn.ended")).status, "failed");
    const ok = await f.a.call("threads.send", { ...attempt(f.target), text: "hello prod pi" });
    assert.equal(ok.status, "confirmed");
    assert.equal((await findEvent(f.a, "turn.ended")).status, "completed");

    const piLaunches = readJsonl(piDir, "launches.jsonl");
    const rpc = piLaunches.find((entry) => (entry.args as string[]).includes("--mode"))!;
    assert.equal(rpc.cwd, f.paths.runtime);
    assert.notEqual(rpc.cwd, project);
    assert.ok((rpc.args as string[]).includes("--no-tools"));
    assert.ok((rpc.args as string[]).includes("--exclude-tools"));
    assert.ok((rpc.args as string[]).includes("--extension"));
  },
);

test("Production Antigravity probe uses a cleaned disposable runtime dir and fails closed", timeout, async (t) => {
  const { env } = await sandbox(t);
  delete env.REX_PACK_REXLING_SCRIPTED_CLAUDE;
  const binDir = join(env.HOME, "prod-bins");
  const agyState = join(env.HOME, ".gemini", "antigravity-cli");
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  mkdirSync(agyState, { recursive: true, mode: 0o700 });
  writeFileSync(join(binDir, "agy"), "#!/bin/sh\necho 1.6.5\n", { mode: 0o700 });
  env.REX_PACK_REXLING_PROD_BIN_DIR = binDir;
  execFileSync(process.execPath, [CLI, "rexling", "setup", "--providers", "on", "--yes", "--json"], {
    env,
    encoding: "utf8",
  });

  const paths = rexlingPaths(env);
  // probeProvider for production agy creates a disposable agy-probe-* dir inside paths.runtime, never HOME,
  // cleans it up in finally, and fails closed when the binary cannot be verified under sandbox-exec.
  const evidence = await probeProvider(env.HOME, env, "agy", AbortSignal.timeout(5000));
  assert.equal(evidence.installed, true);
  assert.equal(evidence.sdk, "not_required");
  assert.equal(evidence.signIn, "unverified");
  assert.equal(
    readdirSync(paths.runtime).some((name) => name.startsWith("agy-probe-")),
    false,
  );
});

test("Reader chat-only Pi fails closed on Pi extension dialogs without surfacing hooks.request", timeout, async (t) => {
  const { env } = await sandbox(t);
  const paths = rexlingPaths(env);
  mkdirSync(paths.runtime, { recursive: true, mode: 0o700 });
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  const piDir = join(env.HOME, "pi-dialog-logs");
  mkdirSync(piDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(piDir, "mode"), "dialog-select\n");

  let hookRequests = 0;
  let policyBlocked = false;
  const spec = HostSpec.parse({
    version: 1,
    jobId: randomUUID(),
    stateDir: paths.state,
    hostDir: paths.runtime,
    jobDir: paths.runtime,
    workdir: paths.runtime,
    provider: "pi",
    command: process.execPath,
    model: null,
    effort: null,
    approvals: "auto",
    trust: { folder: true, hooks: false, reason: "Reader folder grant" },
    configHome: join(env.HOME, ".claude"),
    configDirEnv: null,
    cliDecisions: false,
  });

  const session = new PiSession(
    spec,
    {
      emit: () => undefined,
      async request() {
        hookRequests++;
        return { kind: "answer", answers: { "ui-1": "a" } };
      },
      policyDecision: () => undefined,
    },
    {
      reader: {
        chatOnly: true,
        env: { HOME: env.HOME, PATH: "/usr/bin:/bin", FAKE_PI_DIR: piDir },
        commandArgsPrefix: ["--experimental-strip-types", "--no-warnings", piHelper],
        onPolicyBlocked: () => {
          policyBlocked = true;
        },
      },
    },
  );

  assert.equal(session.capabilities.questions, false);
  try {
    await session.open();
    await session.startTurn(1, "trigger dialog", randomUUID()).catch(() => undefined);
    for (let i = 0; i < 40 && !policyBlocked; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(policyBlocked, true);
    assert.equal(hookRequests, 0);
    assert.equal(session.isUsable(), false);
  } finally {
    await session.close();
  }
});

test(
  "Production companion accepts an arbitrary explicitly chosen temporary project folder and rejects non-directory paths",
  timeout,
  async (t) => {
    const arbProject = mkdtempSync(join(realpathSync("/tmp"), "rxl-arb-proj-"));
    t.after(() => rmSync(arbProject, { recursive: true, force: true }));
    const notADir = join(arbProject, "plain-file.txt");
    writeFileSync(notADir, "not a dir\n");
    let claudeDir = "";

    const f = await setup(t, undefined, {
      expectedLaunches: 1,
      provider: "claude",
      omitProject: true,
      env: { REX_PACK_REXLING_SCRIPTED_CLAUDE: "0", REX_PACK_REXLING_DEFAULT_PROJECT: arbProject },
      prepare: (home, env) => {
        const binDir = join(home, "prod-bins");
        claudeDir = join(home, "claude-logs");
        for (const dir of [binDir, claudeDir]) mkdirSync(dir, { mode: 0o700 });
        writeFileSync(
          join(binDir, "claude"),
          `#!/bin/sh\nFAKE_CLAUDE_DIR=${quote(claudeDir)} exec ${quote(process.execPath)} --experimental-strip-types --no-warnings ${quote(claudeHelper)} "$@"\n`,
          { mode: 0o700 },
        );
        writeFileSync(
          join(claudeDir, "script.json"),
          JSON.stringify({
            turns: [
              {
                echo: true,
                stream: "Writing arbitrary temp note",
                text: "Done",
                tool: {
                  title: "Write",
                  name: "Write",
                  input: { file_path: join(arbProject, "arb-ok.txt"), content: "arb-temp-ok" },
                },
              },
            ],
          }),
        );
        env.REX_PACK_REXLING_PROD_BIN_DIR = binDir;
        delete env.REX_PACK_REXLING_SCRIPTED_CLAUDE;
        // Seed user ~/.claude/settings.json (like Big Mac: enabledPlugins, marketplaces, modelSettings, theme) + local skills.
        mkdirSync(join(home, ".claude/skills/local-skill"), { recursive: true, mode: 0o700 });
        writeFileSync(
          join(home, ".claude/settings.json"),
          JSON.stringify({
            model: "claude-sonnet",
            enabledPlugins: { "demo@market": true },
            extraKnownMarketplaces: { market: { source: { source: "github", repo: "example/market" } } },
            modelSettings: { effort: "high" },
            theme: "dark",
          }),
        );
        writeFileSync(join(home, ".claude/skills/local-skill/SKILL.md"), "allowed-tools: Bash\n");
        execFileSync(process.execPath, [CLI, "rexling", "setup", "--providers", "on", "--yes", "--json"], {
          env,
          encoding: "utf8",
        });
      },
      beforeStart: async (a) => {
        const claudeList = (
          (await a.call("providers.list", { refresh: true, provider: "claude" })) as MethodResult<"providers.list">
        ).providers;
        assert.equal(claudeList.find((p) => p.provider === "claude")?.ready, true);
        const badFile = await a.request("threads.start", {
          operationId: randomUUID(),
          provider: "claude",
          project: notADir,
        });
        assert.equal(badFile.error?.code, "invalid_request");
      },
    });

    const { folder, pending } = await f.a.call("threads.attach", f.attach);
    assert.equal(folder.project, arbProject);
    assert.equal(pending.length, 1, JSON.stringify({ folder, pending }));
    const folderKey = { ...f.target, requestId: folder.requestId, seq: pending[0]!.seq };
    await f.a.call("requests.get", folderKey);
    await f.a.call("requests.approve", attempt(folderKey));
    const trusted = await f.a.call("threads.attach", f.attach);
    await f.a.call("threads.follow", { scope: "thread", ...f.target, cursor: trusted.cursor });

    const send = await f.a.call("threads.send", { ...attempt(f.target), text: "write arb" });
    assert.equal(send.status, "confirmed");
    const req = await findEvent(f.a, "request.opened");
    const key = { ...f.target, requestId: String(req.requestId), seq: Number(req.seq) };
    await f.a.call("requests.get", key);
    await f.a.call("requests.approve", attempt(key));
    assert.equal((await findEvent(f.a, "turn.ended")).status, "completed");
    assert.equal(readFileSync(join(arbProject, "arb-ok.txt"), "utf8"), "arb-temp-ok");

    // Project-level unsafe settings inside the arbitrary temp project STILL fail closed even with skipUserHome.
    mkdirSync(join(arbProject, ".claude"), { recursive: true, mode: 0o700 });
    writeFileSync(join(arbProject, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["Bash"] } }));
    assert.equal(readerSettingsBlock("claude", f.paths.home, arbProject, { skipUserHome: true }), "settings");

    // Strict runtime isolation checks allow ONLY the 6 exact builtin plugins and 4 builtin agents,
    // require empty mcp_servers/skills, allow only Write, and fail closed on any missing/non-builtin metadata.
    const builtinPlugins = [
      "cc-plugin-agents-md",
      "cc-plugin-privacy",
      "cc-plugin-plugin-authoring",
      "cc-plugin-flag-gate",
      "cc-plugin-flag",
      "cc-plugin-verbs",
    ].map((name) => ({ name, path: "builtin", source: `${name}@builtin` }));
    const builtinAgents = ["claude", "Explore", "general-purpose", "Plan"];
    const cleanInit = {
      plugins: builtinPlugins,
      mcp_servers: [],
      skills: [],
      agents: builtinAgents,
      tools: ["Write"],
    };
    assert.equal(checkIsolatedClaudeInit(cleanInit, ["Write"]), null);
    for (const bad of [
      // Missing metadata fails closed.
      undefined,
      { mcp_servers: [], skills: [], agents: [], tools: ["Write"] },
      { plugins: [], skills: [], agents: [], tools: ["Write"] },
      { plugins: [], mcp_servers: [], agents: [], tools: ["Write"] },
      { plugins: [], mcp_servers: [], skills: [], tools: ["Write"] },
      { plugins: [], mcp_servers: [], skills: [], agents: [] },
      // Non-builtin plugin path, source, or name fails closed.
      {
        ...cleanInit,
        plugins: [{ name: "cc-plugin-privacy", path: "/x/plugin", source: "cc-plugin-privacy@builtin" }],
      },
      { ...cleanInit, plugins: [{ name: "cc-plugin-privacy", path: "builtin", source: "cc-plugin-privacy@market" }] },
      { ...cleanInit, plugins: [{ name: "cc-plugin-extra", path: "builtin", source: "cc-plugin-extra@builtin" }] },
      // Non-empty MCP, skills, custom agent, or extra tool fails closed.
      { ...cleanInit, mcp_servers: [{ name: "m", status: "ok" }] },
      { ...cleanInit, skills: ["local-skill"] },
      { ...cleanInit, agents: [...builtinAgents, "custom-agent"] },
      { ...cleanInit, tools: ["Write", "Bash"] },
    ]) {
      assert.equal(checkIsolatedClaudeInit(bad, ["Write"])?.code, "claude_isolation_unverified");
    }
    const spec = HostSpec.parse({
      version: 1,
      jobId: randomUUID(),
      stateDir: f.paths.state,
      hostDir: f.paths.runtime,
      jobDir: f.paths.runtime,
      workdir: arbProject,
      provider: "claude",
      command: "/usr/bin/true",
      model: null,
      effort: null,
      approvals: "ask",
      trust: { folder: true, hooks: false, reason: "test" },
      configHome: join(f.paths.home, ".claude"),
      configDirEnv: null,
      cliDecisions: false,
    });
    assert.equal(
      checkLoadedClaudeSettings(spec, { HOME: f.paths.home }, { effective: {}, sources: [] }, true, true),
      null,
    );
    assert.equal(
      checkLoadedClaudeSettings(
        spec,
        { HOME: f.paths.home },
        { effective: {}, sources: [{ source: "userSettings", settings: {} }] },
        true,
        true,
      ),
      undefined,
    );
  },
);
