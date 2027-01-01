// The built `rex-pack usage` end to end: `node dist/cli.js usage` as a child process against fake
// provider CLIs on PATH. Claude runs through the real Agent SDK against the fake `claude` CLI, Codex
// through the fake JSON-RPC app-server, and agy, Muse, and Grok through one-shot shell fakes.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { displayWidth, stripTerminalEscapes } from "../../src/ui/format.ts";
import { agyUsage } from "../../src/usage/cli-sources.ts";
import { renderUsageChart } from "../../src/usage/render.ts";
import {
  makeWindow,
  makeWindowFromFraction,
  type UsageAccount,
  type UsageGroup,
  type UsageReport,
  UsageReportSchema,
  type UsageWindow,
} from "../../src/usage/types.ts";
import { fakeClaudeCli } from "../helpers/fake-claude-cli.ts";
import { DIST_CLI, tempDir } from "../helpers/mcp-harness.ts";

const FIXTURES = fileURLToPath(new URL("../fixtures/usage/", import.meta.url));
const FAKE_CODEX = fileURLToPath(new URL("../helpers/fake-codex.ts", import.meta.url));
const SECRET = "sk-ant-e2e-SECRET1234567890abcdef";
const EMAIL = "person@example.test";
const ACCOUNT_ID = "11111111-2222-3333-4444-555555555555";
const LEAKS = [SECRET, EMAIL, ACCOUNT_ID, "sk-ant", "SECRET123"];
const RESET = "2099-01-01T00:00:00Z";
const OLD = "2020-01-01T00:00:00Z";
const HAS_PTY = spawnSync("python3", ["-c", "import pty"]).status === 0;

const CLAUDE_USAGE = {
  subscription_type: "max",
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 25, resets_at: RESET },
    seven_day: { utilization: 60, resets_at: RESET },
    model_scoped: [{ display_name: EMAIL, utilization: 10, resets_at: RESET }],
  },
};

// A PTY of PTY_COLS columns around the command, so the CLI sees a real terminal (UTF-8, color, width).
const PTY_RUN = `
import errno, fcntl, os, pty, struct, subprocess, sys, termios
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, int(os.environ.pop("PTY_COLS")), 0, 0))
child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
while True:
    try:
        data = os.read(master, 4096)
    except OSError as error:
        if error.errno != errno.EIO:
            raise
        break
    if not data:
        break
    os.write(1, data)
sys.exit(child.wait())
`;

type Run = { code: number | null; stdout: string; stderr: string; ms: number };
type Sandbox = { dir: string; bin: string; env: NodeJS.ProcessEnv; setWorkers: (workers: object) => void };

function sandbox(t: TestContext, workers: object = {}): Sandbox {
  const dir = tempDir(t, "rex-pack-usage-e2e-");
  const [bin, home] = [join(dir, "bin"), join(dir, "home")];
  mkdirSync(bin);
  mkdirSync(home);
  const config = join(dir, "config.json");
  const setWorkers = (next: object) => writeFileSync(config, JSON.stringify({ workers: next }));
  setWorkers(workers);
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: home,
    TMPDIR: process.env.TMPDIR,
    REX_PACK_CONFIG: config,
    REX_PACK_SECRET_PROBE: SECRET,
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
  };
  return { dir, bin, env, setWorkers };
}

