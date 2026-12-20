import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { Config } from "../../src/config.ts";
import type { PlaybookListing } from "../../src/playbooks.ts";
import { runPlaybooksTui, type TuiStdin, type TuiStdout } from "../../src/playbooks-tui.ts";
import { stripTerminalEscapes } from "../../src/ui/format.ts";

class FakeStdin extends PassThrough implements TuiStdin {
  isTTY = true;
  isRaw = false;
  rawHistory: boolean[] = [];
  setRawMode(mode: boolean): void {
    this.isRaw = mode;
    this.rawHistory.push(mode);
  }
}

class FakeStdout extends EventEmitter implements TuiStdout {
  isTTY = true;
  columns = 100;
  rows = 24;
  chunks: string[] = [];
  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }
  plain(): string {
    return stripTerminalEscapes(this.chunks.join(""));
  }
  lastFramePlain(): string {
    const joined = this.chunks.join("");
    const parts = joined.split("\x1b[H");
    return stripTerminalEscapes(parts.at(-1) ?? "");
  }
}

const SAMPLE_MD = [
  "---",
  "description: Multi-model code review",
  "roles:",
  "  reviewer: { worker: claude, model: claude-opus-4-6, effort: high }",
  "  checker: { worker: codex }",
  "---",
  "",
  "# Review Playbook",
  "",
  "Run `reviewer` and `checker` in parallel.",
  "",
  "- Check **correctness** and edge cases",
  "- Summarize findings",
  ...Array.from({ length: 25 }, (_, i) => `Detail line ${i + 1} for scrolling verification.`),
].join("\n");

const LISTING: PlaybookListing = {
  dir: "/home/dev/.config/rex-pack/playbooks",
  repo: "/home/dev/app",
  warnings: [],
  playbooks: [
    {
      name: "default",
      scope: "global",
      repo: null,
      here: true,
      description: "Everyday delegation defaults",
      path: "/home/dev/.config/rex-pack/playbooks/default.md",
      roles: {},
      wins: true,
      shadowed_by: null,
      errors: [],
    },
    {
      name: "review",
      scope: "project",
      repo: "/home/dev/app",
      here: true,
      description: "Multi-model code review",
      path: "/home/dev/.config/rex-pack/playbooks/app--review.md",
      roles: {
        reviewer: { worker: "claude", model: "claude-opus-4-6", effort: "high" },
        checker: { worker: "codex" },
        fast: { worker: "agy", speed: "fast" },
      },
      wins: true,
      shadowed_by: null,
      errors: [],
    },
    {
      name: "broken",
      scope: null,
      repo: null,
      here: false,
      description: null,
      path: "/home/dev/.config/rex-pack/playbooks/broken.md",
      roles: {},
      wins: false,
      shadowed_by: null,
      errors: ['line 2: expected "key: value"'],
    },
  ],
};

const CONFIG: Config = {
  workers: {
    codex: { model: "gpt-5.4" },
  },
};

const waitTick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("playbooks TUI navigates table, drills into models, reads markdown, and exits cleanly", async () => {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  const files: Record<string, string> = {
    "/home/dev/.config/rex-pack/playbooks/app--review.md": SAMPLE_MD,
  };

  const run = runPlaybooksTui({
    listing: LISTING,
    config: CONFIG,
    stdin,
    stdout,
    env: { HOME: "/home/dev", LANG: "en_US.UTF-8" },
    readFile: (path) => {
      const content = files[path];
      if (content === undefined) throw new Error("ENOENT");
      return content;
    },
  });

  await waitTick();
  const listFrame = stdout.lastFramePlain();
  assert.match(listFrame, /rex-pack playbooks/);
  assert.match(listFrame, /3 playbooks/);
  assert.match(listFrame, /default/);
  assert.match(listFrame, /Everyday delegation defaults/);
  assert.match(listFrame, /review/);
  assert.match(listFrame, /Multi-model code review/);

  // Navigate down to "review" and press Enter to drill into detail view.
  stdin.write("\x1b[B");
  await waitTick();
  stdin.write("\r");
  await waitTick();
  const detailFrame = stdout.lastFramePlain();
  assert.match(detailFrame, /MODELS & ROLES/);
  assert.match(detailFrame, /reviewer/);
  assert.match(detailFrame, /claude-opus-4-6/);
  assert.match(detailFrame, /gpt-5\.4 \(default\)/);
  assert.match(detailFrame, /CLI default/);
  assert.match(detailFrame, /Read app--review\.md/);

  // Press Enter again to drill into the markdown reader.
  stdin.write("\r");
  await waitTick();
  const mdFrame = stdout.lastFramePlain();
  assert.match(mdFrame, /app--review\.md/);
  assert.match(mdFrame, /Review Playbook/);
  assert.match(mdFrame, /front matter/);

  // Scroll to bottom with G, then back to detail with Esc, back to list with Left arrow, quit with q.
  stdin.write("G");
  await waitTick();
  assert.match(stdout.lastFramePlain(), /Detail line 25/);

  stdin.write("\x1b");
  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.match(stdout.lastFramePlain(), /MODELS & ROLES/);

  stdin.write("\x1b[D");
  await waitTick();
  assert.match(stdout.lastFramePlain(), /Everyday delegation defaults/);

  stdin.write("q");
  const code = await run;
  assert.equal(code, 0);
  assert.deepEqual(stdin.rawHistory, [true, false]);
  const full = stdout.chunks.join("");
  assert.ok(full.includes("\x1b[?1049h"));
  assert.ok(full.includes("\x1b[?1049l"));
});

test("playbooks TUI handles empty listing, broken playbooks, missing markdown, and resize", async () => {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  const emptyRun = runPlaybooksTui({
    listing: { dir: "/home/dev/.config/rex-pack/playbooks", repo: null, warnings: [], playbooks: [] },
    config: {},
    stdin,
    stdout,
    env: { HOME: "/home/dev", LANG: "en_US.UTF-8" },
  });
  await waitTick();
  assert.match(stdout.lastFramePlain(), /No saved playbooks yet/);
  stdin.write("q");
  assert.equal(await emptyRun, 0);

  const stdin2 = new FakeStdin();
  const stdout2 = new FakeStdout();
  const errRun = runPlaybooksTui({
    listing: LISTING,
    config: {},
    stdin: stdin2,
    stdout: stdout2,
    env: { HOME: "/home/dev", LANG: "en_US.UTF-8" },
    readFile: () => {
      throw new Error("permission denied");
    },
  });
  await waitTick();
  // Jump to last entry ("broken"), open detail, then try reading markdown.
  stdin2.write("G");
  await waitTick();
  stdin2.write("\r");
  await waitTick();
  assert.match(stdout2.lastFramePlain(), /ERRORS/);
  assert.match(stdout2.lastFramePlain(), /No roles defined/);

  stdin2.write("\r");
  await waitTick();
  assert.match(stdout2.lastFramePlain(), /Could not read/);
  assert.match(stdout2.lastFramePlain(), /permission denied/);

  stdout2.columns = 70;
  stdout2.rows = 18;
  stdout2.emit("resize");
  await waitTick();
  assert.match(stdout2.lastFramePlain(), /permission denied/);

  stdin2.write("\x03");
  assert.equal(await errRun, 130);
});
