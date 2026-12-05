import assert from "node:assert/strict";
import { test } from "node:test";
import { sanitizeToolOptionalFields } from "../src/protocol/session.ts";
import {
  collectSafePaths,
  countDiffLines,
  countPatchLines,
  detectTestCommand,
  isNoMatchSearchCommand,
  parseTestCounts,
  redactedUrlOrigin,
  safePath,
  safeProgressLabel,
  shortenPath,
  summarizeSafeCommand,
  unwrapShellCommand,
} from "../src/host/tool-summary.ts";

test("redactedUrlOrigin keeps only http/https scheme, host, and non-default port", () => {
  assert.equal(redactedUrlOrigin("https://example.com/secret/token?a=1#frag"), "https://example.com");
  assert.equal(redactedUrlOrigin("https://user:pass@example.com:8443/private/path?k=v"), "https://example.com:8443");
  assert.equal(redactedUrlOrigin("http://localhost:3000/api/v1"), "http://localhost:3000");
  assert.equal(redactedUrlOrigin("  https://docs.example.org/a/b  "), "https://docs.example.org");

  assert.equal(redactedUrlOrigin("file:///etc/passwd"), undefined);
  assert.equal(redactedUrlOrigin("ftp://example.com/file"), undefined);
  assert.equal(redactedUrlOrigin("javascript:alert(1)"), undefined);
  assert.equal(redactedUrlOrigin("https://example.com/\ninjected"), undefined);
  assert.equal(redactedUrlOrigin("not-a-url"), undefined);
  assert.equal(redactedUrlOrigin(""), undefined);
  assert.equal(redactedUrlOrigin(42), undefined);
});

test("safePath accepts clean filesystem paths and rejects control chars, URLs, and oversize values", () => {
  assert.equal(safePath("src/host/tool-summary.ts"), "src/host/tool-summary.ts");
  assert.equal(safePath("/Users/jesse/repo/README.md"), "/Users/jesse/repo/README.md");
  assert.equal(safePath("a".repeat(260)), "a".repeat(260));

  assert.equal(safePath(""), undefined);
  assert.equal(safePath("   "), undefined);
  assert.equal(safePath("a".repeat(261)), undefined);
  assert.equal(safePath("src/a.ts\nrm -rf /"), undefined);
  assert.equal(safePath("src/a.ts\r\n"), undefined);
  assert.equal(safePath("src/\ta.ts"), undefined);
  assert.equal(safePath("src/\x1b[31ma.ts"), undefined);
  assert.equal(safePath("src/\u202ea.ts"), undefined);
  assert.equal(safePath("https://example.com/a.ts"), undefined);
  assert.equal(safePath(null), undefined);
});

test("collectSafePaths filters unsafe entries and deduplicates while preserving order", () => {
  assert.deepEqual(
    collectSafePaths([
      " src/a.ts ",
      null,
      "https://example.com/x",
      "src/b.ts",
      "src/a.ts",
      "bad\npath",
      "src/c.ts",
    ]),
    ["src/a.ts", "src/b.ts", "src/c.ts"],
  );
  assert.deepEqual(collectSafePaths([]), []);
});

test("shortenPath strips workdir prefix first, then home prefix, without matching sibling dirs", () => {
  const workdir = "/Users/jesse/Developer/rex-pack";
  const home = "/Users/jesse";

  assert.equal(shortenPath("/Users/jesse/Developer/rex-pack/src/host/render.ts", workdir, home), "src/host/render.ts");
  assert.equal(shortenPath("/Users/jesse/Developer/rex-pack", workdir, home), ".");
  assert.equal(shortenPath("/Users/jesse/Developer/rex-pack/", `${workdir}/`, `${home}/`), ".");
  assert.equal(shortenPath("/Users/jesse/Developer/rex-pack-other/a.ts", workdir, home), "~/Developer/rex-pack-other/a.ts");
  assert.equal(shortenPath("/Users/jesse", workdir, home), "~");
  assert.equal(shortenPath("/etc/hosts", workdir, home), "/etc/hosts");
  assert.equal(shortenPath("src/host/render.ts", workdir, home), "src/host/render.ts");
  assert.equal(shortenPath("/Users/jesse/file.txt", undefined, home), "~/file.txt");
});

