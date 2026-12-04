import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  claimedEpochs, claimHostEpoch, dispatchLockDirectory, epochLeasePath, eventsForEpoch, gitBranch, hostDirectory, hostLiveness, isCurrentEpoch,
  leaseLock, paneLockDirectory, processInfo, readLockClaim, publishHostLease, readHostLease, readStopIntent, socketFor, stopRecordPath, turnInputPath, writeFileAtomic, writeStopIntent, writeTurnInput,
} from "../src/host/hoststate.ts";
import { EventLog, readEvents, StaleEpochError } from "../src/host/eventlog.ts";
import { HOST_PROTOCOL_VERSION, PANE_SHUTDOWN_CODE, SHUTDOWN_CODE, type LogEvent } from "../src/host/protocol.ts";
import { racer } from "./racer.ts";
import { backdateClaim, dropClaim, seedClaim } from "./lock-registry.ts";
import { FakeClock, FakeRex } from "./fake-rex.ts";
import { renderTranscript, statusOsc, type HeaderInfo } from "../src/host/render.ts";
import { closeSettledPane, followUp, result, takeLock, wait as waitJob, type Ctx } from "../src/jobs.ts";
import { takeLockSync, tryTakeLockSync } from "../src/host/locks.ts";
import {
  isUnknownDelivery, recordedSocketIdentity, removeLiveFiles, socketIdentity, UnknownDelivery, writeHostToken,
} from "../src/host/control.ts";
import { Store, type Job } from "../src/store.ts";
import type { OpenPane, Rex } from "../src/rex.ts";
import { HostTransport } from "../src/transports/host.ts";
import { resolveWorker } from "../src/workers.ts";
import { deterministicContinuationId, TRANSIENT_NUDGE, USAGE_LIMIT_NUDGE } from "../src/host/retry.ts";

const commandRequest = {
  nativeId: "command", method: "fake/command", kind: "command",
  blocking: true, title: "Run command", command: "pwd",
};
const transportFailure = { class: "usage_limit", code: "fake-limit", message: "out of turns", retryable: true };

const ptyBridge = `
import errno, fcntl, os, pty, select, struct, subprocess, sys, termios
master, slave = pty.openpty()
cols = int(os.environ.pop("REX_PACK_TEST_PTY_COLS", "0"))
if cols > 0:
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, cols, 0, 0))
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
  terminal?: boolean; nested?: boolean; cols?: number; env?: Record<string, string>; label?: string; branch?: string | null;
  retry?: { usageLimits: boolean; afterInterruption: boolean };
  /** The job a continuation's parent lock belongs to (the row's parent_job_id). */
  parentJobId?: string;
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
    id, job_dir: jobDir, workdir, label: options.label ?? id, provider: "codex", parent_block: "parent", block_id: null,
    model: "cli-default", status: "launching", detail: null, created_at: new Date().toISOString(), sent_at: null,
    finished_at: null, transport: "host", turn: null, command_id: null, event_seq: 0, failure: null,
    origin_dir: null, branch: options.branch ?? null, base_commit: null,
    ...(options.parentJobId ? { parent_job_id: options.parentJobId } : {}),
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
          ...(options.cols ? { REX_PACK_TEST_PTY_COLS: String(options.cols) } : {}),
          ...(options.env ?? {}),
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
    lookup: async () => (listed ? "open" : "gone"),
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
    const worker = { ...resolveWorker("codex", {}), command: process.execPath, ...(options.retry ? { retry: options.retry } : {}) };
    return transport.launch(job, {
      worker, trust, trustHooks, timeoutMs, anchor: "parent", split: "right",
      opened: (block) => { job.block_id = block; },
    });
  }
  async function send(text = "write", commandId: string = randomUUID()): Promise<Job> {
    const { turn, sentAt } = await transport.send(job, text, commandId);
    return { ...job, turn, status: "running", command_id: commandId, sent_at: new Date(sentAt).toISOString() };
  }
  // The typed receipt, unchanged, so tests assert what the host answered and not a rebuilt row.
  function steer(text: string, commandId: string = randomUUID()) {
    return transport.send(job, text, commandId, { steer: true });
  }
  // Every steer the fake provider was asked for, one text per line. Tests use it as a barrier.
  function steers(): string[] {
    return existsSync(`${scriptPath}.steers`) ? readFileSync(`${scriptPath}.steers`, "utf8").split("\n").filter(Boolean) : [];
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
    job, launch, send, steer, steers, events, wait, report, killHost, rpc, rex, pane, transport, jobDir, hostDir, root, screen: () => screen,
    endInput: () => child?.stdin.end(),
    exitCode: () => child?.exitCode ?? null,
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
  // A CLI command holds the pane lock: keyboard input is refused, not queued behind it.
  const lock = paneLockDirectory(join(f.root, "state"), f.job.id);
  const cli = await takeLock(lock);
  await f.rex.type(f.pane, "follow-up while closing\n");
  await until(() => f.screen().includes("The worker pane is busy") ? true : undefined);
  assert.equal(f.events().filter((event) => event.type === "turn.accepted").length, 1);
  assert.equal(cli.held(), true, "the refused keyboard send left the CLI's claim alone");
  cli();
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
    configHome: bad.root, configDirEnv: bad.root, cliDecisions: false,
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
  await assert.rejects(f.transport.respond(row, request.id, { kind: "approve" }, request.seq), /answer it in the worker pane/);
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
  const decline = {
    ...first, nativeId: "decline", title: "Decline settings",
    questions: [{ id: "q4", text: "Decline first?", secret: false }, { id: "q5", text: "Decline second?", secret: true }],
  };
  const terminal = spawnSync("python3", ["-c", "import pty"]).status === 0;
  if (!terminal) t.diagnostic("Python 3 PTY unavailable, using pipe input");
  const f = fixture(t, { turns: [{ requests: [first, single, commandRequest, decline], report: "{decisions}" }] }, { terminal });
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
  await until(() => f.screen().includes("Decline first?") ? true : undefined);
  await f.rex.type(f.pane, "n\n");
  await until(() => f.screen().includes("Decline second?") ? true : undefined);
  await f.rex.type(f.pane, "/decline\n");
  assert.equal((await f.wait(row)).status, "done");
  assert.equal(f.report(1), "answer,answer,deny,deny");
  const declined = f.events().find((event) => event.type === "request.opened" && event.request.title === "Decline settings");
  assert(declined?.type === "request.opened");
  assert(f.events().some((event) => event.type === "request.resolved" && event.id === declined.request.id
    && event.by === "pane" && event.outcome === "deny"));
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

test("a host removes its socket and token when it exits, and keeps its log and reports", async (t) => {
  for (const shortPath of [true, false]) {
    const f = fixture(t, { child: "normal", turns: [{ report: "kept" }] }, { shortPath });
    assert.equal((await f.launch()).ok, true, f.screen());
    const started = f.events().find((event) => event.type === "host.started");
    const socket = started?.socketPath ?? join(f.hostDir, "host.sock");
    assert(existsSync(socket) && existsSync(join(f.hostDir, "token")));
    assert.equal((await f.wait(await f.send())).status, "done");
    await f.rex.type(f.pane, "/exit\n");
    await until(async () => (await f.rex.alive(f.pane)) ? undefined : true);
    assert.equal(existsSync(socket), false, `socket ${socket} left behind`);
    assert.equal(existsSync(join(f.hostDir, "token")), false);
    assert(existsSync(join(f.hostDir, "events.jsonl")) && existsSync(join(f.hostDir, "spec.json")));
    assert.equal(f.report(1), "kept");
  }
});

test("a host that fails to bind removes its token and leaves another listener's socket", async (t) => {
  const root = realpathSync(mkdtempSync("/tmp/t3-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const failure of ["socket in use"] as const) {
    const state = join(root, failure.replace(" ", "-"), "state");
    const id = `test-${randomUUID().slice(0, 8)}`;
    const hostDir = hostDirectory(state, id);
    const jobDir = join(state, "jobs", id);
    const workdir = join(root, failure.replace(" ", "-"), "work");
    for (const dir of [hostDir, jobDir, workdir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(hostDir, "token"), "a".repeat(64) + "\n", { mode: 0o600 });
    const socket = socketFor(hostDir, id);
    const other = createServer();
    t.after(() => new Promise<void>((done) => other.close(() => done())));
    if (failure === "socket in use") {
      other.listen(socket);
      await once(other, "listening");
    }
    const specPath = join(hostDir, "spec.json");
    writeFileSync(specPath, JSON.stringify({
      version: 1, jobId: id, stateDir: state, hostDir, jobDir, workdir, provider: "codex", command: process.execPath,
      model: null, effort: null, trust: { folder: true, hooks: true, reason: "" },
      configHome: root, configDirEnv: root, cliDecisions: false,
    }));
    // The fake provider keeps Codex's extra /tmp roots out of the state check.
    const fake = join(root, "fake.json");
    writeFileSync(fake, "{}");
    const child = spawn(process.execPath, ["--experimental-strip-types", "src/host/main.ts", "--spec", specPath, "--fake", fake]);
    child.stdin.end();
    let error = "";
    child.stderr.on("data", (data: Buffer) => { error += data.toString(); });
    const [code] = await once(child, "close");
    assert.equal(code, 1, error);
    assert.match(error, /EADDRINUSE/);
    assert.equal(existsSync(join(hostDir, "token")), false, `${failure}: token left behind`);
    assert(statSync(socket).isSocket(), "another listener's socket was removed");
  }
});

test("a second start of a running job fails and leaves the first host's token and socket", async (t) => {
  const f = fixture(t, { turns: [{ report: "first" }] }, { shortPath: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  const child = spawn(process.execPath, [
    "--experimental-strip-types", "src/host/main.ts", "--spec", join(f.hostDir, "spec.json"), "--fake", join(f.root, "fake.json"),
  ]);
  child.stdin.end();
  let error = "";
  child.stderr.on("data", (data: Buffer) => { error += data.toString(); });
  const [code] = await once(child, "close");
  assert.equal(code, 1);
  assert.match(error, /EEXIST/);
  assert(existsSync(join(f.hostDir, "token")), "second start removed the first host's token");
  assert(existsSync(join(f.hostDir, "host.sock")), "second start removed the first host's socket");
  assert.deepEqual(await f.rpc({ op: "hello" }), { ok: true, value: { ready: true } });
  assert.equal((await f.wait(await f.send())).status, "done");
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
  await assert.rejects(f.transport.respond(first, a.id, { kind: "approve" }, a.seq), /already resolved by cli/);
  assert.equal((await f.wait(first)).status, "done");
  const second = await f.send();
  const b = await until(() => f.events().find((event) => event.type === "request.opened" && event.request.turn === 2));
  assert(b.type === "request.opened");
  const result = await Promise.allSettled([
    sleep(100).then(() => f.transport.respond(second, b.request.id, { kind: "deny" }, b.request.seq)),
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
  await f.transport.respond(third, c.request.id, { kind: "answer", answers: { q: "private-fixture-answer" } }, c.request.seq);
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
  // With resume after interruption off, a provider death keeps the old Enter-to-close pane.
  const f = fixture(t, { turns: [{ delayMs: 10, ending: "exited" }] }, { retry: { usageLimits: true, afterInterruption: false } });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  const result = await f.wait(row);
  assert.equal(result.status, "exited");
  assert.equal(result.interruptionReason, "provider_exited");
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

test("with resume after interruption on, a provider exit ends the turn interrupted and the host releases itself (B11)", async (t) => {
  const f = fixture(t, { turns: [{ delayMs: 10, ending: "exited" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  const result = await f.wait(row);
  assert.deepEqual([result.status, result.interruptionReason, result.failure?.class], ["exited", "provider_exited", "transport"]);
  // Nobody has to press Enter: the host exits by itself and gives up its lease for a resume.
  const deadline = Date.now() + 5000;
  while (await f.rex.alive(f.pane)) {
    assert(Date.now() < deadline, f.screen());
    await sleep(10);
  }
  assert.doesNotMatch(f.screen(), /Press Enter to close/);
  const ended = f.events().find((event) => event.type === "turn.ended");
  assert(ended?.type === "turn.ended");
  assert.deepEqual([ended.status, ended.interruptionReason], ["interrupted", "provider_exited"]);
  assert.equal(existsSync(join(f.hostDir, "token")), false);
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

const hasPty = () => spawnSync("python3", ["-c", "import pty, fcntl, struct, termios"]).status === 0;

test("gitBranch, HostSpec header metadata, and statusOsc under NO_COLOR and non-TTY", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-gitbranch-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const nonGit = join(root, "plain");
  const repo = join(root, "repo");
  mkdirSync(nonGit);
  mkdirSync(repo);
  assert.equal(gitBranch(nonGit), null);

  const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  assert.equal(git("init", "-q", "-b", "feat/reskin").status, 0);
  assert.equal(git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "init", "--allow-empty").status, 0);
  assert.equal(gitBranch(repo), "feat/reskin");
  assert.equal(git("checkout", "-q", "--detach", "HEAD").status, 0);
  const detached = gitBranch(repo);
  assert(detached !== null && /^[0-9a-f]{7,}$/.test(detached), String(detached));

  const f = fixture(t, { turns: [{ report: "ok" }] }, {
    label: "reskin-label",
    branch: "feat/reskin",
    env: { NO_COLOR: "1", LC_ALL: "C" },
  });
  assert.equal((await f.launch()).ok, true, f.screen());
  const spec = JSON.parse(readFileSync(join(f.hostDir, "spec.json"), "utf8"));
  assert.equal(spec.worker, "codex");
  assert.equal(spec.label, "reskin-label");
  assert.equal(spec.branch, "feat/reskin");

  const row = await f.send();
  assert.equal((await f.wait(row)).status, "done");
  const screen = f.screen();
  assert(screen.includes("codex"), screen);
  assert(screen.includes("(reskin-label)"), screen);
  assert(screen.includes("feat/reskin"), screen);
  assert(screen.includes("7501;state=idle:app=rex-pack"), screen);
  assert(screen.includes("7501;state=done:app=rex-pack"), screen);
  assert(!/\x1b\[[0-9;]*m/.test(screen), "NO_COLOR must suppress SGR escapes");
});

test("delayed startup shows the starting live footer and clears it on session.ready", async (t) => {
  if (!hasPty()) { t.skip("Python 3 PTY unavailable"); return; }
  const f = fixture(t, { openDelayMs: 300 }, { terminal: true, cols: 80, env: { LC_ALL: "en_US.UTF-8" } });
  const launching = f.launch();
  await until(() => f.screen().includes("starting codex") ? true : undefined);
  assert.equal((await launching).ok, true, f.screen());

  const screen = f.screen();
  const startIdx = screen.indexOf("starting codex");
  const headerIdx = screen.indexOf("╭");
  assert(startIdx !== -1 && headerIdx > startIdx, screen);
  assert(screen.slice(startIdx, headerIdx).includes("\r\x1b[2K"), "starting footer must be erased before header card");
  assert(screen.includes("fake-model"), screen);
});

test("header card, finish card, single action line per tool across two turns, and finish card before Press Enter", async (t) => {
  const terminal = hasPty();
  const f = fixture(t, {
    turns: [
      {
        tools: [
          { id: "t1", status: "started", title: "Read", kind: "read", summary: "src/a.ts", paths: ["src/a.ts"] },
          { id: "t1", status: "completed", title: "Read", kind: "read", summary: "src/a.ts", paths: ["src/a.ts"], durationMs: 200 },
          { id: "t2", status: "started", title: "Edit", kind: "edit", summary: "src/b.ts", paths: ["src/b.ts"] },
          { id: "t2", status: "completed", title: "Edit", kind: "edit", summary: "src/b.ts", paths: ["src/b.ts"], lines: { added: 7, removed: 2 }, durationMs: 300 },
          { id: "t3", status: "started", title: "npm test", kind: "test", summary: "npm test" },
          { id: "t3", status: "completed", title: "npm test", kind: "test", summary: "npm test", exitCode: 0, tests: { passed: 4, failed: 0, total: 4 }, durationMs: 500 },
        ],
        report: "turn-1",
      },
      {
        delayMs: 300,
        report: "turn-2",
      },
    ],
  }, { terminal, ...(terminal ? { cols: 80 } : {}), env: { LC_ALL: "en_US.UTF-8" } });

  assert.equal((await f.launch()).ok, true, f.screen());
  const first = await f.send("first");
  assert.equal((await f.wait(first)).status, "done");
  await until(() => f.screen().includes(statusOsc("done")) ? true : undefined);

  const turn1Screen = f.screen();
  assert(turn1Screen.includes("Turn 1"), turn1Screen);
  assert(turn1Screen.includes("Read src/a.ts"), turn1Screen);
  assert(turn1Screen.includes("Edited src/b.ts"), turn1Screen);
  assert(turn1Screen.includes("+7"), turn1Screen);
  assert(turn1Screen.includes("Ran tests · npm test · 4 passed"), turn1Screen);
  assert(turn1Screen.includes("Done"), turn1Screen);
  assert(turn1Screen.includes("report saved"), turn1Screen);
  assert(!turn1Screen.includes("[started]"), turn1Screen);
  assert(!turn1Screen.includes("[completed]"), turn1Screen);

  const beforeTurn2 = f.screen().length;
  const second = await f.send("second");
  if (terminal) {
    await until(() => f.screen().slice(beforeTurn2).includes("working") ? true : undefined);
  }
  assert.equal((await f.wait(second)).status, "done");
  await until(() => f.screen().slice(beforeTurn2).includes(statusOsc("done")) ? true : undefined);
  const turn2Screen = f.screen().slice(beforeTurn2);
  assert(turn2Screen.includes("Turn 2"), turn2Screen);
  assert(turn2Screen.includes("Done"), turn2Screen);
  assert(!turn2Screen.includes("Ran tests"), "turn 2 must clear turn 1 lastActionLabel");

  // Finish card must appear before Press Enter to close on crash exit.
  const crashed = fixture(t, { turns: [{ delayMs: 10, ending: "exited" }] }, { retry: { usageLimits: true, afterInterruption: false } });
  assert.equal((await crashed.launch()).ok, true, crashed.screen());
  const row = await crashed.send();
  const crashedOutcome = await crashed.wait(row);
  assert.equal(crashedOutcome.status, "exited");
  assert.equal(crashedOutcome.interruptionReason, "provider_exited");
  await until(() => crashed.screen().includes("Press Enter to close") ? true : undefined);
  const crashScreen = crashed.screen();
  // A provider death interrupts the turn (it may be resumed), so the card says so.
  const finishIdx = crashScreen.indexOf("INTERRUPTED");
  const exitIdx = crashScreen.indexOf("Provider exited");
  const enterIdx = crashScreen.indexOf("Press Enter to close");
  assert(finishIdx !== -1 && exitIdx !== -1 && enterIdx !== -1, crashScreen);
  assert(finishIdx < exitIdx && exitIdx < enterIdx, "finish card must show before Press Enter to close");
});

test("sequential request ownership, empty vs stepped questions, nonblocking question, and policy-only resolution", async (t) => {
  const emptyQ = {
    nativeId: "empty-q", method: "item/tool/requestUserInput", kind: "question",
    blocking: true, title: "Empty question request", questions: [],
  };
  const steppedQ = {
    nativeId: "stepped-q", method: "item/tool/requestUserInput", kind: "question",
    blocking: true, title: "Stepped question request",
    questions: [{ id: "q1", text: "Pick one?", secret: false }],
  };
  const nonblockQ = {
    nativeId: "nb-q", method: "item/tool/requestUserInput", kind: "question",
    blocking: false, title: "Optional nonblocking",
    questions: [{ id: "q2", text: "Optional?", secret: false }],
  };
  const f = fixture(t, {
    turns: [{
      requests: [emptyQ, steppedQ, nonblockQ],
      policyDecisions: [{ outcome: "approve", method: "item/commandExecution/requestApproval", nativeId: "pol-1" }],
      report: "{decisions}",
    }],
  });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();

  await until(() => f.screen().includes("Empty question request") ? true : undefined);
  assert(!f.screen().includes("Stepped question request"), "second request must not appear before first settles");
  assert(f.screen().includes("n [reason] to decline"), f.screen());
  assert(!f.screen().includes("y to approve"), f.screen());
  assert(!f.screen().includes("/decline"), f.screen());

  const beforeStepped = f.screen().length;
  await f.rex.type(f.pane, "n cannot answer\n");
  await until(() => f.screen().slice(beforeStepped).includes("Pick one?") ? true : undefined);
  const steppedSlice = f.screen().slice(beforeStepped);
  assert(steppedSlice.includes("Stepped question request"), steppedSlice);
  assert(steppedSlice.includes("/decline"), steppedSlice);
  assert(!steppedSlice.includes("n [reason] to decline"), steppedSlice);
  assert(!steppedSlice.includes("y to approve"), steppedSlice);

  await f.rex.type(f.pane, "option-a\n");
  await until(() => f.screen().includes("Optional?") ? true : undefined);
  assert.equal((await f.wait(row, 0)).status, "running");
  const states = [...f.screen().matchAll(/7501;state=(\w+):app=rex-pack/g)].map((m) => m[1]);
  assert.equal(states.at(-1), "working");

  await f.rex.type(f.pane, "optional-ok\n");
  assert.equal((await f.wait(row)).status, "done");
  assert.equal(f.report(1), "deny,answer,answer");

  const policyEvent = f.events().find((e) => e.type === "request.resolved" && e.by === "policy");
  assert(policyEvent?.type === "request.resolved");
  assert(!f.screen().includes(`${policyEvent.id} approve (policy)`), "policy-only resolution must not print on pane");
});

test("interruption after text.delta produces permanent narration identical to renderTranscript replay", async (t) => {
  const f = fixture(t, {
    turns: [{ deltas: ["streaming partial delta that must never commit"], ending: "hold" }],
  }, { env: { LC_ALL: "en_US.UTF-8", NO_COLOR: "1", TZ: "UTC", HOME: homedir() } });

  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  await until(() => f.events().some((e) => e.type === "turn.started") ? true : undefined);
  await sleep(80);
  await f.rpc({ op: "interrupt" });
  assert.equal((await f.wait(row)).status, "error");

  const cleanScreen = f.screen().replace(/\x1b\]7501;[^\x1b]*\x1b\\/g, "");
  assert(!cleanScreen.includes("streaming partial delta"), cleanScreen);
  const header: HeaderInfo = {
    worker: "codex",
    provider: "codex",
    model: null,
    effort: null,
    approvals: "auto",
    workdir: f.job.workdir,
    branch: null,
  };
  const expected = renderTranscript(header, f.events(), {
    width: 80,
    color: false,
    utf8: true,
    workdir: f.job.workdir,
    home: homedir(),
    timeZone: "UTC",
  });
  assert.equal(cleanScreen, expected);
});

test("PTY: Enter on an empty line pauses and clears the live footer before readline advances", async (t) => {
  if (!hasPty()) { t.skip("Python 3 PTY unavailable"); return; }
  const f = fixture(t, { turns: [{ ending: "hold" }] }, {
    terminal: true,
    cols: 80,
    env: { LC_ALL: "en_US.UTF-8" },
  });
  assert.equal((await f.launch()).ok, true, f.screen());
  await f.send();
  await until(() => f.screen().includes("working") ? true : undefined);

  const offset = f.screen().length;
  await f.rex.type(f.pane, "\r");
  await until(() => f.screen().slice(offset).includes("A turn is running. Ctrl-C interrupts.") ? true : undefined);

  const afterEnter = f.screen().slice(offset);
  const eraseIdx = afterEnter.indexOf("\r\x1b[2K");
  const newlineIdx = afterEnter.indexOf("\n");
  const msgIdx = afterEnter.indexOf("A turn is running");
  assert(eraseIdx !== -1, `expected live footer erase on Enter: ${JSON.stringify(afterEnter)}`);
  assert(newlineIdx !== -1 && eraseIdx < newlineIdx, `expected erase before readline newline: ${JSON.stringify(afterEnter)}`);
  assert(eraseIdx < msgIdx, `expected erase before message: ${JSON.stringify(afterEnter)}`);
});

test("PTY: 45-char wrapped answer at 20 cols buffers tool completion and spinner ticks without cursor-up erasure", async (t) => {
  if (!hasPty()) { t.skip("Python 3 PTY unavailable"); return; }
  const f = fixture(t, {
    turns: [{
      requests: [{
        nativeId: "wrap-q", method: "item/tool/requestUserInput", kind: "question",
        blocking: true, title: "Long answer",
        questions: [{ id: "q1", text: "Enter value:", secret: false }],
      }],
      tools: [
        { id: "bg-1", status: "started", title: "Edit", kind: "edit", summary: "src/buffered.ts", paths: ["src/buffered.ts"], delayMs: 20 },
        { id: "bg-1", status: "completed", title: "Edit", kind: "edit", summary: "src/buffered.ts", paths: ["src/buffered.ts"], delayMs: 300 },
      ],
      report: "{answers}",
    }],
  }, { terminal: true, cols: 20, env: { LC_ALL: "en_US.UTF-8" } });

  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  await until(() => f.screen().includes("Enter value:") ? true : undefined);
  await sleep(40);

  const beforeTyping = f.screen().length;
  // 45 chars wraps across 3 rows at 20 cols (45 % 20 === 5); moving left 3 stays on row 3.
  await f.rex.type(f.pane, "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHI");
  await f.rex.type(f.pane, "\x1b[D\x1b[D\x1b[D");

  await until(() => f.events().some((e) => e.type === "tool" && e.id === "bg-1" && e.status === "completed") ? true : undefined);
  await sleep(150);

  const duringEdit = f.screen().slice(beforeTyping);
  assert(!duringEdit.includes("\x1b[1A"), `must not emit cursor-up during editing: ${JSON.stringify(duringEdit)}`);
  assert(!duringEdit.includes("\x1b[2K"), `must not erase rows during editing: ${JSON.stringify(duringEdit)}`);
  assert(!duringEdit.includes("Edited"), `tool completion must be buffered while editing: ${JSON.stringify(duringEdit)}`);
  assert(!duringEdit.includes("working"), `live footer must not redraw while editing: ${JSON.stringify(duringEdit)}`);

  await f.rex.type(f.pane, "Z\r");
  assert.equal((await f.wait(row)).status, "done");
  assert.equal(f.report(1), JSON.stringify({ q1: "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFZGHI" }));
  assert(f.screen().slice(beforeTyping).includes("Edited"), "buffered tool completion must flush after submit");
});

test("PTY: public-to-secret withdrawal race buffers next secret prompt until bound line settles via submit or Ctrl+C", async (t) => {
  if (!hasPty()) { t.skip("Python 3 PTY unavailable"); return; }
  for (const settleBy of ["submit", "ctrl-c"] as const) {
    const secret = `ultra-secret-race-${settleBy}-999`;
    const f = fixture(t, {
      turns: [{
        ignoreInterrupt: settleBy === "ctrl-c",
        requests: [
          { nativeId: "pub", method: "fake/command", kind: "command", blocking: true, title: "Public approval", command: "ls", withdrawMs: 400 },
          { nativeId: "sec", method: "item/tool/requestUserInput", kind: "question", blocking: true, title: "Secret prompt", questions: [{ id: "s1", text: "Enter secret token:", secret: true }] },
        ],
        report: "{decisions}",
      }],
    }, { terminal: true, cols: 80, env: { LC_ALL: "en_US.UTF-8" } });

    assert.equal((await f.launch()).ok, true, f.screen());
    const row = await f.send();
    await until(() => f.screen().includes("y to approve") ? true : undefined);

    // Begin typing on the public request (bound with secret: false).
    await f.rex.type(f.pane, "partial-public");
    await until(() => f.events().some((e) => e.type === "request.resolved" && e.outcome === "withdrawn") ? true : undefined);
    await sleep(50);

    // Next secret prompt and withdrawal line must stay buffered until the bound public line settles.
    assert(!f.screen().includes("Enter secret token:"), `secret prompt printed early (${settleBy})`);
    assert(!f.screen().includes("Input is hidden."), `secret hint printed early (${settleBy})`);
    assert(!f.screen().includes("withdrawn (provider)"), `withdrawal printed during active input (${settleBy})`);

    await f.rex.type(f.pane, settleBy === "submit" ? "\r" : "\x03");
    await until(() => f.screen().includes("Enter secret token:") && f.screen().includes("Input is hidden.") ? true : undefined);
    assert(f.screen().includes("withdrawn (provider)"), f.screen());

    await f.rex.type(f.pane, `${secret}\r`);
    assert.equal((await f.wait(row)).status, "done");
    assert.equal(f.report(1), "cancel,answer");
    assert(!f.screen().includes(secret), `secret leaked to pane (${settleBy})`);
    assert(!readFileSync(join(f.hostDir, "events.jsonl"), "utf8").includes(secret), `secret leaked to events (${settleBy})`);
    assert(!readFileSync(join(f.jobDir, "screen.txt"), "utf8").includes(secret), `secret leaked to screen.txt (${settleBy})`);
  }
});

test("PTY: tool-argument sentinels stay absent from pane output and screen.txt outside explicit approval cards", async (t) => {
  const terminal = hasPty();
  const sentinelEnriched = "PRIVATE_MARKER_ENRICHED";
  const sentinelLegacy = "PRIVATE_MARKER_LEGACY";
  const approvalCmd = "echo EXPLICIT_APPROVAL_CMD";
  const f = fixture(t, {
    turns: [{
      tools: [
        { id: "s1", status: "started", title: `npm test -- --token ${sentinelEnriched}`, kind: "test", summary: "npm test" },
        { id: "s1", status: "completed", title: `npm test -- --token ${sentinelEnriched}`, kind: "test", summary: "npm test", exitCode: 0 },
        { id: "s2", status: "started", title: `npm test -- --token ${sentinelLegacy}` },
        { id: "s2", status: "completed", title: `npm test -- --token ${sentinelLegacy}` },
      ],
      requests: [{
        nativeId: "ap1", method: "fake/command", kind: "command", blocking: true,
        title: "Approve explicit command", command: approvalCmd,
      }],
      report: "ok",
    }],
  }, { terminal, ...(terminal ? { cols: 80 } : {}), env: { LC_ALL: "en_US.UTF-8" } });

  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  await until(() => f.screen().includes(approvalCmd) ? true : undefined);
  await f.rex.type(f.pane, terminal ? "y\r" : "y\n");
  assert.equal((await f.wait(row)).status, "done");

  const screen = f.screen();
  const savedScreen = readFileSync(join(f.jobDir, "screen.txt"), "utf8");
  assert(screen.includes("Ran tests"), screen);
  assert(screen.includes("Ran tool"), screen);
  assert(screen.includes(approvalCmd), screen);
  assert(!screen.includes(sentinelEnriched), screen);
  assert(!screen.includes(sentinelLegacy), screen);
  assert(!savedScreen.includes(sentinelEnriched), savedScreen);
  assert(!savedScreen.includes(sentinelLegacy), savedScreen);

  const cliTranscript = f.transport.transcript(f.job);
  assert(cliTranscript.includes(sentinelEnriched), cliTranscript);
  assert(cliTranscript.includes(sentinelLegacy), cliTranscript);
});

test("PTY: empty-line arrow or deleting the last character releases the binding for pending approvals and live footer", async (t) => {
  if (!hasPty()) { t.skip("Python 3 PTY unavailable"); return; }
  const f = fixture(t, {
    turns: [
      { requests: [commandRequest], report: "{decisions}" },
      { requests: [commandRequest], report: "{decisions}" },
      { ending: "hold" },
    ],
  }, { terminal: true, cols: 80, env: { LC_ALL: "en_US.UTF-8" } });

  assert.equal((await f.launch()).ok, true, f.screen());
  await until(() => f.screen().includes("fake-model") ? true : undefined);

  // Left arrow on an empty line must not leave a stale binding that hides the next approval.
  const beforeArrow = f.screen().length;
  await f.rex.type(f.pane, "\x1b[D");
  await sleep(80);
  const first = await f.send("first");
  await until(() => f.screen().slice(beforeArrow).includes("y to approve") ? true : undefined);
  await f.rex.type(f.pane, "y\r");
  assert.equal((await f.wait(first)).status, "done");
  assert.equal(f.report(1), "approve");

  // Typing a character defers an incoming approval; deleting back to empty must release it immediately.
  const beforeType = f.screen().length;
  await f.rex.type(f.pane, "z");
  await until(() => f.screen().slice(beforeType).includes("z") ? true : undefined);
  const second = await f.send("second");
  await until(() => f.events().some((e) => e.type === "request.opened" && e.request.turn === 2) ? true : undefined);
  await sleep(60);
  assert(!f.screen().slice(beforeType).includes("y to approve"), "approval must wait while input buffer is non-empty");
  await f.rex.type(f.pane, "\x7f");
  await until(() => f.screen().slice(beforeType).includes("y to approve") ? true : undefined);
  await f.rex.type(f.pane, "y\r");
  assert.equal((await f.wait(second)).status, "done");
  assert.equal(f.report(2), "approve");

  // During an active turn, typing then deleting back to empty must resume the live footer.
  const beforeTurn3 = f.screen().length;
  const third = await f.send("third");
  await until(() => f.screen().slice(beforeTurn3).includes("working") ? true : undefined);
  const beforeDraft = f.screen().length;
  await f.rex.type(f.pane, "z");
  await until(() => f.screen().slice(beforeDraft).includes("z") ? true : undefined);
  const beforeBackspace = f.screen().length;
  await f.rex.type(f.pane, "\x7f");
  await until(() => f.screen().slice(beforeBackspace).includes("working") ? true : undefined);
  assert.equal(await f.transport.stop(third), "closed");
});

test("PTY: provider crash during a wrapped edit discards the edit under its echo mode, prevents Backspace erasure, and closes on one Enter", async (t) => {
  if (!hasPty()) { t.skip("Python 3 PTY unavailable"); return; }
  for (const secret of [false, true]) {
    const draft = secret
      ? "secret-wrap-draft-0123456789ABCDEFGHIJKLMNOPQ"
      : "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHI";
    const f = fixture(t, {
      child: "normal",
      turns: [{
        requests: [{
          nativeId: `wrap-crash-${secret ? "secret" : "public"}`,
          method: "item/tool/requestUserInput",
          kind: "question",
          blocking: true,
          title: "Long answer",
          questions: [{ id: "q1", text: "Enter value:", secret }],
        }],
        ending: "hold",
      }],
    }, { terminal: true, cols: 20, env: { LC_ALL: "en_US.UTF-8" }, retry: { usageLimits: true, afterInterruption: false } });

    assert.equal((await f.launch()).ok, true, f.screen());
    const group = f.events().find((event) => event.type === "provider.spawned");
    assert(group);

    const row = await f.send();
    await until(() => f.screen().includes("Enter value:") ? true : undefined);
    if (secret) await until(() => f.screen().includes("Input is hidden.") ? true : undefined);

    const beforeTyping = f.screen().length;
    await f.rex.type(f.pane, draft);
    if (secret) {
      await sleep(80);
    } else {
      await until(() => f.screen().slice(beforeTyping).includes("EFGHI") ? true : undefined);
    }
    await f.rex.type(f.pane, "\x1b[D\x1b[D\x1b[D");
    await sleep(40);

    const beforeCrash = f.screen().length;
    process.kill(group.pid, "SIGKILL");
    // The job was already blocked on the question, so wait returns at once until the crash settles.
    const settled = await until(async () => {
      const job = await f.wait(row, 200);
      return job.status === "blocked" ? undefined : job;
    });
    assert.equal(settled.status, "exited");
    assert.equal(settled.interruptionReason, "provider_exited");
    await until(() => f.screen().slice(beforeCrash).includes("Press Enter to close.") ? true : undefined);

    const crashSlice = f.screen().slice(beforeCrash);
    const failedIdx = crashSlice.indexOf("Interrupted");
    const exitIdx = crashSlice.indexOf("Provider exited");
    const enterIdx = crashSlice.indexOf("Press Enter to close.");
    assert(failedIdx !== -1 && exitIdx !== -1 && enterIdx !== -1, crashSlice);
    assert(failedIdx < exitIdx && exitIdx < enterIdx, `finish card must precede exit notice: ${crashSlice}`);

    // Backspace after the exit notice must not emit cursor-up or erase-down into the finish card.
    const afterNotice = f.screen().length;
    await f.rex.type(f.pane, "\x7f");
    await sleep(80);
    const afterBackspace = f.screen().slice(afterNotice);
    assert(!/\x1b\[\d*A/.test(afterBackspace), `Backspace moved cursor up (${secret}): ${JSON.stringify(afterBackspace)}`);
    assert(!/\x1b\[[02]?J/.test(afterBackspace), `Backspace erased screen (${secret}): ${JSON.stringify(afterBackspace)}`);

    // A single Enter must close the host immediately instead of submitting the stale line.
    await f.rex.type(f.pane, "\r");
    await until(async () => (await f.rex.alive(f.pane)) ? undefined : true);

    if (secret) {
      assert(!f.screen().includes("secret-wrap-draft"), "secret draft leaked to pane");
      assert(!readFileSync(join(f.hostDir, "events.jsonl"), "utf8").includes("secret-wrap-draft"), "secret draft leaked to events");
      assert(!readFileSync(join(f.jobDir, "screen.txt"), "utf8").includes("secret-wrap-draft"), "secret draft leaked to screen.txt");
    }
  }
});

test("PTY: clearing a withdrawn secret edit discards undo and yank history before public echo resumes", async (t) => {
  if (!hasPty()) { t.skip("Python 3 PTY unavailable"); return; }
  for (const restore of ["undo", "yank"] as const) {
    const secret = `withdrawn-secret-${restore}-marker-98765`;
    const f = fixture(t, {
      turns: [{
        requests: [
          {
            nativeId: "sec-withdraw",
            method: "item/tool/requestUserInput",
            kind: "question",
            blocking: true,
            title: "Secret prompt",
            questions: [{ id: "s1", text: "Enter secret token:", secret: true }],
            withdrawMs: 500,
          },
          {
            nativeId: "pub-after",
            method: "item/tool/requestUserInput",
            kind: "question",
            blocking: true,
            title: "Public follow-up",
            questions: [{ id: "p1", text: "Enter public note:", secret: false }],
          },
        ],
        report: "{answers}",
      }],
    }, { terminal: true, cols: 80, env: { LC_ALL: "en_US.UTF-8" } });

    assert.equal((await f.launch()).ok, true, f.screen());
    const row = await f.send();
    await until(() => f.screen().includes("Enter secret token:") && f.screen().includes("Input is hidden.") ? true : undefined);

    // Enter a secret under hidden echo, then wait for the provider to withdraw the secret prompt.
    await f.rex.type(f.pane, secret);
    await until(() => f.events().some((e) => e.type === "request.resolved" && e.outcome === "withdrawn") ? true : undefined);
    await sleep(50);
    assert(!f.screen().includes("Enter public note:"), `public prompt printed before secret edit cleared (${restore})`);

    // Clear the withdrawn secret line with Ctrl-U; empty-line release must discard secret editor history.
    await f.rex.type(f.pane, "\x15");
    await until(() => f.screen().includes("Enter public note:") ? true : undefined);

    // Attempt undo (Ctrl-_) or yank (Ctrl-Y) under public echo, then submit a public answer.
    await f.rex.type(f.pane, restore === "undo" ? "\x1f" : "\x19");
    await sleep(60);
    await f.rex.type(f.pane, "public-ok\r");
    assert.equal((await f.wait(row)).status, "done");
    assert.equal(f.report(1), `cancel,${JSON.stringify({ p1: "public-ok" })}`);

    const screen = f.screen();
    const savedScreen = readFileSync(join(f.jobDir, "screen.txt"), "utf8");
    const eventsRaw = readFileSync(join(f.hostDir, "events.jsonl"), "utf8");
    assert(!screen.includes(secret), `secret leaked to pane after ${restore}`);
    assert(!savedScreen.includes(secret), `secret leaked to screen.txt after ${restore}`);
    assert(!eventsRaw.includes(secret), `secret leaked to events.jsonl after ${restore}`);
  }
});

test("live host uses one separator rule for trailing-newline narration, notices, elicitation, and queued output", async (t) => {
  const root = realpathSync(mkdtempSync("/tmp/t2-"));
  const state = join(root, "state");
  const id = `r14-${randomUUID()}`;
  const jobDir = join(state, "jobs", id);
  const workdir = join(root, "work");
  const hostDir = hostDirectory(state, id);
  mkdirSync(workdir, { recursive: true });
  mkdirSync(jobDir, { recursive: true });
  mkdirSync(hostDir, { recursive: true });
  const token = "a".repeat(64);
  writeFileSync(join(hostDir, "token"), token + "\n");

  const specPath = join(hostDir, "spec.json");
  writeFileSync(specPath, JSON.stringify({
    version: 1,
    jobId: id,
    stateDir: state,
    hostDir,
    jobDir,
    workdir,
    provider: "codex",
    command: process.execPath,
    model: null,
    effort: null,
    approvals: "auto",
    trust: { folder: true, hooks: true, reason: "fixture" },
    configHome: root,
    configDirEnv: root,
    cliDecisions: false,
  }));

  const hostModuleUrl = new URL("../src/host/host.ts", import.meta.url).href;
  const driverPath = join(root, "driver.mts");
  writeFileSync(driverPath, `
