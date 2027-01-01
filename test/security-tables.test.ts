// Exhaustive input/output tables for the pure redaction, HTTP MCP auth, and terminal-formatting primitives.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  bearerMatches,
  formatHttpUrl,
  hostAndOriginAllowed,
  hostHeaderName,
  isLoopbackHost,
  normalizeHttpPath,
  tokenDigest,
} from "../src/mcp/auth.ts";
import { PROVIDER_IDS, type ProviderId } from "../src/protocol/common.ts";
import { OVERDUE_RESET_CAP_MS, parseResetTime, validateResetWindow } from "../src/providers/reset-time.ts";
import {
  isCredentialName,
  maskArgs,
  maskArgText,
  redactMarkdownSecrets,
  redactSecrets,
  safeLabel,
  sanitizeConfigText,
  sanitizeText,
} from "../src/secrets.ts";
import { hasProjectHooks, recordsFolderTrust } from "../src/trust.ts";
import {
  detectRenderOptions,
  displayWidth,
  encodeGrantText,
  truncateWidth,
  wrapWidth,
  wrapWidthLossless,
  wrapWidthWithFirstLine,
} from "../src/ui/format.ts";
import { resolveWorker } from "../src/workers.ts";

const ESC = "\x1b";

function table<I, O>(name: string, fn: (input: I) => O, rows: ReadonlyArray<readonly [I, O]>): void {
  test(name, () => {
    for (const [input, expected] of rows) assert.deepEqual(fn(input), expected, JSON.stringify(input));
  });
}

const codexPane = ({ approvals, args }: { approvals: "auto" | "ask"; args: string[] }) => {
  const w = resolveWorker("codex", { workers: { codex: { approvals, args } } });
  return [w.transport, ...w.args("/job")];
};
const paneBase = ["pane", "-s", "workspace-write"];
const autoReviewer = ["-c", 'approvals_reviewer="auto_review"'];
const networkOverride = ["-c", "sandbox_workspace_write.network_access=false"];
table("codex pane approvals keep workspace-write and on-request, and honor explicit settings", codexPane, [
  [
    { approvals: "auto", args: networkOverride },
    [...paneBase, "-a", "on-request", ...autoReviewer, "--add-dir", "/job", ...networkOverride],
  ],
  [
    { approvals: "ask", args: networkOverride },
    [...paneBase, "-a", "on-request", "-c", 'approvals_reviewer="user"', "--add-dir", "/job", ...networkOverride],
  ],
  [{ approvals: "auto", args: ["-a", "never"] }, [...paneBase, "--add-dir", "/job", "-a", "never"]],
  [
    { approvals: "auto", args: ["-c", 'approvals_reviewer="user"'] },
    [...paneBase, "-a", "on-request", "--add-dir", "/job", "-c", 'approvals_reviewer="user"'],
  ],
  [
    { approvals: "auto", args: ["--approve-for-me"] },
    [...paneBase, "-a", "on-request", "--add-dir", "/job", "--approve-for-me"],
  ],
]);

test("ask rejects native approval overrides during worker resolution, including variants and aliases", () => {
  const conflicts = {
    codex: [
      ["--approve-for-me"],
      ["--yolo"],
      ["--full-auto"],
      ["--dangerously-bypass-approvals-and-sandbox"],
      ["-s", "danger-full-access"],
      ["--config", 'sandbox_mode="danger-full-access"'],
      ["-a", "never"],
      ["-anever"],
      ["--ask-for-approval=never"],
      ["-c", 'approvals_reviewer = "auto_review"'],
      ["-capproval_policy=never"],
      ["--config=approvals_reviewer=auto_review"],
      ["--config", "approval_policy=never"],
      ["-c", "approvals_reviewer=user", "-c=approvals_reviewer=auto_review"],
    ],
    "claude-code": [
      ["--permission-mode", "auto"],
      ["--permission-mode=bypassPermissions"],
      ["--permission-mode", "manual", "--permission-mode=auto"],
      ["--dangerously-skip-permissions"],
      ["--allowedTools", "Bash"],
      ["--allowed-tools=Edit"],
      ["--settings", "settings.json"],
    ],
    neon: [
      ["--mode", "auto"],
      ["--mode=accept-edits"],
      ["-mode=auto"],
      ["--dangerously-skip-permissions"],
      ["--settings={}"],
    ],
  };
  for (const [use, cases] of Object.entries(conflicts)) {
    for (const args of cases) {
      const config = { workers: { custom: { use, args, approvals: "auto" as const } } };
      assert.throws(
        () => resolveWorker("custom", config, undefined, undefined, "ask"),
        /approvals ask/,
        args.join(" "),
      );
      assert.deepEqual(resolveWorker("custom", config).args("/job").slice(-args.length), args);
    }
  }
});

test("saved ask also checks the model flag and refuses pinned agy ACP even with extra args", () => {
  for (const [use, modelFlag] of [
    ["codex", "-a"],
    ["claude", "--permission-mode"],
    ["agy", "--mode"],
  ] as const) {
    const custom = { use, modelFlag, transport: "pane" as const, approvals: "ask" as const };
    assert.throws(() => resolveWorker("custom", { workers: { custom } }, "auto"), /approvals ask/);
  }
  const agy = { transport: "structured" as const, args: ["--sandbox"] };
  assert.throws(
    () => resolveWorker("agy", { workers: { agy } }, undefined, undefined, "ask"),
    /ask-first approvals over ACP/,
  );
});