test("unwrapShellCommand strips one outer shell wrapper, leading cd, and env prefixes", () => {
  assert.equal(unwrapShellCommand("/bin/zsh -lc 'npm test'"), "npm test");
  assert.equal(unwrapShellCommand('/usr/bin/bash -c "pytest -q"'), "pytest -q");
  assert.equal(unwrapShellCommand("sh -euc 'cd /work && NODE_ENV=test npm test'"), "npm test");
  assert.equal(unwrapShellCommand(`bash -lc 'cd "/Users/jesse/my repo" && FOO=1 BAR="a b" cargo test'`), "cargo test");
  assert.equal(unwrapShellCommand("dash -l -c 'go test ./...'"), "go test ./...");
  assert.equal(unwrapShellCommand("FOO=bar cd /tmp && BAZ='x y' git status"), "git status");
  // Only strips a single outer wrapper, never unwraps two separate quoted args.
  assert.equal(unwrapShellCommand("/bin/sh -c 'sh -c \"npm test\"'"), 'sh -c "npm test"');
  assert.equal(unwrapShellCommand("/bin/sh -c 'echo a' 'echo b'"), "/bin/sh -c 'echo a' 'echo b'");
});

test("detectTestCommand matches only canonical allowlisted test runners", () => {
  assert.equal(detectTestCommand("npm test -- --token PRIVATE_MARKER"), "npm test");
  assert.equal(detectTestCommand("npm t"), "npm test");
  assert.equal(detectTestCommand("npm run test"), "npm test");
  assert.equal(detectTestCommand("pnpm test"), "pnpm test");
  assert.equal(detectTestCommand("yarn test"), "yarn test");
  assert.equal(detectTestCommand("bun test"), "bun test");
  assert.equal(detectTestCommand("node --test --experimental-strip-types test/a.test.ts"), "node --test");
  assert.equal(detectTestCommand("/usr/local/bin/node --experimental-strip-types --test test/a.test.ts"), "node --test");
  assert.equal(detectTestCommand("npx vitest run"), "vitest");
  assert.equal(detectTestCommand("pnpm exec jest --watchAll=false"), "jest");
  assert.equal(detectTestCommand("yarn mocha test/"), "mocha");
  assert.equal(detectTestCommand("pytest -q tests/"), "pytest");
  assert.equal(detectTestCommand("python -m pytest"), "pytest");
  assert.equal(detectTestCommand("python3 -m pytest -k secret"), "pytest");
  assert.equal(detectTestCommand("uv run pytest"), "pytest");
  assert.equal(detectTestCommand("cargo test --workspace"), "cargo test");
  assert.equal(detectTestCommand("go test ./..."), "go test");
  assert.equal(detectTestCommand("/bin/zsh -lc 'cd /work && TOKEN=PRIVATE_MARKER npm test -- --secret PRIVATE_MARKER'"), "npm test");

  // Positional script argument --test is not node --test.
  assert.equal(detectTestCommand("node script.js --test"), undefined);
  assert.equal(detectTestCommand("npm run build"), undefined);
  assert.equal(detectTestCommand("custom-runner test"), undefined);
});

test("summarizeSafeCommand enforces fixed allowlists and never leaks arguments or unknown commands", () => {
  assert.deepEqual(
    summarizeSafeCommand("npm test -- --token PRIVATE_MARKER"),
    { kind: "test", summary: "npm test" },
  );
  assert.deepEqual(summarizeSafeCommand("git status --short"), { kind: "run", summary: "git status" });
  assert.deepEqual(summarizeSafeCommand("npm run typecheck"), { kind: "run", summary: "npm run typecheck" });
  assert.deepEqual(summarizeSafeCommand("npm run PRIVATE_MARKER"), { kind: "run", summary: "npm run" });
  assert.deepEqual(summarizeSafeCommand("pnpm run lint"), { kind: "run", summary: "pnpm run lint" });
  assert.deepEqual(summarizeSafeCommand("cargo clippy --all-targets"), { kind: "run", summary: "cargo clippy" });
  assert.deepEqual(summarizeSafeCommand("rex-pack status job-123"), { kind: "run", summary: "rex-pack status" });
  assert.deepEqual(summarizeSafeCommand("eslint src/a.ts --config PRIVATE_MARKER"), { kind: "run", summary: "eslint" });
  assert.deepEqual(summarizeSafeCommand("tsc --noEmit"), { kind: "run", summary: "tsc" });

  // Unknown executables and unknown subcommands omit summary entirely.
  assert.deepEqual(summarizeSafeCommand("./custom-bin --flag PRIVATE_MARKER"), { kind: "run" });
  assert.deepEqual(summarizeSafeCommand("echo PRIVATE_MARKER"), { kind: "run" });
  assert.deepEqual(summarizeSafeCommand("git PRIVATE_MARKER"), { kind: "run" });
  assert.deepEqual(summarizeSafeCommand("docker PRIVATE_MARKER"), { kind: "run" });
  assert.deepEqual(summarizeSafeCommand(""), { kind: "run" });
});

