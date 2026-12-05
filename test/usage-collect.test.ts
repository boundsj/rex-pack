import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Config } from "../src/config.ts";
import { UsageSelectionError, usageAccounts } from "../src/usage/accounts.ts";
import { collectUsage } from "../src/usage/collect.ts";
import { defaultSources, usage } from "../src/usage/index.ts";
import type { SourceRegistry, UsageReading, UsageSource, UsageWindow } from "../src/usage/types.ts";

function binDir(names: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "rex-pack-usage-bin-"));
  for (const n of names) {
    const p = join(dir, n);
    writeFileSync(p, "#!/bin/sh\n");
    chmodSync(p, 0o755);
  }
  return dir;
}

const ALL = ["codex", "agy", "grok", "opencode", "pi", "muse", "inkling"];

const macConfig: Config = { workers: {
  opus: { use: "claude", model: "opus" },
  "opus-xhigh": { use: "claude", model: "opus", effort: "xhigh" },
  sonnet: { use: "claude", model: "sonnet" },
  "sonnet-high": { use: "claude", model: "sonnet", effort: "high" },
  sol: { use: "codex", model: "gpt-5" },
  astra: { use: "codex" },
  "agy-high": { use: "agy" },
  inkling: { use: "pi", command: "inkling" },
} };

const window = (over: Partial<UsageWindow> = {}): UsageWindow => ({
  id: "five_hour", label: "5-hour", kind: "5h", durationMins: 300, scope: null,
  usedPercent: 40, leftPercent: 60, resetsAt: null, ...over,
});

const okReading = (over: Partial<UsageReading> = {}): UsageReading => ({
  status: "ok", plan: "Max", windows: [window()], reason: null, source: "fake", readAt: null, asOf: null, flags: [], ...over,
});

function registry(source: UsageSource): { sources: SourceRegistry; calls: string[] } {
  const calls: string[] = [];
  const wrapped = (provider: string): UsageSource => async (account, ctx) => {
    calls.push(`${provider}:${account.title}`);
    return source(account, ctx);
  };
  const sources = Object.fromEntries(
    ["claude", "codex", "agy", "grok", "opencode", "pi", "muse"].map((p) => [p, wrapped(p)]),
  ) as SourceRegistry;
  return { sources, calls };
}

const NOW = Date.parse("2026-11-29T12:00:00Z");

test("this Mac's config forms eight groups in order", () => {
  const env = { PATH: binDir(ALL) };
  const accounts = usageAccounts(macConfig, { env });
  assert.deepEqual(accounts.map((a) => [a.title, a.provider, a.workers.map((w) => w.name)]), [
    ["claude", "claude", ["claude", "opus", "opus-xhigh", "sonnet", "sonnet-high"]],
    ["codex", "codex", ["codex", "sol", "astra"]],
    ["agy", "agy", ["agy", "agy-high"]],
    ["grok", "grok", ["grok"]],
    ["opencode", "opencode", ["opencode"]],
    ["pi", "pi", ["pi"]],
    ["muse", "muse", ["muse"]],
    ["inkling", "pi", ["inkling"]],
  ]);
  const inkling = accounts[7]!;
  assert.equal(inkling.customCommand, true);
  assert.equal(accounts[0]!.customCommand, false);
  assert.equal(inkling.command, join(env.PATH, "inkling"));
});

test("a saved agy worker with an explicit command stays a separate custom group", () => {
  const dir = binDir(ALL);
  const env = { PATH: dir };
  const accounts = usageAccounts({ workers: { mine: { use: "agy", command: join(dir, "agy") } } }, { env });
  const agy = accounts.filter((a) => a.provider === "agy");
  assert.equal(agy.length, 2);
  assert.equal(agy.find((a) => a.workers.some((w) => w.name === "agy"))!.customCommand, false);
  const mine = agy.find((a) => a.workers.some((w) => w.name === "mine"))!;
  assert.equal(mine.customCommand, true);
  assert.deepEqual(mine.workers.map((w) => w.name), ["mine"]);
});

