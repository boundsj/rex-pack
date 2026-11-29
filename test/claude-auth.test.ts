import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkClaudeAccount, checkClaudeAuthStatus, checkClaudePaneSettings, claudeEnvironment,
} from "../src/providers/claude-auth.ts";
import { CLAUDE_WORKER, resolveWorker } from "../src/workers.ts";

const plan = { apiProvider: "firstParty", subscriptionType: "max" };

test("Claude AccountInfo requires positive subscription evidence", () => {
  assert.equal(checkClaudeAccount(plan), null);
  assert.equal(checkClaudeAccount({ ...plan, apiKeySource: "none" }), null);
  for (const [name, account] of Object.entries({
    anonymous: {},
    api_key: { ...plan, apiKeySource: "ANTHROPIC_API_KEY" },
    bearer: { apiProvider: "firstParty", tokenSource: "ANTHROPIC_AUTH_TOKEN" },
    helper: { ...plan, apiKeySource: "apiKeyHelper" },
    managed: { ...plan, apiKeySource: "/login managed key" },
    bedrock: { ...plan, apiProvider: "bedrock" },
    gateway: { ...plan, apiProvider: "gateway" },
    unknown: { ...plan, tokenSource: "unknown source" },
    empty: { ...plan, subscriptionType: " " },
    nullSource: { ...plan, apiKeySource: null },
  })) {
    const failure = checkClaudeAccount({ email: "unlogged@example.invalid", ...account });
    assert.equal(failure?.class, "sign_in", name);
    assert.doesNotMatch(failure!.message, /unlogged/);
  }
  assert.match(checkClaudeAccount({ ...plan, tokenSource: "unknown source" })!.message, /tokenSource="unknown source"/);
});

test("pane auth status requires claude.ai login, first party and a plan", () => {
  const status = { ...plan, loggedIn: true, authMethod: "claude.ai" };
  assert.equal(checkClaudeAuthStatus(JSON.stringify(status)), null);
  for (const changed of [
    { subscriptionType: "" }, { loggedIn: false }, { loggedIn: "true" },
    { apiProvider: "gateway" }, { authMethod: "apiKey" },
  ]) {
    assert.equal(checkClaudeAuthStatus(JSON.stringify({ ...status, ...changed }))?.class, "sign_in");
  }
  assert.equal(checkClaudeAuthStatus("not JSON")?.code, "auth_status_invalid");
});

test("pane settings scan reports the source of credential overrides without values", () => {
  const path = "/project/.claude/settings.local.json";
  for (const [value, name] of [
    [{ apiKeyHelper: "secret" }, "apiKeyHelper"],
    [{ env: { ANTHROPIC_API_KEY: "secret" } }, "ANTHROPIC_API_KEY"],
    [{ env: { ANTHROPIC_AUTH_TOKEN: "secret" } }, "ANTHROPIC_AUTH_TOKEN"],
    [{ env: { CLAUDE_CODE_USE_BEDROCK: "secret" } }, "CLAUDE_CODE_USE_BEDROCK"],
    [{ env: { CLAUDE_CODE_OAUTH_TOKEN: "secret" } }, "CLAUDE_CODE_OAUTH_TOKEN"],
  ] as const) {
    const failure = checkClaudePaneSettings([], [{ path, text: JSON.stringify(value) }]);
    assert.equal(failure?.class, "sign_in");
    assert.ok(failure.message.includes(path));
    assert.ok(failure.message.includes(name));
    assert.doesNotMatch(failure.message, /secret/);
  }
  for (const args of [["--settings", "settings.json"], ["--settings=settings.json"]]) {
    assert.equal(checkClaudePaneSettings(args, [])?.code, "auth_settings_override");
  }
  assert.equal(checkClaudePaneSettings(["--setting-sources", "user"], [
    { path, text: JSON.stringify({ env: { PATH: "value" }, permissions: {} }) },
  ]), null);
});