test("safeProgressLabel accepts only fixed stage words", () => {
  assert.equal(safeProgressLabel("building"), "building");
  assert.equal(safeProgressLabel("  Testing "), "testing");
  assert.equal(safeProgressLabel("COMPILING"), "compiling");

  assert.equal(safeProgressLabel("PRIVATE_MARKER"), undefined);
  assert.equal(safeProgressLabel("running tests for secret-repo"), undefined);
  assert.equal(safeProgressLabel(""), undefined);
  assert.equal(safeProgressLabel(123), undefined);
});

test("parseTestCounts parses single-summary runners from the output tail even when completeness is unknown", () => {
  const nodeSpec = [
    "✔ alpha (1.2ms)",
    "✖ beta (2.1ms)",
    "\x1b[34mℹ tests 12\x1b[0m",
    "ℹ suites 3",
    "ℹ pass 10",
    "ℹ fail 1",
    "ℹ cancelled 0",
    "ℹ skipped 1",
    "ℹ todo 0",
    "ℹ duration_ms 142.34",
    "npm error Lifecycle script `test` failed with error",
  ].join("\n");
  assert.deepEqual(parseTestCounts(nodeSpec), { passed: 10, failed: 1, skipped: 1, total: 12 });
  assert.deepEqual(parseTestCounts(nodeSpec, { complete: false }), { passed: 10, failed: 1, skipped: 1, total: 12 });

  const nodeAscii = [
    "i tests 4",
    "i pass 3",
    "i fail 1",
    "i skipped 0",
  ].join("\n");
  assert.deepEqual(parseTestCounts(nodeAscii), { passed: 3, failed: 1, skipped: 0, total: 4 });

  const nodeTap = [
    "TAP version 13",
    "ok 1 - one",
    "not ok 2 - two",
    "1..2",
    "# tests 2",
    "# suites 0",
    "# pass 1",
    "# fail 1",
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
    "# duration_ms 18.4",
  ].join("\n");
  assert.deepEqual(parseTestCounts(nodeTap), { passed: 1, failed: 1, skipped: 0, total: 2 });

  const pytestOut = [
    "tests/test_app.py ..F.sE",
    "======== 1 failed, 3 passed, 1 skipped, 2 errors in 1.23s ========",
  ].join("\n");
  assert.deepEqual(parseTestCounts(pytestOut), { passed: 3, failed: 3, skipped: 1 });

  const pytestQuiet = "12 passed, 1 warning in 0.45s\n";
  assert.deepEqual(parseTestCounts(pytestQuiet), { passed: 12 });

  const jestOut = [
    "Test Suites: 1 failed, 2 passed, 3 total",
    "Tests:       2 failed, 1 skipped, 15 passed, 18 total",
    "Snapshots:   0 total",
    "Time:        1.234 s",
  ].join("\n");
  assert.deepEqual(parseTestCounts(jestOut), { passed: 15, failed: 2, skipped: 1, total: 18 });

  const vitestOut = [
    " Test Files  1 failed | 2 passed (3)",
    "      Tests  2 failed | 1 skipped | 15 passed (18)",
    "   Start at  21:00:00",
    "   Duration  450ms",
  ].join("\n");
  assert.deepEqual(parseTestCounts(vitestOut), { passed: 15, failed: 2, skipped: 1, total: 18 });
});

