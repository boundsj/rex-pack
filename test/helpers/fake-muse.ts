import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

const [scenario, report, ...args] = process.argv.slice(2);
const ask = scenario === "one-shot" || scenario === "cancel";
const mode = ask ? "promptUnmatched" : "onRequest";
const fixture = JSON.parse(readFileSync(new URL("../fixtures/muse-msp.json", import.meta.url), "utf8"));
const sessionId = fixture.sessionStart.session.sessionId;
const uuid7 = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
let turnId: string;
let approvalReceipt = false;
let steerCount = 0;
let request = fixture.approvalRequest;

assert.deepEqual(args, ["serve", "--disable-request-user-input", "--trust-workspace"]);

function send(frame: object): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
}

function notice(method: string, params: object): void {
  send({ method, params });
}

function turnNotice(method: string, params: object): void {
  notice(method, { ...params, sessionId, turnId });
}

function finish(extra?: object): void {
  turnNotice("turn/completed", { ...fixture.turnCompleted, ...extra });
}

function requestApproval(subject: object, offerPersistent = false): void {
  request = { ...fixture.approvalRequest, sessionId, turnId, subject };
  if (offerPersistent)
    request.availableChoices = [
      { choiceId: "standing", label: "For session", scope: "session", decision: "approvedForSession" },
      ...request.availableChoices,
    ];
  approvalReceipt = false;
  send({ id: 1, method: "approval/request", params: request });
  notice("approval/requested", request);
}

