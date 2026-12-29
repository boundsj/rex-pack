// Scripted Pi RPC fake: LF-delimited commands in, responses and events out (the fake side may use readline).
// Usage: node --experimental-strip-types test/helpers/fake-pi.ts <scenario> [reportPath]
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const logDir = process.env.FAKE_PI_DIR;
const fileMode = () => {
  if (!logDir) return undefined;
  try {
    return readFileSync(join(logDir, "mode"), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
};
const log = (name: string, value: unknown) => {
  if (logDir) appendFileSync(join(logDir, name), `${JSON.stringify(value)}\n`);
};
const [argScenario, argReport] = process.argv.slice(2);
const scenario = fileMode() ?? (argScenario && !argScenario.startsWith("-") ? argScenario : "turn");
const report = argScenario && !argScenario.startsWith("-") ? argReport : undefined;

log("launches.jsonl", {
  args: process.argv.slice(2),
  cwd: process.cwd(),
  pid: process.pid,
  env: Object.keys(process.env)
    .filter((k) => /^(ANTHROPIC_|OPENAI_|GEMINI_|CLAUDE|REX_|PI_)/.test(k))
    .sort(),
});

if (process.argv.includes("--version")) {
  const versionOutput: Record<string, string> = {
    "old-version": "0.78.0\n",
    "pre-110-version": "1.0.9\n",
    "prerelease-min-version": "1.1.0-rc.1\n",
    "min-version": "1.1.0\n",
    "multiline-version": "1.12.0\nextra output\n",
    "unknown-version": "pi dev-build\n",
  };
  process.stdout.write(versionOutput[scenario] ?? "1.6.0\n");
  process.exit(0);
}
if (process.argv.includes("--help")) {
  const flags = [
    "--mode <mode>",
    "--no-mcp",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--no-approve",
    "--no-session",
    "--list-models",
    "--offline",
    ...(scenario === "missing-no-tools" ? [] : ["--no-tools", "--exclude-tools"]),
  ];
  process.stdout.write(`pi fake help\n${flags.join("\n")}\n`);
  process.exit(0);
}
if (process.argv.includes("--list-models")) {
  if (scenario === "no-models") {
    process.stderr.write("No models available. Configure a provider first.\n");
    process.exit(1);
  }
  if (scenario === "credential-error") {
    process.stderr.write("Failed to load stored token from keyring: operation not permitted\n");
    process.exit(1);
  }
  if (scenario === "unsupported-flag") {
    process.stderr.write("unknown flag: --list-models\n");
    process.exit(1);
  }
  process.stdout.write("provider  model\nfake      fake-model\n");
  process.exit(0);
}
const sessionId = "pi-fake-session";
const model = { id: "fake-model", provider: "fake", name: "Fake Model" };

type DialogResponse = { value?: string; confirmed?: boolean; cancelled?: true };
type DialogScenario = {
  request?: Record<string, unknown>;
  expected: DialogResponse | null;
  fireAndForget?: boolean;
  beforePromptAck?: boolean;
  exitAfterReport?: boolean;
  settle?: boolean;
  settleReport?: boolean;
  notify?: boolean;
  hold?: boolean;
  duplicate?: boolean;
  duplicateMalformed?: boolean;
};
const dialogScenarios: Record<string, DialogScenario> = {
  "dialog-select": {
    request: { id: "ui-1", method: "select", title: "Pick one", options: ["a", "b"] },
    expected: { value: "b" },
  },
  "dialog-confirm-yes": {
    request: { id: "ui-confirm-yes", method: "confirm", title: "Sure?", message: "Continue?" },
    expected: { confirmed: true },
    notify: true,
  },
  "dialog-confirm-no": {
    request: { id: "ui-confirm-no", method: "confirm", title: "Sure?", message: "Continue?" },
    expected: { confirmed: false },
  },
  "dialog-input": {
    request: { id: "ui-input", method: "input", title: "Enter value", placeholder: "value" },
    expected: { value: "typed value" },
  },
  "dialog-editor": {
    request: { id: "ui-editor", method: "editor", title: "Edit text", prefill: "before" },
    expected: { value: "line 1\nline 2" },
  },
  "dialog-input-empty": {
    request: { id: "ui-input-empty", method: "input", title: "Enter value" },
    expected: { value: "" },
  },
  "dialog-confirm-message": {
    request: {
      id: "ui-confirm-message",
      method: "confirm",
      title: "Confirm",
      message: "Apply the consequential change",
    },
    expected: { confirmed: true },
  },
  "dialog-pre-ack": {
    request: { id: "ui-pre-ack", method: "input", title: "Before acknowledgement" },
    expected: { value: "answered first" },
    beforePromptAck: true,
  },
  "dialog-confirm-bad-message": {
    request: { id: "ui-bad-message", method: "confirm", title: "Confirm", message: { bad: true } },
    expected: { cancelled: true },
  },
  "dialog-unknown": {
    request: { id: "ui-unknown", method: "not-a-dialog" },
    expected: { cancelled: true },
  },
  "dialog-missing-method": {
    request: { id: "ui-missing-method", title: "Missing method" },
    expected: { cancelled: true },
  },
  "dialog-fire-and-forget": {
    expected: null,
    fireAndForget: true,
    settle: true,
    exitAfterReport: true,
  },
  "dialog-cancel": {
    request: { id: "ui-cancel", method: "select", title: "Pick one", options: ["a", "b"] },
    expected: { cancelled: true },
  },
  "dialog-deny": {
    request: { id: "ui-deny", method: "confirm", title: "Sure?", message: "Continue?" },
    expected: { cancelled: true },
  },
  "dialog-approve": {
    request: { id: "ui-approve", method: "input", title: "Enter value" },
    expected: { cancelled: true },
  },
  "dialog-reject": {
    request: { id: "ui-reject", method: "input", title: "Enter value" },
    expected: { cancelled: true },
  },
  "dialog-malformed": {
    request: { id: "ui-malformed", method: "select", title: "Pick one", options: ["a", 7] },
    expected: { cancelled: true },
  },
  "dialog-malformed-id": {
    request: { method: "select", title: "Pick one", options: ["a", "b"] },
    expected: null,
    settle: true,
    settleReport: true,
  },
  "dialog-fallback": {
    request: { id: "ui-fallback", method: "input" },
    expected: { value: "fallback" },
  },
  "dialog-close": {
    request: { id: "ui-close", method: "select", title: "Pick one", options: ["a", "b"] },
    expected: { cancelled: true },
    hold: true,
  },
  "dialog-settle": {
    request: { id: "ui-settle", method: "input", title: "Enter value" },
    expected: { cancelled: true },
    settle: true,
  },
  "dialog-duplicate": {
    request: { id: "ui-dup", method: "select", title: "Pick one", options: ["a", "b"] },
    expected: { value: "a" },
    duplicate: true,
  },
  "dialog-duplicate-malformed": {
    request: { id: "ui-dup-malformed", method: "select", title: "Pick one", options: ["a", "b"] },
    expected: { value: "a" },
    duplicateMalformed: true,
  },
  "dialog-select-invalid": {
    request: { id: "ui-invalid", method: "select", title: "Pick one", options: ["a", "b"] },
    expected: { cancelled: true },
  },
  "dialog-interrupt": {
    request: { id: "ui-interrupt", method: "input", title: "Enter value" },
    expected: { cancelled: true },
    hold: true,
  },
};

const fireAndForgetMethods = ["notify", "setStatus", "setWidget", "setTitle", "set_editor_text"] as const;

function send(record: object): void {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function reply(id: string, command: string, data?: unknown): void {
  send({ id, type: "response", command, success: true, ...(data === undefined ? {} : { data }) });
}

function state(thinkingLevel = "medium"): object {
  return { sessionId, model, thinkingLevel, isStreaming: false };
}

function stream(text: string): void {
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  send({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending" } });
  for (const word of text.split(" ")) {
    send({
      type: "message_update",
      usage: {},
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `${word} ` },
    });
  }
  send({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
  });
  send({ type: "turn_end", message: { role: "assistant", content: [], stopReason: "stop" }, toolResults: [] });
  send({ type: "agent_end", messages: [], willRetry: false });
  if (report) writeFileSync(report, `Pi report ok: ${text}\n`);
  send({ type: "agent_settled", aborted: false });
}

// A bogus model makes the real Pi exit(1) before any protocol record; mirror that shape.
if (scenario === "wrong-model") {
  process.stderr.write('Error: Model "bogus-model" not found. Use --list-models to see available models.\n');
  process.exit(1);
}

// Real Pi startup failures that classify as model_unavailable, all before any protocol record.
if (scenario === "ambiguous-model") {
  process.stderr.write('Error: Model "fake-model" is ambiguous across providers: fake/fake-model, other/fake-model.\n');
  process.exit(1);
}
if (scenario === "no-models") {
  process.stderr.write("Error: No models available. Configure a provider first.\n");
  process.exit(1);
}
if (scenario === "unknown-provider") {
  process.stderr.write('Error: Unknown provider: "nope".\n');
  process.exit(1);
}

let blocking = false;
let sawClearQueue = false;
let dialogPending: string | undefined;
let dialogPromptId: string | undefined;
let turnCount = 0;
let preAckStep = 0;
let pendingAbortId: string | undefined;
let sawDuringInterruptCancel = false;
const dialogScript = dialogScenarios[scenario];

const extAt = process.argv.indexOf("--extension");
const extPath = extAt >= 0 ? process.argv[extAt + 1] : undefined;
if (extPath && scenario !== "missing-attestation") {
  const mod = (await import(pathToFileURL(extPath).href)) as {
    default?: (pi: { on: (event: string, fn: () => unknown) => void; getActiveTools: () => unknown[] }) => void;
  };
  const handlers = new Map<string, () => unknown>();
  mod.default?.({
    on: (event, fn) => {
      handlers.set(event, fn);
    },
    getActiveTools: () => (scenario === "nonzero-attestation" ? ["bash"] : []),
  });
  handlers.get("session_start")?.();
  const toolDecision = handlers.get("tool_call")?.();
  if (toolDecision) log("attest.jsonl", { toolDecision });
}

for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line) as { id?: string; type?: string; message?: string };
  log("received.jsonl", command);
  const liveScenario = fileMode() ?? scenario;
  switch (command.type) {
    case "get_state":
      reply(
        command.id ?? "",
        "get_state",
        liveScenario === "no-model-selected"
          ? { sessionId, model: null, thinkingLevel: "medium", isStreaming: false }
          : liveScenario === "tools-active"
            ? { ...state(), tools: ["bash"] }
            : liveScenario === "clamped-thinking"
              ? state("high")
              : state(),
      );
      break;
    case "prompt": {
      const id = command.id ?? "";
      if (liveScenario === "handled") {
        reply(id, "prompt", { disposition: "handled" });
        break;
      }
      if (liveScenario === "queued") {
        reply(id, "prompt", { disposition: "queued" });
        stream(command.message ?? "");
        break;
      }
      if (liveScenario === "prompt-failure") {
        send({ id, type: "response", command: "prompt", success: false, error: "provider exploded" });
        break;
      }
      if (liveScenario === "malformed-prompt-success") {
        send({ id, type: "response", command: "prompt", data: { disposition: "started" } });
        break;
      }
      if (liveScenario === "malformed-prompt-command") {
        send({ id, type: "response", command: "get_state", success: true, data: { disposition: "started" } });
        break;
      }
      if (liveScenario === "malformed-prompt-disposition") {
        send({ id, type: "response", command: "prompt", success: true, data: {} });
        break;
      }
      if (liveScenario === "silent") break;
      if (liveScenario === "dialog-expired-then-live") {
        reply(id, "prompt", { disposition: "started" });
        send({ type: "agent_start" });
        dialogPending = "ui-live";
        send({ type: "extension_ui_request", id: "ui-expired", method: "input", title: "Expired", timeout: 150 });
        setTimeout(() => {
          send({ type: "extension_ui_request", id: "ui-live", method: "input", title: "Live" });
        }, 200);
        break;
      }
      if (liveScenario === "dialog-reused-id") {
        reply(id, "prompt", { disposition: "started" });
        send({ type: "agent_start" });
        dialogPending = "ui-reused";
        send({ type: "extension_ui_request", id: "ui-reused", method: "input", title: "Expired", timeout: 150 });
        setTimeout(() => {
          send({ type: "extension_ui_request", id: "ui-reused", method: "input", title: "Live" });
        }, 200);
        break;
      }
      if (liveScenario === "dialog-expired-pre-ack") {
        // No prompt acknowledgement: a timed pre-ack dialog expires, then the watchdog must resume and time out.
        dialogPending = "ui-pre-expired";
        send({ type: "agent_start" });
        send({
          type: "extension_ui_request",
          id: "ui-pre-expired",
          method: "input",
          title: "Expired before ack",
          timeout: 150,
        });
        break;
      }
      if (liveScenario === "dialog-pre-ack-watchdog-resume") {
        dialogPromptId = id;
        preAckStep = 1;
        dialogPending = "ui-pre-1";
        send({ type: "agent_start" });
        send({ type: "extension_ui_request", id: "ui-pre-1", method: "input", title: "First" });
        break;
      }
      if (liveScenario === "dialog-late-abort") {
        turnCount++;
        if (turnCount === 1) {
          reply(id, "prompt", { disposition: "started" });
          blocking = true;
          send({ type: "agent_start" });
        } else {
          dialogPromptId = id;
          dialogPending = "ui-turn-2";
          send({ type: "agent_start" });
          send({ type: "extension_ui_request", id: "ui-turn-2", method: "input", title: "Turn 2" });
        }
        break;
      }
      if (liveScenario === "dialog-interrupt-blocks-abort") {
        reply(id, "prompt", { disposition: "started" });
        send({ type: "agent_start" });
        dialogPending = "ui-block-abort";
        send({ type: "extension_ui_request", id: "ui-block-abort", method: "input", title: "Blocks abort" });
        break;
      }
      if (liveScenario === "descendant") {
        // A descendant keeps stdout open while the leader exits, leaving the prompt pending.
        // The timer must stay ref'd: an unref'd one lets the descendant exit immediately, so stdout
        // closes through the pre-fix path and the hold is never actually exercised.
        spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], { stdio: "inherit" });
        process.exit(9);
      }
      if (!dialogScript) reply(id, "prompt", { disposition: "started" });
      if (liveScenario === "exit") {
        send({ type: "agent_start" });
        process.exit(19);
      }
      if (liveScenario === "reader-rehearsal") {
        if (command.message?.startsWith("Count from")) {
          blocking = true;
          send({ type: "agent_start" });
          send({
            type: "message_update",
            usage: {},
            assistantMessageEvent: {
              type: "text_delta",
              contentIndex: 0,
              delta: `one\ntwo\n${"three\n".repeat(110)}`,
            },
          });
          break;
        }
        stream(command.message?.includes("reader-check") ? "UNAVAILABLE" : "READY");
        break;
      }
      if (
        liveScenario === "blocking" ||
        liveScenario === "clear-queue-fail" ||
        liveScenario === "clear-queue-timeout" ||
        liveScenario === "clear-queue-late"
      ) {
        blocking = true;
        send({ type: "agent_start" });
        send({
          type: "message_update",
          usage: {},
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "working " },
        });
        break;
      }
      if (liveScenario === "tools") {
        send({ type: "agent_start" });
        send({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "echo hi" } });
        send({
          type: "tool_execution_end",
          toolCallId: "call-1",
          toolName: "bash",
          result: {},
          isError: false,
          durationMs: 12,
        });
        send({ type: "tool_execution_start", toolCallId: "call-2", toolName: "read", args: {} });
        send({
          type: "tool_execution_end",
          toolCallId: "call-2",
          toolName: "read",
          result: {},
          isError: true,
          durationMs: 3,
        });
        stream("done with tools");
        break;
      }
      if (dialogScript) {
        if (dialogScript.beforePromptAck) dialogPromptId = command.id ?? "";
        else reply(id, "prompt", { disposition: "started" });
        send({ type: "agent_start" });
        if (dialogScript.fireAndForget) {
          for (const method of fireAndForgetMethods)
            send({ type: "extension_ui_request", id: `${method}-1`, method, message: "fyi" });
        } else if (dialogScript.request) {
          const request = dialogScript.request;
          dialogPending = typeof request.id === "string" && request.id ? request.id : undefined;
          send({ type: "extension_ui_request", ...request });
          if (dialogScript.duplicate) send({ type: "extension_ui_request", ...request });
          if (dialogScript.duplicateMalformed) send({ type: "extension_ui_request", ...request, options: ["a", 7] });
          if (dialogScript.notify)
            send({ type: "extension_ui_request", id: "notify-1", method: "notify", message: "fyi" });
        }
        if (dialogScript.settle) {
          if (dialogScript.exitAfterReport) {
            setTimeout(() => {
              send({ type: "agent_settled", aborted: false });
              if (report) writeFileSync(report, "Pi fire-and-forget ok\n");
              setTimeout(() => process.exit(0), 20);
            }, 100);
          } else send({ type: "agent_settled", aborted: false });
        }
        if (dialogScript.settleReport && report)
          setTimeout(() => writeFileSync(report, "Pi malformed dialog settled\n"), 150).unref();
        break;
      }
      if (scenario === "retry-fail") {
        send({ type: "agent_start" });
        send({ type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 0, errorMessage: "rate limited" });
        send({ type: "auto_retry_end", success: false, attempt: 1, finalError: "Usage limit reached" });
        send({
          type: "message_end",
          message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Usage limit reached" },
        });
        send({ type: "agent_settled", aborted: false });
        break;
      }
      if (scenario === "retry-recover") {
        send({ type: "agent_start" });
        send({
          type: "message_end",
          message: { role: "assistant", content: [], stopReason: "error", errorMessage: "429 rate limited" },
        });
        send({
          type: "auto_retry_start",
          attempt: 1,
          maxAttempts: 2,
          delayMs: 0,
          errorMessage: "429 rate limited",
        });
        send({ type: "auto_retry_end", success: true, attempt: 1 });
        send({
          type: "message_update",
          usage: {},
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "recovered after retry" },
        });
        send({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "recovered after retry" }],
            stopReason: "stop",
          },
        });
        send({ type: "agent_end", messages: [], willRetry: false });
        send({ type: "agent_settled", aborted: false });
        break;
      }
      if (scenario === "overflow-recover") {
        send({ type: "agent_start" });
        send({
          type: "message_end",
          message: { role: "assistant", content: [], stopReason: "error", errorMessage: "context_length_exceeded" },
        });
        send({ type: "auto_compaction_start", reason: "overflow" });
        send({ type: "auto_compaction_end", aborted: false, willRetry: true });
        send({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "recovered after compaction" }],
            stopReason: "stop",
          },
        });
        send({ type: "agent_end", messages: [], willRetry: false });
        send({ type: "agent_settled", aborted: false });
        break;
      }
      if (scenario === "empty-error") {
        send({ type: "agent_start" });
        send({
          type: "message_end",
          message: { role: "assistant", content: [], stopReason: "error", errorMessage: "  " },
        });
        send({ type: "agent_settled", aborted: false });
        break;
      }
      stream(command.message ?? "");
      break;
    }
    case "clear_queue":
      sawClearQueue = true;
      if (scenario === "clear-queue-fail") {
        send({ id: command.id ?? "", type: "response", command: "clear_queue", success: false, error: "queue busy" });
        break;
      }
      if (scenario === "clear-queue-timeout") {
        break;
      }
      if (scenario === "clear-queue-late") {
        blocking = false;
        send({ type: "agent_settled", aborted: false });
        setTimeout(() => reply(command.id ?? "", "clear_queue", { steering: [], followUp: [] }), 30).unref();
        break;
      }
      reply(command.id ?? "", "clear_queue", { steering: [], followUp: [] });
      break;
    case "abort":
      if (scenario === "clear-queue-fail" || scenario === "clear-queue-timeout") process.exit(67);
      if (scenario === "clear-queue-late") process.exit(68);
      // The provider must clear the queue before aborting; abort would keep consuming queued messages.
      if (!sawClearQueue) process.exit(66);
      if (scenario === "dialog-late-abort") {
        if (blocking) {
          blocking = false;
          send({ type: "agent_settled", aborted: true });
        }
        const abortId = command.id ?? "";
        setTimeout(() => reply(abortId, "abort"), 120).unref();
        break;
      }
      if (scenario === "dialog-interrupt-blocks-abort") {
        pendingAbortId = command.id ?? "";
        if (sawDuringInterruptCancel) {
          reply(pendingAbortId, "abort");
          send({ type: "agent_settled", aborted: true });
          if (report) writeFileSync(report, "Pi dialog response ok\n");
          pendingAbortId = undefined;
        }
        break;
      }
      reply(command.id ?? "", "abort");
      if (blocking) {
        blocking = false;
        send({ type: "agent_settled", aborted: true });
      }
      break;
    case "extension_ui_response": {
      if (scenario === "dialog-expired-pre-ack") process.exit(64);
      if (scenario === "dialog-expired-then-live") {
        if (!isDeepStrictEqual(command, { type: "extension_ui_response", id: "ui-live", value: "live" }))
          process.exit(64);
        dialogPending = undefined;
        if (report) writeFileSync(report, "Pi dialog response ok\n");
        send({ type: "agent_settled", aborted: false });
        break;
      }
      if (scenario === "dialog-reused-id") {
        if (!isDeepStrictEqual(command, { type: "extension_ui_response", id: "ui-reused", value: "live" }))
          process.exit(64);
        dialogPending = undefined;
        if (report) writeFileSync(report, "Pi dialog response ok\n");
        send({ type: "agent_settled", aborted: false });
        break;
      }
      if (scenario === "dialog-pre-ack-watchdog-resume") {
        if (preAckStep === 1) {
          if (!isDeepStrictEqual(command, { type: "extension_ui_response", id: "ui-pre-1", value: "one" }))
            process.exit(64);
          preAckStep = 2;
          dialogPending = "ui-pre-2";
          send({ type: "extension_ui_request", id: "ui-pre-2", method: "input", title: "Second" });
        } else if (preAckStep === 2) {
          if (!isDeepStrictEqual(command, { type: "extension_ui_response", id: "ui-pre-2", value: "two" }))
            process.exit(64);
          preAckStep = 3;
          dialogPending = undefined;
        } else process.exit(64);
        break;
      }
      if (scenario === "dialog-late-abort") {
        if (!isDeepStrictEqual(command, { type: "extension_ui_response", id: "ui-turn-2", value: "kept alive" }))
          process.exit(64);
        dialogPending = undefined;
        if (report) writeFileSync(report, "Pi dialog response ok\n");
        if (!dialogPromptId) process.exit(64);
        reply(dialogPromptId, "prompt", { disposition: "started" });
        dialogPromptId = undefined;
        send({ type: "agent_settled", aborted: false });
        break;
      }
      if (scenario === "dialog-interrupt-blocks-abort") {
        if (dialogPending === "ui-block-abort") {
          if (!isDeepStrictEqual(command, { type: "extension_ui_response", id: "ui-block-abort", cancelled: true }))
            process.exit(64);
          dialogPending = "ui-during-interrupt";
          send({
            type: "extension_ui_request",
            id: "ui-during-interrupt",
            method: "input",
            title: "During interrupt",
          });
        } else if (dialogPending === "ui-during-interrupt") {
          if (
            !isDeepStrictEqual(command, { type: "extension_ui_response", id: "ui-during-interrupt", cancelled: true })
          )
            process.exit(64);
          dialogPending = undefined;
          sawDuringInterruptCancel = true;
          if (pendingAbortId) {
            reply(pendingAbortId, "abort");
            send({ type: "agent_settled", aborted: true });
            if (report) writeFileSync(report, "Pi dialog response ok\n");
            pendingAbortId = undefined;
          }
        } else process.exit(64);
        break;
      }
      if (!dialogScript || !dialogPending || !dialogScript.expected) process.exit(64);
      const expected = { type: "extension_ui_response", id: dialogPending, ...dialogScript.expected };
      if (!isDeepStrictEqual(command, expected)) process.exit(64);
      dialogPending = undefined;
      if (report) writeFileSync(report, "Pi dialog response ok\n");
      if (dialogScript.beforePromptAck) {
        if (!dialogPromptId) process.exit(64);
        reply(dialogPromptId, "prompt", { disposition: "started" });
        dialogPromptId = undefined;
        send({ type: "agent_settled", aborted: false });
      } else if (!dialogScript.hold && !dialogScript.settle) {
        const delay = dialogScript.notify ? 100 : 0;
        setTimeout(() => send({ type: "agent_settled", aborted: false }), delay).unref();
      }
      break;
    }
    default:
      process.exit(65);
  }
}
process.exit(0);
