import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { createClaudeUsage, type ClaudeUsageQuery } from "../src/usage/claude.ts";
import type { SourceContext, UsageAccount } from "../src/usage/types.ts";

const account: UsageAccount = {
  key: "k", provider: "claude", title: "claude", command: "/fixture/claude", configDir: "/chosen",
  customCommand: false, hasExtraArgs: false, workers: [{ name: "claude", model: null }], declared: null,
};

function context(signal: AbortSignal = new AbortController().signal): SourceContext {
  return { timeoutMs: 5000, signal, now: () => Date.UTC(2026, 10, 29, 12), env: { PATH: "/bin", REX_PACK_X: "1", ANTHROPIC_API_KEY: "sk-test-x" } };
}

const RESET = "2099-01-01T00:00:00Z";

interface Fake {
  options: Options;
  yielded: SDKUserMessage[];
  closed: number;
  usageArgs: unknown[];
  source: ReturnType<typeof createClaudeUsage>;
  finished: Promise<void>;
}

function fake(usage: unknown, info: unknown = { apiProvider: "firstParty", subscriptionType: "Claude Ultra", email: "person@example.test", organization: "Acme sk-test-org" }, opts: {
  noUsage?: boolean; hang?: boolean;
} = {}): Fake {
  const state = { yielded: [] as SDKUserMessage[], closed: 0, usageArgs: [] as unknown[] } as Fake;
  let finish!: () => void;
  state.finished = new Promise<void>((resolve) => { finish = resolve; });
  state.source = createClaudeUsage({
    loadQuery: async () => (params) => {
      state.options = params.options;
      void (async () => {
        for await (const message of params.prompt) state.yielded.push(message);
        finish();
      })();
      const q: ClaudeUsageQuery = {
        accountInfo: async () => info,
        close: () => { state.closed++; },
        [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<SDKMessage>>(() => {}) }),
      };
      if (!opts.noUsage) {
        q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async (o) => {
          state.usageArgs.push(o);
          if (opts.hang) return new Promise(() => {});
          return usage;
        };
      }
      return q;
    },
  });
  return state;
}

const full = {
  session: { total_cost_usd: 0 },
  subscription_type: "max",
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 12.5, resets_at: RESET },
    seven_day: { utilization: 10, resets_at: RESET },
    seven_day_opus: null,
    seven_day_sonnet: { utilization: 30, resets_at: RESET },
    seven_day_oauth_apps: { utilization: 99, resets_at: RESET },
    extra_usage: { is_enabled: true, used_credits: 5, monthly_limit: 10, utilization: 50 },
    model_scoped: [
      { display_name: "Sonnet", utilization: 30, resets_at: RESET },
      { display_name: "Fable", utilization: 0, resets_at: RESET },
    ],
  },
};

test("maps windows, dedupes model_scoped and ignores oauth apps and extra usage", async () => {
  const f = fake(full);
  const reading = await f.source(account, context());
  assert.equal(reading.status, "ok");
  assert.equal(reading.plan, "Claude Ultra");
  assert.equal(reading.source, "Claude SDK");
  assert.equal(reading.asOf, null);
  assert.deepEqual(reading.windows.map((w) => [w.id, w.label, w.scope, w.usedPercent, w.leftPercent, w.resetsAt]), [
    ["five_hour", "5-hour", null, 12.5, 87.5, "2099-01-01T00:00:00.000Z"],
    ["seven_day", "weekly", null, 10, 90, "2099-01-01T00:00:00.000Z"],
    ["seven_day_sonnet", "Sonnet wk", "Sonnet", 30, 70, "2099-01-01T00:00:00.000Z"],
    ["model:2", "Fable wk", "Fable", 0, 100, "2099-01-01T00:00:00.000Z"],
  ]);
  assert.deepEqual(f.usageArgs, [{ skipBehaviors: true }]);
});

