import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { EventLog, readEvents } from "../src/host/eventlog.ts";
import { LogEvent, type HostSpec } from "../src/protocol/host.ts";
import { renderEvents, renderTranscript } from "../src/host/render.ts";
import {
  SteerRefused, type Decision, type PolicyDecision, type RequestDraft, type SessionEvent, type SessionHooks,
} from "../src/protocol/session.ts";
import { codexAccountFingerprint, createCodexSession } from "../src/providers/codex.ts";
import { classifyCodexError } from "../src/providers/codex-errors.ts";
import { JsonRpc, RpcError, RpcTimeoutError, RpcTransportError } from "../src/providers/jsonrpc.ts";
import type { Failure } from "../src/protocol/session.ts";

const command = fileURLToPath(new URL("./fake-codex.ts", import.meta.url));
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

async function waitFor<T>(read: () => T | undefined): Promise<T> {
  const end = Date.now() + 3000;
  while (Date.now() < end) {
    const result = read();
    if (result !== undefined) return result;
    await sleep(10);
  }
  throw new Error("Timed out waiting for Codex fixture");
}

function fixture(t: TestContext, options: {
  host?: Partial<HostSpec>;
  behavior?: Record<string, unknown>;
  request?: SessionHooks["request"];
  onEmit?: (event: SessionEvent) => void;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rex-codex-test-"));
  writeFileSync(join(dir, "fake.json"), JSON.stringify(options.behavior ?? {}));
  const spec: HostSpec = {
    version: 1, jobId: "codex-test", stateDir: dir, hostDir: dir, jobDir: dir,
    workdir: dir, provider: "codex", command, model: null, effort: null, approvals: "auto",
    trust: { folder: true, hooks: false, reason: "fixture" },
    configHome: dir, configDirEnv: dir, cliDecisions: false, ...options.host,
  };
  const events: SessionEvent[] = [];
  const drafts: RequestDraft[] = [];
  const policyDecisions: PolicyDecision[] = [];
  const session = createCodexSession(spec, {
    emit: (event) => {
      options.onEmit?.(event);
      events.push(event);
    },
    policyDecision: (event) => policyDecisions.push(event),
    request: async (draft, signal) => {
      drafts.push(draft);
      return options.request ? options.request(draft, signal) : { kind: "deny" };
    },
  });

  t.after(async () => {
    try {
      await session.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const wire = () => readFileSync(join(dir, "wire.jsonl"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line));
  const methods = () => wire().flatMap((frame) => frame.method ? [frame.method] : []);
  const ended = () => events.find((event) => event.type === "turn.ended");
  return { session, events, drafts, policyDecisions, spec, wire, methods, ended };
}

test("opens with the exact handshake, filtered environment and reported policy", async (t) => {
  const fake = fixture(t);
  const restore = { rexPack: process.env.REX_PACK_FIXTURE, path: process.env.PATH };
  process.env.REX_PACK_FIXTURE = "fixture";
  process.env.PATH = "/usr/bin:/bin";
  const ready = await fake.session.open().finally(() => {
    if (restore.rexPack === undefined) delete process.env.REX_PACK_FIXTURE;
    else process.env.REX_PACK_FIXTURE = restore.rexPack;
    if (restore.path === undefined) delete process.env.PATH;
    else process.env.PATH = restore.path;
  });
  assert.equal(ready.model, "resolved-model");
  assert.equal(ready.account, "pro");
  assert.equal(ready.effective.approvalPolicy, "on-request");
  assert.equal(ready.effective.approvalsReviewer, "auto_review");
  assert.match(String(ready.effective.userAgent), /0\.172\.0/);
  assert.deepEqual(fake.methods(), ["initialize", "initialized", "account/read", "thread/start"]);
  const [environment, initialize, initialized, account, thread] = fake.wire();
  assert.deepEqual(environment, {
    env: { configHome: fake.spec.configHome, rexPack: false }, cwd: realpathSync(fake.spec.workdir),
  });
  assert.deepEqual(initialize, {
    id: 1, method: "initialize",
    params: { clientInfo: { name: "rex-pack", title: "rex-pack", version },
      capabilities: { experimentalApi: true, requestAttestation: false } },
  });
  assert.deepEqual(initialized, { method: "initialized" });
  assert.deepEqual(account.params, { refreshToken: false });
  assert.deepEqual(thread.params, {
    cwd: fake.spec.workdir, approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandbox: "workspace-write",
  });
  const child = fake.events.find((event) => event.type === "spawned");
  assert.ok(child?.startedAt);
  assert.equal(child.pid, child.pgid);
  await fake.session.close();
  assert.throws(() => process.kill(-child.pgid, 0), { code: "ESRCH" });
});

test("a Codex wrapper with unknown identity reports exit only after the child exits", async (t) => {
  const f = fixture(t);
  const wrapper = join(f.spec.workdir, "unverified-codex");
  const release = join(f.spec.workdir, "exit-wrapper");
  writeFileSync(wrapper, `#!/usr/bin/env node
const { existsSync } = require("node:fs");
process.stdin.resume();
setInterval(() => { if (existsSync("exit-wrapper")) process.exit(0); }, 10);
setTimeout(() => process.exit(2), 5000).unref();
`, { mode: 0o700 });
  const emit: SessionEvent[] = [];
  const session = createCodexSession({ ...f.spec, command: wrapper }, {
    emit: (event) => emit.push(event),
    request: async () => ({ kind: "deny" }),
    policyDecision: () => {},
  });
  const kill = process.kill;
  const identity = t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    if (pid > 0 && pid !== process.pid && signal === 0) throw new Error("process identity unavailable");
    return kill(pid, signal);
  });
  try {
    await assert.rejects(session.open());
    await assert.rejects(session.close(), /Could not confirm/);
    await sleep(25);
    assert.equal(emit.some((event) => event.type === "exited"), false);
    assert(emit.some((event) => event.type === "spawn.unverified"));
    writeFileSync(release, "");
    const exited = await waitFor(() => emit.find((event) => event.type === "exited"));
    assert.equal(exited.code, 0);
  } finally {
    identity.mock.restore();
    writeFileSync(release, "");
  }
});

test("an unset Codex config override clears the inherited value", async (t) => {
  const fake = fixture(t, { host: { configDirEnv: null } });
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(fake.spec.workdir, "inherited");
  try {
    await fake.session.open();
    assert.equal(Object.hasOwn(fake.wire()[0].env, "configHome"), false);
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  }
});

test("refuses a signed-out account before thread/start", async (t) => {
  const fake = fixture(t, { behavior: { signedOut: true } });
  await assert.rejects(fake.session.open(), { class: "sign_in", code: "unauthorized" });
  assert.deepEqual(fake.methods(), ["initialize", "initialized", "account/read"]);
});

test("ask-first Codex launches request and accept the user reviewer", async (t) => {
  const fake = fixture(t, { host: { approvals: "ask" } });
  const ready = await fake.session.open();
  assert.equal(fake.wire().find((frame) => frame.method === "thread/start").params.approvalsReviewer, "user");
  assert.equal(ready.effective.approvalsReviewer, "user");
});

test("refuses a Codex thread that reports a different reviewer", async (t) => {
  const fake = fixture(t, { behavior: { thread: { approvalsReviewer: "user" } } });
  await assert.rejects(fake.session.open(), { class: "provider" });
  assert.ok(!fake.methods().includes("turn/start"));
});

test("checks every hidden catalog page and sends effort and sandbox on each turn", async (t) => {
  const fake = fixture(t, { host: { model: "hidden-alias", effort: "high" } });
  await fake.session.open();
  assert.equal(fake.session.capabilities.modelList, "authoritative");
  assert.deepEqual(fake.wire().filter((frame) => frame.method === "model/list").map((frame) => frame.params), [
    { includeHidden: true }, { includeHidden: true, cursor: "next-page" },
  ]);
  for (let n = 1; n <= 2; n++) {
    const { nativeTurnId, effective } = await fake.session.startTurn(n, "fixture prompt", String(n));
    assert.equal(nativeTurnId, `native-${n}`);
    assert.equal(effective.effort, "high");
    assert.deepEqual(effective.sandboxPolicy, {
      type: "workspaceWrite", writableRoots: [fake.spec.jobDir], networkAccess: false,
      excludeSlashTmp: false, excludeTmpdirEnvVar: false,
    });
    assert.deepEqual(fake.wire().findLast((frame) => frame.method === "turn/start").params, {
      threadId: "fixture-thread", input: [{ type: "text", text: "fixture prompt", text_elements: [] }],
      clientUserMessageId: String(n), ...effective,
    });
    await fake.session.interrupt();
    await waitFor(() => fake.events.find((event) => event.type === "turn.ended" && event.nativeTurnId === nativeTurnId));
    assert.deepEqual(fake.wire().findLast((frame) => frame.method === "turn/interrupt").params,
      { threadId: "fixture-thread", turnId: nativeTurnId });
  }
});

test("authoritative model miss and effort-only miss fail before a turn", async (t) => {
  for (const host of [{ model: "unknown" }, { effort: "low" }]) {
    const fake = fixture(t, { host });
    await assert.rejects(fake.session.open(), { class: "model_unavailable", retryable: false });
    assert.equal(fake.methods().filter((method) => method === "model/list").length, 2);
    assert.ok(!fake.methods().includes("turn/start"));
  }
});

test("advisory model and effort misses warn and allow a turn", async (t) => {
  const fake = fixture(t, {
    host: { model: "unknown", effort: "fixture-effort" }, behavior: { thread: { modelProvider: "custom" } },
  });
  const ready = await fake.session.open();
  assert.equal(fake.session.capabilities.modelList, "advisory");
  assert.equal(fake.events.filter((event) => event.type === "notice").length, 2);
  assert.equal((ready.effective.warnings as string[]).length, 2);
  const turn = await fake.session.startTurn(1, "fixture", "one");
  assert.equal(turn.effective.effort, "fixture-effort");
  assert.equal(fake.wire().find((frame) => frame.method === "thread/start").params.model, "unknown");
});

for (const mode of ["approve", "deny", "cancel"] as const) {
  test(`maps every approval, question, elicitation and unsupported request (${mode})`, async (t) => {
    const decide = async (draft: RequestDraft): Promise<Decision> => {
      if (mode === "approve" && draft.kind === "question") {
        return { kind: "answer", answers: { plain: "one", secret: "fixture-only", extra: "ignored" } };
      }
      return mode === "deny" ? { kind: "deny", message: "fixture reason" } : { kind: mode };
    };
    const fake = fixture(t, { behavior: { scenario: "requests" }, request: decide });
    await fake.session.open();
    await fake.session.startTurn(1, "fixture", "one");
    const replies = await waitFor(() => {
      const frames = fake.wire().filter((frame) => !frame.method && ("result" in frame || "error" in frame));
      return frames.length === 12 ? new Map(frames.map((frame) => [frame.id, frame])) : undefined;
    });

    const approval = { decision: { approve: "accept", deny: "decline", cancel: "cancel" }[mode] };
    assert.deepEqual(replies.get(21).result, approval);
    assert.deepEqual(replies.get("22").result, approval);
    assert.deepEqual(replies.get(23).result, {
      scope: "turn", permissions: mode === "approve" ? {
        network: { enabled: true }, fileSystem: { read: null, write: ["/fixture/extra"], entries: [] },
      } : {},
    });
    assert.deepEqual(replies.get(24).result, {
      answers: mode === "approve" ? { plain: { answers: ["one"] }, secret: { answers: ["fixture-only"] } } : {},
    });
    const legacy = { decision: { approve: "approved", deny: { denied: { rejection: "fixture reason" } }, cancel: "abort" }[mode] };
    assert.deepEqual(replies.get(25).result, legacy);
    assert.deepEqual(replies.get(26).result, legacy);
    assert.deepEqual(replies.get(27).result, { action: "decline", content: null, _meta: null });
    for (const id of [28, 29, 30, 31]) assert.equal(replies.get(id).error.code, -32601);
    assert.deepEqual(replies.get(32).result, {
      action: { approve: "accept", deny: "decline", cancel: "cancel" }[mode],
      content: mode === "approve" ? {} : null, _meta: null,
    });
    const appRequest = fake.drafts.find((draft) => draft.nativeId === "32");
    assert.equal(appRequest?.kind, "permission");
    assert.equal(appRequest.scope, "call");
    assert.match(appRequest.title, /Calculator/);
    assert.match(appRequest.reason ?? "", /com\.apple\.calculator/);
    assert.match(appRequest.reason ?? "", /get_app_state/);
    assert.equal(fake.drafts.length, 7);
    assert.deepEqual(fake.drafts.find((draft) => draft.nativeId === '"22"')?.paths, ["/fixture/patch.txt"]);
    assert.deepEqual(fake.drafts.find((draft) => draft.nativeId === "26")?.paths, ["/fixture/legacy.txt"]);
    assert.match(fake.drafts.find((draft) => draft.kind === "permission")?.title ?? "", /rest of this turn.*\/fixture\/extra/);
    const question = fake.drafts.find((draft) => draft.kind === "question");
    assert.equal(question?.blocking, false);
    assert.deepEqual(question?.questions, [
      { id: "plain", text: "What label?", secret: false, options: ["first"] },
      { id: "secret", text: "What code?", secret: true },
    ]);
    assert.match(JSON.stringify(fake.events), /elicitation declined by policy/);
    assert.deepEqual(fake.policyDecisions, [{
      outcome: "deny", method: "mcpServer/elicitation/request", nativeId: "27", nativeTurnId: null,
    }]);
    assert.doesNotMatch(JSON.stringify([fake.events, fake.drafts]), /fixture-only/);
  });
}

test("provider withdrawal aborts the exact request and suppresses a late reply", async (t) => {
  let aborted = false;
  const fake = fixture(t, {
    behavior: { scenario: "withdraw" },
    request: async (_draft, signal) => new Promise((resolve) => signal.addEventListener("abort", () => {
      aborted = true;
      resolve({ kind: "approve" });
    })),
  });
  await fake.session.open();
  await fake.session.startTurn(1, "fixture", "one");
  await waitFor(() => fake.events.find((event) => event.type === "request.withdrawn" && event.nativeId === "41"));
  assert.equal(aborted, true);
  await fake.session.interrupt();
  await waitFor(fake.ended);
  assert.ok(!fake.wire().some((frame) => frame.id === 41 && "result" in frame));
});

test("routes native app consent only for the current thread and an empty approval form", async (t) => {
  const method = "mcpServer/elicitation/request";
  const params = {
    threadId: "fixture-thread", turnId: null, serverName: "node_repl", mode: "form",
    message: "Allow Computer Use to use Calculator?",
    requestedSchema: { type: "object", properties: {} },
    _meta: { connector_id: "computer-use", codex_approval_kind: "mcp_tool_call",
      tool_name: "click", tool_params: { app: "com.apple.calculator" } },
  };
  const variants = [
    {}, { threadId: "other-thread" }, { turnId: "old-turn" }, { serverName: "another-server" },
    { mode: "url" }, { requestedSchema: { type: "object", properties: { password: { type: "string" } } } },
    { _meta: { ...params._meta, tool_params: {} } },
  ];
  const requests = variants.map((changes, i) => ({ id: 40 + i, method, params: { ...params, ...changes } }));
  const fake = fixture(t, { behavior: { scenario: "requests", requests }, request: async () => ({ kind: "approve" }) });
  await fake.session.open();
  await fake.session.startTurn(1, "fixture", "one");
  const replies = await waitFor(() => {
    const frames = fake.wire().filter((frame) => !frame.method && frame.result?.action);
    return frames.length === requests.length ? new Map(frames.map((frame) => [frame.id, frame.result.action])) : undefined;
  });
  assert.deepEqual(requests.map(({ id }) => replies.get(id)), ["accept", "cancel", "cancel", "decline", "decline", "decline", "decline"]);
  assert.deepEqual(fake.drafts.map(({ nativeId, nativeTurnId }) => [nativeId, nativeTurnId]), [["40", "native-1"]]);
});

test("binds early reroute, transcript and terminal events to the returned ID only", async (t) => {
  const fake = fixture(t, { behavior: { scenario: "immediate" } });
  await fake.session.open();
  const { nativeTurnId } = await fake.session.startTurn(1, "fixture", "one");
  assert.equal(nativeTurnId, "native-1");
  assert.equal(fake.ended(), undefined);
  await waitFor(fake.ended);
  assert.deepEqual(fake.events.filter((event) => "nativeTurnId" in event), [
    { type: "model", nativeTurnId, model: "routed-model" },
    { type: "text.delta", nativeTurnId, text: "a" },
    { type: "message", nativeTurnId, text: "abc" },
    { type: "turn.ended", nativeTurnId, status: "completed" },
  ]);
  const next = await fake.session.startTurn(2, "fixture follow-up", "two");
  await waitFor(() => fake.events.find((event) => event.type === "turn.ended" && event.nativeTurnId === next.nativeTurnId));
  assert.deepEqual(fake.events.filter((event) => event.type === "model").at(-1),
    { type: "model", nativeTurnId: next.nativeTurnId, model: "resolved-model" });
});

test("interrupt waits for the native ID when turn/start is still pending", async (t) => {
  const fake = fixture(t);
  await fake.session.open();
  const start = fake.session.startTurn(1, "fixture", "one");
  await fake.session.interrupt();
  assert.deepEqual(await waitFor(fake.ended), {
    type: "turn.ended", nativeTurnId: (await start).nativeTurnId, status: "interrupted",
  });
});

test("usage limit enriches the terminal failure with the exhausted window reset", async (t) => {
  const fake = fixture(t, { behavior: { scenario: "usage-limit" } });
  await fake.session.open();
  await fake.session.startTurn(1, "fixture", "one");
  assert.deepEqual(await waitFor(fake.ended), {
    type: "turn.ended", nativeTurnId: "native-1", status: "failed",
    failure: { class: "usage_limit", message: "fixture quota reached", code: "usageLimitExceeded",
      retryable: true, resetAt: "2100-01-01T00:00:00.000Z" },
  });
});

test("a mid-turn exit delivers the host's transport-failure event", async (t) => {
  const fake = fixture(t, { behavior: { scenario: "exit" } });
  await fake.session.open();
  const { nativeTurnId } = await fake.session.startTurn(1, "fixture", "one");
  assert.equal(nativeTurnId, "native-1");
  assert.deepEqual(await waitFor(() => fake.events.find((event) => event.type === "exited")), {
    type: "exited", code: 19, signal: null, stderrTail: "fixture exit\n",
  });
  assert.equal(fake.ended(), undefined);
  await assert.rejects(fake.session.startTurn(2, "fixture", "two"), { class: "transport" });
});

test("bad frame, missing binary and RPC rejection have typed failures", async (t) => {
  const missing = fixture(t, { host: { command: join(tmpdir(), "rex-pack-nonexistent-codex") } });
  await assert.rejects(missing.session.open(), { class: "not_installed" });
  for (const [scenario, kind] of [["bad-frame", "transport"], ["startup-error", "model_unavailable"]]) {
    const fake = fixture(t, { behavior: { scenario } });
    await fake.session.open();
    await assert.rejects(fake.session.startTurn(1, "fixture", "one"), { class: kind });
  }
});

test("maps all named Codex error variants and HTTP/stream status forms", () => {
  for (const [info, expected] of [
    ["unauthorized", "sign_in"], ["usageLimitExceeded", "usage_limit"], ["rateLimitExceeded", "usage_limit"],
    ["apiKeySpendLimitExceeded", "usage_limit"], ["projectSpendLimitExceeded", "usage_limit"],
    ["organizationSpendLimitExceeded", "usage_limit"], ["workspaceSpendLimitExceeded", "usage_limit"],
    ["sessionBudgetExceeded", "usage_limit"], ["modelNotFound", "model_unavailable"], ["serverOverloaded", "overloaded"],
    ...["contextWindowExceeded", "flexUnavailable", "policyCapacityUnavailable", "inferenceHookDenied", "cyberPolicy",
      "bioPolicy", "misalignmentPolicyViolation", "tooManyDenials", "internalServerError", "badRequest",
      "threadRollbackFailed", "sandboxError", "other", "unknownFutureCode"].map((code) => [code, "provider"]),
    [{ activeTurnNotSteerable: {} }, "provider"], [{ unknownFutureObject: {} }, "provider"],
    ...["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected",
      "responseTooManyFailedAttempts"].flatMap((code) => [
      [{ [code]: { httpStatusCode: null } }, "transport"],
      [{ [code]: { httpStatusCode: 429 } }, "usage_limit"],
      [{ [code]: { httpStatusCode: 502 } }, "provider"],
    ]),
  ]) {
    assert.equal(classifyCodexError({ codexErrorInfo: info, message: "fixture" }).class, expected, JSON.stringify(info));
  }
  assert.equal(classifyCodexError(new RpcError(-32000, "quota", { httpStatusCode: 429 })).class, "usage_limit");
  assert.equal(classifyCodexError(new RpcTransportError("timeout")).class, "transport");
});

test("RPC rejects all pending requests on disconnect and times out a missing response", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const rpc = new JsonRpc(input, output, {
    notification: () => {}, request: () => {},
    fault: (error) => assert.match(error.message, /closed stdout/),
  });
  await assert.rejects(rpc.call("timeout", {}, 5), /request timed out/);
  const a = rpc.call("first");
  const b = rpc.call("second");
  const rejected = Promise.all([assert.rejects(a, /closed stdout/), assert.rejects(b, /closed stdout/)]);
  input.end();
  await rejected;
});

test("closing after app-server exit does not signal a recycled group", async (t) => {
  const fake = fixture(t, { behavior: { scenario: "exit" } });
  await fake.session.open();
  await fake.session.startTurn(1, "fixture", "one");
  await waitFor(() => fake.events.find((event) => event.type === "exited"));
  const signals: unknown[][] = [];
  const kill = process.kill;
  process.kill = (pid, signal) => {
    signals.push([pid, signal]);
    throw Object.assign(new Error("fixture group is gone"), { code: "ESRCH" });
  };
  try {
    await fake.session.close();
  } finally {
    process.kill = kill;
  }
  assert.ok(signals.every(([, signal]) => signal === 0), JSON.stringify(signals));
});

test("stdout EOF from a live app-server settles the host and retains complete frames", async (t) => {
  const fake = fixture(t, { behavior: { scenario: "stdout-eof" } });
  await fake.session.open();
  await fake.session.startTurn(1, "fixture", "one");
  await waitFor(() => fake.events.find((event) => event.type === "exited"));
  assert.ok(fake.events.some((event) => event.type === "text.delta" && event.text === "final complete frame"));
  assert.ok(fake.events.some((event) => event.type === "notice" && /closed stdout/.test(event.text)));
  await assert.rejects(fake.session.startTurn(2, "fixture", "two"), { class: "transport" });
});

test("declines commands without a one-time accept before requesting approval", async (t) => {
  const fake = fixture(t, { behavior: { scenario: "no-accept" }, request: async () => ({ kind: "approve" }) });
  await fake.session.open();
  await fake.session.startTurn(1, "fixture", "one");
  assert.deepEqual(await waitFor(() => fake.wire().find((frame) => frame.id === 51 && "result" in frame)),
    { id: 51, result: { decision: "decline" } });
  assert.deepEqual(fake.drafts, []);
  assert.deepEqual(fake.policyDecisions, [{
    outcome: "deny", method: "item/commandExecution/requestApproval", nativeId: "51", nativeTurnId: "native-1",
  }]);
  assert.ok(fake.events.some((event) => event.type === "notice" && /one-time/.test(event.text)));
});

test("enriches Codex tool events with allowlisted metadata while preserving titles, cadence and approvals", async (t) => {
  const fake = fixture(t, {
    behavior: { scenario: "tools" },
    request: async () => ({ kind: "approve" }),
  });
  await fake.session.open();
  const { nativeTurnId } = await fake.session.startTurn(1, "fixture tools", "tools-1");
  const ending = await waitFor(fake.ended);
  assert.deepEqual(ending, { type: "turn.ended", nativeTurnId, status: "completed" });
  assert.equal(fake.events.some((event) => event.type === "notice"), false);

  const tools = fake.events.filter((event): event is Extract<SessionEvent, { type: "tool" }> => event.type === "tool");
  const byKey = (id: string, status: "started" | "completed" | "failed") =>
    tools.find((event) => event.id === id && event.status === status);

  // Every emitted tool event must conform to LogEvent.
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

  // Ignored item families (webSearch, imageView) stay absent.
  assert.equal(tools.some((event) => event.id === "ignored-web" || event.id === "ignored-img"), false);

  // commandExecution: read, search, listFiles, test, run, partial cargo test, malformed
  assert.deepEqual(byKey("cmd-read", "started"), {
    type: "tool", nativeTurnId, id: "cmd-read", status: "started",
    title: "cat src/host/session.ts",
    kind: "read", summary: "src/host/session.ts", paths: ["src/host/session.ts"],
  });
  assert.deepEqual(byKey("cmd-read", "completed"), {
    type: "tool", nativeTurnId, id: "cmd-read", status: "completed",
    title: "cat src/host/session.ts",
    kind: "read", summary: "src/host/session.ts", paths: ["src/host/session.ts"],
    exitCode: 0, durationMs: 14,
  });

  assert.deepEqual(byKey("cmd-search", "completed"), {
    type: "tool", nativeTurnId, id: "cmd-search", status: "completed",
    title: "rg PRIVATE_MARKER src/host",
    kind: "search", summary: "in src/host", paths: ["src/host"],
    exitCode: 0, durationMs: 22,
  });

  // Confirmed rg/grep search exit 1 sets noMatches while preserving provider status, title, and exitCode (R11).
  assert.deepEqual(byKey("cmd-search-empty", "failed"), {
    type: "tool", nativeTurnId, id: "cmd-search-empty", status: "failed",
    title: "rg PRIVATE_MARKER src/host",
    kind: "search", summary: "in src/host", paths: ["src/host"],
    exitCode: 1, durationMs: 18, noMatches: true,
  });
  // Search exit 2 (error) and non-rg/grep searches do not set noMatches.
  assert.deepEqual(byKey("cmd-search-err", "failed"), {
    type: "tool", nativeTurnId, id: "cmd-search-err", status: "failed",
    title: "rg '[' src/host",
    kind: "search", summary: "in src/host", paths: ["src/host"],
    exitCode: 2, durationMs: 9,
  });
  assert.deepEqual(byKey("cmd-search-find", "failed"), {
    type: "tool", nativeTurnId, id: "cmd-search-find", status: "failed",
    title: "find src/host -name missing",
    kind: "search", summary: "in src/host", paths: ["src/host"],
    exitCode: 1, durationMs: 9,
  });

  assert.deepEqual(byKey("cmd-list", "completed"), {
    type: "tool", nativeTurnId, id: "cmd-list", status: "completed",
    title: "ls src/providers",
    kind: "search", summary: "files in src/providers", paths: ["src/providers"],
    exitCode: 0, durationMs: 5,
  });
  // Listing a missing directory exits 1 and must NOT set noMatches (R11).
  assert.deepEqual(byKey("cmd-list-fail", "failed"), {
    type: "tool", nativeTurnId, id: "cmd-list-fail", status: "failed",
    title: "ls /missing-dir",
    kind: "search", summary: "files in /missing-dir", paths: ["/missing-dir"],
    exitCode: 1, durationMs: 7,
  });

  assert.deepEqual(byKey("cmd-test", "completed"), {
    type: "tool", nativeTurnId, id: "cmd-test", status: "completed",
    title: "npm test -- --token PRIVATE_MARKER",
    kind: "test", summary: "npm test",
    exitCode: 1, durationMs: 1250,
    tests: { passed: 4, failed: 1, skipped: 0, total: 5 },
  });

  assert.deepEqual(byKey("cmd-run", "completed"), {
    type: "tool", nativeTurnId, id: "cmd-run", status: "completed",
    title: "git status --short",
    kind: "run", summary: "git status",
    exitCode: 0, durationMs: 31,
  });

  // Mixed search + unknown action must keep legacy title and never disclose unknown.path.
  assert.deepEqual(byKey("cmd-mixed-search", "started"), {
    type: "tool", nativeTurnId, id: "cmd-mixed-search", status: "started",
    title: "rg needle && helper FIELD_MARKER",
    kind: "search",
  });
  assert.deepEqual(byKey("cmd-mixed-search", "completed"), {
    type: "tool", nativeTurnId, id: "cmd-mixed-search", status: "completed",
    title: "rg needle && helper FIELD_MARKER",
    kind: "search",
    exitCode: 0, durationMs: 17,
  });
  // Mixed search + other command exiting 1 must NOT set noMatches (R11).
  assert.deepEqual(byKey("cmd-mixed-search-fail", "failed"), {
    type: "tool", nativeTurnId, id: "cmd-mixed-search-fail", status: "failed",
    title: "rg needle && helper FIELD_MARKER",
    kind: "search",
    exitCode: 1, durationMs: 11,
  });

  // Partial two-suite cargo test omits tests even when output contains nested `Tests: 2 passed`.
  assert.deepEqual(byKey("cmd-cargo", "completed"), {
    type: "tool", nativeTurnId, id: "cmd-cargo", status: "completed",
    title: "cargo test --workspace",
    kind: "test", summary: "cargo test",
    exitCode: 0, durationMs: 4100,
  });

  // fileChange: move_path preserved for approval, hunk +++/--- lines counted on completed, omitted otherwise.
  assert.deepEqual(fake.drafts.find((draft) => draft.nativeId === "61")?.paths, [
    "/fixture/a.ts", "/fixture/a-moved.ts", "/fixture/b.ts",
  ]);
  assert.deepEqual(byKey("fc-ok", "started"), {
    type: "tool", nativeTurnId, id: "fc-ok", status: "started",
    title: "Change files: /fixture/a.ts, /fixture/a-moved.ts, /fixture/b.ts",
    kind: "edit", summary: "/fixture/a.ts (+1 file)", paths: ["/fixture/a.ts", "/fixture/b.ts"],
  });
  assert.deepEqual(byKey("fc-ok", "completed"), {
    type: "tool", nativeTurnId, id: "fc-ok", status: "completed",
    title: "Change files: /fixture/a.ts, /fixture/a-moved.ts, /fixture/b.ts",
    kind: "edit", summary: "/fixture/a.ts (+1 file)", paths: ["/fixture/a.ts", "/fixture/b.ts"],
    lines: { added: 4, removed: 2 },
  });
  assert.deepEqual(byKey("fc-failed", "failed"), {
    type: "tool", nativeTurnId, id: "fc-failed", status: "failed",
    title: "Change files: /fixture/fail.ts",
    kind: "edit", summary: "/fixture/fail.ts", paths: ["/fixture/fail.ts"],
  });
  assert.deepEqual(byKey("fc-declined", "failed"), {
    type: "tool", nativeTurnId, id: "fc-declined", status: "failed",
    title: "Change files: /fixture/dec.ts",
    kind: "edit", summary: "/fixture/dec.ts", paths: ["/fixture/dec.ts"],
  });
  assert.deepEqual(byKey("fc-missing-diff", "completed"), {
    type: "tool", nativeTurnId, id: "fc-missing-diff", status: "completed",
    title: "Change files: /fixture/c.ts, /fixture/d.ts",
    kind: "edit", summary: "/fixture/c.ts (+1 file)", paths: ["/fixture/c.ts", "/fixture/d.ts"],
  });
  assert.deepEqual(byKey("fc-bad-diff", "completed"), {
    type: "tool", nativeTurnId, id: "fc-bad-diff", status: "completed",
    title: "Change files: /fixture/e.ts",
    kind: "edit", summary: "/fixture/e.ts", paths: ["/fixture/e.ts"],
  });

  // mcpToolCall, dynamicToolCall, collabAgentToolCall, malformed optional metrics.
  assert.deepEqual(byKey("mcp-1", "completed"), {
    type: "tool", nativeTurnId, id: "mcp-1", status: "completed",
    title: "github/list_prs",
    kind: "other", summary: "github/list_prs", durationMs: 88,
  });
  assert.deepEqual(byKey("dyn-1", "completed"), {
    type: "tool", nativeTurnId, id: "dyn-1", status: "completed",
    title: "custom_dyn",
    kind: "other", durationMs: 19,
  });
  assert.deepEqual(byKey("collab-1", "completed"), {
    type: "tool", nativeTurnId, id: "collab-1", status: "completed",
    title: "spawn_agent",
    kind: "agent",
  });
  assert.deepEqual(byKey("cmd-malformed", "completed"), {
    type: "tool", nativeTurnId, id: "cmd-malformed", status: "completed",
    title: "unknown-tool --flag PRIVATE_MARKER",
    kind: "run",
  });

  // Sentinel must never appear in any new optional fields (summary, paths, progress) or rendered pane.
  const optionalFieldsJson = JSON.stringify(tools.map(({ summary, paths, progress }) => ({
    summary, paths, progress,
  })));
  assert.doesNotMatch(optionalFieldsJson, /PRIVATE_MARKER|FIELD_MARKER|secret-model/);

  const header = {
    worker: "codex",
    provider: "codex",
    model: "resolved-model",
    effort: null,
    approvals: "auto" as const,
    workdir: fake.spec.workdir,
    branch: null,
  };
  const mixedPane = renderTranscript(
    header,
    enrichedLog.filter((event) => event.type === "tool" && event.id === "cmd-mixed-search"),
    { width: 80, color: false, utf8: true },
  );
  assert.match(mixedPane, /Searched/);
  assert.doesNotMatch(mixedPane, /Searched in|FIELD_MARKER/);

  const pane = renderTranscript(header, enrichedLog, { width: 80, color: false, utf8: true });
  assert.doesNotMatch(pane, /PRIVATE_MARKER|FIELD_MARKER|secret-model/);
});

test("out-of-range optional metrics are omitted without closing the Codex session", async (t) => {
  const logDir = mkdtempSync(join(tmpdir(), "rex-codex-log-"));
  t.after(() => rmSync(logDir, { recursive: true, force: true }));
  const eventLog = new EventLog(logDir);
  const fake = fixture(t, {
    behavior: { scenario: "overflow-metrics" },
    onEmit: (event) => {
      if (event.type === "tool" || event.type === "message" || event.type === "model") {
        eventLog.append(event);
      }
    },
  });

  await fake.session.open();
  const { nativeTurnId } = await fake.session.startTurn(1, "overflow test", "overflow-1");
  const ending = await waitFor(fake.ended);
  assert.deepEqual(ending, { type: "turn.ended", nativeTurnId, status: "completed" });
  assert.equal(fake.events.some((event) => event.type === "notice"), false);
  assert.equal(fake.events.some((event) => event.type === "exited"), false);

  const logged = readEvents(logDir).filter(
    (event): event is Extract<LogEvent, { type: "tool" }> => event.type === "tool",
  );
  const done = (id: string) => logged.find((event) => event.id === id && event.status === "completed");

  const overflowJest = done("cmd-overflow-jest");
  assert.ok(overflowJest);
  assert.equal(overflowJest.kind, "test");
  assert.equal(overflowJest.summary, "jest");
  assert.equal(overflowJest.tests, undefined);
  assert.equal(overflowJest.exitCode, undefined);
  assert.equal(overflowJest.durationMs, undefined);

  const overflowBare = done("cmd-overflow-bare");
  assert.ok(overflowBare);
  assert.equal(overflowBare.kind, "test");
  assert.equal(overflowBare.summary, "npm test");
  assert.equal(overflowBare.tests, undefined);
  assert.equal(overflowBare.exitCode, 0);
  assert.equal(overflowBare.durationMs, 20);

  // The next event after out-of-range optional metrics must still arrive and log cleanly.
  const nextTool = done("cmd-after");
  assert.ok(nextTool);
  assert.equal(nextTool.kind, "run");
  assert.equal(nextTool.summary, "git status");
  assert.equal(nextTool.exitCode, 0);
  assert.equal(nextTool.durationMs, 12);
});

const settings = (serviceTier: string | null, threadId = "fixture-thread") => ({ threadId, threadSettings: { serviceTier } });
const startParams = (fake: ReturnType<typeof fixture>) =>
  fake.wire().find((frame) => frame.method === "thread/start").params;

test("a launch without speed sends no serviceTier, skips model/list and keeps terminal shapes", async (t) => {
  for (const host of [{}, { speed: undefined }]) {
    const fake = fixture(t, { host, behavior: { scenario: "settings-mid-turn" } });
    const ready = await fake.session.open();
    assert.equal(Object.hasOwn(startParams(fake), "serviceTier"), false);
    assert.equal(Object.hasOwn(ready, "speed"), false);
    assert.equal(Object.hasOwn(ready.effective, "serviceTier"), false);
    assert.equal(fake.methods().includes("model/list"), false);
    const { nativeTurnId } = await fake.session.startTurn(1, "p", "1");
    assert.deepEqual(await waitFor(fake.ended), { type: "turn.ended", nativeTurnId, status: "completed" });
    assert.equal(Object.hasOwn(fake.wire().findLast((frame) => frame.method === "turn/start").params, "serviceTier"), false);
  }
});

test("priority echoed as priority is confirmed on open and turn end", async (t) => {
  const fake = fixture(t, { host: { speed: "priority" }, behavior: { thread: { serviceTier: "priority" } } });
  const ready = await fake.session.open();
  assert.equal(startParams(fake).serviceTier, "priority");
  assert.equal(ready.speed, "priority");
  assert.equal(ready.effective.serviceTier, "priority");
  assert.equal(fake.methods().includes("model/list"), false);
  const { nativeTurnId } = await fake.session.startTurn(1, "p", "1");
  await fake.session.interrupt();
  const ending = await waitFor(fake.ended);
  assert.deepEqual(ending, { type: "turn.ended", nativeTurnId, status: "interrupted", speed: "priority" });
  assert.equal(Object.hasOwn(fake.wire().findLast((frame) => frame.method === "turn/start").params, "serviceTier"), false);
});

test("the legacy fast alias is accepted when Codex applies priority", async (t) => {
  const fake = fixture(t, { host: { speed: "fast" }, behavior: { thread: { serviceTier: "priority" } } });
  const ready = await fake.session.open();
  assert.equal(startParams(fake).serviceTier, "fast");
  assert.equal(ready.speed, "priority");
});

test("an exact echo of a tier missing from the catalog is not vetoed", async (t) => {
  const fake = fixture(t, {
    host: { speed: "flex", model: "hidden-alias" }, behavior: { thread: { serviceTier: "flex" } },
  });
  const ready = await fake.session.open();
  assert.equal(ready.speed, "flex");
  const { nativeTurnId } = await fake.session.startTurn(1, "p", "1");
  await fake.session.interrupt();
  assert.deepEqual(await waitFor(fake.ended), { type: "turn.ended", nativeTurnId, status: "interrupted", speed: "flex" });
});

test("a null or absent echo fails before any turn and names the offered tiers", async (t) => {
  const models = [{
    id: "resolved-model", model: "resolved-model", supportedReasoningEfforts: [],
    serviceTiers: [{ id: "priority" }], additionalSpeedTiers: ["flex"],
  }];
  for (const thread of [{ serviceTier: null }, {}]) {
    const fake = fixture(t, { host: { speed: "ultrafast" }, behavior: { thread, models } });
    await assert.rejects(fake.session.open(), (error: { class: string; code: string; message: string }) => {
      assert.equal(error.class, "model_unavailable");
      assert.equal(error.code, "speed_unavailable");
      assert.match(error.message, /ultrafast.*resolved-model.*none.*offers: priority, flex/);
      return true;
    });
    assert.equal(fake.methods().includes("turn/start"), false);
  }
});

test("a catalog failure does not hide the speed error", async (t) => {
  const fake = fixture(t, { host: { speed: "ultrafast" }, behavior: { models: [{ bad: true }] } });
  await assert.rejects(fake.session.open(), { class: "model_unavailable", code: "speed_unavailable" });
});

test("a mismatched non-null echo fails before any turn", async (t) => {
  const fake = fixture(t, { host: { speed: "priority" }, behavior: { thread: { serviceTier: "default" } } });
  await assert.rejects(fake.session.open(), (error: { code: string; message: string }) => {
    assert.equal(error.code, "speed_unavailable");
    assert.match(error.message, /priority.*applied: default/);
    return true;
  });
  assert.equal(fake.methods().includes("turn/start"), false);
});

test("a startup settings notification in the thread/start chunk is reconciled before readiness", async (t) => {
  const ok = fixture(t, {
    host: { speed: "priority" },
    behavior: { thread: { serviceTier: null }, startupSettings: [settings("priority", "other-thread"), settings("priority")] },
  });
  assert.equal((await ok.session.open()).speed, "priority");
  const wrong = fixture(t, {
    host: { speed: "priority" },
    behavior: { thread: { serviceTier: "priority" }, startupSettings: [settings("default")] },
  });
  await assert.rejects(wrong.session.open(), { code: "speed_unavailable" });
  const ignored = fixture(t, {
    host: { speed: "priority" },
    behavior: { thread: { serviceTier: "priority" }, startupSettings: [settings(null, "other-thread")] },
  });
  assert.equal((await ignored.session.open()).speed, "priority");
});

test("settings for another thread never change the applied speed", async (t) => {
  const fake = fixture(t, {
    host: { speed: "priority" },
    behavior: { thread: { serviceTier: "priority" }, scenario: "settings-mid-turn", settings: [settings(null, "other-thread")] },
  });
  await fake.session.open();
  const { nativeTurnId } = await fake.session.startTurn(1, "p", "1");
  assert.deepEqual(await waitFor(fake.ended), { type: "turn.ended", nativeTurnId, status: "completed", speed: "priority" });
});

test("a tier cleared or downgraded between turns refuses the follow-up before the prompt", async (t) => {
  const fake = fixture(t, {
    host: { speed: "priority" },
    behavior: { thread: { serviceTier: "priority" }, scenario: "settings-after-turn", settings: [settings("default")] },
  });
  await fake.session.open();
  const { nativeTurnId } = await fake.session.startTurn(1, "p", "1");
  assert.deepEqual(await waitFor(fake.ended), { type: "turn.ended", nativeTurnId, status: "completed", speed: "priority" });
  await sleep(50);
  await assert.rejects(fake.session.startTurn(2, "p", "2"), { class: "model_unavailable", code: "speed_unavailable" });
  assert.equal(fake.methods().filter((method) => method === "turn/start").length, 1);
});

test("a mid-turn clear or downgrade lets the active turn finish at its start tier and refuses the next turn", async (t) => {
  for (const tier of [null, "default"]) {
    const fake = fixture(t, {
      host: { speed: "priority" },
      behavior: { thread: { serviceTier: "priority" }, scenario: "settings-mid-turn", settings: [settings(tier)] },
    });
    await fake.session.open();
    const { nativeTurnId } = await fake.session.startTurn(1, "p", "1");
    assert.deepEqual(await waitFor(fake.ended), { type: "turn.ended", nativeTurnId, status: "completed", speed: "priority" });
    await assert.rejects(fake.session.startTurn(2, "p", "2"), { class: "model_unavailable", code: "speed_unavailable" });
    assert.equal(fake.methods().filter((method) => method === "turn/start").length, 1);
  }
});

// A copy of the fake that sends behavior.modelListSettings just before it answers model/list.
function delayedSettingsCommand(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rex-codex-fake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = new URL("./", import.meta.url).href;
  const source = readFileSync(command, "utf8")
    .replaceAll('new URL("./fixtures/', `new URL("${base}fixtures/`)
    .replace("    case \"model/list\":\n", "    case \"model/list\":\n      write(...(spec.modelListSettings ?? []).map((s: unknown) => notify(\"thread/settings/updated\", s)));\n");
  assert.notEqual(source, readFileSync(command, "utf8"));
  const file = join(dir, "fake-codex.ts");
  writeFileSync(file, source);
  chmodSync(file, 0o755);
  return file;
}

test("a settings change to default during model/list fails open() before readiness", async (t) => {
  const models = [{
    id: "resolved-model", model: "resolved-model", supportedReasoningEfforts: [{ reasoningEffort: "high" }],
    serviceTiers: [{ id: "priority" }],
  }];
  const fake = fixture(t, {
    host: { speed: "priority", effort: "high", command: delayedSettingsCommand(t) },
    behavior: { thread: { serviceTier: "priority" }, models, modelListSettings: [settings("default")] },
  });
  await assert.rejects(fake.session.open(), (error: { code: string; message: string }) => {
    assert.equal(error.code, "speed_unavailable");
    assert.match(error.message, /priority.*applied: default/);
    return true;
  });
  assert.equal(fake.methods().includes("turn/start"), false);
});

test("a settings change to priority during the diagnostic model/list does not contradict the error", async (t) => {
  const models = [{
    id: "resolved-model", model: "resolved-model", supportedReasoningEfforts: [],
    serviceTiers: [{ id: "priority" }],
  }];
  const fake = fixture(t, {
    host: { speed: "priority", command: delayedSettingsCommand(t) },
    behavior: { thread: { serviceTier: "default" }, models, modelListSettings: [settings("priority")] },
  });
  await assert.rejects(fake.session.open(), (error: { code: string; message: string }) => {
    assert.equal(error.code, "speed_unavailable");
    assert.match(error.message, /applied: default/);
    assert.doesNotMatch(error.message, /applied: priority/);
    return true;
  });
  assert.equal(fake.methods().includes("turn/start"), false);
});

test("a config.toml tier is reported when no speed was requested", async (t) => {
  const fake = fixture(t, { behavior: { thread: { serviceTier: "flex" }, scenario: "settings-mid-turn" } });
  const ready = await fake.session.open();
  assert.equal(ready.speed, "flex");
  assert.equal(ready.effective.serviceTier, "flex");
  assert.equal(Object.hasOwn(startParams(fake), "serviceTier"), false);
  const { nativeTurnId } = await fake.session.startTurn(1, "p", "1");
  assert.deepEqual(await waitFor(fake.ended), { type: "turn.ended", nativeTurnId, status: "completed", speed: "flex" });
});

const steerParams = (text: string, turn = "native-1") => ({
  threadId: "fixture-thread", expectedTurnId: turn, input: [{ type: "text", text, text_elements: [] }],
});
const steerCalls = (wire: { method?: string }[]) => wire.filter((frame) => frame.method === "turn/steer");

test("steer sends the exact params and resolves once Codex confirms the same turn", async (t) => {
  const fake = fixture(t, { behavior: { scenario: "steer", steerText: "more" } });
  await fake.session.open();
  const { nativeTurnId } = await fake.session.startTurn(1, "fixture", "one");
  assert.equal(nativeTurnId, "native-1");
  await fake.session.steer?.(nativeTurnId, "more", "steer-1");
  const calls = steerCalls(fake.wire());
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, steerParams("more"));
  // The reply and the completion arrive in one stdout write; both are honored.
  assert.deepEqual(await waitFor(fake.ended), { type: "turn.ended", nativeTurnId, status: "completed" });
});

