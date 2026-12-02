import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closePane, PromptNotSent, PromptStopped, send, start, STOPPED_WAITING, waitTurn, writePath } from "../src/driver.ts";
import { handledApprovals, PaneTransport } from "../src/transports/pane.ts";
import { FakeClock, FakeRex } from "./fake-rex.ts";

const base = { label: "w", command: "claude", args: [], anchor: "block:p", kind: "claude" as const };
const DIR = "/work/proj";
const trustScreen = (selected: boolean) =>
  `Accessing workspace:\n${DIR}\nDo you trust this folder?\n${selected ? "❯ " : "  "}1. Yes, I trust this folder\n${selected ? "  " : "❯ "}2. No, exit`;

test("start: waits for the input box, twice in a row", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  rex.rec = null;
  rex.screenText = "loading…";
  let polls = 0;
  const orig = rex.screen.bind(rex);
  rex.screen = async (b) => (++polls >= 3 ? "> \n? for shortcuts" : orig(b));
  const r = await start(rex, { ...base, dir: DIR, trust: false }, clock);
  assert.deepEqual(r, { ok: true, block: "block:w1" });
});

test("start: a trust prompt without --trust is left to the user", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  rex.screenText = trustScreen(true);
  const r = await start(rex, { ...base, dir: DIR, trust: false }, clock);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.status, "blocked");
  assert.ok(!rex.calls.some((c) => c[0] === "key"));
});

test("start: --trust moves to the trusting option, confirms it, then waits for ready", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  rex.screenText = trustScreen(false);
  rex.onKey = (k) => {
    if (k === "up") rex.screenText = trustScreen(true);
    if (k === "enter") rex.screenText = "> \n? for shortcuts";
  };
  const r = await start(rex, { ...base, dir: DIR, trust: true }, clock);
  assert.equal(r.ok, true);
  assert.deepEqual(rex.calls.filter((c) => c[0] === "key").map((c) => c[2]), ["up", "enter"]);
});

test("start: --trust never answers a prompt that names another folder", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  rex.screenText = trustScreen(true).replace(DIR, "/work");
  const r = await start(rex, { ...base, dir: DIR, trust: true }, clock);
  assert.equal(!r.ok && r.status, "blocked");
  assert.ok(!rex.calls.some((c) => c[0] === "key"));
});

test("start: codex's working status at startup isn't readiness, its footer is", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  rex.rec = { state: "working", app: "codex", updated_at: new Date(clock.t).toISOString() };
  rex.screenText = "› \n  ? for shortcuts";
  const r = await start(rex, { ...base, kind: "codex", dir: DIR, trust: false }, clock);
  assert.equal(r.ok, true);
});

test("send: refuses shell-escape and survey-digit prompts, and a busy worker", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  await assert.rejects(send(rex, "b", "!rm -rf /", "claude", clock), /starts with '!'/);
  await assert.rejects(send(rex, "b", "3 things to do", "claude", clock), /digit/);
  const busy = (state: string) =>
    new RegExp(`the worker is ${state}; pane workers can't take input during a turn\\. Wait for it to end, then send again`);
  rex.report("working");
  await assert.rejects(send(rex, "b", "next", "claude", clock), busy("working"));
  rex.report("blocked");
  await assert.rejects(send(rex, "b", "next", "claude", clock), busy("blocked"));
  assert.ok(!rex.calls.some((c) => c[0] === "type" || c[0] === "key"));
});

test("send: presses Enter only once the input box shows the text", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  rex.type = async (_b, text) => {
    rex.typed = text; // never drawn
  };
  await assert.rejects(send(rex, "b", "hello there", "claude", clock), /not submitted/);
  assert.ok(!rex.calls.some((c) => c[0] === "key"));
});

