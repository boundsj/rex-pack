// Host durability across real processes: the built host entrypoint, the fake-provider host, Unix
// sockets, events.jsonl, the SQLite lock registry, and a python PTY bridge.
import assert from "node:assert/strict";
import { type ChildProcess, type ChildProcessWithoutNullStreams, fork, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs, {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createConnection } from "node:net";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Config } from "../../src/config.ts";
import { removeLiveFiles, socketIdentity } from "../../src/host/control.ts";
import { EventLog, StaleEpochError } from "../../src/host/eventlog.ts";
import { CONTINUE_NUDGE, deterministicContinuationId, RESUME_NUDGE, STOPPED } from "../../src/host/retry.ts";
import {
  assertSupportedProtocol,
  claimHostEpoch,
  dispatchLockDirectory,
  eventsForEpoch,
  hostDirectory,
  hostLiveness,
  isJobId,
  LegacyHostError,
  publishHostLease,
  readEpochClaim,
  readHostLease,
  readStopIntent,
  socketFor,
  stopKey,
  stopRecordPath,
  takeJobLock,
  turnInputPath,
  writeStopIntent,
} from "../../src/host/state.ts";
import { recover } from "../../src/jobs.ts";
import { listJobs } from "../../src/ops.ts";
import { HOST_PROTOCOL_VERSION, type LogEvent } from "../../src/protocol/host.ts";
import { evaluateResume } from "../../src/resume.ts";
import type { OpenPane, Rex } from "../../src/rex.ts";
import { Job, Store } from "../../src/store.ts";
import { LOCK_REGISTRY_FILE, readLockClaim, takeLock, takeLockSync, tryTakeLockSync } from "../../src/sys/locks.ts";
import { processInfo } from "../../src/sys/process.ts";
import { HostTransport, type ResumePlan } from "../../src/transports/host.ts";
import { displayWidth, stripTerminalEscapes } from "../../src/ui/format.ts";
import { resolveWorker } from "../../src/workers.ts";
import { FAKE_HOST, fakeHostArgs } from "../helpers/fake-host.ts";
import type { ChildCommand, ChildEvent } from "../helpers/lock-child.ts";
import { backdateClaim, seedClaim } from "../helpers/lock-registry.ts";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const DIST_HOST = join(REPO, "dist", "host", "main.js");
const LOCK_CHILD = join(REPO, "test", "helpers", "lock-child.ts");
const TS_ARGS = ["--experimental-strip-types", "--no-warnings"];
const HAS_PTY = spawnSync("python3", ["-c", "import pty"]).status === 0;

