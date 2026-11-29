import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { codexUsage } from "../src/usage/codex.ts";
import type { SourceContext, UsageAccount, UsageReading } from "../src/usage/types.ts";

const command = fileURLToPath(new URL("./fake-codex.ts", import.meta.url));
const data = JSON.parse(readFileSync(new URL("./fixtures/usage/codex-rate-limits.json", import.meta.url), "utf8"));

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function run(t: TestContext, behavior: Record<string, unknown> = {}, opts: { signal?: AbortSignal } = {}) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "rex-usage-codex-"));
  writeFileSync(join(dir, "fake.json"), JSON.stringify({ account: clone(data.account), ...behavior }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const account: UsageAccount = {
    key: "k", provider: "codex", title: "codex", command, configDir: dir, customCommand: false,
    hasExtraArgs: false, workers: [{ name: "codex", model: null }], declared: null,
  };
  const ctx: SourceContext = {
    timeoutMs: 5000, signal: opts.signal ?? new AbortController().signal, now: () => Date.UTC(2026, 10, 29, 12),
    env: { ...process.env, REX_PACK_FIXTURE: "x" },
  };
  const wire = () => readFileSync(join(dir, "wire.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { dir, account, ctx, wire, read: () => codexUsage(account, ctx) };
}

const secrets = ["person@example.test", "11111111-2222-3333-4444-555555555555", "sk-test-credits-balance-9999",
  "opaque-9f8e7d6c5b4a3f2e1d0c", "balance", "email", "accountId"];

test("sends exactly the four read-only calls with exact params", async (t) => {
  const f = run(t, { rateLimits: clone(data.full) });
  await f.read();
  const [header, ...frames] = f.wire();
  assert.equal(header.cwd, realpathSync(tmpdir()));
  assert.equal(header.env.rexPack, false);
  assert.equal(header.env.configHome, f.dir);
  assert.deepEqual(frames.map((frame) => frame.method), ["initialize", "initialized", "account/read", "account/rateLimits/read"]);
  assert.deepEqual(frames[0].params, { clientInfo: { name: "rex-pack", version: "0.1.0" } });
  assert.deepEqual(frames[2].params, { refreshToken: false });
  assert.deepEqual(frames[3].params, { excludeResetCreditDetails: true });
  assert.ok(!JSON.stringify(frames).includes("supportsLunaReserve"));
});

test("rejects server-initiated requests with a JSON-RPC error", async (t) => {
  const f = run(t, { rateLimits: clone(data.full), serverRequest: true });
  const reading = await f.read();
  assert.equal(reading.status, "ok");
  const reply = f.wire().find((frame) => frame.id === 900);
  assert.ok(reply?.error);
  assert.equal(reply.result, undefined);
});

test("maps account, scoped and spend cap windows with local ids", async (t) => {
  const f = run(t, { rateLimits: clone(data.full) });
  const reading = await f.read();
  assert.equal(reading.status, "ok");
  assert.equal(reading.plan, "ChatGPT Pro");
  assert.equal(reading.source, "codex app-server");
  assert.deepEqual(reading.flags, []);
  assert.deepEqual(reading.windows.map((w) => [w.id, w.label, w.kind, w.durationMins, w.scope, w.usedPercent, w.leftPercent]), [
    ["codex:primary", "weekly", "weekly", 10080, null, 15, 85],
    ["codex:secondary", "5-hour", "5h", 300, null, 40.5, 59.5],
    ["codex:spend_cap", "spend cap", "other", null, null, 30, 70],
    ["codex:scoped:1:primary", "GPT-5 Sol win", "other", null, "GPT-5 Sol", 5, 95],
  ]);
  assert.equal(reading.windows[0]?.resetsAt, new Date(4070908800 * 1000).toISOString());
});

test("falls back to legacy rateLimits when the map is empty and sets blocked", async (t) => {
  const f = run(t, { rateLimits: clone(data.legacyOnly) });
  const reading = await f.read();
  assert.equal(reading.status, "ok");
  assert.deepEqual(reading.windows.map((w) => [w.id, w.leftPercent]), [["codex:primary", 0], ["codex:secondary", 80]]);
  assert.deepEqual(reading.flags, ["blocked"]);
});

test("ordinaryUsageAllowed false and spendControlReached set blocked", async (t) => {
  const a = clone(data.full);
  a.ordinaryUsageAllowed = false;
  assert.deepEqual((await run(t, { rateLimits: a }).read()).flags, ["blocked"]);
  const b = clone(data.full);
  b.rateLimitsByLimitId.codex.spendControlReached = true;
  assert.deepEqual((await run(t, { rateLimits: b }).read()).flags, ["blocked"]);
  // ordinaryUsageAllowed true is authoritative over rateLimitReachedType.
  const c = clone(data.legacyOnly);
  c.ordinaryUsageAllowed = true;
  assert.deepEqual((await run(t, { rateLimits: c }).read()).flags, []);
});

test("keeps valid windows and marks partial when one is malformed", async (t) => {
  const limits = clone(data.full);
  limits.rateLimitsByLimitId.codex.secondary = { usedPercent: "lots", windowDurationMins: 300 };
  const reading = await run(t, { rateLimits: limits }).read();
  assert.equal(reading.status, "partial");
  assert.equal(reading.reason, "some usage windows were unavailable.");
  assert.deepEqual(reading.windows.map((w) => w.id), ["codex:primary", "codex:spend_cap", "codex:scoped:1:primary"]);
});

test("no valid windows is partial with a fixed reason", async (t) => {
  const reading = await run(t, { rateLimits: { accountId: null, rateLimits: null, rateLimitsByLimitId: null } }).read();
  assert.equal(reading.status, "partial");
  assert.equal(reading.reason, "Codex reported no limit windows.");
  assert.deepEqual(reading.windows, []);
});

test("account id mismatch is unknown", async (t) => {
  const limits = clone(data.full);
  limits.accountId = "99999999-2222-3333-4444-555555555555";
  const reading = await run(t, { rateLimits: limits }).read();
  assert.equal(reading.status, "unknown");
  assert.equal(reading.reason, "Codex account changed during read.");
  assert.ok(!JSON.stringify(reading).includes("99999999"));
});

test("signed out and API key accounts are unknown with fixed reasons", async (t) => {
  const out = await run(t, { signedOut: true }).read();
  assert.equal(out.status, "unknown");
  assert.equal(out.reason, "Codex is not signed in.");
  const key = await run(t, { account: { account: { type: "apiKey" }, requiresOpenaiAuth: false } }).read();
  assert.equal(key.reason, "Codex uses an API key: no plan limits.");
  assert.equal(key.source, "codex app-server");
  assert.ok(key.readAt);
});

test("plan names map known types and wrap other safe ones", async (t) => {
  const plan = async (planType: string): Promise<UsageReading["plan"]> => {
    const account = { account: { type: "chatgpt", planType }, requiresOpenaiAuth: true };
    return (await run(t, { account, rateLimits: clone(data.full) }).read()).plan;
  };
  assert.equal(await plan("prolite"), "ChatGPT Pro Lite");
  assert.equal(await plan("unknown"), null);
  assert.equal(await plan("brand_new"), "ChatGPT (brand_new)");
  assert.equal(await plan("person@example.test"), null);
});

test("no secret marker reaches the reading", async (t) => {
  const reading = await run(t, { rateLimits: clone(data.full) }).read();
  const text = JSON.stringify(reading);
  for (const secret of secrets) assert.ok(!text.includes(secret), secret);
});

test("abort kills the server process group", async (t) => {
  const controller = new AbortController();
  const f = run(t, { rateLimits: clone(data.full), hangRateLimits: true }, { signal: controller.signal });
  const pending = f.read();
  const pidFile = join(f.dir, "pid");
  let pid = 0;
  for (let i = 0; i < 300 && !pid; i++) {
    try { pid = Number(readFileSync(pidFile, "utf8")); } catch { await sleep(10); }
  }
  assert.ok(pid > 0, "server reached rateLimits/read");
  controller.abort();
  const reading = await pending;
  assert.equal(reading.status, "unknown");
  let alive = true;
  for (let i = 0; i < 100 && alive; i++) {
    try { process.kill(pid, 0); await sleep(20); } catch { alive = false; }
  }
  assert.equal(alive, false);
});

function scriptAccount(t: TestContext, body: string): { account: UsageAccount; dir: string } {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "rex-usage-codex-sh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "codex");
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  const account: UsageAccount = {
    key: "k", provider: "codex", title: "codex", command: path, configDir: dir, customCommand: false,
    hasExtraArgs: false, workers: [{ name: "codex", model: null }], declared: null,
  };
  return { account, dir };
}

async function pidGone(pidFile: string): Promise<boolean> {
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(pid > 0);
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); await sleep(20); } catch { return true; }
  }
  return false;
}