test("approve: only a plain file directly in the job folder, once, at its Yes", async () => {
  assert.equal(writePath("claude-code", "approve Write: /jobs/x/result.md"), "/jobs/x/result.md");
  assert.equal(writePath("antigravity", "Approve WriteFile: Write: /jobs/x/result.md"), "/jobs/x/result.md");
  assert.equal(writePath("claude-code", "approve Bash: rm -rf /"), null);

  for (const [path, approves] of [
    ["/jobs/x/result.md", true],
    ["/jobs/x/../y/result.md", false],
    ["/jobs/x/.git/config", false],
    ["/elsewhere/result.md", false],
  ] as const) {
    const clock = new FakeClock();
    const rex = new FakeRex(clock);
    const since = clock.t;
    rex.report("blocked", { kind: "permission", msg: `approve Write: ${path}` });
    rex.screenText = `Do you want to create ${path.split("/").pop()}?\n❯ 1. Yes\n  2. No`;
    rex.onKey = () => rex.report("done");
    const r = await waitTurn(rex, "b", { since, timeoutMs: 5000, approveIn: "/jobs/x" }, clock);
    assert.equal(r.status, approves ? "done" : "blocked", path);
  }
});

test("namesDir: rebuilds a path the agent wrapped, and never matches a parent or a longer sibling", async () => {
  const { namesDir } = await import("../src/driver.ts");
  const wrapped = "Accessing workspace:\n\n/private/tmp/claude-\nx/scratchpad/native-\nlive\n\nDo you trust";
  assert.equal(namesDir(wrapped, "/private/tmp/claude-x/scratchpad/native-live"), true);
  assert.equal(namesDir(wrapped, "/private/tmp/claude-x/scratchpad/native"), false);
  assert.equal(namesDir(wrapped, "/private/tmp/claude-x/scratchpad"), false);
  assert.equal(namesDir("Workspace: /work/proj\nDo you trust", "/work/proj"), true);
  assert.equal(namesDir("Workspace: /work/project\nDo you trust", "/work/proj"), false);
  assert.equal(namesDir("Trust /work/proj ? yes", "/work/proj"), true);
});

test("send: codex's startup 'working' isn't busy; its working line is", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  rex.report("working", { app: "codex" });
  rex.screenText = "› Ask Codex to do anything\n  ? for shortcuts";
  await send(rex, "b", "go", "codex", clock);
  rex.screenText = "• Working (3s • esc to interrupt)";
  await assert.rejects(send(rex, "b", "again", "codex", clock), /is working/);
});

/** Run fn after the clock has slept `times` times; the outage tests use it to bring Rex back. */
function afterSleeps(clock: FakeClock, times: number, fn: () => void) {
  const sleep = clock.sleep.bind(clock);
  let n = 0;
  clock.sleep = async (ms) => {
    await sleep(ms);
    if (++n === times) fn();
  };
}

test("waitTurn: a temporary Rex outage is retried within the timeout and the turn still ends done", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const since = clock.t;
  rex.report("working");
  rex.unreachable = true;
  await assert.rejects(rex.screen("b"), /no server/);
  assert.equal(await rex.alive("b"), null);
  afterSleeps(clock, 3, () => {
    rex.unreachable = false;
    rex.report("done");
  });
  const r = await waitTurn(rex, "b", { since, timeoutMs: 30_000 }, clock);
  assert.deepEqual(r, { status: "done", detail: "done" });
  assert(clock.t - since < 30_000, "recovered before the timeout");
});

test("waitTurn: an outage that outlasts the timeout is running and unreachable, never exited", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const since = clock.t;
  rex.report("working");
  rex.unreachable = true;
  const r = await waitTurn(rex, "b", { since, timeoutMs: 5000 }, clock);
  assert.equal(r.status, "running");
  assert.match(r.detail, /Rex is unreachable/);
  assert.equal(r.status === "running" && r.unreachable, true);
  assert(clock.t - since >= 5000, "it kept trying until the timeout");
});

