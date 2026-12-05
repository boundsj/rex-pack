import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { AccountInfo, ModelInfo, Options, SDKUserMessage, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { EventLog, readEvents } from "../src/host/eventlog.ts";
import { LogEvent, type HostSpec } from "../src/protocol/host.ts";
import { renderEvents, renderRequest } from "../src/host/render.ts";
import { Failure, SteerRefused, type Decision, type PolicyDecision, type RequestDraft, type SessionEvent } from "../src/protocol/session.ts";
import { ClaudeSession, claudeAccountFingerprint, inspectClaudeTranscript, type ClaudeQuery } from "../src/providers/claude.ts";
import { classifyClaudeFailure } from "../src/providers/claude-errors.ts";

const rejectsAs = (error: unknown, code: string) => Failure.safeParse(error).data?.code === code;

const plan: AccountInfo = { apiProvider: "firstParty", subscriptionType: "max" };

function fixture(t: TestContext, account: Promise<AccountInfo> | AccountInfo = plan, overrides: Partial<HostSpec> = {}, models: ModelInfo[] = [{
  value: "opus", resolvedModel: "claude-opus", displayName: "Opus", description: "Test model",
}], extra: {
  init?: () => Promise<{ fast_mode_state?: string; fast_mode_disabled_reason?: string }>;
  getSettings?: () => Promise<unknown>;
  // Adds cancelAsyncMessage. Leave unset to model an SDK without it.
  cancel?: (id: string) => Promise<boolean>;
  drainMs?: number;
  // Makes the SDK interrupt reject.
  interruptError?: Error;
  // Awaited inside the SDK interrupt, with the 1-based call number.
  interruptHold?: (call: number) => Promise<void>;
  // Stands in for the SDK's getSessionMessages in inspectTurn().
  getSessionMessages?: (sessionId: string, options?: { dir?: string }) => Promise<SessionMessage[]>;
} = {}) {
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
  let onEmit: ((event: SessionEvent) => void) | undefined;
  let interrupts = 0;
  let initCalls = 0;
  let closes = 0;
  const cancels: string[] = [];
  // The fixture pulls from the prompt iterable only while pulls < limit, so a test can hold it.
  let pulls = 0;
  let limit = Infinity;
  let wakePull: (() => void) | undefined;
  const query: ClaudeQuery = (params) => {
    options = params.options;
    inputDone = (async () => {
      const iterator = params.prompt[Symbol.asyncIterator]();
      for (;;) {
        while (pulls >= limit) await new Promise<void>((resolve) => { wakePull = resolve; });
        pulls++;
        const next = await iterator.next();
        if (next.done) break;
        prompts.push(next.value);
      }
    })();
    return {
      [Symbol.asyncIterator]: () => output[Symbol.asyncIterator](),
      accountInfo: async () => account,
      supportedModels: async () => models,
      interrupt: async () => {
        interrupts++;
        await extra.interruptHold?.(interrupts);
        if (extra.interruptError) throw extra.interruptError;
        return undefined;
      },
      close: () => { closes++; output.push(null); },
      ...(extra.cancel ? { cancelAsyncMessage: async (id: string) => { cancels.push(id); return extra.cancel!(id); } } : {}),
      ...(extra.init ? { initializationResult: async () => { initCalls++; return extra.init!(); } } : {}),
      ...(extra.getSettings ? { getSettings: extra.getSettings } : {}),
    };
  };
  const session = new ClaudeSession(spec, {
    emit: (event) => {
      onEmit?.(event);
      events.push(event);
    },
    policyDecision: (event) => policyDecisions.push(event),
    request: async (draft, signal) => {
      requests.push(draft);
      return onRequest(draft, signal);
    },
  }, {
    query, ...(extra.drainMs !== undefined ? { drainMs: extra.drainMs } : {}),
    ...(extra.getSessionMessages ? { getSessionMessages: extra.getSessionMessages } : {}),
  });
  t.after(async () => {
    await session.close();
    await inputDone;
    rmSync(jobDir, { recursive: true, force: true });
  });
  return {
    spec, session, events, prompts, requests, policyDecisions,
    get options() { return options; },
    get interrupts() { return interrupts; },
    get initCalls() { return initCalls; },
    get closes() { return closes; },
    cancels,
    // Lets the fixture pull n prompts in total. The iterable then waits, so later prompts stay queued.
    allowPulls: (n: number) => { limit = n; wakePull?.(); },
    inputDone: () => inputDone,
    onEmit: (fn: (event: SessionEvent) => void) => { onEmit = fn; },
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
  // P4-05: a stream that breaks mid-turn reports the provider's exit, not a failed turn, so the host
  // records the turn as interrupted by provider_exited and it can be resumed.
  assert.equal(f.endings().at(-1)?.nativeTurnId, failed);
  assert.equal(f.endings().some((event) => event.type === "turn.ended" && event.nativeTurnId === transport), false);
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

test("enriches Claude tool events with strict allowlists, redaction, and unchanged renderEvents", async (t) => {
  const f = fixture(t);
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "tools", id);

  const callTool = (
    toolId: string,
    name: string,
    input: unknown,
    result: { content?: unknown; is_error?: boolean; tool_use_result?: unknown } = {},
  ) => {
    f.push({
      type: "assistant",
      user_message_uuid: id,
      parent_tool_use_id: null,
      message: { model: "claude-actual", content: [{ type: "tool_use", id: toolId, name, input }] },
    });
    f.push({
      type: "user",
      user_message_uuid: id,
      parent_tool_use_id: null,
      ...(result.tool_use_result !== undefined ? { tool_use_result: result.tool_use_result } : {}),
      message: {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: toolId,
          ...(result.content !== undefined ? { content: result.content } : {}),
          ...(result.is_error !== undefined ? { is_error: result.is_error } : {}),
        }],
      },
    });
  };

  callTool("t-read", "Read", { file_path: "/work/a.ts", offset: 10, limit: 25 });
  callTool("t-edit", "Edit", { file_path: "/work/edit.ts", old_string: "PRIVATE_OLD", new_string: "PRIVATE_NEW" }, {
    tool_use_result: {
      filePath: "/work/edit.ts",
      gitDiff: { filename: "edit.ts", status: "modified", additions: 3, deletions: 1, changes: 4, patch: "" },
      structuredPatch: [],
    },
  });
  callTool("t-multi", "MultiEdit", { file_path: "/work/multi.ts" }, {
    tool_use_result: {
      filePath: "/work/multi.ts",
      structuredPatch: [{
        oldStart: 1, oldLines: 3, newStart: 1, newLines: 3,
        lines: [" ctx", "-old", "---removed-dashes", "+new", "+++added-pluses"],
      }],
    },
  });
  callTool("t-write", "Write", { file_path: "/work/write.ts", content: "PRIVATE_CONTENT" }, {
    tool_use_result: {
      type: "create",
      filePath: "/work/write.ts",
      content: "PRIVATE_CONTENT",
      originalFile: null,
      structuredPatch: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: ["+a", "+++b"] }],
    },
  });
  callTool("t-nb", "NotebookEdit", { notebook_path: "/work/nb.ipynb", new_source: "PRIVATE_CELL" });
  callTool("t-bash-test", "Bash", {
    command: "npm test -- --token PRIVATE_ARGS",
    description: "PRIVATE_DESC",
  }, {
    is_error: true,
    content: "Exit code 2\nℹ tests 3\nℹ pass 2\nℹ fail 1\n",
    tool_use_result: { stdout: "ℹ tests 3\nℹ pass 2\nℹ fail 1\n", stderr: "", interrupted: false },
  });
  callTool("t-bash-run", "Bash", { command: "git diff -- PRIVATE_GIT_ARG", description: "PRIVATE_GIT_DESC" });
  callTool("t-bash-unk", "Bash", { command: "./private-script.sh PRIVATE_SCRIPT_ARG", description: "PRIVATE_SCRIPT_DESC" });
  callTool("t-grep", "Grep", { path: "/work/src", pattern: "PRIVATE_GREP_PATTERN" });
  callTool("t-glob", "Glob", { path: "/work/test", pattern: "**/PRIVATE_GLOB*" }, {
    tool_use_result: { durationMs: 27, numFiles: 4, filenames: ["a.ts"], truncated: false },
  });
  callTool("t-fetch", "WebFetch", {
    url: "https://user:pass@example.test:8443/PRIVATE_WEB_PATH?token=PRIVATE_WEB_QUERY#frag",
    prompt: "PRIVATE_WEB_PROMPT",
  });
  callTool("t-search", "WebSearch", { query: "PRIVATE_SEARCH_QUERY" });
  callTool("t-agent", "Agent", {
    subagent_type: "PRIVATE_AGENT_TYPE",
    description: "PRIVATE_AGENT_DESC",
    prompt: "PRIVATE_AGENT_PROMPT",
  });
  callTool("t-task", "Task", {
    subagent_type: "PRIVATE_TASK_TYPE",
    description: "PRIVATE_TASK_DESC",
    prompt: "PRIVATE_TASK_PROMPT",
  });
  callTool("t-mcp", "mcp__github__list_prs", { token: "PRIVATE_MCP_ARG" });
  callTool("t-other", "CustomTool", { secret: "PRIVATE_OTHER_ARG" });
  f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false });
  await setImmediate();

  assert.deepEqual(f.endings(), [{ type: "turn.ended", nativeTurnId: id, status: "completed" }]);

  const tools = f.events.filter((event): event is Extract<SessionEvent, { type: "tool" }> => event.type === "tool");
  const byKey = (toolId: string, status: "started" | "completed" | "failed") =>
    tools.find((event) => event.id === toolId && event.status === status);

  // Validate LogEvent schema and exact renderEvents() baseline equality.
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

  assert.deepEqual(byKey("t-read", "completed"), {
    type: "tool", nativeTurnId: id, id: "t-read", title: "Read", status: "completed",
    kind: "read", summary: "/work/a.ts L10-34", paths: ["/work/a.ts"],
  });
  assert.deepEqual(byKey("t-edit", "completed"), {
    type: "tool", nativeTurnId: id, id: "t-edit", title: "Edit", status: "completed",
    kind: "edit", summary: "/work/edit.ts", paths: ["/work/edit.ts"],
    lines: { added: 3, removed: 1 },
  });
  assert.deepEqual(byKey("t-multi", "completed"), {
    type: "tool", nativeTurnId: id, id: "t-multi", title: "MultiEdit", status: "completed",
    kind: "edit", summary: "/work/multi.ts", paths: ["/work/multi.ts"],
    lines: { added: 2, removed: 2 },
  });
  assert.deepEqual(byKey("t-write", "completed"), {
    type: "tool", nativeTurnId: id, id: "t-write", title: "Write", status: "completed",
    kind: "edit", summary: "/work/write.ts", paths: ["/work/write.ts"],
    lines: { added: 2, removed: 0 },
  });
  assert.deepEqual(byKey("t-nb", "completed"), {
    type: "tool", nativeTurnId: id, id: "t-nb", title: "NotebookEdit", status: "completed",
    kind: "edit", summary: "/work/nb.ipynb", paths: ["/work/nb.ipynb"],
  });
  assert.deepEqual(byKey("t-bash-test", "failed"), {
    type: "tool", nativeTurnId: id, id: "t-bash-test", title: "Bash", status: "failed",
    kind: "test", summary: "npm test", exitCode: 2,
    tests: { passed: 2, failed: 1, total: 3 },
  });
  assert.deepEqual(byKey("t-bash-run", "completed"), {
    type: "tool", nativeTurnId: id, id: "t-bash-run", title: "Bash", status: "completed",
    kind: "run", summary: "git diff",
  });
  assert.deepEqual(byKey("t-bash-unk", "completed"), {
    type: "tool", nativeTurnId: id, id: "t-bash-unk", title: "Bash", status: "completed",
    kind: "run",
  });
  assert.deepEqual(byKey("t-grep", "completed"), {
    type: "tool", nativeTurnId: id, id: "t-grep", title: "Grep", status: "completed",
    kind: "search", summary: "in /work/src", paths: ["/work/src"],
  });
  assert.deepEqual(byKey("t-glob", "completed"), {
    type: "tool", nativeTurnId: id, id: "t-glob", title: "Glob", status: "completed",
    kind: "search", summary: "in /work/test", paths: ["/work/test"], durationMs: 27,
  });
  assert.deepEqual(byKey("t-fetch", "completed"), {
    type: "tool", nativeTurnId: id, id: "t-fetch", title: "WebFetch", status: "completed",
    kind: "web", summary: "https://example.test:8443",
  });
  assert.deepEqual(byKey("t-search", "completed"), {
    type: "tool", nativeTurnId: id, id: "t-search", title: "WebSearch", status: "completed",
    kind: "web",
  });
  assert.deepEqual(byKey("t-agent", "completed"), {
    type: "tool", nativeTurnId: id, id: "t-agent", title: "Agent", status: "completed",
    kind: "agent",
  });
  assert.deepEqual(byKey("t-task", "completed"), {
    type: "tool", nativeTurnId: id, id: "t-task", title: "Task", status: "completed",
    kind: "agent",
  });
  assert.deepEqual(byKey("t-mcp", "completed"), {
    type: "tool", nativeTurnId: id, id: "t-mcp", title: "mcp__github__list_prs", status: "completed",
    kind: "other", summary: "github/list_prs",
  });
  assert.deepEqual(byKey("t-other", "completed"), {
    type: "tool", nativeTurnId: id, id: "t-other", title: "CustomTool", status: "completed",
    kind: "other",
  });

  // No sentinel value may appear anywhere in serialized Claude tool events.
  assert.doesNotMatch(JSON.stringify(tools), /PRIVATE_|user:pass|frag/);
});

