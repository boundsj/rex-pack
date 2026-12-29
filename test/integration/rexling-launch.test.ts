import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { CLI } from "../../src/install.ts";
import {
  buildAuthChallengeBytes,
  METHOD_SCHEMAS,
  parseMethodResult,
  type RexlingMethod,
  type Thread,
} from "../../src/protocol/rexling-v1.ts";
import { type Pane, ReaderDB } from "../../src/rexling/db.ts";
import { isolatedSocket, type Launcher, scriptedLauncher } from "../../src/rexling/launcher.ts";
import { startCoordinator } from "../../src/rexling/server.ts";
import { WorkerRecovery } from "../../src/rexling/worker-recovery.ts";
import { grantPath } from "../../src/rexling/worker-registration.ts";
import { probeSocket, readPrivate, rexlingPaths } from "../../src/sys/rexling-paths.ts";

const secret = () => randomBytes(32).toString("base64url");
const mode = (p: string) => statSync(p).mode & 0o777;
const scripted = { REX_PACK_REXLING_SCRIPTED_CLAUDE: "1" };
async function waitFor<T>(check: () => Promise<T | undefined>, description: string) {
  for (let n = 0; n < 240; n++) {
    const value = await check();
    if (value !== undefined) return value;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${description}`);
}
function channel(t: TestContext, path: string) {
  const socket = createConnection(path);
  t.after(() => socket.destroy());
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  const write = (frame: object) => socket.write(`${JSON.stringify(frame)}\n`);
  async function next() {
    const line = await lines.next();
    assert.ok(!line.done);
    return JSON.parse(line.value);
  }
  async function request(method: string, params: object = {}) {
    const id = randomUUID();
    write({ method, params, id });
    const reply = await next();
    assert.equal(reply.id, id);
    return reply;
  }
  async function call<M extends RexlingMethod>(method: M, params: object = {}) {
    const reply = await request(method, params);
    assert.ok(!reply.error, JSON.stringify(reply.error));
    return parseMethodResult(method, reply.result);
  }
  return { socket, write, next, call, request };
}

function fixture(t: TestContext) {
  const HOME = mkdtempSync(join(realpathSync("/tmp"), "rxl-"));
  const project = join(HOME, "project");
  mkdirSync(project);
  const env: NodeJS.ProcessEnv = { HOME, PATH: "", REX_PACK_STATE_DIR: join(HOME, "custom") };
  const paths = rexlingPaths(env);
  const db = join(paths.state, "reader.sqlite");
  const children: ChildProcess[] = [];
  const logs: Buffer[] = [];
  const cleanup: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const stop of cleanup) await stop();
    for (const child of children.reverse()) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
    rmSync(HOME, { recursive: true, force: true });
  });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const deviceId = "phone";
  const { status } = JSON.parse(
    execFileSync(
      process.execPath,
      [
        CLI,
        "rexling",
        "setup",
        "--yes",
        "--enroll-device",
        deviceId,
        "--enroll-public-key",
        publicKey.export({ format: "jwk" }).x!,
        "--json",
      ],
      { env, encoding: "utf8" },
    ),
  );
  function spawnLocal(command: string, args: string[], extra: NodeJS.ProcessEnv) {
    const child = spawn(command, args, { env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    child.stderr.on("data", (b) => logs.push(b));
    child.stdout.on("data", (b) => logs.push(b));
    return child;
  }
  async function start(extra: NodeJS.ProcessEnv = {}) {
    const child = spawnLocal(process.execPath, [CLI, "rexling", "start", "--foreground", "--json"], extra);
    return waitFor(async () => {
      assert.equal(child.exitCode, null, Buffer.concat(logs).toString());
      return (await probeSocket(paths.health, true)) ? child : undefined;
    }, "coordinator");
  }
  async function auth() {
    const c = channel(t, paths.reader);
    const { challenge } = await c.call("hello", {
      versions: [1],
      clientVersion: "test",
      deviceId,
      accountId: status.accountId,
      hostId: status.hostId,
    });
    const signed = await c.call("auth", {
      signature: sign(null, buildAuthChallengeBytes(challenge), privateKey).toString("base64url"),
    });
    const list = () => c.call("threads.list", { limit: 100 });
    const idle = (readerId: string | null) =>
      waitFor(
        async () => (await list()).threads.find((v) => v.readerId === readerId && v.state === "idle"),
        "idle pane",
      );
    return { ...c, signed, list, idle };
  }
  async function injected(launcher: Launcher) {
    cleanup.push(await startCoordinator(paths, "1.0.0", async () => status, scripted, launcher));
    return auth();
  }
  function scan(...canaries: string[]) {
    const bytes = Buffer.concat([
      ...logs,
      ...["", "-wal", "-shm"].map((suffix) => {
        assert.equal(mode(db + suffix), 0o600);
        return readFileSync(db + suffix);
      }),
    ]);
    for (const value of canaries) assert.ok(!bytes.includes(value), "sensitive value persisted");
  }
  return { HOME, env, db, paths, project, auth, start, injected, spawnLocal, scan };
}

for (const enabled of [false, true])
  test(enabled ? "scripted launch fails closed without an explicit isolated socket" : "production rejects starts", {
    timeout: 15000,
  }, async (t) => {
    const f = fixture(t);
    await f.start(enabled ? scripted : {});
    const c = await f.auth();
    const caps = await c.call("capabilities");
    assert.deepEqual(caps, c.signed.capabilities);
    assert.deepEqual((await c.call("status")).capabilities, caps);
    for (const feature of ["threads.start", "threads.start.new_pane", "threads.check_start"])
      assert.equal(caps.features.includes(feature), enabled);
    const operationId = randomUUID();
    const { error } = await c.request("threads.start", { operationId, project: f.project, provider: "claude" });
    assert.equal(error.code, enabled ? "transport_unavailable" : "unsupported_action");
    const agy = await c.request("threads.start", { operationId: randomUUID(), project: f.project, provider: "agy" });
    assert.equal(agy.error.code, "unsupported_action");
    assert.equal(error.effect, "none");
    assert.deepEqual((await c.list()).threads, []);
    assert.ok(!existsSync(join(f.paths.runtime, "workers")));
    if (enabled)
      assert.deepEqual(await c.call("threads.check_start", { operationId, fenceIfMissing: false }), { start: null });
  });

test("corrupt reader.sqlite is refused without replacing history", (t) => {
  const f = fixture(t);
  const data = randomBytes(1024);
  writeFileSync(f.db, data, { mode: 0o600 });
  const result = spawnSync(process.execPath, [CLI, "rexling", "start", "--foreground", "--json"], {
    env: f.env,
    timeout: 5000,
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).error.code, "storage_unavailable");
  assert.deepEqual(readFileSync(f.db), data);
});

test("early worker waits for matching pane, checks PID and protocol, consumes its launch token once", {
  timeout: 20000,
}, async (t) => {
  const f = fixture(t);
  const pane = { sessionId: `session:${randomUUID()}`, blockId: `block:${randomUUID()}` };
  const ready = Promise.withResolvers<string>();
  const creation = Promise.withResolvers<Pane>();
  const c = await f.injected({
    async prepare() {
      return (id) => {
        ready.resolve(id);
        return creation.promise;
      };
    },
    async verify(target, pid) {
      return target.blockId === pane.blockId && pid === process.pid ? "test-start" : null;
    },
  });
  const operationId = randomUUID(),
    prompt = secret();
  const params = { operationId, provider: "claude", project: f.project };
  assert.equal((await c.request("threads.start", { ...params, prompt })).error.code, "invalid_request");
  assert.equal((await c.request("threads.start", { ...params, project: null })).error.code, "invalid_request");
  const start = await c.call("threads.start", params);
  const launchId = await ready.promise;
  const file = grantPath(f.paths, launchId);
  const { context, instanceId, proof } = JSON.parse(readPrivate(file)!);
  const reconnectSecret = secret();
  const identity = { pid: process.pid, blockId: pane.blockId, protocol: 1 };
  const frame = {
    method: "register",
    launchId,
    context,
    instanceId,
    secret: proof.token,
    reconnectSecret,
    process: identity,
  };
  const worker = channel(t, f.paths.worker);
  worker.write(frame);
  await sleep(100);
  assert.equal(JSON.parse(readPrivate(file)!).proof.token, proof.token);
  assert.equal((await c.list()).threads[0]?.state, "creating");
  assert.equal(mode(file), 0o600);
  creation.resolve(pane);
  assert.equal((await worker.next()).readerId, start.readerId);
  const thread = await c.idle(start.readerId);
  assert.equal(thread.blockId, pane.blockId);
  assert.ok(!readPrivate(file)!.includes(proof.token));
  worker.socket.destroy();
  await waitFor(async () => (await c.list()).threads.find((t) => t.state === "unavailable"), "disconnect");
  const reconnect = { method: "reconnect", launchId, instanceId, context, secret: reconnectSecret, process: identity };
  for (const invalid of [
    frame,
    ...[{ pid: 1 }, { protocol: 0 }, { protocol: 3 }, { blockId: `block:${randomUUID()}` }].map((p) => ({
      ...reconnect,
      process: { ...identity, ...p },
    })),
  ]) {
    const replay = channel(t, f.paths.worker);
    replay.write(invalid);
    assert.equal((await replay.next()).error, "unauthorized");
  }
  const fresh = channel(t, f.paths.worker);
  fresh.write(reconnect);
  assert.equal((await fresh.next()).readerId, start.readerId);
  f.scan(proof.token, reconnectSecret, prompt, context.configDigest, context.credentialDigest);
});

test("a missing-start fence wins while pane validation is suspended", { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let launched = 0;
  const c = await f.injected({
    async prepare() {
      entered.resolve();
      await release.promise;
      return async () => {
        launched++;
        throw new Error();
      };
    },
    async verify() {
      return null;
    },
  });
  const other = await f.auth();
  const operationId = randomUUID();
  const original = c.call("threads.start", { operationId, provider: "claude", project: f.project });
  await entered.promise;
  assert.deepEqual(await other.call("threads.check_start", { operationId, fenceIfMissing: false }), { start: null });
  const fence = await other.call("threads.check_start", { operationId, fenceIfMissing: true });
  release.resolve();
  assert.deepEqual(fence.start, {
    startId: operationId,
    status: "not_sent",
    readerId: null,
    binding: null,
    state: null,
  });
  assert.deepEqual(await original, fence.start);
  assert.equal(launched, 0);
  assert.deepEqual((await c.list()).threads, []);
});

test("isolated Rex launches one session and one split, persists starts and fences and reattaches both PIDs after SIGKILL", {
  timeout: 60000,
}, async (t) => {
  if (process.platform !== "darwin" || spawnSync("rex", ["--help"]).error?.code === "ENOENT")
    return t.skip("requires macOS Rex CLI");
  const f = fixture(t);
  const socket = join(f.HOME, "Library/Application Support/rex/server.sock");
  const rexEnv = { PATH: process.env.PATH, REX_SOCKET: socket, SHELL: "/bin/sh" };
  const server = f.spawnLocal(
    "rex",
    [
      "server",
      "run",
      "--state-dir",
      join(f.HOME, "server"),
      "--restore=false",
      "--autostart=false",
      "--log-level",
      "error",
    ],
    rexEnv,
  );
  await waitFor(async () => {
    assert.equal(server.exitCode, null);
    return existsSync(socket) ? true : undefined;
  }, "private Rex server");
  const rex = (...args: string[]) =>
    JSON.parse(
      execFileSync("rex", ["--server", `unix://${socket}`, "--autostart=false", ...args], {
        env: { ...f.env, ...rexEnv },
        encoding: "utf8",
        timeout: 5000,
      }),
    );
  const status = () => rex("server", "status", "--json");
  assert.equal(status().pid, server.pid);
  assert.equal(status().session_count, 0);
  const canary = secret();
  const env = {
    ...rexEnv,
    ...scripted,
    REX_PACK_REXLING_TEST_SOCKET: socket,
    REX_PACK_REXLING_DEFAULT_PROJECT: f.project,
    ANTHROPIC_API_KEY: canary,
  };
  assert.equal(scriptedLauncher(f.paths, { ...rexEnv, ...scripted }), null);
  assert.equal(scriptedLauncher(f.paths, { ...rexEnv, ...scripted, REX_BLOCK: "inherited" }), null);
  assert.equal(scriptedLauncher(f.paths, { ...env, REX_PACK_REXLING_TEST_SOCKET: "" }), null);
  assert.ok(scriptedLauncher(f.paths, { ...env, REX_BLOCK: "inherited" }));
  const coordinator = await f.start(env);
  const reader = await f.auth();
  const follower = await f.auth();
  const { cursor } = await follower.list();
  await follower.call("threads.follow", { scope: "index", cursor });
  const operationId = randomUUID();
  const params = { provider: "claude", operationId };
  const first = await reader.call("threads.start", {
    ...params,
    operationId: operationId.toUpperCase(),
    project: null,
    placement: null,
    selection: {},
  });
  assert.deepEqual(first, {
    startId: operationId,
    status: "accepted",
    readerId: first.readerId,
    binding: 1,
    state: "creating",
  });
  assert.deepEqual(await reader.call("threads.start", params), first);
  assert.deepEqual(await reader.call("threads.check_start", { operationId, fenceIfMissing: true }), { start: first });
  for (const change of [
    { project: f.HOME },
    { selection: { model: "other" } },
    { provider: "codex" },
    { placement: { kind: "new_session", label: "another" } },
  ]) {
    const { error } = await reader.request("threads.start", { ...params, ...change });
    assert.equal(error.code, "operation_scope_conflict");
    assert.equal(error.effect, "none");
  }

  const a = await reader.idle(first.readerId);
  await waitFor(async () => {
    const { content } = rex(
      "api",
      "call",
      "com.superlogical.terminal.format",
      JSON.stringify({ session_id: a.sessionId, block_id: a.blockId, args: { format: "text", trim: true } }),
    );
    return content === "Rexling · scripted Claude · idle" ? true : undefined;
  }, "sanitized visible status");
  assert.equal(a.project, f.project);
  assert.ok(a.blockId && a.sessionId);
  for (let i = 1; i <= a.metaRevision; i++) {
    const { event } = await follower.next();
    assert.deepEqual([event.type, event.readerId, event.metaRevision], ["index.changed", a.readerId, i]);
  }
  const view = () => rex("api", "call", "session.view", JSON.stringify({ session_id: a.sessionId }));
  const windowId = view().windows[0].window_id;
  const placement = { kind: "new_pane", sessionId: a.sessionId, splitFrom: a.blockId, windowId };
  const split = { ...params, operationId: randomUUID(), project: f.project, placement };
  const refused = await reader.request("threads.start", {
    ...split,
    placement: { ...placement, windowId: `window:${randomUUID()}` },
  });
  assert.equal(refused.error.code, "invalid_request");
  assert.equal(refused.error.effect, "none");
  const second = await reader.call("threads.start", split);
  const b = await reader.idle(second.readerId);
  assert.notEqual(a.blockId, b.blockId);
  assert.equal(b.sessionId, a.sessionId);
  const fenced = randomUUID();
  const { start } = await reader.call("threads.check_start", { operationId: fenced, fenceIfMissing: true });
  assert.equal(start?.status, "not_sent");
  const count = () =>
    assert.deepEqual(
      [status().session_count, view().windows.length, view().windows[0].layers[0].blocks.length],
      [1, 1, 2],
    );
  count();
  const binding = (thread: Thread) => {
    const db = new DatabaseSync(f.db, { readOnly: true });
    try {
      assert.equal(db.prepare("PRAGMA journal_mode").get()!.journal_mode, "wal");
      const row = db
        .prepare("SELECT pid,session_id,block_id,generation,worker_instance,started_at FROM bindings WHERE reader_id=?")
        .get(thread.readerId)!;
      const processInfo = rex(
        "api",
        "call",
        "com.superlogical.terminal.process",
        JSON.stringify({ session_id: thread.sessionId, block_id: thread.blockId, args: {} }),
      );
      assert.deepEqual(
        [row.pid, row.session_id, row.block_id, row.generation],
        [processInfo.child.pid, thread.sessionId, thread.blockId, 1],
      );
      return row;
    } finally {
      db.close();
    }
  };
  const before = [a, b].map(binding);
  f.scan(canary);
  const epoch = () => {
    const db = new DatabaseSync(f.db, { readOnly: true });
    try {
      return Number(db.prepare("SELECT epoch FROM meta").get()!.epoch);
    } finally {
      db.close();
    }
  };
  const previousEpoch = epoch();
  const snapshot = await reader.list();
  const exit = once(coordinator, "exit");
  coordinator.kill("SIGKILL");
  await exit;
  await f.start(env);
  assert.equal(epoch(), previousEpoch + 1);
  const fresh = await f.auth();
  const resumed = await f.auth();
  await resumed.call("threads.follow", { scope: "index", cursor: snapshot.cursor });
  const aa = await fresh.idle(a.readerId),
    bb = await fresh.idle(b.readerId);
  const events = [];
  for (let i = 0; i < 4; i++) events.push((await resumed.next()).event);
  for (const thread of [aa, bb]) {
    assert.deepEqual(
      events.filter((e) => e.readerId === thread.readerId).map((e) => e.data.change),
      ["unavailable", "upsert"],
    );
  }
  assert.ok(aa.metaRevision > a.metaRevision && bb.metaRevision > b.metaRevision);
  assert.deepEqual([aa, bb].map(binding), before);
  assert.deepEqual(await fresh.call("threads.start", params), first);
  assert.deepEqual(await fresh.call("threads.start", split), second);
  assert.deepEqual(await fresh.call("threads.start", { ...params, operationId: fenced }), start);
  assert.deepEqual(await fresh.call("threads.check_start", { operationId: fenced, fenceIfMissing: false }), { start });
  assert.equal((await fresh.list()).threads.length, 2);
  count();
  f.scan(canary);
  const stopped = once(server, "exit");
  server.kill("SIGTERM");
  await stopped;
  await waitFor(
    async () =>
      (await fresh.list()).threads.every((v) => v.state === "unavailable" && v.reason === "worker_exited")
        ? true
        : undefined,
    "closed panes",
  );
});

