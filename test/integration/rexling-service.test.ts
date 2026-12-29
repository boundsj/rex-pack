import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { CLI, packageVersion } from "../../src/install.ts";
import { rexlingService, rexlingStatus } from "../../src/rexling/service.ts";
import { enrolledDevice, readInstallation } from "../../src/rexling/store.ts";
import {
  reserveWorker,
  scriptedContext,
  WORKER_PROTOCOL,
  workerGrants,
} from "../../src/rexling/worker-registration.ts";
import { processInfo } from "../../src/sys/process.ts";
import {
  assertRexlingStoppedForSelfUpdate,
  inspectRexlingDrain,
  withSelfUpdateLock,
} from "../../src/sys/rexling-drain.ts";
import {
  cleanStaleSockets,
  gui,
  type Launchctl,
  rexlingPaths,
  takeSingleton,
  target,
} from "../../src/sys/rexling-paths.ts";
import { seedClaim } from "../helpers/lock-registry.ts";

function isolated(t: TestContext) {
  const HOME = mkdtempSync(join(realpathSync("/tmp"), "rexling-"));
  t.after(() => rmSync(HOME, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { HOME, PATH: "" };
  function cli(args: string[], code = 0) {
    const r = spawnSync(process.execPath, [CLI, "rexling", ...args, "--json"], {
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(r.status, code, JSON.stringify({ args, stdout: r.stdout, stderr: r.stderr, error: r.error }));
    assert.equal(r.stderr, "");
    return JSON.parse(r.stdout);
  }
  return { HOME, env, cli, paths: rexlingPaths(env) };
}

const mode = (path: string) => statSync(path).mode & 0o777;
const key = () => generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!;
const permissions = ["threads.read", "threads.act_with_project_trust"];

test("status, cancelled setup, invalid consent and update review never write or run PATH tools", (t) => {
  const { HOME, env, cli } = isolated(t);
  env.PATH = HOME;
  for (const command of ["node", "npm", "npx", "rex", "rex-pack", "mise", "claude", "launchctl"])
    writeFileSync(join(HOME, command), '#!/bin/sh\necho called >> "$HOME/calls"\nexit 1\n', { mode: 0o700 });
  const before = readdirSync(HOME);
  const status = cli(["status"]);
  assert.equal(status.state, "off");
  assert.equal(status.tunnel, "unknown");
  assert.equal(status.runningVersion, null);
  assert.equal(status.installedVersion, packageVersion());
  assert.equal(status.login, false);
  assert.equal(status.monitoring, false);
  assert.equal(status.hostId, null);
  assert.equal(status.accountId, null);
  assert.equal(status.rexCli, null);
  assert.equal(status.rexServer, null);
  assert.deepEqual(status.capabilities.features, ["threads.list", "threads.follow", "threads.unfollow"]);
  assert.deepEqual(status.versions, [1]);
  assert.equal(cli(["setup", "--list-devices"]).devices.length, 0);
  const review = cli(["setup", "--dry-run", "--login", "on"]);
  assert.equal(review.plan.startup, "login");
  assert.equal(review.plan.nodePath, process.execPath);
  assert.equal(review.plan.nodeVersion, process.versions.node);
  assert.equal(review.plan.downloadBytes, 0);
  assert.equal(review.plan.fromVersion, review.plan.toVersion);
  assert.deepEqual(review.plan.sources, []);
  for (const args of [
    ["setup"],
    ["setup", "--login", "on"],
    ["status", "--yes"],
    ["setup", "--dry-run", "--yes"],
    ["setup", "--yes", "--login", "maybe"],
    ["setup", "--yes", "--yes"],
    ["setup", "--yes", "--list-devices"],
    ["uninstall", "--purge-history"],
    ["setup", "--yes", "--enroll-device", "a", "--enroll-public-key", "bad"],
    ["setup", "--yes", "--enroll-label", "orphan"],
    ["setup", "--yes", "--scope-version", "1"],
    ["setup", "--yes", "--permissions", permissions.join(",")],
    ["setup", "--yes", "--revoke-device", "phone", "--scope-version", "1"],
    ["start", "--yes"],
    ["setup", "--yes", "--revoke-device", "x/y"],
  ])
    assert.equal(cli(args, 2).error.code, "invalid_request");
  assert.ok(cli(["update", "--dry-run"]).plan.missing.includes("update_guard_required"));
  assert.equal(cli(["update", "--yes"], 1).error.code, "install_blocked");
  assert.deepEqual(readdirSync(HOME), before);
});

function guidedSetup(publicKey: string, id = "phone:1", label = "My iPhone") {
  return [
    "setup",
    "--enroll-device-id",
    id,
    "--enroll-public-key",
    publicKey,
    "--enroll-label",
    label,
    "--enroll-via",
    "rex_guided",
  ];
}

test("guided apply without a plan ID explains how to review and writes nothing", (t) => {
  const { HOME, cli } = isolated(t);
  const { error } = cli([...guidedSetup(key()), "--yes"], 2);
  assert.equal(error.code, "invalid_request");
  assert.equal(error.effect, "none");
  assert.match(error.message, /--dry-run --json.*--plan-id/);
  assert.deepEqual(readdirSync(HOME), []);
});

test("guided apply rejects a wrong plan or changed enrollment and login options before any writes", (t) => {
  const { HOME, cli } = isolated(t);
  const publicKey = key();
  const guided = guidedSetup(publicKey);
  const { plan } = cli([...guided, "--dry-run"]);
  for (const args of [
    [...guided, "--plan-id", "wrong"],
    [...guided, "--plan-id", "A".repeat(43)],
    [...guidedSetup(publicKey, "phone:2"), "--plan-id", plan.planId],
    [...guidedSetup(publicKey, "phone:1", "Other label"), "--plan-id", plan.planId],
    [...guidedSetup(key()), "--plan-id", plan.planId],
    [...guided, "--login", "on", "--plan-id", plan.planId],
    [...guided, "--scope-version", "2", "--plan-id", plan.planId],
    [...guided, "--permissions", "threads.read", "--plan-id", plan.planId],
    [...guided, "--permissions", "", "--plan-id", plan.planId],
    [...guided, "--permissions", [...permissions, "shell.exec"].join(","), "--plan-id", plan.planId],
  ]) {
    const { error } = cli([...args, "--yes"], 1);
    assert.equal(error.code, "plan_changed");
    assert.equal(error.effect, "none");
    assert.deepEqual(readdirSync(HOME), []);
  }
});

test("enrollment rejects unsupported versions, incomplete and widened scopes before writing", (t) => {
  const { HOME, cli } = isolated(t);
  const args = ["setup", "--yes", "--enroll-device", "phone", "--enroll-public-key", key()];
  for (const flag of ["--permissions", "--scope-version"]) {
    const { error } = cli([...args, flag], 2);
    assert.equal(error.code, "invalid_request");
    assert.equal(error.effect, "none");
  }
  for (const options of [
    ...["", "0", "2", "1.5", "v1"].map((v) => ["--scope-version", v]),
    ...[
      "",
      ",",
      "threads.read",
      "shell.exec",
      "threads.read,threads.admin",
      `${permissions},`,
      `${permissions},shell.exec`,
    ].map((csv) => ["--permissions", csv]),
  ]) {
    const { error } = cli([...args, ...options], 1);
    assert.equal(error.code, "scope_mismatch");
    assert.equal(error.effect, "none");
  }
  assert.deepEqual(readdirSync(HOME), []);
});

test("legacy grants remain inspectable and revocable but cannot be upgraded in place", (t) => {
  const { paths, cli } = isolated(t);
  const args = ["setup", "--enroll-device", "phone", "--enroll-public-key", key()];
  const { plan } = cli([...args, "--yes"]);
  const record = JSON.parse(readFileSync(paths.installation, "utf8"));
  const device = record.devices[0];
  delete device.scopeVersion;
  delete device.permissions;
  const before = JSON.stringify(record);
  writeFileSync(paths.installation, before);
  const original = statSync(paths.installation).ino;
  assert.equal(enrolledDevice(paths, "phone"), null);
  const expected = { ...device, scopeVersion: null, permissions: [], fingerprint: plan.enroll.fingerprint };
  const listed = cli(["setup", "--list-devices"]);
  assert.deepEqual(listed.devices, [expected]);
  assert.ok(listed.status.missing.includes("pairing_required"));
  for (const mode of ["--dry-run", "--yes"]) {
    const { error } = cli([...args, mode], 1);
    assert.equal(error.code, "scope_mismatch");
    assert.equal(error.effect, "none");
  }
  const revoke = ["setup", "--revoke-device", "phone"];
  const review = cli([...revoke, "--dry-run"]);
  assert.deepEqual(review.plan.revoking, expected);
  assert.equal(review.revocation, "would_revoke");
  assert.equal(readFileSync(paths.installation, "utf8"), before);
  assert.equal(statSync(paths.installation).ino, original);
  const applied = cli([...revoke, "--yes", "--plan-id", review.plan.planId]);
  assert.deepEqual(applied.plan.revoking, expected);
  assert.equal(applied.revocation, "revoked");
  assert.deepEqual(cli(["setup", "--list-devices"]).devices, []);
  cli([...args, "--yes"]);
  assert.deepEqual(enrolledDevice(paths, "phone")?.permissions, permissions);
});

test("manual setup honors a supplied plan ID and allows local enrollment without one", (t) => {
  const { HOME, cli, paths } = isolated(t);
  const local = ["setup", "--yes", "--enroll-device", "phone", "--enroll-public-key", key(), "--enroll-via", "local"];
  const { error } = cli([...local, "--plan-id", "A".repeat(43)], 1);
  assert.equal(error.code, "plan_changed");
  assert.equal(error.effect, "none");
  assert.deepEqual(readdirSync(HOME), []);
  cli(local);
  assert.equal(enrolledDevice(paths, "phone")?.enrolledVia, "local");
});

test("guided setup binds a reviewed public grant to this Mac and account, then reuses the installation", (t) => {
  const { HOME, env, cli } = isolated(t);
  env.REX_PACK_STATE_DIR = join(HOME, "custom");
  env.XDG_STATE_HOME = join(HOME, "ignored");
  const p = rexlingPaths(env);
  const publicKey = key();
  const guided = guidedSetup(publicKey);
  const { plan } = cli([...guided, "--dry-run"]);
  assert.equal(plan.enroll.publicKey, publicKey);
  assert.equal(plan.enroll.enrolledVia, "rex_guided");
  assert.equal(plan.enroll.label, "My iPhone");
  assert.match(plan.enroll.fingerprint, /^SHA256:/);
  assert.equal(plan.enroll.scopeVersion, 1);
  assert.deepEqual(plan.enroll.permissions, permissions);
  assert.match(plan.scope, /Read account Reader threads and act subject to project trust/);
  assert.match(plan.scope, /Available launch providers depend on current host readiness/);
  assert.ok(!/Claude only/i.test(plan.scope));
  const { planId, ...reviewed } = plan;
  assert.equal(createHash("sha256").update(JSON.stringify(reviewed)).digest("base64url"), planId);
  const explicit = [
    ...guided,
    "--scope-version",
    "1",
    "--permissions",
    [...permissions.toReversed(), "threads.read"].join(","),
  ];
  assert.deepEqual(cli([...explicit, "--dry-run"]).plan, plan);
  assert.equal(plan.hostLabel, hostname());
  assert.equal(plan.accountLabel, userInfo().username);
  assert.equal(plan.startup, "off");
  assert.deepEqual(readdirSync(HOME), []);
  const { status, plan: applied } = cli([...explicit, "--yes", "--plan-id", planId]);
  assert.deepEqual(applied, plan);
  assert.equal(status.state, "stopped");
  assert.ok(status.hostId && status.accountId);
  assert.equal(status.login, false);
  assert.ok(!existsSync(p.login) && !existsSync(p.transient));
  assert.equal(p.state, join(HOME, "custom/rexling"));
  assert.equal(mode(p.state), 0o700);
  assert.equal(mode(p.runtime), 0o700);
  assert.equal(mode(p.installation), 0o600);
  const installation = readInstallation(p)!;
  assert.equal(installation.setupVersion, packageVersion());
  const { fingerprint, ...grant } = plan.enroll;
  const stored = JSON.parse(readFileSync(p.installation, "utf8")).devices[0];
  assert.deepEqual(stored, { ...grant, enrolledAt: installation.devices[0]!.enrolledAt });
  assert.equal(typeof stored.enrolledAt, "string");
  assert.equal(installation.devices[0]?.publicKey, publicKey);
  const stale = cli([...guided, "--yes", "--plan-id", plan.planId], 1);
  assert.equal(stale.error.code, "plan_changed");
  assert.equal(stale.error.effect, "none");
  assert.deepEqual(readInstallation(p), installation);
  const fresh = cli([...guided, "--dry-run"]).plan;
  assert.deepEqual(cli([...guided, "--yes", "--plan-id", fresh.planId]).status, status);
  assert.deepEqual(readInstallation(p), installation);
  const local = ["setup", "--yes", "--enroll-device", "other", "--enroll-public-key"];
  cli([...local, publicKey], 1);
  cli([...local, key()]);
  const devices = cli(["setup", "--list-devices"]).devices;
  assert.equal(devices.length, 2);
  assert.deepEqual(devices[0], { ...stored, fingerprint });
  assert.equal(devices[1].enrolledVia, "local");
  assert.equal(devices[1].scopeVersion, 1);
  assert.deepEqual(devices[1].permissions, permissions);
  assert.ok(enrolledDevice(p, "phone:1"));
  const revoke = ["setup", "--revoke-device", "phone:1"];
  const review = cli([...revoke, "--dry-run"]);
  assert.deepEqual(review.plan.revoking, devices[0]);
  assert.deepEqual(cli([...revoke, "--yes", "--plan-id", review.plan.planId]).plan, review.plan);
  assert.equal(enrolledDevice(p, "phone:1"), null);
  assert.ok(enrolledDevice(p, "other"));
  assert.equal(cli(["status"]).accountId, status.accountId);
  assert.ok(!existsSync(env.XDG_STATE_HOME));
});

test("missing and old Node, missing CLI, moved paths and XDG fallback are detected offline", async (t) => {
  const { HOME, env } = isolated(t);
  env.REX_PACK_STATE_DIR = "";
  env.XDG_STATE_HOME = join(HOME, "state");
  assert.equal(rexlingPaths(env).state, join(HOME, "state/rex-pack/rexling"));
  for (const [runtime, code] of [
    [{ nodePath: join(HOME, "absent") }, "node_missing"],
    [{ nodeVersion: "26.15.0" }, "node_incompatible"],
    [{ cliPath: join(HOME, "absent") }, "cli_missing"],
  ] as const) {
    const deps = { env, ...runtime };
    const result = await rexlingService({ action: "setup", dryRun: true }, deps);
    assert.ok(result.plan?.missing.includes(code));
    assert.equal(result.status.state, code === "cli_missing" ? "absent" : "incompatible");
    await assert.rejects(rexlingService({ action: "setup", yes: true }, deps));
  }
  assert.deepEqual(readdirSync(HOME), []);
  await rexlingService({ action: "setup", yes: true }, { env });
  const deps = { env, nodePath: join(HOME, "moved") };
  assert.equal((await rexlingStatus(deps)).state, "incompatible");
  await assert.rejects(rexlingService({ action: "start" }, deps), /changed/);
});

test("a plain Node/npm prefix is reused without executing installers and updates require the guard", async (t) => {
  const { HOME, env } = isolated(t);
  const bin = join(HOME, "tools/bin");
  const npm = join(HOME, "tools/lib/node_modules/npm");
  mkdirSync(bin, { recursive: true });
  mkdirSync(npm, { recursive: true });
  for (const name of ["node", "npm"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho invoked >> "${HOME}/calls"\n`, { mode: 0o700 });
  }
  writeFileSync(join(npm, "package.json"), JSON.stringify({ name: "npm", version: "11.21.3" }));
  const guarded: boolean[] = [];
  const deps = {
    env,
    nodePath: join(bin, "node"),
    nodeVersion: "26.15.1",
    updateGuard: async (_paths: unknown, dryRun: boolean) => {
      guarded.push(dryRun);
    },
  };
  const first = await rexlingService({ action: "setup", yes: true }, deps);
  const reuse = await rexlingService({ action: "setup", dryRun: true }, deps);
  assert.equal(reuse.status.hostId, first.status.hostId);
  assert.equal(reuse.plan?.nodePath, deps.nodePath);
  assert.equal(reuse.plan?.npmVersion, "11.21.3");
  assert.deepEqual(reuse.plan?.sources, []);
  await rexlingService({ action: "update", dryRun: true }, deps);
  await rexlingService({ action: "update", yes: true }, deps);
  assert.deepEqual(guarded, [true, false]);
  assert.ok(!existsSync(join(HOME, "calls")));
});

test("private paths reject symlinks, loose modes and long UTF-8 socket paths without mutating anything", (t) => {
  const { HOME, env, cli, paths: p } = isolated(t);
  const long = join(HOME, "é".repeat(35));
  mkdirSync(long);
  assert.throws(() => rexlingPaths({ HOME: long }), /104/);
  assert.throws(() => rexlingPaths({ HOME, REX_PACK_STATE_DIR: "relative" }), /absolute/);
  symlinkSync(long, join(HOME, ".rexling"));
  assert.equal(cli(["status"], 1).state, "unknown");
  cli(["setup", "--yes"], 1);
  assert.deepEqual(readdirSync(long), []);
  rmSync(join(HOME, ".rexling"));
  mkdirSync(p.runtime, { recursive: true, mode: 0o700 });
  chmodSync(p.runtime, 0o755);
  cli(["setup", "--yes"], 1);
  chmodSync(p.runtime, 0o700);
  symlinkSync(long, join(HOME, "alias"));
  env.REX_PACK_STATE_DIR = join(HOME, "alias");
  cli(["setup", "--yes"], 1);
  delete env.REX_PACK_STATE_DIR;
  cli(["setup", "--yes"]);
  chmodSync(p.installation, 0o644);
  assert.equal(cli(["status"], 1).state, "unknown");
  cli(["uninstall", "--yes"], 1);
  assert.equal(mode(p.installation), 0o644);
  chmodSync(p.installation, 0o600);
  symlinkSync(p.installation, p.reader);
  cli(["stop"], 1);
  assert.ok(existsSync(p.installation));
});

test("uninstall revokes access and keeps history until separate purge, preserving unrelated files", (t) => {
  const { HOME, cli, paths: p } = isolated(t);
  cli(["setup", "--yes", "--enroll-device", "phone", "--enroll-public-key", key()]);
  const history = join(p.state, "reader.sqlite");
  const legacy = join(HOME, ".rexling/reader.sock");
  const jobs = join(p.base, "jobs.sqlite");
  for (const f of [legacy, jobs, history]) writeFileSync(f, "sentinel", { mode: 0o600 });
  cli(["uninstall", "--dry-run", "--purge-history"]);
  assert.ok(enrolledDevice(p, "phone"));
  assert.ok(existsSync(history));
  assert.equal(cli(["uninstall", "--yes"]).status.state, "off");
  assert.ok(!existsSync(p.installation));
  assert.equal(enrolledDevice(p, "phone"), null);
  assert.ok(existsSync(history));
  cli(["uninstall", "--yes", "--purge-history"]);
  assert.ok(!existsSync(p.state));
  for (const f of [legacy, jobs]) assert.equal(readFileSync(f, "utf8"), "sentinel");
  mkdirSync(p.state, { mode: 0o700 });
  writeFileSync(history, "foreign");
  cli(["uninstall", "--yes", "--purge-history"], 1);
  assert.equal(readFileSync(history, "utf8"), "foreign");
});

function launchManager(t: TestContext, env: NodeJS.ProcessEnv) {
  const actions: string[][] = [];
  let plist: string | undefined;
  let child: ChildProcess | undefined;
  t.after(() => {
    if (child?.exitCode === null) child.kill("SIGKILL");
  });
  const launchctl: Launchctl = (args) => {
    actions.push(args);
    const [op, scope, path] = args;
    if (op === "print" && scope === gui) return { code: 0, stdout: "" };
    if (op === "print" && scope === target)
      return plist ? { code: 0, stdout: ` path = ${plist}\n` } : { code: 113, stdout: "" };
    if (op === "bootstrap" && scope === gui && path && !plist) {
      plist = path;
      child = spawn(process.execPath, [CLI, "rexling", "start", "--foreground"], { env, stdio: "ignore" });
      return { code: 0, stdout: "" };
    }
    if (op === "bootout" && scope === target && plist) {
      child?.kill("SIGTERM");
      plist = undefined;
      return { code: 0, stdout: "" };
    }
    assert.fail(`unexpected command ${args}`);
  };
  return { launchctl, actions };
}

test("transient and login launch use the same label and a private, sanitized plist", async (t) => {
  const { env, paths: p } = isolated(t);
  Object.assign(env, { REX_BLOCK: "canary", REX_SESSION: "canary", REX_PACK_MCP_TOKEN: "canary", NODE_OPTIONS: "" });
  const manager = launchManager(t, env);
  const deps = { env, ...manager };
  await rexlingService({ action: "setup", yes: true }, deps);
  const denied = { env, launchctl: () => ({ code: 125, stdout: "" }) };
  await assert.rejects(rexlingService({ action: "start" }, denied), /GUI/);
  assert.ok(!existsSync(p.transient));
  for (const login of [false, true]) {
    const path = login ? p.login : p.transient;
    if (login) {
      await rexlingService({ action: "setup", yes: true, login }, deps);
      assert.equal((await rexlingStatus(deps)).state, "stopped");
    }
    const [started, concurrent] = await Promise.all([
      rexlingService({ action: "start" }, deps),
      rexlingService({ action: "start" }, deps),
    ]);
    assert.equal(concurrent.status.state, "running");
    assert.equal(started.status.runningVersion, packageVersion());
    assert.equal(started.status.state, "running");
    assert.equal(mode(p.health), 0o600);
    assert.equal(mode(path), 0o600);
    assert.equal(existsSync(p.login), login);
    const text = readFileSync(path, "utf8");
    assert.ok(text.includes(CLI) && text.includes(process.execPath) && text.includes(p.base));
    assert.doesNotMatch(text, /canary|REX_BLOCK|REX_SESSION|TOKEN|NODE_OPTIONS/);
    if (process.platform === "darwin") assert.equal(spawnSync("/usr/bin/plutil", ["-lint", path]).status, 0);
    await rexlingService({ action: "start" }, deps);
    const stopped = await rexlingService({ action: "stop" }, deps);
    assert.equal(stopped.status.state, "stopped");
    assert.equal(stopped.status.login, login);
    assert.ok(!existsSync(p.health) && !existsSync(p.transient));
    assert.equal(existsSync(p.login), login);
  }
  assert.deepEqual(
    manager.actions.filter((a) => a[0] !== "print"),
    [
      ["bootstrap", gui, p.transient],
      ["bootout", target],
      ["bootstrap", gui, p.login],
      ["bootout", target],
    ],
  );
  const off = await rexlingService({ action: "setup", yes: true, login: false }, deps);
  assert.equal(off.status.login, false);
  assert.ok(!existsSync(p.login));
});

test("foreign startup files and jobs are never replaced or stopped", async (t) => {
  const { env, paths: p } = isolated(t);
  const deps = { env, launchctl: () => ({ code: 113, stdout: "" }) };
  await rexlingService({ action: "setup", login: true, yes: true }, deps);
  const calls: string[][] = [];
  const launchctl: Launchctl = (args) => {
    calls.push(args);
    return { code: 0, stdout: "path = /foreign\n" };
  };
  await assert.rejects(rexlingService({ action: "stop" }, { env, launchctl }), /another installation/);
  assert.deepEqual(calls, [["print", target]]);
  writeFileSync(p.login, "foreign");
  await assert.rejects(rexlingService({ action: "uninstall", yes: true }, deps), /Unrecognized/);
  assert.equal(readFileSync(p.login, "utf8"), "foreign");
});

test("foreground guard rejects a second coordinator, cleans up after a crash and supports stop", async (t) => {
  const { cli, env, paths: p } = isolated(t);
  cli(["setup", "--yes"]);
  for (const crash of [true, false]) {
    const child = spawn(process.execPath, [CLI, "rexling", "start", "--foreground"], { env, stdio: "ignore" });
    const exited = once(child, "exit");
    try {
      for (let i = 0; i < 100 && (await rexlingStatus({ env })).state !== "running"; i++) await sleep(50);
      assert.equal(cli(["status"]).state, "running");
      assert.equal(cli(["start", "--foreground"], 1).ok, false);
      if (crash) child.kill("SIGKILL");
      else assert.equal(cli(["stop"]).status.state, "stopped");
      await exited;
      assert.equal(existsSync(p.health), crash);
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    }
  }
});

test("stale cleanup preserves a live socket and non-socket entries", async (t) => {
  const { env, paths: p } = isolated(t);
  await rexlingService({ action: "setup", yes: true }, { env });
  const server = createServer((socket) => socket.end());
  const lock = takeSingleton(p);
  try {
    server.listen(p.reader);
    await once(server, "listening");
    chmodSync(p.reader, 0o600);
    await assert.rejects(cleanStaleSockets(p, lock), /active/);
    assert.ok(existsSync(p.reader));
    server.close();
    writeFileSync(p.reader, "unrelated", { mode: 0o600 });
    await assert.rejects(cleanStaleSockets(p, lock), /private socket/);
    assert.equal(readFileSync(p.reader, "utf8"), "unrelated");
  } finally {
    if (server.listening) server.close();
    lock();
  }
});

test("revocation uses only the registry and reports already_absent without rewriting grants", (t) => {
  const { cli, env, paths: p, HOME } = isolated(t);
  env.REX_PACK_STATE_DIR = join(HOME, "original");
  const original = rexlingPaths(env);
  cli([
    "setup",
    "--yes",
    "--enroll-device-id",
    "real",
    "--enroll-label",
    "Jesse's phone",
    "--enroll-public-key",
    key(),
  ]);
  writeFileSync(p.transient, "unrecognized", { mode: 0o600 });
  env.REX_PACK_STATE_DIR = join(HOME, "another");
  const before = readFileSync(p.installation, "utf8");
  const unknown = ["setup", "--revoke-device", "typo", "--yes"];
  const missing = cli(unknown);
  assert.equal(missing.revocation, "already_absent");
  assert.deepEqual(missing.plan.files, []);
  assert.equal(readFileSync(p.installation, "utf8"), before);
  assert.match(
    spawnSync(process.execPath, [CLI, "rexling", ...unknown], { env, encoding: "utf8" }).stdout,
    /already_absent.*typo/,
  );
  const args = ["setup", "--revoke-device", "real"];
  const { plan, revocation } = cli([...args, "--dry-run"]);
  assert.equal(revocation, "would_revoke");
  assert.deepEqual(plan.files, [{ path: p.installation, change: "update" }]);
  assert.equal(plan.revoking.label, "Jesse's phone");
  assert.equal(readFileSync(p.installation, "utf8"), before);
  env.REX_PACK_STATE_DIR = "invalid-relative-path";
  chmodSync(p.transient, 0o644);
  chmodSync(original.state, 0o755);
  assert.equal(cli([...args, "--yes", "--plan-id", plan.planId]).revocation, "revoked");
  assert.equal(readFileSync(p.transient, "utf8"), "unrecognized");
  assert.equal(enrolledDevice(original, "real"), null);
  assert.equal(cli([...args, "--yes"]).revocation, "already_absent");
  assert.ok(!existsSync(join(HOME, "another")));
  chmodSync(p.installation, 0o644);
  assert.equal(cli([...args, "--yes"], 1).ok, false);
});

test("launchd ownership survives template changes but requires the same label and complete argv", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const { env, paths: p } = isolated(t);
  const deps = { env, launchctl: () => ({ code: 113, stdout: "" }) };
  await rexlingService({ action: "setup", login: true, yes: true }, deps);
  const original = readFileSync(p.login, "utf8");
  const uninstall = () => rexlingService({ action: "uninstall", yes: true }, deps);
  for (const changed of [
    original.replace("dev.bounds.rex-pack.rexling", "other"),
    original.replace("--foreground", "--different"),
    original.replace("<key>Label", "<key>Program</key><string>/bin/false</string><key>Label"),
  ]) {
    writeFileSync(p.login, changed);
    await assert.rejects(uninstall, /Unrecognized/);
    assert.equal(readFileSync(p.login, "utf8"), changed);
  }
  writeFileSync(
    p.login,
    original.replace("<key>Umask", "<key>ProcessType</key><string>Background</string>\n<key>Umask"),
  );
  assert.equal((await rexlingStatus(deps)).state, "stopped");
  await rexlingService({ action: "stop" }, deps);
  await uninstall();
  assert.equal(existsSync(p.login), false);
});

test("a reused live PID after a crash cannot wedge coordinator or lifecycle locks", async (t) => {
  const { env, paths: p } = isolated(t);
  const deps = { env, ...launchManager(t, env) };
  await rexlingService({ action: "setup", yes: true }, deps);
  const coordinator = join(p.runtime, "coordinator");
  const stale = { pid: process.pid, startedAt: "Sat Jan 1 00:00:00 2000 UTC", ageMs: 60_000 };
  seedClaim(coordinator, { pid: process.pid, ageMs: 60_000 });
  assert.throws(() => takeSingleton(p), /already running/);
  seedClaim(coordinator, stale);
  const held = takeSingleton(p);
  try {
    const db = new DatabaseSync(p.locks, { readOnly: true });
    try {
      const row = db.prepare("SELECT started_at FROM claims WHERE lock_key = 'coordinator'").get();
      assert.equal(row?.started_at, processInfo(process.pid)!.startedAt);
    } finally {
      db.close();
    }
    assert.throws(() => takeSingleton(p), /already running/);
  } finally {
    held();
  }
  seedClaim(coordinator, stale);
  seedClaim(join(p.runtime, "lifecycle"), stale);
  assert.equal((await rexlingService({ action: "start" }, deps)).status.state, "running");
  assert.equal((await rexlingService({ action: "stop" }, deps)).status.state, "stopped");
  seedClaim(coordinator, stale);
  await rexlingService({ action: "stop" }, deps);
  seedClaim(coordinator, stale);
  assert.equal((await rexlingService({ action: "uninstall", yes: true }, deps)).status.state, "off");
});

test("guided setup reports key conflict, device limit and wrong state directory as pre-write refusals", (t) => {
  const { cli, env, paths: p, HOME } = isolated(t);
  const publicKey = key();
  const args = (id: string, k: string) => ["setup", "--enroll-device-id", id, "--enroll-public-key", k];
  cli([...args("phone", publicKey), "--yes"]);
  function refused(options: string[], code: string) {
    const before = readFileSync(p.installation, "utf8");
    for (const flag of ["--yes", "--dry-run"]) {
      const { error } = cli([...options, flag], 1);
      assert.equal(error.code, code);
      assert.equal(error.effect, "none");
      assert.equal(readFileSync(p.installation, "utf8"), before);
    }
  }
  refused(args("phone", key()), "device_key_conflict");
  refused(args("second", publicKey), "device_key_conflict");
  refused([...args("phone", publicKey), "--permissions", `${permissions},threads.admin`], "scope_mismatch");
  refused([...args("phone", publicKey), "--scope-version", "2"], "scope_mismatch");
  env.REX_PACK_STATE_DIR = join(HOME, "different");
  refused(["setup"], "state_dir_mismatch");
  delete env.REX_PACK_STATE_DIR;
  const record = readInstallation(p)!;
  record.devices = Array.from({ length: 256 }, (_, i) => ({
    ...record.devices[0]!,
    deviceId: String(i),
    publicKey: key(),
  }));
  writeFileSync(p.installation, JSON.stringify(record));
  refused(args("overflow", key()), "device_limit");
});

test("retained history blocks setup after uninstall until explicit purge and fresh setup", {
  timeout: 25_000,
}, async (t) => {
  const { env, cli, paths } = isolated(t);
  async function runOnce() {
    const child = spawn(process.execPath, [CLI, "rexling", "start", "--foreground"], { env, stdio: "ignore" });
    const exited = once(child, "exit");
    try {
      for (let i = 0; i < 120 && (await rexlingStatus({ env })).state !== "running"; i++) await sleep(50);
      assert.equal(cli(["status"]).state, "running");
      cli(["stop"]);
      assert.deepEqual(await exited, [0, null]);
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    }
  }
  const original = cli(["setup", "--yes"]).status;
  await runOnce();
  const file = join(paths.state, "reader.sqlite");
  const before = readFileSync(file);
  cli(["uninstall", "--yes"]);
  const { plan } = cli(["setup", "--dry-run"]);
  const recovery = "rex-pack rexling uninstall --purge-history --yes";
  assert.deepEqual(plan.missing, ["retained_history"]);
  assert.ok(plan.recovery.join(" ").includes(recovery));
  const { error } = cli(["setup", "--yes", "--plan-id", plan.planId], 1);
  assert.equal(error.code, "install_blocked");
  assert.ok(error.message.includes(recovery));
  assert.equal(existsSync(paths.installation), false);
  assert.equal(cli(["start", "--foreground"], 1).error.code, "setup_required");
  assert.deepEqual(readFileSync(file), before);
  cli(["uninstall", "--purge-history", "--yes"]);
  assert.equal(existsSync(file), false);
  assert.notEqual(cli(["setup", "--yes"]).status.accountId, original.accountId);
  await runOnce();
});

test("existing-install plan binding rejects changed target or installed runtime after preview", async (t) => {
  const { HOME, env } = isolated(t);
  const paths = rexlingPaths(env);
  const deps = { env, cliPath: CLI, nodePath: process.execPath };
  const first = await rexlingService({ action: "setup", dryRun: true, login: false }, deps);
  await rexlingService({ action: "setup", yes: true, planId: first.plan!.planId, login: false }, deps);
  const before = readFileSync(paths.installation, "utf8");
  const preview = await rexlingService({ action: "setup", dryRun: true, login: false }, deps);
  assert.equal(preview.plan!.fromVersion, preview.plan!.toVersion);
  const { planId, ...rest } = preview.plan!;
  assert.equal(createHash("sha256").update(JSON.stringify(rest)).digest("base64url"), planId);
  assert.deepEqual(rest.installed, { nodePath: process.execPath, cliPath: CLI, setupVersion: packageVersion() });
  // 1. Target runtime changes after preview (e.g. different cliPath) -> plan_changed, zero writes.
  const movedCli = join(HOME, "moved-cli.js");
  writeFileSync(movedCli, "#!/usr/bin/env node\n", { mode: 0o755 });
  await assert.rejects(
    () =>
      rexlingService(
        { action: "setup", yes: true, planId: preview.plan!.planId, login: false },
        { ...deps, cliPath: movedCli },
      ),
    { code: "plan_changed" },
  );
  assert.equal(readFileSync(paths.installation, "utf8"), before);
  // 2. Existing installation's recorded runtime changes underneath after preview -> plan_changed, zero writes.
  const mutated = JSON.parse(before);
  mutated.cliPath = movedCli;
  writeFileSync(paths.installation, `${JSON.stringify(mutated)}\n`, { mode: 0o600 });
  const afterMutate = readFileSync(paths.installation, "utf8");
  await assert.rejects(
    () => rexlingService({ action: "setup", yes: true, planId: preview.plan!.planId, login: false }, deps),
    { code: "plan_changed" },
  );
  assert.equal(readFileSync(paths.installation, "utf8"), afterMutate);
});

function seedDrainDb(paths: ReturnType<typeof rexlingPaths>, setupSql: string) {
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  const file = join(paths.state, "reader.sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE meta (schema_version INTEGER PRIMARY KEY, host_id TEXT NOT NULL, account_id TEXT NOT NULL, incarnation TEXT NOT NULL, change_no INTEGER NOT NULL, epoch INTEGER NOT NULL) STRICT;
      CREATE TABLE threads (reader_id TEXT PRIMARY KEY, start_id TEXT NOT NULL UNIQUE, provider TEXT NOT NULL, project TEXT NOT NULL, session_id TEXT, block_id TEXT, conversation_id TEXT, state TEXT NOT NULL, reason TEXT, requested_json TEXT NOT NULL, effective_json TEXT NOT NULL, active_turn_id TEXT, binding INTEGER NOT NULL, meta_revision INTEGER NOT NULL, created_at TEXT NOT NULL, last_activity_at TEXT NOT NULL) STRICT;
      CREATE TABLE bindings (reader_id TEXT, generation INTEGER, session_id TEXT, block_id TEXT, worker_instance TEXT NOT NULL UNIQUE, reconnect_verifier TEXT, pid INTEGER, started_at TEXT, worker_protocol INTEGER, verified_at TEXT, ended_at TEXT, PRIMARY KEY(reader_id,generation)) STRICT;
      CREATE TABLE operations (account_id TEXT, operation_id TEXT, method TEXT NOT NULL, device_id TEXT NOT NULL, reader_id TEXT, binding INTEGER, state TEXT, status TEXT NOT NULL, reason TEXT, updated_at TEXT NOT NULL, scope_json TEXT, PRIMARY KEY(account_id,operation_id)) STRICT;
      CREATE TABLE requests (reader_id TEXT, request_id TEXT, seq INTEGER, binding INTEGER NOT NULL, turn_id TEXT, kind TEXT NOT NULL, state TEXT NOT NULL, winning_operation_id TEXT, disposition TEXT, opened_at TEXT NOT NULL, expires_at TEXT, PRIMARY KEY(reader_id,request_id,seq)) STRICT;
      ${setupSql}
    `);
  } finally {
    db.close();
  }
  chmodSync(file, 0o600);
}

test("shared update drain guard allows idle/unopened proto N and N-1 workers and blocks active/pending/unknown through both update paths", async (t) => {
  const baseRow = (state: string, activeTurn: string | null, proto: number | null) => `
    INSERT INTO threads VALUES ('r1','s1','claude','/tmp',NULL,NULL,NULL,'${state}',NULL,'{}','{}',${activeTurn ? `'${activeTurn}'` : "NULL"},1,1,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
    INSERT INTO bindings VALUES ('r1',1,NULL,NULL,'inst1',NULL,NULL,NULL,${proto === null ? "NULL" : proto},NULL,NULL);
  `;

  // Unconfigured HOME dry-run writes nothing.
  {
    const { HOME, env } = isolated(t);
    const deps = { env, cliPath: CLI, nodePath: process.execPath };
    const dry = await rexlingService({ action: "update", dryRun: true }, deps);
    assert.ok(dry.plan!.missing.includes("update_guard_required"));
    assert.deepEqual(readdirSync(HOME), []);
    assert.equal(inspectRexlingDrain(rexlingPaths(env), false).allowed, true);
  }

  // Live service with missing reader.sqlite fails closed as unknown_state; live companion blocks updateSelf.
  {
    const { env } = isolated(t);
    const paths = rexlingPaths(env);
    const deps = { env, cliPath: CLI, nodePath: process.execPath, updateGuard: async () => undefined };
    const first = await rexlingService({ action: "setup", dryRun: true, login: false }, deps);
    await rexlingService({ action: "setup", yes: true, planId: first.plan!.planId, login: false }, deps);
    assert.equal(inspectRexlingDrain(paths, true).allowed, false);
    assert.deepEqual(inspectRexlingDrain(paths, true).reasons, ["unknown_state"]);
    mkdirSync(paths.runtime, { recursive: true, mode: 0o700 });
    writeFileSync(paths.lease, "running\n", { mode: 0o600 });
    assert.throws(() => assertRexlingStoppedForSelfUpdate(paths), { code: "upgrade_busy" });
    rmSync(paths.lease);
    // Lock held with missing lease still fails closed on !dryRun, while dryRun writes nothing.
    seedDrainDb(paths, "");
    const held = takeSingleton(paths);
    try {
      assert.throws(() => withSelfUpdateLock(paths, false, () => "never"), { code: "upgrade_busy" });
    } finally {
      held();
    }
    // When unlocked, !dryRun holds the coordinator singleton lock through work() and releases in finally.
    let innerLocked = false;
    withSelfUpdateLock(paths, false, () => {
      assert.throws(() => takeSingleton(paths));
      innerLocked = true;
    });
    assert.equal(innerLocked, true);
    const reacquired = takeSingleton(paths);
    reacquired();
  }

  // Allowed cases: idle proto N, idle proto N-1, unopened preloaded worker (proto NULL).
  for (const [label, sql, expectedIdle, expectedUnopened] of [
    ["idle proto N", baseRow("idle", null, WORKER_PROTOCOL), 1, 0],
    ["idle proto N-1", baseRow("idle", null, WORKER_PROTOCOL - 1), 1, 0],
    ["unopened worker", baseRow("idle", null, null), 0, 1],
  ] as const) {
    const { env } = isolated(t);
    const paths = rexlingPaths(env);
    const deps = { env, cliPath: CLI, nodePath: process.execPath, updateGuard: async () => undefined };
    const first = await rexlingService({ action: "setup", dryRun: true, login: false }, deps);
    await rexlingService({ action: "setup", yes: true, planId: first.plan!.planId, login: false }, deps);
    seedDrainDb(paths, sql);
    const drain = inspectRexlingDrain(paths);
    assert.equal(drain.allowed, true, label);
    assert.equal(drain.idleWorkers, expectedIdle, label);
    assert.equal(drain.unopenedWorkers, expectedUnopened, label);
    const dry = await rexlingService({ action: "update", dryRun: true }, deps);
    assert.ok(!dry.plan!.missing.includes("upgrade_busy"), label);
  }

  // Blocked cases: working turn, pending decision, unknown operation, incompatible protocol, unknown state, corrupt DB.
  const blocked: Array<[string, string | "corrupt", string]> = [
    ["working turn", baseRow("working", "turn-1", WORKER_PROTOCOL), "working_turns"],
    [
      "pending decision",
      `${baseRow("idle", null, WORKER_PROTOCOL)}
       INSERT INTO requests VALUES ('r1','req1',1,1,'turn-1','command','open',NULL,NULL,'2026-01-01T00:00:00Z',NULL);`,
      "pending_decisions",
    ],
    [
      "unknown operation",
      `${baseRow("idle", null, WORKER_PROTOCOL)}
       INSERT INTO operations VALUES ('acc1','op1','threads.send','dev1','r1',1,NULL,'unknown',NULL,'2026-01-01T00:00:00Z','{}');`,
      "unknown_operations",
    ],
    ["incompatible protocol", baseRow("idle", null, WORKER_PROTOCOL + 1), "incompatible_worker_protocol"],
    ["unknown thread state", baseRow("mystery", null, WORKER_PROTOCOL), "unknown_state"],
    ["corrupt sqlite", "corrupt", "unknown_state"],
  ];

  for (const [label, sql, expectedReason] of blocked) {
    const { env } = isolated(t);
    const paths = rexlingPaths(env);
    const deps = { env, cliPath: CLI, nodePath: process.execPath, updateGuard: async () => undefined };
    const first = await rexlingService({ action: "setup", dryRun: true, login: false }, deps);
    await rexlingService({ action: "setup", yes: true, planId: first.plan!.planId, login: false }, deps);
    if (sql === "corrupt") {
      mkdirSync(paths.state, { recursive: true, mode: 0o700 });
      writeFileSync(join(paths.state, "reader.sqlite"), "not-a-sqlite-file", { mode: 0o600 });
    } else {
      seedDrainDb(paths, sql);
    }
    const drain = inspectRexlingDrain(paths);
    assert.equal(drain.allowed, false, label);
    assert.ok(drain.reasons.includes(expectedReason), `${label}: ${drain.reasons.join(",")}`);
    // Path 1: rex-pack rexling update (--dry-run reports upgrade_busy, --yes refuses)
    const dry = await rexlingService({ action: "update", dryRun: true }, deps);
    assert.ok(dry.plan!.missing.includes("upgrade_busy"), label);
    await assert.rejects(() => rexlingService({ action: "update", yes: true }, deps), { code: "install_blocked" });
    // Path 2: rex-pack update --only rex-pack shared guard refuses with upgrade_busy
    assert.throws(() => assertRexlingStoppedForSelfUpdate(paths), { code: "upgrade_busy" });
  }
});

test("failed rexling update rolls back installation and login plist while preserving history", async (t) => {
  const { env } = isolated(t);
  const paths = rexlingPaths(env);
  const run: Launchctl = (args) =>
    args[0] === "print" && args[1] === target
      ? { code: 113, stdout: "", stderr: "Could not find service" }
      : { code: 0, stdout: "", stderr: "" };
  const baseDeps = { env, cliPath: CLI, nodePath: process.execPath, launchctl: run };
  const first = await rexlingService({ action: "setup", dryRun: true, login: true, providers: true }, baseDeps);
  await rexlingService(
    { action: "setup", yes: true, planId: first.plan!.planId, login: true, providers: true },
    baseDeps,
  );
  seedDrainDb(paths, "");
  const origInstall = readFileSync(paths.installation, "utf8");
  const origLogin = readFileSync(paths.login, "utf8");
  const origDb = readFileSync(join(paths.state, "reader.sqlite"));
  const failingGuard = async (p: ReturnType<typeof rexlingPaths>, dryRun: boolean) => {
    if (dryRun) return;
    writeFileSync(p.installation, '{"corrupted":true}\n');
    writeFileSync(p.login, "<corrupted/>\n");
    throw new Error("simulated update failure");
  };
  await assert.rejects(
    () => rexlingService({ action: "update", yes: true }, { ...baseDeps, updateGuard: failingGuard }),
    /simulated update failure/,
  );
  assert.equal(readFileSync(paths.installation, "utf8"), origInstall);
  assert.equal(readFileSync(paths.login, "utf8"), origLogin);
  assert.deepEqual(readFileSync(join(paths.state, "reader.sqlite")), origDb);
  assert.equal((await rexlingStatus(baseDeps)).providers, true);
});

test("successful rexling update preserves providers opt-in, enrolled device and history, and rejects stale planId", async (t) => {
  const { env } = isolated(t);
  const paths = rexlingPaths(env);
  const run: Launchctl = (args) =>
    args[0] === "print" && args[1] === target
      ? { code: 113, stdout: "", stderr: "Could not find service" }
      : { code: 0, stdout: "", stderr: "" };
  let guardCalls = 0;
  const updateGuard = async (_p: ReturnType<typeof rexlingPaths>, dryRun: boolean) => {
    if (!dryRun) guardCalls++;
  };
  const deps = { env, cliPath: CLI, nodePath: process.execPath, launchctl: run, updateGuard };
  const enroll = {
    deviceId: "dev-upd",
    label: "Updater",
    publicKey: key(),
    enrolledVia: "local" as const,
    scopeVersion: 1 as const,
    permissions: ["threads.read", "threads.act_with_project_trust"] as [
      "threads.read",
      "threads.act_with_project_trust",
    ],
  };
  const first = await rexlingService({ action: "setup", dryRun: true, login: false, providers: true, enroll }, deps);
  await rexlingService(
    { action: "setup", yes: true, planId: first.plan!.planId, login: false, providers: true, enroll },
    deps,
  );
  seedDrainDb(paths, "");
  const origDb = readFileSync(join(paths.state, "reader.sqlite"));

  // Stale planId fails closed before running updateGuard.
  const dry = await rexlingService({ action: "update", dryRun: true }, deps);
  assert.deepEqual(dry.plan!.missing, []);
  await assert.rejects(() => rexlingService({ action: "update", yes: true, planId: "A".repeat(43) }, deps), {
    code: "plan_changed",
  });
  assert.equal(guardCalls, 0);

  // Matching planId applies update and preserves providers: true, device grant, and history.
  const updated = await rexlingService({ action: "update", yes: true, planId: dry.plan!.planId }, deps);
  assert.equal(guardCalls, 1);
  assert.equal(updated.status.providers, true);
  assert.equal(updated.status.login, false);
  const devices = (await rexlingService({ action: "setup", listDevices: true }, deps)).devices!;
  assert.equal(devices.length, 1);
  assert.equal(devices[0]!.deviceId, "dev-upd");
  assert.deepEqual(readFileSync(join(paths.state, "reader.sqlite")), origDb);
});

test("uninstall preserves shared tools, unrelated config and Reader history by default", async (t) => {
  const { HOME, env } = isolated(t);
  const paths = rexlingPaths(env);
  const run: Launchctl = (args) =>
    args[0] === "print" && args[1] === target
      ? { code: 113, stdout: "", stderr: "Could not find service" }
      : { code: 0, stdout: "", stderr: "" };
  const deps = { env, cliPath: CLI, nodePath: process.execPath, launchctl: run };
  const sharedTool = join(HOME, ".local/bin/other-tool");
  const rexConfig = join(HOME, ".config/rex/init.lua");
  mkdirSync(join(HOME, ".local/bin"), { recursive: true });
  mkdirSync(join(HOME, ".config/rex"), { recursive: true });
  writeFileSync(sharedTool, "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(rexConfig, "-- user rex config\n");
  const first = await rexlingService({ action: "setup", dryRun: true, login: true }, deps);
  await rexlingService({ action: "setup", yes: true, planId: first.plan!.planId, login: true }, deps);
  seedDrainDb(paths, "");
  reserveWorker(paths, scriptedContext(HOME, "claude"));
  const grants = [...workerGrants(paths)];
  assert.equal(grants.length, 1);
  const grantFile = grants[0]!.path;
  assert.equal(existsSync(grantFile), true);

  await rexlingService({ action: "uninstall", yes: true }, deps);
  assert.equal(existsSync(paths.installation), false);
  assert.equal(existsSync(paths.login), false);
  assert.equal(existsSync(grantFile), false);
  assert.equal(existsSync(join(paths.state, "reader.sqlite")), true);
  assert.equal(readFileSync(sharedTool, "utf8"), "#!/bin/sh\n");
  assert.equal(readFileSync(rexConfig, "utf8"), "-- user rex config\n");
});

test("Mac-first onboarding: read-only status before setup, reuse without tool activation, and retained_history in status", async (t) => {
  const { HOME, env } = isolated(t);
  const paths = rexlingPaths(env);
  const run: Launchctl = (args) =>
    args[0] === "print" && args[1] === target
      ? { code: 113, stdout: "", stderr: "Could not find service" }
      : { code: 0, stdout: "", stderr: "" };
  const deps = { env, cliPath: CLI, nodePath: process.execPath, launchctl: run };

  // Pre-setup read-only inspection writes nothing and activates no skills/MCP/Rex config.
  const preStatus = await rexlingStatus(deps);
  assert.equal(preStatus.state, "off");
  assert.equal(preStatus.hostId, null);
  assert.equal(preStatus.accountId, null);
  assert.equal(preStatus.login, false);
  assert.deepEqual(preStatus.missing, ["setup_required"]);
  const preDevices = await rexlingService({ action: "setup", listDevices: true }, deps);
  assert.deepEqual(preDevices.devices, []);
  for (const dir of [
    paths.runtime,
    paths.state,
    join(HOME, ".agents"),
    join(HOME, ".claude"),
    join(HOME, ".config/rex"),
  ]) {
    assert.equal(existsSync(dir), false, `unexpected write at ${dir}`);
  }

  // Mac-first manual setup (login off by default) configures companion without activating other tools.
  const dry = await rexlingService({ action: "setup", dryRun: true, login: false }, deps);
  assert.equal(dry.plan!.installed, null);
  assert.equal(dry.plan!.startup, "off");
  assert.deepEqual(dry.plan!.missing, []);
  const applied = await rexlingService({ action: "setup", yes: true, planId: dry.plan!.planId, login: false }, deps);
  assert.equal(applied.status.state, "stopped");
  assert.equal(applied.status.login, false);
  assert.ok(applied.status.hostId);
  assert.ok(applied.status.accountId);
  assert.deepEqual(applied.status.missing, ["pairing_required"]);
  assert.equal(existsSync(paths.login), false);
  assert.equal(existsSync(join(HOME, ".agents")), false);
  assert.equal(existsSync(join(HOME, ".claude")), false);
  assert.equal(existsSync(join(HOME, ".config/rex")), false);

  // Re-running setup on the same Mac reuses installation identity cleanly.
  const reuseDry = await rexlingService({ action: "setup", dryRun: true, login: false }, deps);
  assert.deepEqual(reuseDry.plan!.installed, {
    nodePath: process.execPath,
    cliPath: CLI,
    setupVersion: preStatus.installedVersion,
  });
  const reused = await rexlingService(
    { action: "setup", yes: true, planId: reuseDry.plan!.planId, login: false },
    deps,
  );
  assert.equal(reused.status.hostId, applied.status.hostId);
  assert.equal(reused.status.accountId, applied.status.accountId);

  // After uninstall without --purge-history, status --json surfaces retained_history directly.
  seedDrainDb(paths, "");
  await rexlingService({ action: "uninstall", yes: true }, deps);
  const afterUninstall = await rexlingStatus(deps);
  assert.equal(afterUninstall.state, "off");
  assert.deepEqual(afterUninstall.missing, ["setup_required", "retained_history"]);
  assert.ok(afterUninstall.recovery.some((line) => line.includes("--purge-history")));
});