test("steer for a different turn ID is a plain error, not a refusal", async (t) => {
  const fake = fixture(t, { behavior: { scenario: "steer-mismatch", steerText: "more" } });
  await fake.session.open();
  const { nativeTurnId } = await fake.session.startTurn(1, "fixture", "one");
  const error = await fake.session.steer?.(nativeTurnId, "more", "steer-1").then(() => undefined, (e: unknown) => e);
  assert.ok(error instanceof Error);
  assert.ok(!(error instanceof SteerRefused));
  assert.match(error.message, /Codex took the input for turn other, not native-1/);
  assert.equal(steerCalls(fake.wire()).length, 1);
});

test("a Codex RPC error on steer is a refusal carrying the server message", async (t) => {
  const fake = fixture(t, { behavior: { scenario: "steer-refused", steerText: "more" } });
  await fake.session.open();
  const { nativeTurnId } = await fake.session.startTurn(1, "fixture", "one");
  await assert.rejects(fake.session.steer?.(nativeTurnId, "more", "steer-1") ?? Promise.resolve(), (error: unknown) =>
    error instanceof SteerRefused && /expected active turn id/.test(error.message));
});

test("steer refuses locally, with no wire call, for a stale ID, no turn, or an ended turn", async (t) => {
  const fake = fixture(t, { behavior: { scenario: "steer", steerText: "more" } });
  await fake.session.open();
  await assert.rejects(fake.session.steer?.("native-1", "more", "s0") ?? Promise.resolve(), SteerRefused);
  const { nativeTurnId } = await fake.session.startTurn(1, "fixture", "one");
  await assert.rejects(fake.session.steer?.("not-the-turn", "more", "s1") ?? Promise.resolve(), SteerRefused);
  assert.equal(steerCalls(fake.wire()).length, 0);
  await fake.session.steer?.(nativeTurnId, "more", "s2");
  await waitFor(fake.ended);
  await assert.rejects(fake.session.steer?.(nativeTurnId, "more", "s3") ?? Promise.resolve(), SteerRefused);
  assert.equal(steerCalls(fake.wire()).length, 1);
});

