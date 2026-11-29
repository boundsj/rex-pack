import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig, setField } from "../src/config.ts";

const tmp = () => join(mkdtempSync(join(tmpdir(), "rex-pack-config-")), "config.json");

test("config set/unset round-trips through the file", () => {
  const path = tmp();
  assert.deepEqual(loadConfig(path), {});
  let c = setField({}, "claude.model", "claude-opus-5-5");
  c = setField(c, "work.use", "codex");
  c = setField(c, "work.approvals", "ask");
  c = setField(c, "work.args", '["--search"]');
  saveConfig(c, path);
  assert.deepEqual(loadConfig(path), { workers: {
    claude: { model: "claude-opus-5-5" }, work: { use: "codex", approvals: "ask", args: ["--search"] },
  } });

  c = setField(c, "claude.model", undefined);
  c = setField(c, "work", undefined);
  assert.deepEqual(c, { workers: {} });
});

test("config rejects unknown fields and bad files", () => {
  assert.throws(() => setField({}, "claude.modle", "x"), /unknown field "modle"/);
  assert.throws(() => setField({}, "claude.approvals", "invalid"), /auto.*ask/);
  const path = tmp();
  writeFileSync(path, JSON.stringify({ workers: { claude: { modle: "x" } } }));
  assert.throws(() => loadConfig(path), /modle/);
});

test("speed is a config field that round-trips and appears in the field list", () => {
  const path = tmp();
  let c = setField({}, "codex.speed", "priority");
  saveConfig(c, path);
  assert.deepEqual(loadConfig(path), { workers: { codex: { speed: "priority" } } });
  c = setField(c, "codex.speed", undefined);
  assert.deepEqual(c, { workers: {} });
  assert.throws(() => setField({}, "codex.nope", "x"), /fields: .*speed/);
});

test("usage: local round-trips, other values are rejected, and old configs still parse", () => {
  const path = tmp();
  let c = setField({}, "inkling.use", "pi");
  c = setField(c, "inkling.usage", "local");
  saveConfig(c, path);
  assert.deepEqual(loadConfig(path), { workers: { inkling: { use: "pi", usage: "local" } } });
  c = setField(c, "inkling.usage", undefined);
  assert.deepEqual(c, { workers: { inkling: { use: "pi" } } });
  assert.throws(() => setField({}, "inkling.usage", "auto"), /local/);
  assert.throws(() => setField({}, "inkling.nope", "x"), /fields: .*usage/);
  writeFileSync(path, JSON.stringify({ workers: { claude: { model: "x", args: ["--a"] } } }));
  assert.deepEqual(loadConfig(path), { workers: { claude: { model: "x", args: ["--a"] } } });
});