test("Claude tool enrichment enforces diff/test completeness guards and ignores malformed payloads", async (t) => {
  const f = fixture(t);
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "guards", id);

  const pushStart = (blocks: Array<{ id: string; name: string; input: unknown }>) => {
    f.push({
      type: "assistant",
      user_message_uuid: id,
      parent_tool_use_id: null,
      message: {
        model: "claude-actual",
        content: blocks.map((b) => ({ type: "tool_use", ...b })),
      },
    });
  };
  const pushResults = (
    blocks: Array<{ tool_use_id: string; content?: unknown; is_error?: boolean }>,
    toolUseResult?: unknown,
  ) => {
    f.push({
      type: "user",
      user_message_uuid: id,
      parent_tool_use_id: null,
      ...(toolUseResult !== undefined ? { tool_use_result: toolUseResult } : {}),
      message: {
        role: "user",
        content: blocks.map((b) => ({ type: "tool_result", ...b })),
      },
    });
  };

  const validPatch = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ["-old", "+new1", "+new2"] }];
  const twoSuiteCargo = [
    "test result: ok. 5 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out",
    "test result: FAILED. 4 passed; 1 failed; 1 ignored; 0 measured; 0 filtered out",
  ].join("\n");

  // 1. Write timeout / oversized originalFile: null update with empty structuredPatch -> omit lines.
  pushStart([{ id: "w-empty", name: "Write", input: { file_path: "/work/big.txt", content: "x\ny\nz\n" } }]);
  pushResults([{ tool_use_id: "w-empty" }], {
    type: "update", filePath: "/work/big.txt", content: "x\ny\nz\n", originalFile: null, structuredPatch: [],
  });

  // 2. Staged edit -> omit lines.
  pushStart([{ id: "e-staged", name: "Edit", input: { file_path: "/work/s.ts" } }]);
  pushResults([{ tool_use_id: "e-staged" }], { filePath: "/work/s.ts", staged: true, structuredPatch: validPatch });

  // 3. Error edit -> status failed, omit lines.
  pushStart([{ id: "e-err", name: "Edit", input: { file_path: "/work/e.ts" } }]);
  pushResults([{ tool_use_id: "e-err", is_error: true, content: "Edit failed" }], {
    filePath: "/work/e.ts", structuredPatch: validPatch,
  });

  // 4. Mismatched filePath -> omit lines.
  pushStart([{ id: "e-mismatch", name: "Edit", input: { file_path: "/work/a.ts" } }]);
  pushResults([{ tool_use_id: "e-mismatch" }], { filePath: "/work/b.ts", structuredPatch: validPatch });

  // 5. Detached tool call -> omit lines.
  pushStart([{ id: "e-detached", name: "Edit", input: { file_path: "/work/d.ts" } }]);
  pushResults([{ tool_use_id: "e-detached" }], { detachedToolCall: true, structuredPatch: validPatch });

  // 6. Multi-tool_result user frame -> frame-level tool_use_result must NOT attach to either block.
  pushStart([
    { id: "e-multi-1", name: "Edit", input: { file_path: "/work/m1.ts" } },
    { id: "e-multi-2", name: "Edit", input: { file_path: "/work/m2.ts" } },
  ]);
  pushResults(
    [{ tool_use_id: "e-multi-1" }, { tool_use_id: "e-multi-2" }],
    { filePath: "/work/m1.ts", structuredPatch: validPatch },
  );

  // 7. Complete two-suite cargo test BashOutput -> sums both suites.
  pushStart([{ id: "b-cargo-full", name: "Bash", input: { command: "cargo test --workspace" } }]);
  pushResults([{ tool_use_id: "b-cargo-full" }], {
    stdout: twoSuiteCargo, stderr: "", interrupted: false,
  });

  // 8. Partial two-suite cargo test with persistedOutputPath/persistedOutputSize -> omit tests,
  // even when nested `Tests: 2 passed` appears in stdout.
  pushStart([{ id: "b-cargo-persisted", name: "Bash", input: { command: "cargo test --workspace" } }]);
  pushResults([{ tool_use_id: "b-cargo-persisted" }], {
    stdout: `Tests: 2 passed\n${twoSuiteCargo}`, stderr: "", interrupted: false,
    persistedOutputPath: "/tmp/out.txt", persistedOutputSize: 98765,
  });

  // 9. Interrupted, backgrounded, or timed-out Bash -> skip tests even for single-summary pytest.
  pushStart([{ id: "b-int", name: "Bash", input: { command: "pytest -q" } }]);
  pushResults([{ tool_use_id: "b-int" }], {
    stdout: "5 passed in 0.40s", stderr: "", interrupted: true,
  });
  pushStart([{ id: "b-bg", name: "Bash", input: { command: "pytest -q" } }]);
  pushResults([{ tool_use_id: "b-bg" }], {
    stdout: "5 passed in 0.40s", stderr: "", interrupted: false, backgroundTaskId: "bg-1",
  });
  pushStart([{ id: "b-timeout", name: "Bash", input: { command: "pytest -q" } }]);
  pushResults([{ tool_use_id: "b-timeout" }], {
    stdout: "5 passed in 0.40s", stderr: "", interrupted: false, timedOutAfterMs: 30000,
  });

  // 10. Bash error with text-block content array -> parses exitCode.
  pushStart([{ id: "b-err-blocks", name: "Bash", input: { command: "git status" } }]);
  pushResults([{
    tool_use_id: "b-err-blocks",
    is_error: true,
    content: [{ type: "text", text: "Exit code 127\ncommand not found" }],
  }]);

  // 11. Malformed optional payloads do not fail stream.
  pushStart([
    { id: "m-read", name: "Read", input: { file_path: "/work/r.ts", offset: -5, limit: 10 } },
    { id: "m-edit", name: "Edit", input: null },
    { id: "m-glob", name: "Glob", input: { path: "/work" } },
    { id: "m-bash", name: "Bash", input: { command: "pytest" } },
  ]);
  pushResults([{ tool_use_id: "m-read" }], "bad-result");
  pushResults([{ tool_use_id: "m-edit" }], { gitDiff: { additions: -1, deletions: 2 }, structuredPatch: [null] });
  pushResults([{ tool_use_id: "m-glob" }], { durationMs: 1.5, numFiles: 1, filenames: [] });
  pushResults([{ tool_use_id: "m-bash" }], "not-an-object");

  f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false });
  await setImmediate();

  assert.deepEqual(f.endings(), [{ type: "turn.ended", nativeTurnId: id, status: "completed" }]);

  const tools = f.events.filter((event): event is Extract<SessionEvent, { type: "tool" }> => event.type === "tool");
  for (const [index, event] of tools.entries()) {
    LogEvent.parse({ seq: index + 1, at: "2026-11-28T00:00:00.000Z", ...event });
  }
  const done = (toolId: string) => tools.find((event) => event.id === toolId && event.status !== "started");

  for (const toolId of ["w-empty", "e-staged", "e-err", "e-mismatch", "e-detached", "e-multi-1", "e-multi-2"]) {
    assert.equal(done(toolId)?.lines, undefined, `${toolId} must omit lines`);
  }
  assert.equal(done("e-err")?.status, "failed");

  assert.deepEqual(done("b-cargo-full")?.tests, { passed: 9, failed: 1, skipped: 2, total: 12 });
  assert.equal(done("b-cargo-persisted")?.tests, undefined);
  assert.equal(done("b-int")?.tests, undefined);
  assert.equal(done("b-bg")?.tests, undefined);
  assert.equal(done("b-timeout")?.tests, undefined);
  assert.equal(done("b-err-blocks")?.exitCode, 127);
  assert.equal(done("b-err-blocks")?.status, "failed");

  assert.equal(done("m-read")?.summary, "/work/r.ts");
  assert.equal(done("m-edit")?.lines, undefined);
  assert.equal(done("m-glob")?.durationMs, undefined);
  assert.equal(done("m-bash")?.tests, undefined);
});

