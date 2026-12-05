import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { agyUsage, grokUsage, museUsage, opencodeUsage, piUsage } from "../src/usage/cli-sources.ts";
import type { SourceContext, UsageAccount, UsageReading } from "../src/usage/types.ts";

const FIXTURES = join(import.meta.dirname, "fixtures", "usage");
const agyFixture = readFileSync(join(FIXTURES, "agy-usage.json"), "utf8").trim();
const museFixture = readFileSync(join(FIXTURES, "muse-usage.json"), "utf8").trim();

function tmp(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "usage-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function script(dir: string, name: string, body: string): { path: string; log: string } {
  const path = join(dir, name);
  const log = join(dir, `${name}.argv`);
  writeFileSync(path, `#!/bin/sh\necho "$*" >> '${log}'\n${body}\n`);
  chmodSync(path, 0o700);
  return { path, log };
}

const argv = (log: string): string[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

function account(provider: UsageAccount["provider"], command: string | null, extra: Partial<UsageAccount> = {}): UsageAccount {
  return {
    key: "k", provider, title: provider, command, configDir: null, customCommand: false,
    hasExtraArgs: false, workers: [{ name: provider, model: null }], declared: null, ...extra,
  };
}

function ctx(signal: AbortSignal = new AbortController().signal, timeoutMs = 10_000): SourceContext {
  return { timeoutMs, signal, now: () => Date.parse("2026-11-29T20:00:00Z"), env: { ...process.env } };
}

/** agy fake: prints `version` for --version; for -p prints stdout file contents, exits `code`. */
function fakeAgy(dir: string, version: string, payload: string, code = 0, stderr = "") {
  const data = join(dir, "payload.json");
  writeFileSync(data, payload);
  return script(dir, "agy",
    `case "$1" in --version) echo '${version}'; exit 0;; esac\ncat '${data}'\n` +
    (stderr ? `echo '${stderr}' >&2\n` : "") + `exit ${code}`);
}

test("agy: exact argv, 4 buckets, semantic ids, precision, epoch-0", async (t) => {
  const dir = tmp(t);
  const agy = fakeAgy(dir, "agy 1.5.20", agyFixture);
  const reading = await agyUsage(account("agy", agy.path), ctx());
  assert.deepEqual(argv(agy.log), ["--version", "-p /usage --output-format json"]);
  assert.equal(reading.status, "ok");
  assert.equal(reading.plan, null);
  assert.equal(reading.asOf, null);
  assert.equal(reading.source, "agy /usage");
  assert.equal(reading.windows.length, 4);
  assert.deepEqual(reading.windows.map((w) => w.id), [
    "agy:group:1:weekly", "agy:group:1:5h", "agy:group:2:weekly", "agy:group:2:5h",
  ]);
  assert.deepEqual(reading.windows.map((w) => w.label), ["Gemini wk", "Gemini 5h", "Claude+GPT wk", "Claude+GPT 5h"]);
  assert.ok(reading.windows.every((w) => w.label.length <= 14));
  const five = reading.windows[1]!;
  assert.equal(five.leftPercent, 58);
  assert.equal(five.usedPercent, 42);
  assert.equal(five.scope, "Gemini Models");
  assert.equal(reading.windows[0]!.resetsAt, "2026-12-03T15:26:58.000Z");
  assert.equal(reading.windows[2]!.resetsAt, null);
  assert.doesNotMatch(JSON.stringify(reading), /gemini-5h|3p-weekly/);
});

test("agy: old or odd versions never run -p", async (t) => {
  for (const version of ["1.1.10", "1.1.11-rc.1", "agy 1.1.11 extra", "garbage"]) {
    const dir = tmp(t);
    const agy = fakeAgy(dir, version, agyFixture);
    const reading = await agyUsage(account("agy", agy.path), ctx());
    assert.equal(reading.status, "unknown", version);
    assert.equal(reading.windows.length, 0);
    assert.deepEqual(argv(agy.log), ["--version"], version);
  }
  const dir = tmp(t);
  const agy = fakeAgy(dir, "v1.1.11", agyFixture);
  assert.equal((await agyUsage(account("agy", agy.path), ctx())).status, "ok");
});

test("agy: failing --version never runs -p", async (t) => {
  const dir = tmp(t);
  const agy = script(dir, "agy", "echo 1.5.20\nexit 1");
  const reading = await agyUsage(account("agy", agy.path), ctx());
  assert.equal(reading.status, "unknown");
  assert.deepEqual(argv(agy.log), ["--version"]);
});

test("agy: custom wrapper command never spawns", async (t) => {
  const dir = tmp(t);
  const agy = fakeAgy(dir, "1.5.20", agyFixture);
  const reading = await agyUsage(account("agy", agy.path, { customCommand: true }), ctx());
  assert.equal(reading.status, "unknown");
  assert.equal(reading.reason, "custom agy command isn't probed for safety.");
  assert.deepEqual(argv(agy.log), []);
});

test("agy: mixed valid and invalid buckets are partial", async (t) => {
  const dir = tmp(t);
  const body = JSON.parse(agyFixture);
  body.command.data.groups[0].buckets[0].remaining_fraction = 1.5;
  const agy = fakeAgy(dir, "1.5.20", JSON.stringify(body));
  const reading = await agyUsage(account("agy", agy.path), ctx());
  assert.equal(reading.status, "partial");
  assert.equal(reading.reason, "some usage windows were unavailable.");
  assert.equal(reading.windows.length, 3);
});

test("agy: tripwire discards data", async (t) => {
  for (const mutate of [
    (b: any) => { b.num_turns = 1; },
    (b: any) => { b.usage.total_tokens = 5; },
    (b: any) => { b.command.name = "other"; },
  ]) {
    const dir = tmp(t);
    const body = JSON.parse(agyFixture);
    mutate(body);
    const agy = fakeAgy(dir, "1.5.20", JSON.stringify(body));
    const reading = await agyUsage(account("agy", agy.path), ctx());
    assert.equal(reading.status, "unknown");
    assert.equal(reading.windows.length, 0);
    assert.equal(reading.reason, "agy answered /usage with a model turn, so rex-pack ignored it.");
  }
});

test("agy: exit 2 distinguishes API key mode", async (t) => {
  const dirA = tmp(t);
  const withKey = await agyUsage(account("agy", fakeAgy(dirA, "1.5.20", "", 2, "using GEMINI_API_KEY").path), ctx());
  assert.equal(withKey.reason, "agy uses an API key: no account quota.");
  const dirB = tmp(t);
  const without = await agyUsage(account("agy", fakeAgy(dirB, "1.5.20", "", 2, "boom").path), ctx());
  assert.equal(without.reason, "couldn't read usage.");
});

test("muse: fixture maps plan, windows, asOf", async (t) => {
  const dir = tmp(t);
  writeFileSync(join(dir, "m.json"), museFixture);
  const muse = script(dir, "muse", `cat '${join(dir, "m.json")}'`);
  const reading = await museUsage(account("muse", muse.path), ctx());
  assert.deepEqual(argv(muse.log), ["usage --json"]);
  assert.equal(reading.status, "ok");
  assert.equal(reading.plan, "Muse Code High Usage");
  assert.equal(reading.asOf, new Date(1795985640000).toISOString());
  assert.deepEqual(reading.windows.map((w) => [w.id, w.label, w.leftPercent]), [
    ["muse:window", "window", 99], ["muse:weekly", "weekly", 92],
  ]);
  assert.equal(reading.windows[1]!.durationMins, 10080);
  assert.equal(reading.windows[0]!.resetsAt, new Date(1795990200000).toISOString());
  assert.equal(reading.source, "muse usage");
});

test("muse: partial, null allowance, not logged in, non-JSON", async (t) => {
  const run = async (body: string, code = 0) => {
    const dir = tmp(t);
    writeFileSync(join(dir, "o"), body);
    return museUsage(account("muse", script(dir, "muse", `cat '${join(dir, "o")}'\nexit ${code}`).path), ctx());
  };
  const bad = JSON.parse(museFixture);
  bad.allowance.weekly.usedPercent = -3;
  const partial = await run(JSON.stringify(bad));
  assert.equal(partial.status, "partial");
  assert.equal(partial.windows.length, 1);
  assert.equal((await run('{"schemaVersion":1,"allowance":null,"reason":"x","hint":null}')).reason, "Muse reported no allowance.");
  assert.equal((await run("muse usage: not logged in", 1)).reason, "Muse is not signed in.");
  assert.equal((await run("<html>")).reason, "couldn't read usage.");
  assert.equal((await run('{"schemaVersion":2,"allowance":null}')).reason, "couldn't read usage.");
});

test("grok: documented refusals and unverified JSON", async (t) => {
  const run = async (body: string, code: number) => {
    const dir = tmp(t);
    writeFileSync(join(dir, "o"), body);
    const grok = script(dir, "grok", `cat '${join(dir, "o")}'\nexit ${code}`);
    const reading = await grokUsage(account("grok", grok.path), ctx());
    assert.deepEqual(argv(grok.log), ["usage --json"]);
    return reading;
  };
  assert.equal((await run("grok usage can't show your plan's usage here yet. Run /usage inside grok instead.", 1)).reason,
    "grok shows plan usage only inside its TUI (/usage).");
  assert.equal((await run("Usage limits are managed by your team.", 0)).reason, "grok usage limits are managed by your team.");
  assert.equal((await run("Error: not logged in", 1)).reason, "grok is not signed in.");
  assert.equal((await run('{"plan":"x"}', 0)).reason, "grok's usage format isn't verified yet.");
  assert.equal((await run("weird", 1)).reason, "couldn't read usage.");
});

test("pi: spawns nothing", async () => {
  const reading = await piUsage(account("pi", "/nonexistent/pi"), ctx());
  assert.equal(reading.status, "unknown");
  assert.equal(reading.reason, "pi doesn't report usage.");
  assert.equal(reading.source, null);
});

test("opencode: spawns nothing", async () => {
  const reading = await opencodeUsage(account("opencode", "/nonexistent/opencode"), ctx());
  assert.equal(reading.status, "unknown");
  assert.equal(reading.reason, "opencode doesn't report usage.");
  assert.equal(reading.source, null);
});

test("abort kills the child process group", async (t) => {
  const dir = tmp(t);
  const pidFile = join(dir, "pid");
  const helperFile = join(dir, "helper");
  const muse = script(dir, "muse", `echo $$ > '${pidFile}'\nsleep 30 &\necho $! > '${helperFile}'\nwait`);
  const controller = new AbortController();
  const pending = museUsage(account("muse", muse.path), ctx(controller.signal));
  for (let i = 0; i < 200 && !(existsSync(pidFile) && readFileSync(pidFile, "utf8").trim()); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  for (let i = 0; i < 200 && !(existsSync(helperFile) && readFileSync(helperFile, "utf8").trim()); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  const helper = Number(readFileSync(helperFile, "utf8").trim());
  assert.ok(helper > 0);
  controller.abort();
  const reading = await pending;
  assert.equal(reading.status, "unknown");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.throws(() => process.kill(helper, 0), { code: "ESRCH" });
});

test("TERM-resistant helpers are killed even when the read succeeds", async (t) => {
  const dir = tmp(t);
  const quiet = join(dir, "quiet");
  const holder = join(dir, "holder");
  const body = `sh -c "trap '' TERM; echo \\$\\$ > '${quiet}'; sleep 5" </dev/null >/dev/null 2>&1 &\n` +
    `sh -c "trap '' TERM; echo \\$\\$ > '${holder}'; sleep 5" </dev/null 2>/dev/null &\n` +
    `for i in 1 2 3 4 5 6 7 8 9 10 20 30 40 50; do [ -s '${quiet}' ] && [ -s '${holder}' ] && break; sleep 0.1; done\n` +
    `echo '${museFixture.replace(/'/g, "'\\''")}'\nexit 0`;
  const muse = script(dir, "muse", body);
  const reading = await museUsage(account("muse", muse.path), ctx());
  assert.equal(reading.status, "ok");
  for (const file of [quiet, holder]) {
    const helper = Number(readFileSync(file, "utf8").trim());
    assert.ok(helper > 0, file);
    assert.throws(() => process.kill(helper, 0), { code: "ESRCH" }, `helper ${helper} is gone`);
  }
});

test("timeout kills the child and reports unknown", async (t) => {
  const dir = tmp(t);
  const muse = script(dir, "muse", "exec sleep 30");
  const started = Date.now();
  const reading = await museUsage(account("muse", muse.path), ctx(new AbortController().signal, 200));
  assert.equal(reading.status, "unknown");
  assert.ok(Date.now() - started < 5000);
});

test("stderr secrets never reach the reading", async (t) => {
  const dir = tmp(t);
  const secret = "person@example.test sk-secret1234567890";
  for (const [source, provider] of [[agyUsage, "agy"], [museUsage, "muse"], [grokUsage, "grok"]] as const) {
    const d = join(dir, provider);
    (await import("node:fs")).mkdirSync(d);
    const bin = script(d, provider, `echo '${secret}' >&2\nif [ "$1" = "--version" ]; then echo 1.5.20; exit 0; fi\nexit 1`);
    const reading = await source(account(provider, bin.path), ctx());
    assert.doesNotMatch(JSON.stringify(reading), /person@example|sk-secret/);
  }
});

test("agy: multiline version output never runs -p", async (t) => {
  const dir = tmp(t);
  const agy = script(dir, "agy", `printf 'agy\\n1.5.20\\n'\nexit 0`);
  const reading = await agyUsage(account("agy", agy.path), ctx());
  assert.equal(reading.status, "unknown");
  assert.deepEqual(argv(agy.log), ["--version"]);
  // Trailing newline and surrounding spaces alone are fine.
  const ok = fakeAgy(tmp(t), "  agy 1.5.20  ", agyFixture);
  assert.equal((await agyUsage(account("agy", ok.path), ctx())).status, "ok");
});

test("agy: --version timeout never runs -p", async (t) => {
  const dir = tmp(t);
  const agy = script(dir, "agy", `case "$1" in --version) exec sleep 30;; esac`);
  const controller = new AbortController();
  // Hold the read timeout until the fake agy has actually started and logged --version;
  // otherwise first-exec script startup on macOS can outlast a short fixed timeout.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let pending: Promise<UsageReading> | undefined;
  try {
    pending = agyUsage(account("agy", agy.path), ctx(controller.signal, 200));
    const deadline = Date.now() + 5000;
    while (!(existsSync(agy.log) && readFileSync(agy.log, "utf8").includes("--version\n")) && Date.now() < deadline) {
      await sleep(20);
    }
    assert.deepEqual(argv(agy.log), ["--version"]);
    t.mock.timers.tick(200);
    t.mock.timers.reset();
    const reading = await pending;
    assert.equal(reading.status, "unknown");
    assert.equal(reading.reason, "couldn't verify the agy version, so usage wasn't read.");
    assert.deepEqual(argv(agy.log), ["--version"]);
  } finally {
    t.mock.timers.reset();
    controller.abort();
    await pending?.catch(() => {});
  }
});

test("agy: exit 2 with generic API-key text is not an API-key account", async (t) => {
  for (const text of ["For API key setup, see --help", "For help using an API key, see --help"]) {
    const reading = await agyUsage(account("agy", fakeAgy(tmp(t), "1.5.20", "", 2, text).path), ctx());
    assert.equal(reading.reason, "couldn't read usage.", text);
  }
});

test("agy: exit 2 with an affirmative API-key diagnostic", async (t) => {
  for (const text of ["GEMINI_API_KEY is set", "using GEMINI_API_KEY", "Usage is not available with an API key", "/usage cannot be used with an API key"]) {
    const reading = await agyUsage(account("agy", fakeAgy(tmp(t), "1.5.20", "", 2, text).path), ctx());
    assert.equal(reading.reason, "agy uses an API key: no account quota.", text);
  }
});

test("agy: exit 2 with a negated API-key diagnostic is not an API-key account", async (t) => {
  for (const text of ["API key mode is disabled", "GEMINI_API_KEY not set", "running without an API key"]) {
    const reading = await agyUsage(account("agy", fakeAgy(tmp(t), "1.5.20", "", 2, text).path), ctx());
    assert.equal(reading.reason, "couldn't read usage.", text);
  }
});

test("agy: inherited-property window names and malformed resets keep valid siblings", async (t) => {
  const body = JSON.parse(agyFixture);
  const group = body.command.data.groups[0];
  group.buckets.push({ window: "constructor", remaining_fraction: 0.5, reset_time: "1970-01-01T00:00:00Z" });
  group.buckets.push({ window: "__proto__", remaining_fraction: 0.4, reset_time: "1970-01-01T00:00:00Z" });
  const reading = await agyUsage(account("agy", fakeAgy(tmp(t), "1.5.20", JSON.stringify(body)).path), ctx());
  assert.equal(reading.status, "ok");
  assert.equal(reading.windows.length, 6);
  assert.ok(reading.windows.some((w) => w.id === "agy:group:1:3"));

  const bad = JSON.parse(agyFixture);
  bad.command.data.groups[0].buckets[0].reset_time = "not a time";
  const partial = await agyUsage(account("agy", fakeAgy(tmp(t), "1.5.20", JSON.stringify(bad)).path), ctx());
  assert.equal(partial.status, "partial");
  assert.equal(partial.windows.length, 4);
  assert.equal(partial.windows[0]!.resetsAt, null);
});

test("grok: passes the normalized config dir as GROK_HOME, or unsets it", async (t) => {
  const dir = tmp(t);
  const out = join(dir, "home");
  const grok = script(dir, "grok", `printf '%s' "\${GROK_HOME-UNSET}" > '${out}'\nexit 1`);
  await grokUsage(account("grok", grok.path, { configDir: "/some/normalized/dir" }), ctx());
  assert.equal(readFileSync(out, "utf8"), "/some/normalized/dir");
  const inherited: SourceContext = { ...ctx(), env: { ...process.env, GROK_HOME: "/ambient" } };
  await grokUsage(account("grok", grok.path, { configDir: null }), inherited);
  assert.equal(readFileSync(out, "utf8"), "UNSET");
});

async function gone(pidFile: string): Promise<boolean> {
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(pid > 0);
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 20)); } catch { return true; }
  }
  return false;
}