test("ask pins manual pane modes, keeps benign options and leaves positional arguments alone", () => {
  const args = ["--verbose", "--", "--permission-mode=auto"];
  const claude = resolveWorker("claude", { workers: { claude: { args } } }, undefined, undefined, "ask");
  assert.deepEqual(claude.args("/job"), ["--permission-mode", "manual", "--add-dir", "/job", ...args]);
  const manual = { workers: { claude: { args: ["--permission-mode=manual"], approvals: "ask" as const } } };
  assert.deepEqual(resolveWorker("claude", manual).args("/job"), ["--add-dir", "/job", "--permission-mode=manual"]);
  const auto = resolveWorker("claude", { workers: { claude: { args: ["--verbose"] } } });
  assert.deepEqual(auto.args("/job"), ["--permission-mode", "auto", "--add-dir", "/job", "--verbose"]);
  const agy = resolveWorker("agy", { workers: { agy: { args: ["--sandbox"] } } }, undefined, undefined, "ask");
  assert.deepEqual(agy.args("/job"), ["--add-dir", "/job", "--sandbox"]);
  for (const args of [
    ["-a", "untrusted"],
    ["-c", 'approval_policy="untrusted"'],
  ]) {
    assert.deepEqual(codexPane({ approvals: "ask", args }), [
      ...paneBase,
      "-c",
      'approvals_reviewer="user"',
      "--add-dir",
      "/job",
      ...args,
    ]);
  }
  const saved = ["-aon-request", "--config=approvals_reviewer=user", "--", "--approve-for-me"];
  assert.deepEqual(codexPane({ approvals: "ask", args: saved }), [...paneBase, "--add-dir", "/job", ...saved]);
});

table("isCredentialName judges flag and variable names by their last word", isCredentialName, [
  ["--token", true],
  ["--api-key", true],
  ["--client-secret", true],
  ["--private-key", true],
  ["--accesstoken", true],
  ["--password", true],
  ["--auth", true],
  ["--pat", true],
  ["key", true],
  ["GITHUB_TOKEN", true],
  ["OPENAI_API_KEY", true],
  ["AWS_SECRET_ACCESS_KEY", true],
  ["apiSecret", true],
  ["--max-tokens", false],
  ["--maxTokens", false],
  ["--author", false],
  ["--auth-mode", false],
  ["--keyboard", false],
  ["--token-limit", false],
  ["--monkey", false],
  ["--verbose", false],
  ["--", false],
  ["", false],
]);

table("maskArgs masks credential values in argv lists", maskArgs, [
  [
    ["--verbose", "--api-key", "v"],
    ["--verbose", "--api-key", "***"],
  ],
  [
    ["--api-key=v", "--model=m"],
    ["--api-key=***", "--model=m"],
  ],
  [
    ["OPENAI_API_KEY=v", "x"],
    ["OPENAI_API_KEY=***", "x"],
  ],
  [
    ["--password", "-dash-secret"],
    ["--password", "***"],
  ],
  [["--token"], ["--token"]],
  [
    ["--model", "gpt"],
    ["--model", "gpt"],
  ],
  [
    ["--authorization", "Bearer", "v"],
    ["--authorization", "***", "***"],
  ],
  [
    ["--auth", "Bearer", "-dash-bearer-token", "keep"],
    ["--auth", "***", "***", "keep"],
  ],
  [
    ["--auth", "basic", "--password", "v"],
    ["--auth", "***", "--password", "***"],
  ],
  [
    ["--auth", "basic", "-p", "v"],
    ["--auth", "***", "-p", "v"],
  ],
  [
    ["--auth", "Digest", "--password", "v"],
    ["--auth", "***", "***", "***"],
  ],
  [
    ["--auth", "Bearer", "--password", "--token", "v"],
    ["--auth", "***", "***", "***", "***"],
  ],
]);

table("maskArgText masks flags, env pairs, and argv arrays in free text", maskArgText, [
  ["run --api-key sk-abc --verbose", "run --api-key *** --verbose"],
  ["--verbose --token v", "--verbose --token ***"],
  ['use --token="a b" now', 'use --token="***" now'],
  ["use --token='a b' now", "use --token='***' now"],
  ["`--api-key v`", "`--api-key ***`"],
  ["(`--token=v`).", "(`--token=***`)."],
  ["API_KEY=v and `SECRET=x`.", "API_KEY=*** and `SECRET=***`."],
  ['saved ["--api-key","v","--model","m"]', 'saved ["--api-key","***","--model","m"]'],
  ["--authorization Bearer abc", "--authorization Bearer ***"],
  ["--authorization Bearer ***", "--authorization Bearer ***"],
  ["--password --token v", "--password *** ***"],
  ["--max-tokens 5 --author me", "--max-tokens 5 --author me"],
  ["MAX_TOKENS=5", "MAX_TOKENS=5"],
]);