// Like host.test.ts's bridge, plus SIGUSR1: resize the PTY to REX_PACK_TEST_PTY_RESIZE columns and SIGWINCH the host.
const PTY_BRIDGE = `
import errno, fcntl, os, pty, select, signal, struct, subprocess, sys, termios
master, slave = pty.openpty()
name = os.ttyname(slave)
def size(cols):
    fd = os.open(name, os.O_RDWR | os.O_NOCTTY)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, cols, 0, 0))
    os.close(fd)
size(int(os.environ.pop("REX_PACK_TEST_PTY_COLS", "100")))
resize = int(os.environ.pop("REX_PACK_TEST_PTY_RESIZE", "40"))
child = None
def on_usr1(*_):
    size(resize)
    if child: child.send_signal(signal.SIGWINCH)
signal.signal(signal.SIGUSR1, on_usr1)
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

const usageLimit = { class: "usage_limit", code: "fake-limit", message: "You've hit your limit", retryable: true };
const overloaded = { class: "overloaded", code: "529", message: "Overloaded", retryable: true };
const dropped = { class: "transport", code: null, message: "stream dropped", retryable: true };
const identity = { accountFingerprint: "a".repeat(64), effectiveModel: "fake-model-1" };
const resumable = {
  nativeSessionId: "thread-r",
  ...identity,
  confirmTurn: "immediate",
  turns: [{ ending: "hold" }],
  inspectResult: { state: "interrupted" },
  resumeTurns: [{ report: "resumed: {text}" }],
};

type Ev<T extends LogEvent["type"]> = Extract<LogEvent, { type: T }>;
const ofType = <T extends LogEvent["type"]>(events: LogEvent[], type: T): Ev<T>[] =>
  events.filter((event): event is Ev<T> => event.type === type);

async function until<T>(read: () => T | undefined | Promise<T | undefined>, ms = 8000, what = "condition"): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

const alive = (child: ChildProcess | undefined) => !!child && child.exitCode === null && child.signalCode === null;

function killQuietly(target: number, signal: NodeJS.Signals = "SIGKILL"): void {
  try {
    process.kill(target, signal);
  } catch {
    // Already gone.
  }
}

/** A short /tmp root, so socket paths fit sun_path on macOS. Removed after the test. */
function shortRoot(t: TestContext, remove = true): string {
  const root = realpathSync(mkdtempSync(join("/tmp", "rp-")));
  if (remove) t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function deadPid(): Promise<{ pid: number; startedAt: string }> {
  const doomed = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  await once(doomed, "spawn");
  const found = { pid: doomed.pid!, startedAt: processInfo(doomed.pid!)!.startedAt };
  doomed.kill("SIGKILL");
  await once(doomed, "exit");
  return found;
}

async function groupGone(pgid: number): Promise<void> {
  killQuietly(-pgid);
  await until(() => {
    try {
      process.kill(-pgid, 0);
      return undefined;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH" ? true : undefined;
    }
  });
}

async function rawRpc(path: string, token: string, op: Record<string, unknown>): Promise<unknown> {
  const socket = createConnection(path);
  try {
    await once(socket, "connect");
    socket.write(`${JSON.stringify({ token, ...op })}\n`);
    const [reply] = (await once(socket, "data")) as [Buffer];
    return JSON.parse(reply.toString());
  } finally {
    socket.destroy();
  }
}

type Pane = { child: ChildProcessWithoutNullStreams; screen: string; listed: boolean };
type FixtureOptions = { env?: Record<string, string>; terminal?: boolean; cols?: number; cliDecisions?: boolean };

/** One host job: a state folder, a fake Rex whose panes run real host processes, and a HostTransport. */
function hostJob(t: TestContext, script: unknown, options: FixtureOptions = {}) {
  const root = shortRoot(t, false);
  const state = join(root, "state");
  const id = `d-${randomUUID().slice(0, 8)}`;
  const jobDir = join(state, "jobs", id);
  const workdir = join(root, "work");
  mkdirSync(workdir, { recursive: true });
  mkdirSync(jobDir, { recursive: true });
  const hostDir = hostDirectory(state, id);
  const scriptPath = join(root, "fake.json");
  writeFileSync(scriptPath, JSON.stringify(script));
  const job = Job.parse({
    id,
    job_dir: jobDir,
    workdir,
    label: id,
    provider: "codex",
    parent_block: "parent",
    block_id: null,
    model: "cli-default",
    status: "launching",
    detail: null,
    created_at: new Date().toISOString(),
    sent_at: null,
    finished_at: null,
    transport: "host",
  });
  const panes = new Map<string, Pane>();
  const openedArgs: string[][] = [];
  const env = (extra: Record<string, string> = {}) => ({
    PATH: process.env.PATH ?? "",
    ...(options.cols ? { REX_PACK_TEST_PTY_COLS: String(options.cols) } : {}),
    ...options.env,
    ...extra,
  });
  const rex: Rex = {
    async open(o: OpenPane) {
      openedArgs.push(o.args);
      const block = `pane-${panes.size + 1}`;
      const args = fakeHostArgs(o.args, scriptPath);
      const child = options.terminal
        ? spawn("python3", ["-c", PTY_BRIDGE, o.command, ...args], { cwd: o.dir, env: env() })
        : spawn(o.command, args, { cwd: o.dir, env: env() });
      const pane: Pane = { child, screen: "", listed: true };
      child.stdout.on("data", (data: Buffer) => {
        pane.screen += data.toString();
      });
      child.stderr.on("data", (data: Buffer) => {
        pane.screen += data.toString();
      });
      panes.set(block, pane);
      return block;
    },
    status: async () => null,
    alive: async (block) => alive(panes.get(block)?.child),
    screen: async (block) => panes.get(block)?.screen ?? "",
    type: async (block, text) => {
      panes.get(block)?.child.stdin.write(text);
    },
    key: async () => undefined,
    close: async (block) => {
      const pane = panes.get(block);
      if (!pane) return;
      pane.listed = false;
      if (alive(pane.child)) pane.child.kill("SIGHUP");
    },
    exists: async (block) => panes.get(block)?.listed ?? false,
    lookup: async (block) => (panes.get(block)?.listed ? "open" : "gone"),
    changed: async (_block, ms) => {
      await sleep(Math.min(ms, 20));
    },
  };
  const transport = new HostTransport(rex, state, { cliDecisions: () => options.cliDecisions ?? false });
  const extra: ChildProcess[] = [];
  const events = (): LogEvent[] => (existsSync(join(hostDir, "events.jsonl")) ? transport.events(job) : []);
  // Kill every host and provider group the log names, even a log a test corrupted, then remove the root.
  t.after(async () => {
    const log = join(hostDir, "events.jsonl");
    for (const line of existsSync(log) ? readFileSync(log, "utf8").split("\n") : []) {
      let event: Partial<LogEvent> & { pgid?: number; pid?: number; startedAt?: string } = {};
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.type === "provider.spawned" && event.pgid) killQuietly(-event.pgid);
      if (event.type === "host.started" && event.pid && event.startedAt) {
        if (hostLiveness({ pid: event.pid, startedAt: event.startedAt }) === "alive") killQuietly(event.pid);
      }
    }
    for (const child of [...[...panes.values()].map((pane) => pane.child), ...extra]) {
      if (alive(child)) {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  const pane = (block = job.block_id ?? "pane-1") => panes.get(block)!;
  function launch(timeoutMs = 8000, config: Config = {}, name = "codex") {
    const worker = { ...resolveWorker(name, config), command: process.execPath };
    job.provider = worker.adapter.name;
    return transport.launch(job, {
      worker,
      trust: true,
      inParentFolder: true,
      trustHooks: false,
      timeoutMs,
      anchor: "parent",
      split: "right",
      opened: (block) => {
        job.block_id = block;
      },
    });
  }
  async function send(text = "the brief", commandId: string = randomUUID()): Promise<Job> {
    const { turn, sentAt } = await transport.send(job, text, commandId);
    return { ...job, turn, status: "running", command_id: commandId, sent_at: new Date(sentAt).toISOString() };
  }
  const wait = (row: Job, timeoutMs = 6000) => transport.wait(row, { timeoutMs });
  const token = () => readFileSync(join(hostDir, "token"), "utf8").trim();
  async function killHost(): Promise<void> {
    const child = pane().child;
    assert.ok(alive(child), "the host is not running");
    child.kill("SIGKILL");
    await once(child, "exit");
  }
  /** Start host epoch `epoch` on this folder as a takeover would: the saved spec with the next epoch. */
  function startEpoch(epoch: number, fields: Record<string, unknown> = {}, childEnv = options.env) {
    const spec = JSON.parse(readFileSync(join(hostDir, "spec.json"), "utf8"));
    const file = join(hostDir, `spec-e${epoch}.json`);
    writeFileSync(file, `${JSON.stringify({ ...spec, ...fields, epoch })}\n`, { mode: 0o600 });
    const child = spawn(process.execPath, [...TS_ARGS, FAKE_HOST, "--spec", file, "--fake", scriptPath], {
      cwd: spec.workdir,
      env: { PATH: process.env.PATH ?? "", ...childEnv },
    });
    extra.push(child);
    let output = "";
    child.stdout.on("data", (data: Buffer) => {
      output += data.toString();
    });
    child.stderr.on("data", (data: Buffer) => {
      output += data.toString();
    });
    const exited = once(child, "exit") as Promise<[number | null, string | null]>;
    const ready = () =>
      until(
        () => {
          const scoped = eventsForEpoch(events(), epoch);
          if (scoped.some((event) => event.type === "session.ready")) return scoped;
          if (child.exitCode !== null) throw new Error(`epoch ${epoch} host exited: ${output}`);
          return undefined;
        },
        8000,
        `epoch ${epoch} readiness`,
      );
    return { child, exited, ready, output: () => output };
  }
  return {
    root,
    state,
    hostDir,
    jobDir,
    scriptPath,
    job,
    rex,
    transport,
    openedArgs,
    events,
    launch,
    send,
    wait,
    token,
    killHost,
    startEpoch,
    pane,
    screen: (block?: string) => pane(block)?.screen ?? "",
    report: (turn: number) => readFileSync(transport.reportPath(job, turn), "utf8"),
  };
}

test("ls refreshes a finished structured job before status or result and persists the new sequence", async (t) => {
  const f = hostJob(t, { turns: [{ report: "Finished" }] });
  assert.ok((await f.launch()).ok);
  const row = await f.send();
  const store = new Store(join(f.state, "jobs.sqlite"));
  t.after(() => store.close());
  store.insert(row);
  const ctx = { store, rex: f.rex, stateDir: f.state, parentBlock: "parent", config: {} };
  assert.equal((await f.wait(row)).status, "done");
  assert.equal(store.get(row.id).status, "running");
  assert.deepEqual(await listJobs({ ...ctx, parentBlock: "other" }), []);
  assert.equal(store.get(row.id).status, "running");
  const [fresh] = await listJobs(ctx);
  assert.equal(fresh?.status, "done");
  assert.ok(store.get(row.id).event_seq > row.event_seq);
  assert.deepEqual(fresh, store.get(row.id));
});

test("built host: --version, refused specs, and both default entrypoints exist", async (t) => {
  assert.ok(existsSync(DIST_HOST), "run npm run build first");
  assert.ok(!existsSync(join(REPO, "dist", "host", "fake.js")), "the test fake must not ship in dist");
  const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { version: string };
  const version = spawnSync(process.execPath, [DIST_HOST, "--version"], { encoding: "utf8" });
  assert.deepEqual([version.status, version.stdout.trim()], [0, pkg.version]);
  for (const args of [[], ["--spec"], ["--spec", "relative.json"], ["--fake", "x.json"]]) {
    const usage = spawnSync(process.execPath, [DIST_HOST, ...args], { encoding: "utf8" });
    assert.equal(usage.status, 1, args.join(" "));
    assert.match(usage.stderr, /usage: rex-pack host --spec <absolute path>/, args.join(" "));
  }

  const root = shortRoot(t);
  const state = join(root, "state");
  const id = "spec-check";
  const hostDir = hostDirectory(state, id);
  mkdirSync(hostDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(state, "jobs", id), { recursive: true });
  mkdirSync(join(root, "work"));
  const spec = (fields: Record<string, unknown>) => {
    const file = join(hostDir, `spec-${randomUUID()}.json`);
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        jobId: id,
        stateDir: state,
        hostDir,
        jobDir: join(state, "jobs", id),
        workdir: join(root, "work"),
        provider: "codex",
        command: process.execPath,
        model: null,
        effort: null,
        trust: { folder: true, hooks: true, reason: "fixture" },
        configHome: root,
        configDirEnv: null,
        cliDecisions: false,
        ...fields,
      }),
    );
    return spawnSync(process.execPath, [DIST_HOST, "--spec", file], { encoding: "utf8", env: { PATH: "" } });
  };
  const untrusted = spec({ trust: { folder: false, hooks: true, reason: "the folder is not trusted" } });
  assert.deepEqual([untrusted.status, untrusted.stderr.trim()], [1, "the folder is not trusted"]);
  const inside = spec({ workdir: root });
  assert.equal(inside.status, 1);
  assert.match(inside.stderr, /host state is inside writable root/);
  const malformed = spec({ provider: "nonesuch" });
  assert.equal(malformed.status, 1);
  assert.ok(!existsSync(join(hostDir, "events.jsonl")) && !existsSync(join(hostDir, "lease.json")));

  // The transports' default entrypoints, from source and from dist, name files that exist.
  const distModule = (await import(pathToFileURL(join(REPO, "dist", "transports", "host.js")).href)) as {
    HostTransport: typeof HostTransport;
  };
  for (const [Transport, expected] of [
    [HostTransport, join(REPO, "src", "host", "main.ts")],
    [distModule.HostTransport, DIST_HOST],
  ] as const) {
    const f = hostJob(t, {});
    let args: string[] = [];
    f.rex.open = async (o) => {
      args = o.args;
      return "dead-pane";
    };
    f.rex.alive = async () => false;
    const transport = new Transport(f.rex, f.state);
    const worker = { ...resolveWorker("codex", {}), command: process.execPath };
    const outcome = await transport.launch(f.job, {
      worker,
      trust: true,
      trustHooks: false,
      timeoutMs: 2000,
      anchor: "parent",
      split: "right",
      opened: () => undefined,
    });
    assert.equal(outcome.ok, false);
    assert.ok(args.includes(expected), `${args.join(" ")} does not run ${expected}`);
    assert.ok(statSync(expected).isFile());
  }
});

test("epoch fencing: a live epoch 1 blocks epoch 2; the takeover continues the log with a new token and socket", async (t) => {
  const f = hostJob(t, {
    child: "normal",
    confirmTurn: "immediate",
    turns: [{ report: "first" }, { report: "second" }],
  });
  assert.equal((await f.launch()).ok, true, f.screen());
  const first = await f.send("first");
  assert.equal((await f.wait(first)).status, "done");
  const started1 = ofType(f.events(), "host.started")[0]!;
  const group1 = ofType(f.events(), "provider.spawned")[0]!;
  const token1 = f.token();
  const socket1 = join(f.hostDir, "host.sock");
  assert.equal(readHostLease(f.hostDir)?.epoch, 1);

  const rival = f.startEpoch(2);
  const [code] = await rival.exited;
  assert.notEqual(code, 0);
  assert.match(rival.output(), /host epoch 1 is still running/);
  assert.equal(readEpochClaim(f.hostDir, 2), null);
  assert.deepEqual([readHostLease(f.hostDir)?.epoch, f.token()], [1, token1]);
  assert.deepEqual(await rawRpc(socket1, token1, { op: "hello" }), { ok: true, value: { ready: true } });

  await f.killHost();
  // The dead host's provider group must be gone before a replacement may claim the job.
  await groupGone(group1.pgid);
  const lastSeq = f.events().at(-1)!.seq;
  const e2 = f.startEpoch(2);
  const scoped = await e2.ready();
  const started2 = scoped[0];
  assert.ok(started2?.type === "host.started");
  assert.deepEqual(
    [started2.seq, started2.epoch, started2.socketPath],
    [lastSeq + 1, 2, join(f.hostDir, "host-e2.sock")],
  );
  assert.notEqual(started2.pid, started1.pid);
  const token2 = f.token();
  assert.match(token2, /^[0-9a-f]{64}$/);
  assert.notEqual(token2, token1);
  assert.deepEqual(await rawRpc(started2.socketPath!, token1, { op: "hello" }), {
    ok: false,
    error: "invalid host token",
  });

  const second = await f.send("second");
  assert.equal(second.turn, 2);
  assert.equal((await f.wait(second)).status, "done");
  assert.equal(f.report(2), "second");
  const dispatching = ofType(f.events(), "turn.dispatching").find((event) => event.turn === 2);
  assert.equal(dispatching?.epoch, 2);
  assert.deepEqual(
    f.events().map((event) => event.seq),
    f.events().map((_, index) => index + 1),
  );

  // Epoch 1's leftovers are fenced: no log, claim, or lease for it, and its cleanup spares epoch 2's files.
  const me = { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: socket1 };
  assert.throws(() => EventLog.open(f.hostDir, { epoch: 1 }), { code: "EEXIST" });
  assert.throws(() => claimHostEpoch(f.hostDir, 1, me), StaleEpochError);
  assert.throws(() => publishHostLease(f.hostDir, readEpochClaim(f.hostDir, 1)!), StaleEpochError);
  const identity2 = readFileSync(join(f.hostDir, "socket-identity"), "utf8");
  removeLiveFiles(f.hostDir, socket1, 1);
  assert.equal(f.token(), token2);
  assert.equal(readFileSync(join(f.hostDir, "socket-identity"), "utf8"), identity2);
  assert.equal(socketIdentity(started2.socketPath!), identity2);
});

test("fencing: a live host whose lease moved to a newer epoch refuses input and writes nothing more", async (t) => {
  const f = hostJob(t, { turns: [{ report: "never" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const started = ofType(f.events(), "host.started")[0]!;
  const token1 = f.token();
  // A claim beside a live host is refused; the lease is then forced, as if epoch 1 were wrongly judged dead.
  const socket2 = join(f.hostDir, "host-e2.sock");
  const me = { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath: socket2 };
  assert.throws(() => claimHostEpoch(f.hostDir, 2, me), /host epoch 1 is still running/);
  const claimedAt = new Date().toISOString();
  publishHostLease(f.hostDir, { epoch: 2, ...me, claimedAt, protocolVersion: HOST_PROTOCOL_VERSION });
  writeFileSync(join(f.hostDir, "token"), `${"e".repeat(64)}\n`, { mode: 0o600 });
  const lastSeq = f.events().at(-1)!.seq;
  const reply = await rawRpc(join(f.hostDir, "host.sock"), token1, {
    op: "send",
    text: "late",
    commandId: randomUUID(),
  });
  assert.deepEqual(reply, { ok: false, error: "a newer host took over this job; this one takes no more input" });
  await until(() => (hostLiveness(started) === "dead" ? true : undefined), 8000, "the superseded host to exit");
  assert.deepEqual(
    f.events().filter((event) => event.seq > lastSeq),
    [],
  );
  assert.equal(f.token(), "e".repeat(64));
  assert.ok(!existsSync(turnInputPath(f.hostDir, 1)));
});

test("crash before dispatch: SIGKILL after turn.accepted leaves no turn.dispatching, and epoch 2 cuts an unterminated frame", async (t) => {
  const f = hostJob(t, { turns: [{ report: "never written" }] }, { env: { REX_PACK_FAKE_CRASH_BEFORE_DISPATCH: "1" } });
  assert.equal((await f.launch()).ok, true, f.screen());
  const started = ofType(f.events(), "host.started")[0]!;
  const commandId = randomUUID();
  // The reply may or may not beat the crash; the log decides.
  await f.transport.send(f.job, "accepted, never sent", commandId).catch(() => undefined);
  await until(() => (hostLiveness(started) === "dead" ? true : undefined), 8000, "the crash");
  const before = f.events();
  const accepted = ofType(before, "turn.accepted")[0];
  assert.deepEqual([accepted?.turn, accepted?.commandId], [1, commandId]);
  assert.equal(before.at(-1)?.seq, accepted?.seq);
  for (const type of ["turn.dispatching", "turn.started", "turn.confirmed", "turn.ended"] as const) {
    assert.deepEqual(ofType(before, type), [], type);
  }
  assert.equal(readFileSync(turnInputPath(f.hostDir, 1), "utf8"), "accepted, never sent");
  assert.ok(!existsSync(join(f.jobDir, "result.md")));

  // A whole, valid frame missing its newline: its append never returned, so it is cut, not kept.
  const log = join(f.hostDir, "events.jsonl");
  const frame = {
    seq: accepted!.seq + 1,
    at: new Date().toISOString(),
    type: "message",
    nativeTurnId: "n",
    text: "torn",
  };
  appendFileSync(log, JSON.stringify(frame));
  const e2 = f.startEpoch(2, {}, {});
  const scoped = await e2.ready();
  assert.ok(!readFileSync(log, "utf8").includes('"torn"'));
  assert.deepEqual([scoped[0]?.type, scoped[0]?.seq], ["host.started", accepted!.seq + 1]);
  const all = f.events();
  assert.deepEqual(
    all.map((event) => event.seq),
    all.map((_, index) => index + 1),
  );
  assert.deepEqual(all.slice(0, before.length), before);
  // The accepted-but-unsent turn is never dispatched by the replacement.
  await sleep(150);
  assert.deepEqual(ofType(f.events(), "turn.dispatching"), []);
});

test("torn tail: a frame truncated mid-write is cut by the next epoch; damage before the final frame is refused", async (t) => {
  const f = hostJob(t, { turns: [{ report: "first" }, { report: "second" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  assert.equal((await f.wait(row)).status, "done");
  await f.killHost();
  const log = join(f.hostDir, "events.jsonl");
  const whole = f.events();
  const seq = whole.at(-1)!.seq + 1;
  // A whole frame lands, then a power loss leaves only part of it on disk.
  appendFileSync(
    log,
    `${JSON.stringify({ seq, at: new Date().toISOString(), type: "message", nativeTurnId: "n", text: "cut" })}\n`,
  );
  truncateSync(log, statSync(log).size - 9);
  assert.ok(!readFileSync(log, "utf8").endsWith("\n"));

  const e2 = f.startEpoch(2);
  const scoped = await e2.ready();
  assert.deepEqual([scoped[0]?.type, scoped[0]?.seq], ["host.started", seq]);
  assert.deepEqual(f.events().slice(0, whole.length), whole);
  assert.ok(!readFileSync(log, "utf8").includes('"cut'));
  const next = await f.send("next");
  assert.equal(next.turn, 2);
  assert.equal((await f.wait(next)).status, "done");

  e2.child.kill("SIGKILL");
  await e2.exited;
  const lines = readFileSync(log, "utf8").split("\n");
  lines[2] = "not json";
  const corrupt = lines.join("\n");
  writeFileSync(log, corrupt);
  const e3 = f.startEpoch(3);
  const [code] = await e3.exited;
  assert.notEqual(code, 0);
  assert.match(e3.output(), /corrupt before its final frame/);
  assert.equal(readFileSync(log, "utf8"), corrupt, "a refused log is left as it was");
});

type Contender = {
  pid: number;
  child: ChildProcess;
  send(command: ChildCommand): void;
  next(match: (event: ChildEvent) => boolean): Promise<ChildEvent>;
  seen: ChildEvent[];
};

async function contender(t: TestContext): Promise<Contender> {
  const child = fork(LOCK_CHILD, [], { execArgv: TS_ARGS, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => {
    if (alive(child)) child.kill("SIGKILL");
  });
  const seen: ChildEvent[] = [];
  const waiters: { match: (event: ChildEvent) => boolean; done: (event: ChildEvent) => void }[] = [];
  child.on("message", (event: ChildEvent) => {
    seen.push(event);
    const index = waiters.findIndex((waiter) => waiter.match(event));
    if (index >= 0) waiters.splice(index, 1)[0]!.done(event);
  });
  const next = (match: (event: ChildEvent) => boolean) => {
    const found = seen.find(match);
    if (found) {
      seen.splice(seen.indexOf(found), 1);
      return Promise.resolve(found);
    }
    return new Promise<ChildEvent>((done) =>
      waiters.push({
        match,
        done: (event) => {
          seen.splice(seen.indexOf(event), 1);
          done(event);
        },
      }),
    );
  };
  const ready = await next((event) => event.ev === "ready");
  return { pid: (ready as { pid: number }).pid, child, send: (command) => child.send(command), next, seen };
}

test("lock registry: child processes racing takeLock on one key hold it strictly one at a time", async (t) => {
  const key = join(shortRoot(t), "job.dispatch.lock");
  const children = await Promise.all([1, 2, 3, 4].map(() => contender(t)));
  const entered = new Map<Contender, Promise<ChildEvent>>();
  for (const child of children) {
    entered.set(
      child,
      child.next((event) => event.ev === "entered"),
    );
    child.send({ op: "take", target: key, mode: "async", timeoutMs: 20_000 });
  }
  let lastRelease = 0n;
  const done = new Set<Contender>();
  while (done.size < children.length) {
    const waiting = children.filter((child) => !done.has(child));
    const [holder, event] = await Promise.race(
      waiting.map((child) => entered.get(child)!.then((ev) => [child, ev] as const)),
    );
    assert.ok(event.ev === "entered");
    assert.ok(BigInt(event.at) > lastRelease, "a contender entered before the previous holder released");
    assert.equal(readLockClaim(key)?.pid, holder.pid);
    await sleep(60);
    for (const other of waiting) {
      if (other !== holder) assert.ok(!other.seen.some((e) => e.ev === "entered"), "two holders at once");
    }
    assert.equal(readLockClaim(key)?.pid, holder.pid);
    holder.send({ op: "release" });
    const released = await holder.next((e) => e.ev === "released");
    assert.ok(released.ev === "released" && released.confirmed);
    lastRelease = BigInt(released.done);
    done.add(holder);
  }
  assert.equal(readLockClaim(key), null);
});

test("lock registry: a dead holder's claim goes to exactly one racing reclaimer, and a fresh dead claim waits out STALE_MS", async (t) => {
  const key = join(shortRoot(t), "job.dispatch.lock");
  const dead = await deadPid();
  const staleId = seedClaim(key, { ...dead, ageMs: 31_000 });
  const children = await Promise.all([1, 2, 3, 4, 5].map(() => contender(t)));
  // Nonblocking attempts can all hit SQLite contention. Race again only if nobody changed the stale claim.
  const results = await until(
    async () => {
      for (const child of children) child.send({ op: "take", target: key, mode: "try" });
      const round = await Promise.all(children.map((child) => child.next((e) => e.ev !== "handoff")));
      if (!round.every((event) => event.ev === "busy")) return round;
      assert.equal(readLockClaim(key)?.claimId, staleId);
      return undefined;
    },
    8000,
    "one contender to reclaim the stale lock",
  );
  assert.ok(
    results.every((event) => event.ev === "entered" || event.ev === "busy"),
    JSON.stringify(results),
  );
  const winners = children.filter((_, index) => results[index]!.ev === "entered");
  assert.equal(winners.length, 1, JSON.stringify(results));
  const handoffs = children.flatMap((child) => child.seen.filter((event) => event.ev === "handoff"));
  assert.equal(handoffs.filter((event) => event.ev === "handoff" && event.won).length, 1);
  const winner = winners[0]!;
  assert.equal(readLockClaim(key)?.pid, winner.pid);

  // The winner dies holding the lock. A claim younger than 30s is left alone even though its owner is dead.
  winner.send({ op: "exit-holding" });
  await once(winner.child, "exit");
  const late = children.find((child) => child !== winner)!;
  const busy = late.next((event) => event.ev === "entered" || event.ev === "busy");
  late.send({ op: "take", target: key, mode: "try" });
  assert.equal((await busy).ev, "busy");
  assert.equal(readLockClaim(key)?.pid, winner.pid);
  backdateClaim(key, 31_000);
  const taken = late.next((event) => event.ev === "entered" || event.ev === "busy");
  late.send({ op: "take", target: key, mode: "try" });
  assert.equal((await taken).ev, "entered");
  assert.equal(readLockClaim(key)?.pid, late.pid);
});

test("lock registry: a world-writable locks.sqlite is refused in-process, in a child, and by a launching host", async (t) => {
  const dir = shortRoot(t);
  const key = join(dir, "job.dispatch.lock");
  takeLockSync(key)();
  const file = join(dir, LOCK_REGISTRY_FILE);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  chmodSync(file, 0o666);
  const refused = /lock registry .* is not private to this user/;
  assert.throws(() => takeLockSync(key), refused);
  assert.throws(() => tryTakeLockSync(key), refused);
  assert.throws(() => readLockClaim(key), refused);
  await assert.rejects(takeLock(key, { timeoutMs: 500 }), refused);
  const child = await contender(t);
  const error = child.next((event) => event.ev === "error" || event.ev === "entered");
  child.send({ op: "take", target: key, mode: "async", timeoutMs: 500 });
  const reply = await error;
  assert.ok(reply.ev === "error", JSON.stringify(reply));
  assert.match(reply.message, refused);

  // A host whose state folder holds a world-writable registry never starts taking turns.
  const f = hostJob(t, { turns: [{ report: "never" }] });
  mkdirSync(f.state, { recursive: true });
  takeLockSync(join(f.state, "probe.lock"))();
  chmodSync(join(f.state, LOCK_REGISTRY_FILE), 0o666);
  const outcome = await f.launch(4000);
  assert.equal(outcome.ok, false, f.screen());
  assert.match(f.screen(), refused);
  assert.deepEqual(ofType(f.events(), "turn.accepted"), []);
});

test("stop record: written while the host waits for the dispatch lock, it wins and the provider never gets the turn", async (t) => {
  const f = hostJob(t, { turns: [{ report: "must not run" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  // A CLI stop holds the dispatch critical section while it records the stop.
  const release = await takeLock(dispatchLockDirectory(f.state, f.job.id));
  let held = true;
  t.after(() => {
    if (held) release();
  });
  const row = await f.send();
  assert.equal(row.turn, 1);
  await sleep(250);
  assert.deepEqual(ofType(f.events(), "turn.dispatching"), [], "dispatch waits for the critical section");
  writeStopIntent(f.state, f.job.id, { requestedAt: new Date().toISOString(), by: "cli_cancel" });
  release();
  held = false;
  const ended = await until(() => ofType(f.events(), "turn.ended")[0]);
  assert.equal(ended.status, "interrupted");
  assert.equal(ended.failure?.message, STOPPED);
  assert.deepEqual([ofType(f.events(), "turn.dispatching"), ofType(f.events(), "turn.started")], [[], []]);
  assert.ok(!existsSync(join(f.jobDir, "result.md")));
  await assert.rejects(f.send("again"), /this job was stopped/);
});

test("archive: closing the pane of an idle, finished job archives the provider session once", async (t) => {
  const f = hostJob(t, { turns: [{ report: "done" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  assert.equal((await f.wait(await f.send())).status, "done");
  const child = f.pane().child;
  child.kill("SIGHUP");
  await once(child, "exit");
  assert.equal(readFileSync(`${f.scriptPath}.archives`, "utf8"), "archived\n");
});

for (const [description, worker, workers, expected] of [
  ["archives by default", "claude", {}, true],
  ["inherits opt-out", "review", { claude: { archiveThreads: false }, review: { use: "claude" } }, false],
  [
    "overrides opt-out",
    "review",
    { claude: { archiveThreads: false }, review: { use: "claude", archiveThreads: true } },
    true,
  ],
] as const) {
  test(`archive: Claude worker ${description} on idle pane close`, async (t) => {
    const f = hostJob(t, { turns: [{ report: "done" }] });
    assert.equal((await f.launch(8000, { workers }, worker)).ok, true, f.screen());
    assert.equal((await f.wait(await f.send())).status, "done");
    const path = `${f.scriptPath}.archives`;
    assert.ok(!existsSync(path), "archived before pane close");
    const child = f.pane().child;
    child.kill("SIGHUP");
    await once(child, "exit");
    if (expected) assert.equal(readFileSync(path, "utf8"), "archived\n");
    else assert.ok(!existsSync(path), "ignored inherited opt-out");
    assert.equal(f.report(1), "done");
  });
}

test("archive: a host stopped mid-turn or replaced by a newer epoch keeps its session resumable", async (t) => {
  const f = hostJob(t, { turns: [{ delayMs: 60_000, report: "never" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  await f.send();
  await until(() => ofType(f.events(), "turn.started")[0]);
  const child = f.pane().child;
  child.kill("SIGHUP");
  await once(child, "exit");
  assert.ok(!existsSync(`${f.scriptPath}.archives`), "a session with a turn in flight was archived");

  const g = hostJob(t, { turns: [{ report: "done" }] });
  assert.equal((await g.launch()).ok, true, g.screen());
  assert.equal((await g.wait(await g.send())).status, "done");
  const started = ofType(g.events(), "host.started")[0]!;
  const me = {
    pid: process.pid,
    startedAt: processInfo(process.pid)!.startedAt,
    socketPath: join(g.hostDir, "e2.sock"),
  };
  const claimedAt = new Date().toISOString();
  const token = g.token();
  publishHostLease(g.hostDir, { epoch: 2, ...me, claimedAt, protocolVersion: HOST_PROTOCOL_VERSION });
  await rawRpc(join(g.hostDir, "host.sock"), token, { op: "send", text: "late", commandId: randomUUID() });
  await until(() => (hostLiveness(started) === "dead" ? true : undefined), 8000, "the superseded host to exit");
  assert.ok(!existsSync(`${g.scriptPath}.archives`), "a superseded epoch archived the session it handed over");
});

test("archive: a host whose event log can't be synced keeps its session, since resume may still need it", async (t) => {
  const f = hostJob(t, { turns: [{ report: "done" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  assert.equal((await f.wait(await f.send())).status, "done");
  // root opens a read-only file for writing anyway, so the sync can't be made to fail this way.
  if (process.getuid?.() === 0) return t.skip("running as root");
  chmodSync(join(f.hostDir, "events.jsonl"), 0o400);
  const child = f.pane().child;
  child.kill("SIGHUP");
  await once(child, "exit");
  assert.ok(!existsSync(`${f.scriptPath}.archives`), "archived without a durable record of the finished turn");
});

test("archive: archiveThreads false keeps an idle, finished job's session", async (t) => {
  const f = hostJob(t, { turns: [{ report: "done" }] });
  assert.equal((await f.launch(8000, { workers: { codex: { archiveThreads: false } } })).ok, true, f.screen());
  assert.equal((await f.wait(await f.send())).status, "done");
  const child = f.pane().child;
  child.kill("SIGHUP");
  await once(child, "exit");
  assert.ok(!existsSync(`${f.scriptPath}.archives`), "archived with archiveThreads false");
});

test("archive: a provider that dies mid-turn leaves its session for the resuming host", async (t) => {
  const f = hostJob(t, { turns: [{ ending: "exited" }] });
  assert.equal((await f.launch()).ok, true, f.screen());
  const child = f.pane().child;
  const exited = once(child, "exit");
  await f.send();
  await exited;
  const ended = ofType(f.events(), "turn.ended")[0];
  assert.equal(ended?.interruptionReason, "provider_exited");
  assert.ok(!existsSync(`${f.scriptPath}.archives`), "the host archived a crashed provider's session");
});

for (const archive of ["throw", "hang"] as const) {
  test(`archive: a provider whose archive ${archive}s still shuts down within the transport's budget`, async (t) => {
    const f = hostJob(t, { archive, turns: [{ report: "done" }] });
    assert.equal((await f.launch()).ok, true, f.screen());
    assert.equal((await f.wait(await f.send())).status, "done");
    const child = f.pane().child;
    const started = Date.now();
    child.kill("SIGHUP");
    await once(child, "exit");
    assert.ok(Date.now() - started < 4_000, `host took ${Date.now() - started} ms to exit`);
  });
}

