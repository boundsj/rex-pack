// Pure fixed-vocabulary extraction for tool metadata (no display formatting or I/O).
import type { ToolLines, ToolTests } from "./session.ts";

export interface SafeCommandSummary {
  kind: "test" | "run";
  summary?: string;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const UNSAFE_PATH_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const ANSI_ESCAPE = /\x1b\[[0-9;]*[A-Za-z]/g;

const SHELL_WRAPPER = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh\s+(?:-[a-zA-Z]+\s+)*-[a-zA-Z]*c\s+([\s\S]+)$/;
const SINGLE_QUOTED = /^'((?:[^']|'\\'')*)'$/;
const DOUBLE_QUOTED = /^"((?:\\[\s\S]|[^"\\])*)"$/;
const SHELL_WORD = `(?:'[^']*'|"[^"\\\\]*(?:\\\\.[^"\\\\]*)*"|(?:\\\\.|[^\\s;&|])+)`;
const LEADING_CD = new RegExp(`^cd\\s+(?:(?:-[LP]|--)\\s+)?${SHELL_WORD}\\s*&&\\s*`);
const LEADING_ENV = /^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|(?:\\.|[^\s;&|])*)\s+/;

const NODE_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "-C",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-name-pattern",
  "--test-shard",
]);

const NODE_CODE_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);

const SAFE_EXECUTABLES = new Set([
  "git", "npm", "pnpm", "yarn", "bun", "npx", "node", "tsc", "tsx",
  "eslint", "prettier", "biome", "vitest", "jest", "mocha", "pytest",
  "python", "python3", "uv", "pip", "cargo", "rustc", "rustfmt", "clippy",
  "go", "make", "cmake", "docker", "gh", "rg", "grep", "find", "ls",
  "cat", "head", "tail", "sed", "awk", "wc", "diff", "patch", "mkdir",
  "cp", "mv", "rm", "touch", "chmod", "tar", "zip", "unzip", "curl",
  "wget", "jq", "rex-pack",
]);

const SAFE_RUN_SCRIPTS = new Set([
  "test", "build", "typecheck", "lint", "check", "format", "fmt", "dev", "start",
]);

const PACKAGE_RUN_TOOLS = new Set(["npm", "pnpm", "yarn", "bun"]);

const SUBCOMMAND_ALLOWLISTS = new Map<string, ReadonlySet<string>>([
  ["git", new Set([
    "status", "diff", "log", "show", "branch", "checkout", "switch", "commit",
    "add", "rm", "mv", "restore", "reset", "stash", "merge", "rebase",
    "cherry-pick", "fetch", "pull", "push", "clone", "init", "tag", "rev-parse",
    "symbolic-ref", "ls-files", "grep", "blame", "worktree", "clean", "apply",
    "am", "bisect", "shortlog", "describe", "remote", "config", "submodule",
  ])],
  ["npm", new Set([
    "run", "install", "i", "ci", "uninstall", "update", "audit", "outdated",
    "list", "ls", "pack", "publish", "version", "init", "exec", "cache",
    "prune", "rebuild", "link", "unlink", "view", "info", "search", "whoami",
    "config", "start", "stop", "restart", "build",
  ])],
  ["pnpm", new Set([
    "run", "install", "i", "add", "remove", "rm", "update", "up", "exec", "dlx",
    "list", "ls", "audit", "outdated", "pack", "publish", "prune", "rebuild",
    "store", "init", "link", "unlink", "build", "start", "typecheck", "lint",
    "check", "format", "fmt", "dev",
  ])],
  ["yarn", new Set([
    "run", "install", "add", "remove", "upgrade", "up", "exec", "dlx", "list",
    "info", "audit", "outdated", "pack", "publish", "cache", "init", "link",
    "unlink", "workspaces", "workspace", "build", "start", "typecheck", "lint",
    "check", "format", "fmt", "dev",
  ])],
  ["bun", new Set([
    "run", "install", "i", "add", "remove", "rm", "update", "x", "build",
    "init", "link", "unlink", "pm", "upgrade", "typecheck", "lint", "check",
    "format", "fmt", "dev", "start",
  ])],
  ["cargo", new Set([
    "build", "b", "check", "c", "run", "r", "clippy", "fmt", "doc", "clean",
    "bench", "update", "fetch", "add", "remove", "tree", "metadata", "package",
    "publish", "install", "uninstall", "init", "new", "fix", "search", "audit",
    "nextest",
  ])],
  ["go", new Set([
    "build", "run", "vet", "fmt", "mod", "get", "install", "list", "generate",
    "doc", "env", "tool", "version", "clean", "work", "fix",
  ])],
  ["docker", new Set([
    "build", "run", "exec", "ps", "images", "pull", "push", "stop", "start",
    "restart", "rm", "rmi", "logs", "inspect", "compose", "network", "volume",
    "system", "tag", "login", "logout", "version", "info", "cp", "create",
    "kill", "pause", "unpause", "stats", "top",
  ])],
  ["gh", new Set([
    "pr", "issue", "repo", "run", "workflow", "release", "gist", "auth",
    "status", "search", "api", "browse", "label", "project", "cache",
    "ruleset", "codespace",
  ])],
  ["rex-pack", new Set([
    "run", "status", "wait", "report", "list", "ls", "send", "follow-up",
    "followup", "respond", "approve", "deny", "answer", "interrupt", "stop",
    "cleanup", "clean", "config", "workers", "help", "version",
  ])],
]);