test("readAt is stamped at completion time, not at start", async () => {
  const env = { PATH: binDir(ALL) };
  let t = NOW;
  const { sources } = registry(() => new Promise<UsageReading>(() => {}));
  const slow = { ...sources, codex: async () => { t += 5_000; return okReading(); } } as SourceRegistry;
  const timed = await collectUsage({}, { sources: { ...slow, grok: () => new Promise<UsageReading>(() => { }) } as SourceRegistry, env, timeoutMs: 50, names: ["codex", "grok"], now: () => t });
  const codex = timed.groups.find((g) => g.provider === "codex")!;
  assert.equal(codex.readAt, new Date(NOW + 5_000).toISOString());
  assert.notEqual(codex.readAt, new Date(NOW).toISOString());
  const grok = timed.groups.find((g) => g.provider === "grok")!;
  assert.equal(grok.reason, "no answer within 50ms.");
  assert.equal(grok.readAt, new Date(NOW + 5_000).toISOString());
  assert.equal(timed.generatedAt, new Date(NOW + 5_000).toISOString());
});

test("an aborted caller signal settles promptly", async () => {
  const env = { PATH: binDir(ALL) };
  const { sources } = registry(() => new Promise<UsageReading>(() => {}));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const started = Date.now();
  const report = await collectUsage({}, { sources, env, timeoutMs: 30_000, names: ["codex"], signal: controller.signal });
  assert.ok(Date.now() - started < 2000);
  assert.equal(report.groups[0]!.status, "unknown");
});

test("extra args separate the route and report unknown without probing", async () => {
  const env = { PATH: binDir(ALL) };
  const config: Config = { workers: { "codex-search": { use: "codex", args: ["--search"] } } };
  const accounts = usageAccounts(config, { env });
  const extra = accounts.find((a) => a.title === "codex-search")!;
  assert.equal(extra.hasExtraArgs, true);
  assert.equal(accounts.filter((a) => a.provider === "codex").length, 2);
  const { sources, calls } = registry(async () => okReading());
  const report = await collectUsage(config, { sources, env, timeoutMs: 1000, names: ["codex-search"] });
  assert.deepEqual(calls, []);
  assert.equal(report.groups[0]!.status, "unknown");
  assert.equal(report.groups[0]!.reason, "worker has custom args; usage not probed.");
});

test("config dir: relative resolves against cwd, empty differs from unset, injected PATH is used", () => {
  const dir = binDir(ALL);
  const cwd = mkdtempSync(join(tmpdir(), "rex-pack-usage-cwd-"));
  const find = (env: NodeJS.ProcessEnv) => usageAccounts({}, { env, cwd }).find((a) => a.provider === "codex")!;
  assert.equal(find({ PATH: dir }).configDir, null);
  assert.equal(find({ PATH: dir, CODEX_HOME: "" }).configDir, "");
  assert.equal(find({ PATH: dir, CODEX_HOME: "rel/home" }).configDir, resolve(cwd, "rel/home"));
  assert.equal(find({ PATH: dir, CODEX_HOME: "/abs/home" }).configDir, "/abs/home");
  assert.equal(find({ PATH: dir }).command, join(dir, "codex"));
  assert.equal(find({ PATH: mkdtempSync(join(tmpdir(), "rex-pack-usage-empty-")) }).command, null);
  const keys = new Set([find({ PATH: dir }).key, find({ PATH: dir, CODEX_HOME: "" }).key]);
  assert.equal(keys.size, 2);
});