test("stop record: a stop recorded during a usage-limit wait beats the wakeup", async (t) => {
  const f = hostJob(t, {
    ...identity,
    verifyIdentityResult: identity,
    confirmTurn: "immediate",
    turns: [{ failAfterConfirm: usageLimit, resetInMs: 2_000 }, { report: "must not run" }],
  });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  assert.equal((await f.wait(row)).status, "waiting");
  const [waiting] = ofType(f.events(), "turn.waiting");
  writeStopIntent(f.state, f.job.id, { requestedAt: new Date().toISOString(), by: "cli_cancel" });
  const ended = await until(() => ofType(f.events(), "turn.ended").find((event) => event.turn === 1));
  assert.ok(Date.parse(ended.at) >= Date.parse(waiting!.resetAt), "the turn ended before the wakeup");
  assert.equal(ended.status, "interrupted");
  assert.equal(ended.failure?.message, STOPPED);
  await sleep(200);
  assert.deepEqual(
    ofType(f.events(), "turn.accepted").map((event) => event.turn),
    [1],
  );
  assert.ok(!existsSync(turnInputPath(f.hostDir, 2)));
});

test("stop record: a stopped job is never resumed, even by a replacement started with a resume plan", async (t) => {
  const f = hostJob(t, resumable);
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  await until(() => ofType(f.events(), "turn.confirmed")[0]);
  await f.killHost();
  const input = { job: row, parentStopped: false, reportFresh: false, nowMs: Date.now(), recentAutoResumes: 0 };
  const go = evaluateResume({ ...input, events: f.events(), stopIntent: null, mode: "manual" });
  assert.equal(go.action, "resume");
  writeStopIntent(f.state, f.job.id, { requestedAt: new Date().toISOString(), by: "cli_cancel" });
  const stop = { requestedAt: new Date().toISOString(), by: "cli_cancel" } as const;
  for (const mode of ["auto", "manual"] as const) {
    assert.equal(evaluateResume({ ...input, events: f.events(), stopIntent: stop, mode }).action, "keep_stopped");
  }
  // Even a replacement handed the plan rechecks the stop record before it sends anything.
  assert.ok(go.action === "resume");
  const e2 = f.startEpoch(2, { resume: planOf(go) });
  await e2.ready();
  const ended = await until(() => ofType(eventsForEpoch(f.events(), 2), "turn.ended")[0]);
  assert.deepEqual([ended.turn, ended.status, ended.failure?.message], [1, "interrupted", STOPPED]);
  await e2.exited;
  assert.deepEqual(
    ofType(f.events(), "turn.accepted").map((event) => event.by),
    ["cli"],
  );
  assert.ok(!existsSync(turnInputPath(f.hostDir, 2)));
});

