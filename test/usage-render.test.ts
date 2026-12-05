import assert from "node:assert/strict";
import { test } from "node:test";
import { displayWidth } from "../src/host/format.ts";
import { chartOptions, renderUsageChart } from "../src/usage/render.ts";
import type { ChartOptions } from "../src/usage/render.ts";
import {
  UsageReportSchema,
  formatTimeout,
  isUsageProvider,
  makeWindow,
  makeWindowFromFraction,
  normalizeTimestamp,
  safeLabel,
  sanitizeConfigText,
  unknownReading,
  windowNames,
} from "../src/usage/types.ts";
import type { UsageGroup, UsageReport, UsageWindow } from "../src/usage/types.ts";

const NOW = Date.parse("2026-11-29T21:55:00.000Z");
const TZ = "America/Los_Angeles";

function win(id: string, label: string, used: number, resetsAt: string | null, mins: number | null = 10080): UsageWindow {
  const w = makeWindow({
    id,
    label,
    kind: mins === 300 ? "5h" : "weekly",
    durationMins: mins,
    scope: null,
    usedPercent: used,
    resetsAt,
  });
  assert.ok(w);
  return w;
}

function group(partial: Partial<UsageGroup> & Pick<UsageGroup, "title" | "provider">): UsageGroup {
  const windows = partial.windows ?? [];
  return {
    status: "ok",
    plan: null,
    windows,
    reason: null,
    source: null,
    readAt: "2026-11-29T21:55:00.400Z",
    asOf: null,
    flags: [],
    workers: [{ name: partial.title, model: "cli-default" }],
    minLeftPercent: windows.length ? Math.min(...windows.map((w) => w.leftPercent)) : null,
    ...partial,
  };
}

const RESET = "2026-12-03T19:59:59.874Z"; // Thu 11:59 AM Pacific

function fixture(): UsageReport {
  return {
    version: 1,
    generatedAt: "2026-11-29T21:55:00.000Z",
    groups: [
      group({
        title: "claude",
        provider: "claude",
        plan: "Claude Ultra",
        source: "Claude SDK",
        windows: [win("seven_day", "weekly", 10, RESET), win("model:1", "Fable wk", 0, "2026-12-03T20:00:00.000Z")],
        workers: [
          { name: "claude", model: "cli-default" },
          { name: "opus", model: "claude-opus-5-5" },
          { name: "sonnet", model: "cli-default" },
        ],
      }),
      group({
        title: "codex",
        provider: "codex",
        plan: "ChatGPT Pro",
        source: "codex app-server",
        status: "partial",
        reason: "some usage windows were unavailable.",
        flags: ["blocked"],
        windows: [win("codex:primary", "weekly", 100.5, RESET), win("codex:2", "5-hour", 99.5, null, 300)],
      }),
      group({
        title: "agy",
        provider: "agy",
        source: "agy /usage",
        windows: [
          win("agy:gemini:5h", "Gemini 5h", 14, "2026-11-30T02:12:00.000Z", 300),
          win("agy:gemini:weekly", "Gemini wk", 65, RESET),
          win("agy:3p:5h", "Claude+GPT 5h", 0, null, 300),
          win("agy:3p:weekly", "Claude+GPT wk", 0, null),
        ],
        flags: ["cached", "stale"],
        asOf: "2026-11-29T21:40:00.000Z",
      }),
      group({
        title: "grok",
        provider: "grok",
        status: "unknown",
        source: "grok usage",
        reason: "grok shows plan usage only inside its TUI (/usage).",
      }),
      group({
        title: "muse",
        provider: "muse",
        plan: "Muse Code Précis ✓",
        source: "muse usage",
        windows: [win("muse:window", "window", 65, RESET, null)],
      }),
      group({ title: "inkling", provider: "pi", status: "local", plan: "pi, local", source: "config" }),
    ],
  };
}

function opts(over: Partial<ChartOptions> = {}): ChartOptions {
  return { width: 80, color: false, utf8: true, timeZone: TZ, now: NOW, ...over };
}