table("redactSecrets drops URL credentials, queries, fragments, and token shapes", redactSecrets, [
  ["https://user:pass@host/path?sig=abc#frag", "https://host/path"],
  ["ssh://git@github.com/o/r.git", "ssh://github.com/o/r.git"],
  ["see https://h/p)?sig=abc", "see https://h/p)"],
  ["(https://h/p?q=1)", "(https://h/p)"],
  ["Authorization: Bearer abc.def", "Authorization: ***"],
  ["Proxy-Authorization: Basic xyz", "Proxy-Authorization: ***"],
  ["Set-Cookie: sid=1; Path=/", "Set-Cookie: ***"],
  ["X-API-Key: abc, next", "X-API-Key: ***, next"],
  ["Bearer abcd1234", "Bearer ***"],
  ["Bearer abc", "Bearer abc"],
  ["token ghp_abcdefghijklmnop1234", "token ***"],
  ["github_pat_abcdefghijklmnop1234", "***"],
  ["glpat-abcdefghijklmnop12", "***"],
  ["xoxb-12345678", "***"],
  ["AKIAABCDEFGHIJKLMNOP", "***"],
  ["sk-abcdefgh", "***"],
  ["Invalid API key: abcdef0123456789", "Invalid API key: ***"],
  ["api key 'abcdef0123456789' refused", "api key '***' refused"],
  ["API key: run dsh login", "API key: run dsh login"],
  ["API key is not configured", "API key is not configured"],
  ["eyJhbGciOi.eyJzdWIiOi.sig", "***"],
  ['{"password": "two words"}', '{"password": "***"}'],
  ["{'api_key': 'v w'}", "{'api_key': '***'}"],
  ["api_key=abc123&x=1", "api_key=***&x=1"],
  ["client.secret: s3", "client.secret: ***"],
  ["`API_KEY=v`", "`API_KEY=***"],
  ["Basic dXNlcjpwYXNz", "Basic ***"],
  ["Basic ZGVtbzph", "Basic ***"],
  ["Basic checks passed.", "Basic checks passed."],
  ["Basic JavaScript", "Basic JavaScript"],
  [`${ESC}[31mred${ESC}[0m ${ESC}]0;title${ESC}\\done`, "red done"],
  ["tokens: 5", "tokens: 5"],
]);

table("redactMarkdownSecrets keeps link punctuation and plain anchors", redactMarkdownSecrets, [
  ["[tests](https://h/guide#tests).", "[tests](https://h/guide#tests)."],
  ["[x](https://h/p?q=1).", "[x](https://h/p)."],
  ["[x](https://h/p#k=v)", "[x](https://h/p)"],
  ["[w](https://h/Foo_(bar)?sig=1)", "[w](https://h/Foo_(bar))"],
  ["[w](https://h/a\\)b?sig=1)", "[w](https://h/a\\)b)"],
  ["[https://u:p@h/x](https://u:p@h/x?a=1)", "[https://h/x](https://h/x)"],
  ["see https://h/p?q=1, then", "see https://h/p, then"],
  ["**https://h/p?q=1**", "**https://h/p**"],
  ["`API_KEY=v`", "`API_KEY=***`"],
  ["`https://h/p?sig=1`", "`https://h/p`"],
]);

table("sanitizeText strips escapes, then masks flags, then redacts URLs and token shapes", sanitizeText, [
  [`TOKEN=${ESC}[1m"two words"`, 'TOKEN="***"'],
  ["--auth Bearer --password v", "--auth Bearer *** ***"],
  ["--auth basic --password v", "--auth *** --password ***"],
  ["run `--api-key v` at https://u:p@h/x?y=1.", "run `--api-key ***` at https://h/x."],
  [`${ESC}[2K--token v`, "--token ***"],
  ["plain text", "plain text"],
]);

table("safeLabel keeps short display text and drops anything secret- or path-shaped", safeLabel, [
  ["Pro plan", "Pro plan"],
  ["  Max\n(5x)  ", "Max (5x)"],
  [`${ESC}[31mMax${ESC}[0m`, "Max"],
  ["Te\u200bam\u202e", "Team"],
  ["user@example.com", null],
  ["123e4567-e89b-12d3-a456-426614174000", null],
  ["sk-abc", null],
  ["deadbeefdeadbeefdeadbeef", null],
  ["abcdefghijklmnopqrstuvwxyz", null],
  ["https://x", null],
  ["www.example.com", null],
  ["~/notes", null],
  ["C:\\Users", null],
  ["a/b/c", null],
  ["", null],
  [42, null],
  ["word ".repeat(12), "word word word word word word word word"],
]);

table("sanitizeConfigText redacts secret-shaped config text", sanitizeConfigText, [
  ["gpt-5", "gpt-5"],
  ["sk-abcdef", "[redacted]"],
  ["me@example.com", "[redacted]"],
  [`a\tb${ESC}[0m`, "a b"],
  ["x".repeat(45), "[redacted]"],
  ["ab ".repeat(20), "ab ab ab ab ab ab ab ab ab ab ab ab ab a"],
]);

table("displayWidth follows EAW 16, emoji presentation, and zero-width rules", displayWidth, [
  ["", 0],
  ["abc", 3],
  ["日本", 4],
  ["한", 2],
  ["ｱ", 1],
  ["Ａ", 2],
  ["👍", 2],
  ["👍🏽", 2],
  ["👨‍👩‍👧", 2],
  ["🇺🇸", 2],
  ["1️⃣", 2],
  ["☺", 1],
  ["☺️", 2],
  ["⌚︎", 1],
  ["e\u0301", 1],
  ["\u200b", 0],
  ["\u0007", 0],
  [`${ESC}[31mab${ESC}[0m`, 2],
  ["\u{20000}", 2],
]);

