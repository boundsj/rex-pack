import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { paneLockDirectory } from "../src/host/host.ts";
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

const ptyBridge = `
import errno, os, pty, select, subprocess, sys
master, slave = pty.openpty()
child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
while True:
    ready, _, _ = select.select([master, 0], [], [])
    if master in ready:
        try:
            output = os.read(master, 4096)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break
        if not output:
            break
        os.write(1, output)
    if 0 in ready:
        data = os.read(0, 4096)
        if not data:
            child.terminate()
            break
        os.write(master, data)
sys.exit(child.wait())
`;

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
  terminal?: boolean; nested?: boolean;
} = {}) {
  const root = realpathSync(mkdtempSync(options.shortPath ? "/tmp/t2-" : join(tmpdir(), "rex-pack-t2-")));
  const state = join(root, "state");
  const id = `test-${randomUUID()}`;
  const jobDir = join(state, "jobs", id);
  const workdir = options.workdirContainsState ? root : join(root, "work", ...(options.nested ? ["nested"] : []));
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
      child = spawn(options.terminal ? "python3" : o.command,
        options.terminal ? ["-c", ptyBridge, o.command, ...o.args] : o.args, {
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
  return {
    job, launch, send, events, wait, report, killHost, rpc, rex, pane, transport, jobDir, hostDir, root, screen: () => screen,
    endInput: () => child?.stdin.end(),
  };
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
  const lock = paneLockDirectory(join(f.root, "state"), f.job.id);
  mkdirSync(lock);
  await f.rex.type(f.pane, "follow-up while closing\n");
  await until(() => f.screen().includes("The worker pane is busy") ? true : undefined);
  assert.equal(f.events().filter((event) => event.type === "turn.accepted").length, 1);
  rmSync(lock, { recursive: true });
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
  await until(async () => (await timeout.rex.alive(timeout.pane)) ? undefined : true);
  assert.doesNotMatch(timeout.screen(), /Press Enter to close/);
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
  assert.doesNotMatch(f.screen(), /Press Enter to close/);
  assert.equal((await f.wait(row)).status, "cancelled");
});

test("pane answers questions in order, then accepts approval keys for an approval", async (t) => {
  const first = {
    ...commandRequest, nativeId: "multi", kind: "question", title: "Choose settings",
    questions: [
      { id: "q1", text: "First answer?", options: ["yes", "no"], secret: false },
      { id: "q2", text: "Private answer?", secret: true },
    ],
  };
  const single = {
    ...first, nativeId: "single", questions: [{ id: "q3", text: "Final answer?", secret: false }],
  };
  const terminal = spawnSync("python3", ["-c", "import pty"]).status === 0;
  if (!terminal) t.diagnostic("Python 3 PTY unavailable, using pipe input");
  const f = fixture(t, { turns: [{ requests: [first, single, commandRequest], report: "{decisions}" }] }, { terminal });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  await until(() => f.screen().includes("Question 1 of 2") ? true : undefined);
  assert.doesNotMatch(f.screen(), /Private answer\?|Final answer\?/);
  await f.rex.type(f.pane, "y\n");
  await until(() => f.screen().includes("Question 2 of 2") ? true : undefined);
  assert.equal(f.events().filter((event) => event.type === "request.resolved").length, 0);

  const secret = "fixture-private-answer";
  await f.rex.type(f.pane, secret + "\n");
  await until(() => f.screen().includes("Final answer?") ? true : undefined);
  await f.rex.type(f.pane, "n\n");
  await until(() => f.screen().includes("y to approve") ? true : undefined);
  await f.rex.type(f.pane, "n no approval\n");
  assert.equal((await f.wait(row)).status, "done");
  assert.equal(f.report(1), "answer,answer,deny");
  assert(!f.screen().includes(secret));
  assert(!readFileSync(join(f.hostDir, "events.jsonl"), "utf8").includes(secret));
  assert(!readFileSync(join(f.jobDir, "screen.txt"), "utf8").includes(secret));
});

test("normal pane exit and input EOF shut down without waiting for Enter", async (t) => {
  for (const close of ["command", "eof"] as const) {
    const f = fixture(t, { child: "normal" });
    assert.equal((await f.launch()).ok, true, f.screen());
    const group = f.events().find((event) => event.type === "provider.spawned");
    assert(group);
    if (close === "command") await f.rex.type(f.pane, "/exit\n");
    else f.endInput();
    await until(async () => (await f.rex.alive(f.pane)) ? undefined : true);
    assert.equal(processInfo(group.pid), null);
    assert.doesNotMatch(f.screen(), /Press Enter to close/);
  }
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
  const path = f.events().find((event) => event.type === "host.started")?.socketPath ?? join(f.hostDir, "host.sock");
  const kill = process.kill;
  process.kill = (pid, signal) => {
    if (pid === -group.pgid && signal !== 0) throw Object.assign(new Error("permission refused"), { code: "EPERM" });
    return kill(pid, signal);
  };
  try {
    assert.equal(await f.transport.stop(row), "unconfirmed");
    assert.equal(existsSync(path), false);
    assert(processInfo(group.pid));
  } finally {
    process.kill = kill;
  }
  assert.equal(await f.transport.stop(row), "closed");
  assert.equal(processInfo(group.pid), null);
});

test("stop remains unconfirmed when the dead host did not observe its unverified provider exit", async (t) => {
  const f = fixture(t, {});
  assert.equal((await f.launch()).ok, true, f.screen());
  await f.killHost();
  const last = f.events().at(-1)!;
  const path = join(f.hostDir, "events.jsonl");
  const record = (type: string, seq: number, fields = {}) =>
    appendFileSync(path, JSON.stringify({ type, seq, at: last.at, ...fields }) + "\n");
  record("provider.spawn_unverified", last.seq + 1);
  assert.equal(await f.transport.stop(f.job), "unconfirmed");
  assert.deepEqual(await f.transport.live(f.job), { alive: false, requests: [] });
  assert(await f.rex.exists(f.pane));
  record("session.exited", last.seq + 2, { code: 0, stderrTail: "" });
  assert.equal(await f.transport.stop(f.job), "closed");
  assert.equal(await f.rex.exists(f.pane), false);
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

test("Codex checks the repository root for hooks before opening a nested pane", async (t) => {
  const f = fixture(t, {}, { nested: true });
  const repo = join(f.root, "work");
  assert.equal(spawnSync("git", ["init", "-q", repo]).status, 0);
  mkdirSync(join(repo, ".codex"));
  writeFileSync(join(repo, ".codex", "config.toml"), "[[hooks.SessionStart]]\n");
  const outcome = await f.launch();
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.detail, /--trust-hooks/);
  assert.equal(f.job.block_id, null);
  assert.equal((await f.launch(true, true)).ok, true);
});

test("host screen capture publishes a new file without changing the previous inode", async (t) => {
  const f = fixture(t, { turns: [{ report: "finished" }] });
  assert.equal((await f.launch()).ok, true);
  const path = join(f.jobDir, "screen.txt");
  writeFileSync(path, "previous capture");
  const previous = openSync(path, "r");
  try {
    assert.equal((await f.wait(await f.send())).status, "done");
    assert.equal(readFileSync(previous, "utf8"), "previous capture");
    assert.match(readFileSync(path, "utf8"), /Turn 1 completed/);
  } finally {
    closeSync(previous);
  }
});

test("a pane question can be declined without interrupting the turn", async (t) => {
  const question = {
    ...commandRequest, kind: "question", title: "Choose",
    questions: [{ id: "q1", text: "First?", secret: false }, { id: "q2", text: "Second?", secret: true }],
  };
  const f = fixture(t, { turns: [{ requests: [question], report: "{decisions}" }] });
  assert.equal((await f.launch()).ok, true);
  const row = await f.send();
  await until(() => f.screen().includes("First?") ? true : undefined);
  await f.rex.type(f.pane, "n\n");
  await until(() => f.screen().includes("Second?") ? true : undefined);
  await f.rex.type(f.pane, "/decline\n");
  assert.equal((await f.wait(row)).status, "done");
  assert.equal(f.report(1), "deny");
  assert(f.events().some((event) => event.type === "request.resolved" && event.by === "pane" && event.outcome === "deny"));
});

test("stop removes a dead host's recorded fallback socket and preserves its replacement", async (t) => {
  for (const replace of [false, true]) {
    const f = fixture(t, {});
    assert.equal((await f.launch()).ok, true);
    const started = f.events().find((event) => event.type === "host.started");
    assert(started?.socketPath);
    const path = started.socketPath;
    await f.killHost();
    assert(existsSync(path));
    if (!replace) {
      assert.equal(await f.transport.stop(f.job), "closed");
      assert.equal(existsSync(path), false);
      continue;
    }
    rmSync(path);
    const replacement = createServer();
    replacement.listen(path);
    await once(replacement, "listening");
    try {
      assert.equal(await f.transport.stop(f.job), "closed");
      assert(statSync(path).isSocket());
    } finally {
      await new Promise<void>((done) => replacement.close(() => done()));
    }
  }
});

test("a report header that differs from the serving model produces a warning", async (t) => {
  const report = "Model: requested-model\n\nReport body";
  const f = fixture(t, { model: "serving-model", turns: [{ report }] });
  assert.equal((await f.launch()).ok, true);
  const outcome = await f.wait(await f.send());
  assert.equal(outcome.status, "done");
  assert.match(outcome.detail, /requested-model.*serving-model/);
  assert.equal(f.report(1), report);
});