test("waitTurn: a genuine exit (pane gone, or its process ended) is still exited", async () => {
  for (const end of [(r: FakeRex) => { r.present = false; }, (r: FakeRex) => { r.isAlive = false; }]) {
    const clock = new FakeClock();
    const rex = new FakeRex(clock);
    const since = clock.t;
    rex.report("working");
    rex.onChanged = () => end(rex);
    const r = await waitTurn(rex, "b", { since, timeoutMs: 30_000 }, clock);
    assert.deepEqual(r, { status: "exited", detail: "the worker's process exited" });
  }
});

test("start: a timeout with the pane open or Rex unreachable stays launching with its block", async () => {
  for (const unreachable of [false, true]) {
    const clock = new FakeClock();
    const rex = new FakeRex(clock);
    rex.rec = null;
    rex.screenText = "loading…";
    let opened = "";
    const open = rex.open.bind(rex);
    rex.open = async (o) => {
      const block = await open(o);
      rex.unreachable = unreachable;
      return block;
    };
    const r = await start(rex, { ...base, dir: DIR, trust: false, timeoutMs: 5000, opened: (b) => { opened = b; } }, clock);
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.status, "launching", `unreachable=${unreachable}`);
    assert.equal(r.block, "block:w1");
    assert.equal(opened, "block:w1");
    assert.match(!r.ok ? r.detail : "", unreachable ? /Rex is unreachable.*; the prompt was not sent$/ : /the prompt was not sent; look at the pane/);
    assert.ok(!rex.calls.some((c) => c[0] === "type" || c[0] === "key"), "nothing was typed");
  }
});

test("start: a pane that is gone during startup is still exited", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  rex.screenText = "loading…";
  rex.isAlive = false;
  const r = await start(rex, { ...base, dir: DIR, trust: false, timeoutMs: 5000 }, clock);
  assert.equal(!r.ok && r.status, "exited");
});

test("closePane: Rex unreachable is unconfirmed, and only a gone pane is closed", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  rex.unreachable = true;
  assert.equal(await closePane(rex, "block:w1", clock), "unconfirmed");
  rex.unreachable = false;
  rex.closeWorks = false;
  assert.equal(await closePane(rex, "block:w1", clock), "unconfirmed");
  rex.closeWorks = true;
  assert.equal(await closePane(rex, "block:w1", clock), "closed");
});

// PR 1 review: R1 (stop vs submit/approval), R4 (partial outage), R5 (provably unsent prompt).

test("send: a stop recorded while the prompt is typed wins, so Enter is never pressed (R1)", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  let stopped = false;
  const type = rex.type.bind(rex);
  rex.type = async (block, text) => {
    await type(block, text);
    stopped = true; // cancel lands after the paste, before Enter
  };
  await assert.rejects(send(rex, "b", "do it", "claude", clock, () => stopped), PromptStopped);
  assert.equal(rex.typed, "do it");
  assert.ok(!rex.calls.some((c) => c[0] === "key"), "Enter was never pressed");
});

test("send: a stop recorded before typing, or Rex unable to confirm the worker, is provably unsent (R1, R5)", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  await assert.rejects(send(rex, "b", "do it", "claude", clock, () => true), PromptNotSent);
  rex.queriesFail = true;
  await assert.rejects(send(rex, "b", "do it", "claude", clock), PromptNotSent);
  assert.ok(!rex.calls.some((c) => c[0] === "type" || c[0] === "key"), "nothing reached the pane");
});

test("waitTurn: a stopped job's write prompt is never approved (R1)", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const since = clock.t;
  const path = "/jobs/x/result.md";
  rex.report("blocked", { kind: "permission", msg: `approve Write: ${path}` });
  rex.screenText = `Do you want to create result.md?\n❯ 1. Yes\n  2. No`;
  rex.onKey = () => rex.report("done");
  const r = await waitTurn(rex, "b", { since, timeoutMs: 5000, approveIn: "/jobs/x", isStopped: () => true }, clock);
  assert.equal(r.status, "blocked");
  assert.ok(!rex.calls.some((c) => c[0] === "key"), "Yes was never pressed");
});

