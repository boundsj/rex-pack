import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig, setField, type Config } from "../src/config.ts";
import { resolveWorker } from "../src/workers.ts";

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

test("retry settings round-trip globally and per worker, and unset leaves no empty retry object", () => {
  const path = tmp();
  let c = setField({}, "retry.usageLimits", "false");
  c = setField(c, "retry.afterInterruption", "true");
  c = setField(c, "codex.retry.usageLimits", "true");
  c = setField(c, "codex.retry.afterInterruption", "false");
  c = setField(c, "codex.model", "gpt-5");
  saveConfig(c, path);
  assert.deepEqual(loadConfig(path), {
    retry: { usageLimits: false, afterInterruption: true },
    workers: { codex: { retry: { usageLimits: true, afterInterruption: false }, model: "gpt-5" } },
  });
  // Values are real booleans, not the strings the CLI passes.
  assert.equal(loadConfig(path).retry?.usageLimits, false);

  c = setField(c, "retry.usageLimits", undefined);
  assert.deepEqual(c.retry, { afterInterruption: true });
  c = setField(c, "retry.afterInterruption", undefined);
  assert.ok(!("retry" in c), "an emptied top-level retry is removed");
  c = setField(c, "codex.retry.usageLimits", undefined);
  assert.deepEqual(c.workers?.codex, { retry: { afterInterruption: false }, model: "gpt-5" });
  c = setField(c, "codex.retry.afterInterruption", undefined);
  assert.deepEqual(c.workers?.codex, { model: "gpt-5" }, "an emptied worker retry is removed");
  c = setField(c, "codex.model", undefined);
  assert.deepEqual(c, { workers: {} });

  // A worker that only had retry settings disappears once they are unset.
  let only = setField({}, "opus.retry.usageLimits", "false");
  assert.deepEqual(only, { workers: { opus: { retry: { usageLimits: false } } } });
  only = setField(only, "opus.retry.usageLimits", undefined);
  assert.deepEqual(only, { workers: {} });
});

test("a worker named retry keeps its config commands; only retry.usageLimits and retry.afterInterruption are global (N01)", () => {
  let config = setField({}, "retry.model", "opus");
  assert.deepEqual(config, { workers: { retry: { model: "opus" } } });
  config = setField(config, "retry.effort", "high");
  config = setField(config, "retry.usageLimits", "false");
  assert.deepEqual(config, { workers: { retry: { model: "opus", effort: "high" } }, retry: { usageLimits: false } });
  config = setField(config, "retry.retry.afterInterruption", "false");
  assert.deepEqual(config.workers?.retry, { model: "opus", effort: "high", retry: { afterInterruption: false } });
  config = setField(config, "retry.model", undefined);
  assert.deepEqual(config.workers?.retry, { effort: "high", retry: { afterInterruption: false } });
  assert.deepEqual(config.retry, { usageLimits: false });
});

test("retry settings reject non-boolean values, unknown retry fields and bad nesting", () => {
  for (const value of ["yes", "1", "0", "TRUE", ""]) {
    assert.throws(() => setField({}, "retry.usageLimits", value), /must be true or false/, value);
    assert.throws(() => setField({}, "claude.retry.afterInterruption", value), /must be true or false/, value);
  }
  // Only the two global retry keys are reserved; any other retry.FIELD is a worker named "retry".
  assert.throws(() => setField({}, "retry.forever", "true"), /unknown field "forever"/);
  assert.throws(() => setField({}, "claude.retry.forever", "true"), /unknown retry field "forever"/);
  assert.throws(() => setField({}, "claude.retry", "true"), /unknown field "retry"/);
  assert.throws(() => setField({}, "claude.retry.usageLimits.extra", "true"), /expected WORKER or WORKER.FIELD/);
  assert.throws(() => setField({}, "claude.model.extra", "x"), /expected WORKER or WORKER.FIELD/);
  assert.throws(() => setField({}, "claude.nope", "x"), /fields: .*retry\.usageLimits.*retry\.afterInterruption/);

  const path = tmp();
  writeFileSync(path, JSON.stringify({ retry: { usageLimits: "false" } }));
  assert.throws(() => loadConfig(path), /usageLimits/);
  writeFileSync(path, JSON.stringify({ workers: { claude: { retry: { afterInterruption: 1 } } } }));
  assert.throws(() => loadConfig(path), /afterInterruption/);
  writeFileSync(path, JSON.stringify({ retry: { usageLimits: true, sometimes: true } }));
  assert.throws(() => loadConfig(path), /sometimes/);

  // Configs written before retry settings existed still parse, with no retry key.
  writeFileSync(path, JSON.stringify({ workers: { claude: { model: "x" } } }));
  assert.deepEqual(loadConfig(path), { workers: { claude: { model: "x" } } });
});

test("resolveWorker picks retry from the CLI, then the worker, then its built-in base, then global, then true", () => {
  const retry = (name: string, config: Config, cli?: { usageLimits?: boolean; afterInterruption?: boolean }) =>
    resolveWorker(name, config, undefined, undefined, undefined, undefined, cli).retry;

  // Nothing set anywhere: both default to true.
  assert.deepEqual(retry("claude", {}), { usageLimits: true, afterInterruption: true });
  // Global applies to every worker, field by field.
  const global: Config = { retry: { usageLimits: false } };
  assert.deepEqual(retry("claude", global), { usageLimits: false, afterInterruption: true });
  assert.deepEqual(retry("codex", global), { usageLimits: false, afterInterruption: true });

  // The built-in's setting beats global, for the built-in and for its aliases and variants.
  const based: Config = {
    retry: { usageLimits: false, afterInterruption: false },
    workers: {
      claude: { retry: { usageLimits: true } },
      work: { use: "claude" },
      mine: { use: "claude", retry: { usageLimits: false, afterInterruption: true } },
    },
  };
  assert.deepEqual(retry("claude", based), { usageLimits: true, afterInterruption: false });
  assert.deepEqual(retry("claude-code", based), { usageLimits: true, afterInterruption: false }, "built-in alias inherits");
  assert.deepEqual(retry("work", based), { usageLimits: true, afterInterruption: false }, "use: variant inherits");
  // The worker's own setting beats its base.
  assert.deepEqual(retry("mine", based), { usageLimits: false, afterInterruption: true });
  // An unrelated built-in sees only global.
  assert.deepEqual(retry("codex", based), { usageLimits: false, afterInterruption: false });

  // A CLI flag beats everything, and an omitted flag falls through.
  assert.deepEqual(retry("mine", based, { usageLimits: true }), { usageLimits: true, afterInterruption: true });
  assert.deepEqual(retry("mine", based, { afterInterruption: false }), { usageLimits: false, afterInterruption: false });
  assert.deepEqual(retry("claude", {}, { usageLimits: false, afterInterruption: false }), { usageLimits: false, afterInterruption: false });
  assert.deepEqual(retry("codex", based, { usageLimits: true, afterInterruption: true }), { usageLimits: true, afterInterruption: true });
});
