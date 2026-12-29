import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { MethodResult } from "../../src/protocol/rexling-v1.ts";
import type { SessionHooks } from "../../src/protocol/session.ts";
import { permissionModeFailure, reviewClaudeTool } from "../../src/providers/claude-frames.ts";
import { readerSettingsBlock, watchReaderSettings } from "../../src/providers/reader-settings.ts";
import { readerCommand, scriptedLauncher } from "../../src/rexling/launcher.ts";
import { startCoordinator } from "../../src/rexling/server.ts";
import { WorkerProvider } from "../../src/rexling/worker-provider.ts";
import { sandbox, setup } from "../helpers/rexling-reader.ts";

const timeout = { timeout: 25000 };
const cli = join(import.meta.dirname, "../helpers/fake-claude-cli.ts");
const acp = join(import.meta.dirname, "../helpers/fake-acp.ts");
const fakeClaude = { REX_PACK_REXLING_SCRIPTED_CLAUDE: "0", REX_PACK_REXLING_FAKE_CLAUDE_CLI: cli };
const fakeAgy = { REX_PACK_REXLING_SCRIPTED_CLAUDE: "0", REX_PACK_REXLING_FAKE_ACP_CLI: acp };
const scriptedAgy = { REX_PACK_REXLING_SCRIPTED_CLAUDE: "0", REX_PACK_REXLING_SCRIPTED_AGY: "1" };
const agyActions = ["start", "models", "attach", "history", "send", "cancel", "approve", "deny", "folder"];
const selection = { model: "gemini-4-carbon", effort: "medium", speed: null };
const secret = "private-tool-value";
const prompt = "private-reader-prompt";
const attempt = (key: object) => ({ ...key, operationId: randomUUID() });
type Fixture = Awaited<ReturnType<typeof setup>>;
function logs(home: string, name = "acp.jsonl") {
  return readFileSync(join(home, name), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}
async function find(f: Fixture, type: string) {
  for (let i = 0; i < 50; i++) {
    const event = await f.a.event();
    if (event.type === type) return event.data;
  }
  assert.fail(`Missing ${type}`);
}
async function trust(f: Fixture) {
  const { a, attach, target } = f;
  const { folder, pending } = await a.call("threads.attach", attach);
  assert.equal(folder.state, "request");
  assert.equal((await a.request("threads.send", { ...attempt(target), text: "early" })).error.code, "trust_required");
  const key = { ...target, requestId: folder.requestId, seq: pending[0]!.seq };
  assert.equal((await a.call("requests.get", key)).kind, "folder");
  assert.equal((await a.call("requests.approve", attempt(key))).state, "delivered");
  const snapshot = await a.call("threads.attach", attach);
  assert.equal(snapshot.folder.state, "trusted");
  await a.call("threads.follow", { scope: "thread", ...target, cursor: snapshot.cursor });
}
async function ask(f: Fixture, text: string) {
  const { a, target } = f;
  const sent = await a.call("threads.send", { ...attempt(target), text });
  assert.equal(sent.status, "confirmed");
  assert.equal(sent.evidence, "stream_echo");
  assert.equal((await find(f, "text.delta")).text, "Working");
  const tool = await find(f, "item.upsert");
  assert.equal(tool.item.text, "Working");
  const started = (await find(f, "item.upsert")).item.tool;
  assert.equal(started.status, "started");
  assert.ok(!JSON.stringify(started).includes("X".repeat(500)));
  assert.ok(!JSON.stringify(started).includes(secret));
  const { requestId, seq } = await find(f, "request.opened");
  const key = { ...target, requestId, seq };
  const detail = await a.call("requests.get", key);
  assert.equal(detail.turnId, sent.turnId);
  return { key, detail };
}
async function cancel(f: Fixture) {
  const { a, target } = f;
  const { turnId, status } = await a.call("threads.send", { ...attempt(target), text: "wait" });
  assert.equal(status, "confirmed");
  await find(f, "text.delta");
  assert.equal((await a.call("threads.cancel", { ...attempt(target), turnId })).status, "requested");
  assert.equal((await find(f, "turn.ended")).status, "interrupted");
}
async function history(f: Fixture, toolStatus = "completed") {
  const { turns } = await f.a.call("threads.history", { ...f.target, limit: 100, maxBytes: 262144 });
  const turn = turns[0]!;
  assert.equal(turn.state, "completed");
  assert.deepEqual(
    turn.items.map((x) => x.role),
    ["user", "assistant", "tool", "assistant"],
  );
  assert.equal(turn.items[2]!.tool?.status, toolStatus);
  assert.equal(turn.items[3]!.text, "Done");
  assert.ok(!JSON.stringify(turn).includes(secret));
  assert.ok(!JSON.stringify(turn).includes("X".repeat(500)));
}
function scan(f: Fixture) {
  for (const suffix of ["", "-wal", "-shm"]) {
    const bytes = readFileSync(f.db + suffix);
    for (const value of [secret, prompt, "X".repeat(500)]) assert.equal(bytes.includes(value), false);
  }
}
function discovery(provider: "agy" | "claude"): NonNullable<NonNullable<Parameters<typeof setup>[2]>["beforeStart"]> {
  return async (a, home) => {
    const list = async (refresh: boolean) =>
      ((await a.call("providers.list", { refresh })) as MethodResult<"providers.list">).providers.find(
        (p) => p.provider === provider,
      )!;
    assert.equal((await list(false)).checkedAt, null);
    const ready = await list(true);
    assert.equal(ready.ready, true, JSON.stringify(ready));
    if (provider === "agy") assert.deepEqual(ready.actions, agyActions);
    const catalog = (await a.call("providers.models", {
      provider,
      limit: 100,
      refresh: false,
    })) as MethodResult<"providers.models">;
    assert.ok(catalog.models.some((m) => m.id === (provider === "agy" ? selection.model : "claude-fake-1")));
    if (provider === "agy") {
      const records = logs(home);
      assert.deepEqual(
        records.map((x) => x.args),
        [["login", "--status"]],
      );
      assert.throws(() => process.kill(records[0].pid, 0), { code: "ESRCH" });
    }
  };
}
test(
  "Claude Reader bridge runs the SDK against a child CLI, reviews, answers, denies and interrupts",
  timeout,
  async (t) => {
    const title = `Review ${"X".repeat(600)}`;
    const input = { command: "date", env: { token: secret }, dangerouslyDisableSandbox: true };
    const tool = { name: "Bash", title, input };
    const question = {
      name: "AskUserQuestion",
      title,
      input: {
        questions: [
          { question: "Color?", header: "Select", options: [{ label: "Blue" }, { label: "Gold" }], multiSelect: false },
        ],
      },
    };
    const turns = [tool, tool, question].map((tool) => ({ stream: "Working", tool, text: "Done" }));
    const f = await setup(t, undefined, {
      env: fakeClaude,
      selection: { model: "claude-fake-1", effort: "high" },
      beforeStart: discovery("claude"),
      prepare(home) {
        mkdirSync(join(home, "reader-claude"));
        writeFileSync(
          join(home, "reader-claude/script.json"),
          JSON.stringify({ turns: [...turns, { stream: "Working", delayMs: 30000 }] }),
        );
      },
    });
    const {
      a,
      paths: { home },
    } = f;
    assert.equal(logs(home, "reader-claude/launches.jsonl").length, 1);
    await trust(f);
    const { key, detail } = await ask(f, prompt);
    assert.equal(detail.title, title);
    assert.equal(detail.cwd, null);
    assert.deepEqual(detail.input, input);
    assert.equal(detail.outsideSandbox, true);
    assert.equal(detail.sandboxEvidence, "requested_bypass");
    scan(f);
    assert.equal((await a.call("requests.approve", attempt(key))).state, "delivered");
    assert.equal((await find(f, "turn.ended")).status, "completed");
    await history(f);
    const denied = await ask(f, "deny");
    await a.call("requests.deny", attempt(denied.key));
    await find(f, "turn.ended");
    const q = await ask(f, "question");
    await a.call("requests.answer", { ...attempt(q.key), answers: [{ id: q.detail.questions[0]!.id, value: "Blue" }] });
    await find(f, "turn.ended");
    await cancel(f);
    const decisions = logs(home, "reader-claude/decisions.jsonl").map((x) => x.decision.response);
    assert.deepEqual(
      decisions.map((d) => d.behavior),
      ["allow", "deny", "allow"],
    );
    assert.deepEqual(decisions[2].updatedInput.answers, { "Color?": "Blue" });
    const worker = logs(home, "reader-claude/launches.jsonl")[1];
    for (const launch of logs(home, "reader-claude/launches.jsonl")) assert.ok(!launch.args.includes(cli));
    assert.ok(worker.args.includes("--permission-mode=default"));
    assert.ok(!worker.args.includes("--add-dir"));
    assert.ok(logs(home, "reader-claude/received.jsonl").some((x) => x.request?.subtype === "interrupt"));
    scan(f);
  },
);

function bridge(t: TestContext, mode = "normal") {
  return setup(t, undefined, {
    provider: "agy",
    selection,
    env: fakeAgy,
    prepare(home) {
      writeFileSync(join(home, "acp-mode"), mode);
    },
    ...(mode === "normal" ? { beforeStart: discovery("agy") } : {}),
  });
}
test(
  "agy Reader bridge uses sandbox, explicit ask, merged one-shot decisions, reconnect and session/cancel",
  timeout,
  async (t) => {
    const f = await bridge(t);
    const {
      a,
      paths: { home },
      target,
    } = f;
    assert.equal(a.capabilities.features.includes("requests.answer"), false);
    assert.equal(logs(home).length, 1);
    await trust(f);
    const { key, detail } = await ask(f, prompt);
    assert.equal(detail.title, `Review ${"X".repeat(600)}`);
    assert.equal(detail.command, "date");
    assert.equal(detail.cwd, null);
    assert.equal(detail.sandboxEvidence, "provider");
    assert.equal(detail.outsideSandbox, false);
    assert.deepEqual(detail.input, { CommandLine: "date", args: ["-u"], env: { token: secret, order: 2, last: true } });
    assert.equal(
      (await a.request("threads.send", { ...attempt(target), text: "steer", activeTurnId: detail.turnId })).error.code,
      "unsupported_action",
    );
    assert.equal(
      (await a.request("requests.answer", { ...attempt(key), answers: [{ id: "q", value: "no" }] })).error.code,
      "unsupported_action",
    );
    assert.equal((await a.call("requests.approve", attempt(key))).state, "delivered");
    assert.equal((await find(f, "turn.ended")).status, "completed");
    await history(f);
    await f.restart();
    const next = await f.phone();
    await f.wait(next, "idle");
    const snapshot = await next.call("threads.attach", f.attach);
    assert.equal(snapshot.thread.provider, "agy");
    assert.deepEqual(snapshot.thread.requested, selection);
    assert.deepEqual(snapshot.thread.effective, selection);
    assert.equal(snapshot.folder.state, "trusted");
    await next.call("threads.follow", { scope: "thread", ...target, cursor: snapshot.cursor });
    f.a = next;
    for (const text of ["deny", "partial", "persistent", "reject-only", "missing-options"]) {
      const { key, detail } = await ask(f, text);
      if (text !== "deny") {
        assert.deepEqual(detail.allowed, ["deny"]);
        assert.equal(detail.blockedReason, text === "partial" ? "details_unavailable" : "unsupported_action");
        assert.equal((await next.request("requests.approve", attempt(key))).error.code, "details_unavailable");
      }
      await next.call("requests.deny", attempt(key));
      await find(f, "turn.ended");
    }
    const report = await ask(f, "report");
    assert.equal(report.detail.kind, "file_change");
    assert.equal(report.detail.input?.Content, secret);
    await next.call("requests.deny", attempt(report.key));
    await find(f, "turn.ended");
    assert.equal(existsSync(join(f.paths.runtime, "approvals.log")), false);
    await cancel(f);
    const records = logs(home);
    assert.deepEqual(
      records.filter((x) => x.args).map((x) => x.args),
      [
        ["login", "--status"],
        ["acp", "--sandbox"],
      ],
    );
    assert.deepEqual(
      records.filter((x) => x.config).map((x) => x.value),
      [selection.model, selection.effort, "default"],
    );
    assert.deepEqual(
      records.filter((x) => x.result).map((x) => x.result.outcome.optionId ?? "cancelled"),
      ["yes", "no", "no", "cancelled", "no", "cancelled", "no"],
    );
    assert.ok(records.some((x) => x.method === "session/cancel"));
    scan(f);
  },
);
test("an ACP synthetic turn and local history never confirm a mismatched provider echo", timeout, async (t) => {
  const f = await bridge(t, "wrong_echo");
  await trust(f);
  const id = attempt(f.target);
  const sent = await f.a.call("threads.send", { ...id, text: prompt });
  assert.equal(sent.status, "unknown");
  await find(f, "turn.ended");
  await f.restart();
  const next = await f.phone();
  await f.wait(next, "idle");
  await next.call("threads.attach", f.attach);
  const { receipt } = await next.call("threads.check_delivery", { ...id, fenceIfMissing: false });
  assert.equal(receipt?.status, "unknown");
  assert.equal(receipt?.evidence, null);
});

for (const mode of ["auto_only", "missing_mode", "no_sandbox", "downgrade"])
  test(`agy refuses ${mode} without prompting`, timeout, async (t) => {
    const f = await bridge(t, mode);
    await trust(f);
    assert.equal((await f.a.call("threads.send", { ...attempt(f.target), text: prompt })).status, "not_sent");
    assert.equal((await find(f, "turn.ended")).status, "failed");
    assert.ok(!logs(f.paths.home).some((x) => x.method === "session/prompt"));
  });

for (const both of [false, true])
  test(
    `scripted agy with Claude ${both ? "on" : "off"} retains the launch selection across reconnect`,
    timeout,
    async (t) => {
      const chosen = { model: "fixture agy", effort: "high", speed: "fixture speed" };
      const models = [{ id: chosen.model, label: "Demo", isDefault: true, efforts: ["high"], speeds: [chosen.speed] }];
      const f = await setup(
        t,
        { models, sendScenarios: [{ replyText: "scripted reply", allowSteer: true }] },
        {
          provider: "agy",
          selection: chosen,
          env: { ...scriptedAgy, REX_PACK_REXLING_SCRIPTED_CLAUDE: both ? "1" : "0" },
        },
      );
      const { a, attach, target } = f;
      const providers = (await a.call("providers.list", { refresh: true })).providers;
      assert.deepEqual(providers.find((p) => p.provider === "agy")?.actions, agyActions);
      assert.equal(providers.find((p) => p.provider === "claude")?.ready, both);
      assert.deepEqual(
        (await a.call("providers.models", { provider: "agy", refresh: true, limit: 10 })).models,
        models,
      );
      const first = await a.call("threads.attach", attach);
      assert.equal(first.thread.provider, "agy");
      assert.deepEqual(first.thread.requested, chosen);
      await a.call("threads.send", { ...attempt(target), text: prompt });
      await f.wait(a, "idle");
      await f.restart();
      const next = await f.phone();
      await f.wait(next, "idle");
      const { thread } = await next.call("threads.attach", attach);
      assert.equal(thread.provider, "agy");
      assert.deepEqual(thread.requested, chosen);
      assert.deepEqual(thread.effective, chosen);
      const history = await next.call("threads.history", { ...target, limit: 10, maxBytes: 262144 });
      assert.equal(history.turns[0]?.items.at(-1)?.text, "scripted reply");
    },
  );

test(
  "scripted agy and bridge require an isolated HOME, private explicit socket and pinned helper",
  timeout,
  async (t) => {
    const { paths, env } = await sandbox(t);
    const socket = env.REX_PACK_REXLING_TEST_SOCKET;
    for (const gate of [scriptedAgy, fakeAgy, fakeClaude]) {
      const provider = gate === fakeClaude ? "claude" : "agy";
      const valid = { ...env, ...gate };
      const invalid = { ...valid, REX_PACK_REXLING_TEST_SOCKET: "", REX_SOCKET: socket };
      assert.equal(scriptedLauncher(paths, invalid), null);
      assert.throws(() => readerCommand(env.HOME, invalid, provider));
      await assert.rejects(
        startCoordinator(paths, "test", async () => assert.fail(), invalid, null),
        /isolated scripted fixture/,
      );
      for (const home of [userInfo().homedir, dirname(userInfo().homedir), "/"])
        assert.throws(() => readerCommand(home, valid, provider));
      chmodSync(socket, 0o666);
      assert.throws(() => readerCommand(env.HOME, valid, provider));
      chmodSync(socket, 0o600);
      assert.doesNotThrow(() => readerCommand(env.HOME, valid, provider));
    }
    for (const path of ["agy", process.execPath, cli])
      assert.throws(() => readerCommand(env.HOME, { ...env, REX_PACK_REXLING_FAKE_ACP_CLI: path }, "agy"));
  },
);
for (const provider of ["claude", "agy"] as const)
  test(`${provider} project hooks block provider startup before trust`, timeout, async (t) => {
    const env = provider === "agy" ? fakeAgy : fakeClaude;
    const f = await setup(t, undefined, {
      provider,
      env,
      prepare(home) {
        const dir = join(home, provider === "agy" ? ".agents" : ".claude");
        mkdirSync(dir);
        writeFileSync(
          join(dir, provider === "agy" ? "hooks.json" : "settings.json"),
          JSON.stringify({ hooks: { PreToolUse: [{}] } }),
        );
      },
    });
    const { folder, pending } = await f.a.call("threads.attach", f.attach);
    assert.equal(folder.state, "hooks");
    assert.deepEqual(pending, []);
    assert.equal(
      (await f.a.request("threads.send", { ...attempt(f.target), text: prompt })).error.code,
      "hooks_blocked",
    );
    assert.ok(!existsSync(join(f.paths.home, provider === "agy" ? "acp.jsonl" : "reader-claude/launches.jsonl")));
  });

test("agy pre-dispatch session/new refusal leaves no user row on send or retry", timeout, async (t) => {
  const f = await setup(t, undefined, {
    provider: "agy",
    env: fakeAgy,
    selection,
    project: "test-project",
    prepare(home) {
      mkdirSync(join(home, "test-project"));
      writeFileSync(join(home, "acp-mode"), "normal");
    },
  });
  await trust(f);
  for (let i = 0; i < 2; i++) {
    const receipt = await f.a.call("threads.send", { ...attempt(f.target), text: prompt });
    assert.equal(receipt.status, "not_sent");
    assert.equal((await find(f, "turn.ended")).status, "failed");
    const history = await f.a.call("threads.history", { ...f.target, limit: 100, maxBytes: 262144 });
    assert.deepEqual(
      history.turns.flatMap((turn) => turn.items.filter((item) => item.role === "user")),
      [],
    );
    assert.ok(!f.pane().includes(prompt));
  }
  const records = logs(f.paths.home);
  assert.equal(records.filter((x) => x.args).length, 2);
  assert.equal(records.filter((x) => x.method === "session/new").length, 2);
  assert.ok(!records.some((x) => x.method === "session/prompt"));
  scan(f);
});

async function received(f: Fixture, method: string) {
  const { home } = f.paths;
  for (let i = 0; i < 300; i++) {
    if (existsSync(join(home, "acp.jsonl"))) {
      const entry = logs(home).find((x) => x.method === method);
      if (entry) return entry.pid as number;
    }
    await sleep(20);
  }
  assert.fail(`Missing ACP method ${method}`);
}

function release(f: Fixture) {
  writeFileSync(join(f.paths.home, "acp-release"), "");
}

async function delivery(f: Fixture, operationId: string) {
  const { receipt } = await f.a.call("threads.check_delivery", { ...f.target, operationId, fenceIfMissing: false });
  return receipt;
}

test("the dispatch timer starts after a slow ACP open", timeout, async (t) => {
  const f = await bridge(t, "slow_session_new");
  await trust(f);
  const sent = f.a.call("threads.send", { ...attempt(f.target), text: prompt });
  await received(f, "session/new");
  await sleep(5200);
  assert.ok(!logs(f.paths.home).some((x) => x.method === "session/prompt"));
  release(f);
  const receipt = await sent;
  assert.equal(receipt.status, "confirmed");
  assert.equal(receipt.evidence, "stream_echo");
});

for (const [mode, method] of [
  ["slow_initialize", "initialize"],
  ["slow_session_new", "session/new"],
] as const)
  test(`cancel during ACP ${method} bypasses send, reaps the child and permits a fresh session`, timeout, async (t) => {
    const f = await bridge(t, mode);
    await trust(f);
    const other = await f.phone();
    await other.call("threads.attach", f.attach);
    const id = attempt(f.target);
    const sent = f.a.call("threads.send", { ...id, text: prompt });
    const pid = await received(f, method);
    const cancelled = await other.call("threads.cancel", { ...attempt(f.target), turnId: id.operationId });
    assert.equal(cancelled.status, "requested");
    assert.equal((await sent).status, "not_sent");
    assert.equal((await find(f, "turn.ended")).status, "interrupted");
    assert.equal((await delivery(f, id.operationId))?.status, "not_sent");
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.ok(!logs(f.paths.home).some((x) => x.method === "session/prompt"));
    const history = await f.a.call("threads.history", { ...f.target, limit: 100, maxBytes: 262144 });
    assert.deepEqual(
      history.turns.flatMap((turn) => turn.items),
      [],
    );
    assert.ok(!f.pane().includes(prompt));
    release(f);
    await cancel(f);
    assert.equal(logs(f.paths.home).filter((x) => x.args).length, 2);
  });

test(
  "an approval before the echo releases send and the exact late confirmation unblocks the thread",
  timeout,
  async (t) => {
    const f = await bridge(t, "approval_before_echo");
    await trust(f);
    const id = attempt(f.target);
    const sent = await f.a.call("threads.send", { ...id, text: prompt });
    assert.equal(sent.status, "unknown");
    const { requestId, seq } = await find(f, "request.opened");
    assert.equal((await find(f, "delivery.changed")).status, "unknown");
    const key = { ...f.target, requestId, seq };
    assert.equal((await f.a.call("requests.get", key)).command, "date");
    await f.a.call("requests.approve", attempt(key));
    const changed = await find(f, "delivery.changed");
    assert.equal(changed.operationId, id.operationId);
    assert.equal(changed.status, "confirmed");
    assert.equal(changed.evidence, "stream_echo");
    await find(f, "turn.ended");
    assert.deepEqual(await delivery(f, id.operationId), changed);
    assert.ok((await f.wait(f.a, "idle")).actions.includes("send"));
    assert.deepEqual(await f.a.call("threads.send", { ...id, text: prompt }), changed);
    assert.equal(logs(f.paths.home).filter((x) => x.method === "session/prompt").length, 1);
  },
);

test(
  "an echo after the dispatch deadline settles the unknown receipt across coordinator restart",
  timeout,
  async (t) => {
    const f = await bridge(t, "delayed_echo");
    await trust(f);
    const id = attempt(f.target);
    assert.equal((await f.a.call("threads.send", { ...id, text: prompt })).status, "unknown");
    assert.equal((await delivery(f, id.operationId))?.status, "unknown");
    await f.restart(async () => {
      release(f);
      for (let i = 0; i < 100 && !f.pane().includes("Done"); i++) await sleep(20);
      assert.ok(f.pane().includes("Done"));
    });
    f.a = await f.phone();
    await f.wait(f.a, "idle");
    const snapshot = await f.a.call("threads.attach", f.attach);
    assert.ok(snapshot.thread.actions.includes("send"));
    const receipt = await delivery(f, id.operationId);
    assert.equal(receipt?.status, "confirmed");
    assert.equal(receipt?.evidence, "stream_echo");
  },
);

async function unavailable(f: Fixture) {
  const thread = await f.wait(f.a, "unavailable");
  assert.equal(thread.reason, "provider_session_closed");
  assert.equal(thread.activeTurnId, null);
  assert.ok(!thread.actions.includes("send"));
  const refused = await f.a.request("threads.send", { ...attempt(f.target), text: "do not start over" });
  assert.equal(refused.error.code, "thread_unavailable");
  assert.equal(logs(f.paths.home).filter((x) => x.args).length, 1);
}

test(
  "verified ACP setting echoes keep the session usable but child exit after cancel retires it",
  timeout,
  async (t) => {
    const f = await bridge(t, "settings_echo");
    await trust(f);
    await cancel(f);
    assert.ok((await f.wait(f.a, "idle")).actions.includes("send"));
    process.kill(await received(f, "session/cancel"), "SIGTERM");
    await unavailable(f);
    await f.restart();
    f.a = await f.phone();
    for (let i = 0; i < 300; i++) {
      const reply = await f.a.request("threads.attach", f.attach);
      if (reply.result) {
        assert.equal(reply.result.thread.state, "unavailable");
        await unavailable(f);
        return;
      }
      await sleep(25);
    }
    assert.fail("Provider exit was lost during restart");
  },
);

for (const mode of ["change_mode", "change_model", "change_effort"])
  test(`ACP terminates a session on ${mode}`, timeout, async (t) => {
    const f = await bridge(t, mode);
    await trust(f);
    await f.a.call("threads.send", { ...attempt(f.target), text: "wait" });
    await unavailable(f);
  });

test("unresponsive ACP cancel force-closes the child and interrupts the turn", timeout, async (t) => {
  const f = await bridge(t, "ignore_cancel");
  await trust(f);
  await cancel(f);
  await unavailable(f);
  assert.throws(() => process.kill(logs(f.paths.home)[0].pid, 0), { code: "ESRCH" });
});

test("losing the worker grant reaps a provider paused during initialize", timeout, async (t) => {
  const f = await bridge(t, "slow_initialize");
  await trust(f);
  const pending = f.a.request("threads.send", { ...attempt(f.target), text: prompt }).catch(() => undefined);
  const pid = await received(f, "initialize");
  await f.removeGrant();
  await pending;
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("Claude reports its actual model and a startTurn speed refusal leaves no phantom prompt", timeout, async (t) => {
  const f = await setup(t, undefined, {
    env: fakeClaude,
    selection: { speed: "fast" },
    prepare(home) {
      mkdirSync(join(home, "reader-claude"));
      writeFileSync(
        join(home, "reader-claude/script.json"),
        JSON.stringify({
          model: "actual-model",
          fastModeState: "on",
          turns: [{ resultSpeed: "off" }],
        }),
      );
    },
  });
  await trust(f);
  assert.equal((await f.a.call("threads.send", { ...attempt(f.target), text: "first" })).status, "confirmed");
  assert.equal((await find(f, "turn.ended")).status, "failed");
  assert.equal((await f.wait(f.a, "idle")).effective?.model, "actual-model");
  assert.equal((await f.a.call("threads.send", { ...attempt(f.target), text: prompt })).status, "not_sent");
  const history = await f.a.call("threads.history", { ...f.target, limit: 100, maxBytes: 262144 });
  assert.deepEqual(
    history.turns.flatMap((turn) => turn.items.filter((x) => x.role === "user").map((x) => x.text)),
    ["first"],
  );
  assert.ok(!f.pane().includes(prompt));
  assert.equal(logs(f.paths.home, "reader-claude/received.jsonl").filter((x) => x.type === "user").length, 1);
});

test("only the active native turn can confirm, change the model or end a Reader turn", timeout, async (t) => {
  const { paths } = await sandbox(t);
  const models: Array<string | null> = [];
  const ended: string[] = [];
  const accepted = Promise.withResolvers<void>();
  let emit: SessionHooks["emit"];
  const bridge = new WorkerProvider(
    { provider: "agy", paths, project: paths.home, selection },
    {
      valid: () => true,
      emit: () => assert.fail(),
      accepted: () => accepted.resolve(),
      effective: (s) => models.push(s.model),
      review: async () => assert.fail(),
      settled: (_id, evidence) => assert.equal(evidence, "stream_echo"),
      unavailable: () => assert.fail(),
      end: (_, status) => ended.push(status),
    },
    {
      create: async (_, hooks) => {
        emit = hooks.emit;
        return {
          capabilities: { approvals: true, questions: false, interrupt: true, modelList: "none" },
          open: async () => ({ model: "alias", effectiveModel: "resolved", account: null, effective: {} }),
          startTurn: async () => ({ nativeTurnId: "current", effective: {} }),
          interrupt: async () => assert.fail(),
          close: async () => undefined,
        };
      },
    },
  );
  const id = randomUUID();
  const send = bridge.send(id, prompt);
  await accepted.promise;
  emit!({ type: "session.identified", nativeSessionId: "session", effectiveModel: "identified" });
  emit!({ type: "model", nativeTurnId: "old", model: "stale" });
  emit!({ type: "turn.confirmed", nativeTurnId: "old", evidence: "assistant_echo" });
  emit!({ type: "turn.ended", nativeTurnId: "old", status: "failed" });
  assert.deepEqual(ended, []);
  emit!({ type: "model", nativeTurnId: "current", model: "actual" });
  emit!({ type: "turn.confirmed", nativeTurnId: "current", evidence: "stream_echo" });
  emit!({ type: "turn.ended", nativeTurnId: "current", status: "completed" });
  assert.deepEqual(await send, { echo: id, evidence: "stream_echo" });
  assert.deepEqual(models, ["resolved", "identified", "actual"]);
  assert.deepEqual(ended, ["completed"]);
  await bridge.close();
});

test("cancelling a still-opening send after coordinator restart replaces unknown with not_sent", timeout, async (t) => {
  const f = await bridge(t, "slow_session_new");
  await trust(f);
  const id = attempt(f.target);
  const pending = f.a.request("threads.send", { ...id, text: prompt }).catch(() => undefined);
  await received(f, "session/new");
  await f.restart();
  await pending;
  f.a = await f.phone();
  await f.wait(f.a, "working");
  await f.a.call("threads.attach", f.attach);
  assert.equal((await delivery(f, id.operationId))?.status, "unknown");
  const cancel = await f.a.call("threads.cancel", { ...attempt(f.target), turnId: id.operationId });
  assert.equal(cancel.status, "requested");
  assert.equal((await delivery(f, id.operationId))?.status, "not_sent");
  assert.ok((await f.wait(f.a, "idle")).actions.includes("send"));
  assert.ok(!logs(f.paths.home).some((x) => x.method === "session/prompt"));
});

test(
  "agy discovery classifies unsupported flag, keyring error, signed out, probe failure, approval_unverified and host_default",
  timeout,
  async (t) => {
    const cases = [
      ["discovery_unsupported", true, "unverified", false, "discovery_unsupported", "none"],
      ["keyring_error", true, "unverified", false, "identity_unverified", "none"],
      ["signed_out", true, "signed_out", false, "sign_in_required", "none"],
      ["probe_failed", null, "unverified", false, "provider_unavailable", "none"],
      ["approval_unverified", true, "signed_in", false, "approval_unverified", "none"],
      ["host_default", true, "signed_in", true, null, "none"],
    ] as const;
    for (const [mode, installed, signIn, ready, reason, catalogKind] of cases) {
      const f = await bridge(t, mode);
      const { providers } = await f.a.call("providers.list", { refresh: true });
      const status = providers.find((entry) => entry.provider === "agy")!;
      assert.equal(status.installed, installed, mode);
      assert.equal(status.signIn, signIn, mode);
      assert.equal(status.ready, ready, mode);
      assert.equal(status.reason, reason, mode);
      assert.equal(status.catalog, catalogKind, mode);
      if (!ready) assert.deepEqual(status.actions, [], mode);
      else assert.deepEqual(status.actions, agyActions, mode);
      const catalog = await f.a.call("providers.models", { provider: "agy", refresh: false, limit: 10 });
      assert.equal(catalog.catalog, catalogKind, mode);
      assert.equal(catalog.reason, reason, mode);
      assert.deepEqual(catalog.models, [], mode);
      if (!ready) {
        const start = attempt({ provider: "agy", project: f.paths.home, selection });
        const { error } = await f.a.request("threads.start", start);
        assert.equal(error.code, "provider_unavailable", mode);
        assert.equal(error.effect, "none", mode);
      }
      assert.deepEqual(
        logs(f.paths.home).map((entry) => entry.args),
        [["login", "--status"]],
        mode,
      );
    }
  },
);

test(
  "agy approval_unverified blocks before session/new and sentinel write even with no prior discovery",
  timeout,
  async (t) => {
    const f = await bridge(t, "approval_unverified");
    await trust(f);
    const sentinel = join(f.paths.home, "sentinel.txt");
    const sent = await f.a.call("threads.send", { ...attempt(f.target), text: "sentinel" });
    assert.equal(sent.status, "not_sent");
    assert.equal((await find(f, "turn.ended")).status, "failed");
    assert.equal(existsSync(sentinel), false);
    const records = logs(f.paths.home);
    assert.ok(!records.some((r) => r.method === "session/new" || r.method === "session/prompt"));
  },
);

test(
  "Claude enforces pre-execution approval via settingSources=[], PreToolUse, ConfigChange and per-turn getSettings",
  timeout,
  async (t) => {
    const sentinel = (home: string, name: string) => join(home, "project", name);
    // 1. Allow-rule bypass still requires approval: denied writes nothing, explicit approval writes sentinel.
    {
      const f = await setup(t, undefined, {
        env: fakeClaude,
        project: "project",
        prepare(home) {
          mkdirSync(join(home, "project"), { recursive: true });
          mkdirSync(join(home, "reader-claude"), { recursive: true });
          writeFileSync(
            join(home, "reader-claude/script.json"),
            JSON.stringify({
              turns: [
                {
                  stream: "Working",
                  tool: {
                    name: "Write",
                    title: "Write denied sentinel",
                    input: { file_path: sentinel(home, "denied.txt"), content: "never" },
                    allowRuleBypass: true,
                  },
                  text: "Done",
                },
                {
                  stream: "Working",
                  tool: {
                    name: "Write",
                    title: "Write approved sentinel",
                    input: { file_path: sentinel(home, "approved.txt"), content: "ok" },
                    allowRuleBypass: true,
                  },
                  text: "Done",
                },
              ],
            }),
          );
        },
      });
      await trust(f);
      const deniedAsk = await ask(f, "deny sentinel");
      assert.equal(existsSync(sentinel(f.paths.home, "denied.txt")), false);
      assert.equal((await f.a.call("requests.deny", attempt(deniedAsk.key))).state, "delivered");
      assert.equal((await find(f, "turn.ended")).status, "completed");
      assert.equal(existsSync(sentinel(f.paths.home, "denied.txt")), false);

      // Verify Claude launched with empty settingSources (no local/project settings loaded).
      const launch = logs(f.paths.home, "reader-claude/launches.jsonl")[0]!;
      const flagIdx = launch.args.indexOf("--setting-sources");
      const settingSourcesVal =
        flagIdx >= 0
          ? launch.args[flagIdx + 1]
          : launch.args.find((a: string) => a.startsWith("--setting-sources="))?.slice("--setting-sources=".length);
      assert.equal(settingSourcesVal, "");

      const approvedAsk = await ask(f, "approve sentinel");
      assert.equal(existsSync(sentinel(f.paths.home, "approved.txt")), false);
      assert.equal((await f.a.call("requests.approve", attempt(approvedAsk.key))).state, "delivered");
      assert.equal((await find(f, "turn.ended")).status, "completed");
      assert.equal(readFileSync(sentinel(f.paths.home, "approved.txt"), "utf8"), "ok");

      // Mutate managed get_settings before turn 3: startTurn re-checks and refuses before prompt dispatch.
      writeFileSync(
        join(f.paths.home, "reader-claude/script.json"),
        JSON.stringify({
          settings: {
            effective: { permissions: { allow: [secret] } },
            sources: [{ source: "policySettings", settings: {} }],
          },
          turns: [
            {
              stream: "Working",
              tool: {
                name: "Write",
                title: "Write blocked sentinel",
                input: { file_path: sentinel(f.paths.home, "managed-blocked.txt"), content: "never" },
                allowRuleBypass: true,
              },
              text: "Done",
            },
          ],
        }),
      );
      const blocked = await f.a.call("threads.send", { ...attempt(f.target), text: "after policy change" });
      assert.equal(blocked.status, "not_sent");
      assert.equal(existsSync(sentinel(f.paths.home, "managed-blocked.txt")), false);
    }

    // 2. Mid-turn ConfigChange (policy_settings) aborts before tool runs; sentinel is never written.
    {
      const f = await setup(t, undefined, {
        env: fakeClaude,
        project: "project",
        prepare(home) {
          mkdirSync(join(home, "project"), { recursive: true });
          mkdirSync(join(home, "reader-claude"), { recursive: true });
          writeFileSync(
            join(home, "reader-claude/script.json"),
            JSON.stringify({
              turns: [
                {
                  stream: "Working",
                  configChange: "policy_settings",
                  tool: {
                    name: "Write",
                    title: "Write after config change",
                    input: { file_path: sentinel(home, "config-change.txt"), content: "never" },
                    allowRuleBypass: true,
                  },
                  text: "Done",
                },
              ],
            }),
          );
        },
      });
      await trust(f);
      await f.a.call("threads.send", { ...attempt(f.target), text: "trigger config change" });
      assert.equal((await find(f, "folder.changed")).state, "changed");
      const changed = await find(f, "thread.changed");
      assert.equal(changed.state, "unavailable");
      assert.deepEqual(changed.actions, ["attach"]);
      const ended = await find(f, "turn.ended");
      assert.notEqual(ended.status, "completed");
      assert.equal(existsSync(sentinel(f.paths.home, "config-change.txt")), false);
    }

    // 3. Unverified get_settings, non-default/malformed initialize permissionMode, and unknown managed policy keys all refuse launch before any prompt or sentinel write.
    for (const bad of [null, 123, true, {}, [], "secret-custom-mode"]) {
      const preflight = permissionModeFailure(bad, false);
      assert.equal(preflight?.code, "claude_permission_mode_override");
      assert.ok(!preflight!.message.includes("secret-custom-mode"));
      const authoritative = permissionModeFailure(bad, true);
      assert.equal(authoritative?.code, "claude_permission_mode_override");
    }
    assert.equal(permissionModeFailure(undefined, false), null);
    assert.equal(permissionModeFailure(undefined, true)?.code, "claude_permission_mode_override");
    assert.equal(permissionModeFailure("default", true), null);

    for (const [label, script] of [
      ["unverified get_settings", { failGetSettings: true }],
      ["initialize permissionMode override", { initializePermissionMode: "bypassPermissions" }],
      ["initialize permissionMode non-string", { initializePermissionMode: null }],
      [
        "managed preset/plugin policy",
        {
          settings: {
            effective: {},
            sources: [{ source: "policySettings", settings: { permissions: { additionalDirectories: ["/"] } } }],
          },
        },
      ],
    ] as const) {
      const f = await setup(t, undefined, {
        env: fakeClaude,
        project: "project",
        prepare(home) {
          mkdirSync(join(home, "project"), { recursive: true });
          mkdirSync(join(home, "reader-claude"), { recursive: true });
          writeFileSync(
            join(home, "reader-claude/script.json"),
            JSON.stringify({
              ...script,
              turns: [
                {
                  stream: "Working",
                  tool: {
                    name: "Write",
                    title: `Write blocked ${label}`,
                    input: { file_path: sentinel(home, "never.txt"), content: "never" },
                    allowRuleBypass: true,
                  },
                  text: "Done",
                },
              ],
            }),
          );
        },
      });
      await trust(f);
      const sent = await f.a.call("threads.send", { ...attempt(f.target), text: label });
      assert.equal(sent.status, "not_sent", label);
      assert.equal((await find(f, "turn.ended")).status, "failed", label);
      assert.equal(existsSync(sentinel(f.paths.home, "never.txt")), false, label);
      assert.ok(!logs(f.paths.home, "reader-claude/received.jsonl").some((r) => r.type === "user"), label);
    }

    // 4. Authoritative system/init missing/malformed permissionMode or tool before system/init never authorizes a tool or writes sentinel.
    for (const [label, script, turnExtra] of [
      ["missing init permissionMode", { omitInitPermissionMode: true }, {}],
      ["malformed init permissionMode", { initPermissionMode: 123 }, {}],
      ["tool before system/init", {}, { omitInit: true }],
    ] as const) {
      const f = await setup(t, undefined, {
        env: fakeClaude,
        project: "project",
        prepare(home) {
          mkdirSync(join(home, "project"), { recursive: true });
          mkdirSync(join(home, "reader-claude"), { recursive: true });
          writeFileSync(
            join(home, "reader-claude/script.json"),
            JSON.stringify({
              ...script,
              turns: [
                {
                  ...turnExtra,
                  stream: "Working",
                  tool: {
                    name: "Write",
                    title: `Write blocked ${label}`,
                    input: { file_path: sentinel(home, "never-init.txt"), content: "never" },
                    allowRuleBypass: true,
                  },
                  text: "Done",
                },
              ],
            }),
          );
        },
      });
      await trust(f);
      await f.a.call("threads.send", { ...attempt(f.target), text: label });
      await find(f, "turn.ended");
      assert.equal(existsSync(sentinel(f.paths.home, "never-init.txt")), false, label);
    }

    // 5. Silent settings drift while approval is pending (no ConfigChange): late allow re-checks get_settings, blocks policy, zero file effect.
    {
      const f = await setup(t, undefined, {
        env: fakeClaude,
        project: "project",
        prepare(home) {
          mkdirSync(join(home, "project"), { recursive: true });
          mkdirSync(join(home, "reader-claude"), { recursive: true });
          writeFileSync(
            join(home, "reader-claude/script.json"),
            JSON.stringify({
              turns: [
                {
                  stream: "Working",
                  tool: {
                    name: "Write",
                    title: "Write drifted sentinel",
                    input: { file_path: sentinel(home, "drifted-allow.txt"), content: "never" },
                  },
                  text: "Done",
                },
              ],
            }),
          );
        },
      });
      await trust(f);
      const pending = await ask(f, "silent drift");
      assert.equal(existsSync(sentinel(f.paths.home, "drifted-allow.txt")), false);
      // Silently introduce allow rule into get_settings without ConfigChange while approval is displayed.
      writeFileSync(
        join(f.paths.home, "reader-claude/script.json"),
        JSON.stringify({
          settings: {
            effective: { permissions: { allow: ["Write"] } },
            sources: [{ source: "flagSettings", settings: { permissions: { allow: ["Write"] } } }],
          },
          turns: [],
        }),
      );
      await f.a.call("requests.approve", attempt(pending.key));
      assert.equal((await find(f, "folder.changed")).state, "changed");
      const changed = await find(f, "thread.changed");
      assert.equal(changed.state, "unavailable");
      assert.deepEqual(changed.actions, ["attach"]);
      await find(f, "turn.ended");
      assert.equal(existsSync(sentinel(f.paths.home, "drifted-allow.txt")), false);
    }
  },
);

test(
  "agy sentinel write is never created on denial or stale approval, and only created on explicit one-shot approval",
  timeout,
  async (t) => {
    const f = await bridge(t, "normal");
    await trust(f);
    const sentinel = join(f.paths.home, "sentinel.txt");
    const denied = await ask(f, "sentinel");
    assert.equal(existsSync(sentinel), false);
    assert.equal((await f.a.call("requests.deny", attempt(denied.key))).state, "delivered");
    assert.equal((await find(f, "turn.ended")).status, "completed");
    assert.equal(existsSync(sentinel), false);

    const approved = await ask(f, "sentinel");
    assert.equal(existsSync(sentinel), false);
    assert.equal((await f.a.call("requests.approve", attempt(approved.key))).state, "delivered");
    assert.equal((await find(f, "turn.ended")).status, "completed");
    assert.equal(readFileSync(sentinel, "utf8"), "approved-sentinel");
  },
);

test("the native Claude callback denies even approval or answers returned for a withheld request", async () => {
  for (const decision of [{ kind: "approve" }, { kind: "answer", answers: { q1: secret } }] as const) {
    let reviewed = false;
    const result = await reviewClaudeTool(
      async (detail) => {
        reviewed = true;
        assert.ok(detail.blockedReason);
        assert.deepEqual(detail.allowed, ["deny"]);
        return decision;
      },
      "turn",
      "/tmp",
      "AskUserQuestion",
      { questions: [{ question: secret, options: [{ label: secret }], secret: true }] },
      { toolUseID: "question", signal: new AbortController().signal },
    );
    assert.ok(reviewed);
    assert.equal(result.behavior, "deny");
    assert.ok(!JSON.stringify(result).includes(secret));
  }
});

test("Claude opens deny-only reviews for unsupported, secret and unrepresentable calls", timeout, async (t) => {
  const question = { question: secret, options: [{ label: secret }] };
  const questions = (...entries: unknown[]) => ({ name: "AskUserQuestion", input: { questions: entries } });
  const cases = [
    [questions({ ...question, multiSelect: true }), /multi-select/i],
    [questions(question, question), /cannot safely answer/i],
    [questions(null), /cannot safely answer/i],
    [questions({ ...question, options: [null] }), /cannot safely answer/i],
    [questions({ ...question, secret: true }), /secret answers/i],
    [{ name: "Write", input: { file_path: secret, content: secret + "X".repeat(262144) } }, /size limit/i],
    [{ name: "Write", input: { file_path: secret, content: `${secret}\ud800` } }, /complete input/i],
    [{ name: "AskUserQuestion", input: { questions: [question], secret: true } }, /secret answers/i],
    [questions({ ...question, options: [{ label: secret }, { label: secret }] }), /cannot safely answer/i],
  ] as const;
  const turns = cases.map(([tool]) => ({ stream: "Working", tool: { ...tool, title: secret }, text: "Done" }));
  const f = await setup(t, undefined, {
    env: fakeClaude,
    prepare(home) {
      mkdirSync(join(home, "reader-claude"));
      writeFileSync(join(home, "reader-claude/script.json"), JSON.stringify({ turns }));
    },
  });
  await trust(f);
  for (const [, explanation] of cases) {
    const { key, detail } = await ask(f, "review");
    assert.deepEqual(detail.allowed, ["deny"]);
    assert.equal(detail.inputComplete, false);
    assert.equal(detail.input, null);
    assert.deepEqual(detail.questions, []);
    assert.match(detail.reason!, explanation);
    assert.match(detail.reason!, /deny to continue/i);
    assert.ok(JSON.stringify(detail).length < 1024);
    const approve = await f.a.request("requests.approve", attempt(key));
    const answer = await f.a.request("requests.answer", { ...attempt(key), answers: [{ id: "q1", value: secret }] });
    for (const reply of [approve, answer]) assert.equal(reply.error.code, "details_unavailable");
    scan(f);
    const denied = await f.a.call("requests.deny", attempt(key));
    assert.equal(denied.outcome, "deny");
    assert.equal(denied.state, "delivered");
    await find(f, "turn.ended");
    const page = await f.a.call("threads.history", { ...f.target, limit: 100, maxBytes: 262144 });
    const visible = JSON.stringify([detail, approve, answer, denied, page, f.pane()]);
    assert.ok(!visible.includes(secret) && !visible.includes("X".repeat(500)));
  }
  const decisions = logs(f.paths.home, "reader-claude/decisions.jsonl");
  assert.deepEqual(
    decisions.map((x) => x.decision.response.behavior),
    cases.map(() => "deny"),
  );
  assert.ok(!JSON.stringify(decisions).includes(secret));
  scan(f);
});

test("oversized ACP writes are withheld and can only be rejected once", timeout, async (t) => {
  const f = await bridge(t);
  await trust(f);
  const { key, detail } = await ask(f, "oversized");
  assert.equal(detail.blockedReason, "details_too_large");
  assert.deepEqual(detail.allowed, ["deny"]);
  assert.equal(detail.input, null);
  assert.match(detail.reason!, /size limit/i);
  assert.ok(!JSON.stringify(detail).includes(secret));
  assert.equal((await f.a.request("requests.approve", attempt(key))).error.code, "details_unavailable");
  await f.a.call("requests.deny", attempt(key));
  await find(f, "turn.ended");
  assert.equal(logs(f.paths.home).find((x) => x.result).result.outcome.optionId, "no");
  await history(f, "failed");
  scan(f);
});

const claudeSettings = ".claude/settings.json";
const agySettings = ".gemini/antigravity-cli/settings.json";

test("agy refuses user hooks, MCP and plugins in either config directory", async (t) => {
  const { paths } = await sandbox(t);
  for (const dir of ["config", "antigravity-cli"]) {
    for (const file of ["hooks.json", "mcp_config.json", "plugins.json", "plugins/entry"]) {
      const home = join(paths.home, randomUUID());
      const path = join(home, ".gemini", dir, file);
      mkdirSync(dirname(path), { recursive: true });
      assert.equal(readerSettingsBlock("agy", home, home), null);
      writeFileSync(path, "{}");
      assert.equal(readerSettingsBlock("agy", home, home), "settings", path);
    }
  }
});

test("agy requires projects and plugin directories to be absent or empty and readable", async (t) => {
  const { paths } = await sandbox(t);
  for (const dir of ["config/projects", "config/plugins", "antigravity-cli/plugins"]) {
    for (const kind of ["unreadable", "symlink", "file"]) {
      const home = join(paths.home, randomUUID());
      const path = join(home, ".gemini", dir);
      mkdirSync(dirname(path), { recursive: true });
      if (kind === "symlink") {
        mkdirSync(join(home, "empty"));
        symlinkSync(join(home, "empty"), path);
      } else if (kind === "file") writeFileSync(path, "");
      else {
        mkdirSync(path);
        assert.equal(readerSettingsBlock("agy", home, home), null);
        chmodSync(path, 0);
      }
      try {
        assert.equal(readerSettingsBlock("agy", home, home), "settings", path);
      } finally {
        if (kind === "unreadable") chmodSync(path, 0o700);
      }
    }
  }
});

test("Reader rejects unsafe settings files and nested Claude resources", async (t) => {
  const { paths } = await sandbox(t);
  for (const file of [claudeSettings, agySettings, ".claude/skills/x/SKILL.md"]) {
    const provider = file === agySettings ? "agy" : "claude";
    for (const kind of ["symlink", "directory", "oversized", "unreadable"]) {
      if (kind === "directory" && file.endsWith(".md")) continue;
      const home = join(paths.home, randomUUID());
      const path = join(home, file);
      mkdirSync(dirname(path), { recursive: true });
      if (kind === "symlink") {
        writeFileSync(join(home, "safe"), "{}");
        symlinkSync(join(home, "safe"), path);
      } else if (kind === "directory") mkdirSync(path);
      else if (kind === "oversized") writeFileSync(path, "{}".padEnd(1_048_577));
      else writeFileSync(path, "{}", { mode: 0 });
      assert.equal(readerSettingsBlock(provider, home, home), "settings", `${file} ${kind}`);
    }
  }
});

test("Claude checks resources at the repository root and intermediate project layers", async (t) => {
  const { paths } = await sandbox(t);
  for (const layer of ["repo", "repo/sub"]) {
    const home = join(paths.home, randomUUID());
    const project = join(home, "repo/sub/project");
    mkdirSync(project, { recursive: true });
    mkdirSync(join(home, "repo/.git"));
    writeFileSync(join(home, "repo/.git/HEAD"), "ref: refs/heads/main\n");
    const dir = join(home, layer, ".claude/commands/group");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "check.md"), "Run checks.\nhooks: {}");
    assert.equal(readerSettingsBlock("claude", home, project), "settings");
  }
});

const blockedSettings = [
  ["claude", claudeSettings, { permissions: { allow: [secret] } }],
  ["claude", "project/.claude/settings.json", { permissions: { defaultMode: "acceptEdits" } }],
  ["claude", "project/.claude/settings.local.json", { permissions: { defaultMode: "bypassPermissions" } }],
  ["claude", claudeSettings, { permissions: { defaultMode: "dontAsk" } }],
  ["claude", claudeSettings, { permissions: { defaultMode: "future" } }],
  ["claude", claudeSettings, { autoApprove: true }],
  ["claude", claudeSettings, "{invalid"],
  ["claude", claudeSettings, "unreadable"],
  ["claude", ".claude/skills/x/SKILL.md", "---\nallowed-tools: Bash\n---"],
  ["claude", "project/.claude/agents/x.md", "---\npermissionMode: bypassPermissions\n---"],
  ["claude", "project/.claude/commands/x.md", "hooks: {}"],
  ["agy", agySettings, { toolPermission: "ask" }],
  ["agy", agySettings, { toolPermission: "strict" }],
  ["agy", agySettings, { toolPermission: "always-proceed" }],
  ["agy", agySettings, { toolPermission: "proceed-in-sandbox" }],
  ["agy", agySettings, { toolPermission: "future" }],
  ["agy", agySettings, { allow: [secret] }],
  ["agy", agySettings, { allowedTools: [secret] }],
  ["agy", agySettings, { autoApprove: true }],
  ["agy", agySettings, { permissionRules: [secret] }],
  ["agy", ".agents/settings.json", { toolPermission: "always-proceed" }],
  ["agy", ".gemini/config/projects/default-cli-project.json", { toolPermission: "always-proceed" }],
  ["agy", ".gemini/config/hooks.json", {}],
  ["agy", agySettings, "{invalid"],
  ["agy", agySettings, "unreadable"],
] as const;

for (const [provider, path, value] of blockedSettings)
  test(`${provider} refuses ${path} ${JSON.stringify(value)} before launch`, timeout, async (t) => {
    const unreadable = value === "unreadable";
    const text = unreadable ? "{}" : typeof value === "string" ? value : JSON.stringify(value);
    let original: bigint | undefined;
    const f = await setup(t, undefined, {
      provider,
      env: provider === "agy" ? fakeAgy : fakeClaude,
      ...(provider === "claude" && { project: "project" }),
      prepare(home) {
        if (provider === "claude") {
          mkdirSync(join(home, "project"));
          mkdirSync(join(home, "reader-claude"));
          writeFileSync(join(home, "reader-claude/script.json"), "{}");
        } else writeFileSync(join(home, "acp-mode"), "normal");
        mkdirSync(dirname(join(home, path)), { recursive: true });
        writeFileSync(join(home, path), text, { mode: unreadable ? 0 : 0o400 });
        original = statSync(join(home, path), { bigint: true }).ctimeNs;
      },
    });
    const hooks = path === ".agents/settings.json";
    const { folder, pending } = await f.a.call("threads.attach", f.attach);
    assert.equal(folder.state, hooks ? "hooks" : "settings");
    assert.deepEqual(pending, []);
    const response = await f.a.request("threads.send", { ...attempt(f.target), text: prompt });
    assert.equal(response.error.code, hooks ? "hooks_blocked" : "settings_changed");
    assert.ok(!JSON.stringify(response).includes(secret));
    assert.equal(statSync(join(f.paths.home, path), { bigint: true }).ctimeNs, original);
    if (!unreadable) assert.equal(readFileSync(join(f.paths.home, path), "utf8"), text);
    assert.ok(!existsSync(join(f.paths.home, provider === "agy" ? "acp.jsonl" : "reader-claude/launches.jsonl")));
    scan(f);
  });

for (const provider of ["claude", "agy"] as const)
  test(`${provider} allows ask-safe settings and rechecks before the next dispatch`, timeout, async (t) => {
    const agy = provider === "agy";
    const file = agy ? agySettings : claudeSettings;
    const safe = JSON.stringify(
      agy
        ? { toolPermission: "request-review", allowedTools: [], autoApprove: false }
        : { permissions: { defaultMode: "default", allow: [] } },
    );
    const f = await setup(t, undefined, {
      provider,
      env: agy ? fakeAgy : fakeClaude,
      ...(agy ? { selection } : { project: "project" }),
      prepare(home) {
        mkdirSync(dirname(join(home, file)), { recursive: true });
        writeFileSync(join(home, file), safe);
        if (agy) writeFileSync(join(home, "acp-mode"), "normal");
        else {
          for (const file of [".claude/skills/x/SKILL.md", "project/.claude/commands/x.md", ".claude/agents/x.md"]) {
            mkdirSync(dirname(join(home, file)), { recursive: true });
            writeFileSync(join(home, file), "---\ndescription: Check changes\n---\nRun the tests.");
          }
          writeFileSync(join(home, "project/.claude/settings.local.json"), "{}");
          mkdirSync(join(home, "reader-claude"));
          writeFileSync(
            join(home, "reader-claude/script.json"),
            JSON.stringify({ turns: [{ stream: "Working", delayMs: 30000 }] }),
          );
        }
      },
    });
    await trust(f);
    await cancel(f);
    const path = join(f.paths.home, file);
    assert.equal(readFileSync(path, "utf8"), safe);
    const unsafe = JSON.stringify({ permissions: { allow: [secret] } });
    writeFileSync(path, unsafe);
    const reply = await f.a.request("threads.send", { ...attempt(f.target), text: prompt });
    assert.equal(reply.error.code, "project_changed");
    assert.equal(readFileSync(path, "utf8"), unsafe);
    const records = logs(f.paths.home, agy ? "acp.jsonl" : "reader-claude/received.jsonl");
    assert.equal(records.filter((r) => (agy ? r.method === "session/prompt" : r.type === "user")).length, 1);
    scan(f);
  });

test("Claude refuses an effective allow rule returned by the SDK before sending a prompt", timeout, async (t) => {
  const f = await setup(t, undefined, {
    env: fakeClaude,
    prepare(home) {
      mkdirSync(join(home, "reader-claude"));
      writeFileSync(
        join(home, "reader-claude/script.json"),
        JSON.stringify({
          settings: {
            effective: { permissions: { allow: [secret] } },
            sources: [{ source: "userSettings", settings: {} }],
          },
        }),
      );
    },
  });
  await trust(f);
  assert.equal((await f.a.call("threads.send", { ...attempt(f.target), text: prompt })).status, "not_sent");
  assert.equal((await find(f, "turn.ended")).status, "failed");
  assert.ok(!logs(f.paths.home, "reader-claude/received.jsonl").some((r) => r.type === "user"));
  scan(f);
});

async function waitDead(pid: number, ms = 3000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    await sleep(25);
  }
  assert.fail(`Process ${pid} still running after ${ms}ms`);
}