const WIDTHS = [16, 24, 32, 40, 50, 60, 80, 120, 200];

test("fixture satisfies the strict report schema", () => {
  UsageReportSchema.parse(fixture());
  assert.throws(() => UsageReportSchema.parse({ ...fixture(), extra: 1 }));
});

test("renders at every width without throwing and never overflows", () => {
  for (const width of WIDTHS) {
    for (const utf8 of [true, false]) {
      const out = renderUsageChart(fixture(), opts({ width, utf8 }));
      for (const line of out.split("\n")) {
        assert.ok(displayWidth(line) <= width, `w=${width} utf8=${utf8}: "${line}"`);
        assert.ok(displayWidth(line) <= 100);
      }
    }
  }
});

test("tiny widths and empty reports do not throw", () => {
  for (const width of [1, 2, 4, 8, 10, 12]) {
    const out = renderUsageChart(fixture(), opts({ width }));
    for (const line of out.split("\n")) assert.ok(displayWidth(line) <= width);
  }
  const empty = renderUsageChart({ version: 1, generatedAt: "x", groups: [] }, opts());
  assert.match(empty, /no workers/);
});

test("reset clock time survives narrow widths", () => {
  for (const width of [24, 32]) {
    const out = renderUsageChart(fixture(), opts({ width }));
    assert.match(out, /Thu 11:59 AM/, `w=${width}`);
    assert.ok(!/Th…/.test(out));
  }
});

