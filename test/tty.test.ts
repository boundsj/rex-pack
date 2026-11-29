import assert from "node:assert/strict";
import { test } from "node:test";
import { displayWidth } from "../src/host/format.ts";
import { PaneWriter, type PaneStream } from "../src/host/tty.ts";

function fakeStream(opts: { isTTY?: boolean; columns?: number } = {}) {
  const writes: string[] = [];
  const stream: PaneStream = {
    isTTY: opts.isTTY,
    columns: opts.columns,
    write(chunk: string) {
      writes.push(chunk);
      return true;
    },
  };
  return {
    stream,
    writes,
    all: () => writes.join(""),
    last: () => writes.at(-1),
    reset: () => { writes.length = 0; },
  };
}

test("PaneWriter performs single-line atomic erase/redraw and commit preserves live line below", () => {
  const s = fakeStream({ isTTY: true, columns: 80 });
  const pane = new PaneWriter(s.stream);

  pane.updateLive([" ⠋ working · 0.1s"]);
  assert.equal(s.writes.length, 1);
  assert.equal(s.last(), " ⠋ working · 0.1s");
  assert(!s.last()!.includes("\x1b[1A"));

  pane.updateLive([" ⠙ working · 0.2s"]);
  assert.equal(s.writes.length, 2);
  assert.equal(s.last(), "\r\x1b[2K ⠙ working · 0.2s");

  pane.commit("   ✅ Read src/a.ts\n");
  assert.equal(s.writes.length, 3);
  assert.equal(s.last(), "\r\x1b[2K   ✅ Read src/a.ts\n ⠙ working · 0.2s");

  // Commit without trailing newline still places live line on its own row below.
  pane.commit("no-newline");
  assert.equal(s.writes.length, 4);
  assert.equal(s.last(), "\r\x1b[2Kno-newline\n ⠙ working · 0.2s");

  pane.clearLive();
  assert.equal(s.writes.length, 5);
  assert.equal(s.last(), "\r\x1b[2K");
});

test("PaneWriter pauseLive, resumeLive, clearLive, and stop manage live visibility cleanly", () => {
  const s = fakeStream({ isTTY: true, columns: 80 });
  const pane = new PaneWriter(s.stream);

  pane.updateLive([" ⠋ step 1"]);
  assert.equal(s.writes.length, 1);

  pane.pauseLive();
  assert.equal(s.writes.length, 2);
  assert.equal(s.last(), "\r\x1b[2K");

  // While paused, updateLive records desired lines without writing, and commit writes directly.
  pane.updateLive([" ⠙ step 2"]);
  assert.equal(s.writes.length, 2);
  pane.commit("permanent line\n");
  assert.equal(s.writes.length, 3);
  assert.equal(s.last(), "permanent line\n");

  // resumeLive draws the latest desired line once; repeated resumeLive is a no-op.
  pane.resumeLive();
  assert.equal(s.writes.length, 4);
  assert.equal(s.last(), " ⠙ step 2");
  pane.resumeLive();
  assert.equal(s.writes.length, 4);

  // clearLive erases and clears desired lines so pause+resume does not restore stale lines.
  pane.clearLive();
  assert.equal(s.writes.length, 5);
  assert.equal(s.last(), "\r\x1b[2K");
  pane.pauseLive();
  pane.resumeLive();
  assert.equal(s.writes.length, 5);

  // stop erases active live lines and blocks subsequent live updates.
  pane.updateLive([" ⠹ step 3"]);
  assert.equal(s.writes.length, 6);
  pane.stop();
  assert.equal(s.writes.length, 7);
  assert.equal(s.last(), "\r\x1b[2K");
  pane.updateLive([" ⠸ ignored"]);
  pane.resumeLive();
  assert.equal(s.writes.length, 7);
  pane.commit("final notice\n");
  assert.equal(s.writes.length, 8);
  assert.equal(s.last(), "final notice\n");
});

