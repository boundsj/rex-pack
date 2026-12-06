import { sanitizeToolOptionalFields, type ToolKind, type ToolOptionalData } from "../protocol/session.ts";
import { CONTROL_CHAR_RE, UNSAFE_NAME_RE } from "../ui/format.ts";
import { asRecord, safeInt } from "./shared.ts";

export interface SafeCommandSummary {
  kind: "test" | "run";
  summary?: string;
}

const words = (text: string) => new Set(text.split(" "));
const SHELL_WRAPPER = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh\s+(?:-[a-zA-Z]+\s+)*-[a-zA-Z]*c\s+([\s\S]+)$/;
const SHELL_WORD = `(?:'[^']*'|"[^"\\\\]*(?:\\\\.[^"\\\\]*)*"|(?:\\\\.|[^\\s;&|])+)`;
const LEADING_CD = new RegExp(`^cd\\s+(?:(?:-[LP]|--)\\s+)?${SHELL_WORD}\\s*&&\\s*`);
const LEADING_ENV = /^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|(?:\\.|[^\s;&|])*)\s+/;
const NODE_VALUE_FLAGS = words(
  "-r --require --import --loader -C --conditions --env-file --env-file-if-exists --test-reporter --test-reporter-destination --test-name-pattern --test-shard",
);
const NODE_CODE_FLAGS = words("-e --eval -p --print");
const SAFE_EXECUTABLES = words(
  "git npm pnpm yarn bun npx node tsc tsx eslint prettier biome vitest jest mocha pytest python python3 uv pip cargo rustc rustfmt clippy go make cmake docker gh rg grep find ls cat head tail sed awk wc diff patch mkdir cp mv rm touch chmod tar zip unzip curl wget jq rex-pack",
);
const SAFE_RUN_SCRIPTS = words("test build typecheck lint check format fmt dev start");
const PACKAGE_RUN_TOOLS = words("npm pnpm yarn bun");
const JS_RUNNERS = words("vitest jest mocha");
const SCRIPT_VERBS = "build start typecheck lint check format fmt dev";
const SUBCOMMANDS: Record<string, string> = {
  git: "status diff log show branch checkout switch commit add rm mv restore reset stash merge rebase cherry-pick fetch pull push clone init tag rev-parse symbolic-ref ls-files grep blame worktree clean apply am bisect shortlog describe remote config submodule",
  npm: "run install i ci uninstall update audit outdated list ls pack publish version init exec cache prune rebuild link unlink view info search whoami config start stop restart build",
  pnpm: `run install i add remove rm update up exec dlx list ls audit outdated pack publish prune rebuild store init link unlink ${SCRIPT_VERBS}`,
  yarn: `run install add remove upgrade up exec dlx list info audit outdated pack publish cache init link unlink workspaces workspace ${SCRIPT_VERBS}`,
  bun: `run install i add remove rm update x init link unlink pm upgrade ${SCRIPT_VERBS}`,
  cargo:
    "build b check c run r clippy fmt doc clean bench update fetch add remove tree metadata package publish install uninstall init new fix search audit nextest",
  go: "build run vet fmt mod get install list generate doc env tool version clean work fix",
  docker:
    "build run exec ps images pull push stop start restart rm rmi logs inspect compose network volume system tag login logout version info cp create kill pause unpause stats top",
  gh: "pr issue repo run workflow release gist auth status search api browse label project cache ruleset codespace",
  "rex-pack":
    "run status wait report list ls send follow-up followup respond approve deny answer interrupt stop cleanup clean config workers help version",
};
const PROGRESS_LABELS = words(
  "reading searching editing building compiling testing linting formatting installing fetching analyzing indexing running checking verifying uploading downloading thinking",
);
const NAMED_KINDS: Record<string, string> = {
  read: "read read_file readfile view view_file open_file",
  edit: "edit edit_file editfile write write_file writefile create_file replace_in_file search_replace str_replace_editor multi_edit multiedit notebook_edit notebookedit apply_patch patch",
  run: "bash shell sh exec execute run run_command command terminal",
  search: "grep ripgrep rg glob find find_files search search_files code_search list_dir list_files ls",
  web: "web_search websearch search_web web_fetch webfetch fetch fetch_url",
  agent: "agent task subagent spawn_agent delegate",
};
const NAMED_SUMMARIES: Record<string, string> = {
  "Deleted file": "delete delete_file remove_file",
  "Moved file": "move move_file rename_file",
  URL: "web_fetch webfetch fetch fetch_url",
};
const named = (table: Record<string, string>, name: string) =>
  Object.keys(table).find((key) => table[key]!.split(" ").includes(name));

