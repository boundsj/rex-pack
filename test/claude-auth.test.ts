import assert from "node:assert/strict";
import { test } from "node:test";
import { checkClaudeAccount, checkClaudeAuthStatus, checkClaudePaneSettings, claudeEnvironment } from "../src/providers/claude-auth.ts";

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

test("Claude child environment uses the selected config home and scrubs credentials", () => {
  assert.deepEqual(claudeEnvironment("/chosen", ["OTHER"], {
    PATH: "/bin", CLAUDE_CONFIG_DIR: "/inherited", CLAUDECODE: "value", OTHER: "value",
    ANTHROPIC_AUTH_TOKEN: "value", ANTHROPIC_BASE_URL: "value", CLAUDE_CODE_USE_VERTEX: "value",
    CLAUDE_CODE_OAUTH_TOKEN: "value", REX_PACK_TEST: "value",
  }), { PATH: "/bin", CLAUDE_CONFIG_DIR: "/chosen" });
});

test("Claude child environment removes an inherited config override when the launcher had none", () => {
  const inherited = { PATH: "/bin", CLAUDE_CONFIG_DIR: "/inherited" };
  assert.deepEqual(claudeEnvironment(null, [], inherited), { PATH: "/bin" });
  assert.deepEqual(claudeEnvironment("", [], inherited), { PATH: "/bin", CLAUDE_CONFIG_DIR: "" });
});
