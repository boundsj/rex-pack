// Pure fixed-vocabulary extraction for tool metadata (no display formatting or I/O).
import { ToolLines, ToolTests } from "../protocol/session.ts";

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

export function collectSafePaths(values: ReadonlyArray<unknown>): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const p = safePath(value);
    if (p !== undefined && !seen.has(p)) {
      seen.add(p);
      result.push(p);
    }
  }
  return result;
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

const NO_MATCH_SEARCH_EXECUTABLES = new Set(["rg", "grep", "egrep", "fgrep"]);

function hasShellCompoundSyntax(cmd: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') {
        quote = null;
      } else if (ch === "`" || (ch === "$" && cmd[i + 1] === "(")) {
        return true;
      }
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (
      ch === ";" || ch === "|" || ch === "\n" || ch === "\r"
      || ch === "(" || ch === ")" || ch === "`"
      || (ch === "$" && cmd[i + 1] === "(")
    ) {
      return true;
    }
    if (ch === "&") {
      const prev = i > 0 ? cmd[i - 1] : undefined;
      const next = cmd[i + 1];
      if ((prev === ">" || prev === "<") && next !== undefined && /[0-9-]/.test(next)) continue;
      return true;
    }
  }
  return quote !== null;
}

export function isNoMatchSearchCommand(raw: string): boolean {
  if (typeof raw !== "string") return false;
  const cmd = unwrapShellCommand(raw);
  if (cmd.length === 0 || hasShellCompoundSyntax(cmd)) return false;
  const tokens = leadingTokens(cmd, 2);
  const first = tokens[0];
  if (!first) return false;
  const exe = executableName(first);
  if (NO_MATCH_SEARCH_EXECUTABLES.has(exe)) return true;
  return exe === "git" && tokens[1] === "grep";
}

function parseNonNegSafeInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const val = Number.parseInt(raw, 10);
  return Number.isSafeInteger(val) && val >= 0 ? val : undefined;
}

function buildToolTests(counts: {
  passed?: number | undefined;
  failed?: number | undefined;
  skipped?: number | undefined;
  total?: number | undefined;
}): ToolTests | undefined {
  const result: Record<string, unknown> = {};
  if (counts.passed !== undefined) result.passed = counts.passed;
  if (counts.failed !== undefined) result.failed = counts.failed;
  if (counts.skipped !== undefined) result.skipped = counts.skipped;
  if (counts.total !== undefined) result.total = counts.total;
  if (Object.keys(result).length === 0) return undefined;
  const parsed = ToolTests.safeParse(result);
  return parsed.success ? parsed.data : undefined;
}