test("steer refuses while turn/start is pending and after close", async (t) => {
  const fake = fixture(t, { behavior: { scenario: "steer", steerText: "more" } });
  await fake.session.open();
  const start = fake.session.startTurn(1, "fixture", "one");
  await assert.rejects(fake.session.steer?.("native-1", "more", "s0") ?? Promise.resolve(), SteerRefused);
  const { nativeTurnId } = await start;
  await fake.session.close();
  await assert.rejects(fake.session.steer?.(nativeTurnId, "more", "s1") ?? Promise.resolve(), SteerRefused);
  assert.equal(steerCalls(fake.wire()).length, 0);
});

test("Codex reports the thread ID as its native session and a private account and workspace fingerprint", async (t) => {
  const digest = (...fields: unknown[]) => createHash("sha256").update(JSON.stringify(["codex", ...fields])).digest("hex");

  // The recorded fixture: a ChatGPT account with an email and no workspace routing.
  const plain = fixture(t);
  const ready = await plain.session.open();
  assert.equal(ready.nativeSessionId, "fixture-thread");
  assert.equal(ready.effectiveModel, "resolved-model");
  assert.equal(ready.accountFingerprint, digest("chatgpt", "pro", "fixture@example.invalid", null));
  assert.equal(ready.account, "pro");
  assert.ok(!JSON.stringify(ready).includes("fixture@example.invalid"), "the email never leaves the provider");

  // The workspace's ChatGPT account ID is enough on its own, and never leaves the provider either.
  const routed = fixture(t, { behavior: { account: {
    account: { type: "chatgpt", planType: "team" }, requiresOpenaiAuth: true,
    workspaceRouting: { chatgptAccountId: "workspace-account-1" },
  } } });
  const routedReady = await routed.session.open();
  assert.equal(routedReady.accountFingerprint, digest("chatgpt", "team", null, "workspace-account-1"));
  assert.ok(!JSON.stringify(routedReady).includes("workspace-account-1"));

  // An API key login reports neither, so there is no fingerprint.
  const apiKey = fixture(t, { behavior: { account: { account: { type: "apiKey" }, requiresOpenaiAuth: false } } });
  assert.equal((await apiKey.session.open()).accountFingerprint, null);

  // The digest itself.
  const read = (account: Record<string, unknown> | null, workspaceRouting?: unknown) =>
    ({ account, requiresOpenaiAuth: true, ...(workspaceRouting !== undefined ? { workspaceRouting } : {}) }) as Parameters<typeof codexAccountFingerprint>[0];
  const both = read({ type: "chatgpt", planType: "pro", email: "a@example.com" }, { chatgptAccountId: "acct" });
  assert.equal(codexAccountFingerprint(both), digest("chatgpt", "pro", "a@example.com", "acct"));
  // A different workspace on the same login, or a different login on the same plan, changes it.
  assert.notEqual(codexAccountFingerprint(both),
    codexAccountFingerprint(read({ type: "chatgpt", planType: "pro", email: "a@example.com" }, { chatgptAccountId: "other" })));
  assert.notEqual(codexAccountFingerprint(both),
    codexAccountFingerprint(read({ type: "chatgpt", planType: "pro", email: "b@example.com" }, { chatgptAccountId: "acct" })));
  // A blank or non-string workspace ID and an empty email count as missing.
  assert.equal(codexAccountFingerprint(read({ type: "chatgpt", planType: "pro" }, { chatgptAccountId: 42 })), null);
  assert.equal(codexAccountFingerprint(read({ type: "chatgpt", planType: "pro", email: "" }, { chatgptAccountId: "" })), null);
  assert.equal(codexAccountFingerprint(read(null, null)), null);
});

