import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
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
function run(fake: ReturnType<typeof fakeRexCli>, json = true) {
  const env = fake.env({ REX_BLOCK: undefined, REX_SESSION: undefined, PATH: fake.bin });
  const r = spawnSync(process.execPath, [DIST_CLI, "doctor", ...(json ? ["--json"] : [])], { encoding: "utf8", env });
  assert.doesNotMatch(r.stdout + r.stderr, /private-endpoint|sensitive-output/);
  return r;
}

test("doctor follows the server schemas across CLI versions and never starts a server", (t) => {
  const fake = fakeRexCli(t, { force: [cli, server, format, input] });
  const result = run(fake);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    cli: { version: "1.0.1", apiRevision: 31 },
    server: { version: "1.0.2-preview.3", apiRevision: 41 },
    capabilities: { activeArea: true, input: true },
    pane: { capture: "active", submit: "atomic" },
  });
  assert.equal(fake.calls().length, 4);
  for (const { args } of fake.calls()) assert.ok(args.includes("--autostart=false"));
  assert.match(run(fake, false).stdout, /Atomic paste and Enter/);
});

test("doctor reports the legacy path and distinguishes failed discovery from a missing method", (t) => {
  const missing = { ...input, code: 3, stderr: 'Error: API method "com.superlogical.terminal.input" not found' };
  const fake = fakeRexCli(t, { force: [cli, server, missing] });
  const result = run(fake);
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.capabilities, { activeArea: false, input: false });
  assert.deepEqual(report.pane, { capture: "scrollback", submit: "type-echo-enter" });
  fake.update((w) => {
    w.force = [cli, server, input];
  });
  assert.equal(JSON.parse(run(fake).stdout).pane.submit, "type-echo-enter");
  fake.update((w) => {
    w.force = [cli, server, format, { ...input, stdout: "sensitive-output" }];
  });
  const partial = JSON.parse(run(fake).stdout);
  assert.deepEqual(partial.capabilities, { activeArea: true, input: null });
  assert.deepEqual(partial.pane, { capture: "active", submit: "type-echo-enter" });
  fake.update((w) => {
    w.force = [cli, server, method("format", { area: {} }), method("input", { parts: {} })];
  });
  assert.deepEqual(JSON.parse(run(fake).stdout).capabilities, { activeArea: false, input: false });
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
    env: { PATH: "/nonexistent" },
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /PATH/);
});