export function redactedUrlOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || CONTROL_CHAR_RE.test(value) || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    const web = url.protocol === "http:" || url.protocol === "https:";
    return web && url.hostname && url.origin !== "null" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

export function safePath(value: unknown): string | undefined {
  if (typeof value !== "string" || UNSAFE_NAME_RE.test(value)) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 || trimmed.length > 260 || trimmed.includes("://") ? undefined : trimmed;
}

export function collectSafePaths(values: ReadonlyArray<unknown>): string[] {
  return [...new Set(values.map(safePath).filter((p): p is string => p !== undefined))];
}

export function unwrapShellCommand(raw: string): string {
  let cmd = raw.trim();
  const arg = SHELL_WRAPPER.exec(cmd)?.[1]?.trim();
  const single = arg ? /^'((?:[^']|'\\'')*)'$/.exec(arg)?.[1] : undefined;
  const double = arg ? /^"((?:\\[\s\S]|[^"\\])*)"$/.exec(arg)?.[1] : undefined;
  if (typeof single === "string") cmd = single.replace(/'\\''/g, "'").trim();
  else if (typeof double === "string") cmd = double.replace(/\\(["\\$`])/g, "$1").trim();
  for (let prefix = LEADING_CD.exec(cmd) ?? LEADING_ENV.exec(cmd); prefix; ) {
    cmd = cmd.slice(prefix[0].length).trimStart();
    prefix = LEADING_CD.exec(cmd) ?? LEADING_ENV.exec(cmd);
  }
  return cmd;
}

/** The leading words of a command, and whether it chains, pipes, substitutes, or leaves a quote open. */
function lex(cmd: string, max: number): { words: string[]; compound: boolean } {
  const out: string[] = [];
  let [word, quote, redirected] = ["", "", false];
  const end = () => {
    if (word && !redirected && out.length < max) out.push(word);
    word = "";
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    const subst = c === "`" || (c === "$" && cmd[i + 1] === "(");
    const escaped = c === "\\" && i + 1 < cmd.length;
    if (quote === "'") {
      if (c === "'") quote = "";
      else word += c;
    } else if (quote) {
      if (subst) return { words: out, compound: true };
      if (escaped) word += cmd[++i];
      else if (c === '"') quote = "";
      else word += c;
    } else if (escaped) word += cmd[++i];
    else if (c === "'" || c === '"') quote = c;
    else if (c === " " || c === "\t") end();
    else if (c === "<" || c === ">") {
      end();
      redirected = true;
    } else if (c === "&" && /[<>]/.test(cmd[i - 1] ?? "") && /[0-9-]/.test(cmd[i + 1] ?? "")) continue;
    else if (subst || ";|&()\n\r".includes(c)) {
      end();
      return { words: out, compound: true };
    } else word += c;
  }
  end();
  return { words: out, compound: quote !== "" };
}

const executable = (token: string) => token.slice(token.lastIndexOf("/") + 1);
const jsRunner = (token?: string) => (token && JS_RUNNERS.has(executable(token)) ? executable(token) : undefined);

export function detectTestCommand(cmd: string): string | undefined {
  const tokens = lex(unwrapShellCommand(cmd), 10).words;
  const [first, t1, t2, t3, t4] = tokens;
  if (!first) return undefined;
  const name = executable(first);
  const test = t1 === "test" || (t1 === "run" && t2 === "test");
  const python = (t?: string) => t === "python" || t === "python3";
  switch (name) {
    case "npm":
      return test || t1 === "t" ? "npm test" : undefined;
    case "pnpm":
      return test || t1 === "t" ? "pnpm test" : t1 === "exec" ? jsRunner(t2) : undefined;
    case "yarn":
      return test ? "yarn test" : jsRunner(t1 === "exec" ? t2 : t1);
    case "bun":
      return test ? "bun test" : undefined;
    case "npx":
      return jsRunner(t1 === "-y" || t1 === "--yes" ? t2 : t1);
    case "pytest":
      return "pytest";
    case "python":
    case "python3":
      return t1 === "-m" && t2 === "pytest" ? "pytest" : undefined;
    case "uv": {
      const sub = t1 === "run" && t2 ? executable(t2) : "";
      return sub === "pytest" || (python(sub) && t3 === "-m" && t4 === "pytest") ? "pytest" : undefined;
    }
    case "cargo":
      return t1 === "test" || (t1?.startsWith("+") && t2 === "test") ? "cargo test" : undefined;
    case "go":
      return t1 === "test" ? "go test" : undefined;
    case "node":
      for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (tok === "--" || NODE_CODE_FLAGS.has(tok) || !tok.startsWith("-")) break;
        if (tok === "--test") return "node --test";
        if (NODE_VALUE_FLAGS.has(tok)) i++;
      }
      return undefined;
    default:
      return jsRunner(first);
  }
}

export function summarizeSafeCommand(raw: string): SafeCommandSummary {
  const testRunner = detectTestCommand(raw);
  if (testRunner) return { kind: "test", summary: testRunner };
  const [first, sub, script] = lex(unwrapShellCommand(raw), 4).words;
  const exe = first && executable(first);
  if (!exe || !SAFE_EXECUTABLES.has(exe)) return { kind: "run" };
  const subcommands = SUBCOMMANDS[exe] === undefined ? undefined : words(SUBCOMMANDS[exe]);
  if (!subcommands || sub === undefined || sub.startsWith("-")) return { kind: "run", summary: exe };
  if (!subcommands.has(sub)) return { kind: "run" };
  if (PACKAGE_RUN_TOOLS.has(exe) && sub === "run") {
    return { kind: "run", summary: script && SAFE_RUN_SCRIPTS.has(script) ? `${exe} run ${script}` : `${exe} run` };
  }
  return { kind: "run", summary: `${exe} ${sub}` };
}

export function safeProgressLabel(value: unknown): string | undefined {
  const label = typeof value === "string" ? value.trim().toLowerCase() : "";
  return PROGRESS_LABELS.has(label) ? label : undefined;
}

/** A plain rg/grep/git grep whose exit status 1 means no matches rather than failure. */
export function isNoMatchSearchCommand(raw: string): boolean {
  if (typeof raw !== "string") return false;
  const { words: tokens, compound } = lex(unwrapShellCommand(raw), 2);
  const exe = tokens[0] && executable(tokens[0]);
  if (!exe || compound) return false;
  return ["rg", "grep", "egrep", "fgrep"].includes(exe) || (exe === "git" && tokens[1] === "grep");
}

/** The exit code and duration a command result reports, at its top level or in its metadata. */
export function exitDetails(raw: unknown): { exitCode?: number; durationMs?: number } {
  const out = asRecord(raw);
  const meta = asRecord(out?.metadata);
  const exitCode = safeInt(out?.exitCode ?? out?.exit_code ?? meta?.exit ?? meta?.exitCode);
  const duration = [out?.durationMs, out?.duration_ms, meta?.durationMs, meta?.duration_ms].map(safeInt);
  const durationMs = duration.find((ms) => ms !== undefined && ms >= 0);
  return { ...(exitCode === undefined ? {} : { exitCode }), ...(durationMs === undefined ? {} : { durationMs }) };
}

/** Tool kind and summary from a bare tool name, such as Muse reports. */
export function namedToolMeta(tool?: string, fallbackText?: string): ToolOptionalData {
  const raw = tool ?? fallbackText;
  const name = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const kind = named(NAMED_KINDS, name) ?? (named(NAMED_SUMMARIES, name) ? "edit" : undefined);
  if (kind) return sanitizeToolOptionalFields({ kind: kind as ToolKind, summary: named(NAMED_SUMMARIES, name) });
  const [, server, rest] = /^mcp__(.+?)__(.+)$/.exec(tool ?? "") ?? [];
  const mcp = server && rest && !UNSAFE_NAME_RE.test(tool!) ? `${server}/${rest}` : undefined;
  return sanitizeToolOptionalFields({ kind: "other", summary: mcp });
}