test("Codex sends the command ID as clientUserMessageId and confirms receipt on the server's turn ID", async (t) => {
  const fake = fixture(t);
  await fake.session.open();
  const started = await fake.session.startTurn(1, "fixture prompt", "command-1");
  assert.deepEqual([started.nativeTurnId, started.confirmed], ["native-1", true]);
  assert.equal(fake.wire().findLast((frame) => frame.method === "turn/start").params.clientUserMessageId, "command-1");
  // The host turns `confirmed` into turn.confirmed; the provider itself emits no stream confirmation.
  assert.ok(!fake.events.some((event) => event.type === "turn.confirmed"));
});

test("Codex never retries an oversized request, a sign-in failure, or an RPC timeout whose outcome is unknown", () => {
  for (const error of [
    { codexErrorInfo: "contextWindowExceeded", message: "context window exceeded" },
    { codexErrorInfo: "context_length_exceeded", message: "fixture" },
    { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 413 } }, message: "Payload Too Large" },
    { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 413 } }, message: "fixture" },
    { codexErrorInfo: "other", message: "Your input exceeds the context window of this model" },
    new RpcError(-32000, "too big", { httpStatusCode: 413 }),
  ]) {
    const failure = classifyCodexError(error);
    assert.deepEqual([failure.class, failure.retryable], ["provider", false], JSON.stringify(error));
    assert.match(failure.message, /too large for the model's context window\. Retrying will not help/);
  }
  assert.deepEqual(classifyCodexError({ codexErrorInfo: "contextWindowExceeded", message: "fixture" }).code, "contextWindowExceeded");
  for (const error of [{ codexErrorInfo: "unauthorized", message: "fixture" }, new RpcError(-32000, "auth", { httpStatusCode: 401 })]) {
    assert.deepEqual([classifyCodexError(error).class, classifyCodexError(error).retryable], ["sign_in", false]);
  }
  const timeout = classifyCodexError(new RpcTimeoutError("codex app-server request timed out (turn/start)"));
  assert.deepEqual([timeout.class, timeout.retryable], ["transport", false]);
  assert.match(timeout.message, /The outcome is unknown, so rex-pack will not retry it\./);
  // A dropped connection, unlike a timeout, is a retryable transport failure.
  assert.deepEqual([classifyCodexError(new RpcTransportError("closed")).class, classifyCodexError(new RpcTransportError("closed")).retryable],
    ["transport", true]);
  assert(new RpcTimeoutError("x") instanceof RpcTransportError);
});

