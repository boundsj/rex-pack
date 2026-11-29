#!/usr/bin/env -S node --experimental-strip-types
// Replay fixture replies over the app-server subprocess interface.
import assert from "node:assert/strict";
import { appendFileSync, closeSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

assert.deepEqual(process.argv.slice(2), ["app-server"]);
const configHome = process.env.CODEX_HOME ?? process.cwd();
const spec = JSON.parse(readFileSync(join(configHome, "fake.json"), "utf8"));
const fixture = JSON.parse(readFileSync(new URL("./fixtures/codex/session.json", import.meta.url), "utf8"));
const log = join(configHome, "wire.jsonl");
appendFileSync(log, JSON.stringify({
  env: { configHome: process.env.CODEX_HOME, rexPack: !!process.env.REX_PACK_FIXTURE },
  cwd: process.cwd(),
}) + "\n");
let turns = 0;
function write(...frames: unknown[]): void {
  process.stdout.write(frames.map((frame) => JSON.stringify(frame) + "\n").join(""));
}
function notify(method: string, params: unknown): object {
  return { method, params };
}
function completion(turn: string, status = "completed", error = null): object {
  return notify("turn/completed", {
    threadId: "fixture-thread", turn: { id: turn, status, error },
  });
}

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const frame = JSON.parse(line);
  appendFileSync(log, line + "\n");
  const { method, id, params } = frame;
  const reply = (result: unknown) => write({ id, result });
  switch (method) {
    case "initialize": {
      const response = Buffer.from(JSON.stringify({ id, jsonrpc: "2.0", result: fixture[method] }) + "\r\n");
      process.stdout.write(response.subarray(0, 13));
      await new Promise((resolve) => setImmediate(resolve));
      process.stdout.write(response.subarray(13));
      break;
    }
    case "initialized":
      break;
    case "account/read":
      reply(spec.signedOut ? { account: null, requiresOpenaiAuth: true } : fixture[method]);
      break;
    case "thread/start":
      reply({ ...fixture[method], approvalsReviewer: params.approvalsReviewer, ...spec.thread });
      break;
    case "model/list":
      reply(fixture[method][params.cursor ? 1 : 0]);
      break;
    case "turn/start": {
      const turnId = `native-${++turns}`;
      const context = { threadId: "fixture-thread", turnId };
      const started = { id, result: { turn: { id: turnId, status: "inProgress", error: null } } };
      switch (spec.scenario) {
        case "requests": {
          const requests = readFileSync(new URL("./fixtures/codex/requests.jsonl", import.meta.url), "utf8")
            .trim().split("\n").map((line) => JSON.parse(line));
          write(notify("item/started", {
            ...context, item: { type: "fileChange", id: "patch", changes: [{ path: "/fixture/patch.txt" }] },
          }), ...requests, started);
          break;
        }
        case "withdraw":
          write(started, { id: 41, method: "item/commandExecution/requestApproval", params: { ...context } },
            notify("serverRequest/resolved", { threadId: "fixture-thread", requestId: 41 }));
          break;
        case "immediate":
          write(completion("stale"),
            ...(turns === 1 ? [notify("model/rerouted", { ...context, toModel: "routed-model" })] : []),
            started, notify("item/agentMessage/delta", { ...context, delta: "a" }),
            notify("item/completed", { ...context, item: { type: "agentMessage", id: "msg", text: "abc" } }),
            completion(turnId), completion(turnId), completion(turnId, "failed"));
          break;
        case "exit":
          process.stderr.write("fixture exit\n");
          write(started);
          process.exitCode = 19;
          lines.close();
          break;
        case "stdout-eof":
          write(started, notify("item/agentMessage/delta", { ...context, delta: "final complete frame" }));
          await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
          closeSync(1);
          // Keep the child and stderr alive even if the parent closes stdin.
          setInterval(() => {}, 1000);
          break;
        case "no-accept":
          write(started, { id: 51, method: "item/commandExecution/requestApproval", params: {
            ...context, availableDecisions: ["acceptForSession", "decline", "cancel"],
          } });
          break;
        case "bad-frame":
          process.stdout.write("not-json\n");
          break;
        case "usage-limit":
          write(started, completion(turnId, "failed", {
            message: "fixture quota reached", codexErrorInfo: "usageLimitExceeded",
          }));
          break;
        case "startup-error":
          write({ id, error: { code: -32000, message: "Unknown model", data: { codexErrorInfo: "modelNotFound" } } });
          break;
        default:
          write(started);
      }
      break;
    }
    case "turn/interrupt":
      write({ id, result: {} }, completion(params.turnId, "interrupted"));
      break;
    case "account/rateLimits/read":
      reply(fixture[method]);
      break;
  }
}