test("muse: valid JSON then leader exits leaving a redirected-pipe helper: ok and helper reaped", async (t) => {
  const dir = tmp(t);
  writeFileSync(join(dir, "m.json"), museFixture);
  const muse = script(dir, "muse",
    `sleep 5 </dev/null >/dev/null 2>&1 &\necho $! > '${join(dir, "helper.pid")}'\ncat '${join(dir, "m.json")}'`);
  const reading = await museUsage(account("muse", muse.path), ctx());
  assert.equal(reading.status, "ok");
  assert.equal(await gone(join(dir, "helper.pid")), true);
});

test("muse: helper holding stdout open does not stall until timeout and is reaped", async (t) => {
  const dir = tmp(t);
  writeFileSync(join(dir, "m.json"), museFixture);
  const muse = script(dir, "muse", `sleep 5 &\necho $! > '${join(dir, "helper.pid")}'\ncat '${join(dir, "m.json")}'`);
  const started = Date.now();
  const reading = await museUsage(account("muse", muse.path), ctx(new AbortController().signal, 8000));
  assert.equal(reading.status, "ok");
  assert.ok(Date.now() - started < 4000);
  assert.equal(await gone(join(dir, "helper.pid")), true);
});

test("muse: readAt is stamped at completion", async (t) => {
  const dir = tmp(t);
  writeFileSync(join(dir, "m.json"), museFixture);
  const muse = script(dir, "muse", `cat '${join(dir, "m.json")}'`);
  const base = Date.parse("2026-11-29T20:00:00Z");
  const t0 = Date.now();
  const clock: SourceContext = { ...ctx(), now: () => base + (Date.now() - t0) * 1000 };
  const reading = await museUsage(account("muse", muse.path), clock);
  assert.ok(Date.parse(reading.readAt) - base >= 10_000);
});