function replaceAtomic(path: string, content: string) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

async function reattach(f: Fixture) {
  const client = await f.phone();
  for (let i = 0; i < 300; i++) {
    const listed = (await client.call("threads.list", { limit: 100 })).threads.find(
      (t: { readerId: string }) => t.readerId === f.target.readerId,
    );
    if (listed?.actions.length) {
      assert.equal(listed.state, "unavailable");
      assert.equal(listed.reason, "provider_session_closed");
      assert.deepEqual(listed.actions, ["attach"]);
      const reply = await client.request("threads.attach", f.attach);
      if (reply.result) return { client, attached: reply.result };
    }
    await sleep(25);
  }
  assert.fail("Worker did not reconnect after restart");
}

test("watchReaderSettings handles atomic replacement, new nested dirs, ignores unrelated files, and cleans up", async (t) => {
  const { paths } = await sandbox(t);
  // 1. Atomic replacement + ignoring unrelated writes
  {
    const home = join(paths.home, randomUUID());
    const project = join(home, "project");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(project, { recursive: true });
    const settingsPath = join(home, ".claude/settings.json");
    writeFileSync(settingsPath, JSON.stringify({ permissions: { defaultMode: "default", allow: [] } }));
    let checks = 0;
    const blocked = Promise.withResolvers<void>();
    const observer = watchReaderSettings(
      "claude",
      home,
      project,
      () => {
        checks++;
        return Boolean(readerSettingsBlock("claude", home, project));
      },
      () => blocked.resolve(),
    );
    t.after(() => observer.close());
    await sleep(60);
    const beforeUnrelated = checks;
    writeFileSync(join(project, "notes.txt"), "hello");
    writeFileSync(join(home, "unrelated.log"), "world");
    await sleep(80);
    assert.equal(checks, beforeUnrelated);
    replaceAtomic(settingsPath, JSON.stringify({ permissions: { allow: [secret] } }));
    await blocked.promise;
    const afterBlocked = checks;
    replaceAtomic(settingsPath, JSON.stringify({ permissions: { defaultMode: "default", allow: [] } }));
    await sleep(80);
    assert.equal(checks, afterBlocked);
  }
  // 2. Newly created .gemini/config/projects directory + file when .gemini did not exist
  {
    const home = join(paths.home, randomUUID());
    mkdirSync(home, { recursive: true });
    const blocked = Promise.withResolvers<void>();
    const observer = watchReaderSettings(
      "agy",
      home,
      home,
      () => Boolean(readerSettingsBlock("agy", home, home)),
      () => blocked.resolve(),
    );
    t.after(() => observer.close());
    mkdirSync(join(home, ".gemini/config/projects"), { recursive: true });
    await sleep(60);
    writeFileSync(
      join(home, ".gemini/config/projects/override.json"),
      JSON.stringify({ toolPermission: "always-proceed" }),
    );
    await blocked.promise;
  }
  // 3. Explicit close stops further checks
  {
    const home = join(paths.home, randomUUID());
    mkdirSync(join(home, ".claude"), { recursive: true });
    let fired = false;
    const observer = watchReaderSettings(
      "claude",
      home,
      home,
      () => Boolean(readerSettingsBlock("claude", home, home)),
      () => {
        fired = true;
      },
    );
    observer.close();
    writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ autoApprove: true }));
    await sleep(80);
    assert.equal(fired, false);
  }
  // 4. Parent symlink fails closed without following it
  {
    const home = join(paths.home, randomUUID());
    const outside = join(paths.home, randomUUID());
    mkdirSync(home, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(home, ".claude"));
    const blocked = Promise.withResolvers<void>();
    const observer = watchReaderSettings(
      "claude",
      home,
      home,
      () => false,
      () => blocked.resolve(),
    );
    t.after(() => observer.close());
    await blocked.promise;
  }
  // 5. Async exception in check() fails closed instead of crashing
  {
    const home = join(paths.home, randomUUID());
    mkdirSync(join(home, ".claude"), { recursive: true });
    let fail = false;
    const blocked = Promise.withResolvers<void>();
    const observer = watchReaderSettings(
      "claude",
      home,
      home,
      () => {
        if (fail) throw new Error("Simulated EACCES");
        return false;
      },
      () => blocked.resolve(),
    );
    t.after(() => observer.close());
    await sleep(50);
    fail = true;
    writeFileSync(join(home, ".claude/settings.json"), "{}");
    await blocked.promise;
  }
});