const NODE_SPEC_LINE = /^\s*(ℹ|i)\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(\d+(?:\.\d+)?)\s*$/;
const NODE_SPEC_FAILING_HEADER = /^\s*✖\s+failing tests:\s*$/;
const NODE_SPEC_FAILURE_DETAIL_LINE = /^\s*(?:test at\s+|[✖▶]\s+)/;
const NODE_TAP_LINE = /^#\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(\d+(?:\.\d+)?)\s*$/;
const JEST_TESTS_LINE = /^\s*Tests:\s+(.+)$/;
const JEST_SIBLING_LINE = /^\s*(?:Test Suites|Snapshots|Time):\s+.+$/;
const VITEST_TESTS_LINE = /^\s*Tests\s+(.+)$/;
const VITEST_SIBLING_LINE = /^\s*(?:Test Files|Errors|Snapshots|Start at|Duration)\s+.+$/;
const PYTEST_LINE = /^\s*=*\s*(.+?)\s+in\s+(?:\d+(?:\.\d+)?s|\d+:\d+:\d+)(?:\s*\([^)]*\))?\s*=*\s*$/;
const PYTEST_ITEM = /^(\d+)\s+([a-zA-Z]+(?:\s+[a-zA-Z]+)?)$/;
const PYTEST_EXTRA_LABELS = new Set([
  "warning", "warnings",
  "xfailed", "xpassed",
  "deselected", "selected", "collected",
  "rerun", "reruns",
  "subtest", "subtests",
  "subtests passed", "subtests failed",
]);
const CARGO_RESULT_LINE = /^\s*test result:\s+(?:ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;/;
const CARGO_TAIL_LINE = /^(?:error:\s+(?:test|doctest|\d+\s+targets?)\s+failed\b|\s+`--[a-zA-Z0-9_-]+`)/;
const GO_RUN_LINE = /^=== RUN\s+(\S+)\s*$/;
const GO_VERBOSE_LINE = /^---\s+(PASS|FAIL|SKIP):\s+(\S+)/;
const GO_OK_PKG_LINE = /^ok[ ]*\t\S+/;
const GO_FAIL_PKG_LINE = /^FAIL\t\S+/;
const GO_NO_FILES_PKG_LINE = /^\?[ ]*\t\S+/;
const GO_TAIL_LINE = /^(?:ok[ ]*\t\S+|FAIL\t\S+|\?[ ]*\t\S+|PASS|FAIL|exit status \d+|---\s+(?:PASS|FAIL|SKIP):\s+\S+.*)$/;

function isTrailingPackageManagerLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return true;
  return (
    /^npm (?:error|ERR!|notice)\b/.test(trimmed)
    || /^ELIFECYCLE\b/.test(trimmed)
    || /^error Command failed\b/.test(trimmed)
    || /^info Visit https?:\/\//.test(trimmed)
    || /^error: script /.test(trimmed)
    || /^Done in \d/.test(trimmed)
    || /^Ran all test suites\b/.test(trimmed)
  );
}

function trimTrailingFooter(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0) {
    const line = lines[end - 1];
    if (line !== undefined && isTrailingPackageManagerLine(line)) end--;
    else break;
  }
  return lines.slice(0, end);
}

function findNodeSpecSummaryEnd(
  lines: string[],
  knownNodeRunner: boolean,
): { end: number; hasFailureSection: boolean } | undefined {
  const lastIdx = lines.length - 1;
  const lastLine = lines[lastIdx];
  if (lastLine !== undefined && NODE_SPEC_LINE.test(lastLine)) {
    return { end: lastIdx, hasFailureSection: false };
  }

  let boundary = -1;
  for (let i = lastIdx; i >= 0; i--) {
    const line = lines[i];
    if (line !== undefined && NODE_SPEC_FAILING_HEADER.test(line)) {
      boundary = i;
      break;
    }
  }
  if (boundary <= 0) return undefined;

  let hasDetailLine = false;
  for (let i = boundary + 1; i <= lastIdx; i++) {
    const line = lines[i];
    if (line === undefined || line.trim().length === 0) continue;
    hasDetailLine = true;
    if (!knownNodeRunner && !NODE_SPEC_FAILURE_DETAIL_LINE.test(line) && !/^\s+\S/.test(line)) {
      return undefined;
    }
  }
  if (!hasDetailLine) return undefined;

  let end = boundary - 1;
  while (end >= 0) {
    const line = lines[end];
    if (line !== undefined && line.trim().length === 0) end--;
    else break;
  }
  if (end < 0) return undefined;
  const summaryLast = lines[end];
  if (summaryLast === undefined || !NODE_SPEC_LINE.test(summaryLast)) return undefined;
  return { end, hasFailureSection: true };
}