test("waitTurn: inspect answering while process and status fail is unreachable, not fresh evidence (R4)", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const since = clock.t;
  rex.report("blocked", { kind: "permission", msg: "approve Bash: rm" });
  rex.queriesFail = true;
  assert.equal(await rex.lookup("b"), "open");
  const r = await waitTurn(rex, "b", { since, timeoutMs: 1000 }, clock);
  assert.equal(r.status, "running");
  assert.equal(r.status === "running" && r.unreachable, true);
  assert.match(r.detail, /Rex is unreachable/);
});

test("fake Rex: exists() is false while Rex is unreachable, as the real CLI's failed inspect is", async () => {
  const rex = new FakeRex(new FakeClock());
  rex.unreachable = true;
  assert.equal(await rex.exists("b"), false);
  assert.equal(await rex.lookup("b"), "unknown");
});

// PR 1 re-review: R1 (shared stop/Enter section), R4 (no fresh status), R5 (pre-write capture failure).

test("send: the final stop check and Enter run inside the dispatch section, so a stop is wholly before or after (R1)", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  let stopped = false;
  const order: string[] = [];
  // The section the caller shares with stop recording: a stop lands only once Enter is out.
  const dispatch = async <T>(work: () => Promise<T>): Promise<T> => {
    order.push("enter section");
    try {
      return await work();
    } finally {
      order.push("leave section");
      stopped = true; // the cancel that waited for the section records now
    }
  };
  const key = rex.key.bind(rex);
  rex.key = async (block, k) => {
    order.push(`key ${k}`);
    await key(block, k);
  };
  await send(rex, "b", "do it", "claude", clock, () => stopped, dispatch);
  assert.deepEqual(order, ["enter section", "key enter", "leave section"]);
  // A stop recorded before the section is entered wins.
  rex.calls.length = 0;
  await assert.rejects(send(rex, "b", "again", "claude", clock, () => stopped, dispatch), PromptNotSent);
  stopped = false;
  const type = rex.type.bind(rex);
  rex.type = async (block, text) => {
    await type(block, text);
    stopped = true;
  };
  await assert.rejects(send(rex, "b", "third", "claude", clock, () => stopped, dispatch), PromptStopped);
  assert.ok(!rex.calls.some((c) => c[0] === "key"), "Enter was never pressed");
});

test("waitTurn: a live process with no status for the turn is unreachable, not a fresh running (R4)", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const since = clock.t;
  rex.status = async () => null; // the status query fails while the process answers
  assert.equal(await rex.alive("b"), true);
  const r = await waitTurn(rex, "b", { since, timeoutMs: 2000 }, clock);
  assert.equal(r.status, "running");
  assert.equal(r.status === "running" && r.unreachable, true);
  // A stale record from before the prompt is not fresh evidence either.
  rex.status = async () => ({ state: "working", app: "claude-code", updated_at: new Date(since - 1000).toISOString() });
  const stale = await waitTurn(rex, "b", { since, timeoutMs: 2000 }, clock);
  assert.equal(stale.status === "running" && stale.unreachable, true);
  // A fresh working status is real evidence: plain running.
  rex.status = FakeRex.prototype.status.bind(rex);
  rex.report("working");
  const fresh = await waitTurn(rex, "b", { since, timeoutMs: 2000 }, clock);
  assert.deepEqual(fresh, { status: "running", detail: "still working" });
});

test("send: codex's busy-screen capture failing before the first write is provably unsent (R5)", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  rex.report("working", { app: "codex" });
  rex.screen = async () => { throw new Error("rex capture failed: timeout"); };
  await assert.rejects(send(rex, "b", "go", "codex", clock), PromptNotSent);
  assert.ok(!rex.calls.some((c) => c[0] === "type" || c[0] === "key"), "nothing reached the pane");
});

// PR 1 third review: R10 (one answer per write prompt across waits), R11 (no trust after cancel).