const SAFE_PROGRESS_LABELS = new Set([
  "reading", "searching", "editing", "building", "compiling", "testing",
  "linting", "formatting", "installing", "fetching", "analyzing", "indexing",
  "running", "checking", "verifying", "uploading", "downloading", "thinking",
]);

export function redactedUrlOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || CONTROL_CHARS.test(value)) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (!url.hostname || url.origin === "null") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

export function safePath(value: unknown): string | undefined {
  if (typeof value !== "string" || UNSAFE_PATH_CHARS.test(value)) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 260) return undefined;
  if (trimmed.includes("://")) return undefined;
  return trimmed;
}

function stripTrailingSlashes(dir: string): string {
  return dir === "/" ? "/" : dir.replace(/\/+$/, "");
}

export function shortenPath(path: string, workdir?: string, home?: string): string {
  if (workdir) {
    const wd = stripTrailingSlashes(workdir);
    if (wd.length > 1) {
      if (path === wd) return ".";
      if (path.startsWith(`${wd}/`)) {
        const rest = path.slice(wd.length + 1);
        return rest.length > 0 ? rest : ".";
      }
    } else if (wd === "/" && path === "/") {
      return ".";
    }
  }
  if (home) {
    const hm = stripTrailingSlashes(home);
    if (hm.length > 1) {
      if (path === hm) return "~";
      if (path.startsWith(`${hm}/`)) return `~${path.slice(hm.length)}`;
    }
  }
  return path;
}

