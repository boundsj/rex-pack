import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { hostDirectory, processInfo, socketFor } from "../src/host/hoststate.ts";
import { Store, type Job } from "../src/store.ts";
import type { OpenPane, Rex } from "../src/rex.ts";
import { HostTransport } from "../src/transports/host.ts";
import { resolveWorker } from "../src/workers.ts";

const commandRequest = {
  nativeId: "command", method: "fake/command", kind: "command",
  blocking: true, title: "Run command", command: "pwd",
};
const transportFailure = { class: "usage_limit", code: "fake-limit", message: "out of turns", retryable: true };

async function until<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 6000;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for test event");
    await sleep(10);
  }
}

function fixture(t: TestContext, script: unknown, options: {
  cliDecisions?: boolean; openTimeout?: number; workdirContainsState?: boolean; deadPane?: boolean; shortPath?: boolean;
} = {}) {
  const root = realpathSync(mkdtempSync(options.shortPath ? "/tmp/t2-" : join(tmpdir(), "rex-pack-t2-")));
  const state = join(root, "state");
  const id = `test-${randomUUID()}`;
  const jobDir = join(state, "jobs", id);
  const workdir = options.workdirContainsState ? root : join(root, "work");
  mkdirSync(workdir, { recursive: true });
  mkdirSync(jobDir, { recursive: true });
  const hostDir = hostDirectory(state, id);
  const scriptPath = join(root, "fake.json");
  writeFileSync(scriptPath, JSON.stringify(script));
  const job: Job = {
    id, job_dir: jobDir, workdir, label: id, provider: "codex", parent_block: "parent", block_id: null,
    model: "cli-default", status: "launching", detail: null, created_at: new Date().toISOString(), sent_at: null,
    finished_at: null, transport: "host", turn: null, command_id: null, event_seq: 0, failure: null,
    origin_dir: null, branch: null, base_commit: null,
  };
  const pane = "test-pane";
  let child: ChildProcessWithoutNullStreams | undefined;
  let screen = "";
  let listed = false;
  function alive() {
    return !!child && child.exitCode === null && child.signalCode === null;
  }
  const rex: Rex = {
    async open(o: OpenPane) {
      assert.equal(o.dir, workdir);
      assert.equal(o.anchor, "parent");
      listed = true;
      if (options.deadPane) return pane;
      child = spawn(o.command, o.args, {
        cwd: o.dir,
        env: {
          PATH: process.env.PATH ?? "",
          REX_PACK_FAKE_PROVIDER: scriptPath,
          ...(options.openTimeout ? { REX_PACK_FAKE_OPEN_TIMEOUT_MS: String(options.openTimeout) } : {}),
        },
      });
      child.stdout.on("data", (data: Buffer) => { screen += data.toString(); });
      child.stderr.on("data", (data: Buffer) => { screen += data.toString(); });
      return pane;
    },
    status: async () => null,
    alive: async () => alive(),
    screen: async () => screen,
    type: async (_block, text) => { child?.stdin.write(text); },
    key: async () => {},
    close: async () => { listed = false; if (alive()) child?.kill("SIGHUP"); },
    exists: async () => listed,
    changed: async () => {},
  };
  const transport = new HostTransport(rex, state, { cliDecisions: () => options.cliDecisions ?? false });
  t.after(async () => {
    if (listed || alive()) await transport.stop(job);
    if (alive() && child) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(socketFor(hostDir, id), { force: true });
  });
  function launch(trust = true, trustHooks = false, timeoutMs = 8000) {
    const worker = { ...resolveWorker("codex", {}), command: process.execPath };
    return transport.launch(job, {
      worker, trust, trustHooks, timeoutMs, anchor: "parent", split: "right",
      opened: (block) => { job.block_id = block; },
    });
  }
  async function send(text = "write", commandId: string = randomUUID()): Promise<Job> {
    const { turn, sentAt } = await transport.send(job, text, commandId);
    return { ...job, turn, status: "running", command_id: commandId, sent_at: new Date(sentAt).toISOString() };
  }
  function events() { return transport.events(job); }
  function wait(row: Job, timeoutMs = 5000) { return transport.wait(row, { timeoutMs }); }
  function report(turn: number) { return readFileSync(transport.reportPath(job, turn), "utf8"); }
  async function killHost() {
    assert(child && alive());
    child.kill("SIGKILL");
    await once(child, "exit");
  }
  async function rpc(op: Record<string, unknown>, lost = false): Promise<unknown> {
    const start = events().find((event) => event.type === "host.started");
    assert(start);
    const path = start.socketPath ?? join(hostDir, "host.sock");
    const token = readFileSync(join(hostDir, "token"), "utf8").trim();
    const socket = createConnection(path);
    try {
      await once(socket, "connect");
      await new Promise<void>((done, fail) => socket.write(JSON.stringify({ token, ...op }) + "\n", (error) => error ? fail(error) : done()));
      if (lost) return;
      const [reply] = await once(socket, "data") as [Buffer];
      return JSON.parse(reply.toString());
    } finally {
      socket.destroy();
    }
  }
  return { job, launch, send, events, wait, report, killHost, rpc, rex, pane, transport, jobDir, hostDir, root, screen: () => screen };
}

