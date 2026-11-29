import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.argv[2];
const report = process.argv[3];
const fixture = JSON.parse(readFileSync(new URL("fixtures/grok-acp.json", import.meta.url), "utf8"));
const sessionId = fixture.session.sessionId;
let stage = "initialize";
let promptId: number;
let previousId: number;
let step = 0;
let cancelling = false;

function send(frame: object): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
}

function finish(stopReason = "end_turn"): void {
  send({ id: promptId, result: { stopReason } });
  previousId = promptId;
}

function chunk(text: string, session = sessionId): void {
  send({
    method: "session/update",
    params: { sessionId: session, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
  });
}

function permission(requestId: number, path?: string, command?: string, bare = false): void {
  send({ id: requestId, method: "session/request_permission", params: {
    sessionId,
    // Some agents send only the call ID and leave the details to earlier updates.
    toolCall: bare ? { toolCallId: "call-1" } : {
      toolCallId: "call-1", title: path ? "Write report" : "Run date",
      kind: path ? "edit" : "execute",
      rawInput: path ? { variant: "Write", file_path: path } : { variant: "Bash", command: command ?? "date" },
      ...(path ? { locations: [{ path }] } : {}),
    },
    options: [
      { kind: "allow_always", optionId: "standing-yes" },
      { kind: "reject_always", optionId: "standing-no" },
      { kind: "allow_once", optionId: "one-yes" },
      { kind: "reject_once", optionId: "one-no" },
    ],
  } });
}

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  const { id, method, params, result, error } = frame;
  assert.equal(frame.jsonrpc, "2.0");
  switch (method) {
    case "initialize":
      assert.equal(stage, "initialize");
      assert.deepEqual(params.clientCapabilities, {});
      assert.equal(params.protocolVersion, 1);
      stage = "authenticate";
      send({ id, result: fixture.initialize });
      break;
    case "authenticate":
      assert.equal(stage, "authenticate");
      assert.deepEqual(params, { methodId: "cached_token" });
      stage = "session/new";
      if (mode === "signed-out") send({ id, error: { code: -32000, message: "Authentication required" } });
      else send({ id, result: {} });
      break;
    case "session/new":
      assert.equal(stage, "session/new");
      assert.deepEqual(params, {
        cwd: process.cwd(), mcpServers: [],
      });
      stage = "ready";
      send({ method: "_x.ai/session/setup", params: { phase: "fixture" } });
      send({ id, result: fixture.session });
      break;
    case "session/set_config_option": {
      assert.equal(stage, "ready");
      assert.deepEqual(params, step === 0
        ? { sessionId, configId: "model", value: "grok-4.6" }
        : { sessionId, configId: "reasoning_effort", value: "low" });
      step++;
      fixture.session.configOptions.find((option: { id: string }) => option.id === params.configId).currentValue = params.value;
      send({ id, result: { configOptions: fixture.session.configOptions } });
      break;
    }
    case "session/prompt": {
      assert.equal(stage, "ready");
      assert.equal(params.sessionId, sessionId);
      const [{ type, text }] = params.prompt;
      assert.equal(type, "text");
      promptId = id;
      if (mode === "exit") process.exit(19);
      if (mode === "config") assert.equal(step, 2);
      if (text === "permissions") {
        chunk("hello ");
        chunk("ignore", "different-session");
        send({ id: 99, method: "_x.ai/unknown", params: {} });
      } else if (text === "second") {
        send({ id: previousId, result: { stopReason: "refusal" } });
        chunk("second");
        finish();
      } else if (text === "cancel") {
        permission(104);
      } else if (text === "tools") {
        const update = (payload: object) => send({ method: "session/update", params: { sessionId, update: payload } });
        update({
          sessionUpdate: "tool_call", toolCallId: "t-test", title: "Run pytest", kind: "execute", status: "pending",
          rawInput: { command: "pytest -q --token PRIVATE_MARKER" },
        });
        update({
          sessionUpdate: "tool_call_update", toolCallId: "t-test", status: "in_progress",
          progress: { current: 1, total: 2, label: "testing" },
        });
        update({
          sessionUpdate: "tool_call_update", toolCallId: "t-test", status: "completed",
          rawOutput: { exitCode: 1, durationMs: 310, stdout: "=== 1 failed, 2 passed in 0.31s ===\n" },
        });
        update({
          sessionUpdate: "tool_call", toolCallId: "t-edit", title: "Edit src/a.ts", kind: "edit", status: "in_progress",
          locations: [{ path: "src/a.ts" }],
        });
        update({
          sessionUpdate: "tool_call_update", toolCallId: "t-edit", status: "completed",
          content: [{ type: "diff", path: "src/a.ts", diff: "@@ -1,1 +1,2 @@\n a\n+b\n" }],
        });
        update({
          sessionUpdate: "tool_call", toolCallId: "t-move", title: "Move file", kind: "move", status: "completed",
          locations: [{ path: "/related" }, { path: "/old" }, { path: "/new" }],
        });
        update({
          sessionUpdate: "tool_call", toolCallId: "t-fetch", title: "Fetch docs", kind: "fetch", status: "completed",
          rawInput: { url: "https://user:pass@example.test:8443/PRIVATE_MARKER?k=v" },
        });
        update({
          sessionUpdate: "tool_call", toolCallId: "t-bad", title: "Malformed tool", kind: "execute", status: "completed",
          rawInput: { command: "custom-tool PRIVATE_MARKER" },
          rawOutput: { exitCode: 9007199254740992, durationMs: -5 },
          content: "not-an-array",
          progress: "bad-progress",
        });
        finish();
      } else if (mode === "stop-reason") finish(text);
      else assert.fail(`Unexpected prompt: ${text}`);
      break;
    }
    case "session/cancel":
      assert.equal(id, undefined);
      assert.deepEqual(params, { sessionId });
      cancelling = true;
      break;
    case undefined:
      if (id === 99) {
        assert.deepEqual(error, { code: -32601, message: "Method not supported by rex-pack" });
        send({ method: "session/update", params: { sessionId, update: {
          sessionUpdate: "tool_call", toolCallId: "call-1", title: "Run date", kind: "execute", status: "pending",
          rawInput: { command: "date" },
        } } });
        permission(101, undefined, undefined, true);
      } else if (id === 101) {
        assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "one-yes" } });
        permission(102, report + ".other");
      } else if (id === 102) {
        assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "one-no" } });
        permission(103, report);
      } else if (id === 103) {
        assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "one-yes" } });
        chunk("world");
        finish();
      } else {
        assert.equal(id, 104);
        assert.equal(cancelling, true);
        assert.deepEqual(result, { outcome: { outcome: "cancelled" } });
        finish("cancelled");
      }
      break;
    default:
      assert.fail(`Unexpected method: ${method}`);
  }
}