test("PaneWriter safe resize shrinks 1-line and 2-line footers without cursor-up into permanent rows", () => {
  // 1-line footer overflowing new width: must not cursor-up, advances cleanly with \r\x1b[2K\n.
  const s1 = fakeStream({ isTTY: true, columns: 80 });
  const p1 = new PaneWriter(s1.stream);
  p1.commit("PERMANENT_LINE_ABOVE\n");
  p1.updateLive(["a".repeat(45)]);
  s1.reset();

  p1.resize(25);
  assert.equal(s1.writes.length, 1);
  const w1 = s1.last()!;
  assert(!w1.includes("\x1b[1A"), `must not cursor-up on ambiguous 1-line shrink: ${JSON.stringify(w1)}`);
  assert(w1.startsWith("\r\x1b[2K\n"), w1);
  const redrawn1 = w1.slice("\r\x1b[2K\n".length);
  assert(displayWidth(redrawn1) <= 24, `expected <= 24 cols, got ${displayWidth(redrawn1)}`);

  // 2-line footer where line 1 overflows new width: must NOT emit \x1b[1A into permanent rows above.
  const s2 = fakeStream({ isTTY: true, columns: 80 });
  const p2 = new PaneWriter(s2.stream);
  p2.commit("PERMANENT_LINE_ABOVE\n");
  p2.updateLive(["x".repeat(40), "short status"]);
  s2.reset();

  p2.resize(25);
  assert.equal(s2.writes.length, 1);
  const w2 = s2.last()!;
  assert(!w2.includes("\x1b[1A"), `must not cursor-up on ambiguous 2-line shrink: ${JSON.stringify(w2)}`);
  assert(w2.startsWith("\r\x1b[2K\n"), w2);
  const redrawn2 = w2.slice("\r\x1b[2K\n".length).split("\n");
  assert.equal(redrawn2.length, 2);
  for (const row of redrawn2) {
    assert(displayWidth(row) <= 24, `expected <= 24 cols, got ${displayWidth(row)}`);
  }

  // 2-line footer where all written widths fit in newColumns: safe normal erase with 1 cursor-up.
  const s3 = fakeStream({ isTTY: true, columns: 80 });
  const p3 = new PaneWriter(s3.stream);
  p3.updateLive(["short 1", "short 2"]);
  s3.reset();

  p3.resize(30);
  assert.equal(s3.writes.length, 1);
  assert.equal(s3.last(), "\r\x1b[2K\x1b[1A\r\x1b[2Kshort 1\nshort 2");

  // Growing width erases normally and expands live content.
  s3.reset();
  p3.updateLive(["z".repeat(40)]);
  assert(displayWidth(s3.last()!.replace("\r\x1b[2K\x1b[1A\r\x1b[2K", "")) <= 29);
  s3.reset();
  p3.resize(60);
  assert.equal(s3.writes.length, 1);
  assert.equal(s3.last(), `\r\x1b[2K${"z".repeat(40)}`);

  // Shrinking an overflowing line below 20 cols suppresses without cursor-up.
  s3.reset();
  p3.resize(15);
  assert.equal(s3.writes.length, 1);
  assert.equal(s3.last(), "\r\x1b[2K\n");
  assert(!s3.last()!.includes("\x1b[1A"));

  // Resizing when no live lines are active only updates columns with 0 writes.
  s3.reset();
  p3.resize(50);
  assert.equal(s3.writes.length, 0);
});

test("PaneWriter suppresses live output when columns is unknown or below 20 and renders at 20", () => {
  const unknown = fakeStream({ isTTY: true });
  const pUnknown = new PaneWriter(unknown.stream);
  pUnknown.updateLive([" ⠋ working"]);
  assert.equal(unknown.writes.length, 0);

  const narrow = fakeStream({ isTTY: true, columns: 19 });
  const pNarrow = new PaneWriter(narrow.stream);
  pNarrow.updateLive([" ⠋ working"]);
  assert.equal(narrow.writes.length, 0);

  const minCols = fakeStream({ isTTY: true, columns: 20 });
  const pMin = new PaneWriter(minCols.stream);
  pMin.updateLive([" ⠋ working · 0.1s · 12 actions"]);
  assert.equal(minCols.writes.length, 1);
  assert(displayWidth(minCols.last()!) <= 19);
});

