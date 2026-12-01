import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { displayWidth, type RenderOptions } from "../src/host/format.ts";
import { LogEvent, type PendingRequest } from "../src/host/protocol.ts";
import {
  createViewState,
  reduceEvent,
  reduceNotice,
  renderAction,
  renderCommit,
  renderEvents,
  renderFinishCard,
  renderHeader,
  renderLiveFooter,
  renderNarration,
  renderQuestionPrompt,
  renderRequest,
  renderRequestCard,
  renderTranscript,
  safeText,
  statusOsc,
  formatResetClock,
  waitingLine,
  type HeaderInfo,
} from "../src/host/render.ts";
import { PaneWriter } from "../src/host/tty.ts";

const SGR_RE = /\x1b\[[0-9;]*m/;
const NON_ASCII_RE = /[^\x20-\x7e\n]/;

const SAMPLE_HEADER: HeaderInfo = {
  worker: "codex-high",
  label: "tui-reskin",
  provider: "codex",
  model: "gpt-5.4",
  effort: "high",
  approvals: "ask",
  workdir: "/Users/jesse/Developer/rex-pack",
  branch: "feat/tui-reskin",
};

function assertMaxWidth(text: string, width: number, label: string): void {
  for (const line of text.split("\n")) {
    const w = displayWidth(line);
    assert(w <= width, `${label} exceeded width ${width} (got ${w}): ${JSON.stringify(line)}`);
  }
}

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

test("renderEvents output is byte-identical before and after adding optional tool metadata", () => {
  const approvalRequest: PendingRequest = {
    id: "r1",
    turn: 1,
    seq: 5,
    nativeId: "req-1",
    nativeTurnId: "nt-1",
    kind: "command",
    blocking: true,
    method: "item/commandExecution/requestApproval",
    title: "Run npm test",
    command: "npm test",
    cwd: "/work",
  };

  type ToolLogEvent = Extract<LogEvent, { type: "tool" }>;
  const cmdStarted: ToolLogEvent = {
    seq: 1,
    at: "2026-11-28T14:00:00.000Z",
    type: "tool",
    nativeTurnId: "nt-1",
    id: "cmd-1",
    status: "started",
    title: "npm test -- --token PRIVATE_MARKER",
  };
  const cmdCompleted: ToolLogEvent = {
    seq: 2,
    at: "2026-11-28T14:00:02.000Z",
    type: "tool",
    nativeTurnId: "nt-1",
    id: "cmd-1",
    status: "completed",
    title: "npm test -- --token PRIVATE_MARKER",
  };
  const clStarted: ToolLogEvent = {
    seq: 3,
    at: "2026-11-28T14:00:03.000Z",
    type: "tool",
    nativeTurnId: "nt-1",
    id: "cl-1",
    status: "started",
    title: "Edit",
  };
  const clCompleted: ToolLogEvent = {
    seq: 4,
    at: "2026-11-28T14:00:04.000Z",
    type: "tool",
    nativeTurnId: "nt-1",
    id: "cl-1",
    status: "completed",
    title: "Edit",
  };
  const openedEvent: LogEvent = {
    seq: 5,
    at: "2026-11-28T14:00:05.000Z",
    type: "request.opened",
    request: approvalRequest,
  };

  const baseline: LogEvent[] = [cmdStarted, cmdCompleted, clStarted, clCompleted, openedEvent];

  const enriched: LogEvent[] = [
    {
      ...cmdStarted,
      kind: "test",
      summary: "npm test",
      progress: { current: 1, total: 3, label: "testing" },
    },
    {
      ...cmdCompleted,
      kind: "test",
      summary: "npm test",
      exitCode: 1,
      durationMs: 2000,
      tests: { passed: 4, failed: 1, total: 5 },
    },
    {
      ...clStarted,
      kind: "edit",
      summary: "/work/src/a.ts",
      paths: ["/work/src/a.ts"],
    },
    {
      ...clCompleted,
      kind: "edit",
      summary: "/work/src/a.ts",
      paths: ["/work/src/a.ts"],
      lines: { added: 10, removed: 2 },
    },
    openedEvent,
  ];

  assert.equal(renderEvents(enriched), renderEvents(baseline));
});

test("reduceEvent tracks starting phase, hostStartedAtMs, repeated started updates, duplicate terminal frames, and multi-turn resets", () => {
  const opts: RenderOptions = { width: 80, color: false, utf8: true, workdir: SAMPLE_HEADER.workdir };
  let state = createViewState(SAMPLE_HEADER);
  assert.equal(state.phase, "starting");

  // host.started records hostStartedAtMs and runs starting footer
  let res = reduceEvent(state, {
    seq: 1,
    at: "2026-11-28T14:00:00.000Z",
    type: "host.started",
    pid: 123,
    startedAt: "2026-11-28T14:00:00.000Z",
  });
  state = res.state;
  assert.equal(res.commit.length, 0);
  assert.equal(state.phase, "starting");
  assert.equal(state.hostStartedAtMs, Date.parse("2026-11-28T14:00:00.000Z"));

  const startingFooter = renderLiveFooter(state, 0, Date.parse("2026-11-28T14:00:02.500Z"), opts);
  assert(startingFooter !== null);
  assert(startingFooter.includes("starting codex-high"), startingFooter);
  assert(startingFooter.includes("2.5s"), startingFooter);

  // session.ready emits header once and ends starting footer
  res = reduceEvent(state, {
    seq: 2,
    at: "2026-11-28T14:00:03.000Z",
    type: "session.ready",
    model: "gpt-5.4-turbo",
    account: null,
    effective: {},
  });
  state = res.state;
  assert.equal(state.phase, "ready");
  assert.equal(state.header.model, "gpt-5.4-turbo");
  assert.equal(res.commit.length, 1);
  assert.equal(res.commit[0]?.kind, "header");
  assert.equal(renderLiveFooter(state, 0, Date.parse("2026-11-28T14:00:03.500Z"), opts), null);

  // Turn 1
  res = reduceEvent(state, {
    seq: 3,
    at: "2026-11-28T14:00:04.000Z",
    type: "turn.accepted",
    turn: 1,
    commandId: "c1",
    by: "cli",
  });
  state = res.state;
  assert.equal(state.phase, "working");
  assert.equal(state.turn, 1);
  assert.equal(state.lastActionLabel, null);

  // Action A starts with progress, then updates progress (retaining first startedAtMs)
  res = reduceEvent(state, {
    seq: 4,
    at: "2026-11-28T14:00:05.000Z",
    type: "tool",
    nativeTurnId: "nt-1",
    id: "a1",
    status: "started",
    title: "raw-a1",
    kind: "test",
    summary: "pytest",
    progress: { current: 1, total: 4, label: "testing" },
  });
  state = res.state;
  assert.equal(res.commit.length, 0);

  // Action B starts concurrently without progress
  res = reduceEvent(state, {
    seq: 5,
    at: "2026-11-28T14:00:05.500Z",
    type: "tool",
    nativeTurnId: "nt-1",
    id: "b1",
    status: "started",
    title: "raw-b1",
    kind: "read",
    summary: "/Users/jesse/Developer/rex-pack/src/a.ts",
  });
  state = res.state;

  // Repeated started update on A retains original startedAtMs (14:00:05.000Z)
  res = reduceEvent(state, {
    seq: 6,
    at: "2026-11-28T14:00:07.000Z",
    type: "tool",
    nativeTurnId: "nt-1",
    id: "a1",
    status: "started",
    title: "raw-a1",
    progress: { current: 3, total: 4, label: "testing" },
  });
  state = res.state;
  assert.equal(state.inProgress.get("a1")?.startedAtMs, Date.parse("2026-11-28T14:00:05.000Z"));
  const footerWithProgress = renderLiveFooter(state, 1, Date.parse("2026-11-28T14:00:07.500Z"), opts);
  assert(footerWithProgress !== null);
  assert(footerWithProgress.includes("testing 3/4"), footerWithProgress);
  assert(footerWithProgress.includes("(+1)"), footerWithProgress);

  // Action A completes -> duration uses first startedAtMs (3000ms), progress does NOT leak onto B
  res = reduceEvent(state, {
    seq: 7,
    at: "2026-11-28T14:00:08.000Z",
    type: "tool",
    nativeTurnId: "nt-1",
    id: "a1",
    status: "completed",
    title: "raw-a1",
    exitCode: 0,
  });
  state = res.state;
  assert.equal(res.commit.length, 1);
  assert.equal(res.commit[0]?.kind, "action");
  if (res.commit[0]?.kind === "action") {
    assert.equal(res.commit[0].action.durationMs, 3000);
    assert.equal(res.commit[0].action.failed, false);
  }
  const footerAfterA = renderLiveFooter(state, 2, Date.parse("2026-11-28T14:00:08.500Z"), opts);
  assert(footerAfterA !== null);
  assert(footerAfterA.includes("Reading src/a.ts"), footerAfterA);
  assert(!footerAfterA.includes("3/4"), footerAfterA);
  assert(!footerAfterA.includes("▰"), footerAfterA);

  // Duplicate terminal frame for a1 is ignored
  res = reduceEvent(state, {
    seq: 8,
    at: "2026-11-28T14:00:08.600Z",
    type: "tool",
    nativeTurnId: "nt-1",
    id: "a1",
    status: "completed",
    title: "raw-a1",
  });
  assert.equal(res.commit.length, 0);
  assert.equal(res.state.actionCount, 1);

  // Turn 1 ends, then Turn 2 starts -> lastActionLabel is cleared and same id "a1" works in turn 2
  state = reduceEvent(state, {
    seq: 9,
    at: "2026-11-28T14:00:10.000Z",
    type: "turn.ended",
    turn: 1,
    status: "completed",
    report: null,
  }).state;
  assert.equal(state.phase, "done");
  assert(state.lastActionLabel !== null);

  res = reduceEvent(state, {
    seq: 10,
    at: "2026-11-28T14:00:12.000Z",
    type: "turn.accepted",
    turn: 2,
    commandId: "c2",
    by: "pane",
  });
  state = res.state;
  assert.equal(state.turn, 2);
  assert.equal(state.lastActionLabel, null);
  assert.equal(state.actionCount, 0);

  // Same id "a1" in Turn 2 is accepted cleanly
  res = reduceEvent(state, {
    seq: 11,
    at: "2026-11-28T14:00:13.000Z",
    type: "tool",
    nativeTurnId: "nt-2",
    id: "a1",
    status: "completed",
    title: "raw-turn2",
    kind: "run",
    summary: "git status",
  });
  assert.equal(res.commit.length, 1);
  assert.equal(res.state.actionCount, 1);
});

test("reduceEvent handles request.opened, policy-only request.resolved, nonblocking questions, and session.failed", () => {
  let state = createViewState(SAMPLE_HEADER);
  state = reduceEvent(state, {
    seq: 1,
    at: "2026-11-28T14:00:00.000Z",
    type: "session.ready",
    model: "gpt-5.4",
    account: null,
    effective: {},
  }).state;
  state = reduceEvent(state, {
    seq: 2,
    at: "2026-11-28T14:00:01.000Z",
    type: "turn.accepted",
    turn: 1,
    commandId: "c1",
    by: "cli",
  }).state;

  // Policy-only request.resolved without request.opened leaves phase unchanged and emits nothing
  let res = reduceEvent(state, {
    seq: 3,
    at: "2026-11-28T14:00:02.000Z",
    type: "request.resolved",
    id: "r99",
    outcome: "approve",
    by: "policy",
  });
  assert.equal(res.state.phase, "working");
  assert.equal(res.commit.length, 0);

  // Nonblocking question does not set phase = "blocked" and emits nothing to commit
  res = reduceEvent(state, {
    seq: 4,
    at: "2026-11-28T14:00:03.000Z",
    type: "request.opened",
    request: {
      id: "r1",
      turn: 1,
      seq: 4,
      nativeTurnId: "nt-1",
      nativeId: "nq-1",
      method: "item/tool/requestUserInput",
      kind: "question",
      blocking: false,
      title: "Optional note",
      questions: [],
    },
  });
  state = res.state;
  assert.equal(state.phase, "working");
  assert.equal(res.commit.length, 0);

  // Blocking approval sets phase = "blocked" without emitting commit
  res = reduceEvent(state, {
    seq: 5,
    at: "2026-11-28T14:00:04.000Z",
    type: "request.opened",
    request: {
      id: "r2",
      turn: 1,
      seq: 5,
      nativeTurnId: "nt-1",
      nativeId: "ap-1",
      method: "item/commandExecution/requestApproval",
      kind: "command",
      blocking: true,
      title: "Run command",
    },
  });
  state = res.state;
  assert.equal(state.phase, "blocked");
  assert.equal(res.commit.length, 0);

  // Resolving r2 restores phase = "working" and emits resolved commit
  res = reduceEvent(state, {
    seq: 6,
    at: "2026-11-28T14:00:05.000Z",
    type: "request.resolved",
    id: "r2",
    outcome: "approve",
    by: "pane",
  });
  state = res.state;
  assert.equal(state.phase, "working");
  assert.deepEqual(res.commit, [{ kind: "resolved", id: "r2", outcome: "approve", by: "pane" }]);

  // session.failed before session.ready emits header first, then finish
  const fresh = createViewState(SAMPLE_HEADER);
  const failedRes = reduceEvent(fresh, {
    seq: 1,
    at: "2026-11-28T14:00:00.000Z",
    type: "session.failed",
    failure: { class: "sign_in", message: "Please sign in", code: "auth", retryable: false },
  });
  assert.equal(failedRes.state.phase, "failed");
  assert.equal(failedRes.commit.length, 2);
  assert.equal(failedRes.commit[0]?.kind, "header");
  assert.equal(failedRes.commit[1]?.kind, "finish");
});

test("renderRequestCard distinguishes empty questions vs questionFollows, preserves full wrapped grants, and never mutates request", () => {
  const opts: RenderOptions = { width: 42, color: false, utf8: true };

  // Real empty questions: [] -> shows "n [reason] to decline"
  const emptyQuestionReq: PendingRequest = {
    id: "r1",
    turn: 1,
    seq: 1,
    nativeTurnId: "nt-1",
    nativeId: "n1",
    method: "item/tool/requestUserInput",
    kind: "question",
    blocking: true,
    title: "Confirm choice",
    questions: [],
  };
  const emptyCard = renderRequestCard(emptyQuestionReq, opts);
  assert(emptyCard.includes("n [reason] to decline"), emptyCard);
  assert(!emptyCard.includes("y to approve"), emptyCard);

  // Stepped question with { questionFollows: true } omits inline questions and footer; prompt adds /decline
  const steppedReq: PendingRequest = {
    id: "r2",
    turn: 1,
    seq: 2,
    nativeTurnId: "nt-1",
    nativeId: "n2",
    method: "item/tool/requestUserInput",
    kind: "question",
    blocking: true,
    title: "Need credentials",
    questions: [{ id: "q1", text: "API key?", secret: true }],
  };
  const steppedCard = renderRequestCard(steppedReq, { ...opts, questionFollows: true });
  assert(!steppedCard.includes("API key?"), steppedCard);
  assert(!steppedCard.includes("n [reason] to decline"), steppedCard);
  assert(!steppedCard.includes("y to approve"), steppedCard);
  assert.equal(steppedReq.questions?.length, 1); // original request never mutated
  const prompt = renderQuestionPrompt(steppedReq.questions![0]!, 0, 1);
  assert(prompt.includes("/decline"), prompt);

  // Codex permission grant with long path + tab at narrow width wraps completely without truncation
  const longGrantPath = "/Users/jesse/Developer/rex-pack-reskin/deep/nested/permission-grant-target.json";
  const permReq: PendingRequest = {
    id: "r3",
    turn: 1,
    seq: 3,
    nativeTurnId: "nt-1",
    nativeId: "n3",
    method: "item/permissions/requestApproval",
    kind: "permission",
    scope: "turn",
    blocking: true,
    title: `Allow write\t${longGrantPath}`,
    reason: "Line 1\nLine 2 with\ttab",
  };
  const narrowPerm = renderRequestCard(permReq, { width: 32, color: false, utf8: true });
  assertMaxWidth(narrowPerm, 32, "narrow permission card");
  assert(!narrowPerm.includes("\t"), "tabs must be expanded");
  const strippedPerm = narrowPerm.replace(/[╭╮╰╯│─\n ]/g, "");
  assert(strippedPerm.includes(longGrantPath), "full grant path must not be truncated");
  assert(narrowPerm.includes("For the rest of this turn."), narrowPerm);
  assert(narrowPerm.includes("y to approve"), narrowPerm);

  // Claude WebFetch approval wraps complete URL from title without truncation
  const fetchUrl = "https://docs.example.org/api/v2/reference/authentication-and-tokens?view=full";
  const webFetchReq: PendingRequest = {
    id: "r4",
    turn: 1,
    seq: 4,
    nativeTurnId: "nt-1",
    nativeId: "n4",
    method: "canUseTool",
    kind: "permission",
    scope: "call",
    blocking: true,
    title: `WebFetch ${fetchUrl}`,
  };
  const fetchCard = renderRequestCard(webFetchReq, { width: 36, color: false, utf8: true });
  assertMaxWidth(fetchCard, 36, "WebFetch card");
  const strippedFetch = fetchCard.replace(/[╭╮╰╯│─\n ]/g, "");
  assert(strippedFetch.includes(fetchUrl), "full WebFetch URL must be visible without truncation");
});

test("width invariant holds across widths 80, 42, 20, 12, 8 for actions, narration, request cards, header, finish, and live footer", () => {
  const richAction = {
    id: "act-1",
    kind: "edit" as const,
    summary: "/Users/jesse/Developer/rex-pack/src/host/render.ts",
    paths: ["/Users/jesse/Developer/rex-pack/src/host/render.ts"],
    failed: true,
    exitCode: 2,
    durationMs: 3100,
    lines: { added: 12, removed: 3 },
  };
  const narration = "First paragraph explaining a fairly long sentence with multiple words.\n\nSecond paragraph with\ta tab and /very/long/unbroken/path/segment.";
  const request: PendingRequest = {
    id: "r5",
    turn: 1,
    seq: 5,
    nativeTurnId: "nt-1",
    nativeId: "n5",
    method: "item/permissions/requestApproval",
    kind: "permission",
    blocking: true,
    title: "Grant\t/Users/jesse/path/to/file.ts",
    command: "npm test -- --reporter=spec",
    cwd: "/Users/jesse/Developer/rex-pack",
    paths: ["/Users/jesse/path/to/file.ts"],
    reason: "verify\talignment",
  };

  for (const width of [80, 42, 20, 12, 8]) {
    const opts: RenderOptions = {
      width,
      color: true,
      utf8: true,
      workdir: SAMPLE_HEADER.workdir,
      home: "/Users/jesse",
    };

    const actionLine = renderAction(richAction, opts);
    assert(!actionLine.includes("\n"), `action must be 1 physical row at width ${width}`);
    assertMaxWidth(actionLine, width, `renderAction(${width})`);

    const narrationBlock = renderNarration(narration, opts);
    assertMaxWidth(narrationBlock, width, `renderNarration(${width})`);
    assert(narrationBlock.includes("\n\n"), `paragraph break preserved at width ${width}`);

    const reqCard = renderRequestCard(request, opts);
    assertMaxWidth(reqCard, width, `renderRequestCard(${width})`);

    const headerCard = renderHeader(SAMPLE_HEADER, opts);
    assertMaxWidth(headerCard, width, `renderHeader(${width})`);

    const finishCard = renderFinishCard({
      status: "failed",
      reportSaved: false,
      durationMs: 1200,
      failure: {
        class: "usage_limit",
        message: "Rate limit exceeded for current billing window",
        code: "429",
        retryable: true,
        resetAt: "2026-11-28T15:00:00Z",
      },
    }, opts);
    assertMaxWidth(finishCard, width, `renderFinishCard(${width})`);

    let state = createViewState(SAMPLE_HEADER);
    state = reduceEvent(state, {
      seq: 1,
      at: "2026-11-28T14:00:00.000Z",
      type: "turn.accepted",
      turn: 1,
      commandId: "c1",
      by: "cli",
    }).state;
    const footer = renderLiveFooter(state, 3, Date.parse("2026-11-28T14:00:04.200Z"), opts);
    if (width < 20) {
      assert.equal(footer, null);
    } else {
      assert(footer !== null);
      assert(!footer.includes("\n"));
      assert(displayWidth(footer) <= width - 1, `footer exceeded width-1 at ${width}: ${footer}`);
    }
  }

  // Verify exact metric drop priority in renderAction: diff first, then duration, keeping exit N last
  const baseOpts: RenderOptions = { color: false, utf8: true, workdir: SAMPLE_HEADER.workdir };
  const wide = renderAction(richAction, { ...baseOpts, width: 80 });
  assert(wide.includes("+12 −3"), wide);
  assert(wide.includes("exit 2"), wide);
  assert(wide.includes("3.1s"), wide);

  // At width 28: minLeft(12) + 2 + "+12 −3  exit 2  3.1s"(20) = 34 > 28 (drops diff);
  // minLeft(12) + 2 + "exit 2  3.1s"(12) = 26 <= 28 (keeps exit 2 and 3.1s!)
  const mid = renderAction(richAction, { ...baseOpts, width: 28 });
  assert(!mid.includes("+12"), mid);
  assert(mid.includes("exit 2"), mid);
  assert(mid.includes("3.1s"), mid);

  // At width 22: minLeft(12) + 2 + "exit 2  3.1s"(12) = 26 > 22 (drops duration too);
  // minLeft(12) + 2 + "exit 2"(6) = 20 <= 22 (keeps exit 2!)
  const narrow = renderAction(richAction, { ...baseOpts, width: 22 });
  assert(!narrow.includes("+12"), narrow);
  assert(!narrow.includes("3.1s"), narrow);
  assert(narrow.includes("exit 2"), narrow);

  // At width 18: even exit 2 cannot fit alongside minLeft(12) + 2 -> drops all right-hand metrics
  const tiny = renderAction(richAction, { ...baseOpts, width: 18 });
  assert(!tiny.includes("exit 2"), tiny);
  assert(displayWidth(tiny) <= 18);

  // Verify narration indentation tiers: >=24 indented 6 cols, 12..23 compact 3-col prefix with 0 hanging indent, <12 no prefix
  const n24 = renderNarration("alpha beta gamma delta epsilon", { width: 24, color: false, utf8: true }).split("\n");
  assert(n24[0]?.startsWith("   💬 "), n24[0]);
  assert(n24[1]?.startsWith("      "), n24[1]);

  const n16 = renderNarration("alpha beta gamma delta epsilon", { width: 16, color: false, utf8: true }).split("\n");
  assert(n16[0]?.startsWith("💬 "), n16[0]);
  assert(n16[1] !== undefined && !n16[1].startsWith(" "), n16[1]);

  const n10 = renderNarration("alpha beta gamma", { width: 10, color: false, utf8: true }).split("\n");
  assert(!n10[0]?.includes("💬"), n10[0]);
});

test("legacy tool events without kind never leak raw title in live commits or renderTranscript while renderEvents preserves it", () => {
  const sentinel = "PRIVATE_MARKER";
  const events: LogEvent[] = [
    {
      seq: 1,
      at: "2026-11-28T14:00:00.000Z",
      type: "session.ready",
      model: "gpt-5.4",
      account: null,
      effective: {},
    },
    {
      seq: 2,
      at: "2026-11-28T14:00:01.000Z",
      type: "turn.accepted",
      turn: 1,
      commandId: "c1",
      by: "cli",
    },
    {
      seq: 3,
      at: "2026-11-28T14:00:02.000Z",
      type: "tool",
      nativeTurnId: "nt-1",
      id: "legacy-1",
      status: "started",
      title: `npm test -- --token ${sentinel}`,
    },
    {
      seq: 4,
      at: "2026-11-28T14:00:03.000Z",
      type: "tool",
      nativeTurnId: "nt-1",
      id: "legacy-1",
      status: "completed",
      title: `npm test -- --token ${sentinel}`,
    },
  ];

  // Live reducer + renderCommit + renderLiveFooter
  const opts: RenderOptions = { width: 80, color: false, utf8: true, workdir: SAMPLE_HEADER.workdir };
  let state = createViewState(SAMPLE_HEADER);
  const liveChunks: string[] = [];
  for (const ev of events) {
    const res = reduceEvent(state, ev);
    state = res.state;
    if (ev.seq === 3) {
      const footer = renderLiveFooter(state, 0, Date.parse("2026-11-28T14:00:02.500Z"), opts);
      assert(footer !== null);
      assert(footer.includes("Running tool"), footer);
      assert(!footer.includes(sentinel), footer);
    }
    for (const item of res.commit) {
      liveChunks.push(renderCommit(item, opts));
    }
  }
  const liveOutput = liveChunks.join("");
  assert(liveOutput.includes("Ran tool"), liveOutput);
  assert(!liveOutput.includes(sentinel), liveOutput);

  // Offline replay via renderTranscript
  const transcript = renderTranscript(SAMPLE_HEADER, events, opts);
  assert(transcript.includes("Ran tool"), transcript);
  assert(!transcript.includes(sentinel), transcript);

  // CLI renderEvents preserves legacy title unchanged
  const cliTranscript = renderEvents(events);
  assert(cliTranscript.includes(`[completed] npm test -- --token ${sentinel}`), cliTranscript);
});

test("finish cards render completed, failed with resetAt, and interrupted states in UTF-8 and ASCII", () => {
  const utf8Opts: RenderOptions = { width: 70, color: false, utf8: true };
  const asciiOpts: RenderOptions = { width: 70, color: false, utf8: false };

  const doneSaved = renderFinishCard({ status: "completed", reportSaved: true, durationMs: 4200 }, utf8Opts);
  assert(doneSaved.includes("🎉 Done · report saved · 4.2s"), doneSaved);

  const doneNoReport = renderFinishCard({ status: "completed", reportSaved: false, durationMs: 900 }, asciiOpts);
  assert(doneNoReport.includes("DONE | no report | 0.9s"), doneNoReport);
  assert(!NON_ASCII_RE.test(doneNoReport), doneNoReport);

  const failed = renderFinishCard({
    status: "failed",
    reportSaved: false,
    durationMs: null,
    failure: {
      class: "usage_limit",
      message: "Daily quota reached",
      code: null,
      retryable: true,
      resetAt: "2026-11-29T00:00:00Z",
    },
  }, utf8Opts);
  assert(failed.includes("💥 Failed · usage_limit · Daily quota reached"), failed);
  assert(failed.includes("Resets at 2026-11-29T00:00:00Z"), failed);

  const interrupted = renderFinishCard({ status: "interrupted", reportSaved: false, durationMs: 1500 }, utf8Opts);
  assert(interrupted.includes("⏹ Interrupted · 1.5s"), interrupted);
});

test("sample-events.jsonl fixture parses strictly and replays cleanly across widths and ASCII/color modes", () => {
  const raw = readFileSync(new URL("./fixtures/tui/sample-events.jsonl", import.meta.url), "utf8").trim();
  const events = raw.split("\n").map((line, index) => {
    const parsed = LogEvent.parse(JSON.parse(line));
    assert.equal(parsed.seq, index + 1);
    return parsed;
  });
  assert(events.length >= 20);

  // Replay across 80 (color/UTF-8), 42 (narrow), 12 (boxed min), 11 (unboxed), 8 (ultra-narrow)
  for (const width of [80, 42, 12, 11, 8]) {
    const rendered = renderTranscript(SAMPLE_HEADER, events, {
      width,
      color: width === 80,
      utf8: true,
      workdir: SAMPLE_HEADER.workdir,
      home: "/Users/jesse",
      timeZone: "UTC",
    });
    assertMaxWidth(rendered, width, `sample fixture width=${width}`);
    if (width >= 12) {
      assert(rendered.includes("╭"), `expected boxed cards at width ${width}`);
      assert(rendered.includes("╰"), `expected boxed cards at width ${width}`);
    } else {
      assert(!/[╭╮╰╯│─]/.test(rendered), `expected unboxed fallback at width ${width}`);
    }
  }

  // 80-col UTF-8 content checks
  const rich80 = renderTranscript(SAMPLE_HEADER, events, {
    width: 80,
    color: false,
    utf8: true,
    workdir: SAMPLE_HEADER.workdir,
    home: "/Users/jesse",
    timeZone: "UTC",
  });
  assert(rich80.includes("Turn 1 · 14:05"), rich80);
  assert(rich80.includes("Read src/host/render.ts"), rich80);
  assert(rich80.includes("Searched in src/host"), rich80);
  assert(rich80.includes("Edited src/host/format.ts"), rich80);
  assert(rich80.includes("+42 −7"), rich80);
  assert(rich80.includes("Ran tests · node --test · 2 failed, 10 passed"), rich80);
  assert(rich80.includes("exit 1"), rich80);
  assert(rich80.includes("Fetched https://nodejs.org"), rich80);
  assert(rich80.includes("Ran tests · node --test · 12 passed"), rich80);
  assert(rich80.includes("🎉 Done · report saved · 11.0s"), rich80);

  // Full approval grant path preserved without truncation across wrapped lines at 42 cols
  const narrow42 = renderTranscript(SAMPLE_HEADER, events, {
    width: 42,
    color: false,
    utf8: true,
    workdir: SAMPLE_HEADER.workdir,
    home: "/Users/jesse",
    timeZone: "UTC",
  });
  const stripped42 = narrow42.replace(/[╭╮╰╯│─\n ]/g, "");
  assert(
    stripped42.includes("/Users/jesse/Developer/rex-pack/test/fixtures/tui/very-long-snapshot-name-for-narrow-wrapping.json"),
    "full approval grant path must be preserved at 42 cols",
  );

  // 80-col ASCII / NO_COLOR: zero SGR escapes, strictly 7-bit ASCII on ASCII fixture
  const ascii80 = renderTranscript(SAMPLE_HEADER, events, {
    width: 80,
    color: false,
    utf8: false,
    workdir: SAMPLE_HEADER.workdir,
    home: "/Users/jesse",
    timeZone: "UTC",
  });
  assertMaxWidth(ascii80, 80, "sample fixture ascii80");
  assert(!SGR_RE.test(ascii80), "ASCII/no-color mode must emit zero SGR escapes");
  assert(!NON_ASCII_RE.test(ascii80), "ASCII mode chrome must be strictly 7-bit ASCII");
  assert(ascii80.includes("DONE | report saved | 11.0s"), ascii80);
});

test("header keeps the branch visible by shortening a long folder", () => {
  const header = { ...SAMPLE_HEADER, workdir: "/private/var/folders/n0/abcdefghijklmnop/T/rex-pack-job-1234/work" };
  for (const width of [80, 42]) {
    const card = renderHeader(header, { width, color: false, utf8: true });
    assertMaxWidth(card, width, `renderHeader(${width})`);
    assert.match(card, /feat\/tui-reskin/);
    assert.match(card, /…\/[^\s]*work/);
  }
  const ascii = renderHeader(header, { width: 42, color: false, utf8: false });
  assert.match(ascii, /\.\.\.\/[^\s]*work \| feat\/tui-reskin/);
});

test("renderRequestCard preserves significant whitespace in approval commands, titles, and paths across row boundaries", () => {
  const baseReq: PendingRequest = {
    id: "r1",
    turn: 1,
    seq: 1,
    nativeTurnId: "nt-1",
    nativeId: "n1",
    method: "item/commandExecution/requestApproval",
    kind: "command",
    blocking: true,
    title: "Run command",
  };
  const ascii20: RenderOptions = { width: 20, color: false, utf8: false };

  const card1 = renderRequestCard({ ...baseReq, command: "ls 'longname tail.txt'" }, ascii20);
  const card2 = renderRequestCard({ ...baseReq, command: "ls 'longname  tail.txt'" }, ascii20);
  const card5 = renderRequestCard({ ...baseReq, command: "ls 'longname     tail.txt'" }, ascii20);

  // Compare exact rendered strings without stripping whitespace
  assert.notEqual(card1, card5);
  assert.notEqual(card1, card2);
  assert.notEqual(card2, card5);
  for (const card of [card1, card2, card5]) {
    assertMaxWidth(card, 20, "approval card 20 cols");
    assert(!NON_ASCII_RE.test(card), card);
  }

  // Permission titles and paths with different space counts across wraps also stay distinct (boxed and unboxed)
  for (const width of [20, 11]) {
    const opts: RenderOptions = { width, color: false, utf8: false };
    const titleA = renderRequestCard({ ...baseReq, kind: "permission", title: "Allow 'longname tail.txt'" }, opts);
    const titleB = renderRequestCard({ ...baseReq, kind: "permission", title: "Allow 'longname     tail.txt'" }, opts);
    assert.notEqual(titleA, titleB);
    assertMaxWidth(titleA, width, `titleA(${width})`);
    assertMaxWidth(titleB, width, `titleB(${width})`);

    const pathA = renderRequestCard({ ...baseReq, kind: "permission", paths: ["/tmp/longname tail.txt"] }, opts);
    const pathB = renderRequestCard({ ...baseReq, kind: "permission", paths: ["/tmp/longname     tail.txt"] }, opts);
    assert.notEqual(pathA, pathB);
    assertMaxWidth(pathA, width, `pathA(${width})`);
    assertMaxWidth(pathB, width, `pathB(${width})`);
  }
});

test("header formats Grok and Muse provider labels explicitly", () => {
  const grokCard = renderHeader({ ...SAMPLE_HEADER, worker: "grok", provider: "grok", model: "grok-code" }, {
    width: 80, color: false, utf8: true,
  });
  assert(grokCard.includes("Grok grok-code"), grokCard);

  const museCard = renderHeader({ ...SAMPLE_HEADER, worker: "muse", provider: "muse", model: "muse-1" }, {
    width: 80, color: false, utf8: false,
  });
  assert(museCard.includes("Muse muse-1"), museCard);
});

test("renderRequestCard distinguishes trailing-space paths, space-only wrapped rows, hard line breaks, and literal escapes on finished cards", () => {
  const fileReq: PendingRequest = {
    id: "r1",
    turn: 1,
    seq: 1,
    nativeTurnId: "nt-1",
    nativeId: "n1",
    method: "item/fileChange/requestApproval",
    kind: "file_change",
    blocking: true,
    title: "Approve file change",
  };
  for (const width of [80, 20, 12, 11]) {
    for (const utf8 of [true, false]) {
      const opts: RenderOptions = { width, color: false, utf8 };
      const variants = [
        renderRequestCard({ ...fileReq, paths: ["notes"] }, opts),
        renderRequestCard({ ...fileReq, paths: ["notes "] }, opts),
        renderRequestCard({ ...fileReq, paths: ["notes  "] }, opts),
        renderRequestCard({ ...fileReq, paths: ["notes\\x20"] }, opts),
      ];
      for (let i = 0; i < variants.length; i++) {
        assertMaxWidth(variants[i]!, width, `file_change variant ${i} width=${width} utf8=${utf8}`);
        if (!utf8) assert(!NON_ASCII_RE.test(variants[i]!), variants[i]);
        for (let j = i + 1; j < variants.length; j++) {
          assert.notEqual(variants[i], variants[j], `cards ${i} and ${j} collided at width=${width} utf8=${utf8}`);
        }
      }
    }
  }

  // Quoted command arguments with 15 vs 16 spaces before a wide character stay distinct at 20 cols in ASCII and UTF-8.
  const cmdReq: PendingRequest = {
    id: "r2",
    turn: 1,
    seq: 2,
    nativeTurnId: "nt-1",
    nativeId: "n2",
    method: "item/commandExecution/requestApproval",
    kind: "command",
    blocking: true,
    title: "Run command",
  };
  for (const utf8 of [false, true]) {
    const opts: RenderOptions = { width: 20, color: false, utf8 };
    const card15 = renderRequestCard({ ...cmdReq, command: `cat 'a${" ".repeat(15)}界.txt'` }, opts);
    const card16 = renderRequestCard({ ...cmdReq, command: `cat 'a${" ".repeat(16)}界.txt'` }, opts);
    assert.notEqual(card15, card16, `15 vs 16 spaces collided (utf8=${utf8})`);
    assertMaxWidth(card15, 20, `card15 utf8=${utf8}`);
    assertMaxWidth(card16, 20, `card16 utf8=${utf8}`);
  }

  // Hard line break vs soft wrap at column boundary and embedded newline vs separate paths stay distinct.
  const ascii20: RenderOptions = { width: 20, color: false, utf8: false };
  const hardBreak = renderRequestCard({ ...fileReq, paths: ["0123456789abcdef\ng"] }, ascii20);
  const softWrap = renderRequestCard({ ...fileReq, paths: ["0123456789abcdefg"] }, ascii20);
  const literalBreak = renderRequestCard({ ...fileReq, paths: ["0123456789abcdef\\ng"] }, ascii20);
  assert.notEqual(hardBreak, softWrap);
  assert.notEqual(hardBreak, literalBreak);
  assert.notEqual(softWrap, literalBreak);

  const singleWithNewline = renderRequestCard({ ...fileReq, paths: ["a\nb"] }, ascii20);
  const twoPaths = renderRequestCard({ ...fileReq, paths: ["a", "b"] }, ascii20);
  const literalNewline = renderRequestCard({ ...fileReq, paths: ["a\\nb"] }, ascii20);
  assert.notEqual(singleWithNewline, twoPaths);
  assert.notEqual(singleWithNewline, literalNewline);
  assert.notEqual(twoPaths, literalNewline);
});

test("renderAction hides durations under 100 ms and shows durations >= 100 ms", () => {
  const opts: RenderOptions = { width: 80, color: false, utf8: true, workdir: SAMPLE_HEADER.workdir };
  const base = {
    id: "a1",
    kind: "read" as const,
    summary: "/Users/jesse/Developer/rex-pack/src/a.ts",
    paths: ["/Users/jesse/Developer/rex-pack/src/a.ts"],
    failed: false,
  };

  for (const ms of [0, 50, 99]) {
    const line = renderAction({ ...base, durationMs: ms }, opts);
    assert.equal(line, "   ✅ 📖 Read src/a.ts", `expected no duration for ${ms}ms: ${JSON.stringify(line)}`);
  }

  const at100 = renderAction({ ...base, durationMs: 100 }, opts);
  assert(at100.endsWith("0.1s"), at100);
  assert.equal(displayWidth(at100), 80);

  // Other right-hand metrics still show cleanly when sub-100ms duration is hidden
  const editFast = renderAction({
    id: "a2",
    kind: "edit",
    summary: "/Users/jesse/Developer/rex-pack/src/a.ts",
    paths: ["/Users/jesse/Developer/rex-pack/src/a.ts"],
    failed: false,
    durationMs: 40,
    lines: { added: 3, removed: 1 },
  }, opts);
  assert(editFast.endsWith("+3 −1"), editFast);
  assert(!editFast.includes("0.0s"), editFast);

  // Sub-100ms elapsed computed by reduceEvent is also hidden
  let state = createViewState(SAMPLE_HEADER);
  state = reduceEvent(state, {
    seq: 1, at: "2026-11-28T14:00:00.000Z", type: "tool", nativeTurnId: "nt-1",
    id: "fast-1", status: "started", title: "Read", kind: "read", summary: "src/a.ts",
  }).state;
  const done = reduceEvent(state, {
    seq: 2, at: "2026-11-28T14:00:00.050Z", type: "tool", nativeTurnId: "nt-1",
    id: "fast-1", status: "completed", title: "Read", kind: "read", summary: "src/a.ts",
  });
  assert.equal(done.commit[0]?.kind, "action");
  if (done.commit[0]?.kind === "action") {
    assert.equal(done.commit[0].action.durationMs, 50);
    assert.equal(renderCommit(done.commit[0], opts), "   ✅ 📖 Read src/a.ts\n");
  }
});

test("search action renders neutral no matches only when noMatches is true and otherwise renders failure", () => {
  const utf8Color: RenderOptions = { width: 80, color: true, utf8: true, workdir: SAMPLE_HEADER.workdir };
  const utf8Plain: RenderOptions = { width: 80, color: false, utf8: true, workdir: SAMPLE_HEADER.workdir };
  const asciiPlain: RenderOptions = { width: 80, color: false, utf8: false, workdir: SAMPLE_HEADER.workdir };
  const asciiColor: RenderOptions = { width: 80, color: true, utf8: false, workdir: SAMPLE_HEADER.workdir };

  // Via reduceEvent with noMatches: true for both completed and failed provider statuses (with and without exitCode)
  for (const status of ["completed", "failed"] as const) {
    let state = createViewState(SAMPLE_HEADER);
    const res = reduceEvent(state, {
      seq: 1,
      at: "2026-11-28T14:00:01.000Z",
      type: "tool",
      nativeTurnId: "nt-1",
      id: `s-${status}`,
      status,
      title: "rg needle src/host",
      kind: "search",
      summary: "in /Users/jesse/Developer/rex-pack/src/host",
      paths: ["/Users/jesse/Developer/rex-pack/src/host"],
      exitCode: 1,
      noMatches: true,
      durationMs: 250,
    });
    assert.equal(res.commit[0]?.kind, "action");
    if (res.commit[0]?.kind === "action") {
      assert.equal(res.commit[0].action.failed, false);
      assert.equal(res.commit[0].action.noMatches, true);

      const lineColor = renderAction(res.commit[0].action, utf8Color);
      assert(lineColor.includes("✅"), lineColor);
      assert(!lineColor.includes("❌"), lineColor);
      assert(lineColor.includes("\x1b[2m · no matches\x1b[0m"), lineColor);
      assert(!lineColor.includes("exit 1"), lineColor);
      assert.equal(displayWidth(lineColor), 80);

      const lineAscii = renderAction(res.commit[0].action, asciiPlain);
      assert(lineAscii.includes("[ok]"), lineAscii);
      assert(!lineAscii.includes("[fail]"), lineAscii);
      assert(lineAscii.includes(" | no matches"), lineAscii);
      assert(!lineAscii.includes("exit 1"), lineAscii);
      assert(!NON_ASCII_RE.test(lineAscii), lineAscii);

      const lineAsciiColor = renderAction(res.commit[0].action, asciiColor);
      assert(lineAsciiColor.includes("\x1b[32m[ok]\x1b[0m"), lineAsciiColor);
      assert(lineAsciiColor.includes("\x1b[2m | no matches\x1b[0m"), lineAsciiColor);
    }
  }

  // Claude Grep with zero matches (completed, no exitCode, noMatches: true)
  const claudeNoMatches = reduceEvent(createViewState(SAMPLE_HEADER), {
    seq: 1,
    at: "2026-11-28T14:00:01.000Z",
    type: "tool",
    nativeTurnId: "nt-1",
    id: "claude-grep-empty",
    status: "completed",
    title: "Grep",
    kind: "search",
    summary: "in src/host",
    noMatches: true,
    durationMs: 40,
  });
  assert.equal(claudeNoMatches.commit[0]?.kind, "action");
  if (claudeNoMatches.commit[0]?.kind === "action") {
    assert.equal(renderAction(claudeNoMatches.commit[0].action, utf8Plain), "   ✅ 🔎 Searched in src/host · no matches");
  }

  // Search action with exitCode 1 WITHOUT noMatches (e.g. listFiles on a missing directory or mixed command) MUST fail
  for (const status of ["failed", "completed"] as const) {
    const failedSearch = reduceEvent(createViewState(SAMPLE_HEADER), {
      seq: 1,
      at: "2026-11-28T14:00:01.000Z",
      type: "tool",
      nativeTurnId: "nt-1",
      id: `list-missing-${status}`,
      status,
      title: "ls missing-dir",
      kind: "search",
      summary: "files in missing-dir",
      exitCode: 1,
      durationMs: 250,
    });
    assert.equal(failedSearch.commit[0]?.kind, "action");
    if (failedSearch.commit[0]?.kind === "action") {
      assert.equal(failedSearch.commit[0].action.failed, true);
      assert.equal(failedSearch.commit[0].action.noMatches, undefined);

      const lineUtf8 = renderAction(failedSearch.commit[0].action, utf8Plain);
      assert(lineUtf8.includes("❌"), lineUtf8);
      assert(lineUtf8.includes("exit 1"), lineUtf8);
      assert(!lineUtf8.includes("no matches"), lineUtf8);

      const lineAscii = renderAction(failedSearch.commit[0].action, asciiPlain);
      assert(lineAscii.includes("[fail]"), lineAscii);
      assert(lineAscii.includes("exit 1"), lineAscii);
      assert(!lineAscii.includes("no matches"), lineAscii);
    }
  }

  // Direct renderAction respects noMatches === true and keeps exitCode 1 without noMatches as failure
  const directNoMatches = renderAction({
    id: "s-direct",
    kind: "search",
    summary: "in src/host",
    failed: true,
    noMatches: true,
    exitCode: 1,
    durationMs: 40,
  }, utf8Plain);
  assert.equal(directNoMatches, "   ✅ 🔎 Searched in src/host · no matches");

  const directSearchFail = renderAction({
    id: "s-direct-fail",
    kind: "search",
    summary: "files in missing-dir",
    failed: true,
    exitCode: 1,
    durationMs: 200,
  }, utf8Plain);
  assert(directSearchFail.includes("❌"), directSearchFail);
  assert(directSearchFail.includes("exit 1"), directSearchFail);
  assert(!directSearchFail.includes("no matches"), directSearchFail);

  // Search exitCode 2 and non-search exitCode 1 remain real failures
  const searchErr = renderAction({
    id: "s-err",
    kind: "search",
    summary: "in src/host",
    failed: true,
    exitCode: 2,
    durationMs: 200,
  }, utf8Plain);
  assert(searchErr.includes("❌"), searchErr);
  assert(searchErr.includes("exit 2"), searchErr);
  assert(!searchErr.includes("no matches"), searchErr);

  const runErr = renderAction({
    id: "r-err",
    kind: "run",
    summary: "git diff",
    failed: true,
    exitCode: 1,
    durationMs: 200,
  }, utf8Plain);
  assert(runErr.includes("❌"), runErr);
  assert(runErr.includes("exit 1"), runErr);
  assert(!runErr.includes("no matches"), runErr);

  // Width invariant across narrow splits
  for (const width of [80, 42, 24, 20, 12, 8]) {
    const narrow = renderAction({
      id: "s-narrow",
      kind: "search",
      summary: "in src/host",
      failed: false,
      noMatches: true,
      exitCode: 1,
      durationMs: 250,
    }, { width, color: true, utf8: true });
    assertMaxWidth(narrow, width, `search no-matches (${width})`);
  }
});

test("pane spacing puts one blank line after narration before non-narration lines and one blank line before and after approval cards", () => {
  const approval: PendingRequest = {
    id: "r1",
    turn: 1,
    seq: 8,
    nativeTurnId: "nt-1",
    nativeId: "req-1",
    method: "item/commandExecution/requestApproval",
    kind: "command",
    blocking: true,
    title: "Run tests",
    command: "npm test",
  };
  const events: LogEvent[] = [
    { seq: 1, at: "2026-11-28T14:00:00.000Z", type: "session.ready", model: "gpt-5.4", account: null, effective: {} },
    { seq: 2, at: "2026-11-28T14:00:01.000Z", type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" },
    { seq: 3, at: "2026-11-28T14:00:02.000Z", type: "message", nativeTurnId: "nt-1", text: "Checking the files first." },
    { seq: 4, at: "2026-11-28T14:00:02.100Z", type: "tool", nativeTurnId: "nt-1", id: "t1", status: "started", title: "Read", kind: "read", summary: "src/a.ts" },
    { seq: 5, at: "2026-11-28T14:00:02.300Z", type: "tool", nativeTurnId: "nt-1", id: "t1", status: "completed", title: "Read", kind: "read", summary: "src/a.ts" },
    { seq: 6, at: "2026-11-28T14:00:02.400Z", type: "tool", nativeTurnId: "nt-1", id: "t2", status: "completed", title: "Read", kind: "read", summary: "src/b.ts", durationMs: 200 },
    { seq: 7, at: "2026-11-28T14:00:02.500Z", type: "message", nativeTurnId: "nt-1", text: "Need approval to run tests." },
    { seq: 8, at: "2026-11-28T14:00:02.600Z", type: "request.opened", request: approval },
    { seq: 9, at: "2026-11-28T14:00:03.000Z", type: "request.resolved", id: "r1", outcome: "approve", by: "pane" },
    { seq: 10, at: "2026-11-28T14:00:04.000Z", type: "message", nativeTurnId: "nt-1", text: "All done." },
    { seq: 11, at: "2026-11-28T14:00:05.000Z", type: "turn.ended", turn: 1, status: "completed", report: null },
  ];

  // Check UTF-8 80 cols, ASCII 80 cols, narrow boxed 20 cols, and unboxed 11 cols
  const variants: Array<{ label: string; opts: RenderOptions }> = [
    { label: "utf8-80", opts: { width: 80, color: false, utf8: true, workdir: SAMPLE_HEADER.workdir, timeZone: "UTC" } },
    { label: "ascii-80", opts: { width: 80, color: false, utf8: false, workdir: SAMPLE_HEADER.workdir, timeZone: "UTC" } },
    { label: "narrow-20", opts: { width: 20, color: false, utf8: true, workdir: SAMPLE_HEADER.workdir, timeZone: "UTC" } },
    { label: "unboxed-11", opts: { width: 11, color: false, utf8: false, workdir: SAMPLE_HEADER.workdir, timeZone: "UTC" } },
  ];

  for (const { label, opts } of variants) {
    const transcript = renderTranscript(SAMPLE_HEADER, events, opts);
    assertMaxWidth(transcript, opts.width!, label);
    assert(!transcript.includes("\n\n\n"), `${label} must not contain double blank lines:\n${JSON.stringify(transcript)}`);
    if (!opts.utf8) assert(!NON_ASCII_RE.test(transcript), `${label} must stay 7-bit ASCII`);

    // Live reduceEvent + renderCommit + renderRequestCard matches renderTranscript byte-for-byte
    let state = createViewState(SAMPLE_HEADER);
    const liveParts: string[] = [];
    for (const ev of events) {
      const res = reduceEvent(state, ev);
      state = res.state;
      for (const item of res.commit) liveParts.push(renderCommit(item, opts));
      if (ev.type === "request.opened" && ev.request.kind !== "elicitation") {
        liveParts.push(renderRequestCard(ev.request, opts));
      }
    }
    assert.equal(liveParts.join(""), transcript, `${label} live output must match renderTranscript`);
  }

  // Exact line-by-line spacing checks at 80 cols UTF-8
  const utf8 = renderTranscript(SAMPLE_HEADER, events, { width: 80, color: false, utf8: true, workdir: SAMPLE_HEADER.workdir, timeZone: "UTC" });
  const lines = utf8.split("\n");
  const idxNarration1 = lines.findIndex((l) => l.includes("Checking the files first."));
  const idxAction1 = lines.findIndex((l) => l.includes("Read src/a.ts"));
  const idxAction2 = lines.findIndex((l) => l.includes("Read src/b.ts"));
  const idxNarration2 = lines.findIndex((l) => l.includes("Need approval to run tests."));
  const idxCardTop = lines.findIndex((l) => l.includes("Approval needed"));
  const idxCardBottom = lines.findIndex((l, i) => i > idxCardTop && l.startsWith("╰"));
  const idxResolved = lines.findIndex((l) => l.includes("r1 approve (pane)"));
  const idxNarration3 = lines.findIndex((l) => l.includes("All done."));
  const idxFinishTop = lines.findIndex((l, i) => i > idxNarration3 && l.startsWith("╭"));

  // One blank line between narration and next action
  assert.equal(idxAction1 - idxNarration1, 2, utf8);
  assert.equal(lines[idxNarration1 + 1], "", utf8);
  // No blank line between consecutive actions
  assert.equal(idxAction2 - idxAction1, 1, utf8);
  // One blank line between narration and approval card (not two)
  assert.equal(idxCardTop - idxNarration2, 2, utf8);
  assert.equal(lines[idxNarration2 + 1], "", utf8);
  // One blank line after approval card before resolved line
  assert.equal(idxResolved - idxCardBottom, 2, utf8);
  assert.equal(lines[idxCardBottom + 1], "", utf8);
  // One blank line between final narration and finish card (not two)
  assert.equal(idxFinishTop - idxNarration3, 2, utf8);
  assert.equal(lines[idxNarration3 + 1], "", utf8);

  // Action directly before approval card also has one blank line before and after the card
  const actionBeforeCard = renderTranscript(SAMPLE_HEADER, [
    events[0]!,
    events[1]!,
    events[5]!,
    events[7]!,
    events[8]!,
  ], { width: 80, color: false, utf8: false, workdir: SAMPLE_HEADER.workdir, timeZone: "UTC" });
  const aLines = actionBeforeCard.split("\n");
  const aIdxAction = aLines.findIndex((l) => l.includes("Read src/b.ts"));
  const aIdxCardTop = aLines.findIndex((l) => l.includes("Approval needed"));
  const aIdxCardBot = aLines.findIndex((l, i) => i > aIdxCardTop && l.startsWith("+--"));
  const aIdxResolved = aLines.findIndex((l) => l.includes("r1 approve (pane)"));
  assert.equal(aIdxCardTop - aIdxAction, 2, actionBeforeCard);
  assert.equal(aLines[aIdxAction + 1], "", actionBeforeCard);
  assert.equal(aIdxResolved - aIdxCardBot, 2, actionBeforeCard);
  assert.equal(aLines[aIdxCardBot + 1], "", actionBeforeCard);
});

test("live PaneWriter commits match replay for trailing-newline narration and narration followed by notice and action", () => {
  const opts: RenderOptions = { width: 80, color: false, utf8: true, workdir: SAMPLE_HEADER.workdir, timeZone: "UTC" };
  const events: LogEvent[] = [
    { seq: 1, at: "2026-11-28T14:00:00.000Z", type: "session.ready", model: "gpt-5.4", account: null, effective: {} },
    { seq: 2, at: "2026-11-28T14:00:01.000Z", type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" },
    { seq: 3, at: "2026-11-28T14:00:02.000Z", type: "message", nativeTurnId: "nt-1", text: "Trailing newline narration.\n" },
    { seq: 4, at: "2026-11-28T14:00:02.200Z", type: "tool", nativeTurnId: "nt-1", id: "t1", status: "completed", title: "Read", kind: "read", summary: "src/a.ts" },
    { seq: 5, at: "2026-11-28T14:00:03.000Z", type: "turn.ended", turn: 1, status: "completed", report: null },
  ];

  let liveOut = "";
  const writer = new PaneWriter({ isTTY: false, columns: 80, write(chunk) { liveOut += chunk; } });
  let state = createViewState(SAMPLE_HEADER);
  for (const ev of events) {
    const res = reduceEvent(state, ev);
    state = res.state;
    for (const item of res.commit) writer.commit(renderCommit(item, opts));
  }
  const replay = renderTranscript(SAMPLE_HEADER, events, opts);
  assert.equal(liveOut, replay);
  assert(!liveOut.includes("\n\n\n"), JSON.stringify(liveOut));

  // Narration (both plain and trailing-newline) -> notice -> action puts one blank line before notice and none before action.
  for (const narrationText of ["Inspecting next.", "Inspecting next.\n"]) {
    let out = "";
    const pane = new PaneWriter({ isTTY: false, columns: 80, write(chunk) { out += chunk; } });
    let s = createViewState(SAMPLE_HEADER);
    const step1 = reduceEvent(s, { seq: 1, at: "2026-11-28T14:00:00.000Z", type: "message", nativeTurnId: "nt-1", text: narrationText });
    s = step1.state;
    for (const item of step1.commit) pane.commit(renderCommit(item, opts));

    const step2 = reduceNotice(s, "Advisory notice");
    s = step2.state;
    assert.equal(s.afterNarration, false);
    for (const item of step2.commit) pane.commit(renderCommit(item, opts));

    const step3 = reduceEvent(s, { seq: 2, at: "2026-11-28T14:00:01.000Z", type: "tool", nativeTurnId: "nt-1", id: "t2", status: "completed", title: "Edit", kind: "edit", summary: "src/b.ts" });
    s = step3.state;
    for (const item of step3.commit) pane.commit(renderCommit(item, opts));

    assert(!out.includes("\n\n\n"), JSON.stringify(out));
    const lines = out.split("\n");
    const idxMsg = lines.findIndex((l) => l.includes("Inspecting next."));
    const idxNotice = lines.findIndex((l) => l.includes("Advisory notice"));
    const idxAction = lines.findIndex((l) => l.includes("Edited src/b.ts"));
    assert.equal(idxNotice - idxMsg, 2, out);
    assert.equal(lines[idxMsg + 1], "", out);
    assert.equal(idxAction - idxNotice, 1, out);
  }
});

test("header and finish cards fit their content so a narrower pane does not reflow them", () => {
  const opts: RenderOptions = { width: 100, color: false, utf8: true };
  const done = renderFinishCard({ status: "completed", reportSaved: true, durationMs: 20_700 }, opts);
  const top = done.split("\n").find((line) => line.length > 0)!;
  assert(displayWidth(top) < 40, done);
  assert.match(done, /Done/);
  for (const card of [done, renderHeader(SAMPLE_HEADER, opts)]) {
    const widths = new Set(card.split("\n").filter((l) => l.length > 0).map((l) => displayWidth(l)));
    assert.equal(widths.size, 1, card);
  }
});

test("header shows requested speed while pending and the confirmed speed once ready", () => {
  const opts = { width: 100, color: false, utf8: true };
  const pending = renderHeader({ ...SAMPLE_HEADER, effort: "high", speed: "fast", speedPending: true }, opts);
  assert.match(pending, /🧠 high {2}·  ⚡ fast \(requested\) {2}·/);
  const confirmed = renderHeader({ ...SAMPLE_HEADER, speed: "fast", speedPending: false }, opts);
  assert.match(confirmed, /⚡ fast {2}·/);
  assert.doesNotMatch(confirmed, /requested/);
  assert.doesNotMatch(renderHeader({ ...SAMPLE_HEADER, speed: null }, opts), /⚡/);
  assert.doesNotMatch(renderHeader(SAMPLE_HEADER, opts), /⚡/);
  assert.match(renderHeader({ ...SAMPLE_HEADER, speed: "fast", speedPending: true }, { ...opts, utf8: false }), /fast \(requested\)/);
  assert.equal(renderHeader({ ...SAMPLE_HEADER, speed: "fa\nst\x1b[31m" }, opts).includes("\x1b"), false);
});

test("session.ready replaces the requested speed with the confirmed one, or drops it when unreported", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const header = { ...SAMPLE_HEADER, speed: "fast", speedPending: true };
  const ready = (extra: object) => LogEvent.parse({ seq: 1, at, type: "session.ready", model: "m", account: null, effective: {}, ...extra });
  const confirmed = reduceEvent(createViewState(header), ready({ speed: "fast" }));
  assert.deepEqual([confirmed.state.header.speed, confirmed.state.header.speedPending], ["fast", false]);
  const unreported = reduceEvent(createViewState(header), ready({}));
  assert.deepEqual([unreported.state.header.speed, unreported.state.header.speedPending], [null, false]);
});

test("the event transcript shows speed on ready and turn end, and legacy events render unchanged", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const events = [
    { seq: 1, at, type: "session.ready", model: "m", account: null, effective: {}, speed: "fast" },
    { seq: 2, at, type: "turn.ended", turn: 1, status: "completed", report: null, speed: "fast", speed_note: "cooldown" },
    { seq: 3, at, type: "turn.ended", turn: 2, status: "completed", report: null, speed: null },
    { seq: 4, at, type: "session.ready", model: "m", account: null, effective: {} },
    { seq: 5, at, type: "turn.ended", turn: 3, status: "completed", report: null },
  ].map((event) => LogEvent.parse(event));
  const lines = renderEvents(events).split("\n");
  assert.match(lines[0]!, /Ready · m · speed fast$/);
  assert.match(lines[1]!, /Turn 1 completed · speed fast · cooldown$/);
  assert.match(lines[2]!, /Turn 2 completed$/);
  assert.match(lines[3]!, /Ready · m$/);
  assert.match(lines[4]!, /Turn 3 completed$/);
});

test("a steered event renders as one line, commits nothing, and rejects extra keys", () => {
  const steered = {
    seq: 3, at: "2026-11-28T14:00:02.000Z", type: "turn.steered", turn: 1, commandId: "c2", nativeTurnId: "native-1",
  } as const;
  assert.equal(LogEvent.parse(steered).type, "turn.steered");
  assert.match(renderEvents([LogEvent.parse(steered)]), /^3 .*Turn 1 steered \(cli\)\n?$/);
  const state = createViewState(SAMPLE_HEADER);
  const reduced = reduceEvent(state, LogEvent.parse(steered));
  assert.deepEqual(reduced.commit, []);
  assert.equal(reduced.state, state);
  assert(!LogEvent.safeParse({ ...steered, text: "secret" }).success);
});

test("waiting phase: turn.waiting renders a notice and a usage-limit countdown footer that clears on the continuation", () => {
  const opts: RenderOptions = { width: 80, color: false, utf8: true, workdir: SAMPLE_HEADER.workdir, timeZone: "America/Los_Angeles" };
  let state = createViewState(SAMPLE_HEADER);
  const failure = { class: "usage_limit" as const, code: null, message: "You've hit your limit", retryable: true };
  for (const event of [
    { seq: 1, at: "2026-12-01T23:00:00.000Z", type: "session.ready", model: "gpt-5.4", account: null, effective: {} },
    { seq: 2, at: "2026-12-01T23:00:01.000Z", type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" },
    { seq: 3, at: "2026-12-01T23:00:01.000Z", type: "turn.started", turn: 1, nativeTurnId: "n1", effective: {} },
  ] as LogEvent[]) state = reduceEvent(state, event).state;
  assert.equal(state.phase, "working");

  const waitingEvent = LogEvent.parse({
    seq: 4, at: "2026-12-01T23:00:02.000Z", type: "turn.waiting", turn: 1, rootTurn: 1, reason: "usage_limit",
    resetAt: "2026-12-01T23:37:00.000Z", attempt: 1, continuationId: "k1", failure,
  });
  const res = reduceEvent(state, waitingEvent);
  state = res.state;
  assert.equal(state.phase, "waiting");
  assert.deepEqual(state.waiting, { reason: "usage_limit", resetAtMs: Date.parse("2026-12-01T23:37:00.000Z"), attempt: 1 });
  assert.deepEqual(res.commit, [{ kind: "notice", text: "Usage limit reached: You've hit your limit. The turn continues by itself once it resets." }]);

  // 3:37 PM in Los Angeles, 4m 12s away.
  const now = Date.parse("2026-12-01T23:32:48.000Z");
  assert.equal(renderLiveFooter(state, 0, now, opts), " ⏳ Usage limit. Resumes at 3:37 PM (in 4m 12s)");
  assert.equal(renderLiveFooter(state, 7, now + 2_000, opts), " ⏳ Usage limit. Resumes at 3:37 PM (in 4m 10s)");
  // ASCII terminals drop the icon; a past reset counts down to zero rather than going negative.
  assert.equal(renderLiveFooter(state, 0, Date.parse("2026-12-01T23:40:00.000Z"), { ...opts, utf8: false }),
    " Usage limit. Resumes at 3:37 PM (in 0.0s)");
  // Too narrow for a footer, as with the working spinner.
  assert.equal(renderLiveFooter(state, 0, now, { ...opts, width: 10 }), null);
  assert.equal(renderEvents([waitingEvent]),
    "4 2026-12-01T23:00:02.000Z Turn 1 waiting for the usage limit to reset at 2026-12-01T23:37:00.000Z · You've hit your limit");

  // The continuation turn ends the wait.
  state = reduceEvent(state, LogEvent.parse({
    seq: 5, at: "2026-12-01T23:37:01.000Z", type: "turn.accepted", turn: 2, commandId: "k1", by: "retry",
    rootTurn: 1, sourceTurn: 1, continuationId: "k1",
  })).state;
  state = reduceEvent(state, LogEvent.parse({ seq: 6, at: "2026-12-01T23:37:01.000Z", type: "turn.started", turn: 2, nativeTurnId: "n2", effective: {} })).state;
  assert.equal(state.phase, "working");
  assert.equal(state.waiting, undefined);
  assert.doesNotMatch(renderLiveFooter(state, 0, Date.parse("2026-12-01T23:37:02.000Z"), opts) ?? "", /Usage limit/);
});

test("waiting phase: a backoff retry counts down by attempt, and a wait that ends clears the footer", () => {
  const opts: RenderOptions = { width: 80, color: false, utf8: true, workdir: SAMPLE_HEADER.workdir, timeZone: "UTC" };
  let state = createViewState(SAMPLE_HEADER);
  const failure = { class: "overloaded" as const, code: "529", message: "Overloaded", retryable: true };
  state = reduceEvent(state, LogEvent.parse({ seq: 1, at: "2026-12-01T23:00:00.000Z", type: "session.ready", model: "m", account: null, effective: {} })).state;
  const res = reduceEvent(state, LogEvent.parse({
    seq: 2, at: "2026-12-01T23:00:00.000Z", type: "turn.waiting", turn: 1, rootTurn: 1, reason: "backoff",
    resetAt: "2026-12-01T23:00:08.000Z", attempt: 3, continuationId: "k1", failure,
  }));
  state = res.state;
  assert.deepEqual(res.commit, [{ kind: "notice", text: "Overloaded. Retrying (attempt 3)." }]);
  assert.equal(renderLiveFooter(state, 0, Date.parse("2026-12-01T23:00:02.500Z"), opts), " ⏳ Retrying in 5.5s (attempt 3)");
  const ended = reduceEvent(state, LogEvent.parse({
    seq: 3, at: "2026-12-01T23:00:03.000Z", type: "turn.ended", turn: 1, status: "interrupted", report: null,
  }));
  assert.equal(ended.state.phase, "failed");
  assert.equal(ended.state.waiting, undefined);
  assert.equal(renderLiveFooter(ended.state, 0, Date.parse("2026-12-01T23:00:04.000Z"), opts), null);
});

test("waiting phase: probe notices, the reset clock, and statusOsc's base64 message", () => {
  const now = Date.parse("2026-12-01T23:00:00.000Z");
  assert.equal(formatResetClock("2026-12-01T23:37:00.000Z", now, "UTC"), "11:37 PM");
  // A day or more away shows the date too.
  assert.equal(formatResetClock("2026-12-05T15:00:00.000Z", now, "UTC"), "Sat, Dec 5, 3:00 PM");
  assert.equal(formatResetClock("not a time", now, "UTC"), "not a time");
  assert.equal(waitingLine({ reason: "usage_limit", resetAtMs: Date.parse("2026-12-01T23:37:00.000Z"), attempt: 1 }, now, { utf8: true, timeZone: "UTC" }),
    "⏳ Usage limit. Resumes at 11:37 PM (in 37m 0s)");

  const message = "⏳ Usage limit. Resumes at 11:37 PM (in 37m 0s)";
  const osc = statusOsc("working", message);
  assert.equal(osc, `\x1b]7501;state=working:app=rex-pack:msg=${Buffer.from(message, "utf8").toString("base64")}\x1b\\`);
  const encoded = /:msg=([A-Za-z0-9+/=]+)\x1b/.exec(osc)?.[1];
  assert.equal(Buffer.from(encoded!, "base64").toString("utf8"), message);
  // No message keeps the old sequence exactly.
  assert.equal(statusOsc("working"), "\x1b]7501;state=working:app=rex-pack\x1b\\");

  let state = createViewState(SAMPLE_HEADER);
  state = reduceEvent(state, LogEvent.parse({ seq: 1, at: "2026-12-01T23:00:00.000Z", type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" })).state;
  const probed = LogEvent.parse({ seq: 2, at: "2026-12-01T23:10:00.000Z", type: "turn.probed", turn: 1, quietMs: 600_000, state: "active", detail: "still thinking" });
  const res = reduceEvent(state, probed);
  assert.deepEqual(res.commit, [{ kind: "notice", text: "No activity for 10m 0s; the provider reports the turn active (still thinking)." }]);
  assert.equal(renderEvents([probed]), "2 2026-12-01T23:10:00.000Z Turn 1 probed after 600 s quiet: active · still thinking");
});
