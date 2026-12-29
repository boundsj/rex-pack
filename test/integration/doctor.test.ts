import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fakeClaudeCli } from "../helpers/fake-claude-cli.ts";
import { fakeRexCli } from "../helpers/fake-rex-cli.ts";
import { DIST_CLI } from "../helpers/mcp-harness.ts";

const identity = (prefix: string[], version: string, revision: number) => ({
  prefix,
  code: 0,
  stdout: JSON.stringify({ rex_version: version, api_revision: revision, endpoint: "private-endpoint" }),
});
const cli = identity(["version"], "1.0.1", 31);
const server = identity(["server", "status"], "1.0.2-preview.3", 41);
const method = (name: string, properties: object) => {
  const id = `com.superlogical.terminal.${name}`;
  return {
    prefix: ["api", "describe", id],
    code: 0,
    stdout: JSON.stringify({ invoke: { method: id }, args_schema: { properties } }),
  };
};
const format = method("format", { area: { properties: { from: {} } } });
const input = method("input", { parts: { items: { properties: { paste: {}, key: {} } } } });
function environment(fake: ReturnType<typeof fakeRexCli>) {
  return fake.env({
    HOME: fake.dir,
    REX_PACK_CONFIG: join(fake.dir, "config.json"),
    REX_BLOCK: undefined,
    REX_SESSION: undefined,
    PATH: fake.bin,
    ANTHROPIC_API_KEY: "sensitive-output",
  });
}
function run(fake: ReturnType<typeof fakeRexCli>, json = true) {
  const env = environment(fake);
  const r = spawnSync(process.execPath, [DIST_CLI, "doctor", ...(json ? ["--json"] : [])], { encoding: "utf8", env });
  assert.doesNotMatch(r.stdout + r.stderr, /private-endpoint|sensitive-output/);
  return r;
}

test("doctor follows the server schemas across CLI versions and never starts a server", (t) => {
  const fake = fakeRexCli(t, { force: [cli, server, format, input] });
  const mixed = JSON.parse(run(fake).stdout);
  assert.deepEqual(mixed.capabilities, { activeArea: true, input: true, layout: null });
  assert.deepEqual(mixed.pane, { capture: "active", submit: "type-echo-enter", placement: "split" });
  assert.match(run(fake, false).stdout, /API 35/);
  fake.update((w) => {
    w.force = [identity(["version"], "1.0.2-preview.3", 41), server, format, input];
  });
  fake.clearCalls();
  const result = run(fake);
  assert.equal(result.status, 0, result.stderr);
  const { install, claude, tunnel, tunnelReason, ...rex } = JSON.parse(result.stdout);
  assert.ok(install.version);
  assert.notEqual(tunnel, "supported");
  assert.match(tunnelReason, /dial/);
  assert.deepEqual(claude, [
    { name: "claude", status: "not_installed", transport: "structured", sdkInstalled: true, ready: false },
  ]);
  assert.deepEqual(rex, {
    cli: { version: "1.0.2-preview.3", apiRevision: 41 },
    server: { version: "1.0.2-preview.3", apiRevision: 41 },
    boardSetup: false,
    nativeBoard: false,
    capabilities: { activeArea: true, input: true, layout: null },
    pane: { capture: "active", submit: "atomic", placement: "split" },
  });
  assert.equal(fake.calls().length, 17);
  for (const { args } of fake.calls()) assert.ok(args.includes("--autostart=false"));
  assert.match(run(fake, false).stdout, /Atomic paste and Enter/);
});