test("PaneWriter normalizes LF, CR, TAB, and unsafe controls to 1 physical row while keeping SGR colors", () => {
  const s = fakeStream({ isTTY: true, columns: 40 });
  const pane = new PaneWriter(s.stream, { utf8: true });

  pane.updateLive([" \x1b[36m⠋\x1b[0m line1\nline2\tcol\r\x07\x1b[2Jend"]);
  assert.equal(s.writes.length, 1);
  const written = s.last()!;
  assert(!written.includes("\n"), `must not contain LF: ${JSON.stringify(written)}`);
  assert(!written.includes("\r"), `must not contain CR: ${JSON.stringify(written)}`);
  assert(!written.includes("\t"), `must not contain TAB: ${JSON.stringify(written)}`);
  assert(!written.includes("\x07"), `must not contain BEL: ${JSON.stringify(written)}`);
  assert(!written.includes("\x1b[2J"), `must strip non-SGR escape: ${JSON.stringify(written)}`);
  assert(written.includes("\x1b[36m⠋\x1b[0m"), `must preserve valid SGR: ${JSON.stringify(written)}`);
  assert(displayWidth(written) <= 39, `exceeded columns-1: ${displayWidth(written)}`);
});

test("PaneWriter non-TTY mode is append-only with zero cursor escapes", () => {
  const s = fakeStream({ isTTY: false, columns: 80 });
  const pane = new PaneWriter(s.stream);

  assert.equal(pane.isTTY, false);
  pane.updateLive([" ⠋ working"]);
  pane.pauseLive();
  pane.resumeLive();
  pane.resize(40);
  pane.clearLive();
  assert.equal(s.writes.length, 0);

  pane.commit("header\n");
  pane.commit("action\n");
  pane.stop();
  assert.deepEqual(s.writes, ["header\n", "action\n"]);
  assert(!s.all().includes("\x1b["));
});

test("PaneWriter deduplicates leading blank lines across direct and queued commits while honoring raw line breaks", () => {
  // Separate commits: chunk ending in \n\n followed by chunk starting with \n collapses to \n\n.
  const s1 = fakeStream({ isTTY: false, columns: 80 });
  const p1 = new PaneWriter(s1.stream);
  p1.commit("   💬 Checking files.\n\n");
  p1.commit("\n   ✅ Read src/a.ts\n");
  assert.equal(s1.all(), "   💬 Checking files.\n\n   ✅ Read src/a.ts\n");
  assert(!s1.all().includes("\n\n\n"));

  // Queued commits flushed via commitAll apply the same rule atomically across chunk boundaries.
  const s2 = fakeStream({ isTTY: true, columns: 80 });
  const p2 = new PaneWriter(s2.stream);
  p2.updateLive([" ⠋ working"]);
  s2.reset();
  p2.commitAll(["   💬 Checking files.\n\n", "\n   ✅ Read src/a.ts\n"]);
  assert.equal(s2.writes.length, 1);
  assert.equal(s2.last(), "\r\x1b[2K   💬 Checking files.\n\n   ✅ Read src/a.ts\n ⠋ working");

  // External user echo resets trailing newline state, and commitRaw writes raw line breaks unconditionally.
  const s3 = fakeStream({ isTTY: false, columns: 80 });
  const p3 = new PaneWriter(s3.stream);
  p3.commit("card\n\n");
  p3.noteExternalOutput("y\r\n");
  p3.commit("\nnext\n");
  assert.equal(s3.all(), "card\n\n\nnext\n");

  const s4 = fakeStream({ isTTY: false, columns: 80 });
  const p4 = new PaneWriter(s4.stream);
  p4.commit("card\n\n");
  p4.commitRaw("\n");
  assert.equal(s4.all(), "card\n\n\n");
});