/** A lock like the job's dispatch lock: one section at a time, in arrival order. */
function mutex() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work);
    tail = run.catch(() => {});
    return run;
  };
}

const writePrompt = (rex: FakeRex, path = "/jobs/x/result.md") => {
  rex.report("blocked", { kind: "permission", app: "antigravity", msg: `Approve WriteFile: Write: ${path}` });
  rex.screenText = `Do you want to write ${path.split("/").pop()}?\n❯ 1. Yes\n  2. No`;
};

test("waitTurn: two concurrent waits on one write prompt press Yes once, never answering the next question (R10)", async () => {
  for (const shared of [true, false]) {
    const clock = new FakeClock();
    const rex = new FakeRex(clock);
    const since = clock.t;
    writePrompt(rex);
    // The first Enter approves the write; agy then asks the user something else, still about result.md, with Yes selected.
    rex.onKey = () => {
      rex.report("blocked", { kind: "question", app: "antigravity", msg: "Keep result.md as is?" });
      rex.screenText = "Keep result.md as is?\n❯ 1. Yes\n  2. No";
    };
    const keys = new Set<string>();
    const handled = shared
      ? {
          state: (k: string) => (keys.has(k) ? ("sent" as const) : ("none" as const)),
          reserve: () => {},
          markSent: (k: string) => void keys.add(k),
        }
      : undefined;
    const approvals: string[] = [];
    const lock = mutex();
    let sections = 0;
    const dispatch = <T>(work: () => Promise<T>) => {
      sections++;
      return lock(work);
    };
    const opts = {
      since, timeoutMs: 2000, approveIn: "/jobs/x", dispatch, onApproved: (p: string) => approvals.push(p),
      ...(handled ? { handled } : {}),
    };
    const [a, b] = await Promise.all([waitTurn(rex, "b", opts, clock), waitTurn(rex, "b", opts, clock)]);
    assert.equal(sections, 2, "both waits saw the prompt and queued to answer it");
    assert.equal(rex.calls.filter((c) => c[0] === "key").length, 1, `one Enter (shared record: ${shared})`);
    assert.deepEqual(approvals, ["/jobs/x/result.md"]);
    for (const r of [a, b]) assert.equal(r.status, "blocked");
    for (const r of [a, b]) assert.match(r.detail, /Keep result\.md/);
  }
});

test("waitTurn: sequential waits that see the same timestamped write prompt answer it once (R10)", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const since = clock.t;
  writePrompt(rex);
  // Across a disconnect Rex still shows the same request, with the same time, after Enter.
  const jobDir = mkdtempSync(join(tmpdir(), "rex-pack-approvals-"));
  try {
    const approvals: string[] = [];
    const opts = () => ({
      since, timeoutMs: 2000, approveIn: "/jobs/x", dispatch: mutex(), onApproved: (p: string) => approvals.push(p),
      // A fresh reader each time, as a separate wait process would have.
      handled: handledApprovals(jobDir),
    });
    const first = await waitTurn(rex, "b", opts(), clock);
    const second = await waitTurn(rex, "b", opts(), clock);
    assert.equal(rex.calls.filter((c) => c[0] === "key").length, 1, "Enter was pressed once");
    assert.deepEqual(approvals, ["/jobs/x/result.md"]);
    // An answered prompt is not the user's question: both waits keep waiting rather than report it.
    for (const r of [first, second]) assert.equal(r.status, "running");
    // A new prompt (new time) is a new question, and is answered.
    writePrompt(rex);
    rex.onKey = () => rex.report("done");
    assert.equal((await waitTurn(rex, "b", opts(), clock)).status, "done");
    assert.equal(rex.calls.filter((c) => c[0] === "key").length, 2);
  } finally {
    rmSync(jobDir, { recursive: true, force: true });
  }
});

// PR 1 fourth review: R10 (the dialog must still be the write), R12 (a failed read answers nothing),
// R13 (an unconfirmed Enter is reported, never repeated).