test("out-of-range optional metrics are omitted without failing the Claude stream", async (t) => {
  const f = fixture(t);
  const eventLog = new EventLog(f.spec.jobDir);
  f.onEmit((event) => {
    if (event.type === "tool" || event.type === "message" || event.type === "model") {
      eventLog.append(event);
    }
  });
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "overflow", id);

  const pushTool = (
    toolId: string,
    name: string,
    input: unknown,
    toolUseResult?: unknown,
  ) => {
    f.push({
      type: "assistant",
      user_message_uuid: id,
      parent_tool_use_id: null,
      message: { model: "claude-actual", content: [{ type: "tool_use", id: toolId, name, input }] },
    });
    f.push({
      type: "user",
      user_message_uuid: id,
      parent_tool_use_id: null,
      ...(toolUseResult !== undefined ? { tool_use_result: toolUseResult } : {}),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId }] },
    });
  };

  pushTool("b-jest-overflow", "Bash", { command: "npx jest" }, {
    stdout: "Test Suites: 1 passed, 1 total\nTests: 9007199254740992 passed, 9007199254740992 total\nTime: 0.1 s\n",
    stderr: "",
    interrupted: false,
  });
  pushTool("b-cargo-overflow", "Bash", { command: "cargo test" }, {
    stdout: [
      "test result: ok. 9007199254740990 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out",
      "test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out",
    ].join("\n"),
    stderr: "",
    interrupted: false,
  });
  pushTool("r-next", "Read", { file_path: "/work/next.ts" });
  f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false });
  await setImmediate();

  assert.deepEqual(f.endings(), [{ type: "turn.ended", nativeTurnId: id, status: "completed" }]);
  assert.equal(f.events.some((event) => event.type === "exited"), false);

  const logged = readEvents(f.spec.jobDir).filter(
    (event): event is Extract<LogEvent, { type: "tool" }> => event.type === "tool",
  );
  const done = (toolId: string) => logged.find((event) => event.id === toolId && event.status === "completed");

  assert.equal(done("b-jest-overflow")?.summary, "jest");
  assert.equal(done("b-jest-overflow")?.tests, undefined);
  assert.equal(done("b-cargo-overflow")?.summary, "cargo test");
  assert.equal(done("b-cargo-overflow")?.tests, undefined);

  // The next event after out-of-range optional metrics must still arrive and log cleanly.
  assert.equal(done("r-next")?.summary, "/work/next.ts");
  assert.deepEqual(done("r-next")?.paths, ["/work/next.ts"]);
});

test("Claude sets noMatches only for confirmed zero-match search results (R11) and parses failed Node 26 runs (R12)", async (t) => {
  const f = fixture(t);
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "no-matches", id);

  const callTool = (
    toolId: string,
    name: string,
    input: unknown,
    result: { content?: unknown; is_error?: boolean; tool_use_result?: unknown } = {},
  ) => {
    f.push({
      type: "assistant",
      user_message_uuid: id,
      parent_tool_use_id: null,
      message: { model: "claude-actual", content: [{ type: "tool_use", id: toolId, name, input }] },
    });
    f.push({
      type: "user",
      user_message_uuid: id,
      parent_tool_use_id: null,
      ...(result.tool_use_result !== undefined ? { tool_use_result: result.tool_use_result } : {}),
      message: {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: toolId,
          ...(result.content !== undefined ? { content: result.content } : {}),
          ...(result.is_error !== undefined ? { is_error: result.is_error } : {}),
        }],
      },
    });
  };

  callTool("g-empty-files", "Grep", { path: "/work/src", pattern: "nope" }, {
    tool_use_result: { mode: "files_with_matches", numFiles: 0, filenames: [] },
  });
  callTool("g-empty-content", "Grep", { path: "/work/src", pattern: "nope" }, {
    tool_use_result: { mode: "content", numFiles: 0, filenames: [], content: "", numLines: 0 },
  });
  callTool("g-hit", "Grep", { path: "/work/src", pattern: "hit" }, {
    tool_use_result: { mode: "files_with_matches", numFiles: 1, filenames: ["/work/src/a.ts"] },
  });
  callTool("g-err", "Grep", { path: "/work/missing", pattern: "hit" }, {
    is_error: true,
    content: "No such file or directory",
    tool_use_result: { mode: "files_with_matches", numFiles: 0, filenames: [] },
  });
  callTool("g-timeout", "Grep", { path: "/work/src", pattern: "slow" }, {
    tool_use_result: { mode: "files_with_matches", numFiles: 0, filenames: [], timedOut: true },
  });
  callTool("glob-empty", "Glob", { path: "/work/src", pattern: "*.nope" }, {
    tool_use_result: { durationMs: 15, numFiles: 0, filenames: [], truncated: false },
  });
  callTool("glob-truncated", "Glob", { path: "/work/src", pattern: "*.nope" }, {
    tool_use_result: { durationMs: 15, numFiles: 0, filenames: [], truncated: true },
  });
  callTool("bash-exit1", "Bash", { command: "ls /missing" }, {
    is_error: true,
    content: "Exit code 1\nls: /missing: No such file or directory",
  });
  callTool("node-fail", "Bash", { command: "node --test test/a.test.ts" }, {
    is_error: true,
    content: "Exit code 1",
    tool_use_result: {
      stdout: [
        "✖ boom (1.0ms)",
        "ℹ tests 1",
        "ℹ suites 0",
        "ℹ pass 0",
        "ℹ fail 1",
        "ℹ cancelled 0",
        "ℹ skipped 0",
        "ℹ todo 0",
        "ℹ duration_ms 5.2",
        "",
        "✖ failing tests:",
        "",
        "test at test/a.test.ts:1:1",
        "✖ boom (1.0ms)",
        "  AssertionError [ERR_ASSERTION]: 1 !== 2",
      ].join("\n"),
      stderr: "",
      interrupted: false,
    },
  });

  f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false });
  await setImmediate();

  const tools = f.events.filter((event): event is Extract<SessionEvent, { type: "tool" }> => event.type === "tool");
  for (const [index, event] of tools.entries()) {
    LogEvent.parse({ seq: index + 1, at: "2026-11-28T00:00:00.000Z", ...event });
  }
  const done = (toolId: string) => tools.find((event) => event.id === toolId && event.status !== "started");

  assert.equal(done("g-empty-files")?.noMatches, true);
  assert.equal(done("g-empty-content")?.noMatches, true);
  assert.equal(done("g-hit")?.noMatches, undefined);
  assert.equal(done("g-err")?.status, "failed");
  assert.equal(done("g-err")?.noMatches, undefined);
  assert.equal(done("g-timeout")?.noMatches, undefined);
  assert.equal(done("glob-empty")?.noMatches, true);
  assert.equal(done("glob-empty")?.durationMs, 15);
  assert.equal(done("glob-truncated")?.noMatches, undefined);
  assert.equal(done("bash-exit1")?.status, "failed");
  assert.equal(done("bash-exit1")?.exitCode, 1);
  assert.equal(done("bash-exit1")?.noMatches, undefined);
  assert.deepEqual(done("node-fail")?.tests, { passed: 0, failed: 1, skipped: 0, total: 1 });
});

const fastModels: ModelInfo[] = [{ value: "opus", resolvedModel: "claude-opus", displayName: "Opus", description: "t", supportsFastMode: true }];
const fastOn = async () => ({ fast_mode_state: "on" });

test("ordinary launches pass no settings and never call initializationResult", async (t) => {
  const f = fixture(t, plan, {}, undefined, { init: fastOn });
  const ready = await f.session.open();
  assert.equal(Object.hasOwn(f.options, "settings"), false);
  assert.equal(f.initCalls, 0);
  assert.equal(Object.hasOwn(ready, "speed"), false);
  assert.equal(Object.hasOwn(f.spec, "speed"), false);
  const id = randomUUID();
  await f.session.startTurn(1, "x", id);
  f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false, fast_mode_state: "off" });
  await setImmediate();
  assert.deepEqual(f.endings().at(-1), { type: "turn.ended", nativeTurnId: id, status: "completed" });
});

test("explicit null speed behaves like no speed", async (t) => {
  const f = fixture(t, plan, { speed: undefined }, undefined, { init: fastOn });
  await f.session.open();
  assert.equal(Object.hasOwn(f.options, "settings"), false);
  assert.equal(f.initCalls, 0);
});

test("fast speed passes flag settings, verifies init and confirms on the result", async (t) => {
  const f = fixture(t, plan, { speed: "fast", model: "opus" }, fastModels, { init: fastOn });
  const ready = await f.session.open();
  assert.deepEqual(f.options.settings, { fastMode: true });
  assert.equal(f.initCalls, 1);
  assert.equal(ready.speed, "fast");
  const id = randomUUID();
  const started = await f.session.startTurn(1, "x", id);
  assert.equal(started.effective.fastMode, true);
  f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false, fast_mode_state: "on" });
  await setImmediate();
  assert.deepEqual(f.endings().at(-1), { type: "turn.ended", nativeTurnId: id, status: "completed", speed: "fast" });
});

test("any speed other than fast is invalid", async (t) => {
  const f = fixture(t, plan, { speed: "priority" }, undefined, { init: fastOn });
  await assert.rejects(f.session.open(), (error) => rejectsAs(error, "invalid_speed"));
  assert.equal(f.initCalls, 0);
  assert.deepEqual(f.prompts, []);
});

test("fast mode that is not on fails before any prompt", async (t) => {
  const cases: [Parameters<typeof fixture>[3], { fast_mode_state?: string; fast_mode_disabled_reason?: string }, RegExp, boolean, Partial<HostSpec>?][] = [
    [fastModels, { fast_mode_state: "off", fast_mode_disabled_reason: "extra_usage_disabled" }, /extra usage/, false],
    [fastModels, { fast_mode_state: "off", fast_mode_disabled_reason: "sdk_opt_in_required" }, /sdk_opt_in_required/, false],
    [fastModels, { fast_mode_state: "off", fast_mode_disabled_reason: "free" }, /not available on this plan/, false],
    [fastModels, { fast_mode_state: "off", fast_mode_disabled_reason: "pending" }, /pending/, true],
    [fastModels, { fast_mode_state: "cooldown" }, /cooling down/, true],
    [[{ value: "opus", resolvedModel: "claude-opus", displayName: "O", description: "t", supportsFastMode: true }],
      { fast_mode_state: "off", fast_mode_disabled_reason: "model_not_allowed" }, /not offered/, false],
    // An explicit account reason wins over advisory model support.
    [[{ value: "opus", resolvedModel: "claude-opus", displayName: "O", description: "t", supportsFastMode: false }],
      { fast_mode_state: "off", fast_mode_disabled_reason: "extra_usage_disabled" }, /extra usage/, false],
    [[{ value: "opus", resolvedModel: "claude-opus", displayName: "O", description: "t", supportsFastMode: false }],
      { fast_mode_state: "off" }, /claude-opus does not offer fast mode/, false],
    [fastModels, {}, /missing/, false],
  ];
  for (const [models, init, pattern, retryable] of cases) {
    const f = fixture(t, plan, { speed: "fast", model: "opus" }, models, { init: async () => init });
    await assert.rejects(f.session.open(), (error) => {
      const failure = Failure.parse(error);
      return failure.class === "model_unavailable" && failure.code === "speed_unavailable"
        && failure.retryable === retryable && pattern.test(failure.message);
    }, JSON.stringify(init));
    await f.inputDone();
    assert.deepEqual(f.prompts, []);
  }
});

test("a stream failure settles a pending initializationResult", async (t) => {
  const never = new Promise<{ fast_mode_state?: string }>(() => {});
  const f = fixture(t, plan, { speed: "fast" }, undefined, { init: () => never });
  const opening = f.session.open();
  await setImmediate();
  f.fail();
  await assert.rejects(opening, (error) => Failure.safeParse(error).data?.class === "transport");
  assert.deepEqual(f.prompts, []);
});