table("encodeGrantText makes whitespace, escapes, and bidi controls visible", encodeGrantText, [
  ["a b", "a b"],
  ["a  b", "a\\x20\\x20b"],
  [" a", "\\x20a"],
  ["a ", "a\\x20"],
  ["a\nb", "a\\nb"],
  ["a\r\nb", "a\\r\\nb"],
  ["a\tb", "a\\tb"],
  ["a\x0bb\x0cc", "a\\x0bb\\x0cc"],
  ["a\\nb", "a\\\\nb"],
  ["a\u00a0b", "a\\u00a0b"],
  ["a\u2028b", "a\\u2028b"],
  ["a\u3000b", "a\\u3000b"],
  ["\u202eevil", "evil"],
  ["a\u0000b", "ab"],
]);

test("encodeGrantText never maps distinct grants to the same text", () => {
  const grants = [
    "rm a b",
    "rm a  b",
    "rm a\tb",
    "rm a\nb",
    "rm a\\nb",
    "rm a\u00a0b",
    "rm a b ",
    " rm a b",
    "rm a\\x20b",
  ];
  assert.equal(new Set(grants.map(encodeGrantText)).size, grants.length);
});

type Detect = [Record<string, string>, { isTTY?: boolean; columns?: number } | undefined, Record<string, boolean>];
table(
  "detectRenderOptions resolves color, glyphs, and width from env, TTY, and flags",
  ([env, stdout, flags]: Detect) => {
    const { color, utf8, width } = detectRenderOptions(env, stdout, "/h", flags);
    return { color, utf8, width };
  },
  [
    [[{ LANG: "en_US.UTF-8" }, { isTTY: true, columns: 99.7 }, {}], { color: true, utf8: true, width: 99 }],
    [[{ LANG: "C" }, { isTTY: true, columns: 80 }, {}], { color: true, utf8: false, width: 80 }],
    [[{ LC_ALL: "C", LANG: "en_US.UTF-8" }, undefined, {}], { color: false, utf8: false, width: undefined }],
    [[{ LC_CTYPE: "C.utf8" }, { isTTY: false }, {}], { color: false, utf8: true, width: undefined }],
    [[{ NO_COLOR: "1" }, { isTTY: true }, {}], { color: false, utf8: false, width: undefined }],
    [[{ NO_COLOR: "" }, { isTTY: true }, {}], { color: true, utf8: false, width: undefined }],
    [[{ TERM: "dumb" }, { isTTY: true }, {}], { color: false, utf8: false, width: undefined }],
    [[{}, { isTTY: true, columns: 0 }, {}], { color: true, utf8: false, width: undefined }],
    [[{ LANG: "en.UTF-8" }, { isTTY: true }, { noColor: true }], { color: false, utf8: true, width: undefined }],
    [[{ LANG: "en.UTF-8" }, { isTTY: true }, { ascii: true }], { color: false, utf8: false, width: undefined }],
    [[{ FORCE_COLOR: "1" }, { isTTY: false }, {}], { color: false, utf8: false, width: undefined }],
    [[{ FORCE_COLOR: "1" }, { isTTY: false }, { forceColor: true }], { color: true, utf8: false, width: undefined }],
    [[{ FORCE_COLOR: "0" }, { isTTY: false }, { forceColor: true }], { color: false, utf8: false, width: undefined }],
    [[{ FORCE_COLOR: "1" }, {}, { forceColor: true, ascii: true }], { color: true, utf8: false, width: undefined }],
    [[{ FORCE_COLOR: "1", NO_COLOR: "1" }, {}, { forceColor: true }], { color: false, utf8: false, width: undefined }],
  ],
);

type Wrap = [string, number, number?];
table("wrapWidth breaks at spaces, splits long words, and drops break spaces", ([t, w]: Wrap) => wrapWidth(t, w), [
  [
    ["hello world", 5],
    ["hello", "world"],
  ],
  [["hello world", 11], ["hello world"]],
  [
    ["abcdefgh", 3],
    ["abc", "def", "gh"],
  ],
  [
    ["  hi there", 6],
    ["  hi", "there"],
  ],
  [["      hi", 4], ["hi"]],
  [
    ["a\n\nb", 5],
    ["a", "", "b"],
  ],
  [["   ", 5], [""]],
  [
    ["日本語テキスト", 5],
    ["日本", "語テ", "キス", "ト"],
  ],
  [["x", 0], ["x"]],
]);

table("wrapWidthLossless keeps every space across rows", ([t, w]: Wrap) => wrapWidthLossless(t, w), [
  [
    ["a  b", 2],
    ["a", "  ", "b"],
  ],
  [
    ["a b  ", 3],
    ["a b", "  "],
  ],
  [
    ["   ", 2],
    ["  ", " "],
  ],
  [
    ["  abcd", 3],
    ["  a", "bcd"],
  ],
]);