test("an RPC request with no reply in time rejects with RpcTimeoutError", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const rpc = new JsonRpc(input, output, { notification: () => {}, request: () => {}, fault: () => {} });
  await assert.rejects(rpc.call("turn/start", {}, 20), (error: unknown) => error instanceof RpcTimeoutError && /timed out \(turn\/start\)/.test(String(error)));
  assert.equal(rpc.stopped, false);
  rpc.stop(new RpcTransportError("done"));
  assert.equal(rpc.stopped, true);
});

test("Codex keeps a recent past reset from the quota snapshot so the host can judge it overdue", async (t) => {
  const past = Math.floor(Date.now() / 1000) - 120;
  const fake = fixture(t, { behavior: { scenario: "usage-limit", rateLimits: { rateLimits: {
    primary: { usedPercent: 100, resetsAt: past }, secondary: { usedPercent: 20, resetsAt: past + 999_999 }, individualLimit: null,
  } } } });
  await fake.session.open();
  await fake.session.startTurn(1, "fixture", "one");
  const ended = await waitFor(fake.ended);
  assert(ended.type === "turn.ended");
  assert.deepEqual(ended.failure, {
    class: "usage_limit", message: "fixture quota reached", code: "usageLimitExceeded", retryable: true,
    resetAt: new Date(past * 1000).toISOString(),
  });
});