function script(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** agy, Muse, Grok, and a local-model command, each leaking secrets on stderr. */
function shellFakes(sb: Sandbox): void {
  const leak = `echo ${quote(`token=${SECRET} for ${EMAIL}`)} >&2`;
  const agy = join(FIXTURES, "agy-usage.json");
  script(sb.bin, "agy", `case "$1" in --version) echo 'agy 1.5.20';; *) cat ${quote(agy)}; ${leak};; esac`);
  // An explicit old asOf with far-future resets, so "stale" never depends on the test clock.
  const muse = JSON.parse(readFileSync(join(FIXTURES, "muse-usage.json"), "utf8"));
  muse.allowance.asOfMs = Date.parse(OLD);
  muse.allowance.window.resetsAtMs = Date.parse(RESET);
  muse.allowance.weekly.resetsAtMs = Date.parse(RESET);
  writeFileSync(join(sb.dir, "muse-fresh.json"), JSON.stringify(muse));
  script(sb.bin, "muse", `cat ${quote(join(sb.dir, "muse-fresh.json"))}\n${leak}`);
  script(sb.bin, "grok", `${leak}\necho "grok usage can't show your plan's usage here yet."\nexit 1`);
  script(sb.bin, "inkling", "exit 0");
}

/** The fake Codex app-server on PATH, reading its replies from CODEX_HOME/fake.json. */
function codexFake(sb: Sandbox): string {
  const home = join(sb.dir, "codex-home");
  mkdirSync(home);
  const data = JSON.parse(readFileSync(join(FIXTURES, "codex-rate-limits.json"), "utf8"));
  writeFileSync(join(home, "fake.json"), JSON.stringify({ account: data.account, rateLimits: data.full }));
  const node = `${quote(process.execPath)} --experimental-strip-types --no-warnings`;
  script(sb.bin, "codex", `exec ${node} ${quote(FAKE_CODEX)} "$@"`);
  sb.env.CODEX_HOME = home;
  return home;
}

function claudeFake(t: TestContext, sb: Sandbox) {
  const fake = fakeClaudeCli(t, { usage: CLAUDE_USAGE });
  sb.env.PATH = `${fake.bin}:${sb.env.PATH}`;
  return fake;
}

function run(sb: Sandbox, args: string[], env: NodeJS.ProcessEnv = {}): Promise<Run> {
  const started = Date.now();
  const child = spawn(process.execPath, [DIST_CLI, "usage", ...args], { cwd: sb.dir, env: { ...sb.env, ...env } });
  let [stdout, stderr] = ["", ""];
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return new Promise((resolve) => {
    child.on("close", (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
  });
}

function runPty(sb: Sandbox, cols: number, args: string[]): Run {
  const env = { ...sb.env, PTY_COLS: String(cols) };
  const started = Date.now();
  const out = spawnSync("python3", ["-c", PTY_RUN, process.execPath, DIST_CLI, "usage", ...args], {
    cwd: sb.dir,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
  return {
    code: out.status,
    stdout: out.stdout.replaceAll("\r\n", "\n"),
    stderr: out.stderr,
    ms: Date.now() - started,
  };
}

function report(result: Run): UsageReport {
  assert.equal(result.code, 0, result.stderr);
  return UsageReportSchema.parse(JSON.parse(result.stdout));
}

function group(r: UsageReport, title: string): UsageGroup {
  const found = r.groups.find((g) => g.title === title);
  assert.ok(found, `group ${title} in ${r.groups.map((g) => g.title).join(", ")}`);
  return found;
}

function assertNoLeaks(...texts: string[]): void {
  for (const text of texts) for (const leak of LEAKS) assert.ok(!text.includes(leak), `leaked ${leak}:\n${text}`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until<T>(read: () => T | undefined, what: string, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** A Muse fake that never answers and leaves a TERM-ignoring grandchild in its process group. */
function hangingMuse(sb: Sandbox): { pidFile: string; ready: string } {
  const [pidFile, ready] = [join(sb.dir, "helper.pid"), join(sb.dir, "ready")];
  const helper = `trap '' TERM; echo $$ > ${quote(pidFile)}; : > ${quote(ready)}; exec sleep 30`;
  script(sb.bin, "muse", `(/bin/sh -c ${quote(helper)} </dev/null >/dev/null 2>&1 &)\nsleep 30`);
  return { pidFile, ready };
}

test("--json is a strict report covering every provider through the real fake CLIs", async (t) => {
  const sb = sandbox(t, { "local-llm": { use: "pi", command: "inkling", usage: "local" } });
  shellFakes(sb);
  codexFake(sb);
  const claude = claudeFake(t, sb);
  const result = await run(sb, ["--json"]);
  const r = report(result);
  assert.equal(r.version, 1);
  assert.ok(!Number.isNaN(Date.parse(r.generatedAt)));

  const c = group(r, "claude");
  assert.equal(c.status, "ok", c.reason ?? "");
  assert.equal(c.plan, "max");
  assert.equal(c.source, "Claude SDK");
  assert.deepEqual(
    c.windows.map((w) => [w.id, w.label, w.leftPercent]),
    [
      ["five_hour", "5-hour", 75],
      ["seven_day", "weekly", 40],
      ["model:1", "model 1 wk", 90],
    ],
  );
  assert.equal(c.minLeftPercent, 40);
  const turns = claude.received().filter((frame) => frame.type === "user");
  assert.equal(turns.length, 0, "a usage read never starts a turn");
  const usageCall = claude.received().find((frame) => (frame.request as { subtype?: string })?.subtype === "get_usage");
  assert.ok(usageCall, "the SDK asked the CLI for usage");

  const codex = group(r, "codex");
  assert.equal(codex.status, "ok", codex.reason ?? "");
  assert.equal(codex.plan, "ChatGPT Pro");
  assert.ok(codex.windows.some((w) => w.id === "codex:primary" && w.leftPercent === 85));
  assert.ok(codex.windows.some((w) => w.id === "codex:spend_cap"));

  const agy = group(r, "agy");
  assert.equal(agy.status, "ok");
  assert.deepEqual(
    agy.windows.map((w) => w.label),
    ["Gemini wk", "Gemini 5h", "Claude+GPT wk", "Claude+GPT 5h"],
  );
  const muse = group(r, "muse");
  assert.equal(muse.plan, "Muse Code High Usage");
  assert.deepEqual(muse.windows.map((w) => w.id).sort(), ["muse:weekly", "muse:window"]);
  assert.equal(muse.asOf, new Date(OLD).toISOString());
  assert.ok(muse.flags.includes("stale"), "an asOf older than 15 minutes marks the reading stale");
  assert.equal(group(r, "grok").reason, "grok shows plan usage only inside its TUI (/usage).");
  assert.equal(group(r, "local-llm").status, "local");
  assert.equal(group(r, "opencode").reason, "not installed.");
  assert.equal(group(r, "pi").reason, "not installed.");
  for (const g of r.groups) assert.ok(g.readAt && !Number.isNaN(Date.parse(g.readAt)), g.title);
  assertNoLeaks(result.stdout, result.stderr);
});

test("secrets in provider output, labels, worker names, and models never reach stdout or stderr", async (t) => {
  const sb = sandbox(t, {
    [SECRET]: { use: "pi", usage: "local" },
    [EMAIL]: { use: "codex", model: SECRET, args: ["--search"] },
  });
  shellFakes(sb);
  codexFake(sb);
  const agyLeaky = JSON.parse(readFileSync(join(FIXTURES, "agy-usage.json"), "utf8"));
  agyLeaky.command.data.groups[0].name = `Gemini ${EMAIL}`;
  agyLeaky.command.data.groups[1].name = `\u001b]8;;https://example.test\u0007${SECRET}\u001b]8;;\u0007`;
  writeFileSync(join(sb.dir, "agy.json"), JSON.stringify(agyLeaky));
  script(sb.bin, "agy", `case "$1" in --version) echo 'agy 1.5.20';; *) cat ${quote(join(sb.dir, "agy.json"))};; esac`);
  const museLeaky = JSON.parse(readFileSync(join(FIXTURES, "muse-usage.json"), "utf8"));
  museLeaky.allowance.tier = `Muse ${SECRET}`;
  writeFileSync(join(sb.dir, "muse.json"), JSON.stringify(museLeaky));
  script(sb.bin, "muse", `cat ${quote(join(sb.dir, "muse.json"))}\necho ${quote(SECRET)} >&2`);

  const json = await run(sb, ["--json"]);
  const r = report(json);
  assertNoLeaks(json.stdout, json.stderr);
  assert.deepEqual(
    group(r, "agy").windows.map((w) => w.scope),
    ["group 1", "group 1", "group 2", "group 2"],
  );
  assert.equal(group(r, "muse").plan, null);
  const redacted = group(r, "[redacted]");
  assert.deepEqual(redacted.workers, [{ name: "[redacted]", model: "[redacted]" }]);
  for (const columns of ["40", "100"]) {
    const chart = await run(sb, [], { COLUMNS: columns });
    assert.equal(chart.code, 0, chart.stderr);
    assertNoLeaks(chart.stdout, chart.stderr);
    assert.match(chart.stdout, /\[redacted\]/);
  }
  const bad = await run(sb, [`sk-${"x".repeat(24)}`, "--json"]);
  assert.equal(bad.code, 2);
  assert.equal(bad.stdout, "");
  assert.equal(bad.stderr, "rex-pack: usage: unknown worker\n");
});

test("workers sharing an account are probed once and grouped; custom args stay separate", async (t) => {
  const sb = sandbox(t, {
    opus: { use: "claude", model: "opus" },
    sonnet: { use: "claude", model: "sonnet" },
    sol: { use: "codex", model: "gpt-5" },
    "codex-search": { use: "codex", args: ["--search"] },
  });
  codexFake(sb);
  const claude = claudeFake(t, sb);
  const result = await run(sb, ["claude", "opus", "sonnet", "sol", "codex-search", "--json"]);
  const r = report(result);
  assert.deepEqual(
    r.groups.map((g) => g.title),
    ["claude", "codex", "codex-search"],
  );
  assert.deepEqual(group(r, "claude").workers, [
    { name: "claude", model: "cli-default" },
    { name: "opus", model: "opus" },
    { name: "sonnet", model: "sonnet" },
  ]);
  assert.deepEqual(
    group(r, "codex").workers.map((w) => w.name),
    ["codex", "sol"],
  );
  const probes = claude.launches().filter((launch) => launch.args.includes("--input-format"));
  assert.equal(probes.length, 1, "one SDK process for the shared Claude account");
  const wire = readFileSync(join(sb.env.CODEX_HOME!, "wire.jsonl"), "utf8").trim().split("\n");
  assert.equal(wire.filter((line) => line.includes('"account/rateLimits/read"')).length, 1);
  const search = group(r, "codex-search");
  assert.equal(search.status, "unknown");
  assert.equal(search.reason, "worker has custom args; usage not probed.");

  const chart = await run(sb, ["opus", "--no-color"], { COLUMNS: "100" });
  assert.equal(chart.code, 0, chart.stderr);
  assert.match(chart.stdout, /also opus \(opus\), sonnet \(sonnet\)/);
});

test("--timeout reports the deadline and reaps the hung CLI's whole process group", async (t) => {
  const sb = sandbox(t);
  const { pidFile } = hangingMuse(sb);
  const result = await run(sb, ["muse", "--json", "--timeout", "700ms"]);
  const r = report(result);
  const muse = group(r, "muse");
  assert.equal(muse.status, "unknown");
  assert.equal(muse.reason, "no answer within 700ms.");
  assert.ok(result.ms < 8_000, `took ${result.ms}ms`);
  const helper = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(helper > 0);
  assert.equal(alive(helper), false, `grandchild ${helper} outlived the CLI`);

  for (const timeout of ["50ms", "11m", "soon"]) {
    const bad = await run(sb, ["muse", "--timeout", timeout]);
    assert.equal(bad.code, 2, timeout);
    assert.match(bad.stderr, /--timeout must be between 100ms and 10m/);
  }
});

test("SIGINT and SIGTERM exit 130 and 143 after reaping a TERM-resistant helper", async (t) => {
  for (const [signal, expected] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    const sb = sandbox(t);
    const { pidFile, ready } = hangingMuse(sb);
    const child = spawn(process.execPath, [DIST_CLI, "usage", "muse", "--json"], { cwd: sb.dir, env: sb.env });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    await until(() => (existsSync(ready) ? true : undefined), `${signal}: fake muse helper`);
    const helper = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(alive(helper));
    child.kill(signal);
    assert.equal(await exited, expected, signal);
    assert.equal(stdout, "", signal);
    assert.equal(alive(helper), false, `${signal}: helper ${helper} must be dead at CLI exit`);
  }
});

test("charts never overflow the terminal width, with UTF-8, --ascii, and --no-color", async (t) => {
  const sb = sandbox(t, { "local-llm": { use: "pi", command: "inkling", usage: "local" } });
  shellFakes(sb);
  const workers = ["agy", "muse", "grok", "local-llm"];
  const lines = (text: string) => text.split("\n").map((line) => stripTerminalEscapes(line));
  for (const columns of [12, 40, 80, 120]) {
    const piped = await run(sb, workers, { COLUMNS: String(columns) });
    assert.equal(piped.code, 0, piped.stderr);
    assert.match(piped.stdout, /^[\n\x20-\x7e]*$/, `a pipe gets plain ASCII at ${columns}`);
    for (const line of lines(piped.stdout)) assert.ok(displayWidth(line) <= columns, `${columns}: ${line}`);
    if (columns >= 80) assert.match(piped.stdout, /Gemini wk +#+-* +\d+% left/);
  }
  if (!HAS_PTY) return t.skip("python3 pty is unavailable");
  for (const columns of [12, 40, 80, 120]) {
    const utf8 = runPty(sb, columns, workers);
    assert.equal(utf8.code, 0, utf8.stdout);
    assert.ok(utf8.stdout.includes("\u001b["), `a terminal gets color at ${columns}`);
    assert.ok(/[█░]/.test(utf8.stdout) || columns < 40, `UTF-8 bars at ${columns}`);
    for (const line of lines(utf8.stdout)) assert.ok(displayWidth(line) <= columns, `utf8 ${columns}: ${line}`);
    const ascii = runPty(sb, columns, [...workers, "--ascii"]);
    assert.equal(ascii.code, 0, ascii.stdout);
    assert.ok(!ascii.stdout.includes("\u001b"), `--ascii drops color at ${columns}`);
    assert.match(ascii.stdout, /^[\n\x20-\x7e]*$/, `--ascii is printable ASCII at ${columns}`);
    for (const line of lines(ascii.stdout)) assert.ok(displayWidth(line) <= columns, `ascii ${columns}: ${line}`);
    const plain = runPty(sb, columns, [...workers, "--no-color"]);
    assert.equal(plain.code, 0, plain.stdout);
    assert.ok(!plain.stdout.includes("\u001b"), `--no-color has no escapes at ${columns}`);
    assert.ok(/[█░]/.test(plain.stdout) || columns < 40, `--no-color keeps UTF-8 at ${columns}`);
    for (const line of lines(plain.stdout)) assert.ok(displayWidth(line) <= columns, `plain ${columns}: ${line}`);
  }
});

const AGY_FIXTURE = () => JSON.parse(readFileSync(join(FIXTURES, "agy-usage.json"), "utf8"));
const TRIPWIRE = "agy answered /usage with a model turn, so rex-pack ignored it.";

/** An agy fake whose `--version` runs `version` and whose `-p /usage` logs its argv to a marker first. */
function agyFake(sb: Sandbox, version: string, usage: string): string {
  const marker = join(sb.dir, "agy-usage-ran");
  const logged = `echo "$@" >> ${quote(marker)}`;
  script(sb.bin, "agy", `case "$1" in --version) ${version};; *) ${logged}; ${usage};; esac`);
  return marker;
}

function agyReply(sb: Sandbox, reply: unknown): string {
  const path = join(sb.dir, `agy-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(path, JSON.stringify(reply));
  return `cat ${quote(path)}`;
}

test("agy below 1.1.11, or with an unverifiable --version, never runs agy -p /usage", async (t) => {
  const cases: [string, string, string][] = [
    ["old", "echo 'agy 1.1.10'", "agy can't report usage without a turn (needs 1.1.11 or later)."],
    ["old v-prefixed", "echo 'v0.9.99'", "agy can't report usage without a turn (needs 1.1.11 or later)."],
    ["multiline", "printf 'agy 1.5.20\\nbuild 7\\n'", "couldn't verify the agy version, so usage wasn't read."],
    ["failing", "echo 'agy 1.5.20'; exit 3", "couldn't verify the agy version, so usage wasn't read."],
    ["garbage", "echo 'agy latest'", "couldn't verify the agy version, so usage wasn't read."],
  ];
  for (const [name, version, reason] of cases) {
    const sb = sandbox(t);
    const marker = agyFake(sb, version, agyReply(sb, AGY_FIXTURE()));
    const agy = group(report(await run(sb, ["agy", "--json"])), "agy");
    assert.equal(agy.status, "unknown", name);
    assert.equal(agy.reason, reason, name);
    assert.deepEqual(agy.windows, [], name);
    assert.equal(existsSync(marker), false, `${name}: agy -p /usage must never run`);
  }
  const sb = sandbox(t);
  const marker = agyFake(sb, "echo 'agy 1.1.11'", agyReply(sb, AGY_FIXTURE()));
  assert.equal(group(report(await run(sb, ["agy", "--json"])), "agy").status, "ok");
  assert.equal(readFileSync(marker, "utf8"), "-p /usage --output-format json\n", "1.1.11 is the first probed version");
});

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function assertReaped(pidFile: string, what: string): Promise<void> {
  const pids = readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
  assert.equal(pids.length, 2, `${what}: the shell and its sleep both wrote a PID`);
  const deadline = Date.now() + 3000;
  while (pids.some(pidAlive) && Date.now() < deadline) await sleep(20);
  assert.deepEqual(pids.filter(pidAlive), [], `${what}: the hung --version process group was killed`);
}

/** An agy whose `--version` hangs 4s and then answers 1.5.20, so a timeout that fails to fire runs -p /usage. */
function hungAgy(sb: Sandbox, name: string) {
  const [pidFile, startedFile] = [join(sb.dir, `${name}-pids`), join(sb.dir, `${name}-started`)];
  const marker = agyFake(
    sb,
    [
      "sleep 4 & spid=$!",
      `printf '%s\\n%s\\n' "$$" "$spid" > ${quote(pidFile)}`,
      `: > ${quote(startedFile)}`,
      'wait "$spid" || exit $?',
      "echo 'agy 1.5.20'",
      "exit 0",
    ].join("; "),
    agyReply(sb, AGY_FIXTURE()),
  );
  return { pidFile, startedFile, marker };
}

test("agy --version timeout never runs agy -p /usage and reaps the hung child", { timeout: 10_000 }, async (t) => {
  const direct = sandbox(t);
  const hung = hungAgy(direct, "direct");
  const account: UsageAccount = {
    ...{ key: "agy", provider: "agy", title: "agy", command: join(direct.bin, "agy"), configDir: null },
    ...{ customCommand: false, hasExtraArgs: false, workers: [], declared: null },
  };
  const ctx = { timeoutMs: 800, signal: new AbortController().signal, now: Date.now, env: direct.env };
  const reading = await agyUsage(account, ctx);
  assert.equal(reading.status, "unknown");
  assert.equal(reading.reason, "couldn't verify the agy version, so usage wasn't read.");
  assert.ok(existsSync(hung.startedFile), "agy --version started before the timeout");
  assert.equal(existsSync(hung.marker), false, "agy -p /usage must never run");
  await assertReaped(hung.pidFile, "direct agyUsage");

  const sb = sandbox(t);
  const cli = hungAgy(sb, "cli");
  const result = await run(sb, ["agy", "--json", "--timeout", "1500ms"]);
  assert.equal(result.code, 0, result.stderr);
  const agy = group(report(result), "agy");
  assert.equal(agy.status, "unknown");
  assert.deepEqual(agy.windows, []);
  assert.ok(existsSync(cli.startedFile), "agy --version started before the timeout");
  assert.equal(existsSync(cli.marker), false, "agy -p /usage must never run");
  await assertReaped(cli.pidFile, "built CLI");
});

test("a saved agy worker with a custom command is never spawned", async (t) => {
  const sb = sandbox(t, { gemmy: { use: "agy", command: "agy-custom" } });
  const marker = join(sb.dir, "custom-ran");
  script(sb.bin, "agy-custom", `: > ${quote(marker)}\necho 'agy 1.5.20'`);
  const g = group(report(await run(sb, ["gemmy", "--json"])), "gemmy");
  assert.equal(g.status, "unknown");
  assert.equal(g.reason, "custom agy command isn't probed for safety.");
  assert.equal(existsSync(marker), false, "not even --version runs");
});

test("agy replies that spent a turn or tokens, or aren't the usage command, are discarded", async (t) => {
  type AgyReply = { num_turns?: number; usage?: { total_tokens: number }; command?: { name: string } };
  const edits: [string, (reply: AgyReply) => void][] = [
    ["num_turns 1", (r) => (r.num_turns = 1)],
    ["num_turns missing", (r) => delete r.num_turns],
    ["total_tokens 12", (r) => (r.usage = { total_tokens: 12 })],
    ["usage missing", (r) => delete r.usage],
    ["command help", (r) => (r.command = { ...r.command, name: "help" })],
    ["command missing", (r) => delete r.command],
  ];
  for (const [name, edit] of edits) {
    const sb = sandbox(t);
    const reply = AGY_FIXTURE();
    edit(reply);
    agyFake(sb, "echo 'agy 1.5.20'", agyReply(sb, reply));
    const agy = group(report(await run(sb, ["agy", "--json"])), "agy");
    assert.equal(agy.status, "unknown", name);
    assert.equal(agy.reason, TRIPWIRE, name);
    assert.deepEqual(agy.windows, [], name);
  }
});

test("agy exit 2 means an API key only for an affirmative API-key diagnostic", async (t) => {
  const API_KEY = "agy uses an API key: no account quota.";
  const COULDNT = "couldn't read usage.";
  const cases: [string, string, number, string][] = [
    ["key set", "Error: GEMINI_API_KEY is set; /usage is not available with an API key.", 2, API_KEY],
    ["using key", "using an API key", 2, API_KEY],
    ["mode active", "error: API key mode is active", 2, API_KEY],
    ["affirmative but exit 1", "Error: GEMINI_API_KEY is set.", 1, COULDNT],
    ["negated unset", "Error: GEMINI_API_KEY is set but disabled", 2, COULDNT],
    ["negated not using", "using an API key: not using it, signed in with Google", 2, COULDNT],
    ["generic", "Error: see https://example.test/api-key-docs for API key help", 2, COULDNT],
    ["mid-line", "hint: try using an API key", 2, COULDNT],
  ];
  for (const [name, stderr, code, reason] of cases) {
    const sb = sandbox(t);
    agyFake(sb, "echo 'agy 1.5.20'", `echo ${quote(stderr)} >&2; exit ${code}`);
    const agy = group(report(await run(sb, ["agy", "--json"])), "agy");
    assert.equal(agy.status, "unknown", name);
    assert.equal(agy.reason, reason, name);
  }
});

const CLAUDE_WINDOWS = CLAUDE_USAGE.rate_limits;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

test("Claude partial, malformed, empty, and non-plan readings through the real SDK", async (t) => {
  const plan = { subscriptionType: "max", apiProvider: "firstParty" };
  const cases: Record<string, { usage: Record<string, unknown>; account?: Record<string, unknown> }> = {
    "c-absent": { usage: { ...CLAUDE_USAGE, rate_limits: { ...CLAUDE_WINDOWS, model_scoped: undefined } } },
    "c-empty-scoped": { usage: { ...CLAUDE_USAGE, rate_limits: { ...CLAUDE_WINDOWS, model_scoped: [] } } },
    "c-bad-window": {
      usage: {
        ...CLAUDE_USAGE,
        rate_limits: { ...CLAUDE_WINDOWS, five_hour: { utilization: "lots", resets_at: RESET } },
      },
    },
    "c-bad-reset": {
      usage: {
        ...CLAUDE_USAGE,
        rate_limits: { ...CLAUDE_WINDOWS, seven_day: { utilization: 60, resets_at: "next tuesday" } },
      },
    },
    "c-bad-scoped": {
      usage: { ...CLAUDE_USAGE, rate_limits: { ...CLAUDE_WINDOWS, model_scoped: [{ utilization: -1 }, "x"] } },
    },
    "c-no-windows": { usage: { ...CLAUDE_USAGE, rate_limits: { model_scoped: [] } } },
    "c-bedrock": { usage: CLAUDE_USAGE, account: { apiProvider: "bedrock" } },
    "c-api-key": { usage: CLAUDE_USAGE, account: { ...plan, apiKeySource: "ANTHROPIC_API_KEY" } },
    "c-unavailable": { usage: { ...CLAUDE_USAGE, rate_limits_available: false } },
  };
  const workers: Record<string, object> = {};
  for (const [name, spec] of Object.entries(cases)) {
    workers[name] = {
      use: "claude",
      command: fakeClaudeCli(t, { usage: clone(spec.usage), account: spec.account }).path,
    };
  }
  const sb = sandbox(t, workers);
  const r = report(await run(sb, [...Object.keys(cases), "--json"]));
  const ids = (g: UsageGroup) => g.windows.map((w) => w.id);
  const check = (name: string, status: string, reason: string | null, windows?: string[]) => {
    const g = group(r, name);
    assert.equal(g.status, status, `${name}: ${g.reason}`);
    assert.equal(g.reason, reason, name);
    if (windows) assert.deepEqual(ids(g), windows, name);
    return g;
  };
  const SOME = "some usage windows were unavailable.";
  check("c-absent", "partial", SOME, ["five_hour", "seven_day"]);
  check("c-empty-scoped", "ok", null, ["five_hour", "seven_day"]);
  check("c-bad-window", "partial", SOME, ["seven_day", "model:1"]);
  const badReset = check("c-bad-reset", "partial", SOME, ["five_hour", "seven_day", "model:1"]);
  assert.equal(badReset.windows.find((w) => w.id === "seven_day")?.resetsAt, null);
  assert.equal(badReset.windows.find((w) => w.id === "seven_day")?.leftPercent, 40, "a bad reset keeps the window");
  check("c-bad-scoped", "partial", SOME, ["five_hour", "seven_day"]);
  check("c-no-windows", "partial", "Claude reported no limit windows.", []);
  check("c-bedrock", "unknown", "Claude isn't on a claude.ai plan: no plan limits.", []);
  check("c-api-key", "unknown", "Claude isn't on a claude.ai plan: no plan limits.", []);
  check("c-unavailable", "unknown", "Claude plan usage isn't available for this sign-in.", []);
});

/** A saved Codex worker running the fake app-server with its own CODEX_HOME and replies. */
function codexCase(sb: Sandbox, name: string, spec: Record<string, unknown>): string {
  const home = join(sb.dir, `codex-${name}`);
  mkdirSync(home);
  writeFileSync(join(home, "fake.json"), JSON.stringify(spec));
  const node = `${quote(process.execPath)} --experimental-strip-types --no-warnings`;
  script(sb.bin, `codex-${name}`, `CODEX_HOME=${quote(home)} exec ${node} ${quote(FAKE_CODEX)} "$@"`);
  return home;
}

test("Codex partial, legacy, blocked, signed-out, API-key, and account-changed readings", async (t) => {
  const data = JSON.parse(readFileSync(join(FIXTURES, "codex-rate-limits.json"), "utf8"));
  const account = data.account;
  const full = () => clone(data.full);
  const legacy = () => clone(data.legacyOnly);
  const badBucket = full();
  badBucket.rateLimitsByLimitId["garbage-bucket"] = "not a snapshot";
  const badReset = full();
  badReset.rateLimitsByLimitId.codex.primary.resetsAt = "soon";
  const notAllowed = { ...full(), ordinaryUsageAllowed: false };
  const spendCap = full();
  spendCap.rateLimitsByLimitId.codex.spendControlReached = true;
  const cases: Record<string, Record<string, unknown>> = {
    "bad-bucket": { account, rateLimits: badBucket },
    "bad-reset": { account, rateLimits: badReset },
    legacy: { account, rateLimits: legacy() },
    "not-allowed": { account, rateLimits: notAllowed },
    "spend-cap": { account, rateLimits: spendCap },
    "signed-out": { signedOut: true, rateLimits: full() },
    "api-key": { account: { account: { type: "apiKey" }, requiresOpenaiAuth: true }, rateLimits: full() },
    moved: { account, rateLimits: { ...full(), accountId: "99999999-0000-0000-0000-000000000000" } },
    "server-request": { account, rateLimits: full(), serverRequest: true },
  };
  const workers: Record<string, object> = {};
  const homes: Record<string, string> = {};
  const sb = sandbox(t);
  for (const [name, spec] of Object.entries(cases)) {
    homes[name] = codexCase(sb, name, spec);
    workers[`cx-${name}`] = { use: "codex", command: `codex-${name}` };
  }
  sb.setWorkers(workers);
  const result = await run(sb, [...Object.keys(workers), "--json"]);
  const r = report(result);
  assertNoLeaks(result.stdout, result.stderr);
  const SOME = "some usage windows were unavailable.";
  const ids = (g: UsageGroup) => g.windows.map((w) => w.id);
  const all = ["codex:primary", "codex:secondary", "codex:spend_cap", "codex:scoped:1:primary"];

  const bucket = group(r, "cx-bad-bucket");
  assert.equal(bucket.status, "partial");
  assert.equal(bucket.reason, SOME);
  assert.deepEqual(ids(bucket), all, "valid sibling buckets survive");
  const reset = group(r, "cx-bad-reset");
  assert.equal(reset.status, "partial");
  assert.deepEqual(ids(reset), all);
  assert.equal(reset.windows[0]?.resetsAt, null);
  assert.equal(reset.windows[0]?.leftPercent, 85);

  const old = group(r, "cx-legacy");
  assert.equal(old.status, "ok", old.reason ?? "");
  assert.deepEqual(ids(old), ["codex:primary", "codex:secondary"]);
  assert.equal(old.windows[0]?.leftPercent, 0);
  assert.deepEqual(old.flags, ["blocked"], "a reached limit with no ordinaryUsageAllowed blocks");
  assert.deepEqual(group(r, "cx-not-allowed").flags, ["blocked"]);
  assert.deepEqual(group(r, "cx-spend-cap").flags, ["blocked"]);
  assert.deepEqual(group(r, "cx-server-request").flags, []);

  const reasons: [string, string][] = [
    ["cx-signed-out", "Codex is not signed in."],
    ["cx-api-key", "Codex uses an API key: no plan limits."],
    ["cx-moved", "Codex account changed during read."],
  ];
  for (const [name, reason] of reasons) {
    const g = group(r, name);
    assert.equal(g.status, "unknown", name);
    assert.equal(g.reason, reason, name);
    assert.deepEqual(g.windows, [], name);
  }
  const wire = (name: string) =>
    readFileSync(join(homes[name]!, "wire.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  assert.ok(!wire("signed-out").some((f) => f.method === "account/rateLimits/read"), "signed out never reads limits");
  assert.ok(!wire("api-key").some((f) => f.method === "account/rateLimits/read"));

  const server = group(r, "cx-server-request");
  assert.equal(server.status, "ok", server.reason ?? "");
  const rejection = wire("server-request").find((f) => f.id === 900);
  assert.ok(rejection, "the server's request got a reply");
  assert.equal(rejection.error?.code, -32601);
  assert.equal(rejection.result, undefined, "a server-initiated request is never approved");
  for (const name of Object.keys(cases)) {
    for (const frame of wire(name)) {
      assert.ok(!/^(thread|turn)\//.test(frame.method ?? ""), `${name} sent ${frame.method}`);
    }
  }
});

test("agy and Muse keep valid buckets beside malformed ones, and Muse auth gates", async (t) => {
  const reply = AGY_FIXTURE();
  reply.command.data.groups[0].buckets[0].remaining_fraction = "most";
  reply.command.data.groups[1].buckets[0].reset_time = "whenever";
  reply.command.data.groups.push({ name: "Broken" });
  const sb = sandbox(t);
  agyFake(sb, "echo 'agy 1.5.20'", agyReply(sb, reply));
  const agy = group(report(await run(sb, ["agy", "--json"])), "agy");
  assert.equal(agy.status, "partial");
  assert.equal(agy.reason, "some usage windows were unavailable.");
  assert.deepEqual(
    agy.windows.map((w) => [w.label, w.leftPercent, w.resetsAt]),
    [
      ["Gemini 5h", 58, "2026-11-29T20:10:00.000Z"],
      ["Claude+GPT wk", 100, null],
      ["Claude+GPT 5h", 100, null],
    ],
  );

  const muse = JSON.parse(readFileSync(join(FIXTURES, "muse-usage.json"), "utf8"));
  const cases: Record<string, [string, number, string]> = {};
  const write = (name: string, body: string, status: string, reason: string, windows: string[]) => {
    script(sb.bin, `muse-${name}`, body);
    cases[`m-${name}`] = [status, windows.length, reason];
    return windows;
  };
  const json = (name: string, value: unknown) => {
    const path = join(sb.dir, `muse-${name}.json`);
    writeFileSync(path, JSON.stringify(value));
    return `cat ${quote(path)}`;
  };
  const badReset = clone(muse);
  badReset.allowance.weekly.resetsAtMs = "later";
  const badWindow = clone(muse);
  badWindow.allowance.window.usedPercent = -5;
  const SOME = "some usage windows were unavailable.";
  const expected: Record<string, string[]> = {
    "bad-reset": write("bad-reset", json("bad-reset", badReset), "partial", SOME, ["muse:window"]),
    "bad-window": write("bad-window", json("bad-window", badWindow), "partial", SOME, ["muse:weekly"]),
    "no-allowance": write(
      "no-allowance",
      json("no-allowance", { ...muse, allowance: null }),
      "unknown",
      "Muse reported no allowance.",
      [],
    ),
    "signed-out": write(
      "signed-out",
      "echo 'Error: not logged in' >&2; exit 1",
      "unknown",
      "Muse is not signed in.",
      [],
    ),
  };
  const workers: Record<string, object> = {};
  for (const name of Object.keys(expected)) workers[`m-${name}`] = { use: "muse", command: `muse-${name}` };
  sb.setWorkers(workers);
  const r = report(await run(sb, [...Object.keys(workers), "--json"]));
  for (const [name, windows] of Object.entries(expected)) {
    const g = group(r, `m-${name}`);
    const [status, , reason] = cases[`m-${name}`]!;
    assert.equal(g.status, status, name);
    assert.equal(g.reason, reason, name);
    assert.deepEqual(
      g.windows.map((w) => w.id),
      windows,
      name,
    );
  }
});

test("installed pi, opencode and dsh report unsupported without ever being spawned", async (t) => {
  const sb = sandbox(t);
  const marker = join(sb.dir, "spawned");
  for (const name of ["pi", "opencode", "dsh"]) script(sb.bin, name, `echo ${name} >> ${quote(marker)}`);
  const r = report(await run(sb, ["pi", "opencode", "dsh", "--json"]));
  for (const name of ["pi", "opencode", "dsh"]) {
    const g = group(r, name);
    assert.equal(g.status, "unknown", name);
    assert.equal(g.reason, `${name} doesn't report usage.`, name);
    assert.equal(g.source, null, name);
  }
  assert.equal(existsSync(marker), false, "an unsupported source never spawns its CLI");
});

/** `env` output as a map. */
function readEnv(path: string): Record<string, string> {
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  return Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
}

test("REX_PACK_* never reaches a usage child, and config-dir variables are forwarded or unset", async (t) => {
  for (const configured of [true, false]) {
    const label = configured ? "configured" : "unset";
    const sb = sandbox(t);
    const claude = claudeFake(t, sb);
    const codexHome = codexFake(sb);
    const codexEnv = join(sb.dir, "codex.env");
    const node = `${quote(process.execPath)} --experimental-strip-types --no-warnings`;
    script(
      sb.bin,
      "codex",
      `env > ${quote(codexEnv)}\nCODEX_HOME=${quote(codexHome)} exec ${node} ${quote(FAKE_CODEX)} "$@"`,
    );
    const grokEnv = join(sb.dir, "grok.env");
    script(sb.bin, "grok", `env > ${quote(grokEnv)}\necho "grok usage can't show your plan's usage here yet."\nexit 1`);
    const [claudeDir, grokDir] = [join(sb.dir, "claude-config"), join(sb.dir, "grok-home")];
    const env: NodeJS.ProcessEnv = { REX_PACK_FIXTURE: "1", REX_PACK_MCP_TOKEN: SECRET };
    if (configured) Object.assign(env, { CLAUDE_CONFIG_DIR: claudeDir, GROK_HOME: grokDir });
    else delete sb.env.CODEX_HOME;
    const result = await run(sb, ["claude", "codex", "grok", "--json"], env);
    const r = report(result);
    assert.equal(group(r, "claude").status, "ok", `${label}: ${group(r, "claude").reason}`);
    assert.equal(group(r, "codex").status, "ok", `${label}: ${group(r, "codex").reason}`);
    assert.equal(group(r, "grok").reason, "grok shows plan usage only inside its TUI (/usage).");

    const [launch] = claude.launches();
    assert.ok(launch, `${label}: claude launched`);
    assert.deepEqual(
      launch.env.filter((k) => k.startsWith("REX_PACK_")),
      [],
      label,
    );
    assert.equal(launch.env.includes("CLAUDE_CONFIG_DIR"), configured, label);
    for (const [name, path, key, value] of [
      ["codex", codexEnv, "CODEX_HOME", configured ? codexHome : undefined],
      ["grok", grokEnv, "GROK_HOME", configured ? grokDir : undefined],
    ] as const) {
      const seen = readEnv(path);
      assert.deepEqual(
        Object.keys(seen).filter((k) => k.startsWith("REX_PACK_")),
        [],
        `${label} ${name}`,
      );
      assert.equal(seen[key], value, `${label} ${name} ${key}`);
      assertNoLeaks(readFileSync(path, "utf8"));
    }
  }
});

test("a hung Codex app-server is reaped with its process group even when a helper holds stdout", async (t) => {
  for (const stop of ["timeout", "SIGINT"] as const) {
    const sb = sandbox(t);
    const home = codexFake(sb);
    const spec = JSON.parse(readFileSync(join(home, "fake.json"), "utf8"));
    writeFileSync(join(home, "fake.json"), JSON.stringify({ ...spec, hangRateLimits: true }));
    const [pidFile, ready] = [join(sb.dir, "helper.pid"), join(sb.dir, "ready")];
    // The helper ignores TERM and inherits the server's stdout, so the pipe stays open after the server dies.
    const helper = `trap '' TERM; echo $$ > ${quote(pidFile)}; : > ${quote(ready)}; exec sleep 30`;
    const node = `${quote(process.execPath)} --experimental-strip-types --no-warnings`;
    script(
      sb.bin,
      "codex",
      `/bin/sh -c ${quote(helper)} </dev/null 2>/dev/null &\nexec ${node} ${quote(FAKE_CODEX)} "$@"`,
    );
    const started = Date.now();
    const args = ["codex", "--json", ...(stop === "timeout" ? ["--timeout", "1500ms"] : [])];
    const child = spawn(process.execPath, [DIST_CLI, "usage", ...args], { cwd: sb.dir, env: sb.env });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    const exited = new Promise<number | null>((done) => child.once("close", (code) => done(code)));
    await until(() => (existsSync(ready) && existsSync(join(home, "pid")) ? true : undefined), `${stop}: hung server`);
    const [helperPid, serverPid] = [pidFile, join(home, "pid")].map((p) => Number(readFileSync(p, "utf8").trim()));
    assert.ok(alive(helperPid!) && alive(serverPid!), stop);
    if (stop === "SIGINT") child.kill("SIGINT");
    const code = await exited;
    const ms = Date.now() - started;
    assert.ok(ms < 8_000, `${stop}: took ${ms}ms`);
    if (stop === "SIGINT") {
      assert.equal(code, 130);
      assert.equal(stdout, "");
    } else {
      assert.equal(code, 0);
      const codex = group(UsageReportSchema.parse(JSON.parse(stdout)), "codex");
      assert.equal(codex.status, "unknown");
      assert.equal(codex.reason, "no answer within 1500ms.");
    }
    assert.equal(alive(serverPid!), false, `${stop}: server ${serverPid} outlived the CLI`);
    assert.equal(alive(helperPid!), false, `${stop}: helper ${helperPid} outlived the CLI`);
  }
});

const NOW = Date.parse("2026-12-06T07:30:00Z");
const READ = new Date(NOW).toISOString();

function win(input: Partial<UsageWindow> & { usedPercent: number }): UsageWindow {
  const made = makeWindow({
    id: input.id ?? "w",
    label: input.label ?? "weekly",
    kind: input.kind ?? "weekly",
    durationMins: input.durationMins ?? 10080,
    scope: input.scope ?? null,
    usedPercent: input.usedPercent,
    resetsAt: input.resetsAt ?? null,
  });
  assert.ok(made);
  return made;
}

function chartGroup(over: Partial<UsageGroup>): UsageGroup {
  const windows = over.windows ?? [];
  return {
    title: "claude",
    provider: "claude",
    workers: [{ name: "claude", model: "cli-default" }],
    status: "ok",
    plan: null,
    windows,
    reason: null,
    source: "Claude SDK",
    readAt: READ,
    asOf: null,
    flags: [],
    minLeftPercent: windows.length ? Math.min(...windows.map((w) => w.leftPercent)) : null,
    ...over,
  };
}

function chartReport(): UsageReport {
  const fraction = makeWindowFromFraction({
    id: "agy:group:1:5h",
    label: "Gemini 5h",
    kind: "5h",
    durationMins: 300,
    scope: "Gemini",
    resetsAt: "2026-12-06T09:00:00Z",
    remainingFraction: 0.58,
  });
  assert.ok(fraction);
  const report = {
    version: 1 as const,
    generatedAt: READ,
    groups: [
      chartGroup({
        plan: "Claude max ✨ ünïcödé",
        flags: ["blocked", "stale", "cached"],
        asOf: new Date(NOW - 5 * 60_000).toISOString(),
        windows: [
          win({ id: "five_hour", label: "5-hour", kind: "5h", usedPercent: 99.5, resetsAt: "2026-12-06T09:00:00Z" }),
          win({ id: "seven_day", label: "weekly", usedPercent: 100, resetsAt: "2026-12-09T09:00:00Z" }),
          win({ id: "model:1", label: "Ünïcödé 週間 wk", usedPercent: 10, resetsAt: "2027-01-20T09:00:00Z" }),
        ],
        workers: [
          { name: "claude", model: "cli-default" },
          { name: "opus-ü", model: "opus" },
        ],
      }),
      chartGroup({ title: "agy", provider: "agy", source: "agy /usage", windows: [fraction], workers: [] }),
      chartGroup({
        title: "muse",
        provider: "muse",
        status: "partial",
        reason: "some usage windows were unavailable.",
        windows: [win({ id: "muse:weekly", usedPercent: 30 })],
        workers: [],
      }),
      chartGroup({ title: "grok", provider: "grok", status: "unknown", reason: "grok isn't installed.", workers: [] }),
      chartGroup({ title: "local-llm", provider: "pi", status: "local", source: "config", workers: [] }),
    ],
  };
  return UsageReportSchema.parse(report);
}

test("renderUsageChart never overflows from width 1 to 200, in UTF-8, ASCII, and color", () => {
  const r = chartReport();
  const empty = UsageReportSchema.parse({ version: 1, generatedAt: READ, groups: [] });
  for (let width = 1; width <= 200; width++) {
    for (const utf8 of [true, false]) {
      for (const color of [true, false]) {
        const o = { width, utf8, color, now: NOW, timeZone: "UTC" };
        for (const [name, rep] of [
          ["report", r],
          ["empty", empty],
        ] as const) {
          const out = renderUsageChart(rep, o);
          const tag = `${name} w=${width} utf8=${utf8} color=${color}`;
          assert.ok(out.endsWith("\n"), tag);
          if (!color) assert.ok(!out.includes("\u001b"), `${tag}: no escapes without color`);
          else if (width >= 40) assert.ok(out.includes("\u001b"), `${tag}: color has escapes`);
          const lines = out.slice(0, -1).split("\n");
          for (const line of lines) {
            const visible = stripTerminalEscapes(line);
            assert.ok(displayWidth(visible) <= Math.min(width, 100), `${tag}: ${JSON.stringify(visible)}`);
            if (!utf8) assert.match(visible, /^[\x20-\x7e]*$/, `${tag}: ASCII mode is printable ASCII`);
          }
          if (name === "empty" && width >= 22) assert.match(out, /no workers to show/, tag);
        }
      }
    }
  }
  for (const utf8 of [true, false]) {
    const out = stripTerminalEscapes(
      renderUsageChart(r, { width: 120, utf8, color: false, now: NOW, timeZone: "UTC" }),
    );
    const tag = `utf8=${utf8}`;
    assert.match(out, /5-hour +\S+ +<1% left/, `${tag}: a sliver left reads <1%, never 0%`);
    assert.match(out, /weekly +\S+ +0% left out/, `${tag}: an exhausted window is marked out`);
    assert.match(out, /Gemini 5h +\S+ +58% left/, `${tag}: 0.58 renders as 58%`);
    assert.match(out, /blocked {2}stale {2}cached/, tag);
    assert.match(out, /\(as of 7:25 AM\)/, `${tag}: an asOf more than a minute before the read is shown`);
    assert.match(out, /partial: some usage windows were unavailable\./, tag);
    assert.match(out, /unknown: grok isn't installed\./, tag);
    assert.match(out, /local model: no limits/, tag);
    assert.match(out, /also opus-. \(opus\)/, tag);
    if (utf8) {
      assert.match(out, /\(Claude max ✨ ünïcödé\)/);
      assert.match(out, /Ünïcödé 週間/);
      assert.match(out, /[█░]/);
    } else {
      assert.match(out, /\(Claude max \? unicode\)/);
      assert.match(out, /Unicode \?\?/);
      assert.ok(!/[█░]/.test(out));
    }
  }
  const sameMinute = UsageReportSchema.parse({
    ...r,
    groups: [chartGroup({ asOf: new Date(NOW - 30_000).toISOString(), windows: [win({ usedPercent: 5 })] })],
  });
  const close = renderUsageChart(sameMinute, { width: 120, utf8: true, color: false, now: NOW, timeZone: "UTC" });
  assert.doesNotMatch(close, /as of 7:29/, "an asOf within a minute of the read isn't repeated");
});

test("reset times follow the chart's time zone across midnight, and a bad zone falls back to UTC", () => {
  const r = UsageReportSchema.parse({
    version: 1,
    generatedAt: READ,
    groups: [chartGroup({ windows: [win({ label: "5-hour", usedPercent: 50, resetsAt: "2026-12-06T09:00:00Z" })] })],
  });
  const resets = (timeZone: string) => {
    const out = renderUsageChart(r, { width: 100, utf8: false, color: false, now: NOW, timeZone });
    return /resets (.+)$/m.exec(out)?.[1];
  };
  // 07:30Z is 11:30 PM Saturday in Los Angeles; 09:00Z is 1:00 AM Sunday there, the next calendar day.
  assert.equal(resets("America/Los_Angeles"), "Sun 1:00 AM");
  assert.equal(resets("UTC"), "9:00 AM");
  assert.equal(resets("Asia/Tokyo"), "6:00 PM");
  assert.doesNotThrow(() => resets("Not/A_Zone"));
  assert.equal(resets("Not/A_Zone"), "9:00 AM", "an invalid zone renders in UTC");
});