test("fast flag settings pass the writable check but unsafe roots still fail", async (t) => {
  const state = mkdtempSync(join(realpathSync(tmpdir()), "rex-state-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const paths = { stateDir: state, hostDir: join(state, "host") };
  mkdirSync(paths.hostDir);
  const safe = { fastMode: true };
  const withSources = (...sources: { source: string; settings: Record<string, unknown> }[]) =>
    async () => ({ effective: {}, sources });
  const ok = fixture(t, plan, { speed: "fast", ...paths }, undefined, {
    init: fastOn, getSettings: withSources({ source: "flagSettings", settings: safe }),
  });
  assert.equal((await ok.session.open()).speed, "fast");
  for (const source of ["flagSettings", "policySettings"]) {
    const bad = fixture(t, plan, { speed: "fast", ...paths }, undefined, {
      init: fastOn,
      getSettings: withSources(
        { source: "flagSettings", settings: safe },
        { source, settings: { permissions: { additionalDirectories: [state] } } },
      ),
    });
    await assert.rejects(bad.session.open(), (error) => rejectsAs(error, "claude_host_state_writable"), source);
    assert.deepEqual(bad.prompts, []);
  }
});

test("a fallback notification or non-on result state does not claim fast", async (t) => {
  const run = async (frames: unknown[], result: Record<string, unknown>) => {
    // A known refusal blocks follow-up turns, so each case gets its own session.
    const f = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
    await f.session.open();
    const id = randomUUID();
    await f.session.startTurn(1, "x", id);
    for (const frame of frames) f.push(frame);
    f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false, ...result });
    await setImmediate();
    return f.endings().at(-1)!;
  };
  const note = { type: "system", subtype: "notification", key: "fast-mode-fallback", text: "Fast mode credits exhausted, using standard speed", priority: "high", uuid: randomUUID(), session_id: "s" };
  const unrelated = { ...note, key: "other", text: "hello" };
  const a = await run([note], { fast_mode_state: "on" });
  assert.equal(a.status, "failed");
  assert.equal(a.speed, null);
  assert.match(a.speedNote ?? "", /fast mode fallback reported \(Fast mode credits exhausted/);
  assert.equal(a.failure?.code, "speed_downgraded");
  assert.equal(a.failure?.class, "model_unavailable");
  const b = await run([], { fast_mode_state: "cooldown" });
  assert.equal(b.speed, null);
  assert.match(b.speedNote ?? "", /cooldown/);
  assert.equal(b.failure?.retryable, true);
  const c = await run([], { fast_mode_state: "off" });
  assert.equal(c.speed, null);
  assert.equal(c.failure?.retryable, false);
  const d = await run([], {});
  assert.equal(d.speed, null);
  assert.equal(d.failure?.code, "speed_unavailable");
  assert.match(d.speedNote ?? "", /missing/);
  // Fallback tracking is per turn, and unrelated notifications are ignored.
  const e = await run([unrelated], { fast_mode_state: "on" });
  assert.equal(e.status, "completed");
  assert.equal(e.speed, "fast");
});

test("mixed response speeds fail as downgraded with no confirmed speed", async (t) => {
  const f = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "x", id);
  f.push({ type: "assistant", parent_tool_use_id: null, user_message_uuid: id, uuid: randomUUID(), session_id: "s",
    message: { model: "claude-opus", content: [], usage: { speed: "standard" } } });
  f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false, fast_mode_state: "on", usage: { speed: "fast" } });
  await setImmediate();
  const end = f.endings().at(-1)!;
  assert.equal(end.status, "failed");
  assert.equal(end.failure?.code, "speed_downgraded");
  assert.equal(end.speed, null);
  assert.match(end.speedNote ?? "", /mixed response speeds \(standard, fast\)/);
});

test("confirmed standard usage with a disabled reason reports standard and names the reason", async (t) => {
  const f = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "x", id);
  f.push({ type: "assistant", parent_tool_use_id: null, user_message_uuid: id, uuid: randomUUID(), session_id: "s",
    message: { model: "claude-opus", content: [], usage: { speed: "standard" } } });
  f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false, fast_mode_state: "off",
    fast_mode_disabled_reason: "extra_usage_disabled", usage: { speed: "standard" } });
  await setImmediate();
  const end = f.endings().at(-1)!;
  assert.equal(end.failure?.code, "speed_downgraded");
  assert.equal(end.speed, "standard");
  assert.match(end.speedNote ?? "", /extra_usage_disabled/);
  assert.match(end.failure?.message ?? "", /extra_usage_disabled/);
});

test("a benign fast mode notification does not fail a confirmed fast turn", async (t) => {
  const f = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "x", id);
  f.push({ type: "system", subtype: "notification", key: "fast-mode", text: "Fast mode is on", priority: "low", uuid: randomUUID(), session_id: "s" });
  f.push({ type: "system", subtype: "notification", key: "fast-mode-enabled", text: "Fast mode enabled", priority: "low", uuid: randomUUID(), session_id: "s" });
  f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false, fast_mode_state: "on" });
  await setImmediate();
  const end = f.endings().at(-1)!;
  assert.equal(end.status, "completed");
  assert.equal(end.speed, "fast");
});

test("missing usage speed with fast_mode_state on still completes as fast", async (t) => {
  const f = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "x", id);
  f.push({ type: "assistant", parent_tool_use_id: null, user_message_uuid: id, uuid: randomUUID(), session_id: "s",
    message: { model: "claude-opus", content: [] } });
  f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false, fast_mode_state: "on" });
  await setImmediate();
  const end = f.endings().at(-1)!;
  assert.equal(end.status, "completed");
  assert.equal(end.speed, "fast");
});

test("a follow-up turn after a speed refusal is refused before any prompt is sent", async (t) => {
  const f = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "x", id);
  f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false, fast_mode_state: "off",
    fast_mode_disabled_reason: "extra_usage_disabled" });
  await setImmediate();
  assert.equal(f.endings().at(-1)?.failure?.code, "speed_downgraded");
  assert.equal(f.prompts.length, 1);
  await assert.rejects(f.session.startTurn(2, "y", randomUUID()), (error) => rejectsAs(error, "speed_downgraded"));
  await setImmediate();
  assert.equal(f.prompts.length, 1);
});

const notice = (key: string, text: string) => ({ type: "system", subtype: "notification", key, text, priority: "high", uuid: randomUUID(), session_id: "s" });

test("fast-mode refusal on an interrupted or API-error result still blocks the next turn", async (t) => {
  const cases: [Record<string, unknown>, string][] = [
    [{ subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" }, "interrupted"],
    [{ subtype: "success", is_error: true, api_error_status: 429 }, "failed"],
  ];
  for (const [extra, status] of cases) {
    const f = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
    await f.session.open();
    const id = randomUUID();
    await f.session.startTurn(1, "x", id);
    f.push({ type: "result", user_message_uuid: id, fast_mode_state: "off", fast_mode_disabled_reason: "extra_usage_disabled", ...extra });
    await setImmediate();
    assert.equal(f.endings().at(-1)?.status, status);
    assert.equal(f.prompts.length, 1);
    await assert.rejects(f.session.startTurn(2, "y", randomUUID()), (error) => rejectsAs(error, "speed_downgraded"));
    await setImmediate();
    assert.equal(f.prompts.length, 1);
  }
});

test("an idle fast-mode downgrade notice refuses the next turn, a recovery notice does not", async (t) => {
  const f = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
  await f.session.open();
  f.push(notice("fast-mode-cooldown-expired", "Fast limit reset · now using fast mode"));
  await setImmediate();
  const id = randomUUID();
  await f.session.startTurn(1, "x", id);
  f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false, fast_mode_state: "on" });
  await setImmediate();
  assert.equal(f.endings().at(-1)?.status, "completed");
  f.push(notice("fast-mode-disabled", "Fast mode credits exhausted"));
  await setImmediate();
  await assert.rejects(f.session.startTurn(2, "y", randomUUID()), (error) => rejectsAs(error, "speed_downgraded"));
  await setImmediate();
  assert.equal(f.prompts.length, 1);
});

test("a cooldown recovery notice keeps the turn fast and does not block follow-ups", async (t) => {
  const f = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "x", id);
  f.push(notice("fast-mode-cooldown-expired", "Fast limit reset · now using fast mode"));
  f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false, fast_mode_state: "on" });
  await setImmediate();
  const end = f.endings().at(-1)!;
  assert.equal(end.status, "completed");
  assert.equal(end.speed, "fast");
  await f.session.startTurn(2, "y", randomUUID());
  await setImmediate();
  assert.equal(f.prompts.length, 2);
});

test("a paused cooldown notice fails the turn and blocks follow-ups", async (t) => {
  const f = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "x", id);
  f.push(notice("fast-mode-cooldown", "Fast mode paused, credits exhausted"));
  f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false, fast_mode_state: "on" });
  await setImmediate();
  assert.equal(f.endings().at(-1)?.failure?.code, "speed_downgraded");
  await assert.rejects(f.session.startTurn(2, "y", randomUUID()), (error) => rejectsAs(error, "speed_downgraded"));
});

test("speedNote does not claim standard speed when usage was fast, and names mixed speeds directly", async (t) => {
  const f = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "x", id);
  f.push({ type: "assistant", parent_tool_use_id: null, user_message_uuid: id, uuid: randomUUID(), session_id: "s",
    message: { model: "claude-opus", content: [], usage: { speed: "fast" } } });
  f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false, fast_mode_state: "cooldown", usage: { speed: "fast" } });
  await setImmediate();
  const end = f.endings().at(-1)!;
  assert.equal(end.speed, null);
  assert.match(end.speedNote ?? "", /fast mode cooldown/);
  assert.doesNotMatch(end.speedNote ?? "", /standard/);
  assert.doesNotMatch(end.failure?.message ?? "", /standard/);

  const g = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
  await g.session.open();
  const id2 = randomUUID();
  await g.session.startTurn(1, "x", id2);
  g.push({ type: "assistant", parent_tool_use_id: null, user_message_uuid: id2, uuid: randomUUID(), session_id: "s",
    message: { model: "claude-opus", content: [], usage: { speed: "standard" } } });
  g.push({ type: "result", subtype: "success", user_message_uuid: id2, is_error: false, fast_mode_state: "on", usage: { speed: "fast" } });
  await setImmediate();
  const mixed = g.endings().at(-1)!;
  assert.match(mixed.speedNote ?? "", /^mixed response speeds \(standard, fast\)/);
  assert.doesNotMatch(mixed.speedNote ?? "", /fell back/);
});

test("active downgrade notice blocks follow-ups even when the turn ends as error or interrupted without speed fields", async (t) => {
  for (const kind of ["interrupted", "error"] as const) {
    const f = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
    await f.session.open();
    const id = randomUUID();
    await f.session.startTurn(1, "x", id);
    f.push(notice("fast-mode-disabled", "Fast mode disabled"));
    if (kind === "interrupted") {
      f.push({ type: "result", subtype: "error_during_execution", user_message_uuid: id, is_error: true, terminal_reason: "aborted_streaming" });
    } else {
      f.push({ type: "result", subtype: "error_during_execution", user_message_uuid: id, is_error: true, api_error_status: 429 });
    }
    await setImmediate();
    assert.equal(f.endings().at(-1)!.status, kind === "interrupted" ? "interrupted" : "failed");
    await assert.rejects(f.session.startTurn(2, "again", randomUUID()), (error) => rejectsAs(error, "speed_downgraded"));
    assert.equal(f.prompts.length, 1);
  }
});