export function unwrapShellCommand(raw: string): string {
  let cmd = raw.trim();
  const wrapper = SHELL_WRAPPER.exec(cmd);
  const wrappedArg = wrapper?.[1];
  if (wrappedArg !== undefined) {
    const arg = wrappedArg.trim();
    const single = SINGLE_QUOTED.exec(arg);
    const singleInner = single?.[1];
    if (singleInner !== undefined) {
      cmd = singleInner.replace(/'\\''/g, "'").trim();
    } else {
      const double = DOUBLE_QUOTED.exec(arg);
      const doubleInner = double?.[1];
      if (doubleInner !== undefined) {
        cmd = doubleInner.replace(/\\(["\\$`])/g, "$1").trim();
      }
    }
  }

  for (;;) {
    const cd = LEADING_CD.exec(cmd);
    if (cd) {
      cmd = cmd.slice(cd[0].length).trimStart();
      continue;
    }
    const env = LEADING_ENV.exec(cmd);
    if (env) {
      cmd = cmd.slice(env[0].length).trimStart();
      continue;
    }
    break;
  }
  return cmd;
}

function leadingTokens(cmd: string, maxTokens = 8): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = cmd.length;
  while (i < n && tokens.length < maxTokens) {
    while (i < n && (cmd[i] === " " || cmd[i] === "\t")) i++;
    if (i >= n) break;
    const ch = cmd[i];
    if (
      ch === "\n" || ch === "\r" || ch === ";" || ch === "|" ||
      ch === "&" || ch === "<" || ch === ">" || ch === "(" ||
      ch === ")" || ch === "`" || (ch === "$" && cmd[i + 1] === "(")
    ) {
      break;
    }

    let token = "";
    while (i < n) {
      const c = cmd[i];
      if (
        c === undefined || c === " " || c === "\t" || c === "\n" || c === "\r" ||
        c === ";" || c === "|" || c === "&" || c === "<" || c === ">" ||
        c === "(" || c === ")"
      ) {
        break;
      }
      if (c === "'") {
        i++;
        while (i < n && cmd[i] !== "'") {
          token += cmd.charAt(i);
          i++;
        }
        if (i < n && cmd[i] === "'") i++;
      } else if (c === '"') {
        i++;
        while (i < n && cmd[i] !== '"') {
          if (cmd[i] === "\\" && i + 1 < n) {
            i++;
            token += cmd.charAt(i);
          } else {
            token += cmd.charAt(i);
          }
          i++;
        }
        if (i < n && cmd[i] === '"') i++;
      } else if (c === "\\" && i + 1 < n) {
        i++;
        token += cmd.charAt(i);
        i++;
      } else {
        token += c;
        i++;
      }
    }
    if (token.length > 0) tokens.push(token);
  }
  return tokens;
}

function executableName(token: string): string {
  const slash = token.lastIndexOf("/");
  return slash >= 0 ? token.slice(slash + 1) : token;
}

function canonicalJsRunner(token: string | undefined): "vitest" | "jest" | "mocha" | undefined {
  if (!token) return undefined;
  const name = executableName(token);
  if (name === "vitest" || name === "jest" || name === "mocha") return name;
  return undefined;
}

export function detectTestCommand(cmd: string): string | undefined {
  const tokens = leadingTokens(unwrapShellCommand(cmd), 10);
  const first = tokens[0];
  if (!first) return undefined;
  const exe = executableName(first);
  const t1 = tokens[1];
  const t2 = tokens[2];
  const t3 = tokens[3];
  const t4 = tokens[4];

  if (exe === "npm") {
    if (t1 === "test" || t1 === "t" || (t1 === "run" && t2 === "test")) return "npm test";
    return undefined;
  }
  if (exe === "pnpm") {
    if (t1 === "test" || t1 === "t" || (t1 === "run" && t2 === "test")) return "pnpm test";
    if (t1 === "exec") return canonicalJsRunner(t2);
    return undefined;
  }
  if (exe === "yarn") {
    if (t1 === "test" || (t1 === "run" && t2 === "test")) return "yarn test";
    if (t1 === "exec") return canonicalJsRunner(t2);
    return canonicalJsRunner(t1);
  }
  if (exe === "bun") {
    if (t1 === "test" || (t1 === "run" && t2 === "test")) return "bun test";
    return undefined;
  }
  if (exe === "npx") {
    const target = t1 === "-y" || t1 === "--yes" ? t2 : t1;
    return canonicalJsRunner(target);
  }
  if (exe === "vitest" || exe === "jest" || exe === "mocha") return exe;
  if (exe === "node") {
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok || tok === "--" || NODE_CODE_FLAGS.has(tok) || !tok.startsWith("-")) break;
      if (tok === "--test") return "node --test";
      if (NODE_VALUE_FLAGS.has(tok)) i++;
    }
    return undefined;
  }
  if (exe === "pytest") return "pytest";
  if ((exe === "python" || exe === "python3") && t1 === "-m" && t2 === "pytest") return "pytest";
  if (exe === "uv" && t1 === "run") {
    if (t2 && executableName(t2) === "pytest") return "pytest";
    const subExe = t2 ? executableName(t2) : "";
    if ((subExe === "python" || subExe === "python3") && t3 === "-m" && t4 === "pytest") return "pytest";
    return undefined;
  }
  if (exe === "cargo" && (t1 === "test" || (t1?.startsWith("+") && t2 === "test"))) return "cargo test";
  if (exe === "go" && t1 === "test") return "go test";
  return undefined;
}

export function summarizeSafeCommand(raw: string): SafeCommandSummary {
  const testRunner = detectTestCommand(raw);
  if (testRunner) return { kind: "test", summary: testRunner };

  const tokens = leadingTokens(unwrapShellCommand(raw), 4);
  const first = tokens[0];
  if (!first) return { kind: "run" };
  const exe = executableName(first);
  if (!SAFE_EXECUTABLES.has(exe)) return { kind: "run" };

  const subcommands = SUBCOMMAND_ALLOWLISTS.get(exe);
  if (!subcommands) return { kind: "run", summary: exe };

  const sub = tokens[1];
  if (sub === undefined || sub.startsWith("-")) return { kind: "run", summary: exe };
  if (!subcommands.has(sub)) return { kind: "run" };

  if (PACKAGE_RUN_TOOLS.has(exe) && sub === "run") {
    const script = tokens[2];
    if (script !== undefined && SAFE_RUN_SCRIPTS.has(script)) {
      return { kind: "run", summary: `${exe} run ${script}` };
    }
    return { kind: "run", summary: `${exe} run` };
  }
  return { kind: "run", summary: `${exe} ${sub}` };
}

export function safeProgressLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return SAFE_PROGRESS_LABELS.has(normalized) ? normalized : undefined;
}

