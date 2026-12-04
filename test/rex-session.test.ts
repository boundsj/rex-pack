// sessionRex and the HTTP-mode Rex probes, against a stateful fake `rex` binary that models
// sessions, windows, and blocks; plus the jobs/prune hooks HTTP mode relies on.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { launch, recover, type Ctx } from "../src/jobs.ts";
import { prune } from "../src/prune.ts";
import {
  checkRexReachable, inspectBlock, inspectSession, sanitizedRexEnv, sessionRex, type HttpRexSessionState, type OpenPane,
} from "../src/rex.ts";
import { Store, type Job } from "../src/store.ts";
import { PaneTransport } from "../src/transports/pane.ts";
import { Config, setField } from "../src/config.ts";
import { FakeClock, FakeRex } from "./fake-rex.ts";

interface World {
  sessions: Record<string, { label: string; active: string | null; windows: Array<{ id: string; focused: string | null }> }>;
  blocks: Record<string, string>;
  up: boolean;
  n: number;
  /** Replies forced by args prefix, checked before the model. */
  force: Array<{ prefix: string[]; code: number; stdout: string }>;
}

interface Call {
  args: string[];
  stdin: string | null;
  env: { REX_SESSION: string | null; REX_BLOCK: string | null };
}

// A fake `rex`: state in world.json, one JSON line per call in calls.log.
const SHIM = (dir: string) => `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = ${JSON.stringify(dir)};
const statePath = path.join(dir, "world.json");
const world = JSON.parse(fs.readFileSync(statePath, "utf8"));
const args = process.argv.slice(2);
const stdin = args.at(-1) === "-" ? fs.readFileSync(0, "utf8") : null;
fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify({
  args, stdin, env: { REX_SESSION: process.env.REX_SESSION ?? null, REX_BLOCK: process.env.REX_BLOCK ?? null },
}) + "\\n");
const save = () => fs.writeFileSync(statePath, JSON.stringify(world));
const out = (v) => { process.stdout.write(typeof v === "string" ? v : JSON.stringify(v)); process.exit(0); };
const fail = (code, msg) => { process.stderr.write(msg + "\\n"); process.exit(code); };
const id = (kind) => kind + ":00000000-0000-4000-8000-" + String(++world.n).padStart(12, "0");
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
for (const f of world.force) {
  if (f.prefix.every((p, i) => args[i] === p)) {
    if (f.code !== 0) fail(f.code, "forced");
    out(f.stdout);
  }
}
const findSession = (t) => world.sessions[t] ? t
  : Object.keys(world.sessions).find((s) => world.sessions[s].label === t) ?? world.blocks[t];
const newBlock = (sid) => { const b = id("block"); world.blocks[b] = sid; return b; };
const cmd = args.slice(0, 2).join(" ");
if (cmd === "api call" && args[2] === "server.status") {
  if (!world.up) fail(1, "no server");
  out({ pid: 1 });
}
if (!world.up) fail(1, "no server");
if (cmd === "block inspect") {
  const b = args.at(-1);
  if (!world.blocks[b]) fail(3, "not found");
  out({ session_id: world.blocks[b], block: { block_id: b } });
}
if (cmd === "session inspect") {
  const s = findSession(args.at(-1));
  if (!s) fail(3, "not found");
  const rec = world.sessions[s];
  out({ session_id: s, label: rec.label, active_window_id: rec.active,
    windows: rec.windows.map((w) => ({ window_id: w.id, focused_block_id: w.focused })) });
}
if (cmd === "api call" && args[2] === "session.create") {
  const req = JSON.parse(stdin);
  const s = id("session");
  const w = id("window");
  const b = newBlock(s);
  world.sessions[s] = { label: req.label, active: w, windows: [{ id: w, focused: b }] };
  save();
  out({ session_id: s, initial_windows: [{ window_id: w, block_ids: [b] }] });
}
if (args[0] === "split") {
  const b = flag("-b");
  const s = flag("-s");
  if (!world.blocks[b] || (s && world.blocks[b] !== s)) fail(3, "not found");
  const nb = newBlock(world.blocks[b]);
  save();
  out({ block_ids: [nb] });
}
if (args[0] === "run") {
  const s = flag("-s");
  if (!world.sessions[s]) fail(3, "session_not_found");
  const w = id("window");
  const b = newBlock(s);
  world.sessions[s].windows.push({ id: w, focused: b });
  world.sessions[s].active = w;
  save();
  out({ block_ids: [b] });
}
fail(4, "unhandled: " + args.join(" "));
`;

