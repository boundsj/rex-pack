// Scripted Pi RPC fake: LF-delimited commands in, responses and events out (the fake side may use readline).
// Usage: node --experimental-strip-types test/helpers/fake-pi.ts <scenario> [reportPath]
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [scenario = "turn", report] = process.argv.slice(2);
if (process.argv.includes("--version")) {
  const versionOutput: Record<string, string> = {
    "old-version": "0.78.0\n",
    "pre-110-version": "1.0.9\n",
    "prerelease-min-version": "1.1.0-rc.1\n",
    "min-version": "1.1.0\n",
    "multiline-version": "1.12.0\nextra output\n",
    "unknown-version": "pi dev-build\n",
  };
  process.stdout.write(versionOutput[scenario] ?? "1.12.0\n");
  process.exit(0);
}
const sessionId = "pi-fake-session";
const model = { id: "fake-model", provider: "fake", name: "Fake Model" };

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

for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line) as { id?: string; type?: string; message?: string };
  switch (command.type) {
    case "get_state":
      reply(
        command.id ?? "",
        "get_state",
        scenario === "no-model-selected"
          ? { sessionId, model: null, thinkingLevel: "medium", isStreaming: false }
          : scenario === "clamped-thinking"
            ? state("high")
            : state(),
      );
      break;
    case "prompt": {
      const id = command.id ?? "";
      if (scenario === "handled") {
        reply(id, "prompt", { disposition: "handled" });
        break;
      }
      if (scenario === "queued") {
        reply(id, "prompt", { disposition: "queued" });
        stream(command.message ?? "");
        break;
      }
      if (scenario === "prompt-failure") {
        send({ id, type: "response", command: "prompt", success: false, error: "provider exploded" });
        break;
      }
      if (scenario === "malformed-prompt-success") {
        send({ id, type: "response", command: "prompt", data: { disposition: "started" } });
        break;
      }
      if (scenario === "malformed-prompt-command") {
        send({ id, type: "response", command: "get_state", success: true, data: { disposition: "started" } });
        break;
      }
      if (scenario === "malformed-prompt-disposition") {
        send({ id, type: "response", command: "prompt", success: true, data: {} });
        break;
      }
      if (scenario === "silent") break;
      if (scenario === "descendant") {
        // A descendant keeps stdout open while the leader exits, leaving the prompt pending.
        // The timer must stay ref'd: an unref'd one lets the descendant exit immediately, so stdout
        // closes through the pre-fix path and the hold is never actually exercised.
        spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], { stdio: "inherit" });
        process.exit(9);
      }
      reply(id, "prompt", { disposition: "started" });
      if (scenario === "exit") {
        send({ type: "agent_start" });
        process.exit(19);
      }
      if (
        scenario === "blocking" ||
        scenario === "clear-queue-fail" ||
        scenario === "clear-queue-timeout" ||
        scenario === "clear-queue-late"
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
      if (scenario === "tools") {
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
      if (scenario === "dialog" || scenario === "dialogs") {
        dialogPending = "ui-1";
        send({ type: "agent_start" });
        if (scenario === "dialogs") {
          send({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Sure?" });
          // Fire-and-forget: the provider must never reply to this one.
          send({ type: "extension_ui_request", id: "notify-1", method: "notify", message: "fyi" });
        } else {
          send({ type: "extension_ui_request", id: "ui-1", method: "select", title: "Pick one", options: ["a", "b"] });
        }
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
      reply(command.id ?? "", "abort");
      if (blocking) {
        blocking = false;
        send({ type: "agent_settled", aborted: true });
      }
      break;
    case "extension_ui_response":
      // A reply to the fire-and-forget notification is a bug.
      if (command.id === "notify-1") process.exit(64);
      if (dialogPending && command.id === dialogPending) {
        if (command.cancelled !== true) process.exit(64);
        dialogPending = undefined;
        if (scenario === "dialogs") {
          // Give a stray notification reply time to arrive before settling.
          setTimeout(() => send({ type: "agent_settled", aborted: false }), 100).unref();
        } else {
          send({ type: "agent_start" });
          send({ type: "agent_settled", aborted: false });
        }
      }
      break;
    default:
      process.exit(65);
  }
}
process.exit(0);