test("OPENCODE_CONFIG_DIR is reflected in configDir and separates accounts", () => {
  const dir = binDir(ALL);
  const cwd = mkdtempSync(join(tmpdir(), "rex-pack-usage-opencode-"));
  const find = (env: NodeJS.ProcessEnv) => usageAccounts({}, { env, cwd }).find((a) => a.provider === "opencode")!;
  assert.equal(find({ PATH: dir }).configDir, null);
  assert.equal(find({ PATH: dir, OPENCODE_CONFIG_DIR: "" }).configDir, "");
  assert.equal(find({ PATH: dir, OPENCODE_CONFIG_DIR: "rel/home" }).configDir, resolve(cwd, "rel/home"));
  assert.equal(find({ PATH: dir, OPENCODE_CONFIG_DIR: "/abs/home" }).configDir, "/abs/home");
  assert.equal(find({ PATH: dir }).command, join(dir, "opencode"));
  const keys = new Set(
    [undefined, "", "/abs/home"].map((v) =>
      find(v === undefined ? { PATH: dir } : { PATH: dir, OPENCODE_CONFIG_DIR: v }).key),
  );
  assert.equal(keys.size, 3);
});

test("opencode is selectable by name with the real default sources", async () => {
  const env = { PATH: binDir(ALL) };
  const viaUsage = await usage({}, { names: ["opencode"], env, timeoutMs: 1000 });
  assert.deepEqual(viaUsage.groups.map((g) => g.provider), ["opencode"]);
  assert.equal(viaUsage.groups[0]!.status, "unknown");
  assert.equal(viaUsage.groups[0]!.reason, "opencode doesn't report usage.");

  const viaCollect = await collectUsage({}, {
    sources: defaultSources, names: ["opencode"], env, timeoutMs: 1000,
  });
  assert.deepEqual(viaCollect.groups.map((g) => g.provider), ["opencode"]);
  assert.equal(viaCollect.groups[0]!.status, "unknown");
  assert.equal(viaCollect.groups[0]!.reason, "opencode doesn't report usage.");
});

test("a use: opencode worker with usage: local reports local", async () => {
  const env = { PATH: binDir(ALL) };
  const config: Config = { workers: { "oc-local": { use: "opencode", usage: "local" } } };
  const report = await usage(config, { names: ["oc-local"], env, timeoutMs: 1000 });
  const group = report.groups[0]!;
  assert.equal(group.provider, "opencode");
  assert.equal(group.status, "local");
  assert.equal(group.source, "config");
});

test("names filter: saved alias beats built-in alias, built-in aliases fall back, unknown throws safely", async () => {
  const env = { PATH: binDir(ALL) };
  const config: Config = { workers: { neon: { use: "pi" } } };
  const { sources } = registry(async () => okReading());
  const neon = await collectUsage(config, { sources, env, timeoutMs: 1000, names: ["neon"] });
  assert.deepEqual(neon.groups.map((g) => g.provider), ["pi"]);

  const plain = await collectUsage(macConfig, { sources, env, timeoutMs: 1000, names: ["opus", "neon", "claude-code"] });
  assert.deepEqual(plain.groups.map((g) => g.provider), ["claude", "agy"]);

  await assert.rejects(
    collectUsage({ workers: { "sk-secret1234567890": { use: "nope" } } }, {
      sources, env, timeoutMs: 1000, names: ["sk-secret1234567890"],
    }),
    (err: unknown) => err instanceof UsageSelectionError && err.message === "unknown worker",
  );
  await assert.rejects(
    collectUsage(macConfig, { sources, env, timeoutMs: 1000, names: ["person@example.test"] }),
    (err: unknown) => err instanceof UsageSelectionError && err.message === "unknown worker",
  );
});