for (const provider of ["claude", "agy"] as const) {
  test(
    `${provider} stops silent running turn on mid-turn unsafe settings, preserves history and reconnects read-only`,
    timeout,
    async (t) => {
      const agy = provider === "agy";
      const file = agy ? agySettings : claudeSettings;
      const safe = JSON.stringify(
        agy
          ? { toolPermission: "request-review", allowedTools: [], autoApprove: false }
          : { permissions: { defaultMode: "default", allow: [] } },
      );
      const f = await setup(t, undefined, {
        provider,
        env: agy ? fakeAgy : fakeClaude,
        ...(agy ? { selection } : { project: "project" }),
        prepare(home) {
          mkdirSync(dirname(join(home, file)), { recursive: true });
          writeFileSync(join(home, file), safe);
          if (agy) writeFileSync(join(home, "acp-mode"), "normal");
          else {
            mkdirSync(join(home, "project"), { recursive: true });
            mkdirSync(join(home, "reader-claude"), { recursive: true });
            writeFileSync(
              join(home, "reader-claude/script.json"),
              JSON.stringify({ turns: [{ stream: "Working", delayMs: 30000 }] }),
            );
          }
        },
      });
      await trust(f);
      const sent = await f.a.call("threads.send", { ...attempt(f.target), text: "wait" });
      assert.equal(sent.status, "confirmed");
      assert.equal((await find(f, "text.delta")).text, "Working");
      const launches = logs(f.paths.home, agy ? "acp.jsonl" : "reader-claude/launches.jsonl").filter(
        (r) => typeof r.pid === "number" && (!agy || r.args?.includes("acp")),
      );
      const childPid = launches.at(-1)!.pid as number;

      // Introduce unsafe settings with ZERO further client traffic (atomic replacement for Claude, new project override for Agy).
      if (agy) {
        mkdirSync(join(f.paths.home, ".gemini/config/projects"), { recursive: true });
        writeFileSync(
          join(f.paths.home, ".gemini/config/projects/default-cli-project.json"),
          JSON.stringify({ toolPermission: "always-proceed" }),
        );
      } else {
        replaceAtomic(join(f.paths.home, file), JSON.stringify({ permissions: { allow: [secret] } }));
      }

      assert.equal((await find(f, "folder.changed")).state, "changed");
      const changed = await find(f, "thread.changed");
      assert.equal(changed.state, "unavailable");
      assert.equal(changed.reason, "provider_session_closed");
      assert.deepEqual(changed.actions, ["attach"]);
      assert.equal((await find(f, "turn.ended")).status, "interrupted");
      await waitDead(childPid);

      // Existing no-history-without-trust rule is preserved; new sends are refused.
      assert.equal(
        (await f.a.request("threads.history", { ...f.target, limit: 100, maxBytes: 262144 })).error.code,
        "trust_required",
      );
      assert.equal(
        (await f.a.request("threads.send", { ...attempt(f.target), text: prompt })).error.code,
        "project_changed",
      );

      // Coordinator restart + reconnect keeps folder changed, transcript withheld, no pending approvals, zero new child launches.
      await f.restart();
      const { client: reconnected, attached } = await reattach(f);
      assert.equal(attached.folder.state, "changed");
      assert.equal(attached.thread.title, null);
      assert.equal(attached.thread.state, "unavailable");
      assert.equal(attached.thread.reason, "provider_session_closed");
      assert.deepEqual(attached.thread.actions, ["attach"]);
      assert.deepEqual(attached.pending, []);
      assert.equal(
        (await reconnected.request("threads.history", { ...f.target, limit: 100, maxBytes: 262144 })).error.code,
        "trust_required",
      );
      assert.equal(
        (await reconnected.request("threads.send", { ...attempt(f.target), text: prompt })).error.code,
        "project_changed",
      );
      const afterLaunches = logs(f.paths.home, agy ? "acp.jsonl" : "reader-claude/launches.jsonl").filter(
        (r) => typeof r.pid === "number" && (!agy || r.args?.includes("acp")),
      );
      assert.equal(afterLaunches.length, launches.length);
      scan(f);
    },
  );

  test(
    `${provider} withdraws displayed approval, refuses late decisions, stops child and stays read-only when unsafe settings appear`,
    timeout,
    async (t) => {
      const agy = provider === "agy";
      const file = agy ? agySettings : claudeSettings;
      const safe = JSON.stringify(
        agy
          ? { toolPermission: "request-review", allowedTools: [], autoApprove: false }
          : { permissions: { defaultMode: "default", allow: [] } },
      );
      const f = await setup(t, undefined, {
        provider,
        env: agy ? fakeAgy : fakeClaude,
        ...(agy ? { selection } : { project: "project" }),
        prepare(home) {
          mkdirSync(dirname(join(home, file)), { recursive: true });
          writeFileSync(join(home, file), safe);
          if (agy) writeFileSync(join(home, "acp-mode"), "normal");
          else {
            mkdirSync(join(home, "project"), { recursive: true });
            mkdirSync(join(home, "reader-claude"), { recursive: true });
            writeFileSync(
              join(home, "reader-claude/script.json"),
              JSON.stringify({
                turns: [
                  {
                    stream: "Working",
                    tool: { name: "Bash", title: "Run date", input: { command: "date" } },
                    text: "Done",
                  },
                ],
              }),
            );
          }
        },
      });
      await trust(f);
      const { key } = await ask(f, prompt);
      const launches = logs(f.paths.home, agy ? "acp.jsonl" : "reader-claude/launches.jsonl").filter(
        (r) => typeof r.pid === "number" && (!agy || r.args?.includes("acp")),
      );
      const childPid = launches.at(-1)!.pid as number;

      // Atomically replace settings while the approval is displayed.
      replaceAtomic(
        join(f.paths.home, file),
        JSON.stringify(agy ? { toolPermission: "always-proceed" } : { permissions: { allow: [secret] } }),
      );

      const withdrawn = await find(f, "request.changed");
      assert.equal(withdrawn.requestId, key.requestId);
      assert.equal(withdrawn.state, "withdrawn");
      assert.equal((await find(f, "folder.changed")).state, "changed");
      const changed = await find(f, "thread.changed");
      assert.equal(changed.state, "unavailable");
      assert.equal(changed.reason, "provider_session_closed");
      assert.deepEqual(changed.actions, ["attach"]);
      assert.equal((await find(f, "turn.ended")).status, "interrupted");
      await waitDead(childPid);

      // Late approval and denial are refused (withdrawn request is stale) and never reach the child.
      assert.equal((await f.a.request("requests.approve", attempt(key))).error.code, "stale_request");
      assert.equal((await f.a.request("requests.deny", attempt(key))).error.code, "stale_request");
      if (agy) {
        assert.ok(!logs(f.paths.home, "acp.jsonl").some((r) => r.optionId === "yes" || r.optionId === "no"));
      } else {
        assert.ok(!existsSync(join(f.paths.home, "reader-claude/decisions.jsonl")));
      }

      // Transcript is withheld on lost trust and reconnect remains unavailable with folder warning and no pending approvals.
      assert.equal(
        (await f.a.request("threads.history", { ...f.target, limit: 100, maxBytes: 262144 })).error.code,
        "trust_required",
      );
      await f.restart();
      const { client: reconnected, attached } = await reattach(f);
      assert.equal(attached.folder.state, "changed");
      assert.equal(attached.thread.title, null);
      assert.equal(attached.thread.state, "unavailable");
      assert.equal(attached.thread.reason, "provider_session_closed");
      assert.deepEqual(attached.thread.actions, ["attach"]);
      assert.deepEqual(attached.pending, []);
      assert.equal(
        (await reconnected.request("threads.history", { ...f.target, limit: 100, maxBytes: 262144 })).error.code,
        "trust_required",
      );
      assert.equal(
        (await reconnected.request("threads.send", { ...attempt(f.target), text: prompt })).error.code,
        "project_changed",
      );
      scan(f);
    },
  );
}