test("cooldown pause mentioning rate limit resets is still a downgrade, and disabled reason without off state does not claim fast or off", async (t) => {
  const f = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "x", id);
  f.push(notice("fast-mode-cooldown", "Fast mode paused until the rate limit resets"));
  f.push({ type: "result", subtype: "success", user_message_uuid: id, is_error: false, fast_mode_state: "on", usage: { speed: "fast" } });
  await setImmediate();
  assert.equal(f.endings().at(-1)!.status, "failed");
  assert.equal(f.endings().at(-1)!.failure?.code, "speed_downgraded");

  const g = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
  await g.session.open();
  const id2 = randomUUID();
  await g.session.startTurn(1, "x", id2);
  g.push({ type: "result", subtype: "success", user_message_uuid: id2, is_error: false, fast_mode_state: "on", fast_mode_disabled_reason: "extra_usage_disabled" });
  await setImmediate();
  assert.equal(g.endings().at(-1)!.status, "failed");
  assert.match(g.endings().at(-1)!.speedNote ?? "", /extra_usage_disabled/);

  const h = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
  await h.session.open();
  const id3 = randomUUID();
  await h.session.startTurn(1, "x", id3);
  h.push({ type: "result", subtype: "success", user_message_uuid: id3, is_error: false, fast_mode_disabled_reason: "extra_usage_disabled" });
  await setImmediate();
  assert.equal(h.endings().at(-1)!.status, "failed");
  assert.doesNotMatch(h.endings().at(-1)!.speedNote ?? "", /\boff\b/);
  assert.match(h.endings().at(-1)!.speedNote ?? "", /unavailable: extra_usage_disabled/);

  const k = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
  await k.session.open();
  const id4 = randomUUID();
  await k.session.startTurn(1, "x", id4);
  k.push(notice("fast-mode", "Fast mode cooldown expired"));
  k.push({ type: "result", subtype: "success", user_message_uuid: id4, is_error: false, fast_mode_state: "on", usage: { speed: "fast" } });
  await setImmediate();
  assert.equal(k.endings().at(-1)!.status, "completed");
  assert.equal(k.endings().at(-1)!.speed, "fast");
  k.push(notice("fast-mode", "Fast mode cooldown expired"));
  const id5 = randomUUID();
  await k.session.startTurn(2, "y", id5);
  k.push({ type: "result", subtype: "success", user_message_uuid: id5, is_error: false, fast_mode_state: "on", usage: { speed: "fast" } });
  await setImmediate();
  assert.equal(k.endings().at(-1)!.status, "completed");
  assert.equal(k.endings().at(-1)!.speed, "fast");
});

const reply = (ids: string[], extra: Record<string, unknown> = {}) =>
  ({ type: "result", subtype: "success", user_message_uuid: ids[0], user_message_uuids: ids, is_error: false, ...extra });
const aborted = { terminal_reason: "aborted_tools", is_error: true };
const rejectsSteer = (f: ReturnType<typeof fixture>, nativeTurnId: string, id: string) =>
  assert.rejects(f.session.steer(nativeTurnId, "more", id), (error) => error instanceof SteerRefused);

async function started(t: TestContext, extra: Parameters<typeof fixture>[4] = {}) {
  const f = fixture(t, plan, {}, undefined, extra);
  await f.session.open();
  const c1 = randomUUID();
  await f.session.startTurn(1, "first", c1);
  const c2 = randomUUID();
  return { f, c1, c2 };
}

test("steer pushes a priority next user message, and a folded result ends the turn once", async (t) => {
  const { f, c1, c2 } = await started(t);
  await f.session.steer(c1, "more", c2);
  await setImmediate();
  assert.deepEqual(f.prompts[1], {
    type: "user", uuid: c2, parent_tool_use_id: null, message: { role: "user", content: "more" }, priority: "next",
  });
  f.push(reply([c1, c2]));
  await setImmediate();
  assert.deepEqual(f.endings().map((event) => [event.nativeTurnId, event.status]), [[c1, "completed"]]);
});

test("a steer that misses the fold runs inside the same host turn and its result ends it", async (t) => {
  const { f, c1, c2 } = await started(t);
  await f.session.steer(c1, "more", c2);
  f.push(reply([c1]));
  await setImmediate();
  assert.deepEqual(f.endings(), []);
  f.push({
    type: "assistant", user_message_uuids: [c2], parent_tool_use_id: null,
    message: { model: "claude-actual", content: [{ type: "text", text: "second" }] },
  });
  await setImmediate();
  assert.ok(f.events.some((event) => event.type === "message" && event.nativeTurnId === c1 && event.text === "second"));
  f.push(reply([c2]));
  await setImmediate();
  assert.deepEqual(f.endings().map((event) => [event.nativeTurnId, event.status]), [[c1, "completed"]]);
});

test("replayed, older, and non-result frames do not cover a steer", async (t) => {
  const { f, c1, c2 } = await started(t);
  await f.session.steer(c1, "more", c2);
  f.push(reply([c1]));
  f.push(reply([randomUUID()]));
  f.push({
    type: "assistant", user_message_uuids: [c2], parent_tool_use_id: null,
    message: { model: "claude-actual", content: [] },
  });
  f.push(reply([c1]));
  await setImmediate();
  assert.deepEqual(f.endings(), []);
  f.push(reply([c2]));
  await setImmediate();
  assert.equal(f.endings().length, 1);
});

test("a steer for another turn, after the turn ended, or with a bad command ID is refused and pushes nothing", async (t) => {
  const { f, c1, c2 } = await started(t);
  await setImmediate();
  await rejectsSteer(f, randomUUID(), c2);
  await rejectsSteer(f, c1, "not-a-uuid");
  await rejectsSteer(f, c1, c1);
  f.push(reply([c1]));
  await setImmediate();
  assert.equal(f.endings().length, 1);
  await rejectsSteer(f, c1, c2);
  await setImmediate();
  assert.equal(f.prompts.length, 1);
});

test("an interrupt drops a steer the SDK has not pulled and never asks to cancel it", async (t) => {
  const cancel = async () => true;
  const f = fixture(t, plan, {}, undefined, { cancel });
  await f.session.open();
  f.allowPulls(1);
  const c1 = randomUUID();
  const c2 = randomUUID();
  await f.session.startTurn(1, "first", c1);
  await setImmediate();
  await f.session.steer(c1, "more", c2);
  await setImmediate();
  assert.deepEqual(f.prompts.map((prompt) => prompt.uuid), [c1]);
  await f.session.interrupt();
  await rejectsSteer(f, c1, randomUUID());
  f.allowPulls(Infinity);
  await setImmediate();
  assert.deepEqual(f.cancels, []);
  assert.deepEqual(f.prompts.map((prompt) => prompt.uuid), [c1]);
  f.push(reply([c1], aborted));
  await setImmediate();
  assert.deepEqual(f.endings().map((event) => [event.nativeTurnId, event.status]), [[c1, "interrupted"]]);
});

test("a cancelled steer lets an interrupted or failed result end the turn", async (t) => {
  const interrupted = await started(t, { cancel: async () => true });
  await interrupted.f.session.steer(interrupted.c1, "more", interrupted.c2);
  await setImmediate();
  await interrupted.f.session.interrupt();
  assert.deepEqual(interrupted.f.cancels, [interrupted.c2]);
  interrupted.f.push(reply([interrupted.c1], aborted));
  await setImmediate();
  assert.deepEqual(interrupted.f.endings().map((event) => event.status), ["interrupted"]);

  const failed = await started(t, { cancel: async () => true });
  await failed.f.session.steer(failed.c1, "more", failed.c2);
  await setImmediate();
  failed.f.push(reply([failed.c1], { is_error: true }));
  await setImmediate();
  assert.deepEqual(failed.f.cancels, [failed.c2]);
  assert.deepEqual(failed.f.endings().map((event) => [event.nativeTurnId, event.status]), [[failed.c1, "failed"]]);
});

test("a steer that cannot be cancelled keeps the turn open until a result covers it", async (t) => {
  for (const cancel of [async () => false, undefined, async (): Promise<boolean> => { throw new Error("gone"); }]) {
    const { f, c1, c2 } = await started(t, cancel ? { cancel } : {});
    await f.session.steer(c1, "more", c2);
    await setImmediate();
    await f.session.interrupt();
    f.push(reply([c1], aborted));
    await setImmediate();
    assert.deepEqual(f.endings(), []);
    await assert.rejects(f.session.startTurn(2, "second", randomUUID()), /already active/);
    f.request(async () => ({ kind: "approve" }));
    await f.tool("Bash", { command: "true" });
    assert.equal(f.requests.at(-1)?.nativeTurnId, c1);
    f.push(reply([c2]));
    await setImmediate();
    assert.deepEqual(f.endings().map((event) => [event.nativeTurnId, event.status]), [[c1, "interrupted"]]);
  }
});

test("input that is never covered fails the turn and closes the query after the drain deadline", async (t) => {
  // Long enough that the "not ended yet" check below can't race the deadline on a busy machine.
  const { f, c1, c2 } = await started(t, { cancel: async () => false, drainMs: 300 });
  await f.session.steer(c1, "more", c2);
  await setImmediate();
  await f.session.interrupt();
  f.push(reply([c1], aborted));
  await setImmediate();
  assert.deepEqual(f.endings(), []);
  for (let waited = 0; f.endings().length === 0 && waited < 2000; waited += 10) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(f.endings().map((event) => [event.nativeTurnId, event.status, event.failure?.code]),
    [[c1, "failed", "claude_steer_uncancelled"]]);
  assert.equal(f.closes > 0, true);
});

// A cancelAsyncMessage that waits until the test releases it.
function gatedCancel() {
  let release!: (ok: boolean) => void;
  const gate = new Promise<boolean>((resolve) => { release = resolve; });
  return { cancel: () => gate, release };
}

test("a cancel reply that arrives after a folded result does not interrupt the next turn", async (t) => {
  const g = gatedCancel();
  const { f, c1, c2 } = await started(t, { cancel: g.cancel });
  await f.session.steer(c1, "more", c2);
  await setImmediate();
  const interrupting = f.session.interrupt();
  await setImmediate();
  f.push(reply([c1, c2]));
  await setImmediate();
  assert.equal(f.endings().length, 1);
  await f.session.startTurn(2, "second", randomUUID());
  g.release(false);
  await interrupting;
  assert.equal(f.interrupts, 0);
});

test("the drain deadline starts when the interrupt begins and closes the query if cancellation stalls", async (t) => {
  const g = gatedCancel();
  const { f, c1, c2 } = await started(t, { cancel: g.cancel, drainMs: 20 });
  await f.session.steer(c1, "more", c2);
  await setImmediate();
  void f.session.interrupt().catch(() => {});
  for (let waited = 0; f.endings().length === 0 && waited < 2000; waited += 10) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(f.endings().map((event) => [event.nativeTurnId, event.status, event.failure?.code]),
    [[c1, "failed", "claude_steer_uncancelled"]]);
  assert.equal(f.closes > 0, true);
  g.release(false);
});

test("a final success held while cancellation is pending ends the turn when the cancel succeeds", async (t) => {
  const g = gatedCancel();
  const { f, c1, c2 } = await started(t, { cancel: g.cancel });
  await f.session.steer(c1, "more", c2);
  await setImmediate();
  const interrupting = f.session.interrupt();
  await setImmediate();
  f.push(reply([c1]));
  await setImmediate();
  assert.deepEqual(f.endings(), []);
  g.release(true);
  await interrupting;
  await setImmediate();
  assert.deepEqual(f.endings().map((event) => [event.nativeTurnId, event.status]), [[c1, "completed"]]);
});