function fakeRex(t: TestContext, world: Partial<World> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-rexsession-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rexBin = join(dir, "rex");
  writeFileSync(rexBin, SHIM(dir), { mode: 0o755 });
  writeFileSync(join(dir, "calls.log"), "");
  const write = (w: World) => writeFileSync(join(dir, "world.json"), JSON.stringify(w));
  write({ sessions: {}, blocks: {}, up: true, n: 0, force: [], ...world });
  const read = (): World => JSON.parse(readFileSync(join(dir, "world.json"), "utf8"));
  const calls = (): Call[] => readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const update = (fn: (w: World) => void) => {
    const w = read();
    fn(w);
    write(w);
  };
  // Everything spawned sees a parent shell's Rex variables; sessionRex must strip them.
  const env = { ...process.env, REX_SESSION: "session:inherited", REX_BLOCK: "block:inherited" };
  return { rexBin, env, read, calls, update, clearCalls: () => writeFileSync(join(dir, "calls.log"), "") };
}

const pane = (over: Partial<OpenPane> = {}): OpenPane => ({
  dir: "/work/app", label: "job-1", command: "codex", args: ["--model", "m"], anchor: "mcp:abc", split: "right", ...over,
});

const verbs = (calls: Call[]) => calls.map((c) => c.args.slice(0, c.args[0] === "api" ? 3 : 2).join(" "));

test("first open creates the Rex session with the worker as its only pane", async (t) => {
  const f = fakeRex(t);
  const state: HttpRexSessionState = { attachedBlockId: null, session: null };
  const rex = sessionRex(state, { rexBin: f.rexBin, env: f.env });
  assert.equal(rex.sessionId!(), null);

  const block = await rex.open(pane());

  const calls = f.calls();
  assert.deepEqual(verbs(calls), ["api call session.create"]);
  assert.deepEqual(calls[0]!.args, ["api", "call", "session.create", "-"]);
  const payload = JSON.parse(calls[0]!.stdin!);
  assert.match(payload.label, /^rex-pack-[0-9a-f]{6}$/);
  assert.deepEqual(payload, {
    label: payload.label,
    initial_windows: [{
      layout: {
        block: {
          flavor: "com.superlogical.terminal.shell",
          label: "job-1",
          options: { cwd: "/work/app", command: ["codex", "--model", "m"] },
        },
      },
    }],
  });
  const world = f.read();
  const [sid] = Object.keys(world.sessions);
  assert.equal(world.blocks[block], sid, "the returned block is the session's only pane");
  assert.equal(Object.keys(world.blocks).length, 1, "no dummy shell pane");
  assert.deepEqual(state.session, { sessionId: sid, sessionLabel: payload.label });
  assert.equal(rex.sessionId!(), sid);
});

test("a sibling anchor in the same session is split with -s and the requested direction", async (t) => {
  const f = fakeRex(t);
  const state: HttpRexSessionState = { attachedBlockId: null, session: null };
  const rex = sessionRex(state, { rexBin: f.rexBin, env: f.env });
  const first = await rex.open(pane());
  f.clearCalls();

  const second = await rex.open(pane({ label: "job-2", anchor: first, split: "below" }));

  const calls = f.calls();
  assert.deepEqual(verbs(calls), ["block inspect", "split -s"]);
  assert.deepEqual(calls[0]!.args, ["block", "inspect", "--autostart=false", "--json", "--", first]);
  const sid = state.session!.sessionId;
  assert.deepEqual(calls[1]!.args, [
    "split", "-s", sid, "-b", first, "--split", "below", "--focus=false", "--json",
    "--label", "job-2", "--cwd", "/work/app", "--", "codex", "--model", "m",
  ]);
  assert.ok(!calls[1]!.args.includes("--autostart=false"), "worker launches may autostart Rex");
  assert.equal(f.read().blocks[second], sid);
});

