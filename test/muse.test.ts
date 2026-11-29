import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { HostSpec } from "../src/host/protocol.ts";
import type { Decision, PolicyDecision, RequestDraft, SessionEvent } from "../src/host/session.ts";
import { providers } from "../src/providers/index.ts";

type TurnEnd = Extract<SessionEvent, { type: "turn.ended" }>;
const fixture = fileURLToPath(new URL("fake-muse.ts", import.meta.url));

function setup(t: TestContext, scenario: string, config: Partial<Pick<HostSpec, "model" | "effort" | "approvals">> = {},
  decide: (signal: AbortSignal) => Promise<Decision> = async () => ({ kind: "approve" })) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "rex-pack-msp-"));
  const workdir = join(root, "work");
  const jobDir = join(root, "job");
  const report = join(jobDir, "result.md");
  mkdirSync(workdir);
  mkdirSync(jobDir);
  const command = join(root, "muse");
  const args = [process.execPath, fixture, scenario, report].map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'");
  writeFileSync(command, `#!/bin/sh\nexec ${args.join(" ")} "$@"\n`, { mode: 0o700 });
  const events: SessionEvent[] = [];
  const policy: PolicyDecision[] = [];
  const requests: RequestDraft[] = [];
  const firstRequest = Promise.withResolvers<RequestDraft>();
  const end = Promise.withResolvers<TurnEnd>();
  const session = providers.muse.create({
    version: 1, provider: "muse", jobId: "test", stateDir: root, hostDir: join(root, "host"), command,
    workdir, jobDir, model: null, effort: null, approvals: "auto", ...config,
    trust: { folder: true, hooks: true, reason: "test" }, configHome: root, configDirEnv: null, cliDecisions: false,
  }, {
    emit(event) {
      events.push(event);
      if (event.type === "turn.ended") end.resolve(event);
    },
    request(draft, signal) {
      requests.push(draft);
      firstRequest.resolve(draft);
      return decide(signal);
    },
    policyDecision(event) { policy.push(event); },
  });
  t.after(async () => {
    await session.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { session, report, policy, requests, events, firstRequest: firstRequest.promise, end: end.promise,
    start: () => session.startTurn(1, scenario, "host-command-id") };
}

test("MSP selects the advertised model and effort and sends a one-shot pane decision", { timeout: 8000 }, async (t) => {
  const { session, start, end, requests, events } = setup(t, "one-shot",
    { approvals: "ask", model: "muse-ember-1.0", effort: "low" });
  assert.equal(providers.muse.cliDecisions, false);
  const ready = await session.open();
  assert.equal(ready.model, "muse-ember-1.0");
  assert.equal(ready.effective.reasoningEffort, "low");
  assert.equal(ready.effective.approvalMode, "promptUnmatched");
  const turn = await start();
  assert.equal(turn.effective.reasoningEffort, "low");
  assert.deepEqual(await end, { type: "turn.ended", nativeTurnId: turn.nativeTurnId, status: "completed" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.nativeTurnId, turn.nativeTurnId);
  assert.equal(requests[0]?.kind, "command");
  assert.equal(requests[0]?.command, 'touch "$HOME/muse-msp-ask-probe"');
  assert.equal(requests[0]?.title, 'Run touch "$HOME/muse-msp-ask-probe"');
  assert.deepEqual(events.filter((e) => e.type === "model"), [
    { type: "model", nativeTurnId: turn.nativeTurnId, model: "muse-wonder-1.0" },
  ]);
  assert.equal(events.filter((e) => e.type === "message").length, 1);
});

test("MSP rejects unknown model and effort, unsupported tiers and missing sign-in at open", { timeout: 8000 }, async (t) => {
  for (const config of [{ model: "no-such-model" }, { effort: "bogus" }, { effort: "ultra" }]) {
    await assert.rejects(setup(t, "invalid", config).session.open(), { class: "model_unavailable" });
  }
  await assert.rejects(setup(t, "signed-out").session.open(), { class: "sign_in" });
});

test("MSP uses the confirmed model default and applies policy to an exact report write", { timeout: 8000 }, async (t) => {
  const { session, start, end, report, requests, policy } = setup(t, "report");
  const ready = await session.open();
  assert.equal(ready.effective.approvalMode, "onRequest");
  assert.equal(ready.effective.reasoningEffort, "high");
  await start();
  assert.equal((await end).status, "completed");
  assert.equal(readFileSync(report, "utf8"), "OK\n");
  assert.deepEqual(requests, []);
  assert.equal(policy[0]?.outcome, "approve");
  assert.match(readFileSync(join(dirname(report), "approvals.log"), "utf8"), /approved write .*result\.md" by:policy/);
});

test("MSP interrupt targets our turn and settles its pending approval", { timeout: 8000 }, async (t) => {
  const settled = Promise.withResolvers<void>();
  const { session, start, end, firstRequest } = setup(t, "cancel", { approvals: "ask", effort: "low" },
    (signal) => new Promise((resolve) => signal.addEventListener("abort", () => {
      settled.resolve();
      resolve({ kind: "cancel" });
    }, { once: true })));
  await session.open();
  const turn = await start();
  assert.equal((await firstRequest).nativeTurnId, turn.nativeTurnId);
  await session.interrupt();
  await settled.promise;
  assert.deepEqual(await end, { type: "turn.ended", nativeTurnId: turn.nativeTurnId, status: "interrupted" });
});

test("MSP turn limits, refusals and process exits have typed failures", { timeout: 8000 }, async (t) => {
  for (const [scenario, classification] of [["limit", "usage_limit"], ["refused", "provider"], ["exit", "transport"]]) {
    const { session, start, end } = setup(t, scenario!);
    await session.open();
    const turn = await start();
    const ended = await end;
    assert.equal(ended.nativeTurnId, turn.nativeTurnId);
    assert.equal(ended.status, "failed");
    assert.equal(ended.failure?.class, classification);
    if (scenario === "limit") assert.equal(ended.failure?.resetAt, "2026-11-29T10:00:00.000Z");
  }
});