test("wrapWidthLossless rows rejoin to the exact input", () => {
  for (const text of ["a  b   c", "  lead and trail  ", "x\u00a0 y   zzzzzz  ", "     "]) {
    for (const width of [1, 2, 3, 5, 8]) assert.equal(wrapWidthLossless(text, width).join(""), text, `${width}`);
  }
});

table(
  "wrapWidthWithFirstLine uses a separate first-row width",
  ([t, first, rest]: Wrap) => wrapWidthWithFirstLine(t, first, rest ?? first),
  [
    [
      ["aaa bbb ccc", 3, 7],
      ["aaa", "bbb ccc"],
    ],
    [
      ["aaa bbb ccc\nddd eee", 3, 7],
      ["aaa", "bbb ccc", "ddd eee"],
    ],
    [
      ["abcdefghij", 2, 4],
      ["ab", "cdef", "ghij"],
    ],
  ],
);

table(
  "truncateWidth ends in an ellipsis and closes open color",
  ([t, w, u]: [string, number, boolean]) => truncateWidth(t, w, u),
  [
    [["hello world", 8, true], "hello w…"],
    [["hello world", 8, false], "hello..."],
    [["hello", 5, true], "hello"],
    [["hello", 2, false], ".."],
    [["日本語", 4, true], "日…"],
    [[`${ESC}[31mhello world`, 6, true], `${ESC}[31mhello${ESC}[0m…`],
    [["x", 0, true], ""],
  ],
);

const NOW = Date.parse("2026-12-01T20:00:00.000Z");
const TUESDAY_NOON = Date.parse("2026-12-01T12:00:00.000Z");
const BEFORE_SPRING = Date.parse("2027-03-10T00:00:00.000Z");
const BEFORE_FALL = Date.parse("2026-10-30T00:00:00.000Z");

table(
  "parseResetTime reads zones, DST, weekdays, and relative times, and never guesses",
  ([text, now, zone]: readonly [string, number, string?]) => parseResetTime(text, now, zone),
  [
    [["2026-12-01T21:30:00Z", NOW], "2026-12-01T21:30:00.000Z"],
    [["2026-12-01T21:30Z", NOW], "2026-12-01T21:31:00.000Z"],
    [["2026-12-01 21:30:00+0130", NOW], "2026-12-01T20:00:00.000Z"],
    [["2026-12-01T10:00:00+15:00", NOW], null],
    [["2026-02-30T10:00:00Z", NOW], null],
    [["resets at 2026-12-01 21:30", NOW, "UTC"], null],
    [["try again in 30s", NOW], "2026-12-01T20:00:30.000Z"],
    [["Retry in 1 day, 3 hours", NOW], "2026-12-02T23:01:00.000Z"],
    [["You have used your 5 hour limit", NOW], null],
    [["Try again at 3:37 PM", NOW, "America/Los_Angeles"], "2026-12-01T23:38:00.000Z"],
    [["Try again at 3:37 PM", NOW, "UTC"], "2026-12-02T15:38:00.000Z"],
    [["resets 3:37 PM (America/New_York)", NOW, "UTC"], "2026-12-01T20:38:00.000Z"],
    [["resets Dec 5, 3:00 PM GMT+2", NOW], "2026-12-05T13:01:00.000Z"],
    [["resets Mar 10, 9:00 AM PT", BEFORE_SPRING], "2027-03-10T17:01:00.000Z"],
    [["resets Mar 15, 9:00 AM PT", BEFORE_SPRING], "2027-03-15T16:01:00.000Z"],
    [["resets Oct 31, 9:00 AM ET", BEFORE_FALL], "2026-10-31T13:01:00.000Z"],
    [["resets Nov 2, 9:00 AM ET", BEFORE_FALL], "2026-11-02T14:01:00.000Z"],
    [["resets Friday 9:00 AM (Asia/Tokyo)", TUESDAY_NOON], "2026-12-04T00:01:00.000Z"],
    [["resets Tuesday at 11:00 AM UTC", TUESDAY_NOON], "2026-12-08T11:01:00.000Z"],
    [["resets tomorrow at 3pm UTC", TUESDAY_NOON], "2026-12-02T15:01:00.000Z"],
    [["resets 12/04 at 3pm UTC", TUESDAY_NOON], null],
    [["resets Friday or Monday at 3pm UTC", TUESDAY_NOON], null],
    [["resets 3:37 PM IST", NOW, "UTC"], null],
    [["resets 3:37 PM", NOW, "Not/AZone"], null],
  ],
);

table(
  "validateResetWindow accepts future resets and at most 24 hours overdue",
  ([iso, now]: readonly [string, number]) => validateResetWindow(iso, now),
  [
    [[new Date(NOW + 90_000).toISOString(), NOW], { ok: true, resetAtMs: NOW + 90_000, delayMs: 90_000 }],
    [
      [new Date(NOW - OVERDUE_RESET_CAP_MS).toISOString(), NOW],
      { ok: true, resetAtMs: NOW - OVERDUE_RESET_CAP_MS, delayMs: 0 },
    ],
    [[new Date(NOW - OVERDUE_RESET_CAP_MS - 1).toISOString(), NOW], { ok: false, reason: "overdue" }],
    [["2026-12-01T21:30:00", NOW], { ok: false, reason: "invalid" }],
    [["resets 2026-12-01T21:30:00Z", NOW], { ok: false, reason: "invalid" }],
    [[new Date(NOW).toISOString(), Number.NaN], { ok: false, reason: "invalid" }],
  ],
);