test("a lost create reply cannot be retried or fenced as unsent", { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  let attempts = 0;
  const c = await f.injected({
    async prepare() {
      return async () => {
        attempts++;
        throw new Error("Lost response");
      };
    },
    async verify() {
      return null;
    },
  });
  const params = { operationId: randomUUID(), provider: "claude", project: f.project };
  const accepted = await c.call("threads.start", params);
  const lost = await waitFor(
    async () => (await c.list()).threads.find((thread) => thread.state === "unavailable"),
    "unknown outcome",
  );
  assert.equal(lost.reason, "start_unknown");
  assert.equal(lost.readerId, accepted.readerId);
  assert.deepEqual(await c.call("threads.check_start", { operationId: params.operationId, fenceIfMissing: true }), {
    start: accepted,
  });
  assert.deepEqual(await c.call("threads.start", params), accepted);
  assert.equal(attempts, 1);
});

test("scripted launcher requires an explicit contained socket, rejects the real home and personal socket aliases", async (t) => {
  const f = fixture(t);
  const personal = join(f.HOME, "person");
  const dir = join(personal, "Library/Application Support/rex");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "server.sock");
  const server = createServer((socket) => socket.destroy());
  server.listen(file);
  await once(server, "listening");
  try {
    chmodSync(file, 0o600);
    const env = { PATH: process.env.PATH, ...scripted, REX_SOCKET: file };
    assert.equal(scriptedLauncher(f.paths, env), null);
    for (const invalid of ["", join(f.HOME, "missing.sock"), "relative.sock"])
      assert.equal(scriptedLauncher(f.paths, { ...env, REX_PACK_REXLING_TEST_SOCKET: invalid }), null);
    const explicit = { ...env, REX_PACK_REXLING_TEST_SOCKET: file };
    assert.equal(scriptedLauncher({ ...f.paths, home: f.project }, explicit), null);
    assert.equal(scriptedLauncher({ ...f.paths, home: userInfo().homedir }, explicit), null);
    await assert.rejects(
      startCoordinator(
        { ...f.paths, home: userInfo().homedir },
        "1.0.0",
        async () => {
          throw new Error();
        },
        explicit,
      ),
      /isolated home/,
    );
    assert.ok(!existsSync(f.db));
    assert.equal(isolatedSocket(personal, file, personal), null);
    assert.equal(isolatedSocket(f.HOME, file, f.project), null);
    assert.ok(isolatedSocket(f.HOME, file));
    assert.equal(isolatedSocket(dir, file, personal), null);
    assert.equal(isolatedSocket(f.HOME, file, personal), null);
    if (process.platform === "darwin") {
      const lower = file.replace("/Library/", "/library/");
      const data = "/System/Volumes/Data";
      for (const [home, alias] of [
        [f.HOME, lower],
        [data + f.HOME, data + file],
      ]) {
        assert.equal(isolatedSocket(home, alias, personal), null);
        if (existsSync(alias)) {
          assert.equal(statSync(alias).ino, statSync(file).ino);
          assert.ok(isolatedSocket(home, alias));
        }
      }
      assert.equal(isolatedSocket(data + personal, data + file, personal), null);
    }
  } finally {
    server.close();
    await once(server, "close");
  }
});