test("a cooldown result before the final steer result still fails the host turn as downgraded", async (t) => {
  const f = fixture(t, plan, { speed: "fast" }, undefined, { init: fastOn });
  await f.session.open();
  const c1 = randomUUID();
  const c2 = randomUUID();
  await f.session.startTurn(1, "x", c1);
  await f.session.steer(c1, "more", c2);
  f.push(reply([c1], { fast_mode_state: "cooldown" }));
  await setImmediate();
  assert.deepEqual(f.endings(), []);
  f.push(reply([c2], { fast_mode_state: "on", usage: { speed: "fast" } }));
  await setImmediate();
  const end = f.endings().at(-1)!;
  assert.equal(end.status, "failed");
  assert.equal(end.failure?.code, "speed_downgraded");
  assert.match(end.speedNote ?? "", /cooldown/);
});

test("an interrupt with an unyielded steer settles a held success instead of failing the turn", async (t) => {
  const f = fixture(t, plan, {}, undefined, { cancel: async () => true, drainMs: 20 });
  await f.session.open();
  f.allowPulls(1);
  const c1 = randomUUID();
  const c2 = randomUUID();
  await f.session.startTurn(1, "first", c1);
  await setImmediate();
  await f.session.steer(c1, "more", c2);
  await setImmediate();
  assert.deepEqual(f.prompts.map((prompt) => prompt.uuid), [c1]);
  f.push(reply([c1]));
  await setImmediate();
  assert.deepEqual(f.endings(), []);
  await f.session.interrupt();
  assert.deepEqual(f.endings().map((event) => [event.nativeTurnId, event.status]), [[c1, "completed"]]);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(f.endings().length, 1);
  assert.equal(f.closes, 0);
  assert.equal(f.interrupts, 0);
  f.allowPulls(Infinity);
});

test("a repeated interrupt joins the one in progress instead of skipping its cancellation", async (t) => {
  const g = gatedCancel();
  const { f, c1, c2 } = await started(t, { cancel: g.cancel });
  await f.session.steer(c1, "more", c2);
  await setImmediate();
  const first = f.session.interrupt();
  await setImmediate();
  const second = f.session.interrupt();
  await setImmediate();
  assert.equal(f.interrupts, 0);
  g.release(true);
  await Promise.all([first, second]);
  assert.equal(f.interrupts, 1);
});

test("a repeated interrupt whose SDK call rejects does not clear the drain of a stalled cancellation", async (t) => {
  const g = gatedCancel();
  const { f, c1, c2 } = await started(t, { cancel: g.cancel, drainMs: 20, interruptError: new Error("no") });
  await f.session.steer(c1, "more", c2);
  await setImmediate();
  void f.session.interrupt().catch(() => {});
  await setImmediate();
  void f.session.interrupt().catch(() => {});
  for (let waited = 0; f.endings().length === 0 && waited < 2000; waited += 10) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(f.endings().map((event) => [event.nativeTurnId, event.status, event.failure?.code]),
    [[c1, "failed", "claude_steer_uncancelled"]]);
  g.release(false);
});

test("a plain interrupt whose SDK call is still pending can be retried with a fresh SDK interrupt", async (t) => {
  let freeFirst!: () => void;
  const firstHeld = new Promise<void>((resolve) => { freeFirst = resolve; });
  const { f } = await started(t, { interruptHold: (call) => (call === 1 ? firstHeld : Promise.resolve()) });
  const first = f.session.interrupt();
  await setImmediate();
  assert.equal(f.interrupts, 1);
  // Without the fix this joins the held interrupt and never settles, so bound the wait.
  await Promise.race([f.session.interrupt(), new Promise((resolve) => setTimeout(resolve, 200))]);
  assert.equal(f.interrupts, 2, "the retry sent its own SDK interrupt instead of joining the pending one");
  freeFirst();
  await first;
});

test("once steer cancellation is settled, a repeated interrupt sends its own SDK interrupt", async (t) => {
  let freeFirst!: () => void;
  const firstHeld = new Promise<void>((resolve) => { freeFirst = resolve; });
  const { f, c1, c2 } = await started(t, {
    cancel: async () => true, interruptHold: (call) => (call === 1 ? firstHeld : Promise.resolve()),
  });
  await f.session.steer(c1, "more", c2);
  await setImmediate();
  const first = f.session.interrupt();
  await setImmediate();
  assert.equal(f.interrupts, 1);
  await Promise.race([f.session.interrupt(), new Promise((resolve) => setTimeout(resolve, 200))]);
  assert.equal(f.interrupts, 2);
  freeFirst();
  await first;
});

test("a rejected retry while a steer is uncancelled keeps the drain and closes the query", async (t) => {
  let freeFirst!: () => void;
  const firstHeld = new Promise<void>((resolve) => { freeFirst = resolve; });
  // The first SDK call is held, then succeeds. Any later call rejects, so a retry that ran its own would fail.
  const { f, c1, c2 } = await started(t, {
    cancel: async () => false, drainMs: 120,
    interruptHold: (call) => (call === 1 ? firstHeld : Promise.reject(new Error("no"))),
  });
  await f.session.steer(c1, "more", c2);
  await setImmediate();
  const first = f.session.interrupt();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.interrupts, 1);
  const retry = f.session.interrupt().catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  freeFirst();
  await first;
  await retry;
  assert.equal(f.interrupts, 1, "the retry joined the first SDK call");
  // The first call succeeded but no result covers the steer, so the drain deadline must still end it.
  for (let waited = 0; f.endings().length === 0 && waited < 2000; waited += 10) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(f.endings().map((event) => [event.nativeTurnId, event.status, event.failure?.code]),
    [[c1, "failed", "claude_steer_uncancelled"]]);
  assert.equal(f.closes > 0, true);
});

test("two interrupts in one batch after an unyielded drop share one SDK call and the turn ends interrupted", async (t) => {
  // The first SDK call succeeds. Any later call rejects, so a second call would erase the interrupt.
  const f = fixture(t, plan, {}, undefined, {
    cancel: async () => true, interruptHold: (call) => (call === 1 ? Promise.resolve() : Promise.reject(new Error("no"))),
  });
  await f.session.open();
  f.allowPulls(1);
  const c1 = randomUUID();
  const c2 = randomUUID();
  await f.session.startTurn(1, "first", c1);
  await setImmediate();
  await f.session.steer(c1, "more", c2);
  await setImmediate();
  assert.deepEqual(f.prompts.map((prompt) => prompt.uuid), [c1]);
  try {
    await Promise.allSettled([f.session.interrupt(), f.session.interrupt()]);
    assert.equal(f.interrupts, 1);
    // An echoed error result with no code or terminal reason only counts as interrupted while the flag holds.
    f.push(reply([c1], { is_error: true }));
    await setImmediate();
    assert.deepEqual(f.endings().map((event) => [event.nativeTurnId, event.status]), [[c1, "interrupted"]]);
  } finally {
    f.allowPulls(Infinity);
  }
});

test("a rejected interrupt never clears the interrupted state once another attempt succeeded", async (t) => {
  let freeFirst!: () => void;
  const firstHeld = new Promise<void>((resolve) => { freeFirst = resolve; });
  // Call 1 is held and then succeeds. Call 2 rejects while call 1 is pending, call 3 rejects after it succeeded.
  const { f, c1 } = await started(t, {
    interruptHold: (call) => (call === 1 ? firstHeld : Promise.reject(new Error("no"))),
  });
  const first = f.session.interrupt();
  await setImmediate();
  await assert.rejects(f.session.interrupt(), /no/);
  freeFirst();
  await first;
  await assert.rejects(f.session.interrupt(), /no/);
  assert.equal(f.interrupts, 3);
  f.push(reply([c1], { is_error: true }));
  await setImmediate();
  assert.deepEqual(f.endings().map((event) => [event.nativeTurnId, event.status]), [[c1, "interrupted"]]);
});

test("a failed interrupt on a plain turn leaves it uninterrupted", async (t) => {
  const { f, c1 } = await started(t, { interruptError: new Error("no") });
  await assert.rejects(f.session.interrupt(), /no/);
  f.push(reply([c1], { is_error: true }));
  await setImmediate();
  assert.deepEqual(f.endings().map((event) => [event.nativeTurnId, event.status]), [[c1, "failed"]]);
});

test("an interrupt on a turn with no steers never fails it for a late result", async (t) => {
  const { f, c1 } = await started(t, { cancel: async () => true, drainMs: 20 });
  await setImmediate();
  await f.session.interrupt();
  assert.equal(f.interrupts, 1);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(f.endings(), []);
  assert.equal(f.closes, 0);
  f.push(reply([c1], aborted));
  await setImmediate();
  assert.deepEqual(f.endings().map((event) => [event.nativeTurnId, event.status]), [[c1, "interrupted"]]);
});

