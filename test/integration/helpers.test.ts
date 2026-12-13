// Smoke tests for the shared real-process helpers: each fake runs as a real child process against
// the real consumer (src/rex.ts, the pinned Claude Agent SDK, the built `rex-pack mcp`).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { TOOL_NAMES } from "../../src/mcp/tools.ts";
import { cliRex, type HttpRexSessionState, inspectSession, sessionRex, verifyBlock } from "../../src/rex.ts";
import { run } from "../../src/sys/rex-command.ts";
import { fakeClaudeCli } from "../helpers/fake-claude-cli.ts";
import { fakeRexCli } from "../helpers/fake-rex-cli.ts";
import { DIST_CLI, REPO, startHttpMcp, startStdioMcp, tempDir } from "../helpers/mcp-harness.ts";

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await sleep(20);
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("Rex probes send EOF without an empty write and still fail on broken payload writes", async (t) => {
  // Model a child closing stdin just before a write, regardless of OS scheduling.
  const end = Socket.prototype.end;
  t.mock.method(Socket.prototype, "end", function (this: Socket, chunk?: string) {
    if (typeof chunk === "string") this.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
    return end.call(this);
  });
  const proc = { rexBin: "/bin/cat", timeoutMs: 2000 };
  assert.equal((await run([], "", proc)).code, 0);
  assert.notEqual((await run([], "payload", proc)).code, 0);
});

test("fake rex runs a real pane process that cliRex can type into, watch, and close", async (t) => {
  const fake = fakeRexCli(t);
  const parent = fake.addSession("parent");
  const proc = { rexBin: fake.rexBin, env: fake.env({ REX_BLOCK: parent.blockId }) };
  const rex = cliRex(parent.blockId, proc);
  const program = `process.stdout.write("ready " + process.env.REX_BLOCK + "\\n");
process.stdin.on("data", (d) => { process.stdout.write("got:" + d); if (String(d).includes("bye")) process.exit(7); });`;
  const block = await rex.open({
    dir: REPO,
    label: "worker",
    command: process.execPath,
    args: ["-e", program],
    anchor: parent.blockId,
  });
  await until(async () => (await rex.screen(block)).includes(`ready ${block}`), "pane output");
  assert.equal(await rex.alive(block), true);
  await rex.type(block, "hello");
  await rex.key(block, "Enter");
  await until(async () => (await rex.screen(block)).includes("got:hello"), "typed input");

  const changed = rex.changed(block, 15_000);
  const started = Date.now();
  // The fake streams events from the moment it logged the `rex events` call, so report after that.
  await until(() => fake.calls().some((call) => call.args[0] === "events"), "rex events subscription");
  fake.setStatus(block, [{ app: "worker", state: "idle", updated_at: new Date().toISOString() }]);
  await changed;
  assert.ok(Date.now() - started < 12_000, "changed() resolved on the status event, not its timeout");
  assert.equal((await rex.status(block))?.state, "idle");

  await rex.type(block, "bye\n");
  await until(() => fake.exit(block) !== null, "pane exit");
  assert.deepEqual(fake.exit(block), { code: 7, signal: null });
  assert.equal(await rex.alive(block), false);
  assert.equal(await verifyBlock(parent.blockId, proc), "open");
  await rex.close(block);
  assert.equal(await rex.exists(block), false);
  assert.ok(fake.events().some((e) => e.type === "block_closed" && e.block_id === block));
});

test("only confirmed parent loss on resume permits a tab in the recorded session", async (t) => {
  const fake = fakeRexCli(t);
  const { blockId, sessionId } = fake.addSession();
  const rex = sessionRex({ attachedBlockId: null, session: null }, { rexBin: fake.rexBin, env: fake.env() });
  const pane = {
    dir: REPO,
    label: "worker",
    command: "/bin/true",
    args: [],
    anchor: blockId,
    workerParent: blockId,
    workerSession: sessionId,
  };
  fake.update((world) => world.force.push({ prefix: ["block", "inspect"], code: 1, stdout: "" }));
  await assert.rejects(rex.open({ ...pane, resume: true }), /Cannot verify pane/);
  fake.update((world) => {
    world.force = [];
    world.blocks[blockId]!.closed = true;
  });
  await assert.rejects(rex.open(pane), /Cannot verify pane/);
  assert.ok(fake.calls().every((c) => c.args[0] === "block"));
  fake.update((world) => delete world.sessions[sessionId]);
  await assert.rejects(rex.open({ ...pane, resume: true }), /session .* was not found/);
  assert.deepEqual(fake.calls().at(-1)?.args.slice(0, 4), ["window", "new", "-s", sessionId]);
});