function buildToolTests(counts: {
  passed?: number | undefined;
  failed?: number | undefined;
  skipped?: number | undefined;
  total?: number | undefined;
}): ToolTests | undefined {
  const result: ToolTests = {};
  if (counts.passed !== undefined) result.passed = counts.passed;
  if (counts.failed !== undefined) result.failed = counts.failed;
  if (counts.skipped !== undefined) result.skipped = counts.skipped;
  if (counts.total !== undefined) result.total = counts.total;
  return Object.keys(result).length > 0 ? result : undefined;
}

const NODE_SPEC_LINE = /^\s*(ℹ|i)\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(\d+(?:\.\d+)?)\s*$/;
const NODE_TAP_LINE = /^#\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(\d+(?:\.\d+)?)\s*$/;
const JEST_VITEST_LINE = /^\s*Tests:?\s+(.+)$/;
const PYTEST_LINE = /^\s*=*\s*(.+?)\s+in\s+(?:\d+(?:\.\d+)?s|\d+:\d+:\d+)(?:\s*\([^)]*\))?\s*=*\s*$/;
const PYTEST_ITEM = /^(\d+)\s+([a-zA-Z]+(?:\s+[a-zA-Z]+)?)$/;
const CARGO_RESULT_LINE = /^\s*test result:\s+(?:ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;/;
const GO_VERBOSE_LINE = /^---\s+(PASS|FAIL|SKIP):\s+\S+/;
const GO_PACKAGE_LINE = /^(ok|FAIL)\s+\S+\s+(?:\d+(?:\.\d+)?s|\(cached\))(?:\s|$)/;

function parseNodeSummary(lines: string[], kind: "spec" | "tap"): ToolTests | undefined {
  const regex = kind === "spec" ? NODE_SPEC_LINE : NODE_TAP_LINE;
  let end = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line !== undefined && regex.test(line)) {
      end = i;
      break;
    }
  }
  if (end < 0) return undefined;

  let start = end;
  while (start > 0) {
    const prev = lines[start - 1];
    if (prev !== undefined && regex.test(prev)) start--;
    else break;
  }

  let usedUnicode = false;
  let total: number | undefined;
  let passed: number | undefined;
  let failed: number | undefined;
  let skipped: number | undefined;
  let matchedSummaryLines = 0;

  for (let i = start; i <= end; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const m = regex.exec(line);
    if (!m) continue;
    matchedSummaryLines++;
    const key = kind === "spec" ? m[2] : m[1];
    const rawVal = kind === "spec" ? m[3] : m[2];
    if (kind === "spec" && m[1] === "ℹ") usedUnicode = true;
    if (!key || !rawVal || rawVal.includes(".")) continue;
    const val = Number.parseInt(rawVal, 10);
    if (!Number.isSafeInteger(val) || val < 0) continue;
    if (key === "tests") total = val;
    else if (key === "pass") passed = val;
    else if (key === "fail") failed = val;
    else if (key === "skipped") skipped = val;
  }

  if (kind === "spec" && !usedUnicode) {
    if (total === undefined || (passed === undefined && failed === undefined && skipped === undefined)) {
      return undefined;
    }
  }
  if (kind === "tap" && matchedSummaryLines < 2) return undefined;

  return buildToolTests({ passed, failed, skipped, total });
}