type TrustRow = {
  save(home: string, folder: string): void;
  hook(dir: string): void;
  trusted: string[];
  parentTrusted: string[];
};
const toml = (section: string, line: string) => (home: string, folder: string) =>
  writeFileSync(
    join(home, section === "folders" ? "trusted_folders.toml" : "config.toml"),
    `[${section}.${JSON.stringify(folder)}]\n${line}\n`,
  );
const json = (file: string, entry: unknown) => (home: string, folder: string) =>
  writeFileSync(join(home, file), JSON.stringify({ projects: { [folder]: entry } }));
const touch =
  (...parts: string[]) =>
  (dir: string) => {
    mkdirSync(join(dir, ...parts.slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...parts), parts.at(-1)!.endsWith(".json") ? JSON.stringify({ hooks: { Stop: [] } }) : "");
  };
const ALL = ["main", "sub", "inside", "beside"];

// Saved trust for the main checkout, and which folders each CLI then treats as trusted.
const TRUST: Record<ProviderId, TrustRow> = {
  codex: {
    save: toml("projects", 'trust_level = "trusted"'),
    hook: touch(".codex", "hooks.json"),
    trusted: ALL,
    parentTrusted: ALL,
  },
  claude: {
    save: json(".claude.json", { hasTrustDialogAccepted: true }),
    hook: touch(".claude", "settings.json"),
    trusted: ALL,
    parentTrusted: ALL,
  },
  agy: {
    save: (home, folder) => writeFileSync(join(home, "settings.json"), JSON.stringify({ trustedWorkspaces: [folder] })),
    hook: touch(".agents", "hooks.json"),
    trusted: ["main", "sub"],
    parentTrusted: ALL,
  },
  grok: {
    save: toml("folders", "trusted = true"),
    hook: touch(".grok", "hooks"),
    trusted: ALL,
    parentTrusted: ALL,
  },
  // OpenCode records no trust; a Codex-style config in its home must not count.
  opencode: {
    save: toml("projects", 'trust_level = "trusted"'),
    hook: touch(".opencode", "plugins"),
    trusted: [],
    parentTrusted: [],
  },
  // Pi records no trust and has no hooks file; neither a saved config nor project files may count.
  pi: {
    save: toml("projects", 'trust_level = "trusted"'),
    hook: touch(".pi", "extensions"),
    trusted: [],
    parentTrusted: [],
  },
  muse: {
    save: json("trust.json", { decision: "trusted" }),
    hook: touch(".muse", "hooks.json"),
    trusted: ["main", "sub"],
    parentTrusted: ALL,
  },
  // dsh records no trust, and it ignores a project's overlays; a Codex-style config in its home must not count.
  dsh: {
    save: toml("projects", 'trust_level = "trusted"'),
    hook: touch(".dsh", "skills"),
    trusted: [],
    parentTrusted: [],
  },
};

test("trust: every provider has a saved-trust and project-hook policy that matches its CLI", (t) => {
  const xdg = process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_CONFIG_HOME;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-trust-table-")));
  t.after(() => {
    if (xdg !== undefined) process.env.XDG_CONFIG_HOME = xdg;
    rmSync(root, { recursive: true, force: true });
  });
  const main = join(root, "proj");
  const git = (...args: string[]) => execFileSync("git", ["-C", main, ...args], { stdio: "ignore" });
  mkdirSync(join(main, "sub"), { recursive: true });
  git("init", "-q", "-b", "main");
  writeFileSync(join(main, "sub", "a.ts"), "");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  const dirs: Record<string, string> = {
    main,
    sub: join(main, "sub"),
    inside: join(main, ".worktrees", "a"),
    beside: join(root, "b"),
  };
  git("worktree", "add", "-q", dirs.inside!, "-b", "a");
  git("worktree", "add", "-q", dirs.beside!, "-b", "b");
  assert.deepEqual(Object.keys(TRUST).sort(), [...PROVIDER_IDS].sort());
  for (const provider of PROVIDER_IDS) {
    const row = TRUST[provider];
    const home = join(root, `home-${provider}`);
    mkdirSync(home);
    for (const [name, dir] of Object.entries(dirs)) {
      assert.equal(recordsFolderTrust(provider, home, dir, home), false, `${provider} ${name} before saving`);
    }
    row.save(home, main);
    for (const [name, dir] of Object.entries(dirs)) {
      const plain = recordsFolderTrust(provider, home, dir, home);
      const parent = recordsFolderTrust(provider, home, dir, home, {
        inParentFolder: true,
      });
      assert.equal(plain, row.trusted.includes(name), `${provider} ${name}`);
      assert.equal(parent, row.parentTrusted.includes(name), `${provider} ${name} in parent folder`);
    }
    const project = join(root, `hooks-${provider}`);
    mkdirSync(project);
    assert.equal(hasProjectHooks(provider, project, home), false, `${provider} without hooks`);
    row.hook(project);
    assert.equal(
      hasProjectHooks(provider, project, home),
      !["opencode", "pi", "dsh"].includes(provider),
      `${provider} with hooks`,
    );
  }
});