function parseNodeSummary(
  lines: string[],
  kind: "spec" | "tap",
  knownNodeRunner = false,
): ToolTests | undefined {
  const regex = kind === "spec" ? NODE_SPEC_LINE : NODE_TAP_LINE;
  let end: number;
  let hasFailureSection = false;
  if (kind === "spec") {
    const located = findNodeSpecSummaryEnd(lines, knownNodeRunner);
    if (!located) return undefined;
    end = located.end;
    hasFailureSection = located.hasFailureSection;
  } else {
    end = lines.length - 1;
    const lastLine = lines[end];
    if (lastLine === undefined || !regex.test(lastLine)) return undefined;
  }

  let start = end;
  while (start > 0) {
    const prev = lines[start - 1];
    if (prev !== undefined && regex.test(prev)) start--;
    else break;
  }

  let total: number | undefined;
  let passed: number | undefined;
  let failed: number | undefined;
  let skipped: number | undefined;
  let cancelled: number | undefined;
  let matchedSummaryLines = 0;

  for (let i = start; i <= end; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const m = regex.exec(line);
    if (!m) continue;
    matchedSummaryLines++;
    const key = kind === "spec" ? m[2] : m[1];
    const rawVal = kind === "spec" ? m[3] : m[2];
    if (key !== "tests" && key !== "pass" && key !== "fail" && key !== "skipped" && key !== "cancelled") {
      continue;
    }
    if (!rawVal || rawVal.includes(".")) return undefined;
    const val = parseNonNegSafeInt(rawVal);
    if (val === undefined) return undefined;
    if (key === "tests") total = val;
    else if (key === "pass") passed = val;
    else if (key === "fail") failed = val;
    else if (key === "skipped") skipped = val;
    else if (key === "cancelled") cancelled = val;
  }

  if (matchedSummaryLines < 2) return undefined;
  if (total === undefined || (passed === undefined && failed === undefined && skipped === undefined)) {
    return undefined;
  }
  if (hasFailureSection && (failed ?? 0) === 0 && (cancelled ?? 0) === 0) {
    return undefined;
  }

  return buildToolTests({ passed, failed, skipped, total });
}

function parseJestVitestBody(body: string): ToolTests | undefined {
  const passedRaw = /\b(\d+)\s+passed\b/.exec(body)?.[1];
  const failedRaw = /\b(\d+)\s+failed\b/.exec(body)?.[1];
  const skippedRaw = /\b(\d+)\s+skipped\b/.exec(body)?.[1];
  const totalWordRaw = /\b(\d+)\s+total\b/.exec(body)?.[1];
  const totalParenRaw = /\((\d+)\)\s*$/.exec(body)?.[1];
  const totalRaw = totalWordRaw ?? totalParenRaw;

  const passed = parseNonNegSafeInt(passedRaw);
  const failed = parseNonNegSafeInt(failedRaw);
  const skipped = parseNonNegSafeInt(skippedRaw);
  const total = parseNonNegSafeInt(totalRaw);

  if (
    (passedRaw !== undefined && passed === undefined)
    || (failedRaw !== undefined && failed === undefined)
    || (skippedRaw !== undefined && skipped === undefined)
    || (totalRaw !== undefined && total === undefined)
  ) {
    return undefined;
  }

  if (passed === undefined && failed === undefined && skipped === undefined) {
    return undefined;
  }
  return buildToolTests({ passed, failed, skipped, total });
}

function parseTailBlockSummary(
  lines: string[],
  testsLine: RegExp,
  siblingLine: RegExp,
): ToolTests | undefined {
  let testsBody: string | undefined;
  let hasSibling = false;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line === undefined) continue;
    if (line.trim().length === 0) continue;
    const m = testsLine.exec(line);
    if (m?.[1]) {
      if (testsBody === undefined) testsBody = m[1];
      continue;
    }
    if (siblingLine.test(line)) {
      hasSibling = true;
      continue;
    }
    break;
  }

  if (testsBody === undefined || !hasSibling) return undefined;
  return parseJestVitestBody(testsBody);
}

function parseJestSummary(lines: string[]): ToolTests | undefined {
  return parseTailBlockSummary(lines, JEST_TESTS_LINE, JEST_SIBLING_LINE);
}

function parseVitestSummary(lines: string[]): ToolTests | undefined {
  return parseTailBlockSummary(lines, VITEST_TESTS_LINE, VITEST_SIBLING_LINE);
}

