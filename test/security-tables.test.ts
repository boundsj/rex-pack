// Exhaustive input/output tables for the pure redaction and terminal-formatting primitives.
import assert from "node:assert/strict";
import { test } from "node:test";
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
import {
  detectRenderOptions,
  displayWidth,
  encodeGrantText,
  truncateWidth,
  wrapWidth,
  wrapWidthLossless,
  wrapWidthWithFirstLine,
} from "../src/ui/format.ts";

const ESC = "\x1b";

function table<I, O>(name: string, fn: (input: I) => O, rows: ReadonlyArray<readonly [I, O]>): void {
  test(name, () => {
    for (const [input, expected] of rows) assert.deepEqual(fn(input), expected, JSON.stringify(input));
  });
}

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