function parseJestVitest(lines: string[]): ToolTests | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line === undefined) continue;
    const m = JEST_VITEST_LINE.exec(line);
    const body = m?.[1];
    if (!body) continue;
    const passedRaw = /\b(\d+)\s+passed\b/.exec(body)?.[1];
    const failedRaw = /\b(\d+)\s+failed\b/.exec(body)?.[1];
    const skippedRaw = /\b(\d+)\s+skipped\b/.exec(body)?.[1];
    const totalWordRaw = /\b(\d+)\s+total\b/.exec(body)?.[1];
    const totalParenRaw = /\((\d+)\)\s*$/.exec(body)?.[1];

    const passed = passedRaw !== undefined ? Number.parseInt(passedRaw, 10) : undefined;
    const failed = failedRaw !== undefined ? Number.parseInt(failedRaw, 10) : undefined;
    const skipped = skippedRaw !== undefined ? Number.parseInt(skippedRaw, 10) : undefined;
    const totalRaw = totalWordRaw ?? totalParenRaw;
    const total = totalRaw !== undefined ? Number.parseInt(totalRaw, 10) : undefined;

    if (passed !== undefined || failed !== undefined || skipped !== undefined) {
      return buildToolTests({ passed, failed, skipped, total });
    }
  }
  return undefined;
}

function parsePytest(lines: string[]): ToolTests | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line === undefined) continue;
    const m = PYTEST_LINE.exec(line);
    const body = m?.[1];
    if (!body) continue;
    const parts = body.split(",").map((part) => part.trim()).filter(Boolean);
    if (parts.length === 0) continue;

    let valid = true;
    let passed: number | undefined;
    let failed: number | undefined;
    let skipped: number | undefined;

    for (const part of parts) {
      const item = PYTEST_ITEM.exec(part);
      const rawCount = item?.[1];
      const rawLabel = item?.[2];
      if (rawCount === undefined || rawLabel === undefined) {
        valid = false;
        break;
      }
      const count = Number.parseInt(rawCount, 10);
      const label = rawLabel.toLowerCase();
      if (label === "passed") passed = (passed ?? 0) + count;
      else if (label === "failed" || label === "error" || label === "errors") failed = (failed ?? 0) + count;
      else if (label === "skipped") skipped = (skipped ?? 0) + count;
    }

    if (valid && (passed !== undefined || failed !== undefined || skipped !== undefined)) {
      return buildToolTests({ passed, failed, skipped });
    }
  }
  return undefined;
}

function parseCargoTest(lines: string[], complete: boolean): { matched: boolean; counts?: ToolTests } {
  let matched = false;
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  for (const line of lines) {
    const m = CARGO_RESULT_LINE.exec(line);
    const rawPassed = m?.[1];
    const rawFailed = m?.[2];
    const rawIgnored = m?.[3];
    if (rawPassed === undefined || rawFailed === undefined || rawIgnored === undefined) continue;
    matched = true;
    if (!complete) return { matched: true };
    passed += Number.parseInt(rawPassed, 10);
    failed += Number.parseInt(rawFailed, 10);
    skipped += Number.parseInt(rawIgnored, 10);
  }
  if (!matched) return { matched: false };
  return { matched: true, counts: { passed, failed, skipped, total: passed + failed + skipped } };
}

