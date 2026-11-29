import assert from "node:assert/strict";
import { test } from "node:test";
import { renderEvents, renderQuestionPrompt, renderRequest, safeText, statusOsc } from "../src/host/render.ts";

test("the current question prompt shows its position, options and hidden input state", () => {
  const question = { id: "q", text: "Which folder?\x07", options: ["a", "b"], secret: true };
  assert.equal(renderQuestionPrompt(question, 1, 3),
    "Question 2 of 3: Which folder?\na | b\nType your answer and press Enter. Input is hidden.\nType /decline to decline or //decline to answer with /decline.\n");
  assert.equal(renderQuestionPrompt({ ...question, secret: false }, 0, 1),
    "Which folder?\na | b\nType your answer and press Enter.\nType /decline to decline or //decline to answer with /decline.\n");
});

test("request rendering shows scope, paths, questions and the bound ID", () => {
  const request = renderRequest({
    id: "r4", turn: 2, seq: 9, nativeId: "provider", nativeTurnId: null,
    kind: "permission", scope: "turn", blocking: true, method: "item/permissions/requestApproval", title: "Inspect a folder",
    command: "ls /example", cwd: "/work", paths: ["/example"], reason: "inspect settings",
    questions: [{ id: "q", text: "Which folder?", options: ["a", "b"], secret: true }],
  });
  for (const text of ["r4", "ls /example", "/work", "/example", "inspect settings", "For the rest of this turn.", "Which folder?", "a | b"]) {
    assert(request.includes(text), request);
  }
});

test("replayed events escape terminal controls and show turn, model and position", () => {
  const rendered = renderEvents([{
    type: "turn.ended", turn: 2, status: "completed", report: null,
    model: "somemodel\x1b]7501;state=blocked\x07", seq: 9, at: "2026-11-28T00:00:00.000Z",
  }]);
  assert.match(rendered, /^9 .*Turn 2 completed · somemodel/);
  assert(!/[\x07\x1b]/.test(rendered));
  assert.equal(safeText("Hello\ra\n\x00World"), "Helloa\nWorld");
  assert.equal(statusOsc("blocked"), "\x1b]7501;state=blocked:app=rex-pack\x1b\\");
});
