#!/usr/bin/env -S node --experimental-strip-types
// Replay fixture replies over the app-server subprocess interface.
import assert from "node:assert/strict";
import { appendFileSync, closeSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

assert.deepEqual(process.argv.slice(2), ["app-server"]);
const configHome = process.env.CODEX_HOME ?? process.cwd();
const spec = JSON.parse(readFileSync(join(configHome, "fake.json"), "utf8"));
const fixture = JSON.parse(readFileSync(new URL("../fixtures/codex/session.json", import.meta.url), "utf8"));
const log = join(configHome, "wire.jsonl");
appendFileSync(
  log,
  `${JSON.stringify({
    env: { configHome: process.env.CODEX_HOME, rexPack: !!process.env.REX_PACK_FIXTURE },
    cwd: process.cwd(),
  })}\n`,
);
let turns = 0;
function write(...frames: unknown[]): void {
  process.stdout.write(frames.map((frame) => `${JSON.stringify(frame)}\n`).join(""));
}
function notify(method: string, params: unknown): object {
  return { method, params };
}
function completion(turn: string, status = "completed", error = null): object {
  return notify("turn/completed", {
    threadId: "fixture-thread",
    turn: { id: turn, status, error },
  });
}

// A Turn as Codex 0.172 sends it. Scripts may set `itemsView`; otherwise a turn with items is "full"
// and one without is "notLoaded".
function nativeTurn(turn: Record<string, unknown>) {
  const items = Array.isArray(turn.items) ? turn.items : [];
  return {
    rootTurnId: null,
    error: null,
    startedAt: null,
    completedAt: null,
    durationMs: null,
    itemsView: items.length ? "full" : "notLoaded",
    ...turn,
    items,
  };
}

// With `inheritNetworkAccess`, the fake acts as if the user's config.toml set
// sandbox_workspace_write.network_access = true: the thread keeps network access unless the request
// overrides that exact dotted key with false. Explicit `thread` fields in the spec still win.
function threadSandbox(params: { config?: Record<string, unknown> }) {
  const sandbox = fixture["thread/start"].sandbox;
  if (!spec.inheritNetworkAccess) return sandbox;
  return { ...sandbox, networkAccess: params.config?.["sandbox_workspace_write.network_access"] !== false };
}

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const frame = JSON.parse(line);
  appendFileSync(log, `${line}\n`);
  const { method, id, params } = frame;
  const reply = (result: unknown) => write({ id, result });
  switch (method) {
    case "initialize": {
      const response = Buffer.from(`${JSON.stringify({ id, jsonrpc: "2.0", result: fixture[method] })}\r\n`);
      process.stdout.write(response.subarray(0, 13));
      await new Promise((resolve) => setImmediate(resolve));
      process.stdout.write(response.subarray(13));
      break;
    }
    case "initialized":
      break;
    case "account/read":
      if (spec.serverRequest) write({ id: 900, method: "item/commandExecution/requestApproval", params: {} });
      reply(spec.signedOut ? { account: null, requiresOpenaiAuth: true } : (spec.account ?? fixture[method]));
      break;
    case "thread/start":
      write(
        {
          id,
          result: {
            ...fixture[method],
            approvalsReviewer: params.approvalsReviewer,
            sandbox: threadSandbox(params),
            ...spec.thread,
          },
        },
        ...(spec.startupSettings ?? []).map((settings: unknown) => notify("thread/settings/updated", settings)),
      );
      break;
    case "thread/resume":
      // Resume, in Codex 0.172's shape: `resumeTurns` is the history the reply carries (oldest first),
      // `resumeCursor` is its turnsBackwardsCursor (thread/turns/list with sortDirection "desc" reads
      // `turnPages[cursor]`, newest first; no cursor reads `turnPages[""]`), and `resumeNotifications`
      // follow the reply at once.
      write(
        {
          id,
          result: {
            ...fixture["thread/start"],
            approvalsReviewer: params.approvalsReviewer,
            sandbox: threadSandbox(params),
            ...spec.thread,
            thread: { id: spec.resumeThreadId ?? params.threadId, turns: (spec.resumeTurns ?? []).map(nativeTurn) },
            turnsBackwardsCursor: spec.resumeCursor ?? null,
            itemsBackwardsCursor: null,
            initialTurnsPage: null,
          },
        },
        ...(spec.resumeNotifications ?? []),
      );
      break;
    case "thread/turns/list": {
      // Backwards cursors are only valid with a descending listing.
      if (params.sortDirection !== "desc") {
        write({ id, error: { code: -32600, message: "turnsBackwardsCursor requires sortDirection desc" } });
        break;
      }
      const page = spec.turnPages?.[params.cursor ?? ""] ?? { data: [], nextCursor: null };
      reply({ backwardsCursor: null, ...page, data: page.data.map(nativeTurn) });
      break;
    }
    case "thread/items/list": {
      // `itemPages["<turnId>:<cursor or empty>"]`. Each item is sent wrapped in a ThreadItemEntry.
      const page = spec.itemPages?.[`${params.turnId}:${params.cursor ?? ""}`] ?? { data: [], nextCursor: null };
      reply({
        backwardsCursor: null,
        ...page,
        data: page.data.map((item: Record<string, unknown>) =>
          "item" in item ? item : { turnId: params.turnId, item, startedAtMs: null, completedAtMs: null },
        ),
      });
      break;
    }
    case "thread/archive":
      reply({});
      break;
    case "model/list":
      reply(spec.models ? { data: spec.models, nextCursor: null } : fixture[method][params.cursor ? 1 : 0]);
      break;
    case "turn/start": {
      const turnId = `native-${++turns}`;
      const context = { threadId: "fixture-thread", turnId };
      const started = { id, result: { turn: { id: turnId, status: "inProgress", error: null } } };
      switch (spec.scenario) {
        case "requests": {
          const requests =
            spec.requests ??
            readFileSync(new URL("../fixtures/codex/requests.jsonl", import.meta.url), "utf8")
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line));
          write(
            notify("item/started", {
              ...context,
              item: { type: "fileChange", id: "patch", changes: [{ path: "/fixture/patch.txt" }] },
            }),
            ...requests,
            started,
          );
          break;
        }
        case "settings-mid-turn":
          write(
            started,
            ...(spec.settings ?? []).map((settings: unknown) => notify("thread/settings/updated", settings)),
            completion(turnId),
          );
          break;
        case "settings-after-turn":
          write(
            started,
            completion(turnId),
            ...(spec.settings ?? []).map((settings: unknown) => notify("thread/settings/updated", settings)),
          );
          break;
        case "withdraw":
          write(
            started,
            { id: 41, method: "item/commandExecution/requestApproval", params: { ...context } },
            notify("serverRequest/resolved", { threadId: "fixture-thread", requestId: 41 }),
          );
          break;
        case "immediate":
          write(
            completion("stale"),
            ...(turns === 1 ? [notify("model/rerouted", { ...context, toModel: "routed-model" })] : []),
            started,
            notify("item/agentMessage/delta", { ...context, delta: "a" }),
            notify("item/completed", { ...context, item: { type: "agentMessage", id: "msg", text: "abc" } }),
            completion(turnId),
            completion(turnId),
            completion(turnId, "failed"),
          );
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
          setInterval(() => undefined, 1000);
          break;
        case "no-accept":
          write(started, {
            id: 51,
            method: "item/commandExecution/requestApproval",
            params: {
              ...context,
              availableDecisions: ["acceptForSession", "decline", "cancel"],
            },
          });
          break;
        case "bad-frame":
          process.stdout.write("not-json\n");
          break;
        case "usage-limit":
          write(
            started,
            completion(turnId, "failed", {
              message: "fixture quota reached",
              codexErrorInfo: "usageLimitExceeded",
            }),
          );
          break;
        case "startup-error":
          write({ id, error: { code: -32000, message: "Unknown model", data: { codexErrorInfo: "modelNotFound" } } });
          break;
        case "tools":
          write(
            started,
            notify("item/started", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-read",
                status: "inProgress",
                command: "cat src/host/session.ts",
                commandActions: [
                  { type: "read", command: "cat src/host/session.ts", name: "session.ts", path: "src/host/session.ts" },
                ],
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-read",
                status: "completed",
                command: "cat src/host/session.ts",
                exitCode: 0,
                durationMs: 14,
                commandActions: [
                  { type: "read", command: "cat src/host/session.ts", name: "session.ts", path: "src/host/session.ts" },
                ],
              },
            }),
            notify("item/started", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-search",
                status: "inProgress",
                command: "rg PRIVATE_MARKER src/host",
                commandActions: [
                  { type: "search", command: "rg PRIVATE_MARKER src/host", query: "PRIVATE_MARKER", path: "src/host" },
                ],
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-search",
                status: "completed",
                command: "rg PRIVATE_MARKER src/host",
                exitCode: 0,
                durationMs: 22,
                commandActions: [
                  { type: "search", command: "rg PRIVATE_MARKER src/host", query: "PRIVATE_MARKER", path: "src/host" },
                ],
              },
            }),
            notify("item/started", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-search-empty",
                status: "inProgress",
                command: "rg PRIVATE_MARKER src/host",
                commandActions: [
                  { type: "search", command: "rg PRIVATE_MARKER src/host", query: "PRIVATE_MARKER", path: "src/host" },
                ],
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-search-empty",
                status: "failed",
                command: "rg PRIVATE_MARKER src/host",
                exitCode: 1,
                durationMs: 18,
                commandActions: [
                  { type: "search", command: "rg PRIVATE_MARKER src/host", query: "PRIVATE_MARKER", path: "src/host" },
                ],
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-search-err",
                status: "failed",
                command: "rg '[' src/host",
                exitCode: 2,
                durationMs: 9,
                commandActions: [{ type: "search", command: "rg '[' src/host", query: "[", path: "src/host" }],
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-search-find",
                status: "failed",
                command: "find src/host -name missing",
                exitCode: 1,
                durationMs: 9,
                commandActions: [{ type: "search", command: "find src/host -name missing", path: "src/host" }],
              },
            }),
            notify("item/started", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-list",
                status: "inProgress",
                command: "ls src/providers",
                commandActions: [{ type: "listFiles", command: "ls src/providers", path: "src/providers" }],
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-list",
                status: "completed",
                command: "ls src/providers",
                exitCode: 0,
                durationMs: 5,
                commandActions: [{ type: "listFiles", command: "ls src/providers", path: "src/providers" }],
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-list-fail",
                status: "failed",
                command: "ls /missing-dir",
                exitCode: 1,
                durationMs: 7,
                commandActions: [{ type: "listFiles", command: "ls /missing-dir", path: "/missing-dir" }],
              },
            }),
            notify("item/started", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-test",
                status: "inProgress",
                command: "npm test -- --token PRIVATE_MARKER",
                commandActions: [],
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-test",
                status: "completed",
                command: "npm test -- --token PRIVATE_MARKER",
                commandActions: [],
                exitCode: 1,
                durationMs: 1250,
                aggregatedOutput: "ℹ tests 5\nℹ pass 4\nℹ fail 1\nℹ skipped 0\n",
              },
            }),
            notify("item/started", {
              ...context,
              item: { type: "commandExecution", id: "cmd-run", status: "inProgress", command: "git status --short" },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-run",
                status: "completed",
                command: "git status --short",
                exitCode: 0,
                durationMs: 31,
              },
            }),
            notify("item/started", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-mixed-search",
                status: "inProgress",
                command: "rg needle && helper FIELD_MARKER",
                commandActions: [
                  { type: "search", command: "rg needle", query: "needle" },
                  { type: "unknown", command: "helper FIELD_MARKER", path: "FIELD_MARKER" },
                ],
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-mixed-search",
                status: "completed",
                command: "rg needle && helper FIELD_MARKER",
                exitCode: 0,
                durationMs: 17,
                commandActions: [
                  { type: "search", command: "rg needle", query: "needle" },
                  { type: "unknown", command: "helper FIELD_MARKER", path: "FIELD_MARKER" },
                ],
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-mixed-search-fail",
                status: "failed",
                command: "rg needle && helper FIELD_MARKER",
                exitCode: 1,
                durationMs: 11,
                commandActions: [
                  { type: "search", command: "rg needle", query: "needle" },
                  { type: "unknown", command: "helper FIELD_MARKER", path: "FIELD_MARKER" },
                ],
              },
            }),
            notify("item/started", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-cargo",
                status: "inProgress",
                command: "cargo test --workspace",
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-cargo",
                status: "completed",
                command: "cargo test --workspace",
                exitCode: 0,
                durationMs: 4100,
                aggregatedOutput: [
                  "...truncated...",
                  "Tests: 2 passed",
                  "test result: ok. 12 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out",
                  "test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out",
                ].join("\n"),
              },
            }),
            notify("item/started", {
              ...context,
              item: {
                type: "fileChange",
                id: "fc-ok",
                status: "inProgress",
                changes: [
                  { path: "/fixture/a.ts", kind: { type: "update", move_path: "/fixture/a-moved.ts" } },
                  { path: "/fixture/b.ts", kind: { type: "update" } },
                ],
              },
            }),
            { id: 61, method: "item/fileChange/requestApproval", params: { ...context, itemId: "fc-ok" } },
            notify("item/completed", {
              ...context,
              item: {
                type: "fileChange",
                id: "fc-ok",
                status: "completed",
                changes: [
                  {
                    path: "/fixture/a.ts",
                    kind: { type: "update", move_path: "/fixture/a-moved.ts" },
                    diff: "--- a/a.ts\n+++ b/a.ts\n@@ -1,3 +1,4 @@\n ctx\n-old\n---removed-dashes\n+new\n+++added-pluses\n+extra\n",
                  },
                  {
                    path: "/fixture/b.ts",
                    kind: { type: "update" },
                    diff: "--- a/b.ts\n+++ b/b.ts\n@@ -1,1 +1,2 @@\n keep\n+added-in-b\n",
                  },
                ],
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "fileChange",
                id: "fc-failed",
                status: "failed",
                changes: [{ path: "/fixture/fail.ts", diff: "@@ -1,1 +1,1 @@\n-a\n+b\n" }],
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "fileChange",
                id: "fc-declined",
                status: "declined",
                changes: [{ path: "/fixture/dec.ts", diff: "@@ -1,1 +1,1 @@\n-a\n+b\n" }],
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "fileChange",
                id: "fc-missing-diff",
                status: "completed",
                changes: [{ path: "/fixture/c.ts", diff: "@@ -1,1 +1,1 @@\n-a\n+b\n" }, { path: "/fixture/d.ts" }],
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "fileChange",
                id: "fc-bad-diff",
                status: "completed",
                changes: [{ path: "/fixture/e.ts", diff: "@@ -1,3 +1,3 @@\n-only-one-line\n" }],
              },
            }),
            notify("item/started", {
              ...context,
              item: {
                type: "mcpToolCall",
                id: "mcp-1",
                status: "inProgress",
                server: "github",
                tool: "list_prs",
                arguments: { token: "PRIVATE_MARKER" },
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "mcpToolCall",
                id: "mcp-1",
                status: "completed",
                server: "github",
                tool: "list_prs",
                durationMs: 88,
                arguments: { token: "PRIVATE_MARKER" },
              },
            }),
            notify("item/completed", {
              ...context,
              item: { type: "dynamicToolCall", id: "dyn-1", status: "completed", tool: "custom_dyn", durationMs: 19 },
            }),
            notify("item/started", {
              ...context,
              item: {
                type: "collabAgentToolCall",
                id: "collab-1",
                status: "inProgress",
                tool: "spawn_agent",
                prompt: "PRIVATE_MARKER",
                model: "secret-model",
              },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "collabAgentToolCall",
                id: "collab-1",
                status: "completed",
                tool: "spawn_agent",
                prompt: "PRIVATE_MARKER",
                model: "secret-model",
              },
            }),
            notify("item/completed", {
              ...context,
              item: { type: "webSearch", id: "ignored-web", status: "completed", query: "PRIVATE_MARKER" },
            }),
            notify("item/completed", {
              ...context,
              item: { type: "imageView", id: "ignored-img", status: "completed", path: "/fixture/img.png" },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-malformed",
                status: "completed",
                command: "unknown-tool --flag PRIVATE_MARKER",
                commandActions: [null, 42],
                exitCode: "bad",
                durationMs: -5,
                aggregatedOutput: 123,
              },
            }),
            completion(turnId),
          );
          break;
        case "overflow-metrics":
          write(
            started,
            notify("item/started", {
              ...context,
              item: { type: "commandExecution", id: "cmd-overflow-jest", status: "inProgress", command: "npx jest" },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-overflow-jest",
                status: "completed",
                command: "npx jest",
                exitCode: 9007199254740992,
                durationMs: 9007199254740992,
                aggregatedOutput:
                  "Test Suites: 1 passed, 1 total\nTests: 9007199254740992 passed, 9007199254740992 total\nTime: 0.1 s\n",
              },
            }),
            notify("item/started", {
              ...context,
              item: { type: "commandExecution", id: "cmd-overflow-bare", status: "inProgress", command: "npm test" },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-overflow-bare",
                status: "completed",
                command: "npm test",
                exitCode: 0,
                durationMs: 20,
                aggregatedOutput: "Tests: 9007199254740992 passed\n",
              },
            }),
            notify("item/started", {
              ...context,
              item: { type: "commandExecution", id: "cmd-after", status: "inProgress", command: "git status" },
            }),
            notify("item/completed", {
              ...context,
              item: {
                type: "commandExecution",
                id: "cmd-after",
                status: "completed",
                command: "git status",
                exitCode: 0,
                durationMs: 12,
              },
            }),
            completion(turnId),
          );
          break;
        default:
          write(started);
      }
      break;
    }
    case "turn/steer": {
      // Scenarios: steer (confirm and finish in one write), steer-mismatch, steer-refused.
      const turnId = `native-${turns}`;
      assert.deepEqual(params, {
        threadId: "fixture-thread",
        expectedTurnId: turnId,
        input: [{ type: "text", text: spec.steerText, text_elements: [] }],
      });
      if (spec.scenario === "steer-refused") {
        write({ id, error: { code: -32600, message: "expected active turn id `x` but found `y`" } });
      } else if (spec.scenario === "steer-mismatch") {
        reply({ turnId: "other" });
      } else {
        write({ id, result: { turnId } }, completion(turnId));
      }
      break;
    }
    case "thread/read":
      // Scripted thread history for probes: `threadReadTurns` lists the turns and their status.
      reply({ thread: { model: spec.thread?.model ?? "fixture-model", turns: spec.threadReadTurns ?? [] } });
      break;
    case "turn/interrupt":
      write({ id, result: {} }, completion(params.turnId, "interrupted"));
      break;
    case "account/rateLimits/read":
      if (spec.hangRateLimits) {
        writeFileSync(join(configHome, "pid"), String(process.pid));
        break;
      }
      reply(spec.rateLimits ?? fixture[method]);
      break;
    default:
      break;
  }
}