test("B1: anchors from another session are ignored (default -> session arg -> default)", async (t) => {
  const f = fakeRex(t);
  const state: HttpRexSessionState = { attachedBlockId: null, session: null };
  const proc = { rexBin: f.rexBin, env: f.env };
  // Session B already exists (named by the caller), with one pane.
  const other = sessionRex({ attachedBlockId: null, session: null }, proc);
  const bSeed = await other.open(pane({ label: "seed" }));
  const sidB = f.read().blocks[bSeed]!;
  const labelB = f.read().sessions[sidB]!.label;

  // 1. Default launch: on-demand session A.
  const a1 = await sessionRex(state, proc).open(pane({ label: "a1" }));
  const sidA = state.session!.sessionId;
  assert.notEqual(sidA, sidB);

  // 2. Launch with the session arg naming B; jobs.ts hands over A's pane as the sibling anchor.
  f.clearCalls();
  const explicit = sessionRex(state, { ...proc, targetSession: { sessionId: sidB, sessionLabel: labelB }, explicitSession: true });
  assert.equal(explicit.sessionId!(), sidB);
  const b1 = await explicit.open(pane({ label: "b1", anchor: a1, split: "below" }));
  assert.equal(f.read().blocks[b1], sidB, "the session-arg launch lands in B");
  assert.ok(!f.calls().some((c) => c.args[0] === "split" && c.args.includes(a1)), "A's pane is not used as an anchor");
  assert.deepEqual(state.session?.sessionId, sidA, "an explicit target leaves the on-demand session alone");

  // 3. Default launch again; jobs.ts now hands over B's newer pane as the sibling anchor.
  f.clearCalls();
  const rexA = sessionRex(state, proc);
  const a2 = await rexA.open(pane({ label: "a2", anchor: b1, split: "below" }));
  assert.equal(f.read().blocks[a2], sidA, "the default launch stays in A");
  assert.ok(!f.calls().some((c) => c.args[0] === "split" && c.args.includes(b1)), "B's pane is not used as an anchor");
  assert.equal(rexA.sessionId!(), sidA);
});

test("an existing session with a focused pane gets a split beside it", async (t) => {
  const f = fakeRex(t);
  const state: HttpRexSessionState = { attachedBlockId: null, session: null };
  const rex = sessionRex(state, { rexBin: f.rexBin, env: f.env });
  const first = await rex.open(pane());
  const sid = state.session!.sessionId;
  f.clearCalls();

  // No block anchor (the parent is synthetic): Case 3.
  const next = await rex.open(pane({ label: "job-2" }));

  const calls = f.calls();
  assert.deepEqual(verbs(calls), ["session inspect", "split -s"]);
  assert.deepEqual(calls[0]!.args, ["session", "inspect", "--autostart=false", "--json", "--", sid]);
  assert.deepEqual(calls[1]!.args.slice(0, 7), ["split", "-s", sid, "-b", first, "--split", "right"]);
  assert.equal(f.read().blocks[next], sid);
});