test("parseTestCounts requires complete=true for multi-suite summed runners (cargo test, go test)", () => {
  const cargoOut = [
    "running 5 tests",
    "test result: ok. 5 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.02s",
    "running 4 tests",
    "test result: FAILED. 2 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.05s",
  ].join("\n");
  assert.equal(parseTestCounts(cargoOut), undefined);
  assert.equal(parseTestCounts(cargoOut, { complete: false }), undefined);
  assert.deepEqual(parseTestCounts(cargoOut, { complete: true, runner: "cargo test" }), { passed: 7, failed: 2, skipped: 1, total: 10 });

  const goVerbose = [
    "=== RUN   TestAlpha",
    "=== RUN   TestAlpha/sub",
    "    --- PASS: TestAlpha/sub (0.00s)",
    "--- PASS: TestAlpha (0.01s)",
    "=== RUN   TestBeta",
    "--- FAIL: TestBeta (0.02s)",
    "=== RUN   TestGamma",
    "--- SKIP: TestGamma (0.00s)",
    "FAIL\texample.com/pkg/a\t0.030s",
  ].join("\n");
  assert.equal(parseTestCounts(goVerbose), undefined);
  assert.equal(parseTestCounts(goVerbose, { complete: false }), undefined);
  assert.deepEqual(parseTestCounts(goVerbose, { complete: true, runner: "go test" }), { passed: 1, failed: 1, skipped: 1, total: 3 });

  // Go package summary lines count packages, not tests — never report package counts as tests.
  const goPackages = [
    "ok  \texample.com/pkg/a\t0.123s",
    "ok  \texample.com/pkg/b\t(cached)",
    "FAIL\texample.com/pkg/c\t0.456s",
    "?   \texample.com/pkg/d\t[no test files]",
  ].join("\n");
  assert.equal(parseTestCounts(goPackages), undefined);
  assert.equal(parseTestCounts(goPackages, { complete: true }), undefined);
  assert.equal(parseTestCounts(goPackages, { complete: true, runner: "go test" }), undefined);

  assert.equal(parseTestCounts(""), undefined);
  assert.equal(parseTestCounts("plain command output in 0.5s"), undefined);
});

test("parseTestCounts dispatches by runner and requires final-summary evidence for generic scripts", () => {
  const partialCargoWithNestedTests = [
    "running 2 tests",
    "Tests: 2 passed",
    "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out",
  ].join("\n");
  assert.equal(parseTestCounts(partialCargoWithNestedTests, { complete: false, runner: "cargo test" }), undefined);
  assert.equal(parseTestCounts(partialCargoWithNestedTests, { complete: false, runner: "npm test" }), undefined);
  assert.equal(parseTestCounts(partialCargoWithNestedTests, { complete: false }), undefined);
  assert.deepEqual(
    parseTestCounts(partialCargoWithNestedTests, { complete: true, runner: "cargo test" }),
    { passed: 2, failed: 0, skipped: 0, total: 2 },
  );

  // Nested full Jest block inside a Cargo test must not be interpreted as Cargo results.
  const cargoWithNestedJest = [
    "Test Suites: 1 passed, 1 total",
    "Tests:       2 passed, 2 total",
    "Time:        0.1 s",
  ].join("\n");
  assert.equal(parseTestCounts(cargoWithNestedJest, { complete: false, runner: "cargo test" }), undefined);
  assert.equal(parseTestCounts(cargoWithNestedJest, { complete: true, runner: "cargo test" }), undefined);
  assert.equal(parseTestCounts(cargoWithNestedJest, { complete: true, runner: "pytest" }), undefined);
  assert.equal(parseTestCounts(cargoWithNestedJest, { complete: true, runner: "mocha" }), undefined);

  // Generic package scripts require an actual final summary block at the tail.
  assert.equal(parseTestCounts("Tests: 2 passed", { runner: "npm test" }), undefined);
  assert.equal(parseTestCounts("Tests: 2 passed\nstill running...", { runner: "npm test" }), undefined);
  assert.equal(
    parseTestCounts("Test Suites: 1 passed, 1 total\nTests: 2 passed, 2 total\nmore output after", { runner: "npm test" }),
    undefined,
  );
  assert.equal(parseTestCounts("2 passed in 0.1s\nmore output after", { runner: "npm test" }), undefined);
  assert.equal(parseTestCounts("ℹ pass 2", { runner: "npm test" }), undefined);
});

