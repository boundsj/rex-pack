import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { AccountInfo, ModelInfo, Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HostSpec } from "../src/host/protocol.ts";
import { renderRequest } from "../src/host/render.ts";
import { Failure, type Decision, type PolicyDecision, type RequestDraft, type SessionEvent } from "../src/host/session.ts";
import { ClaudeSession, type ClaudeQuery } from "../src/providers/claude.ts";
import { classifyClaudeFailure } from "../src/providers/claude-errors.ts";

const rejectsAs = (error: unknown, code: string) => Failure.safeParse(error).data?.code === code;

const plan: AccountInfo = { apiProvider: "firstParty", subscriptionType: "max" };

function fixture(t: TestContext, account: Promise<AccountInfo> | AccountInfo = plan, overrides: Partial<HostSpec> = {}, models: ModelInfo[] = [{
  value: "opus", resolvedModel: "claude-opus", displayName: "Opus", description: "Test model",
}]) {
  const jobDir = mkdtempSync(join(realpathSync(tmpdir()), "rex-claude-"));
  const spec: HostSpec = {
    version: 1, jobId: "test", stateDir: "/state", hostDir: "/state/test",
    jobDir, workdir: "/work", provider: "claude", command: "/fixture/claude",
    model: null, effort: null, approvals: "auto", trust: { folder: true, hooks: false, reason: "test" },
    configHome: "/chosen", configDirEnv: "/chosen", cliDecisions: false, ...overrides,
  };
  const output = new Readable({ objectMode: true, read() {} });
  const prompts: SDKUserMessage[] = [];
  const events: SessionEvent[] = [];
  const requests: RequestDraft[] = [];
  const policyDecisions: PolicyDecision[] = [];
  let options!: Options;
  let inputDone: Promise<void> | undefined;
  let onRequest: (draft: RequestDraft, signal: AbortSignal) => Promise<Decision> = async () => ({ kind: "cancel" });
  let interrupts = 0;
  const query: ClaudeQuery = (params) => {
    options = params.options;
    inputDone = (async () => {
      for await (const message of params.prompt) prompts.push(message);
    })();
    return {
      [Symbol.asyncIterator]: () => output[Symbol.asyncIterator](),
      accountInfo: async () => account,
      supportedModels: async () => models,
      interrupt: async () => { interrupts++; return undefined; },
      close: () => { output.push(null); },
    };
  };
  const session = new ClaudeSession(spec, {
    emit: (event) => events.push(event),
    policyDecision: (event) => policyDecisions.push(event),
    request: async (draft, signal) => {
      requests.push(draft);
      return onRequest(draft, signal);
    },
  }, { query });
  t.after(async () => {
    await session.close();
    await inputDone;
    rmSync(jobDir, { recursive: true, force: true });
  });
  return {
    spec, session, events, prompts, requests, policyDecisions,
    get options() { return options; },
    get interrupts() { return interrupts; },
    inputDone: () => inputDone,
    request: (fn: typeof onRequest) => { onRequest = fn; },
    push: (frame: unknown) => output.push(frame),
    fail: () => output.destroy(new Error("fixture process exit")),
    endings: () => events.filter((event) => event.type === "turn.ended"),
    tool: (tool: string, input: Record<string, unknown>, signal = new AbortController().signal, requestId = "request-1") =>
      options.canUseTool!(tool, input, { signal, toolUseID: "tool-1", requestId }),
  };
}

test("SDK setup checks the account before emitting any prompt", async (t) => {
  const account = Promise.withResolvers<AccountInfo>();
  const f = fixture(t, account.promise, { effort: "xhigh", model: "opus" });
  const opening = f.session.open();
  await assert.rejects(f.session.startTurn(1, "premature", randomUUID()));
  await setImmediate();
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(await f.tool("Bash", {}), { behavior: "deny", message: "cancelled", interrupt: true });
  account.resolve(plan);
  const ready = await opening;
  assert.equal(ready.model, "claude-opus");
  assert.equal(f.options.cwd, "/work");
  assert.equal(f.options.pathToClaudeCodeExecutable, "/fixture/claude");
  assert.equal(f.options.env?.CLAUDE_CONFIG_DIR, "/chosen");
  assert.deepEqual(f.options.additionalDirectories, [f.spec.jobDir]);
  assert.equal(f.options.permissionMode, "auto");
  assert.deepEqual(f.options.settingSources, ["user", "project", "local"]);
  assert.equal(f.options.includePartialMessages, true);
  assert.equal(typeof f.options.spawnClaudeCodeProcess, "function");
  assert.deepEqual(f.prompts, []);
  const id = randomUUID();
  const started = await f.session.startTurn(1, "test", id);
  await setImmediate();
  assert.equal(started.nativeTurnId, id);
  assert.equal(started.effective.effort, "xhigh");
  assert.equal(f.options.effort, "xhigh");
  assert.equal(f.options.model, "opus");
  assert.deepEqual(f.prompts, [
    { type: "user", uuid: id, parent_tool_use_id: null, message: { role: "user", content: "test" } },
  ]);
});