test("full mode aligns bars to one column", () => {
  const out = renderUsageChart(fixture(), opts({ width: 100, utf8: false }));
  const cols = out
    .split("\n")
    .filter((l) => /^ {2}(weekly|Fable wk|5-hour|Gemini|Claude\+GPT|window)/.test(l))
    .map((l) => l.search(/[#-]{4}/));
  assert.ok(cols.length >= 8);
  assert.equal(new Set(cols).size, 1, JSON.stringify(cols));
});

test("out budget at narrow full width and out marker", () => {
  const full = renderUsageChart(fixture(), opts({ width: 80 }));
  assert.match(full, /0% left out/);
  assert.match(full, /<1% left/);
  const compact = renderUsageChart(fixture(), opts({ width: 60 }));
  assert.match(compact, /0% out/);
  assert.match(compact, /<1%/);
});

test("percent never overstates and 0.58 prints 58%", () => {
  const w = makeWindowFromFraction({
    id: "a", label: "x", kind: "weekly", durationMins: 10080, scope: null, resetsAt: null, remainingFraction: 0.58,
  });
  const out = renderUsageChart(
    { version: 1, generatedAt: "x", groups: [group({ title: "agy", provider: "agy", windows: [w!] })] },
    opts(),
  );
  assert.match(out, /58% left/);
});

test("color on emits green, yellow, red by remaining percent; off emits none", () => {
  const one = (used: number) => ({
    version: 1 as const,
    generatedAt: "x",
    groups: [group({ title: "agy", provider: "agy", windows: [win("w", "weekly", used, null)] })],
  });
  assert.match(renderUsageChart(one(10), opts({ color: true })), /\x1b\[32m/);
  assert.match(renderUsageChart(one(65), opts({ color: true })), /\x1b\[33m/);
  assert.match(renderUsageChart(one(90), opts({ color: true })), /\x1b\[31m/);
  assert.ok(!renderUsageChart(fixture(), opts({ color: false })).includes("\x1b"));
  const colored = renderUsageChart(fixture(), opts({ color: true }));
  for (const line of colored.split("\n")) assert.ok(displayWidth(line) <= 80);
});

test("ascii mode is strictly printable ASCII", () => {
  for (const width of WIDTHS) {
    const out = renderUsageChart(fixture(), opts({ width, utf8: false, color: false }));
    assert.match(out, /^[\n\x20-\x7e]*$/, `w=${width}`);
  }
  const out = renderUsageChart(fixture(), opts({ utf8: false }));
  assert.ok(out.includes("Muse Code Pr?cis") || out.includes("Muse Code Precis"));
});

test("header shows readAt and asOf when it differs by more than a minute", () => {
  const out = renderUsageChart(fixture(), opts({ width: 100 }));
  assert.match(out, /agy .*agy \/usage · 1:55 PM \(as of 1:40 PM\)/);
  assert.match(out, /claude .*Claude SDK · 1:55 PM$/m);
  assert.match(out, /cached {2}stale/);
  assert.match(out, /blocked/);
});

test("also line lists other workers with explicit models", () => {
  const out = renderUsageChart(fixture(), opts());
  assert.match(out, /also opus \(claude-opus-5-5\), sonnet/);
});

test("non-ASCII plan survives in utf8 mode", () => {
  assert.match(renderUsageChart(fixture(), opts({ width: 100 })), /Précis ✓/);
});

test("reset days are computed across the calendar midnight in the target zone", () => {
  // 2026-11-30 07:30Z = Nov 29 11:30 PM PST; 08:30Z = Nov 30 12:30 AM PST.
  const now = Date.parse("2026-11-30T07:30:00.000Z");
  const g = group({
    title: "agy",
    provider: "agy",
    windows: [win("a", "before", 10, "2026-11-30T07:45:00.000Z"), win("b", "after", 10, "2026-11-30T08:30:00.000Z")],
  });
  const out = renderUsageChart({ version: 1, generatedAt: "x", groups: [g] }, opts({ now, width: 100 }));
  assert.match(out, /before.*resets 11:45 PM/);
  assert.match(out, /after.*resets Mon 12:30 AM/);
  const far = group({ title: "agy", provider: "agy", windows: [win("c", "far", 10, "2026-12-20T20:00:00.000Z")] });
  assert.match(renderUsageChart({ version: 1, generatedAt: "x", groups: [far] }, opts({ now, width: 100 })), /resets Dec 20 12:00 PM/);
});

test("invalid time zone falls back instead of throwing", () => {
  assert.doesNotThrow(() => renderUsageChart(fixture(), opts({ timeZone: "Not/AZone" })));
});

test("golden 80-column ASCII output", () => {
  const g = group({
    title: "claude",
    provider: "claude",
    plan: "Claude Ultra",
    source: "Claude SDK",
    windows: [win("seven_day", "weekly", 10, RESET), win("model:1", "Fable wk", 0, RESET)],
    workers: [{ name: "claude", model: "cli-default" }, { name: "opus", model: "cli-default" }],
  });
  const out = renderUsageChart({ version: 1, generatedAt: "x", groups: [g] }, opts({ utf8: false }));
  const lines = out.split("\n");
  assert.equal(lines[0], "rex-pack usage" + " ".repeat(80 - 14 - 13) + "as of 1:55 PM");
  assert.equal(lines[2], "claude  (Claude Ultra)" + " ".repeat(80 - 22 - 20) + "Claude SDK - 1:55 PM");
  assert.equal(lines[3], "  weekly    " + "#".repeat(32) + "-".repeat(4) + "   90% left  resets Thu 11:59 AM");
  assert.equal(lines[4], "  Fable wk  " + "#".repeat(36) + "  100% left  resets Thu 11:59 AM");
  assert.equal(lines[5], "  also opus");
});

test("chartOptions: width", () => {
  assert.equal(chartOptions({}, { isTTY: true, columns: 133 }).width, 133);
  assert.equal(chartOptions({ COLUMNS: "70" }, { isTTY: false, columns: 133 }).width, 70);
  assert.equal(chartOptions({ COLUMNS: "abc" }, {}).width, 80);
  assert.equal(chartOptions({ COLUMNS: "0" }, {}).width, 80);
  assert.equal(chartOptions({ COLUMNS: "70" }, { isTTY: true }).width, 70);
});

test("chartOptions: non-TTY defaults to plain ASCII without color", () => {
  const o = chartOptions({ LANG: "en_US.UTF-8" }, { isTTY: false });
  assert.deepEqual([o.color, o.utf8], [false, false]);
  const t = chartOptions({ LANG: "en_US.UTF-8", TERM: "xterm" }, { isTTY: true, columns: 90 });
  assert.deepEqual([t.color, t.utf8], [true, true]);
  assert.equal(chartOptions({ LANG: "C" }, { isTTY: true }).utf8, false);
  assert.equal(chartOptions({ TERM: "dumb" }, { isTTY: true }).color, false);
});

test("chartOptions: color and ascii precedence", () => {
  const tty = { isTTY: true };
  const pipe = { isTTY: false };
  assert.equal(chartOptions({ FORCE_COLOR: "1" }, pipe).color, true);
  assert.equal(chartOptions({ FORCE_COLOR: "0" }, tty).color, true); // "0" ignored, TTY default
  assert.equal(chartOptions({ FORCE_COLOR: "0" }, pipe).color, false);
  assert.equal(chartOptions({ FORCE_COLOR: "1", NO_COLOR: "1" }, tty).color, false);
  assert.equal(chartOptions({ FORCE_COLOR: "1", NO_COLOR: "" }, pipe).color, true);
  assert.equal(chartOptions({ FORCE_COLOR: "1" }, tty, { noColor: true }).color, false);
  assert.equal(chartOptions({ TERM: "xterm" }, tty, { ascii: true }).color, false);
  assert.equal(chartOptions({ FORCE_COLOR: "1" }, tty, { ascii: true }).color, true);
  assert.equal(chartOptions({ FORCE_COLOR: "1" }, tty, { ascii: true, noColor: true }).color, false);
  assert.equal(chartOptions({ LANG: "en_US.UTF-8" }, tty, { ascii: true }).utf8, false);
});

test("makeWindow clamps, rounds, and rejects bad input", () => {
  const base = { id: "a", label: "x", kind: "weekly" as const, durationMins: null, scope: null, resetsAt: null };
  assert.equal(makeWindow({ ...base, usedPercent: 150 })?.leftPercent, 0);
  assert.equal(makeWindow({ ...base, usedPercent: 150 })?.usedPercent, 150);
  assert.equal(makeWindow({ ...base, usedPercent: 0 })?.leftPercent, 100);
  assert.equal(makeWindow({ ...base, usedPercent: 42 })?.leftPercent, 58);
  assert.equal(makeWindow({ ...base, usedPercent: 33.333333333 })?.leftPercent, 66.67);
  assert.equal(makeWindow({ ...base, usedPercent: Number.NaN }), null);
  assert.equal(makeWindow({ ...base, usedPercent: Infinity }), null);
  assert.equal(makeWindow({ ...base, usedPercent: -1 }), null);
});

test("makeWindowFromFraction avoids float artifacts and rejects out-of-range", () => {
  const base = { id: "a", label: "x", kind: "weekly" as const, durationMins: null, scope: null, resetsAt: null };
  const w = makeWindowFromFraction({ ...base, remainingFraction: 0.58 });
  assert.equal(w?.leftPercent, 58);
  assert.equal(w?.usedPercent, 42);
  assert.equal(makeWindowFromFraction({ ...base, remainingFraction: 1 })?.usedPercent, 0);
  assert.equal(makeWindowFromFraction({ ...base, remainingFraction: 0 })?.leftPercent, 0);
  for (const bad of [-0.01, 1.01, Number.NaN, Infinity]) {
    assert.equal(makeWindowFromFraction({ ...base, remainingFraction: bad }), null);
  }
});

test("windowNames", () => {
  assert.deepEqual(windowNames(300), ["5h", "5-hour", "5h"]);
  assert.deepEqual(windowNames(1440), ["daily", "daily", "day"]);
  assert.deepEqual(windowNames(10080), ["weekly", "weekly", "wk"]);
  assert.deepEqual(windowNames(null), ["other", "window", "win"]);
  assert.deepEqual(windowNames(120), ["other", "2h", "2h"]);
  assert.deepEqual(windowNames(4320), ["other", "3d", "3d"]);
});

test("normalizeTimestamp", () => {
  assert.equal(normalizeTimestamp(1_796_000_000, "epoch_s"), "2026-11-30T00:53:20.000Z");
  assert.equal(normalizeTimestamp(1_796_000_000_000, "epoch_ms"), "2026-11-30T00:53:20.000Z");
  assert.equal(normalizeTimestamp("2026-12-03T15:26:58Z", "iso"), "2026-12-03T15:26:58.000Z");
  assert.equal(normalizeTimestamp("2026-12-03T15:26:58Z"), "2026-12-03T15:26:58.000Z");
  assert.equal(normalizeTimestamp("1970-01-01T00:00:00Z"), null);
  assert.equal(normalizeTimestamp(0, "epoch_s"), null);
  assert.equal(normalizeTimestamp(1e20, "epoch_ms"), null);
  assert.equal(normalizeTimestamp(Number.NaN, "epoch_ms"), null);
  assert.equal(normalizeTimestamp(Infinity, "epoch_s"), null);
  assert.equal(normalizeTimestamp(4_200_000_000, "epoch_s"), null);
  assert.equal(normalizeTimestamp("garbage"), null);
  assert.equal(normalizeTimestamp({}), null);
  assert.equal(normalizeTimestamp(null, "iso"), null);
});

test("safeLabel keeps normal labels and rejects secret or path shapes", () => {
  assert.equal(safeLabel("Gemini Models"), "Gemini Models");
  assert.equal(safeLabel("Claude Ultra"), "Claude Ultra");
  assert.equal(safeLabel("  Muse\nCode\u202e High \x1b[31mUsage\x1b[0m"), "Muse Code High Usage");
  assert.ok((safeLabel("word ".repeat(20))?.length ?? 99) <= 40);
  assert.equal(safeLabel("Précis"), "Précis");
  for (const bad of [
    "person@example.test",
    "123e4567-e89b-12d3-a456-426614174000",
    "sk-test-abcdef",
    "ghp_abcdef",
    "eyJhbGciOiJIUzI1NiJ9",
    "deadbeefdeadbeefdeadbeefdeadbeef",
    "Abc123Def456Ghi789Jkl012",
    "https://example.test/x",
    "/Users/jesse/.ssh",
    "~/secret",
    "C:\\Users\\x",
    "",
    "   ",
  ]) {
    assert.equal(safeLabel(bad), null, bad);
  }
  assert.equal(safeLabel(42), null);
  assert.equal(safeLabel(null), null);
});

test("sanitizeConfigText redacts secrets and bounds length", () => {
  assert.equal(sanitizeConfigText("claude-opus-5-5"), "claude-opus-5-5");
  assert.equal(sanitizeConfigText("openai/gpt-5"), "openai/gpt-5");
  assert.equal(sanitizeConfigText("person@example.test"), "[redacted]");
  assert.equal(sanitizeConfigText("123e4567-e89b-12d3-a456-426614174000"), "[redacted]");
  assert.equal(sanitizeConfigText("sk-test-abcdef"), "[redacted]");
  assert.equal(sanitizeConfigText("deadbeefdeadbeefdeadbeefdeadbeef"), "[redacted]");
  assert.equal(sanitizeConfigText("a\nb\x1b[31mc\u202ed"), "a bcd");
  assert.equal(sanitizeConfigText("x ".repeat(50)).length <= 40, true);
});

test("unknownReading, formatTimeout, isUsageProvider", () => {
  const r = unknownReading("nope", "src", "2026-11-29T21:55:00.000Z");
  assert.deepEqual(r, {
    status: "unknown", plan: null, windows: [], reason: "nope", source: "src",
    readAt: "2026-11-29T21:55:00.000Z", asOf: null, flags: [],
  });
  assert.equal(unknownReading("x").source, null);
  assert.equal(formatTimeout(20000), "20s");
  assert.equal(formatTimeout(500), "500ms");
  assert.equal(formatTimeout(90000), "1m30s");
  assert.equal(formatTimeout(120000), "2m");
  assert.equal(isUsageProvider("agy"), true);
  assert.equal(isUsageProvider("opencode"), true);
  assert.equal(isUsageProvider("gemini"), false);
});

test("opencode group renders with its accent and unknown reason", () => {
  const report: UsageReport = {
    version: 1,
    generatedAt: "2026-11-29T21:55:00.000Z",
    groups: [group({
      title: "opencode",
      provider: "opencode",
      status: "unknown",
      source: "opencode usage",
      reason: "opencode doesn't report usage.",
    })],
  };
  const plain = renderUsageChart(report, opts());
  assert.match(plain, /opencode/);
  assert.match(plain, /unknown: opencode doesn't report usage\./);
  for (const line of plain.split("\n")) assert.ok(displayWidth(line) <= 80);
  assert.ok(renderUsageChart(report, opts({ color: true })).includes("\x1b[1;38;5;75m"));
});

test("20-char alphabetic tokens are rejected and redacted; real names pass", () => {
  assert.equal(safeLabel("ABCDEFGHIJKLMNOPQRST"), null);
  assert.equal(sanitizeConfigText("ABCDEFGHIJKLMNOPQRST"), "[redacted]");
  for (const ok of [
    "Claude Ultra", "ChatGPT Pro", "Muse Code High Usage", "claude-opus-5-5", "claude-sonnet-5-5",
    "gpt-6.2-sol", "gemini-4-neon-high", "muse-wonder-1.0",
  ]) {
    assert.equal(safeLabel(ok), ok, ok);
    assert.equal(sanitizeConfigText(ok), ok, ok);
  }
});

test("normalizeTimestamp validates calendar dates and requires a zone", () => {
  assert.equal(normalizeTimestamp("2026-02-31T12:00:00Z", "iso"), null);
  assert.equal(normalizeTimestamp("2026-13-01T12:00:00Z", "iso"), null);
  assert.equal(normalizeTimestamp("2026-11-29T24:00:00Z", "iso"), null);
  assert.equal(normalizeTimestamp("2026-11-29T12:00:00", "iso"), null);
  assert.equal(normalizeTimestamp("2026-11-29", "iso"), null);
  assert.equal(normalizeTimestamp("2026-11-29T12:00:00-08:00", "iso"), "2026-11-29T20:00:00.000Z");
  assert.equal(normalizeTimestamp("2026-11-29T12:00:00.5+0100", "iso"), "2026-11-29T11:00:00.500Z");
});

test("narrow widths keep blocked, stale, cached flags and read time visible", () => {
  const report: UsageReport = {
    version: 1,
    generatedAt: "2026-11-29T21:55:00.000Z",
    groups: [
      group({
        title: "codex",
        provider: "codex",
        plan: "ChatGPT Pro",
        source: "codex app-server",
        flags: ["blocked", "stale", "cached"],
        asOf: "2026-11-29T21:40:00.000Z",
        windows: [win("codex:primary", "weekly", 10, RESET)],
      }),
    ],
  };
  for (const width of [24, 32]) {
    const out = renderUsageChart(report, opts({ width }));
    for (const word of ["blocked", "stale", "cached", "1:55 PM"]) assert.ok(out.includes(word), `${word} w=${width}\n${out}`);
    for (const line of out.split("\n")) assert.ok(displayWidth(line) <= width, `${line} w=${width}`);
  }
});

test("far reset clock survives a 12-column width", () => {
  const report: UsageReport = {
    version: 1,
    generatedAt: "2026-11-29T21:55:00.000Z",
    groups: [group({ title: "claude", provider: "claude", windows: [win("w", "weekly", 10, "2026-12-10T20:00:00.000Z")] })],
  };
  const out = renderUsageChart(report, opts({ width: 12 }));
  assert.ok(out.includes("12:00 PM"), out);
  assert.ok(out.includes("Dec 10"), out);
  for (const line of out.split("\n")) assert.ok(displayWidth(line) <= 12, line);
});