test("parseTestCounts and sanitizeToolOptionalFields omit out-of-range integers", () => {
  const jestOverflow = [
    "Test Suites: 1 passed, 1 total",
    "Tests:       9007199254740992 passed, 9007199254740992 total",
    "Time:        0.2 s",
  ].join("\n");
  assert.equal(parseTestCounts(jestOverflow, { runner: "jest" }), undefined);
  assert.equal(parseTestCounts(jestOverflow, { runner: "npm test" }), undefined);

  const vitestOverflow = [
    " Test Files  1 passed (1)",
    "      Tests  9007199254740992 passed (9007199254740992)",
    "   Duration  100ms",
  ].join("\n");
  assert.equal(parseTestCounts(vitestOverflow, { runner: "vitest" }), undefined);

  assert.equal(parseTestCounts("9007199254740992 passed in 0.1s", { runner: "pytest" }), undefined);
  assert.equal(
    parseTestCounts("9007199254740990 failed, 5 errors in 0.1s", { runner: "pytest" }),
    undefined,
  );

  const cargoSumOverflow = [
    "test result: ok. 9007199254740990 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out",
    "test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out",
  ].join("\n");
  assert.equal(parseTestCounts(cargoSumOverflow, { complete: true, runner: "cargo test" }), undefined);

  assert.equal(
    parseTestCounts("ℹ tests 9007199254740992\nℹ pass 1\n", { runner: "node --test" }),
    undefined,
  );

  assert.deepEqual(
    sanitizeToolOptionalFields({
      kind: "test",
      summary: "jest",
      exitCode: 9007199254740992,
      durationMs: 9007199254740992,
      lines: { added: -1, removed: 0 },
      tests: { passed: 9007199254740992 },
      progress: { current: 9007199254740992 },
    }),
    { kind: "test", summary: "jest" },
  );
});

test("countDiffLines is hunk-aware, counts +++/--- content lines, and rejects malformed diffs", () => {
  const diffWithTripleMarkers = [
    "--- a/doc.md",
    "+++ b/doc.md",
    "@@ -1,3 +1,3 @@",
    " header",
    "---- old rule",
    "-old line",
    "++++ new rule",
    "+new line",
  ].join("\n") + "\n";
  assert.deepEqual(countDiffLines(diffWithTripleMarkers), { added: 2, removed: 2 });

  const diffWithNoNewline = [
    "@@ -1 +1,2 @@",
    "-old",
    "\\ No newline at end of file",
    "+new1",
    "+new2",
    "\\ No newline at end of file",
  ].join("\n");
  assert.deepEqual(countDiffLines(diffWithNoNewline), { added: 2, removed: 1 });

  const newFileDiff = [
    "--- /dev/null",
    "+++ b/new.ts",
    "@@ -0,0 +1,2 @@",
    "+export const a = 1;",
    "+export const b = 2;",
  ].join("\n");
  assert.deepEqual(countDiffLines(newFileDiff), { added: 2, removed: 0 });

  // Missing hunks, empty input, or truncated/unbalanced hunks return undefined.
  assert.equal(countDiffLines(""), undefined);
  assert.equal(countDiffLines("--- a/f.ts\n+++ b/f.ts\n"), undefined);
  assert.equal(countDiffLines("@@ -1,3 +1,3 @@\n-old\n+new\n"), undefined);
  assert.equal(countDiffLines("@@ -1,1 +1,0 @@\n+unexpected\n"), undefined);

  // A valid first hunk followed by a truncated/malformed second hunk introducer omits the whole metric.
  assert.equal(countDiffLines("@@ -1,1 +1,1 @@\n-old\n+new\n@@ -3,2 +3\n"), undefined);
  assert.equal(countDiffLines("@@ -1,1 +1,1 @@\n-old\n+new\n@@ -3,2 +3,2\n"), undefined);
  assert.equal(countDiffLines("@@ -1,1 +1,1 @@\n-old\n+new\n@@\n"), undefined);
  assert.equal(countDiffLines("@@ -1,1 +1,1 @@\n-old\n+new\n@"), undefined);
});

