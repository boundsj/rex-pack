import assert from "node:assert/strict";
import { test } from "node:test";
import { sanitizeToolOptionalFields } from "../src/protocol/session.ts";
import {
  collectSafePaths,
  detectTestCommand,
  isNoMatchSearchCommand,
  redactedUrlOrigin,
  safePath,
  safeProgressLabel,
  summarizeSafeCommand,
  unwrapShellCommand,
} from "../src/providers/tool-summary.ts";
import { shortenPath } from "../src/ui/format.ts";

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


test("sanitizeToolOptionalFields omits out-of-range integers", () => {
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
