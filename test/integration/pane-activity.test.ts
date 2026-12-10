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

  test("unterminated DCS, SOS, PM, and APC sequences normalize in linear time", () => {
    for (const intro of ["P", "X", "^", "_"]) {
      const screen = `\x1b${intro}abc`.repeat(20_000);
      const started = performance.now();
      normalizePaneScreen(screen);
      assert.ok(performance.now() - started < 500, `normalizing ESC ${intro} took too long`);
    }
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
let ticker = null;
let done = 0;
process.stdin.on("data", (chunk) => {
  out(chunk);
  buffer += chunk;
  if (!buffer.includes("\\n")) return;
  const brief = /Read (\\S+) and do/.exec(buffer)?.[1];
  buffer = "";
  if (brief) report = /\\/\\S*\\/result\\.md/.exec(readFileSync(brief, "utf8"))[0];
  if (!report) return;
  status("working");
  out(brief ? "Step 1: started\\n" : "Follow-up started\\n");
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
    if (cmd === "tick") {
      let n = 0;
      ticker = setInterval(() => out("progress line " + ++n + "\\n"), 150);
    }
    if (cmd === "untick") clearInterval(ticker);
    if (cmd === "block") status("blocked", { kind: "permission", msg: "Approve this?" });
    if (cmd === "resume") status("working");
    if (cmd === "error") status("error", { msg: "the worker crashed" });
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
  const workers: Record<string, Json> = {};
  const writeConfig = () => writeFileSync(join(config, "config.json"), JSON.stringify({ workers }));
  const addPane = (name: string) => {
    const command = join(root, `${name}.cjs`);
    writeFileSync(command, `#!${process.execPath}\n${PANE_WORKER}`, { mode: 0o755 });
    workers[name] = { use: "pi", command, transport: "pane" };
    writeConfig();
  };
  addPane("pane");
  const variant = (name: string, turns: FakeClaudeTurn[]) => {
    workers[name] = { use: "claude", command: fakeClaudeCli(t, { account: ACCOUNT, turns }).path };
    writeConfig();
  };
  const steerTo = (name: string, ...commands: string[]) =>
    appendFileSync(join(root, `${name}.ctl`), commands.map((c) => `${c}\n`).join(""));
  const steer = (...commands: string[]) => steerTo("pane", ...commands);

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
  const rawCall = async (name: string, args: Json) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_CLI, "mcp"],
      cwd: repo,
      env: Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>,
      stderr: "pipe",
    });
    const client = new Client({ name: "pane-activity-raw", version: "0" });
    await client.connect(transport);
    try {
      return (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content?: { text?: string }[];
        structuredContent?: Json;
      };
    } finally {
      await client.close();
    }
  };
  return { root, rex, state, variant, addPane, steer, steerTo, cli, status, launch, connect, rawCall };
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

const onScreen = (w: ReturnType<typeof world>, job: Json, text: string) =>
  until(() => (w.rex.screen(job.block_id).includes(text) ? true : undefined), `"${text}" on screen`);
const paneOpen = (w: ReturnType<typeof world>, job: Json) => w.rex.read().blocks[job.block_id]?.closed === false;
const paneState = (w: ReturnType<typeof world>, job: Json, state: string) =>
  until(async () => ((await w.status(job.id)).pane?.state === state ? true : undefined), `pane ${state}`);
const stallWait = (w: ReturnType<typeof world>, ids: string[], stall = "700ms", ...more: string[]) =>
  w.cli(["wait", ...ids, "--stall-after", stall, "--timeout", "20s", ...more]);

test("wait --stall-after: steady real progress never stalls and the turn completes with exit 0", async (t) => {
  const w = world(t);
  const job = await w.launch("pane");
  await onScreen(w, job, "Step 1");
  w.steer("tick");
  const waiting = stallWait(w, [job.id]);
  await sleep(2500);
  w.steer("untick", "finish");
  const run = await waiting;
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.equal(run.json[0].status, "done");
  assert.equal(run.json[0].stalled, undefined);
});

test("wait --stall-after: spinner and timer churn exits 13 without cancelling or closing the worker", async (t) => {
  const w = world(t);
  const job = await w.launch("pane");
  await onScreen(w, job, "Step 1");
  w.steer("spin");
  await onScreen(w, job, "Working");
  const started = Date.now();
  const run = await stallWait(w, [job.id], "700ms", "--close");
  assert.equal(run.code, 13, run.stdout + run.stderr);
  assert.ok(Date.now() - started < 10_000);
  const [row] = run.json;
  assert.equal(row.status, "running");
  assert.equal(row.stalled, true);
  assert.ok(row.quiet_ms >= 700, String(row.quiet_ms));
  assert.match(row.last_activity_at, /^\d{4}-\d\d-\d\dT/);
  assert.match(row.detail, /no meaningful screen activity/);
  const after = await w.status(job.id);
  assert.equal(after.job.status, "running", "the stored row stays running");
  assert.equal(after.pane.alive, true);
  assert.ok(paneOpen(w, job), "--close leaves a stalled pane open");
  await w.cli(["cancel", job.id]);
});

