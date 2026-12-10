// The pane activity signal: the screen normalizer as a pure table, then `status` over the built CLI and
// the stdio MCP server, with the fake `rex` CLI running a scripted pane worker the test steers.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { suite, type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { normalizePaneScreen, paneScreenFingerprint } from "../../src/ui/screen-activity.ts";
import { type FakeClaudeTurn, fakeClaudeCli } from "../helpers/fake-claude-cli.ts";
import { fakeRexCli } from "../helpers/fake-rex-cli.ts";
import { DIST_CLI } from "../helpers/mcp-harness.ts";

// biome-ignore lint/suspicious/noExplicitAny: CLI and tool JSON is asserted field by field.
type Json = any;

const same = (a: string, b: string) => assert.equal(paneScreenFingerprint(a), paneScreenFingerprint(b), `${a} vs ${b}`);
const differ = (a: string, b: string) =>
  assert.notEqual(paneScreenFingerprint(a), paneScreenFingerprint(b), `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);

suite("normalizePaneScreen", () => {
  test("strips colors, OSC titles and links, DECSC/DECRC, cursor moves, and invisible characters", () => {
    assert.equal(normalizePaneScreen("\x1b[1;31mred\x1b[0m text"), "red text");
    assert.equal(normalizePaneScreen("\x1b]0;title\x07a\x1b]8;;https://x.test\x1b\\link\x1b]8;;\x1b\\"), "alink");
    assert.equal(normalizePaneScreen("\x1b7saved\x1b8 \x1b[?25l\x1b[?2026hx\x1b[?2026l\x1b[3A"), "saved x");
    assert.equal(normalizePaneScreen("a\u200bb\u202ec\ufeffd\x07"), "abcd");
    assert.equal(normalizePaneScreen("\x1b]7501;state=working:app=pi\x1b\\ready"), "ready");
  });

  test("resolves carriage-return, CHA, and erase-line overwrites over grapheme clusters", () => {
    assert.equal(normalizePaneScreen("abcdef\rxy"), "xycdef");
    assert.equal(normalizePaneScreen("abcdef\r\x1b[2Kxy"), "xy");
    assert.equal(normalizePaneScreen("abcdef\rxy\x1b[K"), "xy");
    assert.equal(normalizePaneScreen("abcdef\x1b[1Gxy\x1b[0K"), "xy");
    assert.equal(normalizePaneScreen("abc\x1b[Gx"), "xbc");
    assert.equal(normalizePaneScreen("abcdef\x1b[1Gxy\x1b[1K"), "   def");
    assert.equal(normalizePaneScreen("e\u0301e\u0301\rx"), "xe\u0301");
    assert.equal(normalizePaneScreen("line one\r\nline two\n\n"), "line one\nline two");
  });

  test("spinner frames, animated dots, and elapsed timers are churn", () => {
    const frames = ["\u280b", "\u2819", "\u2839", "\u28fe", "\u25d0", "\u25f4", "\u2722", "\u2733", "\u2736", "\u273b"];
    for (const f of frames) same(`${f} Working (3s)`, `\u280b Working (3s)`);
    same("\r\x1b[2K\u280b Working (1s)", "\r\x1b[2K\u2819 Working (2s)");
    same("\u2819 Working (2s)", "\u2839 Working 00:03");
    same("\u00b7 Thinking (59s)", "\u00b7 Thinking (1m)");
    same("\u2022 Thinking... (1m)", "* Thinking (1m 04s)");
    same("\u273b Pondering\u2026 (12s \u00b7 esc to interrupt)", "\u2736 Pondering. (13s \u00b7 esc to interrupt)");
    same("\u273b Pondering (59s \u00b7 esc)", "\u273b Pondering.. (1m \u00b7 esc)");
    same("| Loading", "/ Loading");
    same("- Loading", "\\ Loading");
    same("Working.", "Working...");
    same("elapsed 00:14", "elapsed 01:23:45");
    same("took 500ms", "took 12.3s");
    same("at 09:18 PM", "at 10:02 AM");
    same("\n\u280b Running tests \t \n\n", "\u2819 Running tests");
  });

  test("real progress changes the fingerprint", () => {
    differ("Step 1: scanning", "Step 2: analyzing");
    differ("\u280b Working (3s)\nline", "\u280b Working (4s)\nline\nnew line");
    differ("src/a.ts:12:34 error", "src/a.ts:13:34 error");
    differ("const x = 1;", "const x = 2;");
    differ("\u2191 1.2k tokens", "\u2191 1.3k tokens");
    differ("45% \u2588\u2588\u2591\u2591", "60% \u2588\u2588\u2588\u2591");
    differ("- item one", "- item two");
    differ("/usr/bin/a", "/usr/bin/b");
    differ("top line\n\u280b Working (1s)", "changed top\n\u2819 Working (2s)");
  });

  test("a 50 KB space-prefixed line normalizes in linear time", () => {
    const line = `${" ".repeat(50_000)}x${" ".repeat(50_000)}y${" \t".repeat(25_000)}`;
    const started = performance.now();
    const out = normalizePaneScreen(`${line}\n${line}`);
    assert.ok(performance.now() - started < 500, "normalizing took too long");
    assert.ok(out.endsWith("y"));
  });
});

// A pane worker steered by a control file beside it: each new line is one command.
const PANE_WORKER = `
const { spawnSync } = require("node:child_process");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const ctl = __filename.replace(/\\.cjs$/, ".ctl");
const status = (state, extra = {}) => spawnSync("rex", ["fake", "set-status", "-b", process.env.REX_BLOCK], {
  input: JSON.stringify([{ app: "pane-worker", state, updated_at: new Date().toISOString(), ...extra }]),
});
const out = (s) => process.stdout.write(s);
status("idle");
out("pane worker ready\\n");
let buffer = "";
let report = null;
let spinner = null;
let done = 0;
process.stdin.on("data", (chunk) => {
  out(chunk);
  buffer += chunk;
  const brief = /Read (\\S+) and do/.exec(buffer)?.[1];
  if (!brief || !buffer.includes("\\n")) return;
  buffer = "";
  report = /\\/\\S*\\/result\\.md/.exec(readFileSync(brief, "utf8"))[0];
  status("working");
  out("Step 1: started\\n");
});
const frames = ["\\u280b", "\\u2819", "\\u2839", "\\u2838", "\\u283c", "\\u2834"];
setInterval(() => {
  const lines = existsSync(ctl) ? readFileSync(ctl, "utf8").split("\\n").filter(Boolean) : [];
  for (const line of lines.slice(done)) {
    const [cmd, ...rest] = line.split(" ");
    if (cmd === "say") out("\\n" + rest.join(" ") + "\\n");
    if (cmd === "spin") {
      let tick = 0;
      spinner = setInterval(() => {
        tick++;
        const timer = tick % 3 === 0 ? "00:0" + (tick % 10) : "(" + tick + "s)";
        out("\\r\\x1b[2K\\x1b[36m" + frames[tick % frames.length] + "\\x1b[0m Working" + ".".repeat(tick % 4) + " " + timer);
      }, 40);
    }
    if (cmd === "stop") clearInterval(spinner);
    if (cmd === "block") status("blocked", { kind: "permission", msg: "Approve this?" });
    if (cmd === "finish") { writeFileSync(report, "PANE REPORT\\n"); status("idle"); }
  }
  done = lines.length;
}, 25);
`;

const ACCOUNT = { email: "worker@example.com", subscriptionType: "max", apiProvider: "firstParty" };
const GIT_ID = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];

async function until<T>(read: () => T | undefined | Promise<T | undefined>, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

/** One isolated install with a fake Rex, a parent pane, a pane worker named `pane`, and claude variants. */
function world(t: TestContext) {
  const root = realpathSync(mkdtempSync(join("/tmp", "rppa-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rex = fakeRexCli(t);
  const claude = fakeClaudeCli(t, { account: ACCOUNT });
  const parent = rex.addSession("parent");
  const [state, home, repo, config] = ["state", "home", "repo", "config"].map((n) => join(root, n)) as [
    string,
    string,
    string,
    string,
  ];
  for (const dir of [home, repo, config]) mkdirSync(dir);
  const env = rex.env({
    PATH: `${rex.bin}:${claude.bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    XDG_CONFIG_HOME: config,
    REX_PACK_STATE_DIR: state,
    REX_PACK_CONFIG: join(config, "config.json"),
    REX_BLOCK: parent.blockId,
  });
  for (const key of Object.keys(env))
    if (/^(ANTHROPIC_|CLAUDE|REX_SESSION|REX_PACK_PARENT|REX_PACK_WORKTREES_DIR$|WT_HOME$)/.test(key)) delete env[key];
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...GIT_ID, ...args]);
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "hello\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  const workerPath = join(root, "pane.cjs");
  writeFileSync(workerPath, `#!${process.execPath}\n${PANE_WORKER}`, { mode: 0o755 });
  const workers: Record<string, Json> = { pane: { use: "pi", command: workerPath, transport: "pane" } };
  const writeConfig = () => writeFileSync(join(config, "config.json"), JSON.stringify({ workers }));
  writeConfig();
  const variant = (name: string, turns: FakeClaudeTurn[]) => {
    workers[name] = { use: "claude", command: fakeClaudeCli(t, { account: ACCOUNT, turns }).path };
    writeConfig();
  };
  const steer = (...commands: string[]) =>
    appendFileSync(join(root, "pane.ctl"), commands.map((c) => `${c}\n`).join(""));

  const cli = (args: string[]): Promise<{ code: number | null; stdout: string; stderr: string; json: Json }> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [DIST_CLI, ...args], { cwd: repo, env });
      let [stdout, stderr] = ["", ""];
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => {
        let json: Json;
        try {
          json = JSON.parse(stdout);
        } catch {
          json = null;
        }
        resolve({ code, stdout, stderr, json });
      });
    });
  const status = async (id: string): Promise<Json> => {
    const run = await cli(["status", id]);
    assert.equal(run.code, 0, run.stderr);
    return run.json;
  };
  const launch = async (worker: string): Promise<Json> => {
    const run = await cli(["launch", "-w", worker, "-t", "Summarize the repo.", "--trust"]);
    assert.equal(run.code, 0, run.stderr + run.stdout);
    return run.json;
  };
  const connect = async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_CLI, "mcp"],
      cwd: repo,
      env: Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>,
      stderr: "pipe",
    });
    const client = new Client({ name: "pane-activity", version: "0" });
    await client.connect(transport);
    t.after(() => client.close());
    return async (name: string, args: Json): Promise<Json> => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: Json };
      assert.notEqual(r.isError, true, JSON.stringify(r));
      return r.structuredContent;
    };
  };
  return { root, rex, state, variant, steer, cli, status, launch, connect };
}