const baseCtx = (): SourceContext => ({
  timeoutMs: 10_000, signal: new AbortController().signal, now: () => Date.UTC(2026, 10, 29, 12), env: { ...process.env },
});

test("leader exits first leaving a redirected-pipe helper: settles fast and the helper is reaped", async (t) => {
  const f = scriptAccount(t, `sleep 5 </dev/null >/dev/null 2>&1 &\necho $! > '__DIR__/helper.pid'\nexit 0`);
  writeFileSync(f.account.command!, readFileSync(f.account.command!, "utf8").replace("__DIR__", f.dir), { mode: 0o700 });
  const started = Date.now();
  const reading = await codexUsage(f.account, baseCtx());
  assert.equal(reading.status, "unknown");
  assert.ok(Date.now() - started < 4000);
  assert.equal(await pidGone(join(f.dir, "helper.pid")), true);
});

test("leader exits first leaving a helper that holds stdout: no wait until timeout, helper reaped", async (t) => {
  const f = scriptAccount(t, `sleep 5 &\necho $! > '__DIR__/helper.pid'\nexit 0`);
  writeFileSync(f.account.command!, readFileSync(f.account.command!, "utf8").replace("__DIR__", f.dir), { mode: 0o700 });
  const started = Date.now();
  const reading = await codexUsage(f.account, { ...baseCtx(), timeoutMs: 8000 });
  assert.equal(reading.status, "unknown");
  assert.ok(Date.now() - started < 4000, "did not wait for the helper's pipe");
  assert.equal(await pidGone(join(f.dir, "helper.pid")), true);
});