test("Codex falls back to the reset named in the error text, and never guesses one", async (t) => {
  // No exhausted window in the snapshot: the error text decides.
  const fake = fixture(t, { behavior: { rateLimits: { rateLimits: {
    primary: { usedPercent: 40, resetsAt: 4102444800 }, secondary: null, individualLimit: null,
  } } } });
  await fake.session.open();
  const failure = (fake.session as unknown as { failure(error: unknown): Promise<Failure> }).failure.bind(fake.session);
  const before = Date.now();
  const parsed = await failure({ codexErrorInfo: "usageLimitExceeded", message: "You've hit your usage limit. Try again in 30s." });
  assert.equal(parsed.class, "usage_limit");
  const resetMs = Date.parse(parsed.resetAt!);
  assert(resetMs >= before + 30_000 && resetMs <= Date.now() + 30_000, parsed.resetAt);
  const zoned = await failure({ codexErrorInfo: "usageLimitExceeded", message: "Limit reached; resets at 2100-01-01T00:00:00Z" });
  assert.equal(zoned.resetAt, "2100-01-01T00:00:00.000Z");
  const unknown = await failure({ codexErrorInfo: "usageLimitExceeded", message: "You've hit your usage limit. Try again later." });
  assert.equal(unknown.resetAt, undefined);
  // Only a usage limit reads a reset at all.
  assert.equal((await failure({ codexErrorInfo: "serverOverloaded", message: "try again in 30s" })).resetAt, undefined);
});

