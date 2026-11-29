import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

const mode = process.argv[2];
const report = process.argv[3];
const muse = mode.startsWith("muse-");
const fixture = JSON.parse(readFileSync(new URL(muse ? "fixtures/muse-acp.json" : "fixtures/grok-acp.json", import.meta.url), "utf8"));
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
    // Muse sends only the call ID and leaves the details to its earlier tool_call update.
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
      if (muse) {
        assert.deepEqual(process.argv.slice(4), ["acp", "--disable-request-user-input", "--trust-workspace"]);
      }
      stage = muse ? "session/new" : "authenticate";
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
        cwd: process.cwd(), mcpServers: [], ...(muse ? { additionalDirectories: [dirname(report)] } : {}),
      });
      stage = "ready";
      if (!muse) send({ method: "_x.ai/session/setup", params: { phase: "fixture" } });
      send({ id, result: fixture.session });
      break;
    case "session/set_mode":
      assert(muse);
      assert.equal(stage, "ready");
      assert.deepEqual(params, { sessionId, modeId: mode === "muse-ask" ? "promptUnmatched" : "onRequest" });
      stage = "mode-selected";
      send({ id, result: {} });
      break;
    case "session/set_config_option": {
      assert.equal(stage, "ready");
      assert.deepEqual(params, muse
        ? { sessionId, configId: "model", value: "muse-ember-1.0" }
        : step === 0
        ? { sessionId, configId: "model", value: "grok-4.6" }
        : { sessionId, configId: "reasoning_effort", value: "low" });
      step++;
      fixture.session.configOptions.find((option: { id: string }) => option.id === params.configId).currentValue = params.value;
      send({ id, result: { configOptions: fixture.session.configOptions } });
      break;
    }
    case "session/prompt": {
      assert.equal(stage, muse ? "mode-selected" : "ready");
      assert.equal(params.sessionId, sessionId);
      const [{ type, text }] = params.prompt;
      assert.equal(type, "text");
      promptId = id;
      if (mode === "exit") process.exit(19);
      if (mode === "config") assert.equal(step, 2);
      if (muse && text === "report") {
        writeFileSync(report, "OK\n");
        finish();
      } else if (muse && text === "date") {
        send({ method: "session/update", params: { sessionId, update: {
          sessionUpdate: "tool_call", toolCallId: "call-1", title: "Run date", kind: "execute", status: "pending",
          rawInput: { command: "date" },
        } } });
        permission(101, undefined, undefined, true);
      } else if (muse && text === "sign in") {
        send({ id, error: { code: -32000, message: "Authentication required", data: { methodId: "muse-login" } } });
      } else if (muse && text === "limit") {
        send({ id, error: { code: -32603, message: "Usage limit reached",
          data: { quota: { limitKind: "window", resetsAtMs: Date.parse("2026-11-29T10:00:00Z") } } } });
      } else if (text === "permissions") {
        chunk("hello ");
        chunk("ignore", "different-session");
        send({ id: 99, method: "_x.ai/unknown", params: {} });
      } else if (text === "second") {
        send({ id: previousId, result: { stopReason: "refusal" } });
        chunk("second");
        finish();
      } else if (text === "cancel") {
        permission(104);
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
        permission(101);
      } else if (id === 101) {
        assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "one-yes" } });
        if (muse) finish();
        else permission(102, report + ".other");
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