test("trust: agy project hooks cover all customization folders and code configs up to .git only", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-agy-hooks-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  mkdirSync(home);
  const repo = join(root, "above", "repo");
  const sub = join(repo, "sub");
  const wt = join(root, "wt");
  mkdirSync(sub, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.ts"), "");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  git("worktree", "add", "-q", wt, "-b", "wt");

  // Above .git never triggers inside the repo, and parent dirs outside git never trigger either.
  mkdirSync(join(root, "above", ".agents"), { recursive: true });
  writeFileSync(join(root, "above", ".agents", "hooks.json"), "{}\n");
  const nogit = join(root, "above", "nogit", "child");
  mkdirSync(nogit, { recursive: true });
  assert.equal(hasProjectHooks("agy", sub, home), false, "stops at .git");
  assert.equal(hasProjectHooks("agy", nogit, home), false, "does not climb outside git");

  // Non-code files (rules, skills, workflows) do not count as hooks.
  writeFileSync(join(repo, "GEMINI.md"), "# rules\n");
  writeFileSync(join(repo, "AGENTS.md"), "# rules\n");
  mkdirSync(join(repo, ".agents", "rules"), { recursive: true });
  writeFileSync(join(repo, ".agents", "rules", "r.md"), "# rule\n");
  mkdirSync(join(repo, ".agents", "skills", "s"), { recursive: true });
  writeFileSync(join(repo, ".agents", "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
  mkdirSync(join(repo, ".agents", "workflows"), { recursive: true });
  writeFileSync(join(repo, ".agents", "workflows", "w.md"), "# wf\n");
  assert.equal(hasProjectHooks("agy", sub, home), false, "rules/skills/workflows are not code");

  // Every customization dot-dir and code/agent/redirect entry triggers from repo root and subdirectories, not worktrees.
  for (const dotDir of [".agents", ".agent", "_agents", "_agent"]) {
    for (const entry of [
      "hooks.json",
      "mcp_config.json",
      "plugins",
      "plugins.json",
      "agents",
      "agents.json",
      "settings.json",
    ]) {
      const target = join(repo, dotDir, entry);
      mkdirSync(join(repo, dotDir), { recursive: true });
      if (entry === "plugins" || entry === "agents") mkdirSync(target);
      else writeFileSync(target, "{}\n");
      assert.equal(hasProjectHooks("agy", repo, home), true, `${dotDir}/${entry} at repo`);
      assert.equal(hasProjectHooks("agy", sub, home), true, `${dotDir}/${entry} from sub`);
      assert.equal(hasProjectHooks("agy", wt, home), false, `${dotDir}/${entry} does not cross into worktree`);
      rmSync(target, { recursive: true, force: true });
    }
  }

  // Customization redirects (.gemini/config.json and .agents/settings.json) trigger in any scanned layer.
  for (const layer of [repo, sub]) {
    const redirect = join(layer, ".gemini", "config.json");
    mkdirSync(join(layer, ".gemini"), { recursive: true });
    writeFileSync(redirect, JSON.stringify({ personal_customization_dir: "people/{user}" }));
    assert.equal(hasProjectHooks("agy", sub, home), true, `.gemini/config.json in ${layer}`);
    if (layer === repo) {
      assert.equal(hasProjectHooks("agy", repo, home), true, ".gemini/config.json at repo");
      assert.equal(hasProjectHooks("agy", wt, home), false, ".gemini/config.json does not cross into worktree");
    }
    rmSync(redirect, { force: true });
  }

  // Malformed or unverifiable .git entries fail closed instead of silently narrowing the scan.
  const badGitFile = join(root, "bad-git-file");
  mkdirSync(join(badGitFile, "sub"), { recursive: true });
  writeFileSync(join(badGitFile, ".git"), "not a gitdir pointer\n");
  assert.equal(hasProjectHooks("agy", badGitFile, home), true, "malformed .git file at workdir");
  assert.equal(hasProjectHooks("agy", join(badGitFile, "sub"), home), true, "malformed .git file in ancestor");

  const missingGitDir = join(root, "missing-gitdir");
  mkdirSync(missingGitDir, { recursive: true });
  writeFileSync(join(missingGitDir, ".git"), "gitdir: ./does-not-exist\n");
  assert.equal(hasProjectHooks("agy", missingGitDir, home), true, "dangling gitdir pointer fails closed");

  const emptyDotGit = join(root, "empty-dot-git");
  mkdirSync(join(emptyDotGit, ".git"), { recursive: true });
  assert.equal(hasProjectHooks("agy", emptyDotGit, home), true, ".git directory without HEAD fails closed");

  const headDir = join(root, "head-dir");
  mkdirSync(join(headDir, ".git", "HEAD"), { recursive: true });
  assert.equal(hasProjectHooks("agy", headDir, home), true, "a directory named HEAD is not a repository");

  // Git follows symlinks for .git and for a gitdir: target, so valid symlink-backed checkouts pass.
  const realGit = join(root, "real-git");
  mkdirSync(realGit, { recursive: true });
  writeFileSync(join(realGit, "HEAD"), "ref: refs/heads/main\n");
  const linkedDotGit = join(root, "linked-dot-git");
  mkdirSync(join(linkedDotGit, "sub"), { recursive: true });
  symlinkSync(realGit, join(linkedDotGit, ".git"));
  assert.equal(hasProjectHooks("agy", join(linkedDotGit, "sub"), home), false, "symlinked .git directory");
  const linkTarget = join(root, "gitdir-link");
  symlinkSync(realGit, linkTarget);
  const pointerToLink = join(root, "pointer-to-link");
  mkdirSync(pointerToLink, { recursive: true });
  writeFileSync(join(pointerToLink, ".git"), `gitdir: ${linkTarget}\n`);
  assert.equal(hasProjectHooks("agy", pointerToLink, home), false, "gitdir pointer through a symlink");
  const danglingLink = join(root, "dangling-link");
  mkdirSync(danglingLink, { recursive: true });
  symlinkSync(join(root, "nowhere"), join(danglingLink, ".git"));
  assert.equal(hasProjectHooks("agy", danglingLink, home), true, "dangling .git symlink fails closed");
});

table("isLoopbackHost: localhost, ::1, and all of 127.0.0.0/8, and nothing else", isLoopbackHost, [
  ["localhost", true],
  ["LOCALHOST", true],
  [" localhost ", true],
  ["::1", true],
  ["[::1]", true],
  ["127.0.0.1", true],
  ["127.255.255.255", true],
  ["127.0.0.256", false],
  ["127.1", false],
  ["0127.0.0.1", false],
  ["128.0.0.1", false],
  ["0.0.0.0", false],
  ["::", false],
  ["::ffff:127.0.0.1", false],
  ["localhost.example.com", false],
  ["example.ts.net", false],
  ["100.64.0.1", false],
  ["", false],
]);

const pathOrError = (path: string) => {
  try {
    return normalizeHttpPath(path);
  } catch {
    return "refused";
  }
};
table("normalizeHttpPath: leading slash, no trailing slash, no whitespace, control, ? or #", pathOrError, [
  ["/mcp", "/mcp"],
  ["/mcp/", "/mcp"],
  ["/mcp///", "/mcp"],
  ["/", "/"],
  ["//", "/"],
  ["/a/b", "/a/b"],
  ["mcp", "refused"],
  ["", "refused"],
  ["/m cp", "refused"],
  ["/mcp\t", "refused"],
  ["/mcp\n", "refused"],
  ["/mcp\u0000", "refused"],
  ["/mcp\u007f", "refused"],
  ["/mcp\u00a0", "refused"],
  ["/mcp?x=1", "refused"],
  ["/mcp#x", "refused"],
]);

table("hostHeaderName: well-formed Host headers only, brackets and port removed", hostHeaderName, [
  ["127.0.0.1:7429", "127.0.0.1"],
  ["LocalHost", "localhost"],
  ["[::1]:7429", "::1"],
  ["example.ts.net", "example.ts.net"],
  ["host:65535", "host"],
  ["host:65536", null],
  ["host:", null],
  ["::1", null],
  ["a b", null],
  ["evil.example/x", null],
  ["user@host", null],
  ["", null],
  [undefined, null],
  [null, null],
]);

const allowed = ([host, origin]: readonly [string | null | undefined, string | null | undefined]) =>
  hostAndOriginAllowed({ host, origin });
table("hostAndOriginAllowed: after authentication, Origin is loopback or the Host", allowed, [
  [["127.0.0.1:7429", undefined], true],
  [["localhost:7429", "http://localhost:3000"], true],
  [["[::1]:7429", "http://127.0.0.1"], true],
  [["127.0.0.1:7429", "http://evil.example"], false],
  [["127.0.0.1:7429", "null"], false],
  [["127.0.0.1:7429", "not a url"], false],
  [["127.0.0.1:7429", "file:///etc/passwd"], false],
  [["node.ts.net", undefined], true],
  [["node.ts.net", "https://node.ts.net"], true],
  [["node.ts.net", "https://NODE.ts.net:8443"], true],
  [["node.ts.net", "http://localhost:5173"], true],
  [["node.ts.net", "https://evil.example"], false],
  [["node.ts.net", "https://node.ts.net.evil.example"], false],
  [[undefined, undefined], false],
  [["", undefined], false],
  [[null, undefined], false],
  [["127.0.0.1:7429", null], false],
]);

test("bearerMatches: only `Bearer <token>` for the expected digest; duplicates never match", () => {
  const expected = tokenDigest("tok-123");
  const rows: Array<[string | null | undefined, boolean]> = [
    ["Bearer tok-123", true],
    ["bearer tok-123", true],
    ["Bearer \ttok-123 ", true],
    ["  Bearer tok-123", true],
    ["Bearer tok-1234", false],
    ["Bearer tok-12", false],
    ["Basic tok-123", false],
    ["Bearertok-123", false],
    ["tok-123", false],
    ["Bearer ", false],
    ["", false],
    [undefined, false],
    [null, false],
  ];
  for (const [header, expectedMatch] of rows)
    assert.equal(bearerMatches(header, expected), expectedMatch, String(header));
  assert.equal(formatHttpUrl({ host: "::1", port: 7429, path: "/mcp" }), "http://[::1]:7429/mcp");
  assert.equal(formatHttpUrl({ host: "[::1]", port: 1, path: "/" }), "http://[::1]:1/");
  assert.equal(formatHttpUrl({ host: "127.0.0.1", port: 7429, path: "/mcp" }), "http://127.0.0.1:7429/mcp");
});