test("countPatchLines counts structured hunk additions and removals including +++/--- content", () => {
  assert.deepEqual(
    countPatchLines([
      { lines: [" ctx", "+++added header", "+line", "---removed rule", "-old", "\\ No newline at end of file"] },
      { lines: ["+another"] },
    ]),
    { added: 3, removed: 2 },
  );
  assert.equal(countPatchLines([]), undefined);
});

test("isNoMatchSearchCommand confirms simple rg/grep commands and rejects listings or compound commands", () => {
  assert.equal(isNoMatchSearchCommand("rg needle src/host"), true);
  assert.equal(isNoMatchSearchCommand("/usr/bin/grep -rn 'a;b' src 2>/dev/null"), true);
  assert.equal(isNoMatchSearchCommand("/bin/zsh -lc 'cd /work && rg \"foo|bar\" src 2>&1'"), true);
  assert.equal(isNoMatchSearchCommand("LC_ALL=C egrep -q pattern src/a.ts"), true);
  assert.equal(isNoMatchSearchCommand("git grep needle src"), true);

  assert.equal(isNoMatchSearchCommand("ls /missing"), false);
  assert.equal(isNoMatchSearchCommand("find src -name missing"), false);
  assert.equal(isNoMatchSearchCommand("rg needle && helper"), false);
  assert.equal(isNoMatchSearchCommand("rg needle | head -n 5"), false);
  assert.equal(isNoMatchSearchCommand("rg needle; ls /missing"), false);
  assert.equal(isNoMatchSearchCommand('rg "$(false)" src'), false);
  assert.equal(isNoMatchSearchCommand("rg 'unclosed"), false);
  assert.equal(isNoMatchSearchCommand("git status"), false);

  assert.deepEqual(sanitizeToolOptionalFields({ kind: "search", noMatches: true }), { kind: "search", noMatches: true });
  assert.deepEqual(sanitizeToolOptionalFields({ kind: "search", noMatches: false }), { kind: "search" });
});

test("parseTestCounts rejects partial totals from generic scripts and quiet Go runs (R6)", () => {
  // Complete generic package script with passing Rust tests followed by a failing browser suite.
  const rustThenBrowserFailure = [
    "running 2 tests",
    "test a ... ok",
    "test b ... ok",
    "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s",
    "Running browser suite...",
    "Error: browser assertion failed",
  ].join("\n");
  assert.equal(parseTestCounts(rustThenBrowserFailure, { complete: true, runner: "npm test" }), undefined);
  assert.equal(parseTestCounts(rustThenBrowserFailure, { complete: true, runner: "pnpm test" }), undefined);
  assert.equal(parseTestCounts(rustThenBrowserFailure, { complete: true }), undefined);

  // Generic package script with earlier Cargo output followed by a Jest summary must not emit partial Jest-only counts.
  const rustThenJest = [
    "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out",
    "Test Suites: 1 passed, 1 total",
    "Tests:       3 passed, 3 total",
    "Time:        0.2 s",
  ].join("\n");
  assert.equal(parseTestCounts(rustThenJest, { complete: true, runner: "npm test" }), undefined);

  // Quiet Go run: one passing package (not enumerated) and one failing test record in another package.
  const quietGoMixedPackages = [
    "ok  \texample.com/pkg/a\t0.123s",
    "--- FAIL: TestBroken (0.01s)",
    "    broken_test.go:10: expected 1, got 2",
    "FAIL",
    "FAIL\texample.com/pkg/b\t0.020s",
    "FAIL",
  ].join("\n");
  assert.equal(parseTestCounts(quietGoMixedPackages, { complete: true, runner: "go test" }), undefined);
  assert.equal(parseTestCounts(quietGoMixedPackages, { complete: true }), undefined);

  // Quiet single-package Go failure emits --- FAIL without === RUN; passing tests were never enumerated.
  const quietGoSinglePackage = [
    "--- FAIL: TestBroken (0.01s)",
    "    broken_test.go:10: boom",
    "FAIL",
    "FAIL\texample.com/pkg/b\t0.020s",
  ].join("\n");
  assert.equal(parseTestCounts(quietGoSinglePackage, { complete: true, runner: "go test" }), undefined);

  // Verbose package followed by a package that failed to build must omit totals.
  const goBuildFailed = [
    "=== RUN   TestOk",
    "--- PASS: TestOk (0.00s)",
    "PASS",
    "ok  \texample.com/pkg/a\t0.010s",
    "FAIL\texample.com/pkg/b [build failed]",
  ].join("\n");
  assert.equal(parseTestCounts(goBuildFailed, { complete: true, runner: "go test" }), undefined);

  // Fully enumerated multi-package verbose Go run (with a no-test-files package) emits full counts.
  const verboseGoMultiPkg = [
    "=== RUN   TestOne",
    "--- PASS: TestOne (0.00s)",
    "PASS",
    "ok  \texample.com/pkg/a\t0.010s",
    "?   \texample.com/pkg/empty\t[no test files]",
    "=== RUN   TestTwo",
    "--- FAIL: TestTwo (0.01s)",
    "FAIL",
    "FAIL\texample.com/pkg/b\t0.020s",
  ].join("\n");
  assert.deepEqual(
    parseTestCounts(verboseGoMultiPkg, { complete: true, runner: "go test" }),
    { passed: 1, failed: 1, skipped: 0, total: 2 },
  );
});