/** Runs work in the lock and tells the scenario whether it is inside. */
function trackedLock() {
  const lock = mutex();
  const s = { inside: false };
  const dispatch = <T>(work: () => Promise<T>) =>
    lock(async () => {
      s.inside = true;
      try {
        return await work();
      } finally {
        s.inside = false;
      }
    });
  return { s, dispatch };
}

test("waitTurn: a dialog that changes inside the lock is left to the user, never answered (R10)", async () => {
  // Case 1: the screen becomes another question between the status read and the capture.
  // Case 2: the screen still shows the write, but the status changes while it is captured.
  for (const when of ["screen", "status"] as const) {
    const clock = new FakeClock();
    const rex = new FakeRex(clock);
    const since = clock.t;
    writePrompt(rex);
    const { s, dispatch } = trackedLock();
    let inLockReads = 0;
    const status = rex.status.bind(rex);
    rex.status = async (b) => {
      if (s.inside && ++inLockReads === 1) {
        const rec = await status(b);
        if (when === "screen") rex.screenText = "Keep result.md as is?\n❯ 1. Yes\n  2. No";
        else rex.report("blocked", { kind: "question", app: "antigravity", msg: "Keep result.md as is?" });
        return rec;
      }
      return status(b);
    };
    const approvals: string[] = [];
    const r = await waitTurn(rex, "b", {
      since, timeoutMs: 2000, approveIn: "/jobs/x", dispatch, onApproved: (p: string) => approvals.push(p),
    }, clock);
    assert.equal(rex.calls.filter((c) => c[0] === "key").length, 0, `no Enter (${when})`);
    assert.deepEqual(approvals, []);
    assert.equal(r.status, "blocked", when);
    if (when === "status") assert.match(r.detail, /Keep result\.md/);
  }
  // The question's own Yes is not a write's Yes, even with the file named and Yes selected.
  const { showsYes } = await import("../src/driver.ts");
  assert.equal(showsYes("Keep result.md as is?\n❯ 1. Yes\n  2. No", "/jobs/x/result.md"), false);
  assert.equal(showsYes("Do you want to create result.md?\n❯ 1. Yes\n  2. No", "/jobs/x/result.md"), true);
  assert.equal(showsYes("Do you want to create result.md?\nKeep it?\n❯ 1. Yes\n  2. No", "/jobs/x/result.md"), false);
  // Complete filename, non-cancel phrasing, active selected option, and wrapped question checks.
  assert.equal(showsYes("Do you want to create result.md.bak?\n❯ 1. Yes\n  2. No", "/jobs/x/result.md"), false);
  assert.equal(showsYes("Cancel edit to result.md?\n❯ 1. Yes\n  2. No", "/jobs/x/result.md"), false);
  assert.equal(
    showsYes("Do you want to create result.md?\n❯ 1. Yes\n  2. No\nProceed?\n  1. Yes\n❯ 2. No", "/jobs/x/result.md"),
    false,
  );
  assert.equal(showsYes("Do you want to create\nresult.md?\n❯ 1. Yes\n  2. No", "/jobs/x/result.md"), true);
});

test("waitTurn: one unreadable status inside the lock does not hide the write prompt (R12)", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const since = clock.t;
  writePrompt(rex);
  rex.onKey = () => rex.report("done");
  const { s, dispatch } = trackedLock();
  let failed = 0;
  const status = rex.status.bind(rex);
  rex.status = async (b) => (s.inside && failed++ === 0 ? null : status(b));
  const jobDir = mkdtempSync(join(tmpdir(), "rex-pack-approvals-"));
  try {
    const approvals: string[] = [];
    const r = await waitTurn(rex, "b", {
      since, timeoutMs: 5000, approveIn: "/jobs/x", dispatch, onApproved: (p: string) => approvals.push(p),
      handled: handledApprovals(jobDir),
    }, clock);
    assert.equal(failed > 1, true, "the failed read was followed by a fresh one");
    assert.equal(r.status, "done");
    assert.equal(rex.calls.filter((c) => c[0] === "key").length, 1);
    assert.deepEqual(approvals, ["/jobs/x/result.md"]);
  } finally {
    rmSync(jobDir, { recursive: true, force: true });
  }
});