import { readFileSync } from "node:fs";
import { runHost } from ${JSON.stringify(hostModuleUrl)};
const spec = JSON.parse(readFileSync(process.argv[2], "utf8"));
await runHost(spec, (_spec, hooks) => ({
  capabilities: { approvals: true, questions: true, interrupt: true, modelList: "none" },
  async open() { return { model: "fake-model", account: null, effective: {} }; },
  async startTurn(turn) {
    const nativeTurnId = "t-" + turn;
    setTimeout(() => {
      if (turn === 1) {
        hooks.emit({ type: "message", nativeTurnId, text: "Checking files first.\\n" });
        hooks.emit({ type: "tool", nativeTurnId, id: "a1", status: "completed", title: "Read", kind: "read", summary: "src/a.ts" });
        hooks.emit({ type: "message", nativeTurnId, text: "Watching for advisories." });
        hooks.emit({ type: "notice", text: "Live advisory notice" });
        hooks.emit({ type: "tool", nativeTurnId, id: "a2", status: "completed", title: "Edit", kind: "edit", summary: "src/b.ts" });
        hooks.emit({ type: "message", nativeTurnId, text: "Before elicitation.\\n" });
        void hooks.request({
          nativeTurnId, nativeId: "el-1", method: "fake/elicitation", kind: "elicitation", blocking: true, title: "Elicit",
        }, new AbortController().signal).then(() => {
          hooks.emit({ type: "tool", nativeTurnId, id: "a3", status: "completed", title: "Run", kind: "run", summary: "git status" });
          hooks.emit({ type: "turn.ended", nativeTurnId, status: "completed" });
        });
      } else {
        const pendingApproval = hooks.request({
          nativeTurnId, nativeId: "cmd-2", method: "fake/command", kind: "command", blocking: true, title: "Approve queued test", command: "pwd",
        }, new AbortController().signal);
        setTimeout(() => {
          hooks.emit({ type: "message", nativeTurnId, text: "Queued trailing.\\n" });
          hooks.emit({ type: "tool", nativeTurnId, id: "q1", status: "completed", title: "Read", kind: "read", summary: "src/q.ts" });
        }, 40);
        void pendingApproval.then(() => {
          hooks.emit({ type: "turn.ended", nativeTurnId, status: "completed" });
        });
      }
    }, 20);
    return { nativeTurnId, effective: {} };
  },
  async interrupt() {},
  async close() {},
}));
`);

  const child = spawn(process.execPath, ["--experimental-strip-types", driverPath, specPath], {
    cwd: workdir,
    env: { PATH: process.env.PATH ?? "", LC_ALL: "en_US.UTF-8", NO_COLOR: "1", TZ: "UTC", HOME: homedir() },
  });
  let screen = "";
  let stderr = "";
  child.stdout.on("data", (data: Buffer) => { screen += data.toString(); });
  child.stderr.on("data", (data: Buffer) => { stderr += data.toString(); });

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(socketFor(hostDir, id), { force: true });
  });

  const eventsPath = join(hostDir, "events.jsonl");
  const readEvents = () => {
    if (!existsSync(eventsPath)) return [] as Array<Record<string, unknown>>;
    const raw = readFileSync(eventsPath, "utf8").trim();
    return raw ? raw.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>) : [];
  };
  await until(() => readEvents().some((e) => e.type === "session.ready") ? true : undefined);
  const started = readEvents().find((e) => e.type === "host.started");
  assert(started, stderr);
  const sockPath = typeof started.socketPath === "string" ? started.socketPath : join(hostDir, "host.sock");

  async function rpc(op: Record<string, unknown>): Promise<unknown> {
    const socket = createConnection(sockPath);
    try {
      await once(socket, "connect");
      await new Promise<void>((done, fail) => socket.write(JSON.stringify({ token, ...op }) + "\n", (error) => error ? fail(error) : done()));
      const [reply] = await once(socket, "data") as [Buffer];
      return JSON.parse(reply.toString());
    } finally {
      socket.destroy();
    }
  }

  await rpc({ op: "send", commandId: randomUUID(), text: "turn1" });
  await until(() => readEvents().some((e) => e.type === "turn.ended" && e.turn === 1) ? true : undefined);

  const beforeTurn2 = screen.length;
  await rpc({ op: "send", commandId: randomUUID(), text: "turn2" });
  await until(() => screen.slice(beforeTurn2).includes("y to approve") ? true : undefined);
  await until(() => readEvents().some((e) => e.type === "tool" && e.id === "q1") ? true : undefined);
  assert(!screen.slice(beforeTurn2).includes("Queued trailing."), "queued output must stay buffered while approval is shown");
  child.stdin.write("y\n");
  await until(() => readEvents().some((e) => e.type === "turn.ended" && e.turn === 2) ? true : undefined);
  child.stdin.end();
  await once(child, "exit");

  const clean = screen.replace(/\x1b\]7501;[^\x1b]*\x1b\\/g, "");
  assert(!clean.includes("\n\n\n"), `live host emitted double blank line:\n${JSON.stringify(clean)}`);

  const lines = clean.split("\n");
  const idxMsg1 = lines.findIndex((l) => l.includes("Checking files first."));
  const idxA1 = lines.findIndex((l) => l.includes("Read src/a.ts"));
  const idxMsg2 = lines.findIndex((l) => l.includes("Watching for advisories."));
  const idxNotice = lines.findIndex((l) => l.includes("Live advisory notice"));
  const idxA2 = lines.findIndex((l) => l.includes("Edited src/b.ts"));
  const idxMsg3 = lines.findIndex((l) => l.includes("Before elicitation."));
  const idxElicitNotice = lines.findIndex((l) => l.includes("Provider elicitation declined by policy."));
  const idxElicitResolved = lines.findIndex((l) => l.includes("r1 deny (policy)"));
  const idxA3 = lines.findIndex((l) => l.includes("Ran git status"));
  const idxQueuedMsg = lines.findIndex((l) => l.includes("Queued trailing."));
  const idxQueuedAct = lines.findIndex((l) => l.includes("Read src/q.ts"));

  assert(idxMsg1 >= 0 && idxMsg2 >= 0 && idxMsg3 >= 0 && idxQueuedMsg >= 0, clean);
  assert.equal(idxA1 - idxMsg1, 2, clean);
  assert.equal(lines[idxMsg1 + 1], "", clean);
  assert.equal(idxNotice - idxMsg2, 2, clean);
  assert.equal(lines[idxMsg2 + 1], "", clean);
  assert.equal(idxA2 - idxNotice, 1, clean);
  assert.equal(idxElicitNotice - idxMsg3, 2, clean);
  assert.equal(lines[idxMsg3 + 1], "", clean);
  assert.equal(idxElicitResolved - idxElicitNotice, 1, clean);
  assert.equal(idxA3 - idxElicitResolved, 1, clean);
  assert.equal(idxQueuedAct - idxQueuedMsg, 2, clean);
  assert.equal(lines[idxQueuedMsg + 1], "", clean);
});

// Steering a running turn.

const started = (f: ReturnType<typeof fixture>) =>
  until(() => f.events().find((event) => event.type === "turn.started"));
const kinds = (f: ReturnType<typeof fixture>, type: string) => f.events().filter((event) => event.type === type);

test("steer: a confirmed steer whose reply is lost is recovered from the log and the host cache", async (t) => {
  const f = fixture(t, { steer: "accept", turns: [{ ending: "steer", report: "{text}|{steers}" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send("A");
  await started(f);
  const accepted = f.events().find((event) => event.type === "turn.accepted");
  assert(accepted);
  const id = randomUUID();
  await f.rpc({ op: "send", commandId: id, text: "B", steer: true }, true);
  await until(() => f.events().find((event) => event.type === "turn.steered"));
  const expected = { turn: 1, sentAt: Date.parse(accepted.at), steered: true };
  assert.deepEqual(await f.steer("B", id), expected);
  assert.deepEqual(await f.rpc({ op: "send", commandId: id, text: "B", steer: true }), { ok: true, value: expected });
  assert.deepEqual(f.steers(), ["B"]);
  assert.equal((await f.wait(row)).status, "done");
  assert.equal(f.report(1), "A|B");
  const types = f.events().map((event) => event.type);
  assert.equal(kinds(f, "turn.accepted").length, 1);
  assert.equal(kinds(f, "turn.steered").length, 1);
  assert.equal(kinds(f, "turn.ended").length, 1);
  const steered = f.events().find((event) => event.type === "turn.steered");
  assert(steered?.type === "turn.steered");
  assert.equal(steered.turn, 1);
  assert.equal(steered.nativeTurnId, "fake-1");
  assert(types.indexOf("turn.started") < types.indexOf("turn.steered") && types.indexOf("turn.steered") < types.indexOf("turn.ended"));
});

test("steer: a send without the steer flag keeps the busy refusal", async (t) => {
  const f = fixture(t, { steer: "accept", turns: [{ ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  await f.send("A");
  await assert.rejects(f.send("B"), /turn 1 is already running/);
  assert.equal(f.steers().length, 0);
  assert.equal(kinds(f, "turn.steered").length, 0);
});

test("steer: a provider without steer refuses and the turn goes on untouched", async (t) => {
  const f = fixture(t, { turns: [{ requests: [commandRequest], report: "{text}" }] }, { cliDecisions: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send("A");
  const blocked = await f.wait(row);
  await assert.rejects(f.steer("B"), (error: Error) => /can't take input during a turn/.test(error.message) && /turn 1/.test(error.message));
  assert.equal(kinds(f, "turn.steered").length, 0);
  assert.equal(existsSync(`${join(f.root, "fake.json")}.steers`), false);
  const [request] = blocked.requests!;
  assert(request);
  await f.transport.respond(row, request.id, { kind: "approve" }, request.seq);
  assert.equal((await f.wait(row)).status, "done");
  assert.equal(f.report(1), "A");
});

test("steer: a refusal is cached per command, so a retry cannot become a new turn", async (t) => {
  const f = fixture(t, { steer: "refuse", turns: [{ ending: "hold" }, { ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  await f.send("A");
  await started(f);
  const id = randomUUID();
  await f.rpc({ op: "send", commandId: id, text: "B", steer: true }, true);
  await until(() => f.steers().length === 1 ? true : undefined);
  await until(async () => ((await f.rpc({ op: "send", commandId: id, text: "B", steer: true })) as { ok: boolean }).ok === false ? true : undefined);
  await f.rpc({ op: "interrupt" });
  await until(() => f.events().find((event) => event.type === "turn.ended"));
  await assert.rejects(f.steer("B", id), /fake refused/);
  assert.equal(kinds(f, "turn.accepted").length, 1);
  assert.deepEqual(f.steers(), ["B"]);
  const next = await f.steer("C");
  assert.equal(next.turn, 2);
  assert.equal(next.steered, undefined);
});

test("steer: no answer by the deadline is unknown, and a second steer waits its turn", async (t) => {
  const f = fixture(t, { steer: "hold", turns: [{ ending: "hold" }] }, { env: { REX_PACK_FAKE_STEER_DEADLINE_MS: "1500" } });
  assert.equal((await f.launch()).ok, true, f.screen());
  await f.send("A");
  await started(f);
  const id = randomUUID();
  const first = f.steer("B", id).catch((error: Error) => error);
  await until(() => f.steers().length === 1 ? true : undefined);
  const [again, other] = await Promise.all([f.steer("B", id).catch((e: Error) => e), f.steer("C").catch((e: Error) => e)]);
  assert(other instanceof Error);
  assert.match(other.message, /still being delivered/);
  for (const error of [await first, again]) {
    assert(error instanceof Error);
    assert.match(error.message, /can't tell whether turn 1 got this input/);
  }
  assert.deepEqual(f.steers(), ["B"]);
  assert.equal(kinds(f, "turn.steered").length, 0);
});

test("steer: an ack that lands with the turn's completion is logged after turn.ended and the row stays done", async (t) => {
  const f = fixture(t, { steer: "accept-after-end", turns: [{ report: "A", ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send("A");
  await started(f);
  await until(() => existsSync(join(f.jobDir, "result.md")) ? true : undefined);
  const receipt = await f.steer("B");
  assert.equal(receipt.steered, true);
  assert.equal(receipt.turn, 1);
  const types = f.events().map((event) => event.type);
  assert(types.indexOf("turn.ended") < types.indexOf("turn.steered"));
  assert.equal((await f.wait(row)).status, "done");
});

test("steer: a send during an interrupt is refused", async (t) => {
  const f = fixture(t, { steer: "accept", turns: [{ ignoreInterrupt: true, ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  await f.send("A");
  await started(f);
  assert.deepEqual(await f.rpc({ op: "interrupt" }), { ok: true });
  await assert.rejects(f.steer("B"), /being interrupted/);
  assert.equal(f.steers().length, 0);
});

test("steer: shutdown during a steer settles it as unknown before the host exits", async (t) => {
  const f = fixture(t, { steer: "hold", turns: [{ ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  await f.send("A");
  await started(f);
  const pending = f.steer("B").catch((error: Error) => error);
  await until(() => f.steers().length === 1 ? true : undefined);
  assert.deepEqual(await f.rpc({ op: "shutdown" }), { ok: true });
  const error = await pending;
  assert(error instanceof Error);
  assert.match(error.message, /can't tell.*host is stopping/);
  assert.equal(kinds(f, "turn.steered").length, 0);
  await until(() => f.events().some((event) => event.type === "turn.ended") && !existsSync(join(f.hostDir, "token")) ? true : undefined);
});

test("steer: a turn that has not started yet is refused", async (t) => {
  const f = fixture(t, { steer: "accept", turns: [{ startGate: "go", report: "A" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send("A");
  await assert.rejects(f.steer("B"), /still starting/);
  writeFileSync(join(f.root, "go"), "");
  assert.equal((await f.wait(row)).status, "done");
  assert.equal(f.steers().length, 0);
});

test("steer: a turn typed in the worker pane is refused", async (t) => {
  const f = fixture(t, { steer: "accept", turns: [{ report: "brief" }, { ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  // Turn 1 belongs to the brief, so the pane can only start a turn after it.
  assert.equal((await f.wait(await f.send())).status, "done");
  await f.rex.type(f.pane, "typed in the pane\n");
  await until(() => f.events().find((event) => event.type === "turn.accepted" && event.by === "pane"));
  await assert.rejects(f.steer("B"), /typed in the worker pane/);
  assert.equal(f.steers().length, 0);
});

test("steer: jobs level, followUp steers a running turn and a CLI that missed the reply settles from the log", async (t) => {
  const f = fixture(t, { steer: "accept", turns: [{ ending: "steer", report: "{text}|{steers}" }, { report: "x", ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const store = new Store(join(f.root, "store.sqlite"));
  t.after(() => store.close());
  const first = await f.send("A");
  store.insert(first);
  const ctx: Ctx = { store, rex: f.rex, stateDir: join(f.root, "state"), parentBlock: "parent", config: {} };
  await started(f);
  const steered = await followUp(ctx, first.id, "B");
  assert.equal(steered.steered, true);
  assert.equal(steered.turn, 1);
  assert.equal(steered.sent_at, first.sent_at);
  assert.equal(steered.status, "running");
  assert.equal(steered.pending_command_id, null);
  assert.equal((await waitJob(ctx, first.id)).status, "done");
  assert.equal(f.report(1), "A|B");

  // A second run with ack and completion together. The CLI never sees its reply.
  const g = fixture(t, { steer: "accept-after-end", turns: [{ report: "A", ending: "hold" }] });
  assert.equal((await g.launch()).ok, true, g.screen());
  const store2 = new Store(join(g.root, "store.sqlite"));
  t.after(() => store2.close());
  const row = await g.send("A");
  store2.insert(row);
  const ctx2: Ctx = { store: store2, rex: g.rex, stateDir: join(g.root, "state"), parentBlock: "parent", config: {} };
  await started(g);
  await until(() => existsSync(join(g.jobDir, "result.md")) ? true : undefined);
  const cid = randomUUID();
  await g.steer("B", cid);
  const done = await waitJob(ctx2, row.id);
  assert.equal(done.status, "done");
  store2.update(row.id, { pending_command_id: cid });
  const settled = result(ctx2, row.id).job;
  assert.equal(settled.pending_command_id, null);
  assert.equal(settled.turn, done.turn);
  assert.equal(settled.sent_at, done.sent_at);
  assert.equal(settled.status, "done");
});

// Review fixes: unknown outcome through followUp, readiness refusal, receipt order, lock hold, late ack race.

function jobsCtx(t: TestContext, f: ReturnType<typeof fixture>, row: Job): Ctx {
  const store = new Store(join(f.root, "store.sqlite"));
  t.after(() => store.close());
  store.insert(row);
  return { store, rex: f.rex, stateDir: join(f.root, "state"), parentBlock: "parent", config: {} };
}

test("steer: followUp keeps the unknown outcome when the pane closes after the host answered unknown", async (t) => {
  const f = fixture(t, { steer: "hold", turns: [{ ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send("A");
  const ctx = jobsCtx(t, f, row);
  await started(f);
  let calls = 0;
  f.rex.lookup = async () => (++calls === 1 ? "open" : "gone"); // listed when followUp starts and gone after
  const pending = followUp(ctx, row.id, "B").catch((error: Error) => error);
  await until(() => f.steers().length === 1 ? true : undefined);
  assert.deepEqual(await f.rpc({ op: "shutdown" }), { ok: true });
  const error = await pending;
  assert(error instanceof Error);
  assert.match(error.message, /can't tell whether turn 1 got this input/);
  assert.doesNotMatch(error.message, /pane is closed/);
  assert(isUnknownDelivery(error));
  assert.equal(ctx.store.get(row.id).status, "running");
});

test("steer: followUp keeps the unknown outcome when the host dies before it answers", async (t) => {
  const f = fixture(t, { steer: "hold", turns: [{ ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send("A");
  const ctx = jobsCtx(t, f, row);
  await started(f);
  const pending = followUp(ctx, row.id, "B").catch((error: Error) => error);
  await until(() => f.steers().length === 1 ? true : undefined);
  await f.killHost();
  const error = await pending;
  assert(error instanceof Error);
  assert.match(error.message, /can't tell whether/);
  assert.match(error.message, /Don't send it again/);
  assert.doesNotMatch(error.message, /host has exited|pane is closed/);
  assert(isUnknownDelivery(error));
  // The ID stays pending, so a later wait, status, or result can still settle it from the log.
  assert.notEqual(ctx.store.get(row.id).pending_command_id, null);
});

test("steer: one send never holds the pane lock longer than its budget", async (t) => {
  const f = fixture(t, { steer: "hold", turns: [{ ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  await f.send("A");
  await started(f);
  const quick = new HostTransport(f.rex, join(f.root, "state"), { sendBudgetMs: 700 });
  const begun = Date.now();
  const error = await quick.send(f.job, "B", randomUUID(), { steer: true }).catch((e: Error) => e);
  assert(error instanceof Error);
  assert(isUnknownDelivery(error), error.message);
  assert(Date.now() - begun < 2500, `send took ${Date.now() - begun} ms`);
});

test("steer: a slow followUp keeps the pane lock past 30s and a second caller does not reclaim it or lose it on release", async (t) => {
  const f = fixture(t, { steer: "hold", turns: [{ ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send("A");
  const ctx = jobsCtx(t, f, row);
  await started(f);
  const lock = paneLockDirectory(ctx.stateDir, row.id);
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  let probes = 0;
  f.rex.lookup = async () => { probes += 1; if (probes === 1) await gate; return "open"; };
  const first = followUp(ctx, row.id, "B").catch((error: Error) => error);
  await until(() => probes === 1 ? true : undefined);
  backdateClaim(lock, 31_000);
  const owner = readLockClaim(lock);
  assert.equal(owner?.pid, process.pid);
  const second = followUp(ctx, row.id, "C").catch((error: Error) => error);
  await sleep(600);
  assert.equal(probes, 1, "the second caller must wait for the live owner");
  assert.deepEqual(readLockClaim(lock), owner);
  open();
  const firstOutcome = await first;
  const secondOutcome = await second;
  assert.equal(readLockClaim(lock), null, "both callers released");
  // The second caller ran only after the first released. The held steer's outcome is unknown, so it
  // is refused rather than replacing that pending send (D07).
  assert(isUnknownDelivery(firstOutcome), String(firstOutcome));
  assert(secondOutcome instanceof Error);
  assert.match(secondOutcome.message, /previous send has an unknown outcome/);
});

test("takeLock: a lock left by a dead owner is recovered, and the old owner's release leaves the replacement", async (t) => {
  const dir = join(mkdtempSync(join(tmpdir(), "rex-pack-lock-")), "job.pane.lock");
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const releaseFirst = await takeLock(dir);
  // The first holder's claim is replaced by one a crashed process left 31s ago.
  const dead = spawnSync(process.execPath, ["-e", ""]);
  const deadClaim = seedClaim(dir, { pid: dead.pid!, ageMs: 31_000 });
  const releaseSecond = await takeLock(dir);
  const replacement = readLockClaim(dir);
  assert.equal(replacement?.claimId, releaseSecond.claimId);
  assert.notEqual(releaseSecond.claimId, deadClaim);
  releaseFirst();
  assert.deepEqual(readLockClaim(dir), replacement, "a stale release must not delete the new lock");
  assert.equal(releaseSecond.held(), true);
  releaseSecond();
  assert.equal(readLockClaim(dir), null);
  assert.ok(!existsSync(dir), "no lock folder is made");
});

test("takeLock: an unreadable or corrupt registry never grants the lock", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rex-pack-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "job.pane.lock");
  // Not a database at all.
  writeFileSync(join(root, "locks.sqlite"), "this is not a SQLite database, just some bytes that fill the header".repeat(20));
  await assert.rejects(takeLock(dir));
  assert.throws(() => takeLockSync(dir));
  assert.throws(() => tryTakeLockSync(dir));
  // A folder where the file should be.
  rmSync(join(root, "locks.sqlite"));
  mkdirSync(join(root, "locks.sqlite"));
  await assert.rejects(takeLock(dir));
  rmSync(join(root, "locks.sqlite"), { recursive: true });
  // Once the registry is sound again the lock works, and the new file is private.
  const release = await takeLock(dir);
  assert.equal(statSync(join(root, "locks.sqlite")).mode & 0o777, 0o600);
  release();
  assert.equal(readLockClaim(dir), null);
});

test("steer: a send before the session is ready is refused, and the same id stays refused after open", async (t) => {
  const f = fixture(t, { openGate: "open", turns: [{ report: "A" }] });
  const launching = f.launch();
  const id = randomUUID();
  const first = await until(async () => {
    if (!f.events().some((event) => event.type === "host.started")) return undefined;
    try { return await f.rpc({ op: "send", commandId: id, text: "early" }) as { ok: boolean; error: string }; } catch { return undefined; }
  });
  assert.equal(first.ok, false);
  assert.match(first.error, /not ready/);
  writeFileSync(join(f.root, "open"), "");
  assert.equal((await launching).ok, true, f.screen());
  const replay = await f.rpc({ op: "send", commandId: id, text: "early" }) as { ok: boolean; error: string };
  assert.deepEqual(replay, first);
  assert.equal(kinds(f, "turn.accepted").length, 0);
  assert.equal((await f.send("fresh")).turn, 1);
});

test("steer: the receipt is written before success is cached, and a failed write settles as unknown", async (t) => {
  const f = fixture(t, { steer: "accept", turns: [{ ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  await f.send("A");
  await started(f);
  const log = join(f.hostDir, "events.jsonl");
  const timeout = (ms: number) => new Promise<never>((_, fail) => setTimeout(() => fail(new Error("host never answered")), ms).unref());
  const id = randomUUID();
  chmodSync(log, 0o400);
  try {
    const first = await Promise.race([f.rpc({ op: "send", commandId: id, text: "B", steer: true }), timeout(3000)]) as { ok: boolean; error: string; unknown?: true };
    assert.equal(first.ok, false);
    assert.equal(first.unknown, true);
    assert.match(first.error, /can't tell whether turn 1 got this input/);
    // The same id replays the unknown outcome, not a success without a receipt.
    assert.deepEqual(await Promise.race([f.rpc({ op: "send", commandId: id, text: "B", steer: true }), timeout(3000)]), first);
  } finally {
    chmodSync(log, 0o600);
  }
  assert.equal(kinds(f, "turn.steered").length, 0);
  // The host stayed up and still works.
  assert.deepEqual(await f.rpc({ op: "hello" }), { ok: true, value: (await f.rpc({ op: "hello" }) as { value: unknown }).value });
  const ok = await f.steer("C");
  assert.equal(ok.steered, true);
  assert.equal(kinds(f, "turn.steered").length, 1);
});

test("steer: followUp racing a late ack leaves the terminal row intact", async (t) => {
  const f = fixture(t, { steer: "accept-after-end", steerGate: "ack", turns: [{ report: "A", ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send("A");
  const ctx = jobsCtx(t, f, row);
  await started(f);
  await until(() => existsSync(join(f.jobDir, "result.md")) ? true : undefined);
  const sending = followUp(ctx, row.id, "B");
  await until(() => f.steers().length === 1 ? true : undefined);
  await until(() => kinds(f, "turn.ended").length === 1 ? true : undefined);
  assert.equal(kinds(f, "turn.steered").length, 0, "the ack is still held");
  const done = await waitJob(ctx, row.id);
  assert.equal(done.status, "done");
  const terminal = ctx.store.get(row.id);
  assert.equal(terminal.status, "done");
  writeFileSync(join(f.root, "ack"), "");
  const steered = await sending;
  assert.equal(steered.steered, true);
  assert.equal(steered.turn, 1);
  const after = ctx.store.get(row.id);
  assert.equal(after.status, "done");
  assert.equal(after.turn, terminal.turn);
  assert.equal(after.sent_at, row.sent_at);
  assert.equal(after.finished_at, terminal.finished_at);
  assert.equal(after.event_seq, terminal.event_seq);
  assert.equal(after.pending_command_id, null);
  const types = f.events().map((event) => event.type);
  assert(types.indexOf("turn.ended") < types.indexOf("turn.steered"));
});

test("steer: a lost reply that races a terminal row is settled from the log without touching the row", async (t) => {
  const f = fixture(t, { steer: "accept-after-end", steerGate: "ack", turns: [{ report: "A", ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send("A");
  const ctx = jobsCtx(t, f, row);
  await started(f);
  await until(() => existsSync(join(f.jobDir, "result.md")) ? true : undefined);
  const cid = randomUUID();
  ctx.store.update(row.id, { pending_command_id: cid });
  await f.rpc({ op: "send", commandId: cid, text: "B", steer: true }, true); // the CLI never sees the reply
  await until(() => f.steers().length === 1 ? true : undefined);
  const done = await waitJob(ctx, row.id);
  assert.equal(done.status, "done");
  assert.equal(ctx.store.get(row.id).pending_command_id, cid, "no receipt yet, so the ID stays pending");
  writeFileSync(join(f.root, "ack"), "");
  await until(() => kinds(f, "turn.steered").length === 1 ? true : undefined);
  const terminal = ctx.store.get(row.id);
  const settled = result(ctx, row.id).job;
  assert.equal(settled.pending_command_id, null);
  assert.equal(settled.status, "done");
  assert.equal(settled.turn, terminal.turn);
  assert.equal(settled.sent_at, row.sent_at);
  assert.equal(settled.finished_at, terminal.finished_at);
  assert.equal(settled.event_seq, terminal.event_seq);
});

// Rex quit/reopen and unknown host liveness.

/** Make the host's control socket fail every call, as when the host can't be reached. */
function failHello(t: TestContext, f: ReturnType<typeof fixture>) {
  const transport = f.transport as unknown as { call: (...args: unknown[]) => Promise<unknown> };
  return t.mock.method(transport, "call", async () => { throw new Error("connect ECONNREFUSED"); });
}

for (const why of ["no recorded host start", "an unverifiable host PID"] as const) {
  test(`unknown host liveness (${why}) keeps the group, socket, and pending request, and stays blocked`, async (t) => {
    const f = fixture(t, { child: "normal", turns: [{ requests: [commandRequest], ending: "hold" }] });
    assert.equal((await f.launch()).ok, true, f.screen());
    const row = await f.send();
    const blocked = await f.wait(row);
    assert.equal(blocked.status, "blocked");
    const [request] = blocked.requests!;
    assert(request);
    const group = f.events().find((event) => event.type === "provider.spawned");
    const host = f.events().find((event) => event.type === "host.started");
    assert(group && host);
    const socket = host.socketPath ?? join(f.hostDir, "host.sock");
    assert(existsSync(socket));
    const resolvedBefore = kinds(f, "request.resolved").length;

    const hello = failHello(t, f);
    const kill = process.kill.bind(process);
    if (why === "no recorded host start") {
      const events = f.transport.events.bind(f.transport);
      t.mock.method(f.transport, "events", (job: Job) => events(job).filter((event) => event.type !== "host.started"));
      // Nor does a published lease: nothing at all identifies the host.
      t.mock.method(f.transport, "hostIdentity", () => undefined);
    } else {
      // signal 0 answers EPERM: the PID exists but can't be checked, so it is not proof of death.
      t.mock.method(process, "kill", (pid: number, sig?: NodeJS.Signals | number) => {
        if (pid === host.pid && sig === 0) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
        return kill(pid, sig);
      });
    }
    try {
      for (let i = 0; i < 2; i++) {
        const outcome = await f.wait({ ...row, status: "blocked" }, 400);
        assert.equal(outcome.status, "blocked", outcome.detail);
        assert.match(outcome.detail, /host liveness could not be confirmed/);
        assert.deepEqual(outcome.requests?.map((r) => [r.id, r.seq]), [[request.id, request.seq]]);
      }
      const running = await f.wait(row, 200);
      assert.notEqual(running.status, "exited");
      const live = await f.transport.live(row);
      assert.equal(live.alive, null);
      assert.equal(live.unreachable, true);
      assert.deepEqual(live.requests.map((r) => r.id), [request.id]);
    } finally {
      hello.mock.restore();
      t.mock.restoreAll();
    }
    assert(processInfo(group.pid), "the provider group was not reaped");
    assert(existsSync(socket), "the socket was not unlinked");
    assert.equal(kinds(f, "request.resolved").length, resolvedBefore, "no request was expired");

    // Once the host answers again, the same request is still open and answerable.
    const again = await f.wait({ ...row, status: "blocked" }, 0);
    assert.equal(again.status, "blocked");
    assert.deepEqual(again.requests?.map((r) => [r.id, r.seq]), [[request.id, request.seq]]);

    // Confirmed death (SIGKILL, then ESRCH) still reaps the group, expires the request, and is exited.
    await f.killHost();
    const dead = await f.wait(row);
    assert.equal(dead.status, "exited");
    assert.match(dead.detail, /expired requests: r1/);
    assert.equal(processInfo(group.pid), null);
    assert.equal(existsSync(socket), false);
  });
}

test("a stop record makes the host refuse a new turn and a steer, and /exit records a pane_exit stop", async (t) => {
  const state = (f: ReturnType<typeof fixture>) => join(f.root, "state");
  const stop = (f: ReturnType<typeof fixture>) =>
    writeStopIntent(state(f), f.job.id, { requestedAt: new Date().toISOString(), by: "cli_cancel" });

  const fresh = fixture(t, { turns: [{ report: "never" }] });
  assert.equal((await fresh.launch()).ok, true, fresh.screen());
  stop(fresh);
  await assert.rejects(fresh.send("A"), /this job was stopped; it takes no more input/);
  assert.equal(kinds(fresh, "turn.accepted").length, 0);

  const steering = fixture(t, { steer: "accept", turns: [{ ending: "hold" }] });
  assert.equal((await steering.launch()).ok, true, steering.screen());
  await steering.send("A");
  await started(steering);
  stop(steering);
  await assert.rejects(steering.steer("B"), /this job was stopped/);
  assert.deepEqual(steering.steers(), []);
  assert.equal(kinds(steering, "turn.steered").length, 0);

  const exiting = fixture(t, { child: "normal" });
  assert.equal((await exiting.launch()).ok, true, exiting.screen());
  assert.equal(readStopIntent(state(exiting), exiting.job.id), null);
  await exiting.rex.type(exiting.pane, "/exit\n");
  await until(async () => (await exiting.rex.alive(exiting.pane)) ? undefined : true);
  const record = readStopIntent(state(exiting), exiting.job.id);
  assert.equal(record?.by, "pane_exit");
  assert.equal(statSync(stopRecordPath(state(exiting), exiting.job.id)).mode & 0o777, 0o600);
});

// PR 1 review regressions (R1, R3, R5, R7).

test("a stop record makes the host refuse a pending approval but still take a denial (R1)", async (t) => {
  const f = fixture(t, { child: "normal", turns: [{ requests: [commandRequest], ending: "hold" }] }, { cliDecisions: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  const blocked = await f.wait(row);
  assert.equal(blocked.status, "blocked");
  const [request] = blocked.requests!;
  assert(request);
  writeStopIntent(join(f.root, "state"), f.job.id, { requestedAt: new Date().toISOString(), by: "cli_cancel" });
  await assert.rejects(f.transport.respond(row, request.id, { kind: "approve" }, request.seq), /this job was stopped/);
  await f.rex.type(f.pane, "y\n");
  await until(() => f.screen().includes("this job was stopped") ? true : undefined);
  assert.equal(kinds(f, "request.resolved").length, 0, "no approval reached the provider");
  assert.equal((await f.transport.respond(row, request.id, { kind: "deny" }, request.seq)).id, request.id);
  await until(() => kinds(f, "request.resolved").length === 1 ? true : undefined);
});

test("/exit that cannot record its stop says so and exits non-zero (R7)", async (t) => {
  const f = fixture(t, { child: "normal" });
  assert.equal((await f.launch()).ok, true, f.screen());
  const stops = join(f.root, "state", "stops");
  mkdirSync(stops, { recursive: true });
  chmodSync(stops, 0o500);
  t.after(() => { try { chmodSync(stops, 0o700); } catch {} });
  await f.rex.type(f.pane, "/exit\n");
  await until(async () => (await f.rex.alive(f.pane)) ? undefined : true);
  assert.match(f.screen(), /could not record the stop/);
  assert.equal(readStopIntent(join(f.root, "state"), f.job.id), null);
  assert.notEqual(f.exitCode(), 0);
});

test("stop never signals the provider group without a recorded, dead host (R3)", async (t) => {
  const f = fixture(t, { child: "normal", turns: [{ ending: "hold" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  await started(f);
  const group = f.events().find((event) => event.type === "provider.spawned");
  assert(group);
  const events = f.transport.events.bind(f.transport);
  t.mock.method(f.transport, "events", (job: Job) => events(job).filter((event) => event.type !== "host.started"));
  const close = f.rex.close;
  f.rex.close = async () => {}; // the close fails: the pane stays listed
  const signals: unknown[][] = [];
  const kill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid: number, sig?: NodeJS.Signals | number) => {
    if (pid === -group.pgid && sig !== 0) signals.push([pid, sig]);
    return kill(pid, sig);
  });
  try {
    assert.equal(await f.transport.stop(row), "unconfirmed");
  } finally {
    t.mock.restoreAll();
    f.rex.close = close;
  }
  assert.deepEqual(signals, [], "no signal went to the provider group");
  assert(processInfo(group.pid), "the provider is still running");
});

test("a logged shutdown with no recorded host start and a gone pane does not settle or reap (R3)", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-r3-")));
  const state = join(root, "state");
  const id = `r3-${randomUUID()}`;
  const jobDir = join(state, "jobs", id);
  mkdirSync(jobDir, { recursive: true });
  const hostDir = hostDirectory(state, id);
  mkdirSync(hostDir, { recursive: true });
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  t.after(() => {
    try { process.kill(-child.pid!, "SIGKILL"); } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  const info = processInfo(child.pid!)!;
  const log = new EventLog(hostDir);
  log.append({ type: "provider.spawned", pid: child.pid!, pgid: info.pgid, startedAt: info.startedAt });
  log.append({ type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" });
  log.append({ type: "turn.ended", turn: 1, status: "interrupted", report: null,
    failure: { class: "transport", code: SHUTDOWN_CODE, message: "interrupted by CLI shutdown", retryable: true } });
  const rex = new FakeRex(new FakeClock());
  rex.present = false;
  const job: Job = {
    id, job_dir: jobDir, workdir: root, label: id, provider: "codex", parent_block: "parent", block_id: "block:gone",
    model: "cli-default", status: "running", detail: null, created_at: new Date().toISOString(), sent_at: new Date().toISOString(),
    finished_at: null, transport: "host", turn: 1, command_id: "c1", event_seq: 2, failure: null,
    origin_dir: null, branch: null, base_commit: null, pending_command_id: null, effort: null, requested_speed: null,
    speed: null, speed_note: null, cancel_requested_at: null,
  };
  const outcome = await new HostTransport(rex, state).wait(job, { timeoutMs: 200 });
  assert.equal(outcome.status, "running");
  assert(processInfo(child.pid!), "the provider group was not signalled");
});

test("a structured launch that times out without proof the host died stays launching with its pane (R5)", async (t) => {
  const f = fixture(t, { openDelayMs: 3000 });
  const outcome = await f.launch(true, false, 1000);
  assert.equal(outcome.ok, false);
  assert.equal(!outcome.ok && outcome.status, "launching", f.screen());
  assert.equal(outcome.block, f.pane);
  assert.match(!outcome.ok ? outcome.detail : "", /the prompt was not sent/);
  assert.equal(kinds(f, "turn.accepted").length, 0);
});

// PR 1 re-review: R6 (turn 1 belongs to the brief, also at host acceptance).

test("text typed in the host pane before the brief never takes turn 1, and the brief still runs (R6)", async (t) => {
  const f = fixture(t, { turns: [{ report: "brief {text}" }, { report: "pane {text}" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  await f.rex.type(f.pane, "typed during startup\n");
  await until(() => f.screen().includes("Waiting for the initial task") ? true : undefined);
  assert.equal(kinds(f, "turn.accepted").length, 0, "the pane took no turn");
  const row = await f.send("the brief");
  assert.equal(row.turn, 1);
  assert.equal((await f.wait(row)).status, "done");
  assert.equal(f.report(1), "brief the brief");
  const accepted = kinds(f, "turn.accepted");
  assert.deepEqual(accepted.map((event) => event.type === "turn.accepted" && [event.turn, event.by]), [[1, "cli"]]);
  // After the brief, the pane can start its own turn.
  await f.rex.type(f.pane, "now from the pane\n");
  await until(() => kinds(f, "turn.accepted").find((event) => event.type === "turn.accepted" && event.by === "pane"));
});


// ---- Protocol 2: durable dispatch, host epochs, and fencing ----

const hostMain = fileURLToPath(new URL("../src/host/main.ts", import.meta.url));
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The log, or undefined while a torn tail makes it unreadable. */
function eventsOrNothing(hostDir: string): LogEvent[] | undefined {
  try {
    return readEvents(hostDir);
  } catch {
    return undefined;
  }
}

/** One JSON line to a host socket with an explicit token, as an old client of that host would send it. */
async function rawRpc(path: string, token: string, op: Record<string, unknown>): Promise<unknown> {
  const socket = createConnection(path);
  try {
    await once(socket, "connect");
    socket.write(JSON.stringify({ token, ...op }) + "\n");
    const [reply] = await once(socket, "data") as [Buffer];
    return JSON.parse(reply.toString());
  } finally {
    socket.destroy();
  }
}

/** Provider groups a test leaves behind (a SIGKILLed host's provider survives it). Killed at the end. */
function orphanCleanup(t: TestContext) {
  const pgids = new Set<number>();
  t.after(() => {
    for (const pgid of pgids) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {}
    }
  });
  return (pgid: number | undefined) => { if (pgid) pgids.add(pgid); };
}

/** SIGKILL a provider group a killed host left behind, and wait until it is gone. */
async function killGroup(pgid: number) {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {}
  await until(() => {
    try {
      process.kill(-pgid, 0);
      return undefined;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH" ? true : undefined;
    }
  });
}

/**
 * Start host epoch `epoch` on a fixture's host folder, as a resume would: the same spec with the
 * next epoch (plus `extra` spec fields). The host makes its own token once it wins the claim.
 * Resolves once the process is spawned.
 */
function startEpoch(t: TestContext, f: ReturnType<typeof fixture>, epoch: number, extra: Record<string, unknown> = {}) {
  const spec = JSON.parse(readFileSync(join(f.hostDir, "spec.json"), "utf8"));
  const file = join(f.hostDir, `spec-e${epoch}.json`);
  writeFileSync(file, JSON.stringify({ ...spec, ...extra, epoch }) + "\n", { mode: 0o600 });
  const token = () => readFileSync(join(f.hostDir, "token"), "utf8").trim();
  let output = "";
  const child = spawn(process.execPath, ["--experimental-strip-types", hostMain, "--spec", file], {
    cwd: spec.workdir, env: { PATH: process.env.PATH ?? "", REX_PACK_FAKE_PROVIDER: join(f.root, "fake.json") },
  });
  child.stdout.on("data", (data: Buffer) => { output += data.toString(); });
  child.stderr.on("data", (data: Buffer) => { output += data.toString(); });
  const exited = once(child, "exit") as Promise<[number | null, string | null]>;
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    await exited;
    clearTimeout(timer);
  });
  const ready = () => until(() => {
    const scoped = eventsForEpoch(eventsOrNothing(f.hostDir) ?? [], epoch);
    if (child.exitCode !== null) throw new Error(`epoch ${epoch} host exited: ${output}`);
    return scoped.find((event) => event.type === "session.ready") ? scoped : undefined;
  });
  // Ready, and past the point where it decides whether to take input (a held host logs a notice).
  const settled = async () => {
    const scoped = await ready();
    await sleep(50);
    return scoped;
  };
  return { child, token, exited, ready, settled, output: () => output };
}

test("protocol 2: input is saved before acceptance, and accepted, dispatching, started and confirmed are logged in order", async (t) => {
  const f = fixture(t, {
    nativeSessionId: "native-session-1", accountFingerprint: "f".repeat(64), effectiveModel: "fake-model-1",
    identifyAfterOpen: "native-session-2", confirmTurn: "immediate",
    turns: [{ report: "first" }, { report: "second", confirmTurn: "stream" }, { report: "third", confirmTurn: "never" }],
  }, { shortPath: true });
  assert.equal((await f.launch()).ok, true, f.screen());

  const started = f.events().find((event) => event.type === "host.started");
  assert(started?.type === "host.started");
  assert.deepEqual([started.protocolVersion, started.epoch, started.resumedFromTurn], [3, 1, undefined]);
  const lease = readHostLease(f.hostDir);
  assert.deepEqual([lease?.epoch, lease?.pid, lease?.startedAt, lease?.socketPath],
    [1, started.pid, started.startedAt, join(f.hostDir, "host.sock")]);
  assert.ok(existsSync(epochLeasePath(f.hostDir, 1)));
  const ready = f.events().find((event) => event.type === "session.ready");
  assert(ready?.type === "session.ready");
  assert.deepEqual([ready.nativeSessionId, ready.accountFingerprint, ready.effectiveModel],
    ["native-session-1", "f".repeat(64), "fake-model-1"]);
  // A session ID the provider confirms after readiness is logged too.
  const identified = await until(() => f.events().find((event) => event.type === "session.identified"));
  assert.deepEqual([identified.type === "session.identified" && identified.nativeSessionId, identified.seq > ready.seq],
    ["native-session-2", true]);

  const texts = ["write the report\nexactly as asked", "second ✓", "third"];
  for (const [index, text] of texts.entries()) {
    const turn = index + 1;
    const commandId = `command-${turn}`;
    const row = await f.send(text, commandId);
    assert.equal(row.turn, turn);
    assert.equal((await f.wait(row)).status, "done");
    const own = f.events().filter((event) => event.type.startsWith("turn.") && "turn" in event && event.turn === turn);
    const types = own.map((event) => event.type);
    const accepted = own.find((event) => event.type === "turn.accepted");
    const dispatching = own.find((event) => event.type === "turn.dispatching");
    const turnStarted = own.find((event) => event.type === "turn.started");
    const confirmed = own.filter((event) => event.type === "turn.confirmed");
    assert(accepted?.type === "turn.accepted" && dispatching?.type === "turn.dispatching" && turnStarted?.type === "turn.started");

    // The exact input, saved owner-only before acceptance, matches the logged hash and can't be replaced.
    const input = turnInputPath(f.hostDir, turn);
    assert.equal(readFileSync(input, "utf8"), text);
    assert.equal(statSync(input).mode & 0o777, 0o600);
    assert.equal(accepted.inputHash, sha256(text));
    assert.throws(() => writeTurnInput(f.hostDir, turn, "replacement"), { code: "EEXIST" });
    assert.equal(readFileSync(input, "utf8"), text);

    assert.deepEqual([accepted.commandId, accepted.by, dispatching.commandId, dispatching.epoch], [commandId, "cli", commandId, 1]);
    assert.ok(accepted.seq < dispatching.seq && dispatching.seq < turnStarted.seq, types.join());
    // turn.started stays strict: the provider's `confirmed` flag never leaks into it.
    assert.deepEqual(Object.keys(turnStarted).sort(), ["at", "effective", "nativeTurnId", "seq", "turn", "type"]);
    if (turn === 1) {
      assert.deepEqual(types, ["turn.accepted", "turn.dispatching", "turn.started", "turn.confirmed", "turn.ended"]);
      assert.deepEqual(confirmed.map((event) => event.type === "turn.confirmed" && [event.commandId, event.nativeTurnId, event.evidence]),
        [[commandId, "fake-1", "provider_turn_id"]]);
    } else if (turn === 2) {
      // Confirmed by the provider's stream, once, after dispatch.
      assert.equal(confirmed.length, 1);
      assert.ok(confirmed[0]!.seq > dispatching.seq);
      assert.deepEqual(confirmed.map((event) => event.type === "turn.confirmed" && [event.commandId, event.evidence]),
        [[commandId, "stream_echo"]]);
    } else {
      // A provider that never shows receipt leaves the turn unconfirmed.
      assert.deepEqual(confirmed, []);
      assert.deepEqual(types, ["turn.accepted", "turn.dispatching", "turn.started", "turn.ended"]);
    }
  }
});

test("protocol 2: a host that dies right after acceptance leaves the saved input and no dispatch record", async (t) => {
  const f = fixture(t, { turns: [{ report: "never written" }] }, { env: { REX_PACK_FAKE_CRASH_BEFORE_DISPATCH: "1" } });
  assert.equal((await f.launch()).ok, true, f.screen());
  const started = f.events().find((event) => event.type === "host.started");
  assert(started);
  const text = "the brief, accepted but never sent";
  const commandId = randomUUID();
  // The reply may or may not beat the crash; either way the log decides.
  await f.transport.send(f.job, text, commandId).catch(() => undefined);
  await until(() => hostLiveness(started) === "dead" ? true : undefined);

  const events = f.events();
  const accepted = events.find((event) => event.type === "turn.accepted");
  assert(accepted?.type === "turn.accepted");
  assert.deepEqual([accepted.turn, accepted.commandId, accepted.inputHash], [1, commandId, sha256(text)]);
  assert.equal(readFileSync(turnInputPath(f.hostDir, 1), "utf8"), text);
  // Proof the provider was never asked: nothing after acceptance for this turn.
  for (const type of ["turn.dispatching", "turn.started", "turn.confirmed", "turn.ended"]) {
    assert.ok(!events.some((event) => event.type === type), type);
  }
  assert.equal(events.at(-1)?.seq, accepted.seq);
  assert.ok(!existsSync(join(f.jobDir, "result.md")));
});

test("epoch claims: exclusive per epoch, refused while the previous host lives, and a superseded log can't append", async (t) => {
  const hostDir = tempHostDir(t, "rex-pack-epoch-");
  const me = { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(hostDir, "host.sock") };
  // A real, now-dead process stands in for a host that crashed.
  const doomed = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  await once(doomed, "spawn");
  const dead = { pid: doomed.pid!, startedAt: processInfo(doomed.pid!)!.startedAt, socketPath: me.socketPath };
  doomed.kill("SIGKILL");
  await once(doomed, "exit");
  assert.equal(hostLiveness(dead), "dead");

  // Epoch 1's host: a live process the test kills later, as a host that crashes.
  const holderProcess = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  await once(holderProcess, "spawn");
  t.after(() => { holderProcess.kill("SIGKILL"); });
  const holder = { pid: holderProcess.pid!, startedAt: processInfo(holderProcess.pid!)!.startedAt, socketPath: me.socketPath };
  const one = claimHostEpoch(hostDir, 1, holder);
  assert.throws(() => claimHostEpoch(hostDir, 1, me), { code: "EEXIST" });
  assert.equal(statSync(epochLeasePath(hostDir, 1)).mode & 0o777, 0o600);
  publishHostLease(hostDir, one);
  // The lease never moves back or sideways: republishing epoch 1 is refused.
  assert.throws(() => publishHostLease(hostDir, { ...one, ...dead }), StaleEpochError);
  const log1 = EventLog.open(hostDir, { epoch: 1 });
  log1.append({ type: "host.started", pid: holder.pid, startedAt: holder.startedAt, protocolVersion: 3, epoch: 1 });
  log1.append({ type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" });
  log1.append({ type: "request.opened", request: {
    id: "r1", seq: 1, turn: 1, nativeTurnId: "n1", nativeId: "native", method: "fake/command", kind: "command",
    blocking: true, title: "Run", command: "pwd",
  } });

  // Epoch 1's host is alive: no epoch 2, and nothing is written for it.
  assert.throws(() => claimHostEpoch(hostDir, 2, me), /host epoch 1 is still running/);
  assert.ok(!existsSync(epochLeasePath(hostDir, 2)));
  assert.throws(() => EventLog.open(hostDir, { epoch: 2 }), /host epoch 2 is not claimed/);

  // Epoch 1's host dies. Two claimers race for epoch 2: one wins.
  holderProcess.kill("SIGKILL");
  await once(holderProcess, "exit");
  const two = claimHostEpoch(hostDir, 2, { ...me, socketPath: join(hostDir, "host-e2.sock") });
  assert.throws(() => claimHostEpoch(hostDir, 2, me), { code: "EEXIST" });
  // Until epoch 2 publishes its lease, epoch 1 still owns the log.
  assert.equal(log1.append({ type: "message", nativeTurnId: "n1", text: "still epoch 1" }).seq, 4);
  // A torn final frame, as a power loss mid-write leaves it.
  appendFileSync(join(hostDir, "events.jsonl"), '{"seq":5,"at":"2026-12-01T00:00:00.000Z","type":"no');
  publishHostLease(hostDir, two);
  assert.equal(isCurrentEpoch(hostDir, 1), false);
  assert.throws(() => log1.append({ type: "message", nativeTurnId: "n1", text: "stale" }), (error: unknown) =>
    error instanceof StaleEpochError && error.epoch === 1 && error.current === 2);
  // A claim below the newest claim is stale; one of a claimed epoch is taken.
  assert.throws(() => claimHostEpoch(hostDir, 1, me), StaleEpochError);
  assert.throws(() => claimHostEpoch(hostDir, 2, me), { code: "EEXIST" });

  const log2 = EventLog.open(hostDir, { epoch: 2 });
  assert.deepEqual([log2.nextSeq, log2.lastTurn, log2.lastRequest, [...log2.seenCommandIds]], [5, 1, 1, ["c1"]]);
  assert.equal(readFileSync(join(hostDir, "events.jsonl"), "utf8").endsWith("}\n"), true);
  log2.append({ type: "host.started", pid: me.pid, startedAt: me.startedAt, protocolVersion: 3, epoch: 2 });
  assert.deepEqual(readEvents(hostDir).map((event) => event.seq), [1, 2, 3, 4, 5]);
  assert.throws(() => log1.append({ type: "message", nativeTurnId: "n1", text: "still stale" }), StaleEpochError);

  // A superseded host leaves the token and the socket identity to its successor.
  writeHostToken(hostDir, "e2-token");
  writeFileAtomic(join(hostDir, "socket-identity"), "e2-identity");
  removeLiveFiles(hostDir, me.socketPath, 1);
  assert.equal(readFileSync(join(hostDir, "token"), "utf8"), "e2-token\n");
  assert.equal(readFileSync(join(hostDir, "socket-identity"), "utf8"), "e2-identity");
});

test("torn-tail repair: any final frame missing its newline is cut, even a valid one, and earlier damage is refused (D01)", async (t) => {
  const me = { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt };
  const doomed = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  await once(doomed, "spawn");
  const dead = { pid: doomed.pid!, startedAt: processInfo(doomed.pid!)!.startedAt };
  doomed.kill("SIGKILL");
  await once(doomed, "exit");
  const at = "2026-12-01T00:00:00.000Z";
  // Frame 1 is epoch 1's (long gone) provider group, so a frame torn before its type can't be an unlogged spawn.
  const frame = (seq: number, text = `n${seq}`) => seq === 1
    ? JSON.stringify({ seq, at, type: "provider.spawned", ...dead, pgid: dead.pid })
    : JSON.stringify({ seq, at, type: "message", nativeTurnId: "n1", text });
  function folder(log: string) {
    const hostDir = tempHostDir(t, "rex-pack-torn-");
    publishHostLease(hostDir, claimHostEpoch(hostDir, 1, { ...dead, socketPath: join(hostDir, "host.sock") }));
    writeFileSync(join(hostDir, "events.jsonl"), log, { mode: 0o600 });
    publishHostLease(hostDir, claimHostEpoch(hostDir, 2, { ...me, socketPath: join(hostDir, "host-e2.sock") }));
    return hostDir;
  }

  // The final frame parses but lost its newline: its write never finished, so its append never
  // returned and nothing acted on it. It is cut, not promoted.
  const unterminated = folder(`${frame(1)}\n${frame(2)}`);
  assert.equal(EventLog.open(unterminated, { epoch: 2 }).nextSeq, 2);
  assert.equal(readFileSync(join(unterminated, "events.jsonl"), "utf8"), `${frame(1)}\n`);

  // Half a frame, or a terminated frame that isn't valid: cut back to the last good one.
  for (const tail of [frame(3).slice(0, 20), "not json\n", JSON.stringify({ seq: 3, at, type: "message" }) + "\n"]) {
    const cut = folder(`${frame(1)}\n${frame(2)}\n${tail}`);
    const log = EventLog.open(cut, { epoch: 2 });
    assert.equal(log.nextSeq, 3, tail);
    assert.equal(readFileSync(join(cut, "events.jsonl"), "utf8"), `${frame(1)}\n${frame(2)}\n`, tail);
    log.append({ type: "message", nativeTurnId: "n1", text: "after repair" });
    assert.deepEqual(readEvents(cut).map((event) => event.seq), [1, 2, 3], tail);
  }

  // A bad frame followed by good ones is not a torn write: refuse rather than drop events.
  // So is a whole frame whose sequence number skips ahead.
  for (const log of [`${frame(1)}\nnot json\n${frame(2)}\n`, `${frame(1)}\n${frame(2)}\n${frame(9)}\n`]) {
    const corrupt = folder(log);
    assert.throws(() => EventLog.open(corrupt, { epoch: 2 }), /corrupt before its final frame/);
    assert.equal(readFileSync(join(corrupt, "events.jsonl"), "utf8"), log, "a refused log is left as it was");
  }

  // An earlier epoch that crashed before creating the log: the new epoch creates it.
  const empty = tempHostDir(t, "rex-pack-torn-");
  publishHostLease(empty, claimHostEpoch(empty, 1, { ...dead, socketPath: join(empty, "host.sock") }));
  publishHostLease(empty, claimHostEpoch(empty, 2, { ...me, socketPath: join(empty, "host-e2.sock") }));
  assert.equal(EventLog.open(empty, { epoch: 2 }).nextSeq, 1);
  assert.equal(readFileSync(join(empty, "events.jsonl"), "utf8"), "");
});

test("epoch takeover: a second host continues the log, turn and request numbers, with a new token and socket", async (t) => {
  const orphan = orphanCleanup(t);
  const f = fixture(t, {
    child: "normal", confirmTurn: "immediate",
    turns: [{ requests: [commandRequest], report: "first {decisions}" }, { requests: [commandRequest], ending: "hold" }],
  }, { shortPath: true, cliDecisions: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  const first = await f.send("first");
  const blocked = await f.wait(first);
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.requests?.[0]?.id, "r1");
  const r1 = blocked.requests![0]!;
  await f.transport.respond(first, r1.id, { kind: "approve" }, r1.seq);
  // Turn 1 ends before epoch 1 dies, so the replacement has nothing to reconcile and takes input.
  assert.equal((await f.wait(first)).status, "done");
  const group1 = f.events().find((event) => event.type === "provider.spawned");
  assert(group1?.type === "provider.spawned");
  orphan(group1.pgid);
  const oldToken = readFileSync(join(f.hostDir, "token"), "utf8").trim();
  const oldIdentity = recordedSocketIdentity(f.hostDir);
  await f.killHost();
  // The dead host's provider group must be gone before any replacement may claim the job.
  await killGroup(group1.pgid);

  // The dead host's last write was torn.
  const before = f.events();
  const lastSeq = before.at(-1)!.seq;
  const torn = `{"seq":${lastSeq + 1},"at":"${before.at(-1)!.at}","type":"message","te`;
  appendFileSync(join(f.hostDir, "events.jsonl"), torn);
  assert.ok(readFileSync(join(f.hostDir, "events.jsonl"), "utf8").endsWith(torn));

  const e2 = startEpoch(t, f, 2);
  const scoped = await e2.settled();
  const after = readEvents(f.hostDir);
  // The torn frame is gone and the sequence carries on without a gap.
  assert.ok(!readFileSync(join(f.hostDir, "events.jsonl"), "utf8").includes('"te'));
  assert.deepEqual(after.map((event) => event.seq), after.map((_, index) => index + 1));
  assert.deepEqual(after.slice(0, before.length), before);
  const started2 = scoped[0];
  assert(started2?.type === "host.started");
  assert.deepEqual([started2.seq, started2.epoch, started2.protocolVersion, started2.socketPath],
    [lastSeq + 1, 2, 3, join(f.hostDir, "host-e2.sock")]);
  const group2 = scoped.find((event) => event.type === "provider.spawned");
  assert(group2?.type === "provider.spawned");
  orphan(group2.pgid);
  assert.notEqual(group2.pgid, group1.pgid);

  // The lease, token and socket identity now belong to epoch 2; the old token no longer opens anything.
  assert.deepEqual([readHostLease(f.hostDir)?.epoch, readHostLease(f.hostDir)?.pid], [2, started2.pid]);
  assert.ok(existsSync(epochLeasePath(f.hostDir, 1)) && existsSync(epochLeasePath(f.hostDir, 2)));
  // The new host rotated the token itself, once it held the claim.
  assert.match(e2.token(), /^[0-9a-f]{64}$/);
  assert.notEqual(e2.token(), oldToken);
  assert.equal(recordedSocketIdentity(f.hostDir), socketIdentity(join(f.hostDir, "host-e2.sock")));
  assert.notEqual(recordedSocketIdentity(f.hostDir), oldIdentity);
  assert.deepEqual(await rawRpc(join(f.hostDir, "host-e2.sock"), oldToken, { op: "hello" }), { ok: false, error: "invalid host token" });
  assert.deepEqual(await rawRpc(join(f.hostDir, "host-e2.sock"), e2.token(), { op: "hello" }), { ok: true, value: { ready: true } });

  // The next turn is 2 and its request r2: numbers continue across epochs.
  const second = await f.send("second");
  assert.equal(second.turn, 2);
  const blocked2 = await f.wait(second);
  assert.equal(blocked2.status, "blocked");
  assert.deepEqual(blocked2.requests?.map((request) => request.id), ["r2"]);
  assert.equal(readFileSync(turnInputPath(f.hostDir, 2), "utf8"), "second");
  const dispatching = f.events().find((event) => event.type === "turn.dispatching" && event.turn === 2);
  assert.equal(dispatching?.type === "turn.dispatching" && dispatching.epoch, 2);
  // Each epoch's view keeps its own requests; the dead epoch's request can't be answered.
  const opened = (epoch: number) => eventsForEpoch(f.events(), epoch).flatMap((event) =>
    event.type === "request.opened" ? [event.request.id] : []);
  assert.deepEqual([opened(1), opened(2)], [["r1"], ["r2"]]);
  await assert.rejects(f.transport.respond(second, "r1", { kind: "approve" }, blocked.requests![0]!.seq), /unknown request r1/);
  const r2 = blocked2.requests![0]!;
  assert.equal((await f.transport.respond(second, r2.id, { kind: "deny" }, r2.seq)).id, "r2");
  await until(() => f.events().find((event) => event.type === "request.resolved" && event.id === "r2"));
});