test("Claude reports a pre-assigned session ID, adopts system/init's before readiness, and announces a later one", async (t) => {
  // Without system/init, open() reports the session ID it picked and passed to the SDK.
  const plain = fixture(t);
  const ready = await plain.session.open();
  assert.match(plain.options.sessionId ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(ready.nativeSessionId, plain.options.sessionId);
  assert.equal(ready.effectiveModel, null, "no model asked for and none resolved");

  // system/init that lands before readiness is the ID and the model open() reports.
  const account = Promise.withResolvers<AccountInfo>();
  const f = fixture(t, account.promise, { model: "opus" });
  const opening = f.session.open();
  await setImmediate();
  f.push({ type: "system", subtype: "init", session_id: "init-before-ready", model: "claude-opus-4-9" });
  for (let i = 0; i < 5; i++) await setImmediate();
  account.resolve(plan);
  const early = await opening;
  assert.equal(early.nativeSessionId, "init-before-ready");
  assert.equal(early.effectiveModel, "claude-opus-4-9", "system/init.model, not the advisory list's resolution");
  assert.ok(!f.events.some((event) => event.type === "session.identified"), "nothing announced before readiness");

  // After readiness a new ID is announced once; a repeat is not.
  f.push({ type: "system", subtype: "init", session_id: "init-after-ready" });
  f.push({ type: "system", subtype: "init", session_id: "init-after-ready" });
  await setImmediate();
  assert.deepEqual(f.events.filter((event) => event.type === "session.identified"),
    [{ type: "session.identified", nativeSessionId: "init-after-ready" }]);
  // Even mid-turn: system/init is not tied to a turn.
  await f.session.startTurn(1, "go", randomUUID());
  f.push({ type: "system", subtype: "init", session_id: "init-mid-turn" });
  await setImmediate();
  assert.equal(f.events.filter((event) => event.type === "session.identified").at(-1)?.nativeSessionId, "init-mid-turn");
});

test("Claude's effective model is system/init.model, also from a late init, and unknown without it (D11)", async (t) => {
  // The CLI default: nothing was requested. Before, the effective model was null even with init.
  const plain = fixture(t);
  const ready = await plain.session.open();
  assert.equal(ready.effectiveModel, null, "no system/init seen yet: unknown, not guessed");
  plain.push({ type: "system", subtype: "init", session_id: plain.options.sessionId!, model: "claude-sonnet-5" });
  await setImmediate();
  // The first confirmation is announced even though it repeats the pre-assigned ID, and carries the model.
  assert.deepEqual(plain.events.filter((event) => event.type === "session.identified"),
    [{ type: "session.identified", nativeSessionId: plain.options.sessionId, effectiveModel: "claude-sonnet-5" }]);
  // A repeat is not announced again.
  plain.push({ type: "system", subtype: "init", session_id: plain.options.sessionId!, model: "claude-sonnet-5" });
  await setImmediate();
  assert.equal(plain.events.filter((event) => event.type === "session.identified").length, 1);

  // An alias the advisory list omits is never echoed back as the effective model.
  const unlisted = fixture(t, plan, { model: "mystery-alias" });
  assert.equal((await unlisted.session.open()).effectiveModel, null);
});

test("Claude's account fingerprint is a private digest of the real AccountInfo fields", async (t) => {
  const digest = (...fields: unknown[]) => createHash("sha256").update(JSON.stringify(["claude", ...fields])).digest("hex");
  const full: AccountInfo = { email: "me@example.com", organization: "Org", subscriptionType: "max", apiProvider: "firstParty" };
  assert.equal(claudeAccountFingerprint(full), digest("me@example.com", "Org", "max", "firstParty"));
  assert.equal(claudeAccountFingerprint({ email: "me@example.com" }), digest("me@example.com", null, null, null));
  assert.equal(claudeAccountFingerprint({ organization: "Org", subscriptionType: "team" }), digest(null, "Org", "team", null));
  // Too little to tell accounts apart: no fingerprint rather than a shared one.
  assert.equal(claudeAccountFingerprint({ subscriptionType: "max", apiProvider: "firstParty" }), null);
  assert.equal(claudeAccountFingerprint({ organization: "Org" }), null);
  assert.equal(claudeAccountFingerprint({}), null);
  // Each field matters: a same-tier account swap changes it.
  assert.notEqual(claudeAccountFingerprint(full), claudeAccountFingerprint({ ...full, email: "other@example.com" }));
  assert.notEqual(claudeAccountFingerprint(full), claudeAccountFingerprint({ ...full, organization: "Other" }));
  assert.notEqual(claudeAccountFingerprint(full), claudeAccountFingerprint({ ...full, apiProvider: "bedrock" }));

  const f = fixture(t, full);
  const ready = await f.session.open();
  assert.equal(ready.accountFingerprint, claudeAccountFingerprint(full));
  assert.equal(ready.account, "max");
  assert.ok(!JSON.stringify(ready).includes("me@example.com"), "the email never leaves the provider");
  const anonymous = fixture(t);
  assert.equal((await anonymous.session.open()).accountFingerprint, null);
});

test("Claude confirms a turn only on a non-error provider echo of its own ID, never at queue push", async (t) => {
  const f = fixture(t);
  await f.session.open();
  const confirmations = () => f.events.filter((event) => event.type === "turn.confirmed");

  // Queuing the prompt proves nothing.
  const a = randomUUID();
  const started = await f.session.startTurn(1, "first", a);
  assert.deepEqual([started.nativeTurnId, started.confirmed], [a, false]);
  await setImmediate();
  assert.equal(f.prompts.at(-1)?.uuid, a);
  assert.deepEqual(confirmations(), []);
  // Frames that echo another ID, a subagent's stream, or a synthetic or error reply don't confirm.
  f.push({ type: "stream_event", user_message_uuid: randomUUID(), parent_tool_use_id: null,
    event: { type: "message_start" } });
  f.push({ type: "stream_event", user_message_uuid: a, parent_tool_use_id: "tool-1", event: { type: "message_start" } });
  f.push({ type: "assistant", user_message_uuid: a, parent_tool_use_id: null,
    message: { model: "<synthetic>", content: [{ type: "text", text: "API Error" }] } });
  f.push({ type: "assistant", user_message_uuid: a, parent_tool_use_id: null, error: "rate_limit",
    message: { model: "claude-actual", content: [{ type: "text", text: "Limit" }] } });
  await setImmediate();
  assert.deepEqual(confirmations(), []);
  // A top-level stream event that echoes the turn's ID does, once.
  f.push({ type: "stream_event", user_message_uuid: a, parent_tool_use_id: null, event: { type: "message_start" } });
  f.push({ type: "assistant", user_message_uuid: a, parent_tool_use_id: null,
    message: { model: "claude-actual", content: [{ type: "text", text: "Hi" }] } });
  f.push({ type: "result", subtype: "success", user_message_uuid: a, is_error: false });
  await setImmediate();
  assert.deepEqual(confirmations(), [{ type: "turn.confirmed", nativeTurnId: a, evidence: "stream_echo" }]);

  // An assistant reply alone confirms by assistant echo.
  const b = randomUUID();
  await f.session.startTurn(2, "second", b);
  f.push({ type: "assistant", user_message_uuid: b, parent_tool_use_id: null,
    message: { model: "claude-actual", content: [{ type: "text", text: "Hi" }] } });
  f.push({ type: "result", subtype: "success", user_message_uuid: b, is_error: false });
  await setImmediate();
  assert.deepEqual(confirmations().at(-1), { type: "turn.confirmed", nativeTurnId: b, evidence: "assistant_echo" });

  // A clean success result alone confirms by result echo.
  const c = randomUUID();
  await f.session.startTurn(3, "third", c);
  f.push({ type: "result", subtype: "success", user_message_uuids: [randomUUID(), c], is_error: false });
  await setImmediate();
  assert.deepEqual(confirmations().at(-1), { type: "turn.confirmed", nativeTurnId: c, evidence: "result_echo" });
  assert.equal(confirmations().length, 3);

  // A delivery failure that echoes the queued ID ends the turn without confirming it.
  for (const failed of [
    { type: "result", subtype: "success", is_error: true },
    { type: "result", subtype: "error_during_execution", is_error: true },
    { type: "result", subtype: "error_during_execution", is_error: false },
  ]) {
    const id = randomUUID();
    await f.session.startTurn(4, "undelivered", id);
    f.push({ ...failed, user_message_uuid: id });
    await setImmediate();
    assert.equal(f.endings().at(-1)?.nativeTurnId, id, JSON.stringify(failed));
    assert.ok(!confirmations().some((event) => event.nativeTurnId === id), JSON.stringify(failed));
  }
});

test("Claude never retries an oversized request or a sign-in failure", () => {
  for (const input of [
    { code: "request_too_large" }, { code: "prompt_too_long" }, { code: "context_length_exceeded" }, { status: 413 },
    { code: "invalid_request", text: "Prompt is too long: 250000 tokens > 200000 maximum" },
    { text: "API Error: 413 {\"type\":\"error\",\"error\":{\"type\":\"request_too_large\"}}" },
  ]) {
    const failure = classifyClaudeFailure(input);
    assert.deepEqual([failure.class, failure.retryable], ["provider", false], JSON.stringify(input));
    assert.match(failure.message, /too large for the model's context window\. Retrying will not help/);
  }
  assert.equal(classifyClaudeFailure({ status: 413 }).code, "413");
  assert.equal(classifyClaudeFailure({ text: "request too large" }).code, "request_too_large");
  for (const code of ["authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required"]) {
    assert.equal(classifyClaudeFailure({ code }).retryable, false, code);
  }
  // A usage limit stays a usage limit even when its text mentions size.
  assert.equal(classifyClaudeFailure({ code: "rate_limit", text: "request too large" }).class, "usage_limit");
});

test("a Claude 413 result fails the turn as not retryable", async (t) => {
  const f = fixture(t);
  await f.session.open();
  const id = randomUUID();
  await f.session.startTurn(1, "big", id);
  f.push({
    type: "assistant", user_message_uuid: id, parent_tool_use_id: null,
    message: { model: "claude-actual", content: [{ type: "text", text: "Prompt is too long" }] }, error: "invalid_request",
  });
  f.push({ type: "result", subtype: "success", is_error: true, user_message_uuid: id, api_error_status: 413, result: "Prompt is too long" });
  await setImmediate();
  const failure = f.endings()[0]?.failure;
  assert.deepEqual([failure?.class, failure?.retryable], ["provider", false]);
});

test("Claude reads the reset from its message when no rate_limit_event names one, and never guesses", async (t) => {
  const f = fixture(t);
  await f.session.open();
  const before = Date.now();
  const limited = randomUUID();
  await f.session.startTurn(1, "limited", limited);
  f.push({
    type: "assistant", user_message_uuid: limited, parent_tool_use_id: null,
    message: { model: "claude-actual", content: [{ type: "text", text: "You've hit your limit · resets in 2h 5m" }] }, error: "rate_limit",
  });
  f.push({ type: "result", subtype: "success", is_error: true, user_message_uuid: limited, result: "You've hit your limit · resets in 2h 5m" });
  await setImmediate();
  const failure = f.endings()[0]?.failure;
  assert.equal(failure?.class, "usage_limit");
  const resetMs = Date.parse(failure!.resetAt!);
  // 2h 5m, plus a minute because the text left out seconds.
  const delta = (2 * 60 + 5 + 1) * 60_000;
  assert(resetMs >= before + delta && resetMs <= Date.now() + delta, failure?.resetAt);

  const vague = randomUUID();
  await f.session.startTurn(2, "vague", vague);
  f.push({
    type: "assistant", user_message_uuid: vague, parent_tool_use_id: null,
    message: { model: "claude-actual", content: [{ type: "text", text: "You've hit your limit. Try again later." }] }, error: "rate_limit",
  });
  f.push({ type: "result", subtype: "success", is_error: true, user_message_uuid: vague });
  await setImmediate();
  assert.equal(f.endings()[1]?.failure?.class, "usage_limit");
  assert.equal(f.endings()[1]?.failure?.resetAt, undefined);
});

test("a Claude stream failure makes the runtime unusable, so the host never schedules a retry on it", async (t) => {
  const f = fixture(t);
  assert.equal(f.session.isUsable(), false);
  await f.session.open();
  assert.equal(f.session.isUsable(), true);
  const id = randomUUID();
  await f.session.startTurn(1, "work", id);
  assert.deepEqual(await f.session.probeTurn(id), { state: "unknown", detail: "Claude process is running, but no tool is in progress" });
  assert.deepEqual(await f.session.probeTurn("other"), { state: "unknown", detail: "Claude has no running turn with this ID" });
  f.fail();
  await setImmediate();
  assert.equal(f.endings().length, 0, "the broken stream ends no turn by itself");
  assert.equal(f.events.at(-1)?.type, "exited");
  assert.equal(f.session.isUsable(), false);
  const probed = await f.session.probeTurn(id);
  assert.deepEqual([probed.state, probed.failure?.class], ["failed", "transport"]);
  await assert.rejects(f.session.verifyIdentity(), { class: "transport", retryable: true });
});

// ---------------------------------------------------------------------------------------------
// Resume (PR 4)
// ---------------------------------------------------------------------------------------------

const resumeAccount: AccountInfo = { email: "me@example.com", organization: "Org", subscriptionType: "max", apiProvider: "firstParty" };
const resumeSpec = (overrides: Partial<NonNullable<HostSpec["resume"]>> = {}): Partial<HostSpec> => ({
  resume: {
    nativeSessionId: "11111111-2222-4333-8444-555555555555", sourceTurn: 1,
    expectedAccountFingerprint: claudeAccountFingerprint(resumeAccount), expectedEffectiveModel: "claude-opus-4-9",
    ...overrides,
  } as NonNullable<HostSpec["resume"]>,
});

test("P4-LIVE: a resumed Claude open pins the model, passes resume (never sessionId), and never waits for system/init", async (t) => {
  // Claude Agent SDK 0.3.332 emits system/init only after the first prompt is sent: open() must not wait for it.
  const f = fixture(t, resumeAccount, resumeSpec());
  const started = Date.now();
  const ready = await f.session.open();
  assert(Date.now() - started < 2_000, "open() returned without waiting for system/init");
  assert.equal(f.options.resume, "11111111-2222-4333-8444-555555555555");
  assert.equal(f.options.model, "claude-opus-4-9", "the exact model the interrupted session ran is pinned");
  assert.equal("sessionId" in f.options, false, "the SDK refuses sessionId together with resume");
  assert.deepEqual([ready.nativeSessionId, ready.accountFingerprint, ready.effectiveModel],
    ["11111111-2222-4333-8444-555555555555", claudeAccountFingerprint(resumeAccount), "claude-opus-4-9"]);
  // The resumed turn runs; a matching system/init then confirms it without refusing anything.
  const id = randomUUID();
  await f.session.startTurn(2, "continue", id);
  f.push({ type: "system", subtype: "init", session_id: "11111111-2222-4333-8444-555555555555", model: "claude-opus-4-9" });
  f.push({ type: "result", subtype: "success", is_error: false, user_message_uuid: id });
  await setImmediate();
  await setImmediate();
  assert.equal(f.endings().at(-1)?.status, "completed");
  assert.equal(f.session.isUsable(), true);

  // A spec model alias is replaced by the pinned ID on resume.
  const alias = fixture(t, resumeAccount, { ...resumeSpec(), model: "opus" });
  await alias.session.open();
  assert.equal(alias.options.model, "claude-opus-4-9");

  // A fresh session still picks its own sessionId and never resumes.
  const fresh = fixture(t);
  await fresh.session.open();
  assert.equal(typeof fresh.options.sessionId, "string");
  assert.equal("resume" in fresh.options, false);
});

test("P4-LIVE/P4-08: system/init already seen during a resumed open is verified at once", async (t) => {
  // An SDK that does report system/init before the first prompt: checked within open().
  const matching = fixture(t, resumeAccount, resumeSpec());
  matching.push({ type: "system", subtype: "init", session_id: "11111111-2222-4333-8444-555555555555", model: "claude-opus-4-9" });
  assert.equal((await matching.session.open()).effectiveModel, "claude-opus-4-9");

  const otherModel = fixture(t, resumeAccount, resumeSpec());
  otherModel.push({ type: "system", subtype: "init", session_id: "11111111-2222-4333-8444-555555555555", model: "claude-sonnet-9" });
  await assert.rejects(otherModel.session.open(), (error) => rejectsAs(error, "resume_identity_mismatch")
    && /claude-sonnet-9, not claude-opus-4-9/.test(Failure.parse(error).message));

  const otherSession = fixture(t, resumeAccount, resumeSpec());
  otherSession.push({ type: "system", subtype: "init", session_id: "99999999-2222-4333-8444-555555555555", model: "claude-opus-4-9" });
  await assert.rejects(otherSession.session.open(), (error) => rejectsAs(error, "resume_identity_mismatch")
    && /opened session 99999999-2222-4333-8444-555555555555, not the session 11111111-2222-4333-8444-555555555555/.test(Failure.parse(error).message));
  assert.deepEqual(otherSession.prompts, [], "nothing is sent to the wrong session");
});

test("P4-LIVE/P4-08: a system/init on the resumed turn naming another session or model fails the turn for good and stops Claude", async (t) => {
  for (const [init, pattern] of [
    [{ session_id: "99999999-2222-4333-8444-555555555555", model: "claude-opus-4-9" }, /opened session 99999999/],
    [{ session_id: "11111111-2222-4333-8444-555555555555", model: "claude-sonnet-9" }, /claude-sonnet-9, not claude-opus-4-9/],
  ] as const) {
    const f = fixture(t, resumeAccount, resumeSpec());
    await f.session.open();
    const id = randomUUID();
    await f.session.startTurn(2, "continue", id);
    f.push({ type: "system", subtype: "init", ...init });
    await setImmediate();
    const ended = f.endings().at(-1);
    assert(ended?.type === "turn.ended");
    assert.deepEqual([ended.nativeTurnId, ended.status, ended.failure?.code, ended.failure?.retryable], [id, "failed", "resume_identity_mismatch", false]);
    assert.match(ended.failure?.message ?? "", pattern);
    assert.equal(f.events.at(-1)?.type, "exited");
    assert.equal(f.session.isUsable(), false);
    assert.equal(f.options.abortController?.signal.aborted, true, "Claude is stopped at once");
  }
});

test("a resumed Claude open refuses a different account before anything is sent", async (t) => {
  const otherAccount = fixture(t, { ...resumeAccount, email: "other@example.com" }, resumeSpec());
  await assert.rejects(otherAccount.session.open(), (error) => rejectsAs(error, "resume_identity_mismatch")
    && /different account/.test(Failure.parse(error).message));

  const anonymous = fixture(t, plan, resumeSpec());
  await assert.rejects(anonymous.session.open(), (error) => rejectsAs(error, "resume_identity_mismatch")
    && /enough account detail/.test(Failure.parse(error).message));

  // No expected model recorded: the account alone is checked, and the spec's model is used.
  const accountOnly = fixture(t, resumeAccount, { ...resumeSpec({ expectedEffectiveModel: null }), model: "opus" });
  const ready = await accountOnly.session.open();
  assert.equal(ready.accountFingerprint, claudeAccountFingerprint(resumeAccount));
  assert.equal(ready.effectiveModel, null);
  assert.equal(accountOnly.options.model, "opus");
});

const message = (type: "user" | "assistant" | "system", uuid: string, body: unknown, parent: string | null = null): SessionMessage => ({
  type, uuid, session_id: "s", message: body, parent_tool_use_id: parent, parent_agent_id: null,
});

test("Claude inspectTurn reads the transcript: empty is unknown, mid-tool is interrupted, end_turn is completed", async (t) => {
  const command = "cmd-uuid";
  const prompt = message("user", command, { role: "user", content: "do the work" });
  const toolUse = message("assistant", "a1", { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "Bash" }] });
  const toolResult = message("user", "u2", { content: [{ type: "tool_result", tool_use_id: "t1" }] });
  const final = message("assistant", "a2", { stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] });
  const reads: { sessionId: string; dir: string | undefined }[] = [];
  let current: SessionMessage[] = [];
  const f = fixture(t, resumeAccount, resumeSpec({ expectedEffectiveModel: null }), undefined, {
    getSessionMessages: async (sessionId, options) => {
      reads.push({ sessionId, dir: options?.dir });
      return current;
    },
  });
  await f.session.open();
  const inspect = async (messages: SessionMessage[], id = command) => {
    current = messages;
    return f.session.inspectTurn(null, id);
  };
  assert.deepEqual(await inspect([]), { state: "unknown", detail: "no session transcript found" });
  assert.deepEqual(reads[0], { sessionId: "11111111-2222-4333-8444-555555555555", dir: "/work" });
  assert.equal((await inspect([prompt, toolUse])).state, "interrupted");
  assert.deepEqual(await inspect([prompt, toolUse]), { state: "interrupted", nativeTurnId: command, detail: "stopped mid-tool" });
  assert.equal((await inspect([prompt, toolUse, toolResult])).state, "interrupted");
  assert.deepEqual(await inspect([prompt, toolUse, toolResult, final]), { state: "completed", nativeTurnId: command });
  assert.equal((await inspect([prompt])).state, "interrupted");
  assert.deepEqual(await inspect([prompt, final], "missing-command"),
    { state: "not_found", detail: "the transcript has no user message with this command ID" });
  // A subagent's own messages and system notices don't end the main turn.
  const subagentFinal = message("assistant", "s1", { stop_reason: "end_turn", content: [{ type: "text", text: "sub" }] }, "t1");
  assert.equal((await inspect([prompt, toolUse, subagentFinal])).state, "interrupted");
  // A recorded user interrupt, and a synthetic error reply.
  // P4-06: a person's interrupt is a deliberate stop: unknown (held), never a reason to nudge.
  const interrupt = message("user", "u3", { content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] });
  assert.equal((await inspect([prompt, toolUse, interrupt])).state, "unknown");
  const synthetic = message("assistant", "a3", { model: "<synthetic>", content: [{ type: "text", text: "API Error" }] });
  assert.equal((await inspect([prompt, synthetic])).state, "unknown");
  // A later prompt ends this turn's evidence.
  const next = message("user", "next", { content: "another prompt" });
  assert.equal((await inspect([prompt, final, next, toolUse])).state, "completed");

  // A transcript that can't be read is unknown, never a reason to replay.
  const broken = fixture(t, resumeAccount, resumeSpec({ expectedEffectiveModel: null }), undefined, {
    getSessionMessages: async () => { throw new Error("disk"); },
  });
  await broken.session.open();
  assert.deepEqual(await broken.session.inspectTurn(null, command), { state: "unknown", detail: "could not read the Claude session transcript" });
});

