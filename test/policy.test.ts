import assert from "node:assert/strict";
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