test("Claude child environment applies the config home and removes credentials", () => {
  const credentials = {
    CLAUDECODE: "1", CLAUDE_CODE_USE_VERTEX: "1", CLAUDE_CODE_OAUTH_TOKEN: "x",
    ANTHROPIC_API_KEY: "x", ANTHROPIC_BASE_URL: "x", REX_PACK_TEST: "x",
  };
  const cases: { name: string; selected: string | null; inherited: NodeJS.ProcessEnv; expected: NodeJS.ProcessEnv }[] = [
    { name: "the selected home replaces an inherited one", selected: "/chosen",
      inherited: { PATH: "/bin", CLAUDE_CONFIG_DIR: "/inherited" }, expected: { PATH: "/bin", CLAUDE_CONFIG_DIR: "/chosen" } },
    { name: "null deletes the inherited home", selected: null,
      inherited: { PATH: "/bin", CLAUDE_CONFIG_DIR: "/inherited" }, expected: { PATH: "/bin" } },
    { name: "an empty home is kept as empty", selected: "",
      inherited: { PATH: "/bin", CLAUDE_CONFIG_DIR: "/inherited" }, expected: { PATH: "/bin", CLAUDE_CONFIG_DIR: "" } },
    { name: "credential and rex-pack variables are removed, PATH is kept", selected: "/chosen",
      inherited: { PATH: "/bin", ...credentials }, expected: { PATH: "/bin", CLAUDE_CONFIG_DIR: "/chosen" } },
  ];
  for (const { name, selected, inherited, expected } of cases) {
    assert.deepEqual(claudeEnvironment(selected, inherited), expected, name);
  }
});

test("Claude wrapper strips credential selectors and forwards the arguments", (t) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "rex-claude-wrapper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "claude"), [
    "#!/bin/sh",
    "/usr/bin/env | /usr/bin/grep -vE '^CLAUDE_CODE_(ENTRYPOINT|SDK_READS_SESSION_STATE)='"
      + " | /usr/bin/grep -qE '^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE=|REX_PACK_)' && exit 2",
    '[ "$CLAUDE_CONFIG_DIR" = /chosen ] || exit 3',
    '[ "$CLAUDE_CODE_ENTRYPOINT" = sdk-ts ] && [ "$CLAUDE_CODE_SDK_READS_SESSION_STATE" = 1 ] || exit 4',
    'printf "%s\\n" "$@"',
  ].join("\n"), { mode: 0o700 });
  assert.equal(resolveWorker("claude", {}).command, CLAUDE_WORKER);
  const output = execFileSync(CLAUDE_WORKER, ["auth", "status", "--json"], {
    encoding: "utf8",
    env: {
      PATH: dir, ANTHROPIC_API_KEY: "value", ANTHROPIC_AUTH_TOKEN: "value", ANTHROPIC_BASE_URL: "value",
      CLAUDE_CODE_USE_BEDROCK: "value", CLAUDE_CODE_USE_VERTEX: "value", CLAUDE_CODE_USE_FOUNDRY: "value",
      CLAUDECODE: "value", CLAUDE_CODE_OAUTH_TOKEN: "value", CLAUDE_CODE_PARENT: "value",
      CLAUDE_CONFIG_DIR: "/chosen", REX_PACK_CASE: "value", CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
      CLAUDE_CODE_SDK_READS_SESSION_STATE: "1",
    },
  });
  assert.equal(output, "auth\nstatus\n--json\n");
});

test("pane settings check refuses every user --settings, and the typed speed adds the canonical one after it", async () => {
  const { withClaudeSpeed } = await import("../src/providers/claude-pane.ts");
  for (const args of [
    ["--settings", '{"fastMode":true}'], ['--settings={"fastMode":true}'], ["--settings", "/tmp/s.json"],
    ["--settings", '{"env":{"A":"b"}}'], ["--settings", '{"apiKeyHelper":"x"}'],
    ["--verbose", "--settings", "a", "--settings=b"],
  ]) {
    assert.equal(checkClaudePaneSettings(args, [])?.code, "auth_settings_override", JSON.stringify(args));
  }
  const clean = ["--verbose", "--", "task"];
  assert.equal(checkClaudePaneSettings(clean, []), null);
  assert.deepEqual(withClaudeSpeed(clean, "fast"), ["--verbose", "--settings", '{"fastMode":true}', "--", "task"]);
  assert.deepEqual(withClaudeSpeed(["--verbose"], "fast"), ["--verbose", "--settings", '{"fastMode":true}']);
  assert.deepEqual(withClaudeSpeed(["--verbose"], undefined), ["--verbose"]);
  assert.throws(() => withClaudeSpeed([], "priority"), /fast/);
});