type Fixture = ReturnType<typeof fixture>;

async function killChild(child: ChildProcess) {
  const exit = once(child, "exit");
  child.kill("SIGKILL");
  await exit;
}

async function interruptedStart(f: Fixture, stage: string) {
  const coordinator = f.spawnLocal(
    process.execPath,
    [join(import.meta.dirname, "../helpers/rexling-launch-coordinator.ts"), stage],
    scripted,
  );
  await waitFor(async () => {
    assert.equal(coordinator.exitCode, null);
    return (await probeSocket(f.paths.health, true)) ? true : undefined;
  }, "coordinator");
  const c = await f.auth();
  const params = { operationId: randomUUID(), provider: "claude", project: f.project };
  const start = await c.call("threads.start", params);
  const file = grantPath(f.paths, readFileSync(join(f.HOME, "launch"), "utf8"));
  const created = join(f.HOME, "created");
  assert.equal(existsSync(created), stage !== "before-create");
  const bound = stage !== "before-create" && stage !== "before-bind";
  const thread = await waitFor(
    async () => (await c.list()).threads.find((v) => v.state === (bound ? "opening" : "creating")),
    "launch stage",
  );
  const binding = () => {
    const db = new DatabaseSync(f.db, { readOnly: true });
    try {
      return db.prepare("SELECT ended_at,pid,reconnect_verifier FROM bindings WHERE reader_id=?").get(thread.readerId)!;
    } finally {
      db.close();
    }
  };
  return { coordinator, params, start, file, thread, binding, c };
}

