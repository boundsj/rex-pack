import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { CanUseTool, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { HostSpec } from "../../src/protocol/host.ts";
import type { Detail } from "../../src/protocol/rexling-v1.ts";
import { jsonByteLength, type Ref } from "../../src/protocol/rexling-v1.ts";
import { ClaudeSession } from "../../src/providers/claude.ts";
import { claudeReaderDetail, claudeReaderSpec, claudeRequestDraft } from "../../src/providers/claude-frames.ts";
import { LiveWorker } from "../../src/rexling/live-worker.ts";
import { readInstallation, saveInstallation } from "../../src/rexling/store.ts";
import { answerTag } from "../../src/rexling/worker-actions.ts";
import { sandbox, setup } from "../helpers/rexling-reader.ts";

const fixture = {
  folder: { initialState: "request" },
  sendScenarios: [
    {
      matchText: "review",
      requests: [
        {
          kind: "command",
          title: "Check the date",
          reason: "Verify local time",
          method: "Bash",
          cwd: "/tmp",
          command: "date",
          input: { command: "date", dangerouslyDisableSandbox: true },
          outsideSandbox: true,
          sandboxEvidence: "requested_bypass",
        },
        {
          kind: "question",
          title: "Choose a color",
          questions: [{ id: "q1", text: "Color?", options: ["Blue", "Gold"], freeText: false, secret: false }],
        },
      ],
      replyText: "Done",
    },
    { matchText: "slow", behavior: "slow_for_cancel", delayMs: 30000, allowSteer: true },
    { matchText: "before", behavior: "drop_before_dispatch" },
    { matchText: "after", behavior: "drop_after_dispatch" },
  ],
};
const timeout = { timeout: 20000 };
type Setup = Awaited<ReturnType<typeof setup>>;
type Phone = Setup["a"];
function attempt<T extends object>(p: T) {
  return { ...p, operationId: randomUUID() };
}
function prompt(f: Setup, text: string) {
  return attempt({ ...f.target, text });
}
async function refused(c: Phone, method: string, p: object, code: string) {
  const { error } = await c.request(method, p);
  assert.equal(error?.code, code);
  assert.equal(error.effect, "none");
  return error;
}
async function event(c: Phone, type: string) {
  for (let i = 0; i < 40; i++) {
    const e = await c.event();
    if (e.type === type) return e.data;
  }
  assert.fail(`Missing ${type}`);
}
function key(f: Setup, refs: Ref[], kind: string) {
  const ref = refs.find((r) => r.kind === kind);
  assert.ok(ref);
  return { ...f.target, requestId: ref.requestId, seq: ref.seq };
}
async function trust(f: Setup, c: Phone) {
  const { pending, folder } = await c.call("threads.attach", f.attach);
  assert.equal(folder.state, "request");
  const p = key(f, pending, "folder");
  assert.equal(p.requestId, folder.requestId);
  const detail = await c.call("requests.get", p);
  assert.equal(detail.turnId, null);
  assert.equal(detail.scope, "folder_session");
  assert.match(detail.reason!, /every device/);
  assert.ok(Date.parse(detail.expiresAt!) - Date.now() > 110000);
  assert.equal((await c.call("requests.approve", attempt(p))).state, "delivered");
}
async function follow(f: Setup, c: Phone) {
  const snapshot = await c.call("threads.attach", f.attach);
  await c.call("threads.follow", { ...f.target, scope: "thread", cursor: snapshot.cursor });
  return snapshot;
}
test(
  "scripted scenario supports two devices, review, answers, exact steering, cancellation and lost dispatch",
  timeout,
  async (t) => {
    const f = await setup(t, fixture);
    const { a, attach, target } = f;
    for (const method of [
      "threads.send",
      "threads.cancel",
      "threads.check_delivery",
      "requests.get",
      "requests.approve",
      "requests.answer",
      "requests.deny",
      "requests.check",
    ])
      assert.ok(a.capabilities.features.includes(method));
    const b = await f.phone(1);
    const initial = await follow(f, a);
    const other = await follow(f, b);
    assert.notEqual(initial.folder.requestId, other.folder.requestId);
    await refused(a, "threads.send", prompt(f, "review"), "trust_required");
    await refused(b, "requests.get", key(f, initial.pending, "folder"), "stale_request");
    await trust(f, a);
    assert.equal((await event(a, "folder.changed")).state, "trusted");
    a.socket.destroy();
    const again = await f.phone();
    assert.equal((await follow(f, again)).folder.state, "trusted");
    const send = prompt(f, "review");
    const receipt = await again.call("threads.send", send);
    assert.equal(receipt.status, "confirmed");
    assert.equal(receipt.evidence, "stream_echo");
    assert.equal((await event(again, "delivery.changed")).status, "pending");
    assert.equal((await event(again, "turn.started")).operationId, send.operationId);
    assert.equal(((await event(again, "item.upsert")).item as { operationId: string }).operationId, send.operationId);
    assert.equal((await event(again, "delivery.changed")).status, "confirmed");
    assert.deepEqual(await again.call("threads.send", { ...send, activeTurnId: null }), receipt);
    await refused(again, "threads.send", { ...send, text: "different" }, "operation_scope_conflict");
    await refused(again, "threads.send", prompt(f, "busy"), "busy");
    const { pending, folder } = await b.call("threads.attach", attach);
    assert.equal(folder.state, "request");
    const cmd = key(f, pending, "command");
    const q = key(f, pending, "question");
    const blocked = await b.call("requests.get", cmd);
    assert.deepEqual(blocked.allowed, ["deny"]);
    assert.equal(blocked.input, null);
    assert.equal(blocked.inputComplete, false);
    assert.equal(blocked.blockedReason, "trust_required");
    await refused(b, "requests.approve", attempt(cmd), "trust_required");
    await refused(b, "requests.answer", { ...attempt(q), answers: [{ id: "q1", value: "Blue" }] }, "trust_required");
    await refused(b, "threads.cancel", attempt({ ...target, turnId: receipt.turnId }), "trust_required");
    await trust(f, b);
    assert.equal((await event(b, "folder.changed")).state, "trusted");
    await refused(b, "requests.approve", attempt(cmd), "details_unavailable");
    const full = await b.call("requests.get", cmd);
    assert.deepEqual(full.input, fixture.sendScenarios[0]!.requests![0]!.input);
    assert.equal(full.outsideSandbox, true);
    assert.equal(full.sandboxEvidence, "requested_bypass");
    const approve = attempt(cmd);
    const decision = await b.call("requests.approve", approve);
    assert.equal(decision.state, "delivered");
    assert.deepEqual(await again.call("requests.check", { ...approve, fenceIfOpen: true }), decision);
    await refused(again, "requests.deny", attempt(cmd), "decision_conflict");
    await again.call("requests.get", q);
    for (const answers of [[{ id: "q2", value: "Gold" }], [{ id: "q1", value: "purple" }], [{ id: "q1", value: " " }]])
      await refused(again, "requests.answer", { ...attempt(q), answers }, "invalid_answer");
    const answer = await again.call("requests.answer", { ...attempt(q), answers: [{ id: "q1", value: "Gold" }] });
    assert.equal(answer.outcome, "answer");
    assert.equal((await event(again, "turn.ended")).status, "completed");
    const slow = await again.call("threads.send", prompt(f, "slow"));
    const cancel = attempt({ ...target, turnId: slow.turnId });
    await refused(b, "threads.send", { ...prompt(f, "wrong"), activeTurnId: "wrong" }, "turn_changed");
    const steer = await b.call("threads.send", { ...prompt(f, "steer"), activeTurnId: slow.turnId });
    assert.equal(steer.evidence, "steer_ack");
    assert.equal(steer.turnId, slow.turnId);
    assert.equal((await again.call("threads.cancel", cancel)).status, "requested");
    assert.equal((await event(again, "turn.ended")).status, "interrupted");
    assert.equal((await again.call("threads.cancel", cancel)).status, "requested");
    await refused(again, "threads.cancel", attempt(cancel), "turn_changed");
    assert.equal((await again.call("threads.send", prompt(f, "before"))).status, "not_sent");
    const after = await again.call("threads.send", prompt(f, "after"));
    assert.equal(after.status, "unknown");
    assert.ok(!(await f.wait(again, "idle")).actions.includes("send"));
    await refused(again, "threads.send", prompt(f, "blocked"), "busy");
    await f.kill();
    await f.wait(again, "unavailable");
    for (const original of [after, receipt])
      assert.deepEqual(
        (
          await b.call("threads.check_delivery", {
            ...target,
            binding: 2,
            operationId: original.operationId,
            fenceIfMissing: true,
          })
        ).receipt,
        original,
      );
  },
);
test(
  "a delivery fence can win while the original verifies the pane and a competing send is rejected",
  timeout,
  async (t) => {
    const f = await setup(t);
    const b = await f.phone(1);
    for (const c of [f.a, b]) await c.call("threads.attach", f.attach);
    const slow = prompt(f, "first");
    const gate = f.pauseVerification();
    const original = f.a.call("threads.send", slow);
    await gate.started;
    try {
      await refused(b, "threads.send", prompt(f, "conflict"), "busy");
      const { receipt } = await b.call("threads.check_delivery", {
        ...f.target,
        operationId: slow.operationId,
        fenceIfMissing: true,
      });
      assert.equal(receipt?.reason, "fenced_missing");
    } finally {
      gate.release();
    }
    assert.equal((await original).status, "not_sent");
    assert.deepEqual((await b.call("threads.history", { ...f.target, limit: 10, maxBytes: 262144 })).turns, []);
  },
);
test("delivery tombstones survive restart and never dispatch", timeout, async (t) => {
  const f = await setup(t);
  const { a, attach, target } = f;
  const send = prompt(f, "late");
  const check = { ...target, operationId: send.operationId };
  assert.equal((await a.call("threads.check_delivery", { ...check, fenceIfMissing: false })).receipt, null);
  const { receipt } = await a.call("threads.check_delivery", { ...check, fenceIfMissing: true });
  assert.equal(receipt?.status, "not_sent");
  assert.equal(receipt?.reason, "fenced_missing");
  assert.deepEqual(await a.call("threads.send", send), receipt);
  await refused(a, "threads.send", { ...send, binding: 2 }, "operation_scope_conflict");
  await f.restart();
  const b = await f.phone(1);
  await f.wait(b, "idle");
  assert.deepEqual(await b.call("threads.send", send), receipt);
  await b.call("threads.attach", attach);
  assert.deepEqual((await b.call("threads.history", { ...target, limit: 10, maxBytes: 262144 })).turns, []);
  f.invalidate();
  await refused(b, "threads.send", prompt(f, "reject"), "thread_unavailable");
});
test(
  "cross-device decision fence, stale presentations, coordinator restart and no payload in durable storage",
  timeout,
  async (t) => {
    const title = "x".repeat(600) + randomUUID();
    const input = { command: "date", dangerouslyDisableSandbox: true, secret: randomUUID() };
    const value = randomUUID();
    const f = await setup(t, {
      folder: fixture.folder,
      sendScenarios: [
        {
          requests: [
            { kind: "command", title, input },
            {
              kind: "question",
              questions: [{ id: "free", text: "Which?", options: [], freeText: true, secret: false }],
            },
          ],
        },
      ],
    });
    const { a, attach, target } = f;
    await trust(f, a);
    const send = prompt(f, randomUUID());
    await a.call("threads.send", send);
    const pending = (await a.call("threads.attach", attach)).pending;
    const cmd = key(f, pending, "command");
    const q = key(f, pending, "question");
    const detail = await a.call("requests.get", cmd);
    assert.equal(detail.title, title);
    assert.deepEqual(detail.input, input);
    const b = await f.phone(1);
    const approval = attempt(cmd);
    const fence = { ...approval, fenceIfOpen: true };
    const superseded = await b.call("requests.check", fence);
    assert.equal(superseded.state, "superseded");
    assert.equal(superseded.current?.seq, 2);
    assert.deepEqual(await b.call("requests.check", fence), superseded);
    assert.equal((await refused(a, "requests.approve", approval, "stale_request")).currentSeq, 2);
    await a.call("requests.get", q);
    await f.restart();
    const c = await f.phone();
    await f.wait(c, "working");
    const snap = await c.call("threads.attach", attach);
    assert.equal(snap.folder.state, "trusted");
    await refused(c, "threads.send", { ...send, text: "changed" }, "operation_scope_conflict");
    const replacement = key(f, snap.pending, "command");
    assert.equal(replacement.seq, 2);
    await refused(c, "requests.approve", attempt(replacement), "details_unavailable");
    await c.call("requests.get", replacement);
    assert.equal((await c.call("requests.deny", attempt(replacement))).state, "delivered");
    const answer = { ...attempt(q), answers: [{ id: "free", value }] };
    await refused(c, "requests.answer", answer, "details_unavailable");
    await c.call("requests.get", q);
    await refused(
      c,
      "requests.answer",
      { ...answer, answers: [{ id: "free", value: "x".repeat(16385) }] },
      "invalid_request",
    );
    assert.equal((await c.call("requests.answer", answer)).state, "delivered");
    await f.wait(c, "idle");
    for (const suffix of ["", "-wal", "-shm"]) {
      const data = readFileSync(f.db + suffix);
      for (const token of [title, input.secret, value, send.text]) assert.ok(!data.includes(token));
    }
    assert.ok(!f.pane().includes(value) && !f.pane().includes(input.secret));
    assert.ok((await c.call("threads.history", { ...target, limit: 10, maxBytes: 262144 })).turns.length);
  },
);
test("declining folder cancels all outstanding calls and stops work on both devices", timeout, async (t) => {
  const f = await setup(t, fixture);
  const { a, attach } = f;
  await trust(f, a);
  await follow(f, a);
  await a.call("threads.send", prompt(f, "review"));
  const b = await f.phone(1);
  const { pending } = await follow(f, b);
  const decline = key(f, pending, "folder");
  const command = key(f, pending, "command");
  await b.call("requests.get", decline);
  assert.equal((await b.call("requests.deny", attempt(decline))).state, "delivered");
  assert.equal((await event(a, "turn.ended")).status, "interrupted");
  for (const c of [a, b]) {
    assert.equal((await event(c, "folder.changed")).state, "declined");
    assert.equal((await c.call("threads.attach", attach)).folder.state, "declined");
    await refused(c, "threads.send", prompt(f, "later"), "trust_required");
    assert.equal((await c.call("requests.check", { ...attempt(command), fenceIfOpen: true })).state, "cancelled");
  }
});
test("expiry, withdrawal, unsupported and oversized reviews fail closed", timeout, async (t) => {
  const f = await setup(t, {
    folder: { initialState: "request", challengeExpiresMs: 400 },
    sendScenarios: [
      {
        requests: [
          {
            kind: "question",
            questions: [{ id: "secret", text: "Password?", options: [], secret: true, freeText: true }],
          },
          { kind: "file_change", input: { content: "x".repeat(262144) } },
          { kind: "permission", input: {}, withdrawAfterMs: 300 },
          { kind: "elicitation", input: { url: "https://example.org" } },
        ],
      },
    ],
  });
  const { a, attach } = f;
  const old = key(f, (await a.call("threads.attach", attach)).pending, "folder");
  await sleep(450);
  await refused(a, "requests.approve", attempt(old), "request_expired");
  const current = key(f, (await a.call("threads.attach", attach)).pending, "folder");
  assert.notEqual(current.requestId, old.requestId);
  await a.call("requests.get", current);
  await a.call("requests.approve", attempt(current));
  await a.call("threads.send", prompt(f, "go"));
  const { pending } = await a.call("threads.attach", attach);
  for (const kind of ["question", "file_change", "elicitation"]) {
    const p = key(f, pending, kind);
    const detail = await a.call("requests.get", p);
    assert.ok(jsonByteLength(detail) <= 262144);
    assert.deepEqual(detail.allowed, ["deny"]);
    assert.equal(detail.input, null);
    assert.deepEqual(detail.questions, []);
    if (kind === "question")
      await refused(
        a,
        "requests.answer",
        { ...attempt(p), answers: [{ id: "secret", value: "no" }] },
        "details_unavailable",
      );
    else await refused(a, "requests.approve", attempt(p), "details_unavailable");
    await a.call("requests.deny", attempt(p));
  }
  await sleep(350);
  const permission = key(f, pending, "permission");
  assert.equal((await a.call("requests.check", { ...attempt(permission), fenceIfOpen: true })).state, "withdrawn");
});
test("swapped pane prevents cancellation, denial, approval and answer", timeout, async (t) => {
  const f = await setup(t, { sendScenarios: fixture.sendScenarios });
  const { a, attach } = f;
  await a.call("threads.attach", attach);
  const receipt = await a.call("threads.send", prompt(f, "review"));
  const { pending } = await a.call("threads.attach", attach);
  const cmd = key(f, pending, "command"),
    q = key(f, pending, "question");
  await a.call("requests.get", cmd);
  await a.call("requests.get", q);
  f.invalidate();
  for (const method of ["requests.approve", "requests.deny"])
    await refused(a, method, attempt(cmd), "thread_unavailable");
  await refused(a, "requests.answer", { ...attempt(q), answers: [{ id: "q1", value: "Blue" }] }, "thread_unavailable");
  await refused(a, "threads.cancel", attempt({ ...f.target, turnId: receipt.turnId }), "thread_unavailable");
});
test("enrollment replacement and project settings changes invalidate trust", timeout, async (t) => {
  const f = await setup(t, fixture);
  await trust(f, f.a);
  const record = readInstallation(f.paths)!;
  record.devices[0]!.enrolledAt = "2020-01-01T00:00:00.000Z";
  saveInstallation(f.paths, record);
  const c = await f.phone();
  assert.equal((await c.call("threads.attach", f.attach)).folder.state, "request");
  await trust(f, c);
  writeFileSync(join(f.thread.project, ".mise.toml"), "");
  await refused(c, "threads.send", prompt(f, "unsafe"), "project_changed");
  assert.equal((await c.call("threads.attach", f.attach)).folder.state, "changed");
});
test("concurrent devices commit one decision and a stale cancel cannot interrupt the next turn", timeout, async (t) => {
  const f = await setup(t, {
    sendScenarios: [{ requests: [{ kind: "permission", input: { tool: "read" } }] }, { behavior: "slow_for_cancel" }],
  });
  const { a, attach, target } = f;
  const b = await f.phone(1);
  await a.call("threads.attach", attach);
  const first = await a.call("threads.send", prompt(f, "one"));
  const p = key(f, (await b.call("threads.attach", attach)).pending, "permission");
  await Promise.all([a.call("requests.get", p), b.call("requests.get", p)]);
  const results = await Promise.all([
    a.request("requests.approve", attempt(p)),
    b.request("requests.deny", attempt(p)),
  ]);
  assert.equal(results.filter((r) => r.result?.state === "delivered").length, 1);
  assert.equal(results.filter((r) => r.error?.code === "decision_conflict").length, 1);
  await f.wait(a, "idle");
  const second = await b.call("threads.send", prompt(f, "two"));
  await refused(a, "threads.cancel", attempt({ ...target, turnId: first.turnId }), "turn_changed");
  await refused(a, "threads.send", { ...prompt(f, "steer"), activeTurnId: second.turnId }, "unsupported_action");
  assert.equal((await b.call("threads.attach", attach)).thread.activeTurnId, second.turnId);
});
test("Claude raw review is separate from normal redacted job approval", () => {
  const options = {
    signal: new AbortController().signal,
    toolUseID: "tool",
    title: `https://example.org/run?secret=raw ${"x".repeat(650)}`,
  };
  const input = { command: "date", dangerouslyDisableSandbox: true, nested: { values: [1, "x"] } };
  const raw = claudeReaderDetail("Bash", input, options, "/tmp", "turn");
  assert.equal(raw.project, "/tmp");
  assert.equal(raw.cwd, null);
  assert.equal(claudeReaderDetail("Bash", input, { ...options, cwd: "/explicit" }, "/tmp", "turn").cwd, "/explicit");
  assert.equal(raw.title, options.title);
  assert.deepEqual(raw.input, input);
  assert.equal(raw.command, input.command);
  assert.equal(raw.outsideSandbox, true);
  assert.equal(raw.sandboxEvidence, "requested_bypass");
  const job = claudeRequestDraft("Bash", input, options, "/tmp")({ nativeId: "tool", nativeTurnId: "turn" }, null);
  assert.equal(job.title.length, 500);
  assert.ok(!job.title.includes("secret"));
  assert.ok(!("input" in job));
  for (const [tool, expected] of [
    ["Bash", "unknown"],
    ["Write", "not_applicable"],
    ["Read", "not_applicable"],
    ["PowerShell", "unknown"],
    ["Monitor", "unknown"],
    ["mcp__example__tool", "unknown"],
    ["FutureTool", "unknown"],
  ] as const) {
    const detail = claudeReaderDetail(tool, { dangerouslyDisableSandbox: false }, options, "/tmp", "turn");
    assert.equal(detail.outsideSandbox, null);
    assert.equal(detail.sandboxEvidence, expected);
    const bypass = claudeReaderDetail(tool, input, options, "/tmp", "turn");
    assert.equal(bypass.outsideSandbox, true);
    assert.equal(bypass.sandboxEvidence, "requested_bypass");
    if (["PowerShell", "Monitor"].includes(tool)) {
      assert.equal(bypass.command, "date");
      assert.equal(bypass.kind, "command");
      assert.equal(claudeReaderDetail(tool, { command: "date" }, options, "/tmp", "turn").sandboxEvidence, "unknown");
    }
  }
});
test("injected Claude Reader enforces ask and sends even result.md writes through the Reader callback", async (t) => {
  const {
    env: { HOME },
  } = await sandbox(t);
  const spec = HostSpec.parse({
    version: 1,
    jobId: "job",
    stateDir: HOME,
    hostDir: HOME,
    jobDir: HOME,
    workdir: HOME,
    provider: "claude",
    command: join(HOME, "never-run"),
    model: null,
    effort: null,
    approvals: "auto",
    trust: { folder: true, hooks: false, reason: "test" },
    configHome: HOME,
    configDirEnv: null,
    cliDecisions: true,
  });
  const profile = claudeReaderSpec(spec);
  assert.equal(profile.approvals, "ask");
  assert.equal(profile.cliDecisions, false);
  assert.equal(profile.archiveThreads, false);
  assert.deepEqual(profile.retry, { usageLimits: false, afterInterruption: false });
  const seen: Detail[] = [];
  let canUseTool: CanUseTool | undefined;
  const session = new ClaudeSession(
    spec,
    {
      emit: () => undefined,
      request: async () => assert.fail("job request"),
      policyDecision: () => assert.fail("job policy"),
    },
    {
      reader: async (detail) => {
        seen.push(detail);
        return { kind: "deny" };
      },
      archiveSession: async () => assert.fail("job archive"),
      query: ({ options, prompt }) => {
        assert.equal(options.permissionMode, "default");
        assert.deepEqual(options.settingSources, []);
        assert.deepEqual(options.skills, []);
        assert.deepEqual(options.additionalDirectories, []);
        assert.ok(options.hooks?.PreToolUse?.length);
        assert.ok(options.hooks?.ConfigChange?.length);
        canUseTool = options.canUseTool;
        return {
          accountInfo: async () => ({ apiProvider: "firstParty", subscriptionType: "max" }) as const,
          getSettings: async () => ({ effective: {}, sources: [] }),
          supportedModels: async () => [],
          interrupt: async () => undefined,
          close: () => undefined,
          async *[Symbol.asyncIterator]() {
            for await (const message of prompt) {
              yield {
                type: "system",
                subtype: "init",
                session_id: "sess",
                model: "claude-fake-1",
                permissionMode: "default",
              } as unknown as SDKMessage;
              await new Promise((resolve) => setTimeout(resolve, 25));
              yield { type: "result", subtype: "success", user_message_uuid: message.uuid } as SDKMessage;
            }
          },
        };
      },
    },
  );
  t.after(() => session.close());
  await session.open();
  await session.startTurn(1, "test", randomUUID());
  assert.ok(canUseTool);
  const input = { file_path: join(HOME, "result.md"), content: "original" };
  // Before authoritative system/init arrives, tools cannot be authorized or reach the Reader callback.
  const early = await canUseTool("Write", input, { toolUseID: "early", signal: new AbortController().signal });
  assert.equal(early.behavior, "deny");
  assert.equal(seen.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const result = await canUseTool("Write", input, { toolUseID: "write", signal: new AbortController().signal });
  assert.equal(result.behavior, "deny");
  assert.deepEqual(seen[0]?.input, input);
  await session.archive();
});

function interceptApply(t: TestContext, reply: unknown, dispatch = false) {
  const original = LiveWorker.prototype.query;
  const mock = t.mock.method(LiveWorker.prototype, "query", function (this: LiveWorker, request: object) {
    if ("apply" in request && request.apply === true) {
      mock.mock.restore();
      return Promise.resolve(dispatch ? original.call(this, request) : undefined).then(() => reply);
    }
    return original.call(this, request);
  });
}

test("an apply-time turn change retires a late steer and leaves the next send available", timeout, async (t) => {
  const f = await setup(t, { sendScenarios: fixture.sendScenarios.slice(1, 2) });
  const { a, attach, target } = f;
  await a.call("threads.attach", attach);
  const { turnId } = await a.call("threads.send", prompt(f, "slow"));
  interceptApply(t, "turn_changed");
  const steer = { ...prompt(f, "late"), activeTurnId: turnId };
  assert.equal((await a.call("threads.send", steer)).status, "not_sent");
  await a.call("threads.cancel", attempt({ ...target, turnId }));
  assert.equal((await a.call("threads.send", steer)).status, "not_sent");
  assert.equal((await a.call("threads.send", prompt(f, "next"))).status, "confirmed");
});

test("an apply-time stale request is withdrawn with no approved outcome", timeout, async (t) => {
  const f = await setup(t, { sendScenarios: fixture.sendScenarios });
  const { a, attach } = f;
  await a.call("threads.attach", attach);
  await a.call("threads.send", prompt(f, "review"));
  const p = attempt(key(f, (await a.call("threads.attach", attach)).pending, "command"));
  await a.call("requests.get", { ...f.target, requestId: p.requestId, seq: p.seq });
  interceptApply(t, "stale_request");
  const result = await a.call("requests.approve", p);
  assert.equal(result.state, "withdrawn");
  assert.equal(result.outcome, null);
  assert.deepEqual(await a.call("requests.check", { ...p, fenceIfOpen: true }), result);
});

test("reconnect confirms an exact history echo and fences an unseen send without replay", timeout, async (t) => {
  const f = await setup(t, { sendScenarios: fixture.sendScenarios });
  const { a, attach } = f;
  await a.call("threads.attach", attach);
  const sent = prompt(f, "after");
  assert.equal((await a.call("threads.send", sent)).status, "unknown");
  await f.wait(a, "idle");
  await f.restart();
  const b = await f.phone();
  await f.wait(b, "idle");
  assert.ok((await b.call("threads.attach", attach)).thread.actions.includes("send"));
  const recovered = await b.call("threads.send", sent);
  assert.equal(recovered.status, "confirmed");
  assert.equal(recovered.evidence, "history_check");
  const missed = prompt(f, "missed");
  interceptApply(t, undefined);
  assert.equal((await b.call("threads.send", missed)).status, "unknown");
  await f.restart();
  const c = await f.phone();
  await f.wait(c, "idle");
  await c.call("threads.attach", attach);
  assert.equal((await c.call("threads.send", missed)).status, "not_sent");
  assert.equal((await c.call("threads.send", prompt(f, "next"))).status, "confirmed");
  assert.ok(!f.pane().includes("missed"));
});

test(
  "reconnect fences unseen decisions and cancels, preserves delivered decisions and releases ended turns",
  timeout,
  async (t) => {
    const f = await setup(t, { sendScenarios: [{ ...fixture.sendScenarios[0], delayMs: 30000 }] });
    const { a, attach, target } = f;
    await a.call("threads.attach", attach);
    const { turnId } = await a.call("threads.send", prompt(f, "review"));
    const { pending } = await a.call("threads.attach", attach);
    const cmd = attempt(key(f, pending, "command"));
    const q = attempt(key(f, pending, "question"));
    interceptApply(t, undefined, true);
    assert.equal((await a.call("requests.deny", cmd)).state, "unknown");
    interceptApply(t, undefined);
    assert.equal((await a.call("requests.deny", q)).state, "unknown");
    const cancel = attempt({ ...target, turnId });
    interceptApply(t, undefined);
    assert.equal((await a.call("threads.cancel", cancel)).status, "unknown");
    await f.restart();
    const b = await f.phone();
    await f.wait(b, "working");
    const snapshot = await b.call("threads.attach", attach);
    assert.equal((await b.call("requests.check", { ...cmd, fenceIfOpen: false })).state, "delivered");
    assert.equal((await b.call("requests.check", { ...q, fenceIfOpen: false })).state, "superseded");
    const fresh = key(f, snapshot.pending, "question");
    assert.equal(fresh.seq, 2);
    await refused(b, "requests.deny", q, "stale_request");
    assert.equal((await b.call("requests.deny", attempt(fresh))).state, "delivered");
    assert.equal((await b.call("threads.cancel", cancel)).status, "not_sent");
    assert.equal((await b.call("threads.cancel", attempt(cancel))).status, "requested");
    const next = await b.call("threads.send", prompt(f, "review again"));
    await f.wait(b, "idle");
    assert.equal(next.status, "confirmed");
  },
);

test("untrusted list and live updates match attach, and warnings stay private", timeout, async (t) => {
  const f = await setup(t, {
    folder: fixture.folder,
    liveEvents: [
      { type: "warning", data: { code: "notice", message: "private" } },
      { type: "turn.started", data: { turnId: "turn", operationId: null } },
    ],
  });
  const { a, attach, target } = f;
  await trust(f, a);
  const b = await f.phone(1);
  const restricted = ["attach", "folder", "deny"];
  assert.deepEqual((await f.wait(b, "idle")).actions, restricted);
  assert.ok((await f.wait(a, "idle")).actions.includes("send"));
  const snapshot = await b.call("threads.attach", attach);
  assert.deepEqual(snapshot.thread.actions, restricted);
  await follow(f, a);
  assert.equal((await event(a, "warning")).message, "private");
  assert.ok(((await event(a, "thread.changed")).actions as string[]).includes("cancel"));
  await b.call("threads.follow", { ...target, scope: "thread", cursor: snapshot.cursor });
  assert.equal((await b.event()).type, "turn.started");
  assert.deepEqual((await b.event()).data.actions, restricted);
  assert.deepEqual((await f.wait(b, "working")).actions, restricted);
});

test("an uncertain cancel stops blocking sends when its turn ends", timeout, async (t) => {
  const f = await setup(t, { sendScenarios: [{ delayMs: 500 }] });
  const { a, attach, target } = f;
  await a.call("threads.attach", attach);
  const { turnId } = await a.call("threads.send", prompt(f, "short"));
  const cancel = attempt({ ...target, turnId });
  interceptApply(t, undefined);
  assert.equal((await a.call("threads.cancel", cancel)).status, "unknown");
  assert.ok((await f.wait(a, "idle")).actions.includes("send"));
  assert.equal((await a.call("threads.cancel", cancel)).status, "already_ended");
  assert.equal((await a.call("threads.send", prompt(f, "next"))).status, "confirmed");
});

test("an unrelated echo cannot authorize another send on reconnect", timeout, async (t) => {
  const f = await setup(t, { sendScenarios: fixture.sendScenarios });
  const { a, attach } = f;
  await a.call("threads.attach", attach);
  const sent = prompt(f, "after");
  assert.equal((await a.call("threads.send", sent)).status, "unknown");
  await f.wait(a, "idle");
  const original = LiveWorker.prototype.query;
  t.mock.method(LiveWorker.prototype, "query", function (this: LiveWorker, request: object) {
    if ("method" in request && request.method === "reconcile") return Promise.resolve({ echo: randomUUID() });
    return original.call(this, request);
  });
  await f.restart();
  const b = await f.phone();
  assert.ok(!(await f.wait(b, "idle")).actions.includes("send"));
  assert.ok(!(await b.call("threads.attach", attach)).thread.actions.includes("send"));
  assert.equal((await b.call("threads.send", sent)).status, "unknown");
  await refused(b, "threads.send", prompt(f, "blocked"), "busy");
});

test("a lost folder denial ack is recovered once and only a new Reader can regain trust", timeout, async (t) => {
  const f = await setup(t, fixture, { expectedLaunches: 2 });
  const { a, target, attach } = f;
  await trust(f, a);
  await follow(f, a);
  await a.call("threads.send", prompt(f, "review"));
  const b = await f.phone(1);
  const decline = attempt(key(f, (await b.call("threads.attach", attach)).pending, "folder"));
  interceptApply(t, undefined, true);
  b.socket.write(`${JSON.stringify({ id: randomUUID(), method: "requests.deny", params: decline })}\n`);
  assert.equal((await event(a, "folder.changed")).state, "declined");
  b.socket.destroy();
  const history = { ...target, limit: 10, maxBytes: 262144 };
  await refused(a, "threads.history", history, "trust_required");
  const next = await f.phone(1);
  const expected = { ...decline, state: "delivered", outcome: "deny", current: null };
  const recover = async (phone: Phone) => {
    assert.deepEqual(await phone.call("requests.check", { ...decline, fenceIfOpen: true }), expected);
    assert.deepEqual(await phone.call("requests.deny", decline), expected);
    const snapshot = await phone.call("threads.attach", attach);
    assert.equal(snapshot.folder.state, "declined");
    assert.deepEqual(snapshot.pending, []);
    await refused(phone, "threads.history", history, "trust_required");
    await refused(phone, "threads.send", prompt(f, "blocked"), "trust_required");
    await refused(phone, "requests.approve", attempt(decline), "decision_conflict");
  };
  await recover(next);
  await f.restart();
  const c = await f.phone(1);
  await f.wait(c, "idle");
  await recover(c);
  await f.kill();
  for (let i = 0; i < 100; i++) {
    if ((await f.wait(c, "unavailable")).reason === "worker_exited") break;
    await sleep(25);
  }
  assert.equal((await f.wait(c, "unavailable")).reason, "worker_exited");
  const { readerId, binding } = await c.call(
    "threads.start",
    attempt({ provider: "claude", project: f.thread.project }),
  );
  assert.notEqual(readerId, target.readerId);
  const fresh = { readerId, binding };
  await f.wait(c, "idle");
  const snapshot = await c.call("threads.attach", { ...attach, ...fresh });
  assert.equal(snapshot.folder.state, "request");
  assert.notEqual(snapshot.folder.requestId, decline.requestId);
  const folder = { ...fresh, requestId: snapshot.folder.requestId, seq: 1 };
  await c.call("requests.get", folder);
  assert.equal((await c.call("requests.approve", attempt(folder))).outcome, "approve");
  assert.equal((await c.call("threads.attach", { ...attach, ...fresh })).folder.state, "trusted");
  assert.deepEqual((await c.call("threads.history", { ...history, ...fresh })).turns, []);
  assert.deepEqual(await c.call("requests.deny", decline), expected);
  assert.equal((await c.call("threads.send", attempt({ ...fresh, text: "new" }))).status, "confirmed");
});

test("a lost folder denial dispatch still stops active work and fences history", timeout, async (t) => {
  const f = await setup(t, fixture);
  await trust(f, f.a);
  await follow(f, f.a);
  await f.a.call("threads.send", prompt(f, "review"));
  const b = await f.phone(1);
  const decline = attempt(key(f, (await b.call("threads.attach", f.attach)).pending, "folder"));
  interceptApply(t, undefined);
  const denied = await b.call("requests.deny", decline);
  assert.equal(denied.outcome, "deny");
  assert.equal((await event(f.a, "turn.ended")).status, "interrupted");
  assert.equal((await event(f.a, "folder.changed")).state, "declined");
  await refused(f.a, "threads.history", { ...f.target, limit: 10, maxBytes: 262144 }, "trust_required");
  assert.deepEqual(await b.call("requests.deny", decline), denied);
  assert.deepEqual(await b.call("requests.check", { ...decline, fenceIfOpen: false }), denied);
});

test("answer retries compare the exact ID and value pairs across coordinator restart", timeout, async (t) => {
  const questions = ["one", "two"].map((id) => ({ id, text: id, options: [], freeText: true, secret: false }));
  const f = await setup(t, { sendScenarios: [{ requests: [{ kind: "question", questions }] }] });
  const { a, attach } = f;
  await a.call("threads.attach", attach);
  await a.call("threads.send", prompt(f, "go"));
  const p = key(f, (await a.call("threads.attach", attach)).pending, "question");
  await a.call("requests.get", p);
  const answers = questions.map(({ id }) => ({ id, value: randomUUID() }));
  const action = attempt({ ...p, answers });
  const result = await a.call("requests.answer", action);
  assert.equal(result.state, "delivered");
  const changed = answers.map((a) => ({ ...a, value: randomUUID() }));
  async function replay(c: Phone) {
    assert.deepEqual(await c.call("requests.answer", action), result);
    assert.deepEqual(await c.call("requests.answer", { ...action, answers: answers.toReversed() }), result);
    const mismatch = await refused(c, "requests.answer", { ...action, answers: changed }, "operation_scope_conflict");
    assert.equal(mismatch.recovery, "fix_input");
    await refused(c, "requests.answer", attempt({ ...p, answers: changed }), "decision_conflict");
    assert.deepEqual(
      await c.call("requests.check", { ...p, operationId: action.operationId, fenceIfOpen: true }),
      result,
    );
    scanAnswers();
  }
  function scanAnswers() {
    for (const suffix of ["", "-wal", "-shm"]) {
      const data = readFileSync(f.db + suffix);
      for (const { value } of [...answers, ...changed]) assert.ok(!data.includes(value));
      for (const tag of [answerTag(answers), answerTag(changed)]) assert.ok(!data.includes(tag));
    }
  }
  await replay(a);
  await f.restart();
  const b = await f.phone();
  await f.wait(b, "idle");
  await replay(b);
  await f.kill();
  await f.restart();
  const c = await f.phone();
  for (const retry of [action, { ...action, answers: changed }]) {
    const missing = await refused(c, "requests.answer", retry, "operation_scope_conflict");
    assert.equal(missing.recovery, "refresh_thread");
    assert.equal(missing.message, "Use requests.check for this operation.");
    assert.equal(missing.operationId, action.operationId);
  }
  assert.deepEqual(
    await c.call("requests.check", { ...p, operationId: action.operationId, fenceIfOpen: false }),
    result,
  );
  scanAnswers();
});

test("prompt and answer byte limits refuse before persistence or echo", timeout, async (t) => {
  const canary = randomUUID();
  const f = await setup(t, {
    sendScenarios: [
      {
        requests: [
          { kind: "question", questions: [{ id: "q", text: "Which?", options: [], freeText: true, secret: false }] },
        ],
      },
    ],
  });
  const { a, attach, target } = f;
  await a.call("threads.attach", attach);
  const oversized = prompt(f, canary + "é".repeat(32768));
  const error = await refused(a, "threads.send", oversized, "invalid_request");
  const check = await a.call("threads.check_delivery", {
    ...target,
    operationId: oversized.operationId,
    fenceIfMissing: false,
  });
  assert.equal(check.receipt, null);
  const sent = await a.call("threads.send", prompt(f, "go"));
  const p = key(f, (await a.call("threads.attach", attach)).pending, "question");
  await a.call("requests.get", p);
  const answer = attempt(p);
  const bad = await refused(
    a,
    "requests.answer",
    { ...answer, answers: [{ id: "q", value: canary + "é".repeat(8192) }] },
    "invalid_request",
  );
  for (const e of [error, bad]) assert.ok(Buffer.byteLength(e.message) <= 512);
  assert.equal((await a.call("requests.check", { ...answer, fenceIfOpen: false })).state, "open");
  const result = await a.call("requests.answer", { ...answer, answers: [{ id: "q", value: "ok" }] });
  assert.equal(result.state, "delivered");
  const page = await a.call("threads.history", { ...target, limit: 10, maxBytes: 262144 });
  const visible = JSON.stringify([error, bad, check, sent, result, page, f.pane()]);
  for (const token of [canary, "é".repeat(32)]) {
    assert.ok(!visible.includes(token));
    for (const suffix of ["", "-wal", "-shm"]) assert.ok(!readFileSync(f.db + suffix).includes(token));
  }
});