test("an empty session (no windows) gets a new window through rex run -s", async (t) => {
  const f = fakeRex(t);
  const state: HttpRexSessionState = { attachedBlockId: null, session: null };
  const rex = sessionRex(state, { rexBin: f.rexBin, env: f.env });
  const first = await rex.open(pane());
  const sid = state.session!.sessionId;
  // The only pane closed and took its window with it.
  f.update((w) => {
    delete w.blocks[first];
    w.sessions[sid]!.windows = [];
    w.sessions[sid]!.active = null;
  });
  f.clearCalls();

  const next = await rex.open(pane({ label: "job-2", anchor: first, split: "below" }));

  const calls = f.calls();
  assert.deepEqual(verbs(calls), ["block inspect", "session inspect", "run -s"]);
  assert.deepEqual(calls[2]!.args, [
    "run", "-s", sid, "--focus=false", "--json", "--label", "job-2", "--cwd", "/work/app", "--", "codex", "--model", "m",
  ]);
  assert.equal(f.read().blocks[next], sid);
  assert.equal(state.session!.sessionId, sid);
});

test("a closed on-demand session is recreated; a closed explicit session is an error", async (t) => {
  const f = fakeRex(t);
  const state: HttpRexSessionState = { attachedBlockId: null, session: null };
  const proc = { rexBin: f.rexBin, env: f.env };
  await sessionRex(state, proc).open(pane());
  const old = state.session!;
  f.update((w) => {
    delete w.sessions[old.sessionId];
    w.blocks = {};
  });
  f.clearCalls();

  const block = await sessionRex(state, proc).open(pane({ label: "job-2" }));
  assert.deepEqual(verbs(f.calls()), ["session inspect", "api call session.create"]);
  assert.notEqual(state.session!.sessionId, old.sessionId);
  assert.equal(f.read().blocks[block], state.session!.sessionId);

  // The same thing through `rex run` exiting 3 when inspect could not answer.
  const kept = state.session!;
  f.update((w) => {
    delete w.sessions[kept.sessionId];
    w.blocks = {};
    w.force = [{ prefix: ["session", "inspect"], code: 1, stdout: "" }];
  });
  f.clearCalls();
  await sessionRex(state, proc).open(pane({ label: "job-3" }));
  assert.deepEqual(verbs(f.calls()), ["session inspect", "run -s", "api call session.create"]);
  assert.notEqual(state.session!.sessionId, kept.sessionId);

  // An explicit target that is gone fails clearly and creates nothing.
  f.update((w) => { w.force = []; });
  f.clearCalls();
  const before = { ...state.session! };
  const explicit = sessionRex(state, { ...proc, targetSession: { sessionId: "session:missing", sessionLabel: "mine" }, explicitSession: true });
  await assert.rejects(explicit.open(pane()), /Rex session mine was not found/);
  assert.ok(!f.calls().some((c) => c.args[2] === "session.create"));
  assert.deepEqual(state.session, before);
});

test("every rex call runs without REX_SESSION and REX_BLOCK", async (t) => {
  const f = fakeRex(t);
  const state: HttpRexSessionState = { attachedBlockId: null, session: null };
  const rex = sessionRex(state, { rexBin: f.rexBin, env: f.env });
  const first = await rex.open(pane());
  await rex.open(pane({ anchor: first }));
  await rex.open(pane());
  await rex.lookup!(first);
  await rex.exists(first);
  assert.equal(await rex.reachable!(), true);
  await inspectBlock(first, { rexBin: f.rexBin, env: f.env });
  await inspectSession(state.session!.sessionId, { rexBin: f.rexBin, env: f.env });
  await checkRexReachable({ rexBin: f.rexBin, env: f.env });
  const calls = f.calls();
  assert.ok(calls.length >= 10);
  for (const c of calls) assert.deepEqual(c.env, { REX_SESSION: null, REX_BLOCK: null }, c.args.join(" "));

  const env = sanitizedRexEnv({ REX_SESSION: "s", REX_BLOCK: "b", REX_SERVER: "unix:///x", PATH: "/bin" });
  assert.deepEqual(env, { REX_SERVER: "unix:///x", PATH: "/bin" });
});