for (const stage of ["before-create", "before-bind", "after-bind"])
  test(`SIGKILL ${stage} reconciles the original reservation without another launch`, {
    timeout: 20_000,
  }, async (t) => {
    const f = fixture(t);
    const { coordinator, params, start, file, thread, binding } = await interruptedStart(f, stage);
    await killChild(coordinator);
    assert.equal(binding().ended_at, null);
    assert.ok(existsSync(file));
    if (stage === "after-bind") {
      const grant = JSON.parse(readPrivate(file)!);
      grant.proof.expires = Date.now() + 2500;
      writeFileSync(file, JSON.stringify(grant));
    }
    await f.start(scripted);
    const c = await f.auth();
    if (stage === "after-bind") {
      assert.equal(binding().ended_at, null);
      assert.ok(existsSync(file));
      await waitFor(async () => binding().ended_at ?? undefined, "restored token expiry");
    }
    const { threads } = await c.list();
    assert.equal(threads.length, 1);
    const [row] = threads;
    assert.equal(row!.readerId, start.readerId);
    assert.equal(row!.blockId, thread.blockId);
    assert.equal(row!.state, "unavailable");
    assert.equal(row!.reason, stage === "after-bind" ? "registration_expired" : "start_unknown");
    assert.ok(binding().ended_at);
    assert.equal(existsSync(file), false);
    assert.deepEqual(await c.call("threads.start", params), start);
    assert.deepEqual(
      (await c.call("threads.check_start", { operationId: params.operationId, fenceIfMissing: true })).start,
      start,
    );
  });

