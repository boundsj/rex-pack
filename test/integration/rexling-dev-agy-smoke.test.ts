import assert from "node:assert/strict";
import { userInfo } from "node:os";
import { test } from "node:test";
import {
  devAgySmoke,
  isValidDevAgySmoke,
  matchesAgyReplay,
  verifiedAgySettings,
} from "../../src/rexling/dev-agy-smoke.ts";

test("Antigravity chat is opt-in and cannot run against a personal Rex socket", () => {
  const home = userInfo().homedir;
  assert.equal(devAgySmoke(home, {}), null);
  const mode = { REX_PACK_REXLING_DEV_AGY_SMOKE: "1", REX_PACK_REXLING_DEV_AGY_BIN: `${home}/.local/bin/agy` };
  assert.equal(isValidDevAgySmoke(home, mode), false);
  assert.throws(() => devAgySmoke(home, { ...mode, REX_PACK_REXLING_SCRIPTED_PI: "1" }));
  assert.throws(() => devAgySmoke("/private/tmp", { REX_PACK_REXLING_DEV_AGY_PROJECT: "/private/tmp/project" }));
});

test("ACP settings require one selected model and default mode", () => {
  const model = { id: "model", currentValue: "model-a" };
  const mode = { id: "mode", currentValue: "default" };
  const read = (configOptions: unknown[]) => verifiedAgySettings({ sessionId: "s1", configOptions });
  assert.deepEqual(read([model, mode]), { id: "s1", model: "model-a", effort: null });
  for (const values of [
    [mode],
    [model],
    [model, mode, mode],
    [model, { ...mode, currentValue: "auto" }],
    [mode, { ...model, currentValue: 123 }],
  ]) {
    assert.throws(() => read(values));
  }
});

test("ACP replay requires the entire ordered history of tagged user messages", () => {
  const first = "repeat\n\n[delivery a]";
  const second = "repeat\n\n[delivery b]";
  assert.equal(matchesAgyReplay([], []), false);
  assert.ok(matchesAgyReplay([first, second], [first, second]));
  for (const wrong of [[first], [first, first], [second, first], [first, "repeat"], [first, second, "extra"]]) {
    assert.equal(matchesAgyReplay([first, second], wrong), false);
  }
});