test("fake rex serves sessionRex: on-demand session, then splits into it", async (t) => {
  const fake = fakeRexCli(t);
  const state: HttpRexSessionState = { attachedBlockId: null, session: null };
  const proc = { rexBin: fake.rexBin, env: fake.env() };
  const rex = sessionRex(state, proc);
  const first = await rex.open({ dir: REPO, label: "a", command: "/bin/sleep", args: ["30"], anchor: "mcp:x" });
  const sessionId = state.session?.sessionId;
  assert.ok(sessionId);
  const second = await rex.open({ dir: REPO, label: "b", command: "/bin/sleep", args: ["30"], anchor: first });
  assert.equal((await inspectSession(sessionId, proc)).status, "open");
  assert.equal(fake.read().blocks[second]?.session, sessionId);
  assert.equal(await rex.alive(second), true);
  await rex.close(second);
  await until(() => fake.exit(second) !== null, "closed pane exit");
});

test("fake claude speaks the SDK wire protocol: tool permission, file write, interrupt", async (t) => {
  const work = tempDir(t);
  const report = join(work, "result.md");
  const fake = fakeClaudeCli(t, {
    fastModeState: "on",
    turns: [
      { text: "wrote it", tool: { name: "Write", input: { file_path: report, content: "LIVE_OK\n" } } },
      { delayMs: 10_000 },
      { text: "second" },
    ],
  });
  const queue: SDKUserMessage[] = [];
  let wake: (() => void) | null = null;
  const push = (text: string) => {
    queue.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: "" });
    wake?.();
  };
  async function* prompts(): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      const next = queue.shift();
      if (next) yield next;
      else await new Promise<void>((resolve) => (wake = resolve));
    }
  }
  const q = query({
    prompt: prompts(),
    options: {
      pathToClaudeCodeExecutable: fake.path,
      cwd: work,
      canUseTool: async (_tool, input) => ({ behavior: "allow", updatedInput: input }),
    },
  });
  const messages = q[Symbol.asyncIterator]();
  const nextResult = async (): Promise<SDKMessage & { type: "result" }> => {
    for (;;) {
      const { value } = await messages.next();
      if (value?.type === "result") return value;
    }
  };
  push("write the report");
  assert.equal((await q.initializationResult()).fast_mode_state, "on");
  // The pinned SDK implements getSettings without typing it; src/providers/claude.ts calls it the same way.
  const settings = (q as unknown as { getSettings(): Promise<unknown> }).getSettings();
  assert.deepEqual(await settings, { effective: {}, sources: [] });
  const first = await nextResult();
  assert.equal(first.subtype === "success" && first.result, "wrote it");
  assert.equal(readFileSync(report, "utf8"), "LIVE_OK\n");
  assert.equal(fake.decisions().length, 1);

  push("slow turn");
  await until(() => fake.received().filter((f) => f.type === "user").length === 2, "second prompt");
  await q.interrupt();
  assert.equal((await nextResult()).subtype, "error_during_execution");
  push("again");
  const third = await nextResult();
  assert.equal(third.subtype === "success" && third.result, "second");
  q.close();
  assert.ok(fake.launches()[0]?.args.includes("stream-json"));
});

test("mcp harness: stdio gate, help over stdio, and token-gated HTTP", { skip: !existsSync(DIST_CLI) }, async (t) => {
  const skill = readFileSync(join(REPO, "skills/rex-pack/SKILL.md"), "utf8");
  const fake = fakeRexCli(t);
  const parent = fake.addSession("parent");
  const state = tempDir(t);
  const env = { REX_PACK_STATE_DIR: state, HOME: state, XDG_CONFIG_HOME: state };

  const stdio = await startStdioMcp(t, { env: fake.env({ ...env, REX_BLOCK: parent.blockId }) });
  const names = (await stdio.client.listTools()).tools.map((tool) => tool.name);
  assert.deepEqual(names.sort(), [...TOOL_NAMES].sort(), stdio.stderr());
  const help = await stdio.client.callTool({ name: "help", arguments: {} });
  assert.equal((help.content as Array<{ text: string }>)[0]?.text, skill);
  assert.deepEqual(await stdio.close(), { code: 0, signal: null });

  const gated = await startStdioMcp(t, { env: fake.env({ ...env, REX_BLOCK: "block:missing" }) });
  await assert.rejects(gated.client.listTools());

  const http = await startHttpMcp(t, { defaultDir: state, env: fake.env({ ...env, REX_BLOCK: undefined }) });
  await assert.rejects(http.connect(null));
  const client = await http.connect();
  assert.equal((await client.listTools()).tools.length, TOOL_NAMES.length);
  assert.deepEqual(await http.stop(), { code: 0, signal: null });
});