test("readAt and asOf are stamped at completion", async (t) => {
  const f = run(t, { rateLimits: clone(data.full) });
  const base = Date.UTC(2026, 10, 29, 12);
  const t0 = Date.now();
  // Fake time advances 1000x faster than the wall clock.
  const ctx: SourceContext = { ...f.ctx, now: () => base + (Date.now() - t0) * 1000 };
  const reading = await codexUsage(f.account, ctx);
  assert.equal(reading.status, "ok");
  assert.equal(reading.readAt, reading.asOf);
  assert.ok(Date.parse(reading.readAt) - base >= 20_000, "readAt reflects the post-read clock");
});

test("a present but malformed resetsAt keeps the window and marks partial", async (t) => {
  const limits = clone(data.full);
  limits.rateLimitsByLimitId.codex.primary.resetsAt = "garbage";
  const reading = await run(t, { rateLimits: limits }).read();
  assert.equal(reading.status, "partial");
  assert.equal(reading.reason, "some usage windows were unavailable.");
  assert.equal(reading.windows.find((w) => w.id === "codex:primary")?.resetsAt, null);
  const none = clone(data.full);
  delete none.rateLimitsByLimitId.codex.primary.resetsAt;
  assert.equal((await run(t, { rateLimits: none }).read()).status, "ok");
});