test("waitTurn: a failed Enter keeps its reservation and later waits report blocked, never running (R13)", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const since = clock.t;
  writePrompt(rex);
  let presses = 0;
  rex.key = async (block, key) => {
    presses++;
    rex.calls.push(["key", block, key]);
    throw new Error("rex send-key failed: no server");
  };
  const jobDir = mkdtempSync(join(tmpdir(), "rex-pack-approvals-"));
  try {
    const approvals: string[] = [];
    const opts = () => ({
      since, timeoutMs: 2000, approveIn: "/jobs/x", dispatch: mutex(), onApproved: (p: string) => approvals.push(p),
      handled: handledApprovals(jobDir),
    });
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await waitTurn(rex, "b", opts(), clock));
    assert.equal(presses, 1, "Enter was tried once and never repeated");
    assert.deepEqual(approvals, []);
    for (const r of results) {
      assert.equal(r.status, "blocked");
      assert.match(r.detail, /Approve WriteFile/);
      assert.match(r.detail, /check the pane/);
    }
    const log = readFileSync(join(jobDir, "approved-prompts.log"), "utf8");
    assert.match(log, /^reserved /m);
    assert.doesNotMatch(log, /^sent /m);
    // A successful Enter records the send, and a later wait counts the prompt as answered.
    writePrompt(rex);
    rex.key = async (block, key) => void rex.calls.push(["key", block, key]);
    const ok = await waitTurn(rex, "b", opts(), clock);
    assert.equal(ok.status, "running");
    assert.match(readFileSync(join(jobDir, "approved-prompts.log"), "utf8"), /^sent /m);
    assert.equal((await waitTurn(rex, "b", opts(), clock)).status, "running");
    assert.equal(rex.calls.filter((c) => c[0] === "key").length, 2);
  } finally {
    rmSync(jobDir, { recursive: true, force: true });
  }
});

test("start: a stop recorded while the --trust prompt is up wins, so the folder is never trusted (R11)", async () => {
  for (const selected of [true, false]) {
    const clock = new FakeClock();
    const rex = new FakeRex(clock);
    rex.rec = null;
    rex.screenText = trustScreen(selected);
    let stopped = false;
    const order: string[] = [];
    // The cancel records its stop while the prompt is visible, holding the section startup must take.
    const screen = rex.screen.bind(rex);
    rex.screen = async (block) => {
      const s = await screen(block);
      stopped = true;
      return s;
    };
    const dispatch = async <T>(work: () => Promise<T>): Promise<T> => {
      order.push("section");
      return work();
    };
    const r = await start(rex, { ...base, dir: DIR, trust: true, isStopped: () => stopped, dispatch }, clock);
    assert.deepEqual(order, ["section"], "the trust key was guarded by the section");
    assert.ok(!rex.calls.some((c) => c[0] === "key"), `no trust key was pressed (selected: ${selected})`);
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.status, "launching");
    assert.equal(!r.ok && r.block, "block:w1");
    assert.match(!r.ok ? r.detail : "", /stopped/);
  }
});