for await (const line of createInterface({ input: process.stdin })) {
  const { jsonrpc, id, method, params, result } = JSON.parse(line);
  assert.equal(jsonrpc, "2.0");
  if (params?.commandId !== undefined) assert.match(params.commandId, uuid7);
  const reply = (result: unknown) => send({ id, result });
  const accepted = { commandId: params?.commandId, status: "accepted" };
  switch (method) {
    case "initialize":
      assert.equal(params.clientInfo.name, "rex_pack");
      assert.deepEqual(params.capabilities, { experimentalApi: true, userInputDialogs: false });
      reply(fixture.initialize);
      break;
    case "initialized":
      assert.equal(id, undefined);
      assert.equal(params, undefined);
      break;
    case "account/read":
      reply(scenario === "signed-out" ? { state: "loggedOut", credentialRequired: true } : fixture.account);
      break;
    case "model/list":
      reply(fixture.modelList);
      break;
    case "session/start": {
      assert.deepEqual(params.workspaceRoots, [process.cwd(), dirname(report)]);
      assert.equal(params.approvalMode, mode);
      assert.equal(params.permissionProfile, ask ? ":ask-me" : ":auto-review");
      if (params.modelId) assert.equal(params.modelId, "muse-ember-1.0");
      const base = fixture.sessionStart.session;
      const permissionState = ask
        ? base.permissionState
        : {
            ...base.permissionState,
            profileId: ":auto-review",
            reviewerAuthority: "autoReview",
            axes: { ...base.permissionState.axes, reviewer: "autoReview" },
          };
      reply({
        ...fixture.sessionStart,
        session: {
          ...base,
          modelId: params.modelId ?? base.modelId,
          approvalMode: { ...base.approvalMode, mode },
          permissionState,
        },
      });
      break;
    }
    case "session/setReasoningEffort": {
      assert.equal(params.sessionId, sessionId);
      const effort = scenario === "one-shot" || scenario === "cancel" ? "low" : "high";
      assert.equal(params.reasoningEffort, effort);
      const changed = () =>
        notice("session/reasoningEffortChanged", { ...fixture.effortChanged, reasoningEffort: effort });
      if (effort === "high") changed();
      reply(accepted);
      if (effort === "low") setImmediate(changed);
      break;
    }
    case "turn/start": {
      assert.equal(params.sessionId, sessionId);
      assert.equal(params.reasoningEffort, ask ? "low" : "high");
      const [{ text, type }] = params.input;
      assert.equal(type, "text");
      assert.equal(text, scenario);
      turnId = params.commandId;
      turnNotice("turn/started", { ...fixture.turnStarted, commandId: params.commandId });
      notice("turn/completed", { ...fixture.turnCompleted, sessionId, turnId: fixture.turnCompleted.turnId });
      notice("turn/completed", { ...fixture.turnCompleted, sessionId: "unrelated-session", turnId });
      // Foreground work is done before the ack, so the session knows it by the time startTurn returns.
      if (text === "steer-local") turnNotice("turn/foregroundCompleted", {});
      reply({ ...fixture.turnStart, ...accepted, turnId });
      if (text === "exit") process.exit(19);
      if (text === "limit")
        finish({
          terminal: "failed",
          error: {
            kind: "modelError",
            message: "Usage limit reached",
            retryable: true,
            quota: { limitKind: "window", resetsAtMs: Date.parse("2026-11-29T10:00:00Z") },
          },
        });
      if (text === "refused")
        finish({
          terminal: "failed",
          error: {
            kind: "modelError",
            message: "Request denied",
            requestDenied: true,
            retryable: false,
          },
        });
      if (text === "one-shot" || text === "cancel") {
        requestApproval({ ...fixture.approvalRequest.subject, workspaceRoot: process.cwd() }, true);
      }
      if (text === "report")
        requestApproval({ kind: "fileAccess", access: "write", path: report, toolName: "write_file" });
      if (text === "tools") {
        const emitTool = (
          itemId: string,
          fields: { tool?: string; fallbackText?: string },
          finalStatus = "completed",
        ) => {
          turnNotice("item/started", { item: { kind: "toolCall", itemId, turnId, status: "inProgress", ...fields } });
          turnNotice("item/completed", { item: { kind: "toolCall", itemId, turnId, status: finalStatus, ...fields } });
        };
        emitTool("m-read", { tool: "read_file", fallbackText: "Read /work/PRIVATE_MARKER" });
        emitTool("m-write", { tool: "write_file", fallbackText: "Write /work/a.ts" });
        emitTool("m-del", { tool: "delete_file" });
        emitTool("m-move", { tool: "move_file" });
        emitTool("m-bash", { tool: "bash", fallbackText: "Run echo PRIVATE_MARKER" });
        emitTool("m-grep", { tool: "grep", fallbackText: "Search PRIVATE_MARKER" });
        emitTool("m-web-search", { tool: "web_search", fallbackText: "PRIVATE_MARKER" });
        emitTool("m-web-fetch", { tool: "web_fetch", fallbackText: "https://example.test/PRIVATE_MARKER" });
        emitTool("m-agent", { tool: "agent", fallbackText: "PRIVATE_MARKER" });
        emitTool("m-mcp", { tool: "mcp__github__list_prs" });
        emitTool("m-unknown", { tool: "custom_secret", fallbackText: "PRIVATE_MARKER" }, "failed");
        emitTool("m-fallback-only", { fallbackText: "PRIVATE_MARKER" });
        finish();
      }
      break;
    }
    case undefined:
      // Presentation and the eventual decision are independent.
      assert.equal(id, 1);
      assert.deepEqual(result, {});
      approvalReceipt = true;
      break;
    case "approval/decide":
      assert.notEqual(scenario, "cancel");
      assert(approvalReceipt);
      assert.deepEqual(params, {
        commandId: params.commandId,
        sessionId,
        approvalId: request.approvalId,
        requirementId: request.currentRequirementId,
        choiceId: "allow_once",
      });
      reply({ ...accepted, approvalId: request.approvalId, terminal: true });
      if (scenario === "report") writeFileSync(report, "OK\n");
      turnNotice("item/started", { item: { ...fixture.itemStarted.item, turnId } });
      notice("item/delta", { ...fixture.itemDelta, sessionId });
      turnNotice("item/completed", { item: { ...fixture.itemCompleted.item, turnId } });
      turnNotice("session/tokenUsage", { ...fixture.tokenUsage, modelId: "muse-wonder-1.0" });
      finish();
      break;
    case "turn/steer": {
      // Mirrors MSP 1.4.25: the ack's turnId is the steer's own commandId.
      assert.notEqual(scenario, "steer-local");
      assert.deepEqual(params, {
        commandId: params.commandId,
        sessionId,
        expectedTurnId: turnId,
        input: [{ type: "text", text: "more" }],
      });
      const steered = (commandId: string) =>
        turnNotice("item/completed", {
          item: {
            kind: "userMessage",
            itemId: "steer-item",
            turnId,
            status: "completed",
            text: "more",
            steered: true,
            commandId,
          },
        });
      const ackSteer = () => reply({ ...accepted, turnId: params.commandId });
      if (scenario === "steer") {
        ackSteer();
        steered(params.commandId);
        finish();
      } else if (scenario === "steer-item-first") {
        steered(params.commandId);
        ackSteer();
        finish();
      } else if (scenario === "steer-anon-twice") {
        // Anonymous items. Steer A's item opens, then B is acked, then A's item closes. B's own
        // item never arrives.
        if (++steerCount === 1) {
          turnNotice("item/started", {
            item: { kind: "userMessage", itemId: "anon-a", turnId, status: "inProgress", text: "more", steered: true },
          });
          ackSteer();
        } else {
          ackSteer();
          turnNotice("item/completed", {
            item: { kind: "userMessage", itemId: "anon-a", turnId, status: "completed", text: "more", steered: true },
          });
          turnNotice("turn/foregroundCompleted", {});
        }
      } else if (scenario === "steer-wrong-item") {
        steered("01a225fa-35f1-7b41-8158-000000000000");
        ackSteer();
        turnNotice("turn/foregroundCompleted", {});
      } else if (scenario === "steer-no-item") {
        turnNotice("turn/foregroundCompleted", {});
        ackSteer();
      } else if (scenario === "steer-ack-then-complete") {
        ackSteer();
        finish();
      } else if (scenario === "steer-late") {
        send({
          id,
          error: {
            code: -32030,
            message: `turn/steer command ${params.commandId} rejected: already_terminal`,
            data: {
              kind: "commandRejected",
              retryable: false,
              commandId: params.commandId,
              reason: "already_terminal",
            },
          },
        });
      } else assert.fail(`Unexpected steer scenario: ${scenario}`);
      break;
    }
    case "turn/interrupt":
      assert(scenario === "cancel" || scenario.startsWith("steer"));
      if (scenario === "cancel") assert(approvalReceipt);
      assert.deepEqual(params, { commandId: params.commandId, sessionId, turnId });
      reply({ ...fixture.interrupt, ...accepted, turnId });
      finish({ terminal: "cancelled" });
      break;
    default:
      assert.fail(`Unexpected MSP method: ${method}`);
  }
}