test("fencing: a second epoch can't start beside a live host, and a superseded host can't log, answer, or remove its successor's files", async (t) => {
  const f = fixture(t, { child: "normal", turns: [{ requests: [commandRequest], ending: "hold" }] }, { shortPath: true, cliDecisions: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  const blocked = await f.wait(row);
  assert.equal(blocked.status, "blocked");
  const request = blocked.requests![0]!;
  const started = f.events().find((event) => event.type === "host.started");
  assert(started);
  const token = readFileSync(join(f.hostDir, "token"), "utf8").trim();
  const socket1 = join(f.hostDir, "host.sock");

  // A concurrent takeover while epoch 1 runs fails before it touches anything.
  const rival = startEpoch(t, f, 2);
  const [code] = await rival.exited;
  assert.notEqual(code, 0);
  assert.match(rival.output(), /host epoch 1 is still running/);
  assert.ok(!existsSync(epochLeasePath(f.hostDir, 2)));
  assert.equal(readHostLease(f.hostDir)?.epoch, 1);
  assert.ok(eventsForEpoch(f.events(), 2).length === 0);
  assert.equal(readFileSync(join(f.hostDir, "token"), "utf8").trim(), token);
  assert.deepEqual(await rawRpc(socket1, token, { op: "hello" }), { ok: true, value: { ready: true } });

  // Epoch 2 takes the lease anyway (as if epoch 1 had been wrongly judged dead), with its own token and socket.
  const socket2 = join(f.hostDir, "host-e2.sock");
  const server = createServer();
  server.listen(socket2);
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const identity2 = socketIdentity(socket2)!;
  // A host of this version records its protocol (3) in its lease; without one it would be fenced as legacy.
  publishHostLease(f.hostDir, {
    epoch: 2, pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: socket2, claimedAt: new Date().toISOString(),
    protocolVersion: HOST_PROTOCOL_VERSION,
  });
  writeHostToken(f.hostDir, "e".repeat(64));
  writeFileAtomic(join(f.hostDir, "socket-identity"), identity2);
  const lastSeq = f.events().at(-1)!.seq;

  // The stale host refuses to resolve the approval, and stops.
  assert.deepEqual(
    await rawRpc(socket1, token, { op: "respond", id: request.id, seq: request.seq, decision: { kind: "approve" } }),
    { ok: false, error: "a newer host took over this job; this one takes no more input" },
  );
  await until(() => hostLiveness(started) === "dead" ? true : undefined);
  // It wrote nothing to the log on the way out: no resolution, no turn end, no exit record.
  assert.deepEqual(f.events().filter((event) => event.seq > lastSeq), []);
  // Epoch 2's token, socket identity and socket are untouched; only epoch 1's own socket is gone.
  assert.equal(readFileSync(join(f.hostDir, "token"), "utf8"), "e".repeat(64) + "\n");
  assert.equal(readFileSync(join(f.hostDir, "socket-identity"), "utf8"), identity2);
  assert.equal(socketIdentity(socket2), identity2);
});

test("barrier race: a waiter that saw epoch 1 die never reaps or overwrites the epoch 2 that started meanwhile", async (t) => {
  const orphan = orphanCleanup(t);
  const f = fixture(t, { child: "normal", turns: [{ requests: [commandRequest], ending: "hold" }] }, { shortPath: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  assert.equal((await f.wait(row)).status, "blocked");
  const group1 = f.events().find((event) => event.type === "provider.spawned");
  assert(group1?.type === "provider.spawned");
  orphan(group1.pgid);
  const store = new Store(join(f.root, "store.sqlite"));
  t.after(() => store.close());
  store.insert({ ...row, status: "blocked", block_id: f.pane, event_seq: f.events().at(-1)!.seq, host_epoch: 1 });
  const ctx: Ctx = { store, rex: f.rex, stateDir: join(f.root, "state"), parentBlock: "parent", config: {} };
  await f.killHost();

  // Waiter A proves epoch 1 dead. Before it acts on that, waiter B starts epoch 2 and records it.
  type Probe = (this: HostTransport, job: Job, view: { epoch: number }) => Promise<string>;
  const proto = HostTransport.prototype as unknown as { liveness: Probe };
  const probe = proto.liveness;
  let e2: ReturnType<typeof startEpoch> | undefined;
  let raced = false;
  proto.liveness = async function (job, view) {
    const seen = await probe.call(this, job, view);
    if (!raced && view.epoch === 1 && seen === "dead") {
      raced = true;
      // A real takeover: epoch 1's provider group is gone first, then epoch 2 claims and starts.
      // Nothing touches the SQLite row by hand; the waiter must fence itself.
      await killGroup(group1.pgid);
      e2 = startEpoch(t, f, 2);
      await e2.ready();
    }
    return seen;
  };
  let outcome: Job;
  try {
    outcome = await waitJob(ctx, row.id, "2s");
  } finally {
    proto.liveness = probe;
  }
  assert.equal(raced, true);
  assert(e2);
  const scoped = eventsForEpoch(f.events(), 2);
  const started2 = scoped.find((event) => event.type === "host.started");
  const group2 = scoped.find((event) => event.type === "provider.spawned");
  assert(started2 && group2?.type === "provider.spawned");
  orphan(group2.pgid);

  // Epoch 2's host, provider group, socket and token survived waiter A.
  assert.equal(hostLiveness(started2), "alive");
  assert.ok(processInfo(group2.pid), "epoch 2's provider group was not reaped");
  assert.equal(socketIdentity(join(f.hostDir, "host-e2.sock")), recordedSocketIdentity(f.hostDir));
  assert.equal(readFileSync(join(f.hostDir, "token"), "utf8").trim(), e2.token());
  // A judged epoch 2, not the dead epoch 1: the row is not marked exited or moved back to epoch 1.
  assert.notEqual(outcome.status, "exited");
  const stored = store.get(row.id);
  assert.equal(stored.host_epoch, 2);
  assert.ok(!["exited", "error", "done"].includes(stored.status), stored.status);
  // And a write still carrying epoch 1's observation is refused outright.
  assert.deepEqual(store.updateIf(row.id, { turn: 1, maxSeq: Number.MAX_SAFE_INTEGER, hostEpoch: 1 },
    { status: "exited", detail: "host exited", host_epoch: 1 }), stored);
});

// ---- PR 2 review fixes (D01-D11) ----

/** A real process that is dead now: its identity, proven dead, stands in for a crashed host. */
async function deadIdentity() {
  const doomed = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  await once(doomed, "spawn");
  const identity = { pid: doomed.pid!, startedAt: processInfo(doomed.pid!)!.startedAt };
  doomed.kill("SIGKILL");
  await once(doomed, "exit");
  assert.equal(hostLiveness(identity), "dead");
  return identity;
}

/** A detached live process that leads its own group, as a provider group a host spawned. */
async function liveGroup(t: TestContext) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  await once(child, "spawn");
  const info = processInfo(child.pid!)!;
  t.after(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch {} });
  return { pid: child.pid!, pgid: info.pgid, startedAt: info.startedAt };
}

// Laid out as <root>/hosts/<id>, as a real host folder is, so host locks go to <root>/locks.sqlite.
function tempHostDir(t: TestContext, prefix = "rex-pack-pr2-") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "hosts", "job");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A state folder with one host job whose log the test writes by hand. */
function handJob(t: TestContext, id = `hand-${randomUUID()}`) {
  const root = tempHostDir(t, "rex-pack-hand-");
  const stateDir = join(root, "state");
  const jobDir = join(stateDir, "jobs", id);
  mkdirSync(jobDir, { recursive: true });
  const hostDir = hostDirectory(stateDir, id);
  mkdirSync(hostDir, { recursive: true, mode: 0o700 });
  const rex = new FakeRex(new FakeClock());
  const store = new Store(join(stateDir, "jobs.sqlite"));
  t.after(() => store.close());
  const ctx: Ctx = { store, rex, stateDir, parentBlock: "parent", config: {} };
  const row = (fields: Partial<Job> = {}): Job => ({
    id, job_dir: jobDir, workdir: root, label: id, provider: "codex", parent_block: "parent", block_id: null,
    model: "cli-default", status: "running", detail: null, created_at: new Date(Date.now() - 60_000).toISOString(),
    sent_at: new Date(Date.now() - 60_000).toISOString(), finished_at: null, transport: "host", turn: 1, command_id: "c1",
    event_seq: 1, failure: null, origin_dir: null, branch: null, base_commit: null, pending_command_id: null,
    effort: null, requested_speed: null, speed: null, speed_note: null, cancel_requested_at: null, host_epoch: 1, ...fields,
  });
  return { root, stateDir, jobDir, hostDir, rex, store, ctx, row, transport: new HostTransport(rex, stateDir) };
}

/** Claim, publish and open epoch `epoch` for `identity`, as a host would at startup. */
function openEpoch(hostDir: string, epoch: number, identity: { pid: number; startedAt: string }, at?: string) {
  const socketPath = join(hostDir, epoch === 1 ? "host.sock" : `host-e${epoch}.sock`);
  publishHostLease(hostDir, claimHostEpoch(hostDir, epoch, { ...identity, socketPath }));
  const log = EventLog.open(hostDir, { epoch });
  log.append({ type: "host.started", ...identity, protocolVersion: 3, epoch, ...(epoch === 1 ? {} : { socketPath }) }, at);
  return log;
}

test("D01: a short write still lands the whole frame before append returns", async (t) => {
  const hostDir = tempHostDir(t);
  const log = openEpoch(hostDir, 1, await deadIdentity());
  const real = fs.writeSync;
  // At most 13 bytes per call, as the review's fixture wrote.
  const short = t.mock.method(fs, "writeSync", (fd: number, buffer: Buffer, offset: number, length: number, ...rest: unknown[]) =>
    (real as (...args: unknown[]) => number)(fd, buffer, offset, Math.min(length, 13), ...rest));
  syncBuiltinESMExports();
  try {
    log.append({ type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" });
    log.append({ type: "turn.dispatching", turn: 1, commandId: "c1", epoch: 1 }, { sync: true });
  } finally {
    short.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(short.mock.callCount() > 4, "the frame took several writes");
  assert.deepEqual(readEvents(hostDir).map((event) => [event.seq, event.type]),
    [[1, "host.started"], [2, "turn.accepted"], [3, "turn.dispatching"]]);
});

test("D01: a failed write or fsync stops the log, so no sequence number is ever written twice", async (t) => {
  for (const which of ["fsyncSync", "writeSync"] as const) {
    const hostDir = tempHostDir(t);
    const log = openEpoch(hostDir, 1, await deadIdentity());
    const failure = Object.assign(new Error(`${which} EIO`), { code: "EIO" });
    const real = fs[which] as (...args: unknown[]) => unknown;
    let calls = 0;
    const broken = t.mock.method(fs, which, (...args: unknown[]) => {
      // A write fails after part of the frame went out; an fsync fails outright.
      if (which === "writeSync" && calls++ === 0) {
        const [fd, buffer, offset] = args as [number, Buffer, number];
        (real as (...a: unknown[]) => number)(fd, buffer, offset, 10);
      }
      throw failure;
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => log.append({ type: "turn.dispatching", turn: 1, commandId: "c1", epoch: 1 }, { sync: true }),
        (error) => error === failure, which);
    } finally {
      broken.mock.restore();
      syncBuiltinESMExports();
    }
    // The writer is poisoned: an end event after the failure is refused, not written as a second seq 2.
    assert.throws(() => log.append({ type: "turn.ended", turn: 1, status: "failed", report: null }), /unwritable after an I\/O error/, which);
    assert.equal(log.nextSeq, 2, which);
    const text = readFileSync(join(hostDir, "events.jsonl"), "utf8");
    const seqs = text.split("\n").flatMap((line) => { try { return [JSON.parse(line).seq as number]; } catch { return []; } });
    assert.deepEqual(seqs, which === "fsyncSync" ? [1, 2] : [1], which);
  }
});

test("D02: saving the first turn's input also syncs the host folder that gained `turns`", async (t) => {
  const hostDir = tempHostDir(t);
  const real = fs.openSync;
  const opened: string[] = [];
  const spy = t.mock.method(fs, "openSync", (path: fs.PathLike, ...rest: unknown[]) => {
    opened.push(String(path));
    return (real as (...args: unknown[]) => number)(path, ...rest);
  });
  syncBuiltinESMExports();
  try {
    writeTurnInput(hostDir, 1, "the brief");
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
  // input.txt, then turns/1, turns, and the host folder itself, each opened for fsync.
  assert.deepEqual(opened, [turnInputPath(hostDir, 1), join(hostDir, "turns", "1"), join(hostDir, "turns"), hostDir]);
});

test("D03: a stop recorded while the host waits to dispatch wins; the provider is never asked", async (t) => {
  const f = fixture(t, { turns: [{ report: "must not run" }] }, { shortPath: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  const stateDir = join(f.root, "state");
  // A CLI stop holds the dispatch critical section while it records the stop.
  const release = await takeLock(dispatchLockDirectory(stateDir, f.job.id));
  let released = false;
  t.after(() => { if (!released) release(); });
  const row = await f.send("the brief");
  assert.equal(row.turn, 1);
  await sleep(300);
  assert.ok(!f.events().some((event) => event.type === "turn.dispatching"), "dispatch waits for the critical section");
  writeStopIntent(stateDir, f.job.id, { requestedAt: new Date().toISOString(), by: "cli_cancel" });
  release();
  released = true;
  const ended = await until(() => f.events().find((event) => event.type === "turn.ended"));
  assert.equal(ended.type === "turn.ended" && ended.status, "interrupted");
  for (const type of ["turn.dispatching", "turn.started"]) assert.ok(!f.events().some((event) => event.type === type), type);
  assert.ok(!existsSync(join(f.jobDir, "result.md")), "the provider ran the turn");
});

test("D04: claims are ordered by the newest immutable claim, and the lease never moves backward", async (t) => {
  const hostDir = tempHostDir(t);
  const dead = await deadIdentity();
  const me = { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt };
  publishHostLease(hostDir, claimHostEpoch(hostDir, 1, { ...dead, socketPath: join(hostDir, "host.sock") }));
  // Epoch 2 is claimed by a live process that has not published yet (paused).
  const paused = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  await once(paused, "spawn");
  t.after(() => { paused.kill("SIGKILL"); });
  const pausedId = { pid: paused.pid!, startedAt: processInfo(paused.pid!)!.startedAt };
  const two = claimHostEpoch(hostDir, 2, { ...pausedId, socketPath: join(hostDir, "host-e2.sock") });
  // Epoch 3 can't skip past the live epoch 2 claim, even though the published lease (epoch 1) is dead.
  assert.throws(() => claimHostEpoch(hostDir, 3, { ...me, socketPath: join(hostDir, "host-e3.sock") }), /host epoch 2 is still running/);
  assert.ok(!existsSync(epochLeasePath(hostDir, 3)));
  // Once epoch 2's claimant dies, epoch 3 claims and publishes.
  paused.kill("SIGKILL");
  await once(paused, "exit");
  const three = claimHostEpoch(hostDir, 3, { ...me, socketPath: join(hostDir, "host-e3.sock") });
  // A late epoch 2 publication would move the lease backward: refused, before and after epoch 3 publishes.
  assert.throws(() => publishHostLease(hostDir, two), (error: unknown) => error instanceof StaleEpochError && error.current === 3);
  publishHostLease(hostDir, three);
  assert.throws(() => publishHostLease(hostDir, two), StaleEpochError);
  assert.equal(readHostLease(hostDir)?.epoch, 3);
  // A retry of epoch 2 is stale, not EEXIST.
  assert.throws(() => claimHostEpoch(hostDir, 2, { ...me, socketPath: join(hostDir, "host-e2.sock") }), StaleEpochError);
});

test("D04: before host.started is logged, the published lease identifies the host for liveness", async (t) => {
  const h = handJob(t);
  const dead = await deadIdentity();
  publishHostLease(h.hostDir, claimHostEpoch(h.hostDir, 1, { ...dead, socketPath: join(h.hostDir, "host.sock") }));
  // The host died after publishing its lease and before creating its log.
  assert.equal(h.transport.events(h.row()).length, 0);
  assert.equal(h.transport.hostIdentity(h.row())?.pid, dead.pid);
  assert.equal(h.transport.hostExited(h.row()), true);
  const live = await h.transport.live(h.row());
  assert.equal(live.alive, false);
});

test("D05: epoch 1 refuses a folder an old host occupies, and touches none of its control files", async (t) => {
  const f = fixture(t, { turns: [{ report: "first" }] }, { shortPath: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  await f.killHost();
  // Make it a protocol 1 layout: no lease, no claims; log, token, socket and socket identity stay.
  rmSync(join(f.hostDir, "lease.json"));
  rmSync(join(f.hostDir, "epochs"), { recursive: true });
  const token = readFileSync(join(f.hostDir, "token"), "utf8");
  const identity = readFileSync(join(f.hostDir, "socket-identity"), "utf8");
  const log = readFileSync(join(f.hostDir, "events.jsonl"), "utf8");
  assert.ok(lstatSync(join(f.hostDir, "host.sock")).isSocket());
  const child = spawn(process.execPath, [
    "--experimental-strip-types", hostMain, "--spec", join(f.hostDir, "spec.json"), "--fake", join(f.root, "fake.json"),
  ]);
  child.stdin.end();
  let error = "";
  child.stderr.on("data", (data: Buffer) => { error += data.toString(); });
  const [code] = await once(child, "close");
  assert.equal(code, 1);
  assert.match(error, /already in use/);
  assert.ok(!existsSync(join(f.hostDir, "lease.json")), "no lease was published");
  assert.ok(!existsSync(join(f.hostDir, "epochs")), "no epoch was claimed");
  assert.equal(readFileSync(join(f.hostDir, "token"), "utf8"), token);
  assert.equal(readFileSync(join(f.hostDir, "socket-identity"), "utf8"), identity);
  assert.equal(readFileSync(join(f.hostDir, "events.jsonl"), "utf8"), log);
  assert.ok(lstatSync(join(f.hostDir, "host.sock")).isSocket(), "the old host's socket is kept");
});

test("D06: a takeover needs the earlier provider group proven gone", async (t) => {
  const me = { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: "/unused.sock" };
  // An unverified spawn with no exit record.
  const unverified = tempHostDir(t);
  openEpoch(unverified, 1, await deadIdentity()).append({ type: "provider.spawn_unverified" });
  assert.throws(() => claimHostEpoch(unverified, 2, me), /exit is unconfirmed/);
  assert.ok(!existsSync(epochLeasePath(unverified, 2)));
  // A recorded group that is still running, though its host is dead.
  const running = tempHostDir(t);
  const group = await liveGroup(t);
  const log = openEpoch(running, 1, await deadIdentity());
  log.append({ type: "provider.spawned", ...group });
  assert.throws(() => claimHostEpoch(running, 2, me), new RegExp(`group ${group.pgid} is still running`));
  // Even with an exit record for the leader, a group that still has members holds the claim back.
  log.append({ type: "session.exited", code: 0, stderrTail: "" });
  assert.throws(() => claimHostEpoch(running, 2, me), /still running/);
  await killGroup(group.pgid);
  assert.equal(claimHostEpoch(running, 2, me).epoch, 2);
});

test("D06: a replacement whose predecessor left an unfinished turn stays closed to input", async (t) => {
  const orphan = orphanCleanup(t);
  const f = fixture(t, { child: "normal", turns: [{ ending: "hold" }, { report: "second" }] }, { shortPath: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  await f.send("first");
  await until(() => f.events().find((event) => event.type === "turn.started"));
  const group1 = f.events().find((event) => event.type === "provider.spawned");
  assert(group1?.type === "provider.spawned");
  orphan(group1.pgid);
  await f.killHost();
  await killGroup(group1.pgid);
  const e2 = startEpoch(t, f, 2);
  const scoped = await e2.settled();
  const group2 = scoped.find((event) => event.type === "provider.spawned");
  if (group2?.type === "provider.spawned") orphan(group2.pgid);
  assert.deepEqual(await rawRpc(join(f.hostDir, "host-e2.sock"), e2.token(), { op: "hello" }), { ok: true, value: { ready: false } });
  await assert.rejects(f.send("second"), /turn 1 from an earlier host has no recorded end/);
  assert.ok(!f.events().some((event) => event.type === "turn.accepted" && event.turn === 2));
  assert.ok(!existsSync(turnInputPath(f.hostDir, 2)));
});

test("D06: a replacement signed in to a different account stays closed to input", async (t) => {
  const f = fixture(t, { accountFingerprint: "a".repeat(64), effectiveModel: "model-a", turns: [{ report: "one" }, { report: "two" }] }, { shortPath: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  assert.equal((await f.wait(await f.send("first"))).status, "done");
  await f.killHost();
  writeFileSync(join(f.root, "fake.json"), JSON.stringify({ accountFingerprint: "b".repeat(64), effectiveModel: "model-a", turns: [{ report: "one" }, { report: "two" }] }));
  const e2 = startEpoch(t, f, 2);
  await e2.settled();
  assert.deepEqual(await rawRpc(join(f.hostDir, "host-e2.sock"), e2.token(), { op: "hello" }), { ok: true, value: { ready: false } });
  await assert.rejects(f.send("second"), /different provider account/);
});

test("D07: a send whose reply was lost is never resent to a newer epoch, and stays unknown", async (t) => {
  for (const steer of [false, true]) {
    const h = handJob(t);
    const dead = await deadIdentity();
    publishHostLease(h.hostDir, claimHostEpoch(h.hostDir, 1, { ...dead, socketPath: join(h.hostDir, "host.sock") }));
    const transport = new HostTransport(h.rex, h.stateDir, { sendBudgetMs: 3000 });
    const epochs: number[] = [];
    (transport as unknown as { call: (job: Job, op: unknown, view: { epoch: number }) => Promise<unknown> }).call = async (_job, _op, view) => {
      epochs.push(view.epoch);
      if (epochs.length === 1) {
        // Epoch 1 may have taken it, then died; epoch 2 takes over before the retry.
        publishHostLease(h.hostDir, claimHostEpoch(h.hostDir, 2, {
          pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: join(h.hostDir, "host-e2.sock"),
        }));
        throw new UnknownDelivery("host closed before replying");
      }
      return { turn: 1, sentAt: Date.now(), ...(steer ? { steered: true } : {}) };
    };
    await assert.rejects(transport.send(h.row(), "more", randomUUID(), { steer }), (error: unknown) => isUnknownDelivery(error), String(steer));
    assert.deepEqual(epochs, [1], "the retry never went to epoch 2");
  }
});

test("D08: a waiter whose screen capture races a takeover never marks the replacement exited", async (t) => {
  const orphan = orphanCleanup(t);
  const f = fixture(t, { child: "normal", turns: [{ requests: [commandRequest], ending: "hold" }] }, { shortPath: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  assert.equal((await f.wait(row)).status, "blocked");
  const group1 = f.events().find((event) => event.type === "provider.spawned");
  assert(group1?.type === "provider.spawned");
  orphan(group1.pgid);
  const store = new Store(join(f.root, "store.sqlite"));
  t.after(() => store.close());
  store.insert({ ...row, status: "blocked", block_id: f.pane, event_seq: f.events().at(-1)!.seq, host_epoch: 1 });
  let e2: ReturnType<typeof startEpoch> | undefined;
  let raced = false;
  // Epoch 2 publishes its lease while the epoch 1 waiter captures the pane after judging epoch 1 dead.
  const rex: Rex = { ...f.rex, screen: async (block: string) => {
    if (!raced && readHostLease(f.hostDir)?.epoch === 1) {
      raced = true;
      e2 = startEpoch(t, f, 2);
      await until(() => readHostLease(f.hostDir)?.epoch === 2 ? true : undefined);
    }
    return f.rex.screen(block);
  } };
  const ctx: Ctx = { store, rex, stateDir: join(f.root, "state"), parentBlock: "parent", config: {} };
  await f.killHost();
  const outcome = await waitJob(ctx, row.id, "3s");
  assert.equal(raced, true);
  assert(e2);
  const scoped = await e2.ready();
  const group2 = scoped.find((event) => event.type === "provider.spawned");
  if (group2?.type === "provider.spawned") orphan(group2.pgid);
  assert.notEqual(outcome.status, "exited");
  let stored = store.get(row.id);
  assert.equal(stored.host_epoch, 2);
  assert.ok(["running", "blocked"].includes(stored.status), stored.status);
  // A second wait still does not report the running replacement exited.
  assert.notEqual((await waitJob(ctx, row.id, "1s")).status, "exited");

  // An outcome observed under epoch 1 that reaches the final write after the takeover is dropped.
  const proto = HostTransport.prototype as unknown as { wait: (...args: unknown[]) => Promise<unknown> };
  const realWait = proto.wait;
  stored = store.get(row.id);
  proto.wait = async () => ({ turn: 1, seq: stored.event_seq, status: "exited", detail: "host exited", requests: [], epoch: 1 });
  try {
    const stale = await waitJob(ctx, row.id, "1s");
    assert.notEqual(stale.status, "exited");
  } finally {
    proto.wait = realWait;
  }
  assert.notEqual(store.get(row.id).status, "exited");
  assert.equal(store.get(row.id).host_epoch, 2);
});

test("D09: a dead host's unfinished turn never takes a newer turn's report", async (t) => {
  const h = handJob(t);
  const accepted1 = new Date(Date.now() - 10_000).toISOString();
  const log1 = openEpoch(h.hostDir, 1, await deadIdentity(), accepted1);
  log1.append({ type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" }, accepted1);
  log1.append({ type: "turn.dispatching", turn: 1, commandId: "c1", epoch: 1 }, accepted1);
  log1.append({ type: "turn.started", turn: 1, nativeTurnId: "n1", effective: {} }, accepted1);
  // A later epoch ran turn 2, which wrote the shared result.md, then died too.
  const log2 = openEpoch(h.hostDir, 2, await deadIdentity());
  log2.append({ type: "turn.accepted", turn: 2, commandId: "c2", by: "cli" });
  log2.append({ type: "turn.dispatching", turn: 2, commandId: "c2", epoch: 2 });
  log2.append({ type: "turn.started", turn: 2, nativeTurnId: "n2", effective: {} });
  writeFileSync(join(h.jobDir, "result.md"), "turn 2's report\n");
  const outcome = await h.transport.wait(h.row({ turn: 1, sent_at: accepted1, host_epoch: 2 }), { timeoutMs: 1000 });
  assert.equal(outcome.status, "exited");
  assert.ok(!existsSync(h.transport.reportPath({ id: h.row().id }, 1)), "turn 2's bytes were saved as turn 1's report");

  // The turn's own snapshot is still used when it exists.
  mkdirSync(join(h.hostDir, "turns", "1"), { recursive: true });
  writeFileSync(h.transport.reportPath({ id: h.row().id }, 1), "turn 1's own report\n");
  assert.equal((await h.transport.wait(h.row({ turn: 1, sent_at: accepted1, host_epoch: 2 }), { timeoutMs: 1000 })).status, "done");
});

test("D09: a shutdown end event settles only against its own epoch, never reaping a later epoch's group", async (t) => {
  const h = handJob(t);
  const log1 = openEpoch(h.hostDir, 1, await deadIdentity());
  log1.append({ type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" });
  log1.append({ type: "turn.ended", turn: 1, status: "interrupted", report: null,
    failure: { class: "transport", message: "interrupted by CLI shutdown", code: SHUTDOWN_CODE, retryable: true } });
  const group = await liveGroup(t);
  const log2 = openEpoch(h.hostDir, 2, await deadIdentity());
  log2.append({ type: "provider.spawned", ...group });
  const outcome = await h.transport.wait(h.row({ turn: 1, host_epoch: 2 }), { timeoutMs: 500 });
  assert.notEqual(outcome.status, "cancelled");
  assert.ok(processInfo(group.pid), "epoch 2's provider group was reaped for epoch 1's shutdown");
});

test("D10: closing a settled epoch 1 observation never stops the epoch 2 that took over", async (t) => {
  const h = handJob(t);
  const log1 = openEpoch(h.hostDir, 1, await deadIdentity());
  log1.append({ type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" });
  const ended = log1.append({ type: "turn.ended", turn: 1, status: "completed", report: null });
  const me = { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt };
  publishHostLease(h.hostDir, claimHostEpoch(h.hostDir, 2, { ...me, socketPath: join(h.hostDir, "host-e2.sock") }));
  const settledRow = h.row({ status: "no_result", block_id: "block:w1", event_seq: ended.seq, finished_at: new Date().toISOString() });
  h.store.insert(settledRow);
  const proto = HostTransport.prototype as unknown as { stop: (...args: unknown[]) => Promise<unknown> };
  const realStop = proto.stop;
  let stops = 0;
  proto.stop = async function (this: HostTransport, ...args: unknown[]) {
    stops++;
    return realStop.apply(this, args);
  };
  try {
    const closed = await closeSettledPane(h.ctx, { ...settledRow, requests: [] });
    assert.equal(closed.pane, "none");
  } finally {
    proto.stop = realStop;
  }
  assert.equal(stops, 0, "a stop was sent for a newer epoch's host");
  assert.ok(!h.rex.calls.some((call) => call[0] === "close"), "the pane was closed");
  // The transport refuses too when it is told which epoch the caller observed.
  const transport = new HostTransport(h.rex, h.stateDir);
  let calls = 0;
  (transport as unknown as { call: () => Promise<unknown> }).call = async () => { calls++; return undefined; };
  assert.equal(await transport.stop(settledRow, 1), "unconfirmed");
  assert.equal(calls, 0);
});

test("D11: the provider's first session confirmation is logged even when it repeats the ID proposed at readiness", async (t) => {
  const f = fixture(t, { nativeSessionId: "same-session", identifyAfterOpen: "same-session", turns: [{ report: "one" }] }, { shortPath: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  const identified = await until(() => f.events().find((event) => event.type === "session.identified"));
  assert.equal(identified.type === "session.identified" && identified.nativeSessionId, "same-session");
  assert.equal((await f.wait(await f.send())).status, "done");
  assert.equal(kinds(f, "session.identified").length, 1, "a repeat is not logged again");
});

// PR 2 re-review: D03, D04, D06, D07, D08, D09, D10.

test("D03 re-review: a stale-lock reclaimer never moves a live or unverifiable owner's lock", async (t) => {
  const dir = join(tempHostDir(t, "rex-pack-lock-"), "job.dispatch.lock");
  // A live owner: this process, with its start time recorded.
  const first = await takeLock(dir);
  const owner = readLockClaim(dir);
  assert.equal(owner?.pid, process.pid);
  assert.match(owner?.startedAt ?? "", /.+/, "the owner records its start time");
  backdateClaim(dir, 31_000);
  let second: Awaited<ReturnType<typeof takeLock>> | undefined;
  const waiting = takeLock(dir).then((release) => { second = release; return release; });
  await sleep(500);
  assert.equal(second, undefined, "the second caller took a live owner's lock");
  assert.equal(readLockClaim(dir)?.claimId, owner?.claimId);
  assert.equal(first.held(), true, "the live owner still holds its lock");
  first();
  (await waiting)();
  assert.equal(readLockClaim(dir), null);

  // An owner whose liveness can't be checked (a live PID with an untagged start time that matches
  // neither reading) keeps the lock too.
  const unknown = seedClaim(dir, { pid: process.pid, startedAt: "Mon Jan  1 00:00:00 2001", ageMs: 31_000 });
  let taken = false;
  const blocked = takeLock(dir).then((release) => { taken = true; return release; });
  await sleep(500);
  assert.equal(taken, false, "a lock whose owner is unknown was reclaimed");
  assert.equal(readLockClaim(dir)?.claimId, unknown);
  dropClaim(dir);
  (await blocked)();
});

test("D03 re-review: reclaimers of a dead owner's lock take turns, and a lock taken away is no longer held", async (t) => {
  const dir = join(tempHostDir(t, "rex-pack-lock-"), "job.dispatch.lock");
  const dead = await deadIdentity();
  seedClaim(dir, { ...dead, ageMs: 31_000 });
  // Several callers race to reclaim it. Only one may hold the lock at a time.
  let holders = 0;
  let overlap = false;
  await Promise.all([1, 2, 3, 4].map(async () => {
    const release = await takeLock(dir);
    holders += 1;
    if (holders > 1) overlap = true;
    await sleep(150);
    assert.equal(release.held(), true, "a reclaimer moved a live holder's lock");
    holders -= 1;
    release();
  }));
  assert.equal(overlap, false, "two callers held the lock at once");
  // The dispatcher's ownership check sees a claim removed from under it.
  const release = await takeLock(dir);
  dropClaim(dir);
  assert.equal(release.held(), false);
  release();
});

test("D04 re-review: a claim can't skip an epoch, and a crash mid-claim leaves no partial claim", async (t) => {
  const hostDir = tempHostDir(t);
  const dead = await deadIdentity();
  const me = { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt };
  publishHostLease(hostDir, claimHostEpoch(hostDir, 1, { ...dead, socketPath: join(hostDir, "host.sock") }));
  assert.throws(() => claimHostEpoch(hostDir, 3, { ...me, socketPath: join(hostDir, "host-e3.sock") }), /epoch 2 was never claimed/);
  assert.deepEqual(claimedEpochs(hostDir), [1]);

  // The claim's bytes fail to land: no `2.lease` is left, empty or partial.
  const real = fs.writeFileSync;
  const fail = t.mock.method(fs, "writeFileSync", (path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (typeof path === "number") throw Object.assign(new Error("crash mid-claim"), { code: "EIO" });
    return (real as (...args: unknown[]) => void)(path, ...rest);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => claimHostEpoch(hostDir, 2, { ...me, socketPath: join(hostDir, "host-e2.sock") }), /crash mid-claim/);
  } finally {
    fail.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(!existsSync(epochLeasePath(hostDir, 2)), "a partial claim was left");
  assert.deepEqual(fs.readdirSync(join(hostDir, "epochs")), ["1.lease"], "the temp file was removed");
  // A temp file a crash left behind is not a claim either.
  writeFileSync(join(hostDir, "epochs", ".2.lease.leftover.tmp"), "");
  const two = claimHostEpoch(hostDir, 2, { ...me, socketPath: join(hostDir, "host-e2.sock") });
  assert.deepEqual(JSON.parse(readFileSync(epochLeasePath(hostDir, 2), "utf8")), two);
  assert.deepEqual(claimedEpochs(hostDir), [1, 2]);
});

test("D04 re-review: a later claimant can't publish between an earlier one's checks and its rename", async (t) => {
  const hostDir = tempHostDir(t);
  publishHostLease(hostDir, claimHostEpoch(hostDir, 1, { ...(await deadIdentity()), socketPath: join(hostDir, "host.sock") }));
  // Epoch 2's claimant (already dead by the time epoch 3 looks) publishes, pausing right before its rename.
  const two = claimHostEpoch(hostDir, 2, { ...(await deadIdentity()), socketPath: join(hostDir, "host-e2.sock") });
  const three = racer(t, hostDir, 3);
  const realRename = fs.renameSync;
  let paused = false;
  const spy = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (!paused && String(to) === join(hostDir, "lease.json")) {
      paused = true;
      three.blocked();
      assert.equal(three.published(), false, "epoch 3 published while epoch 2 was mid-publication");
    }
    return realRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    publishHostLease(hostDir, two);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(paused, true);
  const { code, output } = await three.result();
  assert.equal(code, 0, output);
  assert.equal(readHostLease(hostDir)?.epoch, 3, "the lease moved backward");
  assert.equal(readLockClaim(leaseLock(hostDir)), null, "the lease lock was released");
});

test("D06 re-review: takeover counts only committed frames and holds on a torn provider record", async (t) => {
  const me = { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: "/unused.sock" };
  const group = await liveGroup(t);
  const dead = await deadIdentity();
  const at = "2026-12-01T00:00:00.000Z";
  const spawned = JSON.stringify({ seq: 2, at, type: "provider.spawned", ...group });
  // A torn provider.spawned, cut before its pgid: the group may be running, and nothing names it.
  const tornSpawn = tempHostDir(t);
  openEpoch(tornSpawn, 1, dead);
  appendFileSync(join(tornSpawn, "events.jsonl"), spawned.slice(0, spawned.indexOf("pgid")));
  assert.throws(() => claimHostEpoch(tornSpawn, 2, me), /torn final log frame/);
  // The whole frame without its LF: its group is checked, and it is still running.
  const unterminated = tempHostDir(t);
  openEpoch(unterminated, 1, dead);
  appendFileSync(join(unterminated, "events.jsonl"), spawned);
  assert.throws(() => claimHostEpoch(unterminated, 2, me), new RegExp(`group ${group.pgid} \\(from a torn final log frame\\) is still running`));
  // A frame torn before its type, with no spawn committed: it could be the spawn.
  const untyped = tempHostDir(t);
  openEpoch(untyped, 1, dead);
  appendFileSync(join(untyped, "events.jsonl"), `{"seq":2,"at":"${at}"`);
  assert.throws(() => claimHostEpoch(untyped, 2, me), /torn final log frame/);
  // A committed spawn followed by an unterminated session.exited: repair drops the exit, so it proves nothing.
  const tornExit = tempHostDir(t);
  openEpoch(tornExit, 1, dead).append({ type: "provider.spawned", ...group });
  appendFileSync(join(tornExit, "events.jsonl"), JSON.stringify({ seq: 3, at, type: "session.exited", code: 0, stderrTail: "" }));
  assert.throws(() => claimHostEpoch(tornExit, 2, me), new RegExp(`group ${group.pgid} is still running`));
  assert.ok(!existsSync(epochLeasePath(tornExit, 2)));
  // Once the group is gone, the takeover goes ahead and repair cuts the torn exit.
  await killGroup(group.pgid);
  assert.equal(claimHostEpoch(tornExit, 2, me).epoch, 2);
  assert.equal(claimHostEpoch(unterminated, 2, me).epoch, 2);
});

test("D06 re-review: a replacement stays closed until it confirms the earlier model, and closes again on a late mismatch", async (t) => {
  for (const { ready, late, opens } of [
    { ready: null, late: "model-b", opens: false },
    { ready: null, late: "model-a", opens: true },
    { ready: "model-a", late: "model-b", opens: false },
  ]) {
    const f = fixture(t, { effectiveModel: "model-a", turns: [{ report: "one" }, { report: "two" }] }, { shortPath: true });
    assert.equal((await f.launch()).ok, true, f.screen());
    assert.equal((await f.wait(await f.send("first"))).status, "done");
    await f.killHost();
    writeFileSync(join(f.root, "fake.json"), JSON.stringify({
      effectiveModel: ready, identifyAfterOpen: "session-2", identifyEffectiveModel: late, identifyDelayMs: 400,
      turns: [{ report: "one" }, { report: "two" }],
    }));
    const e2 = startEpoch(t, f, 2);
    await e2.settled();
    const hello = () => rawRpc(join(f.hostDir, "host-e2.sock"), e2.token(), { op: "hello" });
    if (ready === null) {
      // Before the late identity arrives, the earlier model is unconfirmed: no input.
      assert.deepEqual(await hello(), { ok: true, value: { ready: false } }, JSON.stringify({ ready, late }));
      await assert.rejects(f.send("too early"), /has not confirmed it runs the earlier host's model-a/);
    }
    await until(() => f.events().find((event) => event.type === "session.identified" && event.nativeSessionId === "session-2"));
    await sleep(50);
    assert.deepEqual(await hello(), { ok: true, value: { ready: opens } }, JSON.stringify({ ready, late }));
    if (opens) {
      const row = await f.send("second");
      assert.equal(row.turn, 2);
    } else {
      await assert.rejects(f.send("second"), /runs model-b, not the earlier host's model-a/);
      assert.ok(!f.events().some((event) => event.type === "turn.accepted" && event.turn === 2), "turn 2 was accepted");
    }
  }
});

test("D07 re-review: a follow-up is refused while an earlier send's outcome is unknown, and the pending ID is kept", async (t) => {
  const h = handJob(t);
  const log = openEpoch(h.hostDir, 1, { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt });
  h.store.insert(h.row({ status: "running", block_id: "block:w1", pending_command_id: "steer-unknown" }));
  await assert.rejects(followUp(h.ctx, h.row().id, "another message"), /previous send has an unknown outcome; wait or inspect/);
  assert.equal(h.store.get(h.row().id).pending_command_id, "steer-unknown", "the unresolved command ID was replaced or cleared");
  // Once the log shows the first command was taken, the field clears and sends are allowed again.
  log.append({ type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" });
  log.append({ type: "turn.steered", turn: 1, commandId: "steer-unknown", nativeTurnId: "n1" });
  // (This host has no socket, so the new send itself fails, but it was attempted under its own ID.)
  await assert.rejects(followUp(h.ctx, h.row().id, "another message"), (error: Error) => !/previous send has an unknown outcome/.test(error.message));
  assert.notEqual(h.store.get(h.row().id).pending_command_id, "steer-unknown");
});

test("D08 re-review: a takeover can't publish between a waiter's final lease check and its row write", async (t) => {
  const h = handJob(t);
  const log1 = openEpoch(h.hostDir, 1, await deadIdentity());
  log1.append({ type: "session.ready", model: "m", account: null, effective: {}, nativeSessionId: "session-1" });
  const accepted = log1.append({ type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" });
  h.store.insert(h.row({ event_seq: accepted.seq, native_session_id: "session-1" }));
  const takeover = racer(t, h.hostDir, 2);
  const realUpdate = h.store.updateIf.bind(h.store);
  let raced = false;
  h.store.updateIf = (...args: Parameters<Store["updateIf"]>) => {
    if (!raced && args[2].status === "exited") {
      raced = true;
      // Epoch 2 tries to publish now, right after the final lease check.
      takeover.blocked();
      const written = realUpdate(...args);
      assert.equal(takeover.published(), false, "epoch 2 published between the lease check and the row write");
      return written;
    }
    return realUpdate(...args);
  };
  const outcome = await waitJob(h.ctx, h.row().id, "2s");
  assert.equal(raced, true);
  assert.equal(outcome.status, "exited");
  const { code, output } = await takeover.result();
  assert.equal(code, 0, output);
  const stored = h.store.get(h.row().id);
  // The observation is wholly epoch 1's: epoch 2 published only after the write.
  assert.equal(stored.host_epoch, 1);
  assert.equal(stored.native_session_id, "session-1");
});

test("D09 re-review: a turn ended by an earlier epoch's shutdown settles once every host is gone", async (t) => {
  for (const [code, status] of [[PANE_SHUTDOWN_CODE, "exited"], [SHUTDOWN_CODE, "cancelled"]] as const) {
    const h = handJob(t);
    const log1 = openEpoch(h.hostDir, 1, await deadIdentity());
    log1.append({ type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" });
    const ended = log1.append({ type: "turn.ended", turn: 1, status: "interrupted", report: null,
      failure: { class: "transport", message: "the worker pane closed", code, retryable: true } });
    openEpoch(h.hostDir, 2, await deadIdentity());
    h.store.insert(h.row({ turn: 1, event_seq: ended.seq, host_epoch: 1 }));
    const first = await waitJob(h.ctx, h.row().id, "1s");
    assert.equal(first.status, status, code);
    const stored = h.store.get(h.row().id);
    assert.equal(stored.status, status);
    assert.equal(stored.host_epoch, 2, "the write is fenced to the current epoch");
    assert.equal((await waitJob(h.ctx, h.row().id, "1s")).status, status);
  }
  // A live current epoch, or a newer turn, keeps the turn running as before.
  const h = handJob(t);
  const log1 = openEpoch(h.hostDir, 1, await deadIdentity());
  log1.append({ type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" });
  const ended = log1.append({ type: "turn.ended", turn: 1, status: "interrupted", report: null,
    failure: { class: "transport", message: "the worker pane closed", code: PANE_SHUTDOWN_CODE, retryable: true } });
  openEpoch(h.hostDir, 2, { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt });
  const outcome = await h.transport.wait(h.row({ turn: 1, event_seq: ended.seq, host_epoch: 2 }), { timeoutMs: 300 });
  assert.equal(outcome.status, "running");
});

test("D10 re-review: closing an epoch 1 observation never stops epoch 2, even after another waiter moved the row to it", async (t) => {
  const h = handJob(t);
  const log1 = openEpoch(h.hostDir, 1, await deadIdentity());
  log1.append({ type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" });
  const ended = log1.append({ type: "turn.ended", turn: 1, status: "completed", report: null });
  const me = { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt };
  openEpoch(h.hostDir, 2, me);
  const observed = h.row({ status: "no_result", block_id: "block:w1", event_seq: ended.seq, finished_at: new Date().toISOString(), host_epoch: 1 });
  // Another waiter already refreshed the stored row to epoch 2.
  h.store.insert({ ...observed, host_epoch: 2 });
  const proto = HostTransport.prototype as unknown as { stop: (...args: unknown[]) => Promise<unknown> };
  const realStop = proto.stop;
  let stops = 0;
  proto.stop = async function (this: HostTransport, ...args: unknown[]) {
    stops++;
    return realStop.apply(this, args);
  };
  try {
    const closed = await closeSettledPane(h.ctx, { ...observed, requests: [] });
    assert.equal(closed.pane, "none");
  } finally {
    proto.stop = realStop;
  }
  assert.equal(stops, 0, "epoch 1's settled close stopped epoch 2's host");
  assert.ok(!h.rex.calls.some((call) => call[0] === "close"), "the pane was closed");
});


// --- PR 3: usage-limit waits, transient backoff, and the silent-turn probe ---

const usageLimit = { class: "usage_limit", code: "fake-limit", message: "You've hit your limit", retryable: true };
const overloaded = { class: "overloaded", code: "529", message: "Overloaded", retryable: true };
const dropped = { class: "transport", code: null, message: "stream dropped", retryable: true };
const identity = { accountFingerprint: "a".repeat(64), effectiveModel: "fake-model-1" };

type Ev<T extends LogEvent["type"]> = Extract<LogEvent, { type: T }>;
function ofType<T extends LogEvent["type"]>(events: LogEvent[], type: T): Ev<T>[] {
  return events.filter((event): event is Ev<T> => event.type === type);
}

test("usage limit: a confirmed turn waits with one turn.waiting, wait returns at once, and the wakeup sends the fixed nudge", async (t) => {
  const f = fixture(t, {
    ...identity, confirmTurn: "immediate", verifyIdentityResult: identity,
    turns: [{ failAfterConfirm: usageLimit, resetInMs: 1500 }, { report: "continued: {text}" }],
  });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send("the brief", "brief-1");
  const started = Date.now();
  const waited = await f.wait(row, 20_000);
  // The wait comes back as soon as the turn is waiting, long before its timeout or the reset.
  assert(Date.now() - started < 3000, `wait took ${Date.now() - started} ms`);
  assert.equal(waited.status, "waiting");
  assert.equal(waited.waitReason, "usage_limit");
  assert.deepEqual(waited.failure && { ...waited.failure, resetAt: undefined }, { ...usageLimit, resetAt: undefined });
  const waiting = ofType(f.events(), "turn.waiting");
  assert.equal(waiting.length, 1);
  const [w] = waiting;
  assert(w);
  assert.equal(waited.resetAt, w.resetAt);
  assert.deepEqual([w.turn, w.rootTurn, w.reason, w.attempt], [1, 1, "usage_limit", 1]);
  assert.equal(w.failure.resetAt, w.resetAt);
  assert.equal(w.continuationId, deterministicContinuationId(f.job.id, 1, "usage_limit", w.failure.resetAt!));
  // A wait never settles the turn as failed first.
  assert.deepEqual(ofType(f.events(), "turn.ended").filter((event) => event.turn === 1), []);
  // The pane shows the countdown while it waits.
  await until(() => f.screen().includes("Usage limit reached: You've hit your limit") || undefined);

  // Only the continuation may follow a waiting turn.
  await assert.rejects(f.send("unrelated", "other-1"), /waiting for the usage limit to reset/);

  const continued = await until(() => ofType(f.events(), "turn.accepted").find((event) => event.turn === 2));
  assert(Date.parse(continued.at) >= Date.parse(w.resetAt), `${continued.at} < ${w.resetAt}`);
  assert.deepEqual(
    [continued.by, continued.rootTurn, continued.sourceTurn, continued.continuationId, continued.commandId],
    ["retry", 1, 1, w.continuationId, w.continuationId],
  );
  assert.equal(readFileSync(turnInputPath(f.hostDir, 2), "utf8"), USAGE_LIMIT_NUDGE);
  const done = await f.wait({ ...row, status: "waiting" });
  assert.deepEqual([done.status, done.continuationTurn, done.turn], ["done", 2, 2]);
  assert.equal(f.report(2), `continued: ${USAGE_LIMIT_NUDGE}`);
  // Turn 1 never ended; turn 2 ended once.
  assert.deepEqual(ofType(f.events(), "turn.ended").map((event) => [event.turn, event.status]), [[2, "completed"]]);
});

test("usage limit: a wait with no reset time, an overdue reset, or retries turned off fails at once", async (t) => {
  for (const [label, script, retry] of [
    ["no reset", { confirmTurn: "immediate", turns: [{ failAfterConfirm: usageLimit }] }, true],
    ["overdue", { confirmTurn: "immediate", turns: [{ failAfterConfirm: usageLimit, resetInMs: -25 * 60 * 60 * 1000 }] }, true],
    ["retry off", { confirmTurn: "immediate", turns: [{ failAfterConfirm: usageLimit, resetInMs: 1000 }] }, false],
  ] as const) {
    const f = fixture(t, script);
    if (!retry) {
      // The same launch the CLI makes for --no-retry-usage-limits.
      const worker = { ...resolveWorker("codex", {}, undefined, undefined, undefined, undefined, { usageLimits: false }), command: process.execPath };
      assert.equal((await f.transport.launch(f.job, {
        worker, trust: true, trustHooks: false, timeoutMs: 8000, anchor: "parent", split: "right",
        opened: (block) => { f.job.block_id = block; },
      })).ok, true, f.screen());
    } else {
      assert.equal((await f.launch()).ok, true, f.screen());
    }
    const row = await f.send();
    const waited = await f.wait(row, 5000);
    assert.equal(waited.status, "error", label);
    assert.equal(waited.failure?.class, "usage_limit", label);
    assert.deepEqual(ofType(f.events(), "turn.waiting"), [], label);
    assert.deepEqual(ofType(f.events(), "turn.accepted").map((event) => event.turn), [1], label);
  }
});

test("usage limit: an account or model change at wakeup ends the turn without sending the continuation", async (t) => {
  for (const [changed, why] of [
    [{ ...identity, accountFingerprint: "b".repeat(64) }, /not continued: the provider is no longer signed in to the same account/],
    [{ ...identity, effectiveModel: "fake-model-2" }, /not continued: the provider no longer runs fake-model-1/],
  ] as const) {
    const f = fixture(t, {
      ...identity, confirmTurn: "immediate", verifyIdentityResult: changed,
      turns: [{ failAfterConfirm: usageLimit, resetInMs: 300 }, { report: "must not run" }],
    });
    assert.equal((await f.launch()).ok, true, f.screen());
    const row = await f.send();
    assert.equal((await f.wait(row)).status, "waiting");
    const ended = await until(() => ofType(f.events(), "turn.ended").find((event) => event.turn === 1));
    assert.equal(ended.status, "failed");
    assert.match(ended.failure?.message ?? "", why);
    assert.equal(ended.failure?.class, "usage_limit");
    const after = await f.wait({ ...row, status: "waiting" });
    assert.deepEqual([after.status, after.turn, after.continuationTurn], ["error", 1, undefined]);
    assert.deepEqual(ofType(f.events(), "turn.accepted").map((event) => event.turn), [1]);
    assert.equal(existsSync(turnInputPath(f.hostDir, 2)), false);
  }
});

test("usage limit: stopping the host during a wait ends the turn and the wakeup never fires", async (t) => {
  const f = fixture(t, {
    ...identity, verifyIdentityResult: identity, confirmTurn: "immediate", turns: [{ failAfterConfirm: usageLimit, resetInMs: 800 }, { report: "must not run" }],
  });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  assert.equal((await f.wait(row)).status, "waiting");
  assert.equal(await f.transport.stop(f.job), "closed");
  const ended = ofType(f.events(), "turn.ended");
  assert.deepEqual(ended.map((event) => [event.turn, event.status]), [[1, "interrupted"]]);
  await sleep(1200);
  assert.deepEqual(ofType(f.events(), "turn.accepted").map((event) => event.turn), [1]);
});

test("transient backoff: overloaded and dropped-stream turns retry with the transient nudge and succeed", async (t) => {
  const f = fixture(t, {
    confirmTurn: "immediate",
    turns: [{ failAfterConfirm: overloaded }, { failAfterConfirm: dropped }, { report: "third time: {text}" }],
  }, { env: { REX_PACK_FAKE_BACKOFF_MS: "30,60" } });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send("the brief", "brief-1");
  const done = await f.wait(row);
  assert.deepEqual([done.status, done.turn, done.continuationTurn], ["done", 3, 3]);
  assert.equal(f.report(3), `third time: ${TRANSIENT_NUDGE}`);
  const waits = ofType(f.events(), "turn.waiting");
  assert.deepEqual(waits.map((event) => [event.turn, event.rootTurn, event.reason, event.attempt, event.failure.class]),
    [[1, 1, "backoff", 1, "overloaded"], [2, 1, "backoff", 2, "transport"]]);
  assert.deepEqual(waits.map((event) => event.continuationId), [
    deterministicContinuationId(f.job.id, 1, "backoff", "1"), deterministicContinuationId(f.job.id, 2, "backoff", "2"),
  ]);
  const accepted = ofType(f.events(), "turn.accepted");
  assert.deepEqual(accepted.map((event) => [event.turn, event.by, event.rootTurn, event.sourceTurn]),
    [[1, "cli", undefined, undefined], [2, "retry", 1, 1], [3, "retry", 1, 2]]);
  // The delays between failure and retry follow the schedule.
  const gap = (turn: number) => Date.parse(accepted[turn]!.at) - Date.parse(waits[turn - 1]!.at);
  assert(gap(1) >= 30 && gap(2) >= 60, `${gap(1)} ${gap(2)}`);
  assert.deepEqual(ofType(f.events(), "turn.ended").map((event) => [event.turn, event.status]), [[3, "completed"]]);
});

test("transient backoff: five retries are the limit, then the turn fails once with how many were tried", async (t) => {
  const f = fixture(t, {
    confirmTurn: "immediate", turns: Array.from({ length: 7 }, () => ({ failAfterConfirm: overloaded })),
  }, { env: { REX_PACK_FAKE_BACKOFF_MS: "5" } });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  const failed = await f.wait(row);
  assert.deepEqual([failed.status, failed.turn, failed.continuationTurn], ["error", 6, 6]);
  assert.equal(failed.failure?.class, "overloaded");
  assert.match(failed.failure?.message ?? "", /Overloaded \(gave up after 5 automatic retries\)/);
  assert.deepEqual(ofType(f.events(), "turn.waiting").map((event) => event.attempt), [1, 2, 3, 4, 5]);
  assert.deepEqual(ofType(f.events(), "turn.ended").map((event) => [event.turn, event.status]), [[6, "failed"]]);
  assert.deepEqual(ofType(f.events(), "turn.accepted").map((event) => event.turn), [1, 2, 3, 4, 5, 6]);
});

test("no automatic retry on an unusable runtime, an unconfirmed dispatch, or a non-retryable failure", async (t) => {
  for (const [label, script] of [
    ["unusable", { usable: false, confirmTurn: "immediate", turns: [{ failAfterConfirm: overloaded }, {}] }],
    ["unusable after turn 1", { unusableAfterTurn: 1, confirmTurn: "immediate", turns: [{ failAfterConfirm: dropped }, {}] }],
    ["start failure", { turns: [{ startFailure: overloaded }, {}] }],
    ["start failure, usage limit", { turns: [{ startFailure: { ...usageLimit, resetAt: new Date(Date.now() + 1000).toISOString() } }, {}] }],
    ["not retryable", { confirmTurn: "immediate", turns: [{ failAfterConfirm: { ...overloaded, retryable: false } }, {}] }],
    ["sign in", { confirmTurn: "immediate", turns: [{ failAfterConfirm: { class: "sign_in", code: null, message: "signed out", retryable: false } }, {}] }],
  ] as const) {
    const f = fixture(t, script, { env: { REX_PACK_FAKE_BACKOFF_MS: "5" } });
    assert.equal((await f.launch()).ok, true, f.screen());
    const row = await f.send();
    const waited = await f.wait(row);
    assert.equal(waited.status, "error", label);
    await sleep(100);
    assert.deepEqual(ofType(f.events(), "turn.waiting"), [], label);
    assert.deepEqual(ofType(f.events(), "turn.accepted").map((event) => event.turn), [1], label);
    assert.deepEqual(ofType(f.events(), "turn.ended").map((event) => [event.turn, event.status]), [[1, "failed"]], label);
  }
});

test("silent-turn probe: an active or blocked answer keeps the turn alive without a retry", async (t) => {
  const f = fixture(t, {
    confirmTurn: "immediate",
    turns: [
      { delayMs: 900, report: "first", probe: { state: "active", detail: "still thinking" } },
      { delayMs: 900, report: "second", probe: { state: "blocked", detail: "waiting on a tool" } },
    ],
  }, { env: { REX_PACK_FAKE_QUIET_PROBE_MS: "200" } });
  assert.equal((await f.launch()).ok, true, f.screen());
  for (const [turn, state] of [[1, "active"], [2, "blocked"]] as const) {
    const row = await f.send();
    const done = await f.wait(row);
    assert.deepEqual([done.status, done.turn], ["done", turn]);
    const probes = ofType(f.events(), "turn.probed").filter((event) => event.turn === turn);
    assert(probes.length >= 1, `turn ${turn} was never probed`);
    for (const probe of probes) {
      assert.equal(probe.state, state);
      assert(probe.quietMs >= 200, String(probe.quietMs));
    }
  }
  assert.deepEqual(ofType(f.events(), "turn.waiting"), []);
  assert.deepEqual(ofType(f.events(), "turn.accepted").map((event) => event.by), ["cli", "cli"]);
});

test("silent-turn probe: a confirmed retryable failure is retried with backoff", async (t) => {
  const f = fixture(t, {
    confirmTurn: "immediate",
    turns: [
      { ending: "hold", probe: { state: "failed", detail: "stream went quiet", failure: dropped } },
      { report: "recovered" },
    ],
  }, { env: { REX_PACK_FAKE_QUIET_PROBE_MS: "200", REX_PACK_FAKE_BACKOFF_MS: "20" } });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  const done = await f.wait(row);
  assert.deepEqual([done.status, done.turn, done.continuationTurn], ["done", 2, 2]);
  const [probe] = ofType(f.events(), "turn.probed");
  assert.deepEqual([probe?.turn, probe?.state, probe?.detail], [1, "failed", "stream went quiet"]);
  const [waiting] = ofType(f.events(), "turn.waiting");
  assert.deepEqual([waiting?.turn, waiting?.reason, waiting?.failure.class], [1, "backoff", "transport"]);
  assert(probe && waiting && probe.seq < waiting.seq);
  assert.deepEqual(ofType(f.events(), "turn.ended").map((event) => [event.turn, event.status]), [[2, "completed"]]);
});

// --- PR 3 review fixes (P3-01 to P3-09) ---

test("P3-01: a pinned wait returns its own continuation's outcome, never a later follow-up's", async (t) => {
  const h = handJob(t);
  const log1 = openEpoch(h.hostDir, 1, await deadIdentity());
  log1.append({ type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" });
  const waitId = deterministicContinuationId(h.row().id, 1, "backoff", "1");
  log1.append({ type: "turn.waiting", turn: 1, rootTurn: 1, reason: "backoff", resetAt: new Date().toISOString(),
    attempt: 1, continuationId: waitId, failure: { class: "overloaded", code: "529", message: "Overloaded", retryable: true } });
  const accepted2 = log1.append({ type: "turn.accepted", turn: 2, commandId: waitId, by: "retry", rootTurn: 1, sourceTurn: 1, continuationId: waitId });
  log1.append({ type: "turn.ended", turn: 2, status: "completed", report: { sha256: "0".repeat(64), mtime: Date.now() } });
  mkdirSync(join(h.hostDir, "turns", "2"), { recursive: true });
  writeFileSync(join(h.hostDir, "turns", "2", "result.md"), "turn 2 report");
  // An unrelated follow-up already moved the stored row to turn 3, which ended with its own report.
  const accepted3 = log1.append({ type: "turn.accepted", turn: 3, commandId: "c3", by: "cli" });
  const ended3 = log1.append({ type: "turn.ended", turn: 3, status: "completed", report: { sha256: "1".repeat(64), mtime: Date.now() } });
  mkdirSync(join(h.hostDir, "turns", "3"), { recursive: true });
  writeFileSync(join(h.hostDir, "turns", "3", "result.md"), "turn 3 report");
  h.store.insert(h.row({ status: "done", turn: 3, command_id: "c3", event_seq: ended3.seq, sent_at: accepted3.at, finished_at: new Date().toISOString() }));

  // The caller pinned turn 1 (as `run` does with its launch row).
  const pinned = h.row({ status: "running", turn: 1, command_id: "c1", event_seq: 1 });
  const observed = await waitJob(h.ctx, pinned, "2s");
  assert.deepEqual([observed.turn, observed.status, observed.command_id, observed.sent_at], [2, "done", waitId, accepted2.at]);
  assert.match(result(h.ctx, observed).text ?? "", /turn 2 report$/);
  // The stored row still belongs to the follow-up.
  assert.deepEqual([h.store.get(h.row().id).turn, h.store.get(h.row().id).status], [3, "done"]);
});

test("P3-02: a usage-limit wait needs a known account and model, and the wakeup a confirmed match", async (t) => {
  // No account fingerprint, or no model, when the turn failed: there is nothing to verify against.
  for (const [label, script] of [
    ["no account", { effectiveModel: identity.effectiveModel, verifyIdentityResult: identity }],
    ["no model", { accountFingerprint: identity.accountFingerprint, model: null, verifyIdentityResult: identity }],
    ["no verifyIdentity", { ...identity }],
  ] as const) {
    const f = fixture(t, { ...script, confirmTurn: "immediate", turns: [{ failAfterConfirm: usageLimit, resetInMs: 200 }, { report: "must not run" }] });
    assert.equal((await f.launch()).ok, true, f.screen());
    const waited = await f.wait(await f.send(), 5000);
    assert.deepEqual([waited.status, waited.failure?.class], ["error", "usage_limit"], label);
    await sleep(400);
    assert.deepEqual(ofType(f.events(), "turn.waiting"), [], label);
    assert.deepEqual(ofType(f.events(), "turn.accepted").map((event) => event.turn), [1], label);
  }
  // The provider can't say who it is now, or the turn moved to another model mid-turn.
  for (const [label, script, why] of [
    ["unverified account", { verifyIdentityResult: { ...identity, accountFingerprint: null } }, /not continued: could not confirm the provider account/],
    ["unverified model", { verifyIdentityResult: { ...identity, effectiveModel: null } }, /not continued: could not confirm the provider model/],
    ["turn model event", { verifyIdentityResult: identity, model: "fake-model-2" }, /not continued: the provider no longer runs fake-model-2/],
  ] as const) {
    const { model: turnModel, ...rest } = script as { model?: string; verifyIdentityResult: unknown };
    const f = fixture(t, {
      ...identity, ...rest, confirmTurn: "immediate",
      turns: [{ failAfterConfirm: usageLimit, resetInMs: 200, ...(turnModel ? { model: turnModel } : {}) }, { report: "must not run" }],
    });
    assert.equal((await f.launch()).ok, true, f.screen());
    assert.equal((await f.wait(await f.send())).status, "waiting", label);
    const ended = await until(() => ofType(f.events(), "turn.ended").find((event) => event.turn === 1));
    assert.equal(ended.status, "failed", label);
    assert.match(ended.failure?.message ?? "", why, label);
    assert.deepEqual(ofType(f.events(), "turn.accepted").map((event) => event.turn), [1], label);
  }
});

test("P3-03: one usage-limit reset gets one attempt per root turn; only a later reset waits again", async (t) => {
  // The same reset, already a second overdue, on every failure: one continuation, then the turn fails.
  const stale = new Date(Date.now() - 1000).toISOString();
  const f = fixture(t, {
    ...identity, verifyIdentityResult: identity, confirmTurn: "immediate",
    turns: Array.from({ length: 7 }, () => ({ failAfterConfirm: { ...usageLimit, resetAt: stale } })),
  });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  await until(() => ofType(f.events(), "turn.ended")[0]);
  await sleep(300);
  const waits = ofType(f.events(), "turn.waiting");
  assert.deepEqual(waits.map((event) => [event.turn, event.rootTurn]), [[1, 1]]);
  assert.equal(waits[0]?.continuationId, deterministicContinuationId(f.job.id, 1, "usage_limit", stale));
  assert.deepEqual(ofType(f.events(), "turn.accepted").map((event) => [event.turn, event.rootTurn]), [[1, undefined], [2, 1]]);
  assert.deepEqual(ofType(f.events(), "turn.ended").map((event) => [event.turn, event.status]), [[2, "failed"]]);
  assert.equal((await f.wait({ ...row, status: "waiting" })).status, "error");

  // A strictly later reset on the continuation is a new window: it waits once more.
  const g = fixture(t, {
    ...identity, verifyIdentityResult: identity, confirmTurn: "immediate",
    turns: [
      { failAfterConfirm: { ...usageLimit, resetAt: stale } },
      { failAfterConfirm: usageLimit, resetInMs: 200 },
      { report: "third: {text}" },
    ],
  });
  assert.equal((await g.launch()).ok, true, g.screen());
  const second = await g.send();
  await until(() => ofType(g.events(), "turn.ended").find((event) => event.turn === 3));
  const later = ofType(g.events(), "turn.waiting");
  assert.deepEqual(later.map((event) => [event.turn, event.rootTurn, event.attempt]), [[1, 1, 1], [2, 1, 2]]);
  assert.notEqual(later[0]?.continuationId, later[1]?.continuationId);
  assert.deepEqual((await g.wait({ ...second, status: "waiting" })).status, "done");
});

test("P3-05: a backoff continuation held past the budget at dispatch is never sent", async (t) => {
  const f = fixture(t, {
    confirmTurn: "immediate", turns: [{ failAfterConfirm: overloaded }, { report: "must not run" }],
  }, { env: { REX_PACK_FAKE_BACKOFF_MS: "100", REX_PACK_FAKE_BACKOFF_BUDGET_MS: "300" }, shortPath: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  const waiting = await until(() => ofType(f.events(), "turn.waiting")[0]);
  // Something else holds the dispatch critical section past the budget's end.
  const release = await takeLock(dispatchLockDirectory(join(f.root, "state"), f.job.id));
  let released = false;
  t.after(() => { if (!released) release(); });
  await until(() => ofType(f.events(), "turn.accepted").find((event) => event.turn === 2));
  await sleep(Math.max(0, Date.parse(waiting.at) + 500 - Date.now()));
  release();
  released = true;
  const ended = await until(() => ofType(f.events(), "turn.ended").find((event) => event.turn === 2));
  assert.equal(ended.status, "failed");
  assert.match(ended.failure?.message ?? "", /not continued: the automatic retry budget ran out/);
  assert.ok(!f.events().some((event) => event.type === "turn.dispatching" && event.turn === 2), "turn 2 was dispatched");
  assert.ok(!existsSync(join(f.jobDir, "result.md")), "the provider ran turn 2");
  assert.equal((await f.wait({ ...row, status: "waiting" })).status, "error");
});

test("P3-05: a fresh report that lands while the continuation waits for dispatch settles done, never overwritten", async (t) => {
  const f = fixture(t, {
    confirmTurn: "immediate", turns: [{ failAfterConfirm: overloaded }, { report: "must not run" }],
  }, { env: { REX_PACK_FAKE_BACKOFF_MS: "100" }, shortPath: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  await until(() => ofType(f.events(), "turn.waiting")[0]);
  const release = await takeLock(dispatchLockDirectory(join(f.root, "state"), f.job.id));
  let released = false;
  t.after(() => { if (!released) release(); });
  await until(() => ofType(f.events(), "turn.accepted").find((event) => event.turn === 2));
  await sleep(20);
  writeFileSync(join(f.jobDir, "result.md"), "the worker's own report");
  release();
  released = true;
  const ended = await until(() => ofType(f.events(), "turn.ended").find((event) => event.turn === 2));
  assert.equal(ended.status, "completed");
  assert.ok(ended.report, "the report was not snapshotted");
  assert.ok(!f.events().some((event) => event.type === "turn.dispatching" && event.turn === 2), "turn 2 was dispatched");
  const done = await f.wait({ ...row, status: "waiting" });
  assert.deepEqual([done.status, done.turn], ["done", 2]);
  assert.equal(f.report(2), "the worker's own report");
  assert.equal(readFileSync(join(f.jobDir, "result.md"), "utf8"), "the worker's own report");
});

test("P3-06: a probe that confirms a failure always settles the turn, retryable or not", async (t) => {
  for (const [label, probe, failureClass] of [
    ["sign in", { state: "failed", detail: "signed out", failure: { class: "sign_in", code: null, message: "signed out", retryable: false } }, "sign_in"],
    ["no reason", { state: "failed", detail: "Codex reports the turn was interrupted" }, "provider"],
  ] as const) {
    const f = fixture(t, {
      confirmTurn: "immediate", turns: [{ ending: "hold", probe }, { report: "next" }],
    }, { env: { REX_PACK_FAKE_QUIET_PROBE_MS: "200", REX_PACK_FAKE_BACKOFF_MS: "20" } });
    assert.equal((await f.launch()).ok, true, f.screen());
    const failed = await f.wait(await f.send());
    assert.deepEqual([failed.status, failed.turn, failed.failure?.class], ["error", 1, failureClass], label);
    assert.deepEqual(ofType(f.events(), "turn.ended").map((event) => [event.turn, event.status]), [[1, "failed"]], label);
    assert.deepEqual(ofType(f.events(), "turn.waiting"), [], label);
    // The host is idle again and takes the next turn.
    assert.equal((await f.wait(await f.send())).status, "done", label);
  }
});

test("P3-08: a turn being interrupted is never retried, after a probe or an ordinary failure", async (t) => {
  for (const [label, step] of [
    ["probe", { ending: "hold", ignoreInterrupt: true, probe: { state: "failed", detail: "overloaded", failure: overloaded } }],
    ["ordinary failure", { failAfterConfirm: overloaded, failAfterMs: 500, ignoreInterrupt: true }],
  ] as const) {
    const f = fixture(t, {
      confirmTurn: "immediate", turns: [step, { report: "must not run" }],
    }, { env: { REX_PACK_FAKE_QUIET_PROBE_MS: "300", REX_PACK_FAKE_BACKOFF_MS: "20" } });
    assert.equal((await f.launch()).ok, true, f.screen());
    const row = await f.send();
    await until(() => ofType(f.events(), "turn.started")[0]);
    await f.rpc({ op: "interrupt" });
    const failed = await f.wait(row);
    assert.deepEqual([failed.status, failed.turn, failed.failure?.class], ["error", 1, "overloaded"], label);
    await sleep(200);
    assert.deepEqual(ofType(f.events(), "turn.waiting"), [], label);
    assert.deepEqual(ofType(f.events(), "turn.accepted").map((event) => event.turn), [1], label);
  }
});

test("P3-09: a replacement takes input after a retried turn's continuation chain ended", async (t) => {
  const f = fixture(t, {
    confirmTurn: "immediate", turns: [{ failAfterConfirm: overloaded }, { report: "retried" }, { report: "third" }],
  }, { env: { REX_PACK_FAKE_BACKOFF_MS: "20" }, shortPath: true });
  assert.equal((await f.launch()).ok, true, f.screen());
  const done = await f.wait(await f.send());
  assert.deepEqual([done.status, done.turn], ["done", 2]);
  await f.killHost();
  const e2 = startEpoch(t, f, 2);
  await e2.settled();
  assert.deepEqual(await rawRpc(join(f.hostDir, "host-e2.sock"), e2.token(), { op: "hello" }), { ok: true, value: { ready: true } });
  const third = await f.send("third");
  assert.equal(third.turn, 3);
});
