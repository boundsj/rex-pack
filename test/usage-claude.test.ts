import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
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