function parsePytest(lines: string[]): ToolTests | undefined {
  const line = lines[lines.length - 1];
  if (line === undefined) return undefined;
  const m = PYTEST_LINE.exec(line);
  const body = m?.[1];
  if (!body) return undefined;
  const parts = body.split(",").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return undefined;

  let passed: number | undefined;
  let failed: number | undefined;
  let skipped: number | undefined;

  for (const part of parts) {
    const item = PYTEST_ITEM.exec(part);
    const rawCount = item?.[1];
    const rawLabel = item?.[2];
    if (rawCount === undefined || rawLabel === undefined) return undefined;
    const count = parseNonNegSafeInt(rawCount);
    if (count === undefined) return undefined;
    const label = rawLabel.toLowerCase();
    if (label === "passed") {
      passed = (passed ?? 0) + count;
      if (!Number.isSafeInteger(passed)) return undefined;
    } else if (label === "failed" || label === "error" || label === "errors") {
      failed = (failed ?? 0) + count;
      if (!Number.isSafeInteger(failed)) return undefined;
    } else if (label === "skipped") {
      skipped = (skipped ?? 0) + count;
      if (!Number.isSafeInteger(skipped)) return undefined;
    } else if (!PYTEST_EXTRA_LABELS.has(label)) {
      return undefined;
    }
  }

  if (passed === undefined && failed === undefined && skipped === undefined) {
    return undefined;
  }
  return buildToolTests({ passed, failed, skipped });
}

function parseCargoTest(lines: string[]): { matched: boolean; counts?: ToolTests } {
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
    const p = parseNonNegSafeInt(rawPassed);
    const f = parseNonNegSafeInt(rawFailed);
    const s = parseNonNegSafeInt(rawIgnored);
    if (p === undefined || f === undefined || s === undefined) return { matched: true };
    passed += p;
    failed += f;
    skipped += s;
    if (!Number.isSafeInteger(passed) || !Number.isSafeInteger(failed) || !Number.isSafeInteger(skipped)) {
      return { matched: true };
    }
  }
  if (!matched) return { matched: false };
  const total = passed + failed + skipped;
  if (!Number.isSafeInteger(total)) return { matched: true };
  const counts = buildToolTests({ passed, failed, skipped, total });
  return counts ? { matched: true, counts } : { matched: true };
}

function parseGoTest(lines: string[]): { matched: boolean; counts?: ToolTests } {
  let sawGoMarker = false;
  let verboseMatched = false;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let testsSinceLastPkg = 0;
  const pendingTopLevel = new Map<string, number>();

  for (const line of lines) {
    const runMatch = GO_RUN_LINE.exec(line);
    if (runMatch?.[1] !== undefined) {
      sawGoMarker = true;
      const name = runMatch[1];
      if (!name.includes("/")) {
        pendingTopLevel.set(name, (pendingTopLevel.get(name) ?? 0) + 1);
      }
      continue;
    }

    const verbMatch = GO_VERBOSE_LINE.exec(line);
    if (verbMatch?.[1] !== undefined && verbMatch[2] !== undefined) {
      sawGoMarker = true;
      const outcome = verbMatch[1];
      const name = verbMatch[2];
      const pending = pendingTopLevel.get(name) ?? 0;
      if (pending <= 0) {
        return { matched: true };
      }
      if (pending === 1) pendingTopLevel.delete(name);
      else pendingTopLevel.set(name, pending - 1);
      verboseMatched = true;
      testsSinceLastPkg++;
      if (outcome === "PASS") passed++;
      else if (outcome === "FAIL") failed++;
      else if (outcome === "SKIP") skipped++;
      continue;
    }

    if (GO_OK_PKG_LINE.test(line)) {
      sawGoMarker = true;
      if (pendingTopLevel.size > 0) return { matched: true };
      if (testsSinceLastPkg === 0 && !line.includes("[no tests to run]")) {
        return { matched: true };
      }
      testsSinceLastPkg = 0;
      continue;
    }

    if (GO_FAIL_PKG_LINE.test(line)) {
      sawGoMarker = true;
      if (pendingTopLevel.size > 0) return { matched: true };
      if (line.includes("[build failed]") || line.includes("[setup failed]") || testsSinceLastPkg === 0) {
        return { matched: true };
      }
      testsSinceLastPkg = 0;
      continue;
    }

    if (GO_NO_FILES_PKG_LINE.test(line)) {
      sawGoMarker = true;
      if (pendingTopLevel.size > 0) return { matched: true };
      testsSinceLastPkg = 0;
    }
  }

  if (!verboseMatched) return { matched: sawGoMarker };
  if (pendingTopLevel.size > 0) return { matched: true };
  const total = passed + failed + skipped;
  if (!Number.isSafeInteger(total)) return { matched: true };
  const counts = buildToolTests({ passed, failed, skipped, total });
  return counts ? { matched: true, counts } : { matched: true };
}