test("launches with zero turns and isolated options", async () => {
  const f = fake(full);
  const reading = await f.source(account, context());
  assert.equal(reading.status, "ok");
  const o = f.options;
  assert.deepEqual(o.settingSources, []);
  assert.equal(o.persistSession, false);
  assert.equal(o.strictMcpConfig, true);
  assert.deepEqual(o.mcpServers, {});
  assert.equal(o.pathToClaudeCodeExecutable, "/fixture/claude");
  assert.equal(o.env?.CLAUDE_CONFIG_DIR, "/chosen");
  assert.equal(o.env?.REX_PACK_X, undefined);
  assert.equal(o.env?.ANTHROPIC_API_KEY, undefined);
  assert.equal(typeof o.spawnClaudeCodeProcess, "function");
  assert.ok(o.abortController);
  assert.notEqual(o.cwd, undefined);
  // The prompt stream ended without ever yielding, and the temp cwd was removed.
  await f.finished;
  assert.deepEqual(f.yielded, []);
  assert.equal(f.closed, 1);
  assert.equal(existsSync(o.cwd!), false);
});

test("keeps valid windows and marks partial when one is malformed", async () => {
  const bad = structuredClone(full);
  (bad.rate_limits.five_hour as { utilization: unknown }).utilization = "high";
  (bad.rate_limits.model_scoped[1] as { utilization: unknown }).utilization = null;
  const reading = await fake(bad).source(account, context());
  assert.equal(reading.status, "partial");
  assert.equal(reading.reason, "some usage windows were unavailable.");
  assert.deepEqual(reading.windows.map((w) => w.id), ["seven_day", "seven_day_sonnet"]);
});

test("no windows is partial", async () => {
  const reading = await fake({ ...full, rate_limits: {} }).source(account, context());
  assert.equal(reading.status, "partial");
  assert.equal(reading.reason, "Claude reported no limit windows.");
});

test("plan falls back to the capitalised subscription_type", async () => {
  const reading = await fake(full, { apiProvider: "firstParty" }).source(account, context());
  assert.equal(reading.plan, "Claude max");
});

test("rate_limits_available false is not 'no plan limits'", async () => {
  const reading = await fake({ ...full, rate_limits_available: false, rate_limits: null }).source(account, context());
  assert.equal(reading.status, "unknown");
  assert.equal(reading.reason, "Claude plan usage isn't available for this sign-in.");
});

test("a third-party provider has no plan limits", async () => {
  for (const apiProvider of ["bedrock", "vertex", "foundry"]) {
    const reading = await fake(full, { apiProvider }).source(account, context());
    assert.equal(reading.reason, "Claude isn't on a claude.ai plan: no plan limits.");
    assert.equal(reading.source, "Claude SDK");
    assert.ok(reading.readAt);
  }
});

test("missing SDK and missing usage method give fixed reasons", async () => {
  const missing = createClaudeUsage({ loadQuery: async () => null });
  assert.equal((await missing(account, context())).reason, "install @anthropic-ai/claude-agent-sdk to read Claude usage.");
  const noMethod = fake(full, undefined, { noUsage: true });
  const reading = await noMethod.source(account, context());
  assert.equal(reading.reason, "this Claude Agent SDK can't read usage.");
  assert.equal(noMethod.closed, 1);
});

test("secrets never reach the reading", async () => {
  const reading = await fake({ ...full, session: { email: "person@example.test" } }).source(account, context());
  const text = JSON.stringify(reading);
  for (const secret of ["person@example.test", "Acme", "sk-test", "accountUuid", "organization", "email"]) {
    assert.ok(!text.includes(secret), secret);
  }
});

test("abort ends a hung read and cleans up", async () => {
  const controller = new AbortController();
  const f = fake(full, undefined, { hang: true });
  const pending = f.source(account, context(controller.signal));
  await sleep(50);
  controller.abort();
  const reading = await pending;
  assert.equal(reading.status, "unknown");
  assert.equal(reading.reason, "couldn't read usage.");
  await f.finished;
  assert.equal(f.closed, 1);
  assert.equal(f.options.abortController?.signal.aborted, true);
  assert.equal(existsSync(f.options.cwd!), false);
});

