import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { HostSpec } from "../src/host/protocol.ts";
import type { Decision, PolicyDecision, RequestDraft, SessionEvent, SessionHooks } from "../src/host/session.ts";
import { createCodexSession } from "../src/providers/codex.ts";
import { classifyCodexError } from "../src/providers/codex-errors.ts";
import { JsonRpc, RpcError, RpcTransportError } from "../src/providers/jsonrpc.ts";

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
    emit: (event) => events.push(event),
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
      threadId: "fixture-thread", input: [{ type: "text", text: "fixture prompt", text_elements: [] }], ...effective,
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
      return frames.length === 11 ? new Map(frames.map((frame) => [frame.id, frame])) : undefined;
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
    assert.equal(fake.drafts.length, 6);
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