test("SDK setup leaves the config override unset for the default home", async (t) => {
  const f = fixture(t, plan, { configDirEnv: null });
  await f.session.open();
  assert.equal(Object.hasOwn(f.options.env!, "CLAUDE_CONFIG_DIR"), false);
});

test("ask-first Claude launches use the SDK default permission mode", async (t) => {
  const f = fixture(t, plan, { approvals: "ask" });
  await f.session.open();
  assert.equal(f.options.permissionMode, "default");
});

test("a refused account closes the prompt iterator with zero sends", async (t) => {
  // test/claude-auth.test.ts covers the full classification table.
  for (const account of [
    { ...plan, apiKeySource: "ANTHROPIC_API_KEY" },
    { ...plan, tokenSource: "unknown" },
  ] as const) {
    const f = fixture(t, account);
    await assert.rejects(f.session.open(), (error) => rejectsAs(error, "subscription_unverified"));
    await f.inputDone();
    await assert.rejects(f.session.startTurn(1, "test", randomUUID()));
    assert.deepEqual(f.prompts, []);
  }
});

test("a stream failure or close settles an in-flight account probe", async (t) => {
  const never = new Promise<AccountInfo>(() => {});
  const broken = fixture(t, never);
  const opening = broken.session.open();
  broken.fail();
  await assert.rejects(opening, (error) => Failure.safeParse(error).data?.class === "transport");
  assert.deepEqual(broken.events, []);
  const stopped = fixture(t, never);
  const pending = stopped.session.open();
  await stopped.session.close();
  await assert.rejects(pending, (error) => Failure.safeParse(error).data?.class === "transport");
  assert.deepEqual(stopped.prompts, []);
});

test("effort is validated locally and missing advisory models pass through", async (t) => {
  const invalid = fixture(t, plan, { effort: "bogus" });
  await assert.rejects(invalid.session.open(), (error) => rejectsAs(error, "invalid_effort"));
  assert.equal(invalid.options, undefined);
  const absent = fixture(t, plan, { model: "absent-model" }, []);
  const ready = await absent.session.open();
  assert.equal(absent.options.model, "absent-model");
  assert.equal(ready.model, null);
  assert.ok(absent.events.some((event) => event.type === "notice" && event.text.includes("absent-model")));
});

test("canUseTool approval, denial, cancellation and provider withdrawal are one-shot", async (t) => {
  const f = fixture(t);
  await f.session.open();
  const nativeTurnId = randomUUID();
  await f.session.startTurn(1, "test", nativeTurnId);
  const command = { command: "printf ok" };
  f.request(async () => ({ kind: "approve" }));
  const approved = await f.tool("Bash", command);
  assert.deepEqual(approved, { behavior: "allow", updatedInput: command });
  if (approved.behavior === "allow") assert.equal(approved.updatedInput, command);
  assert.deepEqual(f.requests[0], {
    nativeTurnId, nativeId: "request-1", method: "Bash", kind: "command", title: "Bash",
    blocking: true, scope: "call", command: "printf ok", cwd: "/work",
  });
  f.request(async () => ({ kind: "deny", message: "User declined." }));
  assert.deepEqual(await f.tool("Write", { file_path: join(f.spec.jobDir, "other") }), {
    behavior: "deny", message: "User declined.",
  });
  assert.equal(f.requests[1]?.kind, "file_change");
  f.request(async () => ({ kind: "cancel" }));
  assert.deepEqual(await f.tool("WebFetch", {}), { behavior: "deny", message: "cancelled", interrupt: true });
  assert.equal(f.requests[2]?.kind, "permission");

  const controller = new AbortController();
  const reply = Promise.withResolvers<Decision>();
  f.request(() => reply.promise);
  const withdrawn = f.tool("Bash", command, controller.signal, "tool-withdrawn");
  controller.abort();
  reply.resolve({ kind: "approve" });
  assert.deepEqual(await withdrawn, { behavior: "deny", message: "cancelled", interrupt: true });
  assert.deepEqual(f.events.at(-1), { type: "request.withdrawn", nativeId: "tool-withdrawn" });
  assert.equal(f.requests.length, 4);
});