test("wait --stall-after: a true hang exits 13 and saves the screen; a later finish still exits 0", async (t) => {
  const w = world(t);
  const job = await w.launch("pane");
  await onScreen(w, job, "Step 1");
  const run = await stallWait(w, [job.id]);
  assert.equal(run.code, 13, run.stdout + run.stderr);
  assert.equal(run.json[0].stalled, true);
  assert.match(readFileSync(join(job.job_dir, "screen.txt"), "utf8"), /Step 1: started/);
  assert.ok(paneOpen(w, job));

  w.steer("finish");
  const done = await w.cli(["wait", job.id, "--timeout", "20s"]);
  assert.equal(done.code, 0, done.stdout + done.stderr);
  assert.equal(done.json[0].status, "done");
  assert.equal(done.json[0].stalled, undefined);
  const result = await w.cli(["result", job.id]);
  assert.match(result.stdout, /PANE REPORT/);
});

test("parallel wait --stall-after: a stall stops healthy siblings, --close spares live panes, blocked wins", async (t) => {
  const w = world(t);
  for (const name of ["busy", "finisher", "asker"]) w.addPane(name);
  const hung = await w.launch("pane");
  const busy = await w.launch("busy");
  w.steerTo("busy", "tick");
  await onScreen(w, hung, "Step 1");
  const started = Date.now();
  const first = await stallWait(w, [hung.id, busy.id], "700ms", "--close");
  assert.equal(first.code, 13, first.stdout + first.stderr);
  assert.ok(Date.now() - started < 8000, "the stall returns long before the timeout");
  const [stalled, healthy] = first.json;
  assert.equal(stalled.stalled, true);
  assert.equal(healthy.status, "running");
  assert.equal(healthy.stalled, undefined);
  assert.ok(paneOpen(w, hung) && paneOpen(w, busy), "neither running pane is closed");

  const finisher = await w.launch("finisher");
  await onScreen(w, finisher, "Step 1");
  w.steerTo("finisher", "finish");
  await until(() => (existsSync(join(finisher.job_dir, "result.md")) ? true : undefined), "the finisher's report");
  await paneState(w, finisher, "idle");
  const second = await stallWait(w, [finisher.id, hung.id], "700ms", "--close");
  assert.equal(second.code, 13, second.stdout + second.stderr);
  assert.equal(second.json[0].status, "done");
  assert.equal(paneOpen(w, finisher), false, "the settled pane is closed");
  assert.ok(paneOpen(w, hung), "the stalled pane stays open");

  const asker = await w.launch("asker");
  await onScreen(w, asker, "Step 1");
  w.steerTo("asker", "block");
  await paneState(w, asker, "blocked");
  const third = await stallWait(w, [asker.id, hung.id]);
  assert.equal(third.code, 10, "blocked outranks stalled");
  assert.equal(third.json[0].status, "blocked");
  for (const job of [hung, busy, asker]) await w.cli(["cancel", job.id]);
});

test("mixed wait --stall-after: a structured worker never stalls while a hung pane exits 13", async (t) => {
  const w = world(t);
  w.variant("slow", [{ delayMs: 8000 }]);
  const hung = await w.launch("pane");
  const slow = await w.launch("slow");
  await onScreen(w, hung, "Step 1");
  const run = await stallWait(w, [hung.id, slow.id]);
  assert.equal(run.code, 13, run.stdout + run.stderr);
  const [pane, structured] = run.json;
  assert.equal(pane.stalled, true);
  assert.equal(structured.status, "running");
  assert.equal(structured.stalled, undefined);
  for (const job of [hung, slow]) await w.cli(["cancel", job.id]);
});

test("wait --stall-after never stalls during a Rex outage or a capture failure; it times out with 124", async (t) => {
  const w = world(t);
  const job = await w.launch("pane");
  await onScreen(w, job, "Step 1");
  await until(async () => (typeof (await w.status(job.id)).quiet_ms === "number" ? true : undefined), "a probe");
  w.rex.update((world) => {
    world.up = false;
  });
  const outage = await w.cli(["wait", job.id, "--stall-after", "300ms", "--timeout", "2s"]);
  assert.equal(outage.code, 124, outage.stdout + outage.stderr);
  assert.equal(outage.json[0].stalled, undefined);
  w.rex.update((world) => {
    world.up = true;
    world.force.push({ prefix: ["capture"], code: 1, stdout: "", stderr: "capture refused\n" });
  });
  const blind = await w.cli(["wait", job.id, "--stall-after", "300ms", "--timeout", "2s"]);
  assert.equal(blind.code, 124, blind.stdout + blind.stderr);
  assert.equal(blind.json[0].stalled, undefined);
  assert.equal(blind.json[0].status, "running");
  w.rex.update((world) => {
    world.force = [];
  });
  await w.cli(["cancel", job.id]);
});