test("explicit API-key auth wins over limits and rate_limits_available", async () => {
  const keyed = { apiProvider: "firstParty", subscriptionType: "max", apiKeySource: "/login managed key" };
  for (const usage of [{ ...full, rate_limits_available: false, rate_limits: null }, full]) {
    const reading = await fake(usage, keyed).source(account, context());
    assert.equal(reading.status, "unknown");
    assert.equal(reading.reason, "Claude isn't on a claude.ai plan: no plan limits.");
  }
  for (const apiKeySource of ["ANTHROPIC_API_KEY", "apiKeyHelper", "user", "project", "org", "temporary"]) {
    const reading = await fake(full, { apiProvider: "firstParty", apiKeySource }).source(account, context());
    assert.equal(reading.reason, "Claude isn't on a claude.ai plan: no plan limits.", apiKeySource);
  }
  const sub = await fake(full, { apiProvider: "firstParty", subscriptionType: "API_key" }).source(account, context());
  assert.equal(sub.reason, "Claude isn't on a claude.ai plan: no plan limits.");
  // "none" is not an API key, so unavailable limits keep their own reason.
  const none = await fake({ ...full, rate_limits_available: false, rate_limits: null }, { apiProvider: "firstParty", apiKeySource: "none" })
    .source(account, context());
  assert.equal(none.reason, "Claude plan usage isn't available for this sign-in.");
  assert.equal((await fake(full, { apiProvider: "firstParty", apiKeySource: "none" }).source(account, context())).status, "ok");
});

test("absent model_scoped is partial; an empty array is complete", async () => {
  const absent = structuredClone(full) as { rate_limits: Record<string, unknown> };
  delete absent.rate_limits.model_scoped;
  const partial = await fake(absent).source(account, context());
  assert.equal(partial.status, "partial");
  assert.equal(partial.reason, "some usage windows were unavailable.");
  assert.ok(partial.windows.length > 0);
  const empty = structuredClone(full);
  empty.rate_limits.model_scoped = [];
  assert.equal((await fake(empty).source(account, context())).status, "ok");
});

test("model_scoped: null is incomplete but keeps valid sibling rows", async () => {
  const nulled = structuredClone(full) as { rate_limits: Record<string, unknown> };
  nulled.rate_limits.model_scoped = null;
  const reading = await fake(nulled).source(account, context());
  assert.equal(reading.status, "partial");
  assert.equal(reading.reason, "some usage windows were unavailable.");
  assert.ok(reading.windows.some((w) => w.id === "five_hour"));
  assert.ok(reading.windows.some((w) => w.id === "seven_day"));
});

test("oauth and unfamiliar key sources still read plan limits", async () => {
  for (const apiKeySource of ["oauth", "something-new", "oauthWithoutApiKey", ""]) {
    const reading = await fake(full, { apiProvider: "firstParty", subscriptionType: "max", apiKeySource }).source(account, context());
    assert.equal(reading.status, "ok", apiKeySource);
    assert.ok(reading.windows.length > 0);
  }
});

test("a malformed non-null reset keeps the window and marks partial", async () => {
  const bad = structuredClone(full);
  (bad.rate_limits.five_hour as { resets_at: unknown }).resets_at = "soon";
  (bad.rate_limits.model_scoped[0] as { resets_at: unknown }).resets_at = 12;
  const reading = await fake(bad).source(account, context());
  assert.equal(reading.status, "partial");
  assert.equal(reading.reason, "some usage windows were unavailable.");
  assert.equal(reading.windows.find((w) => w.id === "five_hour")?.resetsAt, null);
  assert.equal(reading.windows.find((w) => w.id === "seven_day")?.resetsAt, "2099-01-01T00:00:00.000Z");
  const nulls = structuredClone(full);
  (nulls.rate_limits.five_hour as { resets_at: unknown }).resets_at = null;
  assert.equal((await fake(nulls).source(account, context())).status, "ok");
});

test("readAt is stamped at completion", async () => {
  const base = Date.UTC(2026, 10, 29, 12);
  const f = fake(full);
  let calls = 0;
  const ctx = { ...context(), now: () => base + calls++ * 1000 };
  const reading = await f.source(account, ctx);
  assert.equal(reading.readAt, new Date(base).toISOString());
  assert.equal(calls, 1);
  // The first call happens after the read: the clock was not read at the start.
});

// ---- Offline regression: the real pinned SDK against a fake executable (no network, no turns) ----