test("parseTestCounts parses Node 26 spec reporter failure-details output while keeping strict generic checks (R12)", () => {
  const node26Failure = [
    "✖ fails (1.23ms)",
    "ℹ tests 1",
    "ℹ suites 0",
    "ℹ pass 0",
    "ℹ fail 1",
    "ℹ cancelled 0",
    "ℹ skipped 0",
    "ℹ todo 0",
    "ℹ duration_ms 12.345",
    "",
    "\x1b[31m✖ failing tests:\x1b[39m",
    "",
    "test at test/example.test.ts:4:1",
    "✖ fails (1.23ms)",
    "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
    "  1 !== 2",
    "      at TestContext.<anonymous> (file:///work/test/example.test.ts:5:10)",
  ].join("\n");
  assert.deepEqual(
    parseTestCounts(node26Failure, { runner: "node --test" }),
    { passed: 0, failed: 1, skipped: 0, total: 1 },
  );
  assert.deepEqual(
    parseTestCounts(`${node26Failure}\nnpm error Lifecycle script \`test\` failed with error\n`, { runner: "npm test" }),
    { passed: 0, failed: 1, skipped: 0, total: 1 },
  );

  // Minimal summary immediately before failing tests boundary.
  const minimalFailure = [
    "ℹ tests 1",
    "ℹ fail 1",
    "✖ failing tests:",
    "✖ boom (0.4ms)",
    "  Error: boom",
    "      at test.ts:1:1",
  ].join("\n");
  assert.deepEqual(parseTestCounts(minimalFailure, { runner: "node --test" }), { failed: 1, total: 1 });

  // Unrecognized script output after the failure-details section must be rejected for generic scripts.
  const genericWithTrailingScript = [
    minimalFailure,
    "Running second suite...",
    "Second suite failed",
  ].join("\n");
  assert.equal(parseTestCounts(genericWithTrailingScript, { runner: "npm test" }), undefined);
  assert.equal(parseTestCounts(genericWithTrailingScript), undefined);

  // Zero-failure summary followed by a failing-tests header is inconsistent and must be rejected.
  const inconsistentHeader = [
    "ℹ tests 2",
    "ℹ pass 2",
    "ℹ fail 0",
    "✖ failing tests:",
    "✖ bogus (0.1ms)",
  ].join("\n");
  assert.equal(parseTestCounts(inconsistentHeader, { runner: "node --test" }), undefined);
  assert.equal(parseTestCounts(inconsistentHeader, { runner: "npm test" }), undefined);

  // Without the failure-details boundary, trailing unrecognized output is still rejected.
  assert.equal(parseTestCounts("ℹ tests 2\nℹ pass 2\nmore output after", { runner: "node --test" }), undefined);
  assert.equal(parseTestCounts("ℹ tests 2\nℹ pass 2\nmore output after", { runner: "npm test" }), undefined);
});