function hasMultiSuiteOutput(lines: string[]): boolean {
  for (const line of lines) {
    if (
      CARGO_RESULT_LINE.test(line)
      || GO_RUN_LINE.test(line)
      || GO_VERBOSE_LINE.test(line)
      || GO_OK_PKG_LINE.test(line)
      || GO_FAIL_PKG_LINE.test(line)
    ) {
      return true;
    }
  }
  return false;
}

function isCargoTail(lines: string[]): boolean {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line === undefined || line.trim().length === 0) continue;
    if (CARGO_RESULT_LINE.test(line)) return true;
    if (CARGO_TAIL_LINE.test(line)) continue;
    return false;
  }
  return false;
}

function isGoTail(lines: string[]): boolean {
  const last = lines[lines.length - 1];
  return last !== undefined && GO_TAIL_LINE.test(last);
}

// Completeness rule (S5/R6): when the runner is known, dispatch only to its parser and require
// `complete === true` before interpreting multi-suite runners (cargo test, go test). For
// generic package scripts, require an attributable single-runner final summary at the tail and
// never fall back to whole-output Cargo/Go scans.
export function parseTestCounts(
  output: string,
  opts: { complete?: boolean | undefined; runner?: string | undefined } = {},
): ToolTests | undefined {
  if (typeof output !== "string" || output.length === 0) return undefined;
  const complete = opts.complete === true;
  const runner = opts.runner;
  const lines = output.replace(ANSI_ESCAPE, "").replace(/\r\n?/g, "\n").split("\n");
  const trimmed = trimTrailingFooter(lines);
  if (trimmed.length === 0) return undefined;

  switch (runner) {
    case "cargo test":
      return complete ? parseCargoTest(trimmed).counts : undefined;
    case "go test":
      return complete ? parseGoTest(trimmed).counts : undefined;
    case "node --test":
      return parseNodeSummary(trimmed, "spec", true) ?? parseNodeSummary(trimmed, "tap", true);
    case "jest":
      return parseJestSummary(trimmed);
    case "vitest":
      return parseVitestSummary(trimmed);
    case "pytest":
      return parsePytest(trimmed);
    case "mocha":
      return undefined;
    case "npm test":
    case "pnpm test":
    case "yarn test":
    case "bun test":
    case undefined:
      break;
    default:
      return undefined;
  }

  const genericScript = runner !== undefined;
  if (hasMultiSuiteOutput(trimmed)) {
    if (genericScript || !complete) return undefined;
    if (isCargoTail(trimmed)) {
      const cargo = parseCargoTest(trimmed);
      if (cargo.matched) return cargo.counts;
    }
    if (isGoTail(trimmed)) {
      const go = parseGoTest(trimmed);
      if (go.matched) return go.counts;
    }
    return undefined;
  }

  const nodeSpec = parseNodeSummary(trimmed, "spec", false);
  if (nodeSpec) return nodeSpec;

  const nodeTap = parseNodeSummary(trimmed, "tap", false);
  if (nodeTap) return nodeTap;

  const jest = parseJestSummary(trimmed);
  if (jest) return jest;

  const vitest = parseVitestSummary(trimmed);
  if (vitest) return vitest;

  const pytest = parsePytest(trimmed);
  if (pytest) return pytest;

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

    if (line.startsWith("@")) {
      const header = HUNK_HEADER.exec(line);
      if (!header) return undefined;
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
  }

  if (hunkCount === 0 || oldRem !== 0 || newRem !== 0) return undefined;
  const parsed = ToolLines.safeParse({ added, removed });
  return parsed.success ? parsed.data : undefined;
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
  const parsed = ToolLines.safeParse({ added, removed });
  return parsed.success ? parsed.data : undefined;
}
