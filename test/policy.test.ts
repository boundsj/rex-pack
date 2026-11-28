import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { allowsClaudeReportWrite, logClaudeReportWrite } from "../src/providers/policy.ts";

function directory(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "rex-claude-policy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("policy only grants Write/Edit to the canonical report", (t) => {
  const jobDir = directory(t);
  const report = join(jobDir, "result.md");
  assert.equal(allowsClaudeReportWrite(jobDir, "Write", report), true);
  writeFileSync(report, "");
  assert.equal(allowsClaudeReportWrite(jobDir, "Edit", report), true);
  assert.equal(allowsClaudeReportWrite(jobDir, "Edit", join(jobDir, "other.md")), false);
  assert.equal(allowsClaudeReportWrite(jobDir, "Write", jobDir + "/./result.md"), false);
  assert.equal(allowsClaudeReportWrite(jobDir, "Write", "result.md"), false);
  assert.equal(allowsClaudeReportWrite(jobDir, "Bash", report), false);
  assert.ok(logClaudeReportWrite(jobDir, report));
  assert.match(readFileSync(join(jobDir, "approvals.log"), "utf8"), /approved write .*result\.md" by:policy/);
});

test("policy refuses symlinks in the report parent, report target, or approval log", (t) => {
  const root = directory(t);
  const jobDir = join(root, "job");
  mkdirSync(jobDir);
  const alias = join(root, "alias");
  symlinkSync(jobDir, alias);
  assert.equal(allowsClaudeReportWrite(alias, "Write", join(alias, "result.md")), false);
  const other = join(root, "other");
  writeFileSync(other, "unchanged");
  symlinkSync(other, join(jobDir, "result.md"));
  assert.equal(allowsClaudeReportWrite(jobDir, "Edit", join(jobDir, "result.md")), false);
  symlinkSync(other, join(jobDir, "approvals.log"));
  assert.equal(logClaudeReportWrite(jobDir, join(jobDir, "result.md")), false);
  assert.equal(readFileSync(other, "utf8"), "unchanged");
});

test("Claude wrapper strips credential selectors and forwards the arguments", (t) => {
  const dir = directory(t);
  writeFileSync(join(dir, "claude"), [
    "#!/bin/sh",
    "/usr/bin/env | /usr/bin/grep -vE '^CLAUDE_CODE_(ENTRYPOINT|SDK_READS_SESSION_STATE)='"
      + " | /usr/bin/grep -qE '^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE=|REX_PACK_)' && exit 2",
    '[ "$CLAUDE_CONFIG_DIR" = /chosen ] || exit 3',
    '[ "$CLAUDE_CODE_ENTRYPOINT" = sdk-ts ] && [ "$CLAUDE_CODE_SDK_READS_SESSION_STATE" = 1 ] || exit 4',
    'printf "%s\\n" "$@"',
  ].join("\n"), { mode: 0o700 });
  const output = execFileSync(new URL("../libexec/claude-worker", import.meta.url).pathname, ["auth", "status", "--json"], {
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
