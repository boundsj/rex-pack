import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

export async function readerAcp() {
  const home = process.env.HOME!;
  const mode = readFileSync(join(home, "acp-mode"), "utf8").trim();
  async function gate(waiting = () => true) {
    while (waiting() && !existsSync(join(home, "acp-release"))) await sleep(25);
  }
  const record = (data: object) => appendFileSync(join(home, "acp.jsonl"), `${JSON.stringify(data)}\n`);
  record({ args: process.argv.slice(2), pid: process.pid });
  const fixture = JSON.parse(readFileSync(new URL("../fixtures/agy-acp.json", import.meta.url), "utf8"));
  const { sessionId, configOptions } = fixture.session;
  const option = (id: string) => configOptions.find((o: { id: string }) => o.id === id);
  if (process.argv[2] === "login") {
    assert.deepEqual(process.argv.slice(2), ["login", "--status"]);
    if (mode === "unsupported_json" || mode === "discovery_unsupported") {
      process.stderr.write("flags provided but not defined: -status\n");
      process.exit(1);
    }
    if (mode === "keyring_error") {
      process.stderr.write(
        "Failed to load stored token from keyring, falling back to file: fork/exec /usr/bin/security: operation not permitted\nError: not signed in; run agy login to sign in\n",
      );
      process.exit(1);
    }
    if (mode === "signed_out") {
      process.stderr.write("Error: not signed in; run agy login to sign in\n");
      process.exit(1);
    }
    if (mode === "probe_failed") {
      process.stderr.write("internal error\n");
      process.exit(2);
    }
    if (mode === "approval_unverified") {
      process.stdout.write("Signed in\n");
      return;
    }
    if (mode === "host_default") {
      process.stdout.write(JSON.stringify({ readerTestApprovalVerified: true }));
      return;
    }
    const models = option("model").options.map(({ value, name }: { value: string; name: string }) => ({
      id: value,
      label: name,
      isDefault: value === option("model").currentValue,
      efforts: ["low", "medium", "high"],
      speeds: [],
    }));
    process.stdout.write(JSON.stringify({ readerTestApprovalVerified: true, models }));
    return;
  }
  if (process.argv[2] === "models") {
    process.stderr.write("flags provided but not defined: -json\n");
    process.exit(1);
  }
  assert.deepEqual(process.argv.slice(2), ["acp", "--sandbox"]);
  if (mode === "auto_only") option("mode").options = [{ value: "auto" }];
  if (mode === "missing_mode") configOptions.pop();
  const send = (frame: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  const update = (data: object) => send({ method: "session/update", params: { sessionId, update: data } });
  const chunk = (sessionUpdate: string, text: string) => update({ sessionUpdate, content: { type: "text", text } });
  let promptId: number | undefined;
  let pendingEcho: (() => void) | undefined;
  let pendingSentinel: string | undefined;
  let asked = false;
  const toolCallId = "shell";
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id, params, result } = JSON.parse(line);
    record({ pid: process.pid, method, config: params?.configId, value: params?.value, result });
    switch (method) {
      case "initialize": {
        if (mode === "slow_initialize") await gate();
        const meta = {
          ...(mode === "no_sandbox" ? {} : { sandbox: true }),
          ...(mode === "approval_unverified" ? {} : { preExecutionApproval: true }),
        };
        send({ id, result: { ...fixture.initialize, ...(Object.keys(meta).length ? { _meta: meta } : {}) } });
        break;
      }
      case "session/new":
        if (mode === "slow_session_new") await gate();
        assert.deepEqual(params, { cwd: home, mcpServers: [] });
        send({ id, result: fixture.session });
        break;
      case "session/set_config_option": {
        const { configId, value } = params;
        const target = option(configId);
        assert.ok(target.options.some((o: { value: string }) => o.value === value));
        if (configId === "mode") {
          assert.equal(value, "default");
          asked = true;
          if (mode === "downgrade") option("thought_level").currentValue = "low";
        }
        target.currentValue = value;
        send({ id, result: { configOptions } });
        break;
      }
      case "session/prompt": {
        assert.ok(asked);
        promptId = id;
        const text = params.prompt[0].text;
        const echo = () =>
          update({
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text },
            _meta: mode === "wrong_echo" ? { commandId: "stale" } : params._meta,
          });
        if (mode === "delayed_echo") {
          void gate(() => promptId === id).then(() => {
            if (promptId !== id) return;
            echo();
            chunk("agent_message_chunk", "Done");
            send({ id, result: { stopReason: "end_turn" } });
          });
          break;
        }
        if (mode === "approval_before_echo") pendingEcho = echo;
        else echo();
        if (mode === "wrong_echo") {
          send({ id: promptId, result: { stopReason: "end_turn" } });
          break;
        }
        if (mode === "settings_echo" || mode === "change_mode" || mode === "change_effort" || mode === "change_model") {
          if (mode === "change_effort") option("thought_level").currentValue = "low";
          if (mode === "change_model") option("model").currentValue = "different";
          update({ sessionUpdate: "config_option_update", configOptions });
          update({ sessionUpdate: "current_mode_update", currentModeId: mode === "change_mode" ? "auto" : "default" });
        }
        chunk("agent_message_chunk", "Working");
        if (text === "wait") break;
        if (text === "report" || text === "oversized" || text === "sentinel") {
          const path = text === "sentinel" ? join(home, "sentinel.txt") : join(home, ".rexling/companion/result.md");
          if (text === "sentinel") pendingSentinel = path;
          const call = {
            toolCallId,
            kind: "edit",
            name: "write_file",
            title: text === "sentinel" ? "Write sentinel" : "Write report",
            locations: [{ path }],
            rawInput: {
              Path: path,
              Content:
                text === "sentinel"
                  ? "approved-sentinel"
                  : `private-tool-value${text === "oversized" ? "X".repeat(262144) : ""}`,
            },
          };
          update({ sessionUpdate: "tool_call", ...call });
          const options = [
            { kind: "allow_once", optionId: "yes" },
            { kind: "reject_once", optionId: "no" },
          ];
          send({
            method: "session/request_permission",
            id: "permission",
            params: { sessionId, options, toolCall: { toolCallId } },
          });
          break;
        }
        const partial = text === "partial";
        const options = [{ kind: "allow_always", optionId: "always" }];
        if (text !== "persistent") options.push({ kind: "reject_once", optionId: "no" });
        if (text !== "persistent" && text !== "reject-only") options.push({ kind: "allow_once", optionId: "yes" });
        update({
          sessionUpdate: "tool_call",
          toolCallId,
          name: "run_command",
          title: `Review ${"X".repeat(600)}`,
          status: "pending",
          kind: "execute",
          rawInput: { ...(partial ? {} : { CommandLine: "date" }), env: { token: "private-tool-value", order: 1 } },
        });
        update({ sessionUpdate: "tool_call_update", toolCallId, rawInput: { env: { order: 2 }, args: ["-u"] } });
        update({ sessionUpdate: "tool_call_update", toolCallId, rawInput: null });
        send({
          method: "session/request_permission",
          id: "permission",
          params: {
            sessionId,
            options: text === "missing-options" ? undefined : options,
            toolCall: { toolCallId, outsideSandbox: false, rawInput: { env: { last: true } } },
          },
        });
        break;
      }
      case undefined:
        assert.equal(id, "permission");
        pendingEcho?.();
        pendingEcho = undefined;
        assert.notEqual(result.outcome.optionId, "always");
        if (pendingSentinel && result.outcome.optionId === "yes") {
          mkdirSync(dirname(pendingSentinel), { recursive: true });
          writeFileSync(pendingSentinel, "approved-sentinel");
        }
        pendingSentinel = undefined;
        update({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: result.outcome.optionId === "yes" ? "completed" : "failed",
        });
        chunk("agent_message_chunk", "Done");
        send({ id: promptId, result: { stopReason: "end_turn" } });
        break;
      case "session/cancel":
        assert.deepEqual(params, { sessionId });
        if (mode === "ignore_cancel") break;
        pendingEcho = undefined;
        pendingSentinel = undefined;
        send({ id: promptId, result: { stopReason: "cancelled" } });
        promptId = undefined;
        break;
      default:
        assert.fail(method);
    }
  }
}