test("inspectClaudeTranscript never guesses completed from an ambiguous final reply", () => {
  const prompt = message("user", "c", { content: "go" });
  for (const stop of ["max_tokens", "pause_turn", "refusal"]) {
    const reply = message("assistant", "a", { stop_reason: stop, content: [{ type: "text", text: "partial" }] });
    assert.equal(inspectClaudeTranscript([prompt, reply], "c").state, "interrupted", stop);
  }
  // P4-06: partial text with no stop reason is not proof the turn finished.
  for (const stop_reason of [null, undefined]) {
    const noStop = message("assistant", "a", { stop_reason, content: [{ type: "text", text: "partial" }] });
    assert.equal(inspectClaudeTranscript([prompt, noStop], "c").state, "interrupted");
  }
  const empty = message("assistant", "a", { content: [] });
  assert.equal(inspectClaudeTranscript([prompt, empty], "c").state, "unknown");
});

test("P4-06: steers recorded for the turn are followed to its real end; unrelated prompts still end the evidence", () => {
  const prompt = message("user", "c", { content: "go" });
  const toolUse = message("assistant", "a1", { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "Bash" }] });
  const toolResult = message("user", "u2", { content: [{ type: "tool_result", tool_use_id: "t1" }] });
  const steer = message("user", "steer-1", { content: "also update the docs" });
  const final = message("assistant", "a2", { stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] });
  // The finished turn with a recorded steer is completed, not interrupted.
  assert.deepEqual(inspectClaudeTranscript([prompt, toolUse, toolResult, steer, final], "c", new Set(["steer-1"])),
    { state: "completed", nativeTurnId: "c" });
  // Without knowing it is a steer, the evidence ends at it: no positive completion.
  assert.equal(inspectClaudeTranscript([prompt, toolUse, toolResult, steer, final], "c").state, "interrupted");
  // A steer followed by a cut-off reply is interrupted.
  const cut = message("assistant", "a3", { stop_reason: null, content: [{ type: "text", text: "Updating" }] });
  assert.equal(inspectClaudeTranscript([prompt, toolUse, toolResult, steer, cut], "c", new Set(["steer-1"])).state, "interrupted");
});

test("P4-06: inspectTurn passes the host's steer IDs to the transcript check", async (t) => {
  const prompt = message("user", "cmd", { content: "go" });
  const steer = message("user", "steer-1", { content: "more" });
  const final = message("assistant", "a2", { stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] });
  const f = fixture(t, resumeAccount, resumeSpec({ expectedEffectiveModel: null }), undefined, {
    getSessionMessages: async () => [prompt, steer, final],
  });
  await f.session.open();
  assert.equal((await f.session.inspectTurn(null, "cmd", ["steer-1"])).state, "completed");
  assert.equal((await f.session.inspectTurn(null, "cmd")).state, "interrupted");
});