test("wait --stall-after: blocked, done, and error turns keep their codes; a resumed turn can stall", async (t) => {
  const w = world(t);
  w.addPane("crashy");
  const job = await w.launch("pane");
  await onScreen(w, job, "Step 1");
  await until(async () => (typeof (await w.status(job.id)).quiet_ms === "number" ? true : undefined), "a probe");
  w.steer("block");
  await paneState(w, job, "blocked");
  const blocked = await stallWait(w, [job.id], "200ms");
  assert.equal(blocked.code, 10, blocked.stdout + blocked.stderr);
  assert.equal((await w.status(job.id)).job.status, "blocked");
  await sleep(1500);

  w.steer("resume");
  await paneState(w, job, "working");
  const resumedAt = Date.now();
  const stalled = await stallWait(w, [job.id], "1s");
  assert.ok(Date.now() - resumedAt >= 1000, "the time spent blocked is not charged as quiet time");
  assert.equal(stalled.code, 13, stalled.stdout + stalled.stderr);
  assert.ok(Date.parse(stalled.json[0].last_activity_at) >= resumedAt - 50, stalled.json[0].last_activity_at);
  assert.equal(stalled.json[0].status, "running");
  assert.equal(stalled.json[0].stalled, true);
  assert.equal((await w.status(job.id)).job.status, "running", "the stale blocked status is cleared");

  w.steer("finish");
  await paneState(w, job, "idle");
  const done = await stallWait(w, [job.id], "200ms");
  assert.equal(done.code, 0, done.stdout + done.stderr);

  const crashy = await w.launch("crashy");
  await onScreen(w, crashy, "Step 1");
  w.steerTo("crashy", "error");
  await paneState(w, crashy, "error");
  const failed = await stallWait(w, [crashy.id], "200ms");
  assert.equal(failed.code, 11, failed.stdout + failed.stderr);
});

test("a follow-up send starts fresh activity tracking for its turn", async (t) => {
  const w = world(t);
  const job = await w.launch("pane");
  await onScreen(w, job, "Step 1");
  w.steer("finish");
  assert.equal((await w.cli(["wait", job.id, "--timeout", "20s"])).code, 0);
  const before = JSON.parse(readFileSync(activityFile(job), "utf8"));
  const sent = await w.cli(["send", job.id, "Now check the tests."]);
  assert.equal(sent.code, 0, sent.stdout + sent.stderr);
  const after = await until(() => {
    const record = JSON.parse(readFileSync(activityFile(job), "utf8"));
    return record.commandId !== before.commandId ? record : undefined;
  }, "the follow-up's activity record");
  assert.ok(after.seq > before.seq);
  assert.equal(after.commandId, (await w.status(job.id)).job.command_id);
  await onScreen(w, job, "Follow-up started");
  const run = await stallWait(w, [job.id]);
  assert.equal(run.code, 13, run.stdout + run.stderr);
  assert.ok(Date.parse(run.json[0].last_activity_at) >= Date.parse(after.lastActivityAt));
  await w.cli(["cancel", job.id]);
});

test("CLI and MCP reject a zero or malformed stall threshold without echoing it; MCP wait reports stalled", async (t) => {
  const w = world(t);
  const job = await w.launch("pane");
  for (const bad of ["0s", "zq9x"]) {
    const run = await w.cli(["wait", job.id, "--stall-after", bad]);
    assert.equal(run.code, 2, run.stdout + run.stderr);
    assert.match(run.stderr, /positive duration/);
    assert.ok(!run.stderr.includes("zq9x"));
    const reply = await w.rawCall("wait", { jobs: [job.id], stall_after: bad });
    const text = reply.content?.map((c) => c.text ?? "").join("\n") ?? "";
    assert.equal(reply.isError, true, text);
    assert.match(text, /positive duration/);
    assert.ok(!text.includes("zq9x"), text);
  }
  await onScreen(w, job, "Step 1");
  const call = await w.connect();
  const res = await call("wait", { jobs: [job.id], stall_after: "700ms", timeout: "20s" });
  assert.equal(res.outcome, "stalled");
  assert.equal(res.jobs[0].stalled, true);
  assert.equal(res.jobs[0].status, "running");
  assert.equal(typeof res.jobs[0].quiet_ms, "number");
  await w.cli(["cancel", job.id]);
});
