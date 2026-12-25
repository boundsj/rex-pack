import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig, saveConfig, setField } from "../../src/config.ts";
import { boardLabel, likelyQuestion, reader, suggestedReplies } from "../../src/console/read.ts";
import { Job } from "../../src/store.ts";

test("the saved layout is independent of worker transport and can be reset", (t) => {
  const root = mkdtempSync(join(tmpdir(), "layout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "config.json");
  const initial = setField(loadConfig(path), "codex.transport", "pane");
  assert.equal(initial.layout, undefined);
  saveConfig(setField(initial, "layout", "consolidated"), path);
  assert.deepEqual(loadConfig(path), { ...initial, layout: "consolidated" });
  assert.throws(() => setField(initial, "layout", "other"));
  assert.equal(setField(initial, "layout", "panes").layout, "panes");
  assert.deepEqual(setField(loadConfig(path), "layout", undefined), initial);
});

test("passive console observes live requests and completed reports ahead of the stored row", (t) => {
  const state = mkdtempSync(join(tmpdir(), "console-read-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const dir = join(state, "hosts", "job");
  mkdirSync(join(dir, "turns", "1"), { recursive: true });
  const at = new Date().toISOString();
  const job = Job.parse({
    id: "job",
    label: "task",
    parent_block: "block",
    block_id: "worker",
    status: "running",
    model: "cli-default",
    provider: "codex",
    transport: "host",
    workdir: state,
    job_dir: state,
    detail: null,
    created_at: at,
    sent_at: at,
    finished_at: null,
  });
  assert.equal(boardLabel(job), "task");
  assert.equal(boardLabel({ ...job, label: job.id }), "codex · job");
  const events: unknown[] = [];
  const log = (value: object) => {
    events.push({ ...value, seq: events.length + 1, at });
    writeFileSync(join(dir, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  };
  const read = reader(state);
  log({ type: "turn.accepted", turn: 1, commandId: "demo", by: "cli" });
  log({ type: "model", nativeTurnId: "demo", model: "served" });
  log({
    type: "request.opened",
    request: {
      id: "r1",
      seq: 3,
      turn: 1,
      nativeTurnId: "demo",
      nativeId: "approval",
      method: "approve",
      kind: "command",
      blocking: true,
      title: "Allow?",
      command: "npm test",
    },
  });
  assert.equal(read(job).status, "Review");
  assert.equal(read(job).model, "served");
  log({ type: "request.resolved", id: "r1", outcome: "deny", by: "pane" });
  assert.equal(read(job).attention, false);
  const text = "Which color do you prefer for the test summary?\n- Teal\n- Orange\n- Violet";
  assert.equal(likelyQuestion("Does the library work?"), false);
  assert.equal(likelyQuestion("Question: Choose a color"), true);
  log({ type: "message", nativeTurnId: "demo", text });
  assert.equal(read(job).possibleQuestion, true);
  assert.deepEqual(read(job).suggestions, ["Teal", "Orange", "Violet"]);
  assert.equal(suggestedReplies("Which?\n- One\n- One"), undefined);
  assert.equal(suggestedReplies("Which?\n- One\n- Two\nMore context"), undefined);
  assert.equal(read(job).attention, false);
  assert.equal(read(job).status, "running");
  assert.equal(read(job).request, undefined);
  log({ type: "turn.steered", turn: 1, nativeTurnId: "demo", commandId: "steer" });
  assert.equal(read(job).possibleQuestion, undefined);
  const prompt = {
    id: "r2",
    seq: 7,
    turn: 1,
    nativeTurnId: "demo",
    nativeId: "ask",
    method: "ask",
    kind: "question",
    blocking: true,
    title: "Choose",
  };
  const q = { id: "color", text: "Which color?", secret: false, options: ["Teal", "Orange", "Violet"] };
  for (const [options, secret] of [
    [q.options, false],
    [["A", "A"], false],
    [q.options, true],
  ] as const) {
    log({ type: "request.opened", request: { ...prompt, questions: [{ ...q, options, secret }] } });
    const row = read(job);
    assert.equal(row.status, "Question");
    assert.equal(row.request?.choices, options === q.options && !secret ? 3 : undefined);
    assert.equal(row.request?.inline, !secret);
    assert.equal(row.possibleQuestion, undefined);
    log({ type: "request.resolved", id: "r2", outcome: "answer", by: "pane" });
  }
  writeFileSync(join(dir, "turns", "1", "result.md"), "Demo complete");
  log({ type: "turn.ended", turn: 1, status: "completed", report: { mtime: Date.now(), sha256: "0".repeat(64) } });
  assert.equal(read(job).status, "done");
  assert.ok(read(job).detail.includes("Demo complete"));
  assert.equal(job.status, "running");
});
