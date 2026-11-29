import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Decision, PolicyDecision, RequestDraft, SessionEvent } from "../src/host/session.ts";
import { AcpSession } from "../src/providers/acp.ts";
import { grokAcp } from "../src/workers.ts";

const fixture = fileURLToPath(new URL("fake-acp.ts", import.meta.url));
type TurnEnd = Extract<SessionEvent, { type: "turn.ended" }>;

function setup(t: TestContext, mode: string, config: { model?: string; effort?: string; approvals?: "auto" | "ask" } = {},
  decide: (request: RequestDraft, signal: AbortSignal) => Promise<Decision> = async () => ({ kind: "deny" })) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "rex-pack-acp-"));
  const workdir = root;
  const jobDir = root;
  const report = join(jobDir, "result.md");
  const events: SessionEvent[] = [];
  const requests: RequestDraft[] = [];
  const policy: PolicyDecision[] = [];
  let endTurn: (event: TurnEnd) => void;
  let sawRequest: (draft: RequestDraft) => void;
  const firstRequest = new Promise<RequestDraft>((resolve) => { sawRequest = resolve; });
  const spec = {
    command: process.execPath, workdir, jobDir, model: config.model ?? null, effort: config.effort ?? null,
    approvals: config.approvals ?? "auto",
  } as const;
  const hooks: ConstructorParameters<typeof AcpSession>[1] = {
    emit(event) {
      events.push(event);
      if (event.type === "turn.ended") endTurn(event);
    },
    async request(draft, signal) {
      requests.push(draft);
      sawRequest(draft);
      return decide(draft, signal);
    },
    policyDecision(event) { policy.push(event); },
  };
  const session = new AcpSession(spec, hooks, { ...grokAcp, args: [fixture, mode, report] });
  t.after(async () => {
    await session.close();
    rmSync(root, { recursive: true, force: true });
  });
  async function start(turn: number, text: string) {
    const end = new Promise<TurnEnd>((resolve) => { endTurn = resolve; });
    const started = await session.startTurn(turn, text, `command-${turn}`);
    return { ...started, end };
  }
  return { session, events, requests, policy, firstRequest, workdir, report, start };
}

test("ACP replays setup, config, turn and one-shot permissions", { timeout: 6000 }, async (t) => {
  const { session, events, requests, policy, workdir, start } = setup(t, "config", {
    model: "grok-4.6", effort: "low",
  }, async (request) => ({ kind: request.kind === "command" ? "approve" : "deny" }));
  const open = await session.open();
  assert.equal(open.model, "grok-4.6");
  assert.equal(open.effective.reasoningEffort, "low");
  assert.equal(session.capabilities.modelList, "authoritative");

  const first = await start(1, "permissions");
  assert.deepEqual(await first.end, { type: "turn.ended", nativeTurnId: first.nativeTurnId, status: "completed" });
  assert.deepEqual(requests.map(({ nativeId, kind, nativeTurnId }) => ({ nativeId, kind, nativeTurnId })), [
    { nativeId: "101", kind: "command", nativeTurnId: first.nativeTurnId },
    { nativeId: "102", kind: "file_change", nativeTurnId: first.nativeTurnId },
  ]);
  assert.equal(requests[0]?.command, "date");
  assert.deepEqual(policy, [{
    nativeId: "103", nativeTurnId: first.nativeTurnId, method: "session/request_permission", outcome: "approve",
  }]);
  assert.match(readFileSync(join(workdir, "approvals.log"), "utf8"), /approved write .*result\.md" by:policy/);

  const second = await start(2, "second");
  assert.notEqual(second.nativeTurnId, first.nativeTurnId);
  assert.deepEqual(await second.end, { type: "turn.ended", nativeTurnId: second.nativeTurnId, status: "completed" });
  assert.deepEqual(events.filter((e) => e.type === "text.delta").map((e) => e.text), ["hello ", "world", "second"]);
  assert.deepEqual(events.filter((e) => e.type === "message").map((e) => [e.nativeTurnId, e.text]), [
    [first.nativeTurnId, "hello "], [first.nativeTurnId, "world"], [second.nativeTurnId, "second"],
  ]);
});

test("ACP rejects unknown model and effort at session open", { timeout: 6000 }, async (t) => {
  for (const config of [{ model: "no-such-model" }, { effort: "unknown" }]) {
    const { session } = setup(t, "invalid", config);
    await assert.rejects(session.open(), { class: "model_unavailable" });
  }
});

test("ACP cached authentication is passive and errors map to sign_in", { timeout: 6000 }, async (t) => {
  assert.equal(await setup(t, "passive").session.checkAuth(), "signed_in");
  assert.equal(await setup(t, "signed-out").session.checkAuth(), "signed_out");
  await assert.rejects(setup(t, "signed-out").session.open(), { class: "sign_in", code: "-32000" });
});

test("ACP sends the cancelled outcome for a permission pending at interrupt", { timeout: 6000 }, async (t) => {
  const { session, start, firstRequest } = setup(t, "cancel", {}, async (_draft, signal) =>
    new Promise((resolve) => signal.addEventListener("abort", () => resolve({ kind: "cancel" }), { once: true })));
  await session.open();
  const turn = await start(1, "cancel");
  assert.equal((await firstRequest).nativeId, "104");
  await session.interrupt();
  assert.deepEqual(await turn.end, { type: "turn.ended", nativeTurnId: turn.nativeTurnId, status: "interrupted" });
});

test("ACP process exit during a prompt is a transport failure", { timeout: 6000 }, async (t) => {
  const { session, start } = setup(t, "exit");
  await session.open();
  const turn = await start(1, "exit");
  const ended = await turn.end;
  assert.equal(ended.nativeTurnId, turn.nativeTurnId);
  assert.equal(ended.status, "failed");
  assert.equal(ended.failure?.class, "transport");
});

test("ACP stop reasons preserve refused and incomplete turns", { timeout: 6000 }, async (t) => {
  const { session, start } = setup(t, "stop-reason");
  await session.open();
  const reasons = ["refusal", "max_tokens", "max_turn_requests"];
  for (const [index, reason] of reasons.entries()) {
    const turn = await start(index + 1, reason);
    const ended = await turn.end;
    assert.equal(ended.status, "failed");
    assert.equal(ended.failure?.class, "provider");
    assert.equal(ended.failure?.code, reason);
  }
});