test("CLI SIGINT and SIGTERM reap a TERM-resistant helper before exiting", async (t) => {
  const { spawn } = await import("node:child_process");
  const { existsSync } = await import("node:fs");
  for (const [sig, expectedCode] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    const dir = tmp(t);
    const helperPidFile = join(dir, "helper.pid");
    const readyFile = join(dir, "ready");
    const muse = script(dir, "muse",
      `(/bin/sh -c 'trap "" TERM; echo $$ > "${helperPidFile}"; : > "${readyFile}"; exec sleep 10' </dev/null >/dev/null 2>&1 &)\nsleep 10`);
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ workers: { muse: { command: muse.path } } }));
    const child = spawn(process.execPath, ["--experimental-strip-types", join(process.cwd(), "src/cli.ts"), "usage", "muse", "--json"], {
      env: { ...process.env, REX_PACK_CONFIG: cfgPath },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => { out += String(d); });
    const deadline = Date.now() + 5000;
    while (!existsSync(readyFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(existsSync(readyFile), `${sig}: fake muse started`);
    const helperPid = Number(readFileSync(helperPidFile, "utf8").trim());
    assert.ok(helperPid > 0);
    child.kill(sig);
    const exitCode = await new Promise<number | null>((resolve) => child.once("exit", (c) => resolve(c)));
    assert.equal(exitCode, expectedCode, sig);
    assert.equal(out, "", sig);
    assert.throws(() => process.kill(helperPid, 0), { code: "ESRCH" }, `${sig}: helper ${helperPid} must be dead at CLI exit`);
  }
});