function planOf(decision: Extract<ReturnType<typeof evaluateResume>, { action: "resume" }>): ResumePlan {
  return {
    nativeSessionId: decision.nativeSessionId,
    sourceTurn: decision.sourceTurn,
    expectedAccountFingerprint: decision.accountFingerprint,
    expectedEffectiveModel: decision.effectiveModel,
    mode: "manual",
    rootTurn: decision.rootTurn,
    continuationId: decision.continuationId,
    delivery: decision.delivery,
    commandId: decision.commandId,
    nativeTurnId: decision.nativeTurnId,
  };
}

test("usage limit: one turn.waiting, a countdown in the pane, and a wakeup that sends the fixed nudge once", async (t) => {
  const f = hostJob(t, {
    ...identity,
    confirmTurn: "immediate",
    verifyIdentityResult: identity,
    turns: [{ failAfterConfirm: usageLimit, resetInMs: 2_000 }, { report: "continued: {text}" }],
  });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send("the brief", "brief-1");
  const waited = await f.wait(row, 10_000);
  assert.deepEqual([waited.status, waited.waitReason], ["waiting", "usage_limit"]);
  const [w, ...more] = ofType(f.events(), "turn.waiting");
  assert.ok(w);
  assert.deepEqual(more, []);
  assert.deepEqual([w.turn, w.rootTurn, w.reason, w.attempt], [1, 1, "usage_limit", 1]);
  assert.equal(w.continuationId, deterministicContinuationId(f.job.id, 1, "usage_limit", w.resetAt));
  await until(() => (f.screen().includes("Usage limit reached: You've hit your limit") ? true : undefined));
  await assert.rejects(f.send("unrelated"), /waiting for the usage limit to reset/);

  const continued = await until(() => ofType(f.events(), "turn.accepted").find((event) => event.turn === 2));
  assert.ok(Date.parse(continued.at) >= Date.parse(w.resetAt));
  assert.deepEqual(
    [continued.by, continued.continuationId, continued.commandId],
    ["retry", w.continuationId, w.continuationId],
  );
  assert.equal(readFileSync(turnInputPath(f.hostDir, 2), "utf8"), CONTINUE_NUDGE);
  const done = await f.wait({ ...row, status: "waiting" });
  assert.deepEqual([done.status, done.turn], ["done", 2]);
  assert.equal(f.report(2), `continued: ${CONTINUE_NUDGE}`);
  assert.equal(ofType(f.events(), "turn.waiting").length, 1);
  assert.deepEqual(
    ofType(f.events(), "turn.ended").map((event) => [event.turn, event.status]),
    [[2, "completed"]],
  );
});