test("inspectBlock: open with session, gone on exit 3, unknown on other exits, wrong IDs, or malformed JSON", async (t) => {
  const block = "block:00000000-0000-4000-8000-000000000001";
  const f = fakeRex(t, { blocks: { [block]: "session:s1" } });
  const o = { rexBin: f.rexBin, env: f.env };
  assert.deepEqual(await inspectBlock(block, o), { status: "open", blockId: block, sessionId: "session:s1" });
  assert.deepEqual(await inspectBlock("block:nope", o), { status: "gone" });
  f.update((w) => { w.force = [{ prefix: ["block", "inspect"], code: 0, stdout: "{not json" }]; });
  assert.deepEqual(await inspectBlock(block, o), { status: "unknown" });
  f.update((w) => { w.force = [{ prefix: ["block", "inspect"], code: 0, stdout: JSON.stringify({ session_id: "session:s1", block: { block_id: "block:other" } }) }]; });
  assert.deepEqual(await inspectBlock(block, o), { status: "unknown" });
  f.update((w) => { w.force = []; w.up = false; });
  assert.deepEqual(await inspectBlock(block, o), { status: "unknown" });
});

test("inspectSession: the active window's focused block, null with no windows, gone and unknown", async (t) => {
  const f = fakeRex(t, {
    sessions: {
      "session:s1": { label: "work", active: "window:w2", windows: [{ id: "window:w1", focused: "block:b1" }, { id: "window:w2", focused: "block:b2" }] },
      "session:s2": { label: "empty", active: null, windows: [] },
    },
  });
  const o = { rexBin: f.rexBin, env: f.env };
  assert.deepEqual(await inspectSession("work", o), { status: "open", sessionId: "session:s1", sessionLabel: "work", focusedBlockId: "block:b2" });
  assert.deepEqual(await inspectSession("session:s2", o), { status: "open", sessionId: "session:s2", sessionLabel: "empty", focusedBlockId: null });
  assert.deepEqual(await inspectSession("missing", o), { status: "gone" });
  assert.deepEqual(f.calls()[0]!.args, ["session", "inspect", "--autostart=false", "--json", "--", "work"]);
  f.update((w) => { w.force = [{ prefix: ["session", "inspect"], code: 0, stdout: "nope" }]; });
  assert.deepEqual(await inspectSession("work", o), { status: "unknown" });
  f.update((w) => { w.force = [{ prefix: ["session", "inspect"], code: 4, stdout: "" }]; });
  assert.deepEqual(await inspectSession("work", o), { status: "unknown" });
});

test("checkRexReachable: exit 0 is reachable whatever it prints; exit 3 and failures are not", async (t) => {
  const f = fakeRex(t);
  const o = { rexBin: f.rexBin, env: f.env };
  assert.equal(await checkRexReachable(o), true);
  assert.deepEqual(f.calls()[0]!.args, ["api", "call", "server.status", "--autostart=false"]);
  f.update((w) => { w.force = [{ prefix: ["api", "call", "server.status"], code: 0, stdout: "{malformed" }]; });
  assert.equal(await checkRexReachable(o), true);
  f.update((w) => { w.force = [{ prefix: ["api", "call", "server.status"], code: 3, stdout: "" }]; });
  assert.equal(await checkRexReachable(o), false);
  f.update((w) => { w.force = []; w.up = false; });
  assert.equal(await checkRexReachable(o), false);
  assert.equal(await checkRexReachable({ rexBin: join(tmpdir(), "no-such-rex-binary"), env: f.env }), false);
});

// ---- jobs and prune hooks ----

function jobsSetup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-rexsession-jobs-")));
  const stateDir = join(root, "state");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  const workdir = join(root, "work");
  mkdirSync(workdir);
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const store = new Store(join(stateDir, "jobs.sqlite"));
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const ctx: Ctx = {
    store, rex, clock, stateDir, parentBlock: "mcp:abc", config: { workers: { codex: { transport: "pane" } } },
    skipInstallCheck: true, now: () => new Date(clock.t), parentIdentity: "mcp:abc",
  };
  return { ctx, rex, workdir, stateDir, clock };
}