const activityFile = (job: Json) => join(job.job_dir, "activity.json");
const PANE_FIELDS = ["alive", "unreachable", "state", "kind", "msg", "app", "effective_app", "updated_at", "id"];

test("pane status: real output advances last_activity_at; spinner and timer churn only grows quiet_ms", async (t) => {
  const w = world(t);
  const job = await w.launch("pane");
  assert.equal(job.transport, "pane");
  await until(() => (existsSync(activityFile(job)) ? true : undefined), "the seeded baseline");
  const seeded = JSON.parse(readFileSync(activityFile(job), "utf8"));
  assert.equal(seeded.commandId, (await w.status(job.id)).job.command_id);

  const first = await until(async () => {
    const s = await w.status(job.id);
    return s.job.status === "running" && typeof s.quiet_ms === "number" ? s : undefined;
  }, "a running status with quiet_ms");
  assert.match(first.last_activity_at, /^\d{4}-\d\d-\d\dT/);
  assert.equal(first.pane.alive, true);

  w.steer("say Step 2: analyzing files");
  await until(() => (w.rex.screen(job.block_id).includes("Step 2") ? true : undefined), "step 2 on screen");
  const progressed = await w.status(job.id);
  assert.ok(Date.parse(progressed.last_activity_at) > Date.parse(first.last_activity_at), "real output is activity");
  assert.ok(progressed.quiet_ms < 1000);

  w.steer("spin");
  await until(() => (w.rex.screen(job.block_id).includes("Working") ? true : undefined), "the spinner");
  const spinning = await w.status(job.id);
  await sleep(600);
  const later = await w.status(job.id);
  assert.equal(later.last_activity_at, spinning.last_activity_at, "spinner and timer churn is not activity");
  assert.ok(later.quiet_ms >= spinning.quiet_ms + 500, `${later.quiet_ms} vs ${spinning.quiet_ms}`);

  w.steer("stop", "say Step 3: writing the report");
  await until(() => (w.rex.screen(job.block_id).includes("Step 3") ? true : undefined), "step 3 on screen");
  const resumed = await w.status(job.id);
  assert.ok(Date.parse(resumed.last_activity_at) > Date.parse(later.last_activity_at));

  const call = await w.connect();
  const viaMcp = await call("status", { job: job.id });
  assert.equal(typeof viaMcp.quiet_ms, "number");
  assert.ok(Date.parse(viaMcp.last_activity_at) >= Date.parse(resumed.last_activity_at));
  assert.equal(viaMcp.pane.alive, true);
  assert.equal(viaMcp.pane.state, "working");
  assert.ok(
    Object.keys(viaMcp.pane).every((k) => PANE_FIELDS.includes(k)),
    "status.pane keeps its fields",
  );

  w.steer("finish");
  const waited = await w.cli(["wait", job.id, "--timeout", "20s"]);
  assert.equal(waited.code, 0, waited.stdout + waited.stderr);
  const done = await w.status(job.id);
  assert.equal(done.job.status, "done");
  assert.equal(done.quiet_ms, null, "a finished turn has no quiet time");
  assert.equal(done.last_activity_at, JSON.parse(readFileSync(activityFile(job), "utf8")).lastActivityAt);
});