test("transient backoff: overloaded and dropped turns retry on the schedule with the nudge, then succeed", async (t) => {
  const f = hostJob(
    t,
    {
      confirmTurn: "immediate",
      turns: [{ failAfterConfirm: overloaded }, { failAfterConfirm: dropped }, { report: "third: {text}" }],
    },
    { env: { REX_PACK_FAKE_BACKOFF_MS: "40,80" } },
  );
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  const done = await f.wait(row);
  assert.deepEqual([done.status, done.turn], ["done", 3]);
  assert.equal(f.report(3), `third: ${CONTINUE_NUDGE}`);
  const waits = ofType(f.events(), "turn.waiting");
  assert.deepEqual(
    waits.map((event) => [event.turn, event.reason, event.attempt, event.continuationId]),
    [
      [1, "backoff", 1, deterministicContinuationId(f.job.id, 1, "backoff", "1")],
      [2, "backoff", 2, deterministicContinuationId(f.job.id, 2, "backoff", "2")],
    ],
  );
  const accepted = ofType(f.events(), "turn.accepted");
  assert.deepEqual(
    accepted.map((event) => [event.turn, event.by]),
    [
      [1, "cli"],
      [2, "retry"],
      [3, "retry"],
    ],
  );
  const confirmed = ofType(f.events(), "turn.confirmed");
  const schedule = [40, 80];
  // decide() sets resetAt before enter() timestamps turn.waiting, so waiting.at can be later than the schedule start.
  for (const [index, waiting] of waits.entries()) {
    const start = confirmed.find((event) => event.turn === waiting.turn)!;
    assert.ok(
      Date.parse(waiting.resetAt) - Date.parse(start.at) >= schedule[index]!,
      `turn ${waiting.turn} scheduled at ${waiting.resetAt}, under ${schedule[index]} ms after ${start.at}`,
    );
    const retry = accepted[index + 1]!;
    assert.ok(
      Date.parse(retry.at) >= Date.parse(waiting.resetAt),
      `turn ${retry.turn} accepted at ${retry.at} before scheduled retry ${waiting.resetAt}`,
    );
  }
});

test("quiet probe: an active answer keeps a silent turn alive; a confirmed failure is retried", async (t) => {
  const f = hostJob(
    t,
    {
      confirmTurn: "immediate",
      turns: [
        { delayMs: 700, report: "first", probe: { state: "active", detail: "still thinking" } },
        { ending: "hold", probe: { state: "failed", detail: "stream went quiet", failure: dropped } },
        { report: "recovered" },
      ],
    },
    { env: { REX_PACK_FAKE_QUIET_PROBE_MS: "150", REX_PACK_FAKE_BACKOFF_MS: "20" } },
  );
  assert.equal((await f.launch()).ok, true, f.screen());
  const first = await f.send();
  assert.deepEqual([(await f.wait(first)).status, f.report(1)], ["done", "first"]);
  const probes1 = ofType(f.events(), "turn.probed").filter((event) => event.turn === 1);
  assert.ok(probes1.length >= 1);
  assert.ok(probes1.every((probe) => probe.state === "active" && probe.quietMs >= 150));
  assert.deepEqual(ofType(f.events(), "turn.waiting"), []);

  const second = await f.send();
  const done = await f.wait(second);
  assert.deepEqual([done.status, done.turn], ["done", 3]);
  const probe2 = ofType(f.events(), "turn.probed").find((event) => event.turn === 2);
  const [waiting] = ofType(f.events(), "turn.waiting");
  assert.deepEqual([probe2?.state, waiting?.turn, waiting?.reason], ["failed", 2, "backoff"]);
  assert.ok(probe2!.seq < waiting!.seq);
});

test("resume: a host killed mid-turn is replaced by epoch 2, which sends the resume nudge once and finishes", async (t) => {
  const f = hostJob(t, resumable);
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send("the brief", "brief-1");
  await until(() => ofType(f.events(), "turn.confirmed")[0]);
  const refused = await f.transport.takeover(f.job, planOf(decide(f, row)), {
    anchor: "parent",
    split: "right",
    timeoutMs: 3000,
    opened: () => undefined,
  });
  assert.deepEqual([refused.ok, !refused.ok && refused.detail], [false, "the earlier host is still running"]);
  await f.killHost();

  const plan = planOf(decide(f, row));
  assert.deepEqual([plan.delivery, plan.sourceTurn, plan.nativeTurnId], ["confirmed", 1, "fake-1"]);
  let epoch = 0;
  const outcome = await f.transport.takeover(f.job, plan, {
    anchor: "parent",
    split: "right",
    timeoutMs: 8000,
    opened: (block, opened) => {
      f.job.block_id = block;
      epoch = opened;
    },
  });
  assert.equal(outcome.ok, true, f.screen("pane-2"));
  assert.deepEqual([epoch, f.job.block_id, readHostLease(f.hostDir)?.epoch], [2, "pane-2", 2]);
  const ended = await until(() => ofType(f.events(), "turn.ended").find((event) => event.turn === 2));
  assert.equal(ended.status, "completed");
  const started2 = ofType(f.events(), "host.started").find((event) => event.epoch === 2);
  assert.equal(started2?.resumedFromTurn, 1);
  assert.deepEqual(
    ofType(f.events(), "turn.accepted").map((event) => [event.turn, event.by, event.sourceTurn ?? null]),
    [
      [1, "cli", null],
      [2, "resume", 1],
    ],
  );
  assert.equal(readFileSync(turnInputPath(f.hostDir, 2), "utf8"), RESUME_NUDGE);
  assert.equal(readFileSync(turnInputPath(f.hostDir, 1), "utf8"), "the brief");
  assert.equal(f.report(2), `resumed: ${RESUME_NUDGE}`);
  const spec = JSON.parse(readFileSync(join(f.hostDir, "spec.json"), "utf8"));
  assert.equal(spec.trust.inParentFolder, true);
  assert.deepEqual([spec.epoch, spec.resume?.nativeSessionId], [2, "thread-r"]);
  // The continuation was dispatched once: deciding again holds rather than sending it twice.
  const again = evaluateResume({
    job: { ...row, turn: 1 },
    events: f.events(),
    stopIntent: null,
    parentStopped: false,
    reportFresh: false,
    nowMs: Date.now(),
    mode: "manual",
    recentAutoResumes: 0,
    sourceTurn: 1,
  });
  assert.notEqual(again.action, "resume");
});

