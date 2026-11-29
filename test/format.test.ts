import assert from "node:assert/strict";
import { test } from "node:test";
import * as formatExports from "../src/host/format.ts";
import {
  bold,
  countTrailingNewlines,
  cyan,
  detectRenderOptions,
  displayWidth,
  encodeGrantText,
  formatClock,
  formatDuration,
  green,
  red,
  renderBox,
  renderProgressBar,
  sanitizeMultiline,
  singleLine,
  trimDuplicateLeadingBlank,
  truncateWidth,
  wrapWidth,
  wrapWidthLossless,
} from "../src/host/format.ts";

const SGR_RE = /\x1b\[[0-9;]*m/;
const NON_ASCII_RE = /[^\x20-\x7e\n]/;

test("singleLine collapses LF, CR, TAB, and line separators and strips control/bidi chars", () => {
  assert.equal(singleLine("  hello\r\n\tworld  "), "hello world");
  assert.equal(singleLine("a\rb\nc\td"), "a b c d");
  assert.equal(singleLine("foo\u0085bar\u2028baz\u2029qux"), "foo bar baz qux");
  assert.equal(singleLine("ok\x00\x07\x1b\u202e\u2066text"), "oktext");
  assert.equal(singleLine("   \t\r\n   "), "");
});

test("sanitizeMultiline normalizes line endings, expands tabs to two spaces, and strips control chars", () => {
  assert.equal(sanitizeMultiline("a\r\nb\rc\td\x07\u202e"), "a\nb\nc  d");
  assert.equal(sanitizeMultiline("col1\tcol2\n\tindented"), "col1  col2\n  indented");
  assert.equal(displayWidth(sanitizeMultiline("a\tb")), 4);
});

test("displayWidth measures ASCII, VS16 emoji, default emoji, CJK, combining marks, and strips ANSI SGR", () => {
  assert.equal(displayWidth("hello"), 5);
  assert.equal(displayWidth(""), 0);

  // VS16 emoji sequences (Extended_Pictographic + U+FE0F)
  for (const emoji of ["✏️", "🛡️", "⌨️", "⏱️"]) {
    assert.equal(displayWidth(emoji), 2, `expected width 2 for ${emoji}`);
  }

  // Default Emoji_Presentation characters
  for (const emoji of ["📖", "⚡", "🔎", "🧪", "🌐", "🤖", "🔧", "✅", "❌", "💬", "✋", "📁", "🌿", "🧠", "💡", "🎉", "💥"]) {
    assert.equal(displayWidth(emoji), 2, `expected width 2 for ${emoji}`);
  }

  // Width-1 symbols and chrome
  for (const sym of ["▶", "·", "−", "…", "▰", "▱", "⠋", "╭", "─", "│", "⏹"]) {
    assert.equal(displayWidth(sym), 1, `expected width 1 for ${sym}`);
  }

  // Regional indicator pairs and keycaps
  assert.equal(displayWidth("🇺🇸"), 2);
  assert.equal(displayWidth("1️⃣"), 2);

  // CJK and fullwidth forms
  assert.equal(displayWidth("中文"), 4);
  assert.equal(displayWidth("あいう"), 6);
  assert.equal(displayWidth("한글"), 4);
  assert.equal(displayWidth("ＡＢ"), 4);

  // Combining marks
  assert.equal(displayWidth("e\u0301"), 1);
  assert.equal(displayWidth("\u0301"), 0);
  assert.equal(displayWidth("cafe\u0301"), 4);

  // ANSI SGR stripped
  assert.equal(displayWidth(green("+12", true)), 3);
  assert.equal(displayWidth(`${bold("Turn 1", true)} ${red("exit 1", true)}`), 13);
});

test("truncateWidth respects display width, never splits graphemes, and supports UTF-8 and ASCII", () => {
  assert.equal(truncateWidth("abcdef", 6, true), "abcdef");
  assert.equal(truncateWidth("abcdef", 5, true), "abcd…");
  assert.equal(truncateWidth("abcdef", 5, false), "ab...");

  // Never splits VS16 emoji or CJK graphemes
  const withEmoji = "abc✏️def";
  assert.equal(truncateWidth(withEmoji, 5, true), "abc…");
  assert.equal(displayWidth(truncateWidth(withEmoji, 5, true)), 4);
  assert.equal(truncateWidth(withEmoji, 6, true), "abc✏️…");
  assert.equal(displayWidth(truncateWidth(withEmoji, 6, true)), 6);

  const withCjk = "ab中文cd";
  assert.equal(truncateWidth(withCjk, 4, true), "ab…");
  assert.equal(truncateWidth(withCjk, 5, true), "ab中…");

  // Tiny widths never exceed maxWidth
  assert.equal(truncateWidth("abcdef", 1, true), "…");
  assert.equal(truncateWidth("abcdef", 1, false), ".");
  assert.equal(truncateWidth("abcdef", 2, false), "..");
  assert.equal(truncateWidth("abcdef", 3, false), "...");
  assert.equal(truncateWidth("abcdef", 0, true), "");

  // ANSI-styled truncation closes open SGR sequence cleanly
  const styled = cyan("abcdefghij", true);
  const trunc = truncateWidth(styled, 5, true);
  assert.equal(displayWidth(trunc), 5);
  assert(trunc.endsWith("\x1b[0m…"), trunc);
});

test("wrapWidth preserves paragraphs, expands tabs, and breaks long tokens without dropping characters", () => {
  assert.deepEqual(wrapWidth("first para\n\nsecond para", 20), ["first para", "", "second para"]);
  assert.deepEqual(wrapWidth("key\tvalue", 20), ["key  value"]);

  // Long unbroken path/grant wraps cleanly at grapheme boundaries with zero characters dropped
  const longPath = "/Users/jesse/Developer/rex-pack/src/host/very-long-module-name.ts";
  const wrapped = wrapWidth(longPath, 15);
  assert(wrapped.length > 1);
  for (const line of wrapped) {
    assert(displayWidth(line) <= 15, `line exceeded width 15: ${line}`);
  }
  assert.equal(wrapped.join(""), longPath);

  // Emoji runs never split graphemes
  const emojiRun = "✏️✏️✏️✏️";
  const emojiWrapped = wrapWidth(emojiRun, 5);
  assert.deepEqual(emojiWrapped, ["✏️✏️", "✏️✏️"]);
  for (const line of emojiWrapped) {
    assert(displayWidth(line) <= 5);
  }
});

test("renderBox aligns right borders at widths 80, 50, 32, 20, 12 and falls back unboxed at 11 and 8", () => {
  const sampleLines = [
    "🤖 worker  ·  Codex gpt-5.4  ·  🛡️ ask approvals",
    "✏️ edited 中文/file.ts\twith tab",
  ];

  for (const width of [80, 50, 32, 20, 12]) {
    for (const utf8 of [true, false]) {
      for (const wrap of [false, true]) {
        const box = renderBox(sampleLines, {
          width,
          utf8,
          color: true,
          title: utf8 ? "✋ Approval needed · r1" : "! Approval needed | r1",
          borderColor: "yellow",
          wrap,
        });
        const rows = box.split("\n");
        assert(rows.length >= 4, `expected boxed output at width ${width}`);
        for (const row of rows) {
          assert.equal(
            displayWidth(row),
            width,
            `row misaligned at width=${width} utf8=${utf8} wrap=${wrap}: ${row}`,
          );
        }
      }
    }
  }

  // Unboxed fallback at 11 and 8 cols (both sides of < 12 boundary)
  for (const width of [11, 8]) {
    const unboxed = renderBox(["hello world from narrow split"], {
      width,
      utf8: true,
      color: false,
      title: "✋ Title",
      wrap: true,
    });
    assert(!/[╭╮╰╯│─]/.test(unboxed), `unexpected box chrome at width ${width}: ${unboxed}`);
    for (const row of unboxed.split("\n")) {
      assert(displayWidth(row) <= width, `row exceeded width ${width}: ${row}`);
    }
  }
});

test("detectRenderOptions handles NO_COLOR, TERM=dumb, locale precedence, home, and unknown/narrow columns", () => {
  const rich = detectRenderOptions(
    { LANG: "en_US.UTF-8", HOME: "/Users/jesse", TERM: "xterm-256color" },
    { isTTY: true, columns: 120 },
  );
  assert.deepEqual(rich, { color: true, utf8: true, width: 120, home: "/Users/jesse" });

  // NO_COLOR=1 disables color; empty NO_COLOR does not
  assert.equal(detectRenderOptions({ NO_COLOR: "1", LANG: "en_US.UTF-8" }, { isTTY: true, columns: 80 }).color, false);
  assert.equal(detectRenderOptions({ NO_COLOR: "", LANG: "en_US.UTF-8" }, { isTTY: true, columns: 80 }).color, true);

  // TERM=dumb disables color
  assert.equal(detectRenderOptions({ TERM: "dumb", LANG: "en_US.UTF-8" }, { isTTY: true, columns: 80 }).color, false);

  // Non-TTY disables color
  assert.equal(detectRenderOptions({ LANG: "en_US.UTF-8" }, { isTTY: false, columns: 80 }).color, false);

  // LC_ALL=C overrides LANG=en_US.UTF-8
  assert.equal(detectRenderOptions({ LC_ALL: "C", LANG: "en_US.UTF-8" }).utf8, false);
  assert.equal(detectRenderOptions({ LC_CTYPE: "C.utf8" }).utf8, true);

  // Unknown or non-positive columns stay undefined; narrow columns are not floored
  assert.equal(detectRenderOptions({}, { isTTY: true }).width, undefined);
  assert.equal(detectRenderOptions({}, { isTTY: true, columns: 0 }).width, undefined);
  assert.equal(detectRenderOptions({}, { isTTY: true, columns: 11 }).width, 11);

  // Explicit home overrides env.HOME
  assert.equal(detectRenderOptions({ HOME: "/env" }, undefined, "/explicit").home, "/explicit");
});

test("ASCII/no-color mode emits strictly 7-bit ASCII chrome and preserves Unicode user text verbatim", () => {
  const asciiBox = renderBox(["plain status"], {
    width: 40,
    utf8: false,
    color: false,
    title: "! Approval | r1",
    borderColor: "yellow",
  });
  assert(!SGR_RE.test(asciiBox));
  assert(!NON_ASCII_RE.test(asciiBox), asciiBox);

  const asciiBar = renderProgressBar(3, 6, 8, false);
  assert.equal(asciiBar, "####----");
  assert(!NON_ASCII_RE.test(asciiBar));

  const utf8Bar = renderProgressBar(3, 6, 8, true);
  assert.equal(utf8Bar, "▰▰▰▰▱▱▱▱");
  assert.equal(displayWidth(utf8Bar), 8);

  // Indeterminate progress bar
  assert.equal(displayWidth(renderProgressBar(2, undefined, 6, false)), 6);
  assert.equal(renderProgressBar(2, undefined, 6, false), "--#---");

  // Unicode user content preserved verbatim in ASCII mode
  const userUnicode = renderBox(["branch: café/日本語"], {
    width: 40,
    utf8: false,
    color: false,
    title: "Header",
  });
  assert(!SGR_RE.test(userUnicode));
  assert(userUnicode.includes("branch: café/日本語"), userUnicode);
  assert(userUnicode.startsWith("+- Header "), userUnicode);
});

test("formatDuration and formatClock format durations and clocks deterministically", () => {
  assert.equal(formatDuration(0), "0.0s");
  assert.equal(formatDuration(400), "0.4s");
  assert.equal(formatDuration(3100), "3.1s");
  assert.equal(formatDuration(59_949), "59.9s");
  assert.equal(formatDuration(59_950), "1m 0s");
  assert.equal(formatDuration(125_000), "2m 5s");
  assert.equal(formatDuration(3_660_000), "1h 1m");
  assert.equal(formatDuration(-50), "0.0s");

  assert.equal(formatClock("2026-11-28T14:05:00.000Z"), "14:05");
  assert.equal(formatClock("2026-11-28T00:07:00.000Z"), "00:07");
  assert.equal(formatClock("2026-11-28T14:05:00.000Z", "America/Los_Angeles"), "06:05");
  assert.equal(formatClock("not-a-date"), "--:--");
});

test("displayWidth and renderBox measure Unicode 16 East Asian Wide characters accurately", () => {
  // Independent Unicode 16.0.0 East Asian Width W characters omitted by naive CJK-only checks
  const wideChars = [
    "\u{16FE0}", // TANGUT ITERATION MARK (W)
    "\u{1AFF0}", // KATAKANA LETTER MINNAN TONE-2 (W)
    "\u{17000}", // TANGUT IDEOGRAPH-17000 (W)
    "\u{18800}", // TANGUT COMPONENT-001 (W)
    "\u{1B170}", // NUSHU CHARACTER-1B170 (W)
    "\u{1D300}", // MONOGRAM FOR EARTH (W)
    "\u{31E4}",  // CJK STROKE HXG (Unicode 16.0 W)
    "\u{1FA89}", // HARP (Unicode 16.0 W)
  ];
  for (const ch of wideChars) {
    assert.equal(displayWidth(ch), 2, `expected width 2 for U+${ch.codePointAt(0)!.toString(16).toUpperCase()}`);
  }

  // Adjacent non-wide boundary code points and VS15 text-presentation emoji stay width 1
  for (const ch of ["\u{16FDF}", "\u{16FE5}", "\u{1AFEF}", "\u{1AFF4}", "⚡\uFE0E"]) {
    assert.equal(displayWidth(ch), 1, `expected width 1 for ${JSON.stringify(ch)}`);
  }

  // Path containing U+16FE0 and U+1AFF0 keeps right borders aligned
  const widePath = `src/\u{16FE0}/\u{1AFF0}.ts`;
  assert.equal(displayWidth(widePath), 12);
  for (const width of [40, 20, 12]) {
    const box = renderBox([widePath], { width, utf8: true, color: false, wrap: true });
    for (const row of box.split("\n")) {
      assert.equal(displayWidth(row), width, `misaligned row at width ${width}: ${row}`);
    }
  }
});

test("wrapWidthLossless preserves significant spaces across row boundaries without dropping characters", () => {
  const inputs = [
    "$ ls 'longname tail.txt'",
    "$ ls 'longname  tail.txt'",
    "$ ls 'longname     tail.txt'",
    "   leading and   trailing   ",
    "a" + " ".repeat(25) + "b",
    "     ",
    "/Users/jesse/my  spaced   dir/file name.ts",
  ];
  for (const input of inputs) {
    for (const limit of [16, 10, 4, 1]) {
      const wrapped = wrapWidthLossless(input, limit);
      assert.equal(wrapped.join(""), input, `lossless round-trip failed at limit=${limit} for ${JSON.stringify(input)}`);
      for (const row of wrapped) {
        assert(displayWidth(row) <= limit, `row exceeded limit ${limit}: ${JSON.stringify(row)}`);
      }
    }
  }

  // Boxed lossless wrapping keeps different space counts strictly distinct without stripping whitespace
  const box1 = renderBox(["$ ls 'longname tail.txt'"], { width: 20, utf8: false, color: false, wrap: true, preserveSpaces: true });
  const box2 = renderBox(["$ ls 'longname  tail.txt'"], { width: 20, utf8: false, color: false, wrap: true, preserveSpaces: true });
  const box5 = renderBox(["$ ls 'longname     tail.txt'"], { width: 20, utf8: false, color: false, wrap: true, preserveSpaces: true });
  assert.notEqual(box1, box2);
  assert.notEqual(box1, box5);
  assert.notEqual(box2, box5);
});

test("unused yellow() helper is not exported from format.ts", () => {
  assert.equal("yellow" in formatExports, false);
});

test("encodeGrantText encodes ambiguous whitespace, hard line breaks, and literal escapes unambiguously", () => {
  // Single internal spaces remain readable while trailing, leading, and repeated spaces are escaped.
  assert.equal(encodeGrantText("echo hello world"), "echo hello world");
  assert.equal(encodeGrantText("notes"), "notes");
  assert.equal(encodeGrantText("notes "), "notes\\x20");
  assert.equal(encodeGrantText("notes  "), "notes\\x20\\x20");
  assert.equal(encodeGrantText(" notes"), "\\x20notes");
  assert.equal(encodeGrantText(" "), "\\x20");
  assert.equal(encodeGrantText("a  b"), "a\\x20\\x20b");
  assert.equal(encodeGrantText("a" + " ".repeat(15) + "界.txt"), "a" + "\\x20".repeat(15) + "界.txt");
  assert.equal(encodeGrantText("a" + " ".repeat(16) + "界.txt"), "a" + "\\x20".repeat(16) + "界.txt");

  // Hard line breaks, tabs, and non-ASCII spaces are escaped distinctly from literal backslashes.
  assert.equal(encodeGrantText("a\nb"), "a\\nb");
  assert.equal(encodeGrantText("a\r\nb"), "a\\r\\nb");
  assert.equal(encodeGrantText("a\tb"), "a\\tb");
  assert.equal(encodeGrantText("a\u00a0b\u2028c\u0085d"), "a\\u00a0b\\u2028c\\u0085d");
  assert.equal(encodeGrantText("notes\\x20"), "notes\\\\x20");
  assert.equal(encodeGrantText("a\\nb"), "a\\\\nb");
  assert.equal(encodeGrantText("a\\tb"), "a\\\\tb");
  assert.notEqual(encodeGrantText("notes "), encodeGrantText("notes\\x20"));
  assert.notEqual(encodeGrantText("a\nb"), encodeGrantText("a\\nb"));

  // Stripped terminal controls adjacent to spaces never leave raw trailing or repeated spaces behind.
  assert.equal(encodeGrantText("notes \x07"), "notes\\x20");
  assert.equal(encodeGrantText("a \x07 b"), "a\\x20\\x20b");
});

test("permanent chunk separator helpers remove duplicate leading blanks consistently", () => {
  assert.equal(trimDuplicateLeadingBlank(0, "\nnext\n"), "\nnext\n");
  assert.equal(trimDuplicateLeadingBlank(1, "\nnext\n"), "\nnext\n");
  assert.equal(trimDuplicateLeadingBlank(2, "\nnext\n"), "next\n");
  assert.equal(trimDuplicateLeadingBlank(3, "\nnext\n"), "next\n");
  assert.equal(trimDuplicateLeadingBlank(2, "next\n"), "next\n");

  assert.equal(countTrailingNewlines(0, "hello\n"), 1);
  assert.equal(countTrailingNewlines(1, "\n"), 2);
  assert.equal(countTrailingNewlines(1, "\r\n"), 2);
  assert.equal(countTrailingNewlines(2, "ok\r\n"), 1);
  assert.equal(countTrailingNewlines(2, "partial"), 0);
});