test("P3-06: a probe that finds the turn failed or interrupted clears it, so a continuation can start", async (t) => {
  for (const [status, error] of [["failed", { message: "server overloaded" }], ["interrupted", null]] as const) {
    const fake = fixture(t, { behavior: { threadReadTurns: [{ id: "native-1", status, error }] } });
    await fake.session.open();
    const { nativeTurnId } = await fake.session.startTurn(1, "fixture", "one");
    const probe = await fake.session.probeTurn!(nativeTurnId);
    assert.equal(probe.state, "failed", status);
    // No completion notification ever arrived, yet the next turn is not refused as already active.
    const next = await fake.session.startTurn(2, "continue", "two");
    assert.equal(next.nativeTurnId, "native-2", status);
  }
});

test("P3-06: a probe that finds the turn completed delivers the lost completion once", async (t) => {
  const fake = fixture(t, { behavior: { threadReadTurns: [{ id: "native-1", status: "completed", error: null }] } });
  await fake.session.open();
  const { nativeTurnId } = await fake.session.startTurn(1, "fixture", "one");
  assert.equal((await fake.session.probeTurn!(nativeTurnId)).state, "unknown");
  assert.deepEqual(await waitFor(fake.ended), { type: "turn.ended", nativeTurnId, status: "completed" });
  await fake.session.probeTurn!(nativeTurnId);
  await sleep(20);
  assert.equal(fake.events.filter((event) => event.type === "turn.ended").length, 1);
  assert.equal((await fake.session.startTurn(2, "next", "two")).nativeTurnId, "native-2");
});

// ---------------------------------------------------------------------------------------------
// Resume (PR 4)
// ---------------------------------------------------------------------------------------------

const fixtureAccount = JSON.parse(readFileSync(new URL("./fixtures/codex/session.json", import.meta.url), "utf8"))["account/read"];
const resumeHost = (overrides: Record<string, unknown> = {}): Partial<HostSpec> => ({
  resume: {
    nativeSessionId: "fixture-thread", sourceTurn: 1,
    expectedAccountFingerprint: codexAccountFingerprint(fixtureAccount), expectedEffectiveModel: "resolved-model",
    ...overrides,
  } as NonNullable<HostSpec["resume"]>,
});
const userItem = (clientId: string) => ({ type: "userMessage", id: `item-${clientId}`, clientId });

test("a resumed Codex open calls thread/resume for the recorded thread and verifies account and model", async (t) => {
  const f = fixture(t, { host: resumeHost() });
  const ready = await f.session.open();
  assert.deepEqual(f.methods(), ["initialize", "initialized", "account/read", "thread/resume"]);
  const resume = f.wire().find((frame) => frame.method === "thread/resume");
  assert.deepEqual(resume.params, {
    threadId: "fixture-thread", cwd: f.spec.workdir, approvalPolicy: "on-request", approvalsReviewer: "auto_review",
    sandbox: "workspace-write",
  });
  assert.deepEqual([ready.nativeSessionId, ready.accountFingerprint, ready.effectiveModel],
    ["fixture-thread", codexAccountFingerprint(fixtureAccount), "resolved-model"]);
});

