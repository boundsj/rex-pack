import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { LogEvent, type HostSpec } from "../src/protocol/host.ts";
import { renderEvents, renderTranscript } from "../src/host/render.ts";
import { SteerRefused, type Decision, type PolicyDecision, type RequestDraft, type SessionEvent } from "../src/protocol/session.ts";
import { PROVIDERS } from "../src/providers/registry.ts";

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
  const session = PROVIDERS.muse.createSession({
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
  assert.equal(PROVIDERS.muse.cliDecisions, false);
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

test("MSP enriches Muse toolCall items with fixed-vocabulary kinds and safe summaries (W2)", { timeout: 8000 }, async (t) => {
  const { session, start, end, events } = setup(t, "tools");
  await session.open();
  const turn = await start();
  assert.deepEqual(await end, { type: "turn.ended", nativeTurnId: turn.nativeTurnId, status: "completed" });

  const tools = events.filter((e): e is Extract<SessionEvent, { type: "tool" }> => e.type === "tool");
  const enrichedLog = tools.map((event, index) => LogEvent.parse({
    seq: index + 1,
    at: "2026-11-28T00:00:00.000Z",
    ...event,
  }));
  const baselineLog = tools.map((event, index) => LogEvent.parse({
    seq: index + 1,
    at: "2026-11-28T00:00:00.000Z",
    type: "tool",
    nativeTurnId: event.nativeTurnId,
    id: event.id,
    status: event.status,
    title: event.title,
  }));
  assert.equal(renderEvents(enrichedLog), renderEvents(baselineLog));

  const byKey = (id: string, status: "started" | "completed" | "failed") =>
    tools.find((event) => event.id === id && event.status === status);

  assert.deepEqual(byKey("m-read", "completed"), {
    type: "tool", nativeTurnId: turn.nativeTurnId, id: "m-read", status: "completed",
    title: "Read /work/PRIVATE_MARKER", kind: "read",
  });
  assert.deepEqual(byKey("m-write", "completed"), {
    type: "tool", nativeTurnId: turn.nativeTurnId, id: "m-write", status: "completed",
    title: "Write /work/a.ts", kind: "edit",
  });
  assert.deepEqual(byKey("m-del", "completed"), {
    type: "tool", nativeTurnId: turn.nativeTurnId, id: "m-del", status: "completed",
    title: "delete_file", kind: "edit", summary: "Deleted file",
  });
  assert.deepEqual(byKey("m-move", "completed"), {
    type: "tool", nativeTurnId: turn.nativeTurnId, id: "m-move", status: "completed",
    title: "move_file", kind: "edit", summary: "Moved file",
  });
  assert.deepEqual(byKey("m-bash", "completed"), {
    type: "tool", nativeTurnId: turn.nativeTurnId, id: "m-bash", status: "completed",
    title: "Run echo PRIVATE_MARKER", kind: "run",
  });
  assert.deepEqual(byKey("m-grep", "completed"), {
    type: "tool", nativeTurnId: turn.nativeTurnId, id: "m-grep", status: "completed",
    title: "Search PRIVATE_MARKER", kind: "search",
  });
  assert.deepEqual(byKey("m-web-search", "completed"), {
    type: "tool", nativeTurnId: turn.nativeTurnId, id: "m-web-search", status: "completed",
    title: "PRIVATE_MARKER", kind: "web",
  });
  assert.deepEqual(byKey("m-web-fetch", "completed"), {
    type: "tool", nativeTurnId: turn.nativeTurnId, id: "m-web-fetch", status: "completed",
    title: "https://example.test/PRIVATE_MARKER", kind: "web", summary: "URL",
  });
  assert.deepEqual(byKey("m-agent", "completed"), {
    type: "tool", nativeTurnId: turn.nativeTurnId, id: "m-agent", status: "completed",
    title: "PRIVATE_MARKER", kind: "agent",
  });
  assert.deepEqual(byKey("m-mcp", "completed"), {
    type: "tool", nativeTurnId: turn.nativeTurnId, id: "m-mcp", status: "completed",
    title: "mcp__github__list_prs", kind: "other", summary: "github/list_prs",
  });
  assert.deepEqual(byKey("m-unknown", "failed"), {
    type: "tool", nativeTurnId: turn.nativeTurnId, id: "m-unknown", status: "failed",
    title: "PRIVATE_MARKER", kind: "other",
  });
  assert.deepEqual(byKey("m-fallback-only", "completed"), {
    type: "tool", nativeTurnId: turn.nativeTurnId, id: "m-fallback-only", status: "completed",
    title: "PRIVATE_MARKER", kind: "other",
  });

  const optionalJson = JSON.stringify(tools.map(({ summary, paths, progress }) => ({ summary, paths, progress })));
  assert.doesNotMatch(optionalJson, /PRIVATE_MARKER|custom_secret/);

  const pane = renderTranscript({
    worker: "muse",
    provider: "muse",
    model: "muse-wonder-1.0",
    effort: null,
    approvals: "auto",
    workdir: "/work",
    branch: null,
  }, enrichedLog, { width: 80, color: false, utf8: true });
  assert.doesNotMatch(pane, /PRIVATE_MARKER|custom_secret/);
  assert.match(pane, /Read file/);
  assert.match(pane, /Edited file/);
  assert.match(pane, /Deleted file/);
  assert.match(pane, /Moved file/);
  assert.match(pane, /Ran command/);
  assert.match(pane, /Searched/);
  assert.match(pane, /Fetched URL/);
  assert.match(pane, /Delegated/);
  assert.match(pane, /Ran github\/list_prs/);
  assert.match(pane, /Ran tool/);
});

// Unknown, not refused: the input may still land, so the host must not tell the user to resend it.
const unknown = (error: unknown) => {
  assert(error instanceof Error);
  assert(!(error instanceof SteerRefused), "expected a plain Error, got SteerRefused");
  return true;
};

test("MSP steer resolves once the ack and the steered item both arrive", { timeout: 8000 }, async (t) => {
  for (const scenario of ["steer", "steer-item-first"]) {
    const { session, start, end } = setup(t, scenario);
    await session.open();
    const turn = await start();
    await session.steer(turn.nativeTurnId, "more", "host-command-id");
    assert.deepEqual(await end, { type: "turn.ended", nativeTurnId: turn.nativeTurnId, status: "completed" });
  }
});

test("MSP steer is unknown when the ack comes with no matching item", { timeout: 8000 }, async (t) => {
  for (const scenario of ["steer-no-item", "steer-ack-then-complete", "steer-wrong-item"]) {
    const { session, start, end } = setup(t, scenario);
    await session.open();
    const turn = await start();
    await assert.rejects(session.steer(turn.nativeTurnId, "more", "host-command-id"), unknown);
    if (scenario === "steer-ack-then-complete") assert.equal((await end).status, "completed");
    else {
      await session.interrupt();
      assert.equal((await end).status, "interrupted");
    }
  }
});

test("MSP steer does not confirm a later steer with an earlier steer's anonymous item", { timeout: 8000 }, async (t) => {
  const { session, start, end } = setup(t, "steer-anon-twice");
  await session.open();
  const turn = await start();
  // An anonymous item confirms the first steer, since its id has not confirmed anything before.
  await session.steer(turn.nativeTurnId, "more", "host-command-id");
  // The first item's second edge arrives after the second ack and must not confirm the second steer.
  await assert.rejects(session.steer(turn.nativeTurnId, "more", "host-command-id"), unknown);
  await session.interrupt();
  assert.equal((await end).status, "interrupted");
});

test("MSP steer is refused when MSP says the turn already ended", { timeout: 8000 }, async (t) => {
  const { session, start, end } = setup(t, "steer-late");
  await session.open();
  const turn = await start();
  await assert.rejects(session.steer(turn.nativeTurnId, "more", "host-command-id"),
    (error) => error instanceof SteerRefused && /already finished; send again to start a new turn/.test(error.message));
  await session.interrupt();
  assert.equal((await end).status, "interrupted");
});

test("MSP steer is refused locally, with no wire call, for no turn, another turn, or finished foreground work", { timeout: 8000 }, async (t) => {
  const { session, start, end, events } = setup(t, "steer-local");
  await session.open();
  await assert.rejects(session.steer("any-turn", "more", "host-command-id"), SteerRefused);
  const turn = await start();
  await assert.rejects(session.steer("not-the-turn", "more", "host-command-id"), SteerRefused);
  // The fake sent turn/foregroundCompleted before the ack.
  await assert.rejects(session.steer(turn.nativeTurnId, "more", "host-command-id"), SteerRefused);
  // The fake asserts on any turn/steer, which would have failed the turn.
  assert.deepEqual(events.filter((e) => e.type === "turn.ended"), []);
  await session.interrupt();
  assert.equal((await end).status, "interrupted");
});