function parseGoTest(lines: string[], complete: boolean): { matched: boolean; counts?: ToolTests } {
  let verboseMatched = false;
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  for (const line of lines) {
    const outcome = GO_VERBOSE_LINE.exec(line)?.[1];
    if (outcome === undefined) continue;
    verboseMatched = true;
    if (!complete) return { matched: true };
    if (outcome === "PASS") passed++;
    else if (outcome === "FAIL") failed++;
    else if (outcome === "SKIP") skipped++;
  }
  if (verboseMatched) {
    return { matched: true, counts: { passed, failed, skipped, total: passed + failed + skipped } };
  }

  let pkgMatched = false;
  let pkgPassed = 0;
  let pkgFailed = 0;
  for (const line of lines) {
    const outcome = GO_PACKAGE_LINE.exec(line)?.[1];
    if (outcome === undefined) continue;
    pkgMatched = true;
    if (!complete) return { matched: true };
    if (outcome === "ok") pkgPassed++;
    else if (outcome === "FAIL") pkgFailed++;
  }
  if (pkgMatched) {
    return { matched: true, counts: { passed: pkgPassed, failed: pkgFailed, total: pkgPassed + pkgFailed } };
  }
  return { matched: false };
}

// Completeness rule (S5): runners that print a single final summary covering the entire run
// (node --test spec/TAP, vitest, jest, pytest) are parsed from the output tail even when
// completeness is unknown (`complete` omitted/false). Runners whose totals must be summed
// across several per-suite or per-package summaries (cargo test, go test) require
// `complete === true` so truncated output cannot report false partial totals.
export function parseTestCounts(output: string, opts: { complete?: boolean } = {}): ToolTests | undefined {
  if (typeof output !== "string" || output.length === 0) return undefined;
  const complete = opts.complete === true;
  const lines = output.replace(ANSI_ESCAPE, "").replace(/\r\n?/g, "\n").split("\n");

  const nodeSpec = parseNodeSummary(lines, "spec");
  if (nodeSpec) return nodeSpec;

  const nodeTap = parseNodeSummary(lines, "tap");
  if (nodeTap) return nodeTap;

  const jestVitest = parseJestVitest(lines);
  if (jestVitest) return jestVitest;

  const pytest = parsePytest(lines);
  if (pytest) return pytest;

  const cargo = parseCargoTest(lines, complete);
  if (cargo.matched) return cargo.counts;

  const go = parseGoTest(lines, complete);
  if (go.matched) return go.counts;

  return undefined;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function countDiffLines(diff: string): ToolLines | undefined {
  if (typeof diff !== "string" || diff.length === 0) return undefined;
  const normalized = diff.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (normalized.endsWith("\n")) lines.pop();

  let hunkCount = 0;
  let oldRem = 0;
  let newRem = 0;
  let added = 0;
  let removed = 0;

  for (const line of lines) {
    if (oldRem > 0 || newRem > 0) {
      if (line.startsWith("\\")) continue;
      if (line.startsWith("+")) {
        if (newRem === 0) return undefined;
        newRem--;
        added++;
      } else if (line.startsWith("-")) {
        if (oldRem === 0) return undefined;
        oldRem--;
        removed++;
      } else if (line.startsWith(" ") || line === "") {
        if (oldRem === 0 || newRem === 0) return undefined;
        oldRem--;
        newRem--;
      } else {
        return undefined;
      }
      continue;
    }

    const header = HUNK_HEADER.exec(line);
    if (!header) continue;
    const rawOldCount = header[2];
    const rawNewCount = header[4];
    const oldCount = rawOldCount !== undefined ? Number.parseInt(rawOldCount, 10) : 1;
    const newCount = rawNewCount !== undefined ? Number.parseInt(rawNewCount, 10) : 1;
    if (!Number.isSafeInteger(oldCount) || !Number.isSafeInteger(newCount) || oldCount < 0 || newCount < 0) {
      return undefined;
    }
    hunkCount++;
    oldRem = oldCount;
    newRem = newCount;
  }

  if (hunkCount === 0 || oldRem !== 0 || newRem !== 0) return undefined;
  return { added, removed };
}

export function countPatchLines(hunks: ReadonlyArray<{ lines: ReadonlyArray<string> }>): ToolLines | undefined {
  if (!Array.isArray(hunks) || hunks.length === 0) return undefined;
  let added = 0;
  let removed = 0;
  for (const hunk of hunks) {
    if (!hunk || !Array.isArray(hunk.lines)) return undefined;
    for (const line of hunk.lines) {
      if (typeof line !== "string") return undefined;
      if (line.startsWith("+")) added++;
      else if (line.startsWith("-")) removed++;
    }
  }
  return { added, removed };
}