test("waitTurn: concurrent wait rechecks an in-flight reservation under the dispatch lock (R13)", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const since = clock.t;
  writePrompt(rex);
  let releaseKey!: () => void;
  const keyInFlight = new Promise<void>((resolve) => { releaseKey = resolve; });
  let keyStarted!: () => void;
  const waitForKey = new Promise<void>((resolve) => { keyStarted = resolve; });
  rex.key = async (block, key) => {
    rex.calls.push(["key", block, key]);
    keyStarted();
    await keyInFlight;
    rex.report("done");
  };
  const jobDir = mkdtempSync(join(tmpdir(), "rex-pack-approvals-"));
  try {
    const dispatch = mutex();
    const approvals: string[] = [];
    const opts = () => ({
      since, timeoutMs: 5000, approveIn: "/jobs/x", dispatch, onApproved: (p: string) => approvals.push(p),
      handled: handledApprovals(jobDir),
    });
    const first = waitTurn(rex, "b", opts(), clock);
    await waitForKey;
    // Reservation is on disk while first wait's key call is still in flight; second wait must wait
    // for the dispatch lock and observe "sent" instead of returning blocked.
    const second = waitTurn(rex, "b", opts(), clock);
    await Promise.resolve();
    releaseKey();
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.status, "done");
    assert.equal(r2.status, "done");
    assert.equal(rex.calls.filter((c) => c[0] === "key").length, 1);
    assert.deepEqual(approvals, ["/jobs/x/result.md"]);
  } finally {
    rmSync(jobDir, { recursive: true, force: true });
  }
});

test("handledApprovals: bare legacy journal entry is treated as reserved (R13)", () => {
  const jobDir = mkdtempSync(join(tmpdir(), "rex-pack-approvals-"));
  try {
    writeFileSync(join(jobDir, "approved-prompts.log"), "2026-12-01T00:00:00Z Approve WriteFile: Write: /jobs/x/result.md\n");
    const h = handledApprovals(jobDir);
    assert.equal(h.state("2026-12-01T00:00:00Z Approve WriteFile: Write: /jobs/x/result.md"), "reserved");
  } finally {
    rmSync(jobDir, { recursive: true, force: true });
  }
});

test("P3-04: an aborted pane wait returns at once without spending the timeout", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const since = clock.t;
  rex.report("working");
  const aborted = new AbortController();
  aborted.abort();
  const before = clock.t;
  const r = await waitTurn(rex, "b", { since, timeoutMs: 540_000, signal: aborted.signal }, clock);
  assert.deepEqual(r, { status: "running", detail: STOPPED_WAITING, stopped: true });
  assert.equal(clock.t, before, "the wait spent time on the test clock");
});

test("P3-04: a pane wait wakes as soon as a sibling aborts it, even mid-poll", async () => {
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const since = clock.t;
  rex.report("working");
  const attention = new AbortController();
  // Rex's change wait never answers on its own: only the abort can end this poll.
  let polls = 0;
  rex.changed = () => {
    polls++;
    setTimeout(() => attention.abort(), 10);
    return new Promise<void>(() => {});
  };
  const started = Date.now();
  const r = await waitTurn(rex, "b", { since, timeoutMs: 540_000, signal: attention.signal }, clock);
  assert.equal(r.status === "running" && r.stopped, true);
  assert.equal(polls, 1);
  assert(Date.now() - started < 1000, `the wait took ${Date.now() - started} ms`);
});

test("P3-04: PaneTransport passes the abort through and keeps the row's state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-pack-pane-abort-"));
  try {
    const clock = new FakeClock();
    const rex = new FakeRex(clock);
    rex.report("working");
    const transport = new PaneTransport(rex, clock);
    const aborted = new AbortController();
    aborted.abort();
    const job = {
      id: "agy-slow", job_dir: dir, block_id: "b", status: "running", detail: null, turn: null, event_seq: 0,
      sent_at: new Date(clock.t).toISOString(), provider: "agy",
    } as unknown as Parameters<PaneTransport["wait"]>[0];
    const outcome = await transport.wait(job, { timeoutMs: 540_000, signal: aborted.signal });
    assert.deepEqual(outcome, { turn: null, seq: 0, status: "running", detail: STOPPED_WAITING, stale: true });
    assert.equal(clock.t, Date.parse(job.sent_at!), "the wait spent time on the test clock");
    assert.ok(!rex.calls.some((call) => call[0] === "screen"), "a stopped wait captured the screen");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