for (const when of ["offline", "disconnected"])
  test(`retire a worker proven dead while ${when} and remove its credential`, { timeout: 20_000 }, async (t) => {
    const f = fixture(t);
    const { coordinator, file, thread, binding, c } = await interruptedStart(f, "after-bind");
    const child = f.spawnLocal(process.execPath, ["-e", "setInterval(()=>{},60000)"], {});
    const grant = JSON.parse(readPrivate(file)!);
    const socket = channel(t, f.paths.worker);
    socket.write({
      method: "register",
      instanceId: grant.instanceId,
      launchId: readFileSync(join(f.HOME, "launch"), "utf8"),
      context: grant.context,
      secret: grant.proof.token,
      reconnectSecret: secret(),
      process: { pid: child.pid, blockId: thread.blockId, protocol: 2 },
    });
    assert.equal((await socket.next()).readerId, thread.readerId);
    assert.ok(binding().reconnect_verifier);
    if (when === "offline") {
      await killChild(coordinator);
      await killChild(child);
      await f.start(scripted);
      assert.ok(binding().ended_at);
    } else {
      socket.socket.destroy();
      await waitFor(async () => (await c.list()).threads.find((v) => v.reason === "worker_disconnected"), "disconnect");
      await sleep(800);
      assert.equal(binding().ended_at, null);
      assert.ok(existsSync(file));
      await killChild(child);
      await waitFor(async () => binding().ended_at ?? undefined, "second process check");
    }
    const reader = await f.auth();
    const [row] = (await reader.list()).threads;
    assert.equal(row!.state, "unavailable");
    assert.equal(row!.reason, "worker_exited");
    assert.equal(binding().reconnect_verifier, null);
    assert.equal(existsSync(file), false);
  });