test("pane status: quiet_ms is null during a Rex outage, a capture failure, and a blocked turn", async (t) => {
  const w = world(t);
  const job = await w.launch("pane");
  const warm = await until(async () => {
    const s = await w.status(job.id);
    return typeof s.quiet_ms === "number" ? s : undefined;
  }, "a running status with quiet_ms");

  w.rex.update((world) => {
    world.up = false;
  });
  const outage = await w.status(job.id);
  assert.equal(outage.pane.unreachable, true);
  assert.equal(outage.quiet_ms, null);
  assert.equal(outage.last_activity_at, warm.last_activity_at, "the recorded activity still shows");
  w.rex.update((world) => {
    world.up = true;
    world.force.push({ prefix: ["capture"], code: 1, stdout: "", stderr: "capture refused\n" });
  });
  const blind = await w.status(job.id);
  assert.equal(blind.pane.alive, true);
  assert.equal(blind.quiet_ms, null, "an unread screen never reports quiet time");
  assert.equal(blind.last_activity_at, warm.last_activity_at);
  assert.ok(
    Object.keys(blind.pane).every((k) => PANE_FIELDS.includes(k)),
    "status.pane is unchanged",
  );

  w.rex.update((world) => {
    world.force = [];
  });
  w.steer("block");
  const blocked = await until(async () => {
    const s = await w.status(job.id);
    return s.pane.state === "blocked" ? s : undefined;
  }, "the blocked pane");
  assert.equal(blocked.quiet_ms, null);
  assert.match(blocked.last_activity_at, /^\d{4}-/);

  await w.cli(["cancel", job.id]);
  const cancelled = await w.status(job.id);
  assert.equal(cancelled.job.status, "cancelled");
  assert.equal(cancelled.quiet_ms, null);
});