test("AskUserQuestion maps host question IDs to Claude question text", async (t) => {
  const f = fixture(t);
  await f.session.open();
  await f.session.startTurn(1, "test", randomUUID());
  const input = { questions: [
    { question: "Which option?", options: [{ label: "A" }, { label: "B" }] },
    { question: "Why?", options: [] },
  ] };
  f.request(async () => ({ kind: "answer", answers: { q1: "A", q2: "Because" } }));
  assert.deepEqual(await f.tool("AskUserQuestion", input), {
    behavior: "allow", updatedInput: { questions: input.questions, answers: { "Which option?": "A", "Why?": "Because" } },
  });
  assert.equal(f.requests[0]?.kind, "question");
  assert.equal(f.requests[0]?.blocking, true);
  assert.deepEqual(f.requests[0]?.questions?.[0], { id: "q1", text: "Which option?", options: ["A", "B"], secret: false });
  f.request(async () => ({ kind: "deny", message: "declined" }));
  assert.deepEqual(await f.tool("AskUserQuestion", input), { behavior: "deny", message: "declined" });
  f.request(async () => ({ kind: "approve" }));
  assert.equal((await f.tool("AskUserQuestion", input))?.behavior, "deny");
  f.request(async () => ({ kind: "cancel" }));
  assert.deepEqual(await f.tool("AskUserQuestion", input), { behavior: "deny", message: "cancelled", interrupt: true });
});

test("canonical report write is allowed and logged without involving a human", async (t) => {
  const f = fixture(t);
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "test", id);
  const input = { file_path: join(f.spec.jobDir, "result.md"), content: "test" };
  assert.deepEqual(await f.tool("Write", input), { behavior: "allow", updatedInput: input });
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.policyDecisions, [{
    outcome: "approve", method: "Write", nativeId: "request-1", nativeTurnId: id,
  }]);
  assert.match(readFileSync(join(f.spec.jobDir, "approvals.log"), "utf8"), /by:policy/);
  f.request(async () => ({ kind: "deny" }));
  assert.deepEqual(await f.options.canUseTool!("Write", input, {
    signal: new AbortController().signal, toolUseID: "tool", requestId: "forced",
    matchedAskRule: { source: "user", toolName: "Write" },
  }), { behavior: "deny", message: "Denied." });
  assert.equal(f.requests[0]?.nativeId, "forced");
  assert.equal(f.policyDecisions.length, 1);
});

test("one active turn ignores unrelated and replayed results and refuses a second turn", async (t) => {
  const f = fixture(t);
  await f.session.open();
  const a = randomUUID();
  await f.session.startTurn(1, "first", a);
  await assert.rejects(f.session.startTurn(2, "second", randomUUID()), /already active/);
  f.push({ type: "result", subtype: "success", user_message_uuid: randomUUID(), is_error: false });
  await setImmediate();
  assert.deepEqual(f.endings(), []);
  f.push({ type: "result", subtype: "success", user_message_uuid: a, user_message_uuids: [randomUUID(), a], is_error: false });
  await setImmediate();
  assert.deepEqual(f.endings().map((event) => [event.nativeTurnId, event.status]), [[a, "completed"]]);
  f.push({ type: "result", subtype: "success", user_message_uuid: a, is_error: false });
  await setImmediate();
  assert.equal(f.endings().length, 1);
  const c = randomUUID();
  await f.session.startTurn(2, "older producer", c);
  f.push({ type: "result", subtype: "success", user_message_uuid: c, is_error: false });
  await setImmediate();
  assert.deepEqual(f.endings().at(-1), { type: "turn.ended", nativeTurnId: c, status: "completed" });
  assert.equal(f.endings().length, 2);
});

test("unbound results, success is_error and mid-turn process failure fail the turn", async (t) => {
  const f = fixture(t);
  await f.session.open();
  const unbound = randomUUID();
  await f.session.startTurn(1, "unbound", unbound);
  f.push({ type: "result", subtype: "success", is_error: false });
  await setImmediate();
  assert.equal(f.endings().at(-1)?.nativeTurnId, unbound);
  assert.equal(f.endings().at(-1)?.failure?.class, "provider");
  const failed = randomUUID();
  await f.session.startTurn(2, "failed", failed);
  f.push({ type: "result", subtype: "success", user_message_uuid: failed, is_error: true });
  await setImmediate();
  assert.equal(f.endings().at(-1)?.nativeTurnId, failed);
  assert.equal(f.endings().at(-1)?.failure?.class, "provider");
  const transport = randomUUID();
  await f.session.startTurn(3, "transport", transport);
  f.fail();
  await setImmediate();
  assert.equal(f.endings().at(-1)?.nativeTurnId, transport);
  assert.equal(f.endings().at(-1)?.failure?.class, "transport");
  assert.equal(f.events.at(-1)?.type, "exited");
});

