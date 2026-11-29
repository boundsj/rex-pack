import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { checkClaudeWritableSettings, readClaudeSettings } from "../src/providers/claude-settings.ts";

test("Claude checks user, project, local and managed write roots against canonical host state", (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "rex-settings-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = join(home, "claude-user");
  const workdir = join(home, "work");
  const project = join(workdir, ".claude");
  const managed = join(home, "managed");
  const dropIns = join(managed, "managed-settings.d");
  const stateDir = join(home, "state");
  const hostDir = join(stateDir, "hosts", "fixture");
  const alias = join(home, "alias");
  for (const path of [config, project, dropIns, hostDir]) mkdirSync(path, { recursive: true });
  symlinkSync(stateDir, alias);
  const spec = { workdir, stateDir, hostDir };
  const env = { HOME: home, CLAUDE_CONFIG_DIR: config };
  const settings = () => readClaudeSettings(workdir, env, managed);

  const userSettings = join(config, "settings.json");
  for (const tool of ["Write", "NotebookEdit", "MultiEdit"]) {
    for (const grant of [tool, `${tool}(*)`]) {
      writeFileSync(userSettings, JSON.stringify({ permissions: { allow: [grant] } }));
      assert.equal(checkClaudeWritableSettings(spec, home, settings())?.code, "claude_host_state_writable", grant);
    }
  }
  rmSync(userSettings);

  for (const [path, value] of [
    [join(config, "settings.json"), { permissions: { additionalDirectories: ["~/alias"] } }],
    [join(config, "remote-settings.json"), { permissions: { additionalDirectories: [stateDir] } }],
    [join(project, "settings.json"), { sandbox: { filesystem: { allowWrite: ["../alias/**"] } } }],
    [join(project, "settings.local.json"), { permissions: { additionalDirectories: ["../state"] } }],
    [join(managed, "managed-settings.json"), { sandbox: { filesystem: { allowWrite: [home] } } }],
    [join(dropIns, "20-write.json"), { sandbox: { filesystem: { allowWrite: [hostDir] } } }],
    [join(config, "settings.json"), { permissions: { allow: [`Edit(//${stateDir.slice(1)}/**)`] } }],
    [join(config, "settings.json"), { permissions: { allow: [`Edit(/${relative(config, hostDir)}/events.jsonl)`] } }],
    [join(config, "settings.json"), { permissions: { allow: ["Edit(~/state/hosts/*/events.jsonl)"] } }],
    [join(config, "settings.json"), { permissions: { allow: ["Edit(~/alias/hosts/fixture/future/*.jsonl)"] } }],
    [join(project, "settings.local.json"), { permissions: { allow: [`Edit(/${relative(workdir, hostDir)}/events.jsonl)`] } }],
    [join(dropIns, "20-write.json"), { permissions: { allow: ["Edit(../state/hosts/**)"] } }],
  ] as const) {
    writeFileSync(path, JSON.stringify(value));
    const failure = checkClaudeWritableSettings(spec, home, settings());
    assert.equal(failure?.code, "claude_host_state_writable", path);
    assert.ok(failure.message.includes(path));
    rmSync(path);
  }
  writeFileSync(join(config, "settings.json"), JSON.stringify({
    permissions: {
      additionalDirectories: [join(home, "state-sibling")],
      allow: ["Read(~/state/**)", "Edit(~/state/jobs/**)", "Edit(./src/**)", "Write(~/state/**)"],
    },
    sandbox: { filesystem: { allowWrite: [join(stateDir, "jobs", "fixture")] } },
  }));
  assert.equal(checkClaudeWritableSettings(spec, home, settings()), null);
});