test("local and uninstalled groups make no source calls; shared groups make one", async () => {
  const env = { PATH: binDir(["codex", "agy", "pi", "muse", "inkling"]) }; // no grok
  const config: Config = { workers: { ...macConfig.workers, inkling: { use: "pi", command: "inkling", usage: "local" } } };
  const { sources, calls } = registry(async () => okReading());
  const report = await collectUsage(config, { sources, env, timeoutMs: 1000, now: () => NOW });
  assert.deepEqual(calls.sort(), ["agy:agy", "claude:claude", "codex:codex", "muse:muse", "pi:pi"]);
  const byTitle = Object.fromEntries(report.groups.map((g) => [g.title, g]));
  assert.equal(byTitle.inkling!.status, "local");
  assert.equal(byTitle.inkling!.source, "config");
  assert.equal(byTitle.grok!.status, "unknown");
  assert.equal(byTitle.grok!.reason, "not installed.");
  assert.equal(byTitle.opencode!.status, "unknown");
  assert.equal(byTitle.opencode!.reason, "not installed.");
  assert.equal(byTitle.claude!.workers.find((w) => w.name === "claude")!.model, "cli-default");
  assert.equal(byTitle.claude!.minLeftPercent, 60);
  assert.equal(byTitle.claude!.readAt, new Date(NOW).toISOString());
});

test("a hanging source that ignores abort still settles at timeoutMs", async () => {
  const env = { PATH: binDir(ALL) };
  let signal: AbortSignal | undefined;
  const { sources } = registry((_a, ctx) => {
    signal = ctx.signal;
    return new Promise<UsageReading>(() => {});
  });
  const started = Date.now();
  const report = await collectUsage({}, { sources, env, timeoutMs: 50, names: ["codex"] });
  assert.ok(Date.now() - started < 1000);
  assert.equal(signal!.aborted, true);
  assert.equal(report.groups[0]!.status, "unknown");
  assert.equal(report.groups[0]!.reason, "no answer within 50ms.");
});

test("a throwing source becomes unknown with no error text", async () => {
  const env = { PATH: binDir(ALL) };
  const { sources } = registry(async () => { throw new Error("person@example.test sk-secret1234567890"); });
  const report = await collectUsage({}, { sources, env, timeoutMs: 1000 });
  const text = JSON.stringify(report);
  assert.ok(!text.includes("person@example.test"));
  assert.ok(!text.includes("sk-secret"));
  assert.ok(report.groups.every((g) => g.status === "unknown" && g.reason === "couldn't read usage."));
});

test("stale flag for old asOf or an expired reset, without duplicates", async () => {
  const env = { PATH: binDir(ALL) };
  const old = new Date(NOW - 20 * 60_000).toISOString();
  const past = new Date(NOW - 1000).toISOString();
  const future = new Date(NOW + 3600_000).toISOString();
  const readings: Record<string, UsageReading> = {
    "claude": okReading({ asOf: old }),
    "codex": okReading({ windows: [window({ resetsAt: past })], flags: ["stale"] }),
    "agy": okReading({ windows: [window({ resetsAt: future })], asOf: new Date(NOW - 60_000).toISOString() }),
  };
  const { sources } = registry(async (a) => readings[a.title] ?? unknownish());
  const report = await collectUsage({}, { sources, env, timeoutMs: 1000, now: () => NOW });
  const flags = Object.fromEntries(report.groups.map((g) => [g.title, g.flags]));
  assert.deepEqual(flags.claude, ["stale"]);
  assert.deepEqual(flags.codex, ["stale"]);
  assert.deepEqual(flags.agy, []);
});

function unknownish(): UsageReading {
  return okReading({ windows: [] });
}

test("one malformed group falls back to unknown without breaking siblings", async () => {
  const env = { PATH: binDir(ALL) };
  const { sources } = registry(async (a) =>
    a.title === "codex" ? okReading({ windows: [window({ leftPercent: 150 })] }) : okReading());
  const report = await collectUsage({}, { sources, env, timeoutMs: 1000, now: () => NOW });
  const codex = report.groups.find((g) => g.title === "codex")!;
  assert.equal(codex.status, "unknown");
  assert.equal(codex.reason, "couldn't read usage.");
  assert.equal(codex.windows.length, 0);
  assert.equal(report.groups.find((g) => g.title === "claude")!.status, "ok");
});