test("structured status reports last_activity_at from the turn's logged events and keeps status.pane", async (t) => {
  const w = world(t);
  w.variant("slow", [{ delayMs: 1500, tool: { name: "Bash", input: { command: "ls" } } }]);
  const job = await w.launch("slow");
  const running = await until(async () => {
    const s = await w.status(job.id);
    return s.job.status === "running" && s.last_activity_at ? s : undefined;
  }, "the running structured turn");
  assert.equal(typeof running.quiet_ms, "number");
  assert.ok(running.quiet_ms >= 0);

  const blocked = await until(async () => {
    const s = await w.status(job.id);
    return s.job.status === "blocked" ? s : undefined;
  }, "the blocked structured turn");
  assert.equal(blocked.quiet_ms, null);
  assert.ok(Date.parse(blocked.last_activity_at) > Date.parse(running.last_activity_at), "tool events advance it");
  const events = readFileSync(join(w.state, "hosts", job.id, "events.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const opened = events.findLast((e: Json) => e.type === "request.opened");
  assert.ok(opened);
  assert.ok(Date.parse(blocked.last_activity_at) >= Date.parse(opened.at));

  const call = await w.connect();
  const viaMcp = await call("status", { job: job.id });
  assert.equal(viaMcp.last_activity_at, blocked.last_activity_at);
  assert.equal(viaMcp.quiet_ms, null);
  assert.deepEqual(
    Object.keys(viaMcp.pane ?? {}).filter((k) => !["alive", "unreachable", "outcome"].includes(k)),
    [],
  );
  await w.cli(["cancel", job.id]);
});