function spyInParentFolder(t: TestContext): Array<boolean | undefined> {
  const seen: Array<boolean | undefined> = [];
  const original = PaneTransport.prototype.launch;
  t.mock.method(PaneTransport.prototype, "launch", function (this: PaneTransport, job: Job, spec: { inParentFolder?: boolean }) {
    seen.push(spec.inParentFolder);
    return original.call(this, job, spec as never);
  });
  return seen;
}

test("Ctx.cwd null never counts a worker as joining the parent's folder", async (t) => {
  const { ctx, workdir } = jobsSetup(t);
  const seen = spyInParentFolder(t);
  await launch({ ...ctx, cwd: workdir }, { worker: "codex", task: "a", workdir });
  await launch({ ...ctx, cwd: null }, { worker: "codex", task: "b", workdir });
  assert.deepEqual(seen, [true, false]);
});

test("launch records the Rex session a session-aware Rex opened the pane in", async (t) => {
  const { ctx, rex, workdir } = jobsSetup(t);
  let sid: string | null = null;
  rex.sessionId = () => sid;
  const before = await launch(ctx, { worker: "codex", task: "a", workdir });
  assert.equal(before.parent_identity, "mcp:abc", "no session yet keeps the caller's identity");
  sid = "session:s1";
  const after = await launch(ctx, { worker: "codex", task: "b", workdir });
  assert.equal(after.parent_identity, "session:s1");
  assert.equal(ctx.store.get(after.id).block_id, after.block_id);
});

test("Ctx.owns extends ownership for recover", async (t) => {
  const { ctx, stateDir, clock } = jobsSetup(t);
  const at = new Date(clock.t).toISOString();
  const id = "other-parent";
  mkdirSync(join(stateDir, "jobs", id), { recursive: true });
  ctx.store.insert({
    id, status: "exited", job_dir: join(stateDir, "jobs", id), workdir: stateDir, block_id: null,
    parent_block: "mcp:old-connection", parent_identity: "session:gone", provider: "codex", model: "cli-default", label: id,
    created_at: at, sent_at: at, detail: null, finished_at: at, transport: "host", turn: 1, command_id: null,
    pending_command_id: null, event_seq: 1, failure: null, origin_dir: null, branch: null, base_commit: null,
    effort: null, requested_speed: null, speed: null, speed_note: null, cancel_requested_at: null, host_epoch: 1,
    held_for_inspection: true,
  } as Job);
  assert.deepEqual(await recover(ctx), [], "another parent's job is not this caller's");
  const owned = await recover({ ...ctx, owns: (job) => job.parent_block.startsWith("mcp:") });
  assert.deepEqual(owned.map((e) => [e.id, e.reason]), [[id, "held for inspection"]]);
});

test("prune asks a Rex with reachable() instead of looking up a synthetic parent", async (t) => {
  const { ctx, rex } = jobsSetup(t);
  rex.exists = async () => { throw new Error("must not look up mcp:abc"); };
  rex.lookup = async () => { throw new Error("must not look up mcp:abc"); };
  rex.reachable = async () => true;
  const report = await prune(ctx, { olderThanMs: 0, dryRun: true });
  assert.equal(report.dry_run, true);
  rex.reachable = async () => false;
  await assert.rejects(prune(ctx, { olderThanMs: 0, dryRun: true }), /Rex Server did not answer/);
});

test("config accepts mcp.defaultDir by hand, and config set cannot change it", () => {
  assert.deepEqual(Config.parse({ mcp: { defaultDir: "~/Developer" } }), { mcp: { defaultDir: "~/Developer" } });
  assert.throws(() => Config.parse({ mcp: { host: "0.0.0.0" } }));
  assert.throws(() => Config.parse({ mcp: { token: "x" } }));
  assert.throws(() => setField({ mcp: { defaultDir: "/a" } }, "mcp.defaultDir", "/b"), /unknown field "defaultDir"/);
});