test("assistant rate_limit combines with rejected rate_limit_event, and runtime model is emitted", async (t) => {
  const f = fixture(t);
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "test", id);
  f.push({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1800000000 } });
  f.push({
    type: "assistant", user_message_uuid: id, parent_tool_use_id: null,
    message: { model: "claude-actual", content: [{ type: "text", text: "Limit" }] }, error: "rate_limit",
  });
  f.push({ type: "result", subtype: "success", is_error: true, user_message_uuid: id });
  await setImmediate();
  assert.ok(f.events.some((event) => event.type === "model" && event.model === "claude-actual"));
  assert.equal(f.endings()[0]?.failure?.class, "usage_limit");
  assert.equal(f.endings()[0]?.failure?.resetAt, "2027-01-15T08:00:00.000Z");
});

test("interrupt waits for the bound terminal result", async (t) => {
  const f = fixture(t);
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "test", id);
  await f.session.interrupt();
  assert.equal(f.interrupts, 1);
  assert.deepEqual(f.endings(), []);
  f.push({ type: "result", subtype: "success", user_message_uuid: id, terminal_reason: "aborted_tools", is_error: true });
  await setImmediate();
  assert.deepEqual(f.endings(), [{ type: "turn.ended", nativeTurnId: id, status: "interrupted" }]);
});

test("Claude classifier covers typed provider failures", () => {
  for (const code of ["authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required"]) {
    assert.equal(classifyClaudeFailure({ code }).class, "sign_in", code);
  }
  assert.equal(classifyClaudeFailure({ code: "rate_limit" }).class, "usage_limit");
  assert.equal(classifyClaudeFailure({ code: "billing_error" }).class, "usage_limit");
  assert.equal(classifyClaudeFailure({ status: 429 }).class, "usage_limit");
  assert.equal(classifyClaudeFailure({ code: "model_not_found" }).class, "model_unavailable");
  assert.equal(classifyClaudeFailure({ code: "overloaded" }).class, "overloaded");
  assert.equal(classifyClaudeFailure({ status: 529 }).class, "overloaded");
  assert.equal(classifyClaudeFailure({ transport: true }).class, "transport");
  const unknown = classifyClaudeFailure({ code: "future_sdk_error" });
  assert.equal(unknown.class, "provider");
  assert.equal(unknown.code, "future_sdk_error");
});

test("unavailable lazy SDK reports the pinned install and pane commands", async (t) => {
  const { spec } = fixture(t);
  const session = new ClaudeSession(spec, { emit() {}, policyDecision() {}, request: async () => ({ kind: "cancel" }) }, {
    loadQuery: async () => { throw new Error("missing module"); },
  });
  await assert.rejects(session.open(), (error) => {
    const failure = Failure.parse(error);
    assert.equal(failure.class, "not_installed");
    assert.match(failure.message, /^Claude structured mode needs @anthropic-ai\/claude-agent-sdk\./);
    assert.match(failure.message, /--omit=optional --no-save @anthropic-ai\/claude-agent-sdk@0\.3\.332/);
    assert.match(failure.message, /rex-pack config set claude\.transport pane/);
    return true;
  });
});

test("Claude approval summarizes a WebFetch target without URL credentials or payload", async (t) => {
  const f = fixture(t);
  await f.session.open();
  await f.session.startTurn(1, "fixture", randomUUID());
  f.request(async () => ({ kind: "approve" }));
  const url = "https://user:private@example.test/docs?token=secret#hidden";
  const input = { url, prompt: "sensitive body" };
  const reply = await f.options.canUseTool!("WebFetch", input, {
    signal: new AbortController().signal, toolUseID: "fetch",
    description: "Read the documentation",
  });
  assert.deepEqual(reply, { behavior: "allow", updatedInput: input });
  const draft = f.requests[0];
  assert.match(draft?.title ?? "", /WebFetch.*https:\/\/example\.test\/docs/);
  const rendered = renderRequest({ ...draft!, id: "r1", turn: 1, seq: 1 });
  assert.match(rendered, /For this tool call only\./);
  assert.doesNotMatch(rendered, /For the rest of this turn/);
  assert.match(draft?.reason ?? "", /Read the documentation/);
  assert.doesNotMatch(JSON.stringify(draft), /private|secret|hidden|sensitive body/);
});