function decide(f: ReturnType<typeof hostJob>, row: Job) {
  const decision = evaluateResume({
    job: row,
    events: f.events(),
    stopIntent: null,
    parentStopped: false,
    reportFresh: false,
    nowMs: Date.now(),
    mode: "manual",
    recentAutoResumes: 0,
  });
  assert.ok(decision.action === "resume", JSON.stringify(decision));
  return decision;
}

test("resume trust: explicit folder trust does not follow a replacement symlink", async (t) => {
  const f = hostJob(t, resumable);
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  await until(() => ofType(f.events(), "turn.confirmed")[0]);
  await f.killHost();
  const moved = join(f.root, "moved");
  fs.renameSync(row.workdir, moved);
  fs.symlinkSync(moved, row.workdir);
  const outcome = await f.transport.takeover(row, planOf(decide(f, row)), {
    anchor: "parent",
    split: "right",
    opened: () => assert.fail("opened replacement pane"),
  });
  assert.ok(!outcome.ok && outcome.held);
  assert.match(outcome.detail, /folder changed/);
  assert.equal(f.openedArgs.length, 1);
});

test("resume trust: automatic recovery holds new Codex hooks before replacing the spec or pane", async (t) => {
  const f = hostJob(t, resumable);
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  await until(() => ofType(f.events(), "turn.confirmed")[0]);
  const store = new Store(join(f.state, "jobs.sqlite"));
  t.after(() => store.close());
  store.insert(Job.parse({ ...row, host_epoch: 1 }));
  await f.killHost();
  const file = join(f.hostDir, "spec.json");
  const before = readFileSync(file, "utf8");
  mkdirSync(join(row.workdir, ".codex"));
  writeFileSync(join(row.workdir, ".codex", "config.toml"), "[hooks]\n");
  const [entry] = await recover({ store, rex: f.rex, stateDir: f.state, parentBlock: "parent", config: {} });
  assert.equal(entry?.action, "hold");
  assert.match(entry?.reason ?? "", /--trust-hooks/);
  assert.equal(store.get(row.id).held_for_inspection, true);
  assert.equal(f.openedArgs.length, 1);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("recover: a parent that comes back resumes its dead host job in a new epoch automatically", async (t) => {
  const f = hostJob(t, resumable);
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send("the brief", "brief-1");
  await until(() => ofType(f.events(), "turn.confirmed")[0]);
  const store = new Store(join(f.state, "jobs.sqlite"));
  t.after(() => store.close());
  store.insert(Job.parse({ ...row, host_epoch: 1, block_id: f.job.block_id }));
  await f.killHost();
  const ctx = { store, rex: f.rex, stateDir: f.state, parentBlock: "parent", config: {}, skipInstallCheck: true };
  const entries = await recover(ctx);
  assert.deepEqual(
    entries.map((entry) => [entry.id, entry.action, entry.resumed]),
    [[f.job.id, "resume", true]],
    JSON.stringify(entries),
  );
  const ended = await until(() => ofType(f.events(), "turn.ended").find((event) => event.turn === 2));
  assert.equal(ended.status, "completed");
  assert.deepEqual(
    ofType(f.events(), "host.started").map((event) => event.epoch),
    [1, 2],
  );
  assert.equal(store.get(f.job.id).host_epoch, 2);
  assert.equal(JSON.parse(readFileSync(join(f.hostDir, "auto-resumes.json"), "utf8")).length, 1);
});

const visibleLines = (text: string) =>
  stripTerminalEscapes(text)
    .split(/\r?\n|\r/)
    .filter((line) => line.trim() !== "");

test("PTY: a question with a secret answer, then an approval with y; the secret is never echoed", async (t) => {
  if (!HAS_PTY) return t.skip("Python 3 PTY unavailable");
  const question = {
    nativeId: "ask",
    method: "item/tool/requestUserInput",
    kind: "question",
    blocking: true,
    title: "Settings",
    questions: [
      { id: "q1", text: "Favourite colour?", secret: false },
      { id: "q2", text: "API key?", secret: true },
    ],
  };
  const approval = {
    nativeId: "cmd",
    method: "fake/command",
    kind: "command",
    blocking: true,
    title: "Run command",
    command: "pwd",
  };
  const f = hostJob(
    t,
    { turns: [{ requests: [question, approval], report: "{answers}" }] },
    { terminal: true, cols: 100, env: { LC_ALL: "en_US.UTF-8" } },
  );
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  await until(() => (f.screen().includes("Favourite colour?") ? true : undefined));
  await f.rex.type("pane-1", "teal\r");
  await until(() => (f.screen().includes("API key?") ? true : undefined));
  const secret = "sk-durability-secret-4242";
  const before = f.screen().length;
  await f.rex.type("pane-1", `${secret}\r`);
  await until(() => (f.screen().includes("y to approve") ? true : undefined));
  assert.ok(!f.screen().slice(before).includes(secret), "the secret was echoed");
  await f.rex.type("pane-1", "y\r");
  await until(
    () => ofType(f.events(), "request.resolved").find((event) => event.by === "pane" && event.outcome === "approve"),
    8000,
    "pane approval to resolve",
  );
  assert.equal((await f.wait(row)).status, "done");
  assert.equal(f.report(1), `${JSON.stringify({ q1: "teal", q2: secret })},approve`);
  const resolved = ofType(f.events(), "request.resolved");
  assert.deepEqual(
    resolved.map((event) => [event.by, event.outcome]),
    [
      ["pane", "answer"],
      ["pane", "approve"],
    ],
  );
  assert.ok(!f.screen().includes(secret));
  assert.ok(!readFileSync(join(f.hostDir, "events.jsonl"), "utf8").includes(secret));
  assert.ok(!readFileSync(join(f.jobDir, "screen.txt"), "utf8").includes(secret));
});

test("PTY: advertised persist scopes accept s/a in the pane and reject them when unadvertised", async (t) => {
  if (!HAS_PTY) return t.skip("Python 3 PTY unavailable");
  const sessionReq: FakeRequest = {
    nativeId: "cua-1",
    method: "mcpServer/elicitation/request",
    kind: "permission",
    persist: ["session", "always"],
    blocking: true,
    title: 'Allow Computer Use to use "Calculator"?',
    reason: "com.apple.calculator · click",
  };
  const alwaysReq: FakeRequest = {
    nativeId: "cua-2",
    method: "mcpServer/elicitation/request",
    kind: "permission",
    persist: ["session", "always"],
    blocking: true,
    title: 'Allow Computer Use to use "Safari"?',
    reason: "com.apple.Safari · click",
  };
  const oneShot: FakeRequest = {
    nativeId: "cmd-1",
    method: "fake/command",
    kind: "command",
    blocking: true,
    title: "Run command",
    command: "pwd",
  };
  const f = hostJob(
    t,
    { turns: [{ requests: [sessionReq, alwaysReq, oneShot], report: "{decisions}" }] },
    { terminal: true, cols: 100, env: { LC_ALL: "en_US.UTF-8" } },
  );
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  await until(() => (f.screen().includes("s this session") ? true : undefined));
  assert.ok(f.screen().includes("a always"));
  assert.ok(!f.screen().includes("For this tool call only."));
  await f.rex.type("pane-1", "s\r");
  await until(() => (f.screen().includes("Safari") ? true : undefined));
  await f.rex.type("pane-1", "a\r");
  await until(() => (f.screen().includes("y to approve") ? true : undefined));
  await f.rex.type("pane-1", "s\r");
  await until(() => (f.screen().includes("Use y or n for the displayed request.") ? true : undefined));
  await f.rex.type("pane-1", "y\r");
  await until(
    () =>
      ofType(f.events(), "request.resolved").find(
        (event) => event.by === "pane" && event.outcome === "approve" && event.persist === undefined,
      ),
    8000,
    "pane approval to resolve",
  );
  assert.equal((await f.wait(row)).status, "done");
  assert.equal(f.report(1), "approve:session,approve:always,approve");
  const resolved = ofType(f.events(), "request.resolved");
  assert.deepEqual(
    resolved.map((event) => [event.by, event.outcome, event.persist ?? null]),
    [
      ["pane", "approve", "session"],
      ["pane", "approve", "always"],
      ["pane", "approve", null],
    ],
  );
});

test("host: interrupt cancels pre-ack questions before turn start", async (t) => {
  const question = (nativeId: string, id: string) => ({
    nativeId,
    method: "item/tool/requestUserInput",
    kind: "question" as const,
    blocking: true,
    title: "Settings",
    questions: [{ id, text: "Pick one?", secret: false }],
  });
  const f = hostJob(t, {
    confirmTurn: "immediate",
    turns: [
      {
        preAck: [question("pre-ack-1", "q1"), question("pre-ack-2", "q2")],
        ending: "hold",
      },
    ],
  });
  assert.equal((await f.launch()).ok, true, f.screen());
  await f.send();
  const opened = await until(() => ofType(f.events(), "request.opened")[0]);
  assert.equal(opened.request.nativeTurnId, null);
  assert.equal(opened.request.blocking, true);

  const token = readFileSync(join(f.hostDir, "token"), "utf8").trim();
  await rawRpc(join(f.hostDir, "host.sock"), token, { op: "interrupt" });
  const resolved = await until(() =>
    ofType(f.events(), "request.resolved").find((event) => event.id === opened.request.id),
  );
  assert.deepEqual([resolved.outcome, resolved.by], ["cancel", "stop"]);
  const started = await until(() => ofType(f.events(), "turn.started")[0]);
  const ended = await until(() => ofType(f.events(), "turn.ended")[0]);
  assert.ok(started.seq > resolved.seq);
  assert.equal(ended.status, "interrupted");
  assert.equal(ofType(f.events(), "request.opened").length, 1);
  assert.ok(alive(f.pane().child), "the host must stay alive after a pre-ack interrupt");
  assert.deepEqual(await rawRpc(join(f.hostDir, "host.sock"), token, { op: "hello" }), {
    ok: true,
    value: { ready: true },
  });
});

test("PTY: Ctrl-C interrupts the running turn and the pane takes the next one", async (t) => {
  if (!HAS_PTY) return t.skip("Python 3 PTY unavailable");
  const f = hostJob(
    t,
    { turns: [{ ending: "hold" }, { report: "next" }] },
    { terminal: true, cols: 100, env: { LC_ALL: "en_US.UTF-8" } },
  );
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  await until(() => ofType(f.events(), "turn.started")[0]);
  await f.rex.type("pane-1", "\x03");
  const ended = await until(() => ofType(f.events(), "turn.ended")[0]);
  assert.deepEqual([ended.turn, ended.status], [1, "interrupted"]);
  const settled = await f.wait(row);
  assert.deepEqual([settled.status, settled.turn], ["error", 1]);
  assert.match(settled.failure?.message ?? "", /interrupted/);
  assert.ok(alive(f.pane().child), "Ctrl-C during a turn must not close the host");
  const next = await f.send("again");
  assert.deepEqual([next.turn, (await f.wait(next)).status], [2, "done"]);
});

test("PTY: a resize mid-turn re-renders the live footer and later output within the new width", async (t) => {
  if (!HAS_PTY) return t.skip("Python 3 PTY unavailable");
  const long = Array.from({ length: 30 }, (_, index) => `word${index}`).join(" ");
  const summary = "running-a-very-long-command-before-resize-1234567890";
  const tool = { id: "tool-1", status: "started", title: "long", kind: "run", summary } as const;
  const f = hostJob(
    t,
    { turns: [{ tools: [tool], outputGate: "release-output", messages: [long], report: "resized" }] },
    { terminal: true, cols: 120, env: { LC_ALL: "en_US.UTF-8", REX_PACK_TEST_PTY_RESIZE: "40" } },
  );
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  await until(() => (stripTerminalEscapes(f.screen()).includes("1234567890") ? true : undefined), 8000, "wide footer");
  const preResize = f.screen().length;
  f.pane().child.kill("SIGUSR1");
  const footer = await until(
    () => visibleLines(f.screen().slice(preResize)).findLast((line) => line.includes("…")),
    8000,
    "truncated footer after the resize",
  );
  assert.ok(displayWidth(footer) <= 40, `the resized footer is ${displayWidth(footer)} columns: ${footer}`);
  const before = f.screen().length;
  writeFileSync(join(f.root, "release-output"), "");
  assert.equal((await f.wait(row)).status, "done");
  const after = await until(
    () => {
      const text = f.screen().slice(before);
      return text.includes("word29") && text.includes("\x1b]7501;state=done") ? text : undefined;
    },
    8000,
    "resized narration and finish on the PTY",
  );
  const wide = visibleLines(after).filter((line) => displayWidth(line) > 40);
  assert.deepEqual(wide, [], "output after the resize overflows 40 columns");
  assert.ok(!/TypeError|RangeError|undefined/.test(after), after);
  assert.equal(f.report(1), "resized");
});

// Durability invariants: takeover preconditions and the pre-v3 protocol gate.

test("takeover: a live provider group blocks epoch 2 until it exits, and an epoch can't be skipped", async (t) => {
  const f = hostJob(t, {
    child: "normal",
    confirmTurn: "immediate",
    turns: [{ report: "first" }, { report: "second" }],
  });
  assert.equal((await f.launch()).ok, true, f.screen());
  const first = await f.send("first");
  assert.equal((await f.wait(first)).status, "done");
  const group1 = ofType(f.events(), "provider.spawned")[0]!;

  // Epoch 3 needs epoch 2's claim first, whatever state epoch 1 is in.
  const me = {
    pid: process.pid,
    startedAt: processInfo(process.pid)!.startedAt,
    socketPath: join(f.hostDir, "x.sock"),
  };
  assert.throws(() => claimHostEpoch(f.hostDir, 3, me), /host epoch 2 was never claimed; refusing to skip to epoch 3/);
  assert.equal(readEpochClaim(f.hostDir, 3), null);

  // The host dies but its provider group lives on: no replacement may claim the job beside it.
  await f.killHost();
  process.kill(-group1.pgid, 0);
  const blocked = f.startEpoch(2);
  const [code] = await blocked.exited;
  assert.notEqual(code, 0);
  assert.match(blocked.output(), new RegExp(`provider group ${group1.pgid} is still running; refusing to take over`));
  assert.equal(readEpochClaim(f.hostDir, 2), null);
  assert.equal(readHostLease(f.hostDir)?.epoch, 1);

  await groupGone(group1.pgid);
  const e2 = f.startEpoch(2);
  await e2.ready();
  assert.equal(readHostLease(f.hostDir)?.epoch, 2);
  const second = await f.send("second");
  assert.equal((await f.wait(second)).status, "done");
});

test("protocol gate: a live protocol-1 or protocol-2 host fences assertSupportedProtocol and takeJobLock until ESRCH", async (t) => {
  for (const version of [1, 2]) {
    const state = join(shortRoot(t), "state");
    const id = `legacy-${version}`;
    const hostDir = hostDirectory(state, id);
    mkdirSync(hostDir, { recursive: true, mode: 0o700 });
    const legacy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    t.after(() => killQuietly(legacy.pid!));
    await once(legacy, "spawn");
    const { startedAt } = processInfo(legacy.pid!)!;
    const socketPath = join(hostDir, "host.sock");
    // A pre-v3 lease has no protocolVersion; a protocol-1 host.started has none either.
    const lease = { epoch: 1, pid: legacy.pid, startedAt, socketPath, claimedAt: new Date().toISOString() };
    writeFileSync(join(hostDir, "lease.json"), `${JSON.stringify(lease)}\n`);
    const started = {
      seq: 1,
      at: new Date().toISOString(),
      type: "host.started",
      epoch: 1,
      pid: legacy.pid,
      startedAt,
      socketPath,
      ...(version === 2 ? { protocolVersion: 2 } : {}),
    };
    writeFileSync(join(hostDir, "events.jsonl"), `${JSON.stringify(started)}\n`);

    const fenced = (error: unknown) =>
      error instanceof LegacyHostError &&
      error.jobId === id &&
      error.host.pid === legacy.pid &&
      error.host.protocolVersion === version &&
      error.host.verified;
    assert.throws(() => assertSupportedProtocol(hostDir), LegacyHostError);
    assert.throws(() => assertSupportedProtocol(state, id), fenced);
    for (const kind of ["pane", "dispatch"] as const) {
      await assert.rejects(takeJobLock(state, id, kind), fenced);
      // The refused lock was given back.
      assert.equal(readLockClaim(join(state, `${id}.${kind}.lock`)), null);
    }
    // Takeover runs the same gate before anything else.
    const me = { pid: process.pid, startedAt: processInfo(process.pid)!.startedAt, socketPath };
    assert.throws(() => claimHostEpoch(hostDir, 2, me), LegacyHostError);

    legacy.kill("SIGKILL");
    await once(legacy, "exit");
    assert.throws(() => process.kill(legacy.pid!, 0), { code: "ESRCH" });
    assertSupportedProtocol(hostDir);
    assertSupportedProtocol(state, id);
    const release = await takeJobLock(state, id, "dispatch");
    assert.equal(readLockClaim(dispatchLockDirectory(state, id))?.pid, process.pid);
    release();
  }
});

// Durability invariants: the usage-limit wakeup identity guard and restore_wait across epochs.

test("usage limit: a wakeup that finds another account or model ends the turn failed and never sends turn 2", async (t) => {
  const cases = [
    {
      current: { ...identity, accountFingerprint: "b".repeat(64) },
      why: "the provider is no longer signed in to the same account",
    },
    { current: { ...identity, effectiveModel: "fake-model-2" }, why: "the provider no longer runs fake-model-1" },
  ];
  for (const { current, why } of cases) {
    const f = hostJob(t, {
      ...identity,
      verifyIdentityResult: current,
      confirmTurn: "immediate",
      turns: [{ failAfterConfirm: usageLimit, resetInMs: 1_500 }, { report: "must not run" }],
    });
    assert.equal((await f.launch()).ok, true, f.screen());
    const row = await f.send();
    assert.equal((await f.wait(row)).status, "waiting");
    const [waiting] = ofType(f.events(), "turn.waiting");
    const ended = await until(() => ofType(f.events(), "turn.ended").find((event) => event.turn === 1));
    assert.ok(Date.parse(ended.at) >= Date.parse(waiting!.resetAt), "the turn ended before the wakeup");
    assert.equal(ended.status, "failed");
    assert.equal(ended.failure?.message, `${usageLimit.message}; not continued: ${why}`);
    await sleep(150);
    assert.deepEqual(
      ofType(f.events(), "turn.accepted").map((event) => event.turn),
      [1],
    );
    assert.deepEqual(
      ofType(f.events(), "turn.dispatching").map((event) => event.turn),
      [1],
    );
    assert.ok(!existsSync(turnInputPath(f.hostDir, 2)));
  }
});

test("restore_wait: a host killed during a usage-limit wait is restored by epoch 2, which wakes at the reset and finishes", async (t) => {
  const f = hostJob(t, {
    nativeSessionId: "thread-w",
    ...identity,
    verifyIdentityResult: identity,
    confirmTurn: "immediate",
    turns: [{ failAfterConfirm: usageLimit, resetInMs: 2500 }],
    resumeTurns: [{ report: "continued: {text}" }],
  });
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send("the brief", "brief-1");
  assert.equal((await f.wait(row)).status, "waiting");
  const [waiting] = ofType(f.events(), "turn.waiting");
  assert.ok(waiting);
  await f.killHost();

  const decision = evaluateResume({
    job: row,
    events: f.events(),
    stopIntent: null,
    parentStopped: false,
    reportFresh: false,
    nowMs: Date.now(),
    mode: "manual",
    recentAutoResumes: 0,
  });
  assert.ok(decision.action === "restore_wait", JSON.stringify(decision));
  assert.deepEqual(
    [decision.sourceTurn, decision.rootTurn, decision.resetAt, decision.continuationId],
    [1, 1, waiting.resetAt, waiting.continuationId],
  );
  const plan: ResumePlan = {
    nativeSessionId: decision.nativeSessionId,
    sourceTurn: decision.sourceTurn,
    expectedAccountFingerprint: decision.accountFingerprint,
    expectedEffectiveModel: decision.effectiveModel,
    mode: "manual",
    rootTurn: decision.rootTurn,
    continuationId: decision.continuationId,
    restoreWaitResetAt: decision.resetAt,
  };
  const outcome = await f.transport.takeover(f.job, plan, {
    anchor: "parent",
    split: "right",
    timeoutMs: 8000,
    opened: (block) => {
      f.job.block_id = block;
    },
  });
  assert.equal(outcome.ok, true, f.screen("pane-2"));
  assert.equal(readHostLease(f.hostDir)?.epoch, 2);

  const ended = await until(
    () => ofType(f.events(), "turn.ended").find((event) => event.turn === 2),
    10_000,
    "turn 2 to end",
  );
  assert.equal(ended.status, "completed");
  const continued = ofType(f.events(), "turn.accepted").find((event) => event.turn === 2)!;
  assert.ok(Date.parse(continued.at) >= Date.parse(waiting.resetAt), "epoch 2 woke before the reset");
  assert.deepEqual(
    [continued.by, continued.sourceTurn, continued.continuationId, continued.commandId],
    ["retry", 1, waiting.continuationId, waiting.continuationId],
  );
  const dispatching = ofType(f.events(), "turn.dispatching").find((event) => event.turn === 2);
  assert.equal(dispatching?.epoch, 2, "turn 2 was sent by epoch 2");
  assert.equal(readFileSync(turnInputPath(f.hostDir, 2), "utf8"), CONTINUE_NUDGE);
  assert.equal(f.report(2), `continued: ${CONTINUE_NUDGE}`);
  // Only epoch 1 recorded the wait; turn 1 is never ended or resent by the restore.
  assert.equal(ofType(f.events(), "turn.waiting").length, 1);
  assert.deepEqual(
    ofType(f.events(), "turn.accepted").map((event) => [event.turn, event.by]),
    [
      [1, "cli"],
      [2, "retry"],
    ],
  );
});

// Durability invariants: writer poisoning, sun_path, and stop records.

test("event log: a failed write poisons the writer, so later appends throw even once the fault clears", (t) => {
  const hostDir = shortRoot(t);
  const log = EventLog.open(hostDir);
  const event = { type: "message", nativeTurnId: "n", text: "ok" } as const;
  log.append(event);
  assert.equal(log.sync(), true);
  const before = readFileSync(join(hostDir, "events.jsonl"), "utf8");
  const writeSync = t.mock.method(fs, "writeSync", () => {
    throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => log.append(event), { code: "EIO" });
  } finally {
    writeSync.mock.restore();
    syncBuiltinESMExports();
  }
  assert.throws(() => log.append(event), /host event log is unwritable after an I\/O error: EIO/);
  assert.equal(log.sync(), false, "a poisoned writer can't vouch for a durable tail");
  assert.equal(readFileSync(join(hostDir, "events.jsonl"), "utf8"), before);
  // A fresh writer for the next epoch is what continues the log.
  assert.equal(log.nextSeq, 2);
});

test("event log: sync refuses an unreadable lease without poisoning, and never recreates a missing log", (t) => {
  const hostDir = shortRoot(t);
  const log = EventLog.open(hostDir);
  log.append({ type: "message", nativeTurnId: "n", text: "ok" });
  writeFileSync(join(hostDir, "lease.json"), "{not json");
  assert.equal(log.sync(), false, "an unreadable lease can't prove this epoch current");
  rmSync(join(hostDir, "lease.json"));
  assert.equal(log.sync(), true, "an unreadable lease poisoned the writer");
  rmSync(join(hostDir, "events.jsonl"));
  assert.equal(log.sync(), false, "a missing log synced");
  assert.ok(!existsSync(join(hostDir, "events.jsonl")), "sync created an empty log");
});

test("socketFor: every path fits the 100-byte sun_path and each epoch gets its own", () => {
  const cases = [
    ["/tmp/rp-short/hosts/job", "job"],
    [join("/tmp", "h".repeat(120)), "short-job"],
    [join("/tmp", "h".repeat(150)), "j".repeat(120)],
    [join("/tmp", "k".repeat(150)), "j".repeat(120)],
  ] as const;
  const seen = new Set<string>();
  for (const [hostDir, jobId] of cases) {
    const paths = [1, 2, 3, 99999].map((epoch) => socketFor(hostDir, jobId, epoch));
    for (const path of paths) {
      assert.ok(Buffer.byteLength(path) <= 100, `${path} is ${Buffer.byteLength(path)} bytes`);
      assert.ok(!seen.has(path), `${path} is shared`);
      seen.add(path);
    }
    assert.equal(socketFor(hostDir, jobId), paths[0]);
  }
  assert.equal(socketFor("/tmp/rp-short/hosts/job", "job", 2), "/tmp/rp-short/hosts/job/host-e2.sock");
});

test("stop records: other names hash behind _ without meeting a plain ID, and an unreadable record still stops", (t) => {
  const state = shortRoot(t);
  assert.equal(stopKey("job-1"), "job-1");
  assert.throws(() => stopKey(""), /invalid job ID/);
  const odd = ["a/b", "../job-1", "_job-1", ".hidden", "job 1", "é"];
  const keys = odd.map(stopKey);
  for (const [index, key] of keys.entries()) {
    assert.match(key, /^_[0-9a-f]{64}$/, odd[index]);
    assert.ok(!isJobId(key), `${key} could collide with a plain job ID`);
  }
  assert.equal(new Set(keys).size, keys.length);
  for (const name of odd) {
    assert.equal(join(state, "stops", `${stopKey(name)}.json`), stopRecordPath(state, name));
    assert.equal(readStopIntent(state, name), null);
  }
  const intent = { requestedAt: new Date().toISOString(), by: "cli_cancel" } as const;
  writeStopIntent(state, "a/b", intent);
  assert.deepEqual(readStopIntent(state, "a/b"), intent);
  assert.equal(readStopIntent(state, "_job-1"), null);

  // Garbage, a folder, and (for a non-root user) a record that can't be opened all still count as a stop.
  const unreadable = { requestedAt: "", by: "cli_cancel", reason: "unreadable stop record" };
  writeFileSync(stopRecordPath(state, "job-1"), "{not json");
  assert.deepEqual(readStopIntent(state, "job-1"), unreadable);
  mkdirSync(stopRecordPath(state, "job-2"));
  assert.deepEqual(readStopIntent(state, "job-2"), unreadable);
  if (process.getuid?.() !== 0) {
    writeFileSync(stopRecordPath(state, "job-3"), `${JSON.stringify(intent)}\n`);
    chmodSync(stopRecordPath(state, "job-3"), 0o000);
    assert.deepEqual(readStopIntent(state, "job-3"), unreadable);
  }
  // An unreadable record is replaced by the next readable stop.
  writeStopIntent(state, "job-1", intent);
  assert.deepEqual(readStopIntent(state, "job-1"), intent);
});

test("PTY: board answers stay bound to the displayed request and never become another approval", async (t) => {
  if (!HAS_PTY) return t.skip("Python 3 PTY unavailable");
  const question = {
    nativeId: "ask",
    method: "item/tool/requestUserInput",
    kind: "question",
    blocking: true,
    title: "Settings",
    questions: [{ id: "q", text: "Colour choice?", secret: false }],
  };
  const approval = {
    nativeId: "cmd",
    method: "fake/command",
    kind: "command",
    blocking: true,
    title: "Run command",
    command: "pwd",
  };
  const f = hostJob(
    t,
    { turns: [{ requests: [question, approval], report: "{answers}" }] },
    { terminal: true, cols: 100 },
  );
  assert.equal((await f.launch()).ok, true, f.screen());
  const row = await f.send();
  await until(() => (f.screen().includes("Colour choice?") ? true : undefined));
  const first = ofType(f.events(), "request.opened")[0]!.request;
  await f.rex.type("pane-1", `/pack-answer ${first.id} ${first.seq} "lime"\r`);
  await until(() => (f.screen().includes("y to approve") ? true : undefined));
  const second = ofType(f.events(), "request.opened")[1]!.request;
  await f.rex.type("pane-1", `/pack-answer ${second.id} ${first.seq} "allow"\r`);
  await until(() => (f.screen().includes("no longer displayed") ? true : undefined));
  await f.rex.type("pane-1", `/pack-answer ${second.id} ${second.seq} "deny"\r`);
  assert.equal((await f.wait(row)).status, "done");
  assert.deepEqual(
    ofType(f.events(), "request.resolved").map((e) => [e.by, e.outcome]),
    [
      ["pane", "answer"],
      ["pane", "deny"],
    ],
  );
});