const FAKE_CLAUDE = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const dir = process.env.FAKE_DIR;
const mode = process.env.FAKE_MODE;
writeFileSync(dir + "/pid", String(process.pid));
appendFileSync(dir + "/cwd", process.cwd());
if (mode === "exit") process.exit(3);
for await (const line of createInterface({ input: process.stdin })) {
  appendFileSync(dir + "/frames.jsonl", line + "\\n");
  const f = JSON.parse(line);
  if (f.type !== "control_request") continue;
  const reply = (response) => process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: f.request_id, response } }) + "\\n");
  if (f.request.subtype === "initialize") reply({ commands: [], models: [], account: { apiProvider: "firstParty", subscriptionType: "max", apiKeySource: process.env.FAKE_KEY_SOURCE ?? "none" } });
  else if (f.request.subtype === "get_usage" && mode !== "hang") reply({ subscription_type: "max", rate_limits_available: true, rate_limits: { five_hour: { utilization: 10, resets_at: "2099-01-01T00:00:00Z" }, model_scoped: [] } });
}
`;

function sdkFixture(t: TestContext, mode: string, keySource = "none") {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "rex-usage-sdk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const command = join(dir, "claude");
  writeFileSync(command, FAKE_CLAUDE);
  chmodSync(command, 0o700);
  const acct: UsageAccount = { ...account, command, configDir: dir };
  const ctx = (signal?: AbortSignal): SourceContext => ({
    ...context(signal), env: { PATH: process.env.PATH ?? "/usr/bin:/bin", FAKE_DIR: dir, FAKE_MODE: mode, FAKE_KEY_SOURCE: keySource },
  });
  const read = (file: string) => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "");
  const frames = () => read("frames.jsonl").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const pid = () => Number(read("pid"));
  return { dir, acct, ctx, frames, pid, cwd: () => read("cwd") };
}

async function pidDead(pid: number): Promise<boolean> {
  assert.ok(pid > 0, "fake child started");
  for (let i = 0; i < 150; i++) {
    try { process.kill(pid, 0); await sleep(20); } catch { return true; }
  }
  return false;
}

test("real SDK: zero turns, skip_behaviors, clean exit and cleanup", async (t) => {
  const f = sdkFixture(t, "ok");
  const reading = await createClaudeUsage()(f.acct, f.ctx());
  assert.equal(reading.status, "ok");
  assert.equal(reading.plan, "max");
  assert.deepEqual(reading.windows.map((w) => w.id), ["five_hour"]);
  const frames = f.frames();
  assert.equal(frames.filter((frame) => frame.type === "user").length, 0);
  const usage = frames.find((frame) => frame.request?.subtype === "get_usage");
  assert.equal(usage?.request.skip_behaviors, true);
  assert.equal(await pidDead(f.pid()), true);
  assert.equal(existsSync(f.cwd()), false);
});

test("real SDK: apiKeySource oauth on a max plan still returns windows", async (t) => {
  const f = sdkFixture(t, "ok", "oauth");
  const reading = await createClaudeUsage()(f.acct, f.ctx());
  assert.equal(reading.status, "ok");
  assert.deepEqual(reading.windows.map((w) => w.id), ["five_hour"]);
  assert.ok(f.frames().some((frame) => frame.request?.subtype === "get_usage"));
});

test("real SDK: aborting a hung get_usage settles and cleans up", async (t) => {
  const f = sdkFixture(t, "hang");
  const controller = new AbortController();
  const pending = createClaudeUsage()(f.acct, f.ctx(controller.signal));
  for (let i = 0; i < 300 && !f.frames().some((frame) => frame.request?.subtype === "get_usage"); i++) await sleep(20);
  assert.ok(f.frames().some((frame) => frame.request?.subtype === "get_usage"), "get_usage was sent");
  controller.abort();
  const reading = await pending;
  assert.equal(reading.status, "unknown");
  assert.equal(await pidDead(f.pid()), true);
  assert.equal(existsSync(f.cwd()), false);
});

test("real SDK: a CLI that exits immediately settles as unknown", async (t) => {
  const f = sdkFixture(t, "exit");
  const reading = await createClaudeUsage()(f.acct, f.ctx());
  assert.equal(reading.status, "unknown");
  assert.equal(existsSync(f.cwd()), false);
});