test("a resumed Codex open refuses another account, another model, or another thread", async (t) => {
  const rejects = async (options: Parameters<typeof fixture>[1], message: RegExp) => {
    const f = fixture(t, options);
    await assert.rejects(f.session.open(), (error: Failure) => error.code === "resume_identity_mismatch" && message.test(error.message));
    return f;
  };
  const account = await rejects({ host: resumeHost({ expectedAccountFingerprint: "someone-else" }) }, /different account or workspace/);
  // The account is checked before the thread is touched.
  assert.equal(account.methods().includes("thread/resume"), false);
  await rejects({
    host: resumeHost(), behavior: { account: { ...fixtureAccount, account: { ...fixtureAccount.account, email: "other@example.invalid" } } },
  }, /different account or workspace/);
  await rejects({
    host: resumeHost(), behavior: { account: { account: { type: "apiKey" }, requiresOpenaiAuth: false } },
  }, /enough account detail/);
  await rejects({ host: resumeHost(), behavior: { thread: { model: "other-model" } } }, /runs model other-model, not resolved-model/);
  await rejects({ host: resumeHost(), behavior: { resumeThreadId: "another-thread" } }, /resumed thread another-thread, not fixture-thread/);
});

test("Codex inspectTurn re-binds a turn still in progress and delivers the notifications it buffered", async (t) => {
  const f = fixture(t, {
    host: resumeHost(),
    behavior: {
      resumeTurns: [{ id: "native-live", status: "inProgress", items: [userItem("cmd-1")] }],
      // Sent with the resume reply, before anyone knows which turn they belong to.
      resumeNotifications: [
        { method: "item/agentMessage/delta", params: { threadId: "fixture-thread", turnId: "native-live", itemId: "m", delta: "still going" } },
        { method: "turn/completed", params: { threadId: "fixture-thread", turn: { id: "native-live", status: "completed", error: null } } },
      ],
    },
  });
  await f.session.open();
  await sleep(50);
  // Held until reconciliation decides which turn they belong to.
  assert.equal(f.ended(), undefined);
  const inspection = await f.session.inspectTurn!(null, "cmd-1");
  assert.deepEqual(inspection, { state: "running", nativeTurnId: "native-live", detail: "Codex reports the turn is still in progress" });
  const ended = await waitFor(f.ended);
  assert.deepEqual([ended.type === "turn.ended" && ended.nativeTurnId, ended.type === "turn.ended" && ended.status], ["native-live", "completed"]);
});

test("Codex inspectTurn matches by native turn ID or clientId and reports completed, interrupted, and failed", async (t) => {
  for (const [status, state] of [["completed", "completed"], ["interrupted", "interrupted"], ["failed", "failed"]] as const) {
    const f = fixture(t, {
      host: resumeHost(),
      behavior: {
        resumeTurns: [
          { id: "native-old", status: "completed", items: [userItem("cmd-0")] },
          { id: "native-1", status, error: status === "failed" ? { message: "model crashed" } : null, items: [userItem("cmd-1")] },
        ],
        resumeNotifications: [
          { method: "turn/completed", params: { threadId: "fixture-thread", turn: { id: "native-1", status, error: null } } },
        ],
      },
    });
    await f.session.open();
    const byClientId = await f.session.inspectTurn!(null, "cmd-1");
    assert.equal(byClientId.state, state);
    assert.equal(byClientId.nativeTurnId, "native-1");
    if (status === "failed") assert.equal(byClientId.failure?.message !== undefined, true);
    // Nothing was live to follow: the buffered completion reaches no turn.
    await sleep(30);
    assert.equal(f.ended(), undefined);
    // A new turn can start once reconciliation ended.
    assert.equal((await f.session.startTurn(2, "next", "cmd-2")).nativeTurnId, "native-1");
  }
  // By native turn ID, even when the clientId differs.
  const byId = fixture(t, { host: resumeHost(), behavior: { resumeTurns: [{ id: "native-9", status: "completed", items: [userItem("x")] }] } });
  await byId.session.open();
  assert.deepEqual(await byId.session.inspectTurn!("native-9", "cmd-unknown"), { state: "completed", nativeTurnId: "native-9" });
});

test("Codex inspectTurn pages through thread/turns/list and thread/items/list; no match is not_found", async (t) => {
  const f = fixture(t, {
    host: resumeHost(),
    behavior: {
      resumeTurns: [{ id: "native-new", status: "completed", items: [userItem("someone-else")] }],
      resumeCursor: "page-2",
      turnPages: {
        "page-2": { data: [{ id: "native-older", status: "interrupted", items: [] }], nextCursor: "page-3" },
        "page-3": { data: [{ id: "native-oldest", status: "completed", items: [userItem("older")] }], nextCursor: null },
      },
      itemPages: {
        "native-older:": { data: [{ type: "agentMessage", id: "a" }], nextCursor: "items-2" },
        "native-older:items-2": { data: [userItem("cmd-1")], nextCursor: null },
      },
    },
  });
  await f.session.open();
  assert.deepEqual(await f.session.inspectTurn!(null, "cmd-1"),
    { state: "interrupted", nativeTurnId: "native-older", detail: "Codex reports the turn was interrupted" });
  const methods = f.methods();
  assert.deepEqual(methods.filter((method) => method.startsWith("thread/")),
    ["thread/resume", "thread/turns/list", "thread/items/list", "thread/items/list"]);
  // No input was ever sent while inspecting.
  assert.equal(methods.includes("turn/start"), false);

  const missing = fixture(t, {
    host: resumeHost(),
    behavior: { resumeTurns: [{ id: "native-1", status: "completed", items: [userItem("other")] }] },
  });
  await missing.session.open();
  assert.deepEqual(await missing.session.inspectTurn!(null, "cmd-1"),
    { state: "not_found", detail: "Codex thread history has no turn for this input" });
});

test("P4-04: Codex 0.172 history: descending turnsBackwardsCursor pages, itemsView, and entry.item", async (t) => {
  // A turn on the second descending page is found (it was not_found before).
  const paged = fixture(t, {
    host: resumeHost(),
    behavior: {
      // Paginated thread: the resume reply carries no turns, only the backwards cursor.
      resumeTurns: [],
      resumeCursor: "anchor",
      turnPages: {
        anchor: { data: [{ id: "native-3", status: "completed", items: [userItem("later")] }], nextCursor: "older" },
        older: { data: [{ id: "native-2", status: "interrupted", items: [userItem("cmd-1")] }], nextCursor: null },
      },
    },
  });
  await paged.session.open();
  assert.deepEqual(await paged.session.inspectTurn!(null, "cmd-1"),
    { state: "interrupted", nativeTurnId: "native-2", detail: "Codex reports the turn was interrupted" });
  const lists = paged.wire().filter((frame) => frame.method === "thread/turns/list");
  assert.deepEqual(lists.map((frame) => [frame.params.cursor, frame.params.sortDirection, frame.params.itemsView]),
    [["anchor", "desc", "full"], ["older", "desc", "full"]]);

  // A summary item list without the input is listed in full; the wrapped entry.item matches (unknown before).
  const summary = fixture(t, {
    host: resumeHost(),
    behavior: {
      resumeTurns: [{ id: "native-1", status: "failed", error: { message: "model crashed" }, itemsView: "summary", items: [{ type: "agentMessage", id: "a" }] }],
      itemPages: {
        "native-1:": { data: [{ turnId: "native-1", item: userItem("cmd-1"), startedAtMs: null, completedAtMs: null }], nextCursor: null },
      },
    },
  });
  await summary.session.open();
  const failed = await summary.session.inspectTurn!(null, "cmd-1");
  assert.deepEqual([failed.state, failed.nativeTurnId], ["failed", "native-1"]);
  assert(summary.methods().includes("thread/items/list"));

  // A full item list that lacks the input is settled without listing it again.
  const full = fixture(t, {
    host: resumeHost(),
    behavior: { resumeTurns: [{ id: "native-1", status: "completed", itemsView: "full", items: [userItem("other")] }] },
  });
  await full.session.open();
  assert.deepEqual(await full.session.inspectTurn!(null, "cmd-1"),
    { state: "not_found", detail: "Codex thread history has no turn for this input" });
  assert.equal(full.methods().includes("thread/items/list"), false);

  // With no resume history at all, the newest page is read descending.
  const fresh = fixture(t, {
    host: resumeHost(),
    behavior: { turnPages: { "": { data: [{ id: "native-7", status: "completed", items: [userItem("cmd-1")] }], nextCursor: null } } },
  });
  await fresh.session.open();
  assert.deepEqual(await fresh.session.inspectTurn!(null, "cmd-1"), { state: "completed", nativeTurnId: "native-7" });
});