test("unknown PID evidence stays fenced and retries with capped backoff until reconnect", (t) => {
  const f = fixture(t);
  const db = new ReaderDB(f.paths);
  let checks = 0;
  const recovery = new WorkerRecovery(db, () => {
    checks++;
    return { liveness: "unknown" };
  });
  try {
    const readerId = randomUUID(),
      instanceId = randomUUID();
    const request = METHOD_SCHEMAS["threads.start"].params.parse({ provider: "claude", operationId: randomUUID() });
    const pane = { sessionId: `session:${randomUUID()}`, blockId: `block:${randomUUID()}` };
    db.reserve(request, "test", f.project, readerId, instanceId);
    db.bind(readerId, pane);
    const verifier = secret();
    db.online(readerId, { ...pane, pid: process.pid, startedAt: "test", protocol: 2, instanceId, verifier });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    recovery.restore([]);
    assert.equal(checks, 1);
    for (const delay of [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      const previous = checks;
      t.mock.timers.tick(delay - 1);
      assert.equal(checks, previous);
      t.mock.timers.tick(1);
      assert.equal(checks, previous + 1);
      assert.equal(db.liveBindings()[0]?.state, "unavailable");
      assert.equal(db.binding(readerId)?.verifier, verifier);
    }
    recovery.connected(readerId);
    t.mock.timers.tick(90_000);
    assert.equal(checks, 9);
  } finally {
    recovery.close();
    db.close();
  }
});