test("doctor reports the legacy path and distinguishes failed discovery from a missing method", (t) => {
  const missing = { ...input, code: 3, stderr: 'Error: API method "com.superlogical.terminal.input" not found' };
  const fake = fakeRexCli(t, { force: [cli, server, missing] });
  const result = run(fake);
  assert.equal(result.status, 0);
  assert.match(run(fake, false).stdout, /Compatible fallback/);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.capabilities, { activeArea: false, input: false, layout: null });
  assert.deepEqual(report.pane, { capture: "scrollback", submit: "type-echo-enter", placement: "split" });
  fake.update((w) => {
    w.force = [cli, server, input];
  });
  assert.equal(JSON.parse(run(fake).stdout).pane.submit, "type-echo-enter");
  fake.update((w) => {
    w.force = [cli, server, format, { ...input, stdout: "sensitive-output" }];
  });
  assert.match(run(fake, false).stdout, /could not be confirmed/);
  const partial = JSON.parse(run(fake).stdout);
  assert.deepEqual(partial.capabilities, { activeArea: true, input: null, layout: null });
  assert.deepEqual(partial.pane, { capture: "active", submit: "type-echo-enter", placement: "split" });
  fake.update((w) => {
    w.force = [cli, server, method("format", { area: {} }), method("input", { parts: {} })];
  });
  assert.deepEqual(JSON.parse(run(fake).stdout).capabilities, { activeArea: false, input: false, layout: null });
  fake.update((w) => {
    w.force = [cli, server, { ...format, stdout: input.stdout }, { ...missing, stderr: "unknown target" }];
  });
  assert.deepEqual(JSON.parse(run(fake).stdout).capabilities, { activeArea: null, input: null, layout: null });
});

test("doctor exits 1 without leaking raw output when server or CLI is unavailable", (t) => {
  const fake = fakeRexCli(t, { force: [cli, { ...server, code: 1, stderr: "sensitive-output" }] });
  const result = run(fake);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).server, null);
  assert.equal(JSON.parse(result.stdout).pane, null);
  assert.equal(fake.calls().length, 2);
  const missing = spawnSync(process.execPath, [DIST_CLI, "doctor"], {
    encoding: "utf8",
    env: { ...environment(fake), PATH: "/nonexistent" },
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /PATH/);
});

test("doctor checks only Claude workers and agrees with workers --check on each effective transport", (t) => {
  const fake = fakeRexCli(t, { force: [cli, server, format, input] });
  const plan = fakeClaudeCli(t);
  const other = fakeClaudeCli(t, { authStatus: { loggedIn: false, email: "sensitive-output" } });
  const unrelated = fakeClaudeCli(t);
  symlinkSync(plan.path, join(fake.bin, "claude"));
  const workers = {
    claude: { transport: "pane" },
    opus: { use: "claude" },
    manual: { use: "claude", args: ["--verbose"] },
    other: { use: "claude", command: other.path },
    codex: { command: unrelated.path },
    invalid: { use: "unknown" },
  };
  writeFileSync(join(fake.dir, "config.json"), JSON.stringify({ workers }));
  const expected = [
    { name: "claude", status: "signed_in", transport: "pane", ready: true },
    { name: "opus", status: "signed_in", transport: "structured", ready: true, sdkInstalled: true },
    { name: "manual", status: "signed_in", transport: "pane", ready: true },
    { name: "other", status: "unverified", transport: "structured", ready: false, sdkInstalled: true },
  ];
  const result = run(fake);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).claude, expected);
  const text = run(fake, false).stdout;
  assert.match(text, /Claude.*manual.*signed_in.*pane, ready/);
  assert.match(text, /Claude.*other.*unverified.*structured.*not ready/);
  assert.deepEqual(unrelated.launches(), []);
  for (const { env, args } of [...plan.launches(), ...other.launches()]) {
    assert.deepEqual(args, ["auth", "status", "--json"]);
    assert.ok(!env.includes("ANTHROPIC_API_KEY"));
  }
  const checked = spawnSync(process.execPath, [DIST_CLI, "workers", "--check"], {
    encoding: "utf8",
    env: environment(fake),
  });
  assert.equal(checked.status, 0, checked.stderr);
  assert.doesNotMatch(checked.stdout + checked.stderr, /sensitive-output/);
  const checks = Object.fromEntries(
    JSON.parse(checked.stdout).map((w: { name: string; check: unknown }) => [w.name, w.check]),
  );
  for (const { name, ...check } of expected) assert.deepEqual(checks[name], check);
  assert.deepEqual(Object.keys(checks.codex), ["status"]);
});

test("doctor keeps Rex diagnostics and exit status when the worker config cannot be read", (t) => {
  const fake = fakeRexCli(t, { force: [cli, server, format, input] });
  writeFileSync(join(fake.dir, "config.json"), "sensitive-output");
  const result = run(fake);
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).claude, null);
  assert.match(run(fake, false).stdout, /Claude.*config/);
});