test("launch, exact turn snapshots, deduplication, idle pane follow-up and stale reports", async (t) => {
  const f = fixture(t, { turns: [{ report: "first" }, { report: "pane {text}" }, {}] }, { shortPath: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  const started = f.events().find((event) => event.type === "host.started");
  assert(started && started.socketPath === undefined);
  assert.equal(statSync(join(f.hostDir, "host.sock")).mode & 0o777, 0o600);
  assert.equal(statSync(f.hostDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(f.hostDir, "token")).mode & 0o777, 0o600);
  assert.equal(statSync(join(f.hostDir, "spec.json")).mode & 0o777, 0o600);
  const row = await f.send();
  assert.equal((await f.wait(row)).status, "done");
  assert.equal(f.report(1), "first");
  assert.equal((await f.send("ignored", row.command_id!)).turn, 1);
  await f.rex.type(f.pane, "follow-up\n");
  await until(() => f.events().find((event) => event.type === "turn.ended" && event.turn === 2));
  assert.equal(f.report(2), "pane follow-up");
  assert.equal(f.report(1), "first");
  assert.equal((await f.wait(row)).turn, 1);
  assert.equal(f.events().filter((event) => event.type === "turn.accepted").length, 2);
  const third = await f.send();
  assert.equal((await f.wait(third)).status, "no_result");
  assert.match(f.screen(), /7501;state=idle:app=rex-pack/);
});

test("typed launch and start failures, startup deadline, and dead pane", async (t) => {
  const failure = fixture(t, { openFailure: transportFailure });
  const failed = await failure.launch();
  assert.equal(failed.ok, false, failure.screen());
  if (!failed.ok) assert.deepEqual(failed.failure, transportFailure);
  assert.equal(failure.events().some((event) => event.type === "turn.accepted"), false);

  const realDeadline = process.env.REX_PACK_TEST_REAL_DEADLINE === "1";
  const timeout = fixture(t, { openDelayMs: 60_100 }, realDeadline ? {} : { openTimeout: 25 });
  const openStarted = Date.now();
  const timed = await timeout.launch(true, false, realDeadline ? 65_000 : 8000);
  if (realDeadline) assert(Date.now() - openStarted >= 60_000);
  assert.equal(timed.ok, false, timeout.screen());
  if (!timed.ok) assert.match(timed.detail, /provider open timed out/);
  assert(timeout.events().some((event) => event.type === "session.failed"));
  await timeout.rex.type(timeout.pane, "\n");
  await until(async () => (await timeout.rex.alive(timeout.pane)) ? undefined : true);
  const badTurn = fixture(t, { turns: [{ startFailure: transportFailure }, { report: "next" }] });
  assert.equal((await badTurn.launch()).ok, true, badTurn.screen());
  const row = await badTurn.send();
  assert.equal(row.turn, 1);
  assert.deepEqual((await badTurn.wait(row)).failure, transportFailure);
  assert.equal((await badTurn.send()).turn, 2);

  const dead = fixture(t, {}, { deadPane: true });
  assert.deepEqual(await dead.launch(), {
    ok: false, block: dead.pane, status: "error", detail: "host failed to start",
    failure: { class: "transport", code: null, retryable: true, message: "host failed to start" },
  });
});

test("host refuses unsafe state directly; transport requires folder and hooks trust", async (t) => {
  const bad = fixture(t, {}, { workdirContainsState: true });
  const badOutcome = await bad.launch();
  assert.equal(badOutcome.ok, false);
  if (!badOutcome.ok) assert.match(badOutcome.detail, /state is inside writable root/);
  const specPath = join(bad.hostDir, "manual-spec.json");
  writeFileSync(specPath, JSON.stringify({
    version: 1, jobId: bad.job.id, stateDir: resolve(bad.hostDir, "../.."), hostDir: bad.hostDir,
    jobDir: bad.jobDir, workdir: bad.job.workdir, provider: "codex", command: process.execPath,
    model: null, effort: null, trust: { folder: true, hooks: true, reason: "fixture" },
    configHome: bad.root, cliDecisions: false, scrubEnv: [],
  }));
  const child = spawn(process.execPath, ["--experimental-strip-types", "src/host/main.ts", "--spec", specPath]);
  let error = "";
  child.stderr.on("data", (data: Buffer) => { error += data.toString(); });
  const [code] = await once(child, "close");
  assert.equal(code, 1);
  assert.match(error, /host state is inside writable root/);
  assert.equal(bad.events().length, 0);
  const untrusted = fixture(t, {});
  assert.equal((await untrusted.launch(false)).ok, false);
  assert.equal(untrusted.job.block_id, null);
  mkdirSync(join(untrusted.job.workdir, ".codex"));
  writeFileSync(join(untrusted.job.workdir, ".codex", "hooks.json"), "{}");
  const hooks = await untrusted.launch();
  assert.equal(hooks.ok, false);
  if (!hooks.ok) assert.match(hooks.detail, /--trust-hooks/);
  assert.equal((await untrusted.launch(true, true)).ok, true, untrusted.screen());
});

test("token and decision gate, blocked/running transitions, bounded stop", async (t) => {
  const f = fixture(t, { child: "normal", turns: [{ requests: [commandRequest], ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  assert.deepEqual(await f.rpc({ op: "hello", token: "0".repeat(64) }), { ok: false, error: "invalid host token" });
  const row = await f.send();
  const blocked = await f.wait(row);
  assert.equal(blocked.status, "blocked");
  const [request] = blocked.requests!;
  assert(request);
  await assert.rejects(f.transport.respond(row, request.id, { kind: "approve" }), /answer it in the worker pane/);
  await f.rex.type(f.pane, "y\n");
  await until(() => f.events().find((event) => event.type === "request.resolved" && event.by === "pane"));
  assert.equal((await f.wait({ ...row, status: "blocked" }, 0)).status, "running");
  const group = f.events().find((event) => event.type === "provider.spawned");
  assert(group);
  assert.equal(await f.transport.stop(row), "closed");
  assert.equal(processInfo(group.pid), null);
  assert.equal((await f.wait(row)).status, "running"); // Stop is published by the row owner.
});

test("request sequence, duplicate decision, provider withdrawal, and nonblocking input", async (t) => {
  const question = {
    ...commandRequest, nativeId: "question", kind: "question", title: "Ask", blocking: false,
    questions: [{ id: "q", text: "Token?", secret: true }],
  };
  const f = fixture(t, { turns: [
    { requests: [commandRequest], report: "{decisions}" },
    { requests: [{ ...commandRequest, withdrawMs: 100 }], report: "{decisions}" },
    { requests: [question], ending: "hold" },
    { requests: [question], waitForRequests: false },
  ] }, { cliDecisions: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  const first = await f.send();
  const [a] = (await f.wait(first)).requests!;
  assert(a);
  await assert.rejects(f.transport.respond(first, a.id, { kind: "approve" }, a.seq + 1), /sequence mismatch/);
  assert.equal((await f.transport.respond(first, a.id, { kind: "approve" }, a.seq)).id, a.id);
  await assert.rejects(f.transport.respond(first, a.id, { kind: "approve" }), /already resolved by cli/);
  assert.equal((await f.wait(first)).status, "done");
  const second = await f.send();
  const b = await until(() => f.events().find((event) => event.type === "request.opened" && event.request.turn === 2));
  assert(b.type === "request.opened");
  const result = await Promise.allSettled([
    sleep(100).then(() => f.transport.respond(second, b.request.id, { kind: "deny" })),
    f.wait(second),
  ]);
  const settled = f.events().filter((event) => event.type === "request.resolved" && event.id === b.request.id);
  assert.equal(settled.length, 1);
  assert.equal(result[1]?.status, "fulfilled");
  if (result[0]?.status === "rejected") assert.match(String(result[0].reason), /already resolved by provider/);
  assert.equal((await f.wait(second)).status, "done");

  const third = await f.send();
  const c = await until(() => f.events().find((event) => event.type === "request.opened" && event.request.turn === 3));
  assert(c.type === "request.opened");
  assert.equal((await f.wait(third, 0)).status, "running");
  assert.equal((await f.transport.live(third)).requests[0]?.id, c.request.id);
  await f.transport.respond(third, c.request.id, { kind: "answer", answers: { q: "private-fixture-answer" } });
  assert(!JSON.stringify(f.events()).includes("private-fixture-answer"));
  assert(!f.screen().includes("private-fixture-answer"));
  await f.rpc({ op: "interrupt" });
  assert.equal((await f.wait(third)).detail, "interrupted in the pane");
  const fourth = await f.send();
  assert.equal((await f.wait(fourth)).status, "no_result");
  assert(f.events().some((event) => event.type === "request.resolved" && event.by === "turn_end"));
});

test("a lost send reply is reconciled without submitting a second turn", async (t) => {
  const f = fixture(t, { turns: [{ ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const commandId = randomUUID();
  await f.rpc({ op: "send", commandId, text: "first" }, true);
  const accepted = await until(() => f.events().find((event) => event.type === "turn.accepted"));
  assert.equal(accepted.commandId, commandId);
  const row = await f.send("replay", commandId);
  assert.equal(row.turn, 1);
  assert.equal(f.events().filter((event) => event.type === "turn.accepted").length, 1);
});

test("provider exit fails the active turn before session exit and Enter closes the host", async (t) => {
  const f = fixture(t, { turns: [{ delayMs: 10, ending: "exited" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  const result = await f.wait(row);
  assert.equal(result.status, "error");
  assert.equal(result.failure?.class, "transport");
  assert(f.events().findIndex((event) => event.type === "session.exited") > f.events().findIndex((event) => event.type === "turn.ended"));
  assert.match(f.screen(), /Press Enter to close/);
  await f.rex.type(f.pane, "\n");
  const deadline = Date.now() + 5000;
  while (await f.rex.alive(f.pane)) {
    assert(Date.now() < deadline, f.screen());
    await sleep(10);
  }
});

for (const fresh of [false, true]) {
  test(`host SIGKILL expires requests and ${fresh ? "recovers a report" : "returns exited"}`, async (t) => {
    const f = fixture(t, { child: "normal", turns: [{ requests: [commandRequest], ending: "hold" }] });
    assert.equal((await f.launch()).ok, true, f.screen());
    const row = await f.send();
    assert.equal((await f.wait(row)).status, "blocked");
    const group = f.events().find((event) => event.type === "provider.spawned");
    assert(group);
    if (fresh) writeFileSync(join(f.jobDir, "result.md"), "recovered report");
    await f.killHost();
    const outcome = await f.wait(row);
    assert.equal(outcome.status, fresh ? "done" : "exited");
    assert.match(outcome.detail, /expired requests: r1/);
    assert.equal(processInfo(group.pid), null);
    if (fresh) assert.equal(f.report(1), "recovered report");
    assert.equal(await f.transport.stop(row), "closed");
  });
}

test("stop remains unconfirmed while a dead host's orphan cannot be signalled", async (t) => {
  const f = fixture(t, { child: "ignore-term", turns: [{ requests: [commandRequest], ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  assert.equal((await f.wait(row)).status, "blocked");
  const group = f.events().find((event) => event.type === "provider.spawned");
  assert(group);
  await f.killHost();
  const kill = process.kill;
  process.kill = (pid, signal) => {
    if (pid === -group.pgid && signal !== 0) throw Object.assign(new Error("permission refused"), { code: "EPERM" });
    return kill(pid, signal);
  };
  try {
    assert.equal(await f.transport.stop(row), "unconfirmed");
    assert(processInfo(group.pid));
  } finally {
    process.kill = kill;
  }
  assert.equal(await f.transport.stop(row), "closed");
  assert.equal(processInfo(group.pid), null);
});

test("concurrent wait/send/stop observations preserve guarded rows", async (t) => {
  const f = fixture(t, { turns: [{ report: "first" }, { requests: [commandRequest], ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const store = new Store(join(f.root, "store.sqlite"));
  t.after(() => store.close());
  const first = await f.send();
  store.insert(first);
  const oldOutcome = await f.wait(first);
  assert.equal(oldOutcome.status, "done");
  const second = await f.send();
  const accepted = f.events().find((event) => event.type === "turn.accepted" && event.turn === 2);
  assert(accepted);
  store.updateIf(first.id, { turn: first.turn, maxSeq: accepted.seq }, { status: second.status, turn: second.turn, sent_at: second.sent_at, command_id: second.command_id, event_seq: accepted.seq });
  assert.equal(store.updateIf(first.id, { turn: oldOutcome.turn, maxSeq: oldOutcome.seq }, { status: "done" }).turn, 2);
  assert.equal((await f.wait(second)).status, "blocked");
  const [outcome, stop, overlapping] = await Promise.all([
    f.wait(second), f.transport.stop(second), f.send("concurrent").catch((error: Error) => error),
  ]);
  assert(overlapping instanceof Error);
  assert.equal(stop, "closed");
  const cancelled = store.updateIf(second.id, { turn: second.turn, maxSeq: outcome.seq }, { status: "cancelled" });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(store.updateIf(second.id, { turn: outcome.turn, maxSeq: outcome.seq }, { status: outcome.status }).status, "cancelled");
  assert(f.events().some((event) => event.type === "request.resolved" && event.by === "stop"));
});
