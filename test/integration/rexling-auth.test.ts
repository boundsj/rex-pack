import assert from "node:assert/strict";
import { type ChildProcess, execFile, fork, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { CLI } from "../../src/install.ts";
import {
  buildAuthChallengeBytes,
  type Challenge,
  parseEvent,
  parseMethodResult,
  parseWireFrame,
  type RexlingMethod,
} from "../../src/protocol/rexling-v1.ts";
import { issueChallenge } from "../../src/rexling/auth.ts";
import { startCoordinator } from "../../src/rexling/server.ts";
import { grantPath, reserveWorker } from "../../src/rexling/worker-registration.ts";
import { writeFileAtomic } from "../../src/sys/fs.ts";
import { probeSocket, readPrivate, rexlingPaths } from "../../src/sys/rexling-paths.ts";

const mode = (path: string) => statSync(path).mode & 0o777;
const random = () => randomBytes(32).toString("base64url");
function phone(deviceId: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    deviceId,
    publicKey: publicKey.export({ format: "jwk" }).x!,
    sign: (challenge: Challenge) => sign(null, buildAuthChallengeBytes(challenge), privateKey).toString("base64url"),
  };
}

function client(t: TestContext, path: string) {
  const socket = createConnection(path);
  t.after(() => socket.destroy());
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  function write(frame: object) {
    socket.write(`${JSON.stringify(frame)}\n`);
  }
  async function next() {
    const line = await lines.next();
    assert.equal(line.done, false, "unexpected EOF");
    return JSON.parse(line.value!);
  }
  const eof = async () => assert.equal((await lines.next()).done, true);
  async function request(method: string, params: object = {}) {
    const id = randomUUID();
    write({ id, method, params });
    const reply = await next();
    parseWireFrame(reply);
    assert.equal(reply.id, id);
    return reply;
  }
  async function call<M extends RexlingMethod>(method: M, params: object = {}) {
    const reply = await request(method, params);
    assert.equal(reply.error, undefined, reply.error?.code);
    return parseMethodResult(method, reply.result);
  }
  async function refused(method: string, params: object = {}, code = "unauthorized") {
    const { error } = await request(method, params);
    assert.equal(error.code, code);
    await eof();
    return error;
  }
  return { write, next, call, request, refused, eof };
}

async function fixture(t: TestContext) {
  const HOME = mkdtempSync(join(realpathSync("/tmp"), "rxa-"));
  const env = { HOME, PATH: "" };
  const paths = rexlingPaths(env);
  const children: ChildProcess[] = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
    }
    rmSync(HOME, { recursive: true, force: true });
  });
  function cli(...args: string[]) {
    const r = spawnSync(process.execPath, [CLI, "rexling", ...args, "--json"], {
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return JSON.parse(r.stdout);
  }
  function enroll(p: ReturnType<typeof phone>) {
    const args = [
      "setup",
      "--enroll-device-id",
      p.deviceId,
      "--enroll-public-key",
      p.publicKey,
      "--enroll-label",
      `Phone ${p.deviceId}`,
      "--enroll-via",
      "rex_guided",
    ];
    const { plan } = cli(...args, "--dry-run");
    assert.ok(plan.hostLabel && plan.accountLabel && plan.scope);
    assert.equal(plan.enroll.publicKey, p.publicKey);
    return cli(...args, "--yes", "--plan-id", plan.planId).status;
  }
  const a = phone("phone-a"),
    b = phone("phone-b");
  const { hostId, accountId } = enroll(a);
  enroll(b);
  const hello = (p = a) => ({ hostId, accountId, deviceId: p.deviceId, versions: [2, 1], clientVersion: "test" });
  const open = () => client(t, paths.reader);
  async function auth(p = a) {
    const c = open();
    const { challenge } = await c.call("hello", hello(p));
    assert.equal(challenge.version, 1);
    assert.equal(challenge.hostId, hostId);
    assert.equal(challenge.deviceId, p.deviceId);
    assert.equal(challenge.accountId, accountId);
    const signed = await c.call("auth", { signature: p.sign(challenge) });
    assert.equal(signed.connectionId, challenge.connectionId);
    return { ...c, signed, challenge };
  }
  async function start() {
    const child = spawn(process.execPath, [CLI, "rexling", "start", "--foreground"], { env, stdio: "ignore" });
    children.push(child);
    for (let n = 0; n < 150; n++) {
      assert.equal(child.exitCode, null);
      if (await probeSocket(paths.health, true)) return child;
      await sleep(35);
    }
    throw new Error("Coordinator startup timeout");
  }
  const coordinator = await start();
  return { env, paths, cli, a, b, hello, open, auth, start, coordinator, children };
}

test("two independent guided grants, signed discovery, scoped index, immediate idle revocation", {
  timeout: 20_000,
}, async (t) => {
  const f = await fixture(t);
  for (const path of [f.paths.reader, f.paths.worker, f.paths.health]) assert.equal(mode(path), 0o600);
  const a = await f.auth(),
    b = await f.auth(f.b);
  const status = await a.call("status");
  assert.deepEqual(status, f.cli("status"));
  assert.equal(status.state, "running");
  assert.deepEqual(status.versions, [1]);
  assert.deepEqual(await a.call("capabilities"), a.signed.capabilities);
  assert.deepEqual(status.capabilities, a.signed.capabilities);
  const { cursor, threads } = await a.call("threads.list", { limit: 10 });
  assert.deepEqual(threads, []);
  assert.equal((await b.request("threads.follow", { scope: "index", cursor })).error.code, "cursor_gap");
  const { subscriptionId } = await a.call("threads.follow", { scope: "index", cursor });
  assert.deepEqual(await a.call("threads.unfollow", { subscriptionId }), { closed: true });
  assert.equal((await a.request("setup", {})).error.code, "unsupported_method");
  const pending = f.open();
  await pending.call("hello", f.hello());
  const before = Date.now();
  f.cli("setup", "--revoke-device", f.a.deviceId, "--yes");
  assert.equal((await a.next()).error.code, "revoked");
  await a.eof();
  assert.ok(Date.now() - before < 3000);
  assert.equal((await pending.next()).error.code, "unauthorized");
  await pending.eof();
  await f.open().refused("hello", f.hello());
  assert.ok((await b.call("ping")).at);
  assert.deepEqual((await b.call("threads.list", { limit: 1 })).threads, []);
});

test("legacy, partial, future and widened grants fail closed on Reader streams and remain revocable", {
  timeout: 20_000,
}, async (t) => {
  const f = await fixture(t);
  const active = await f.auth();
  const pending = f.open();
  const { challenge } = await pending.call("hello", f.hello());
  const signature = f.a.sign(challenge);
  const record = JSON.parse(readFileSync(f.paths.installation, "utf8"));
  const { scopeVersion, permissions, ...identity } = record.devices[0];
  function replaceScope(scope: object) {
    record.devices[0] = { ...identity, ...scope };
    writeFileAtomic(f.paths.installation, JSON.stringify(record));
  }
  replaceScope({});
  pending.write({ id: "signed", method: "auth", params: { signature } });
  const denied = await pending.next();
  assert.equal(denied.id, challenge.connectionId);
  assert.equal(denied.error.code, "unauthorized");
  await pending.eof();
  assert.equal((await active.next()).error.code, "revoked");
  await active.eof();
  await f.open().refused("hello", f.hello());
  const widened = { scopeVersion, permissions: [...permissions, "shell.exec"] };
  for (const scope of [
    { scopeVersion },
    { permissions },
    { scopeVersion, permissions: [] },
    { scopeVersion, permissions: ["threads.read"] },
    { scopeVersion, permissions: ["threads.read", "threads.admin"] },
    { scopeVersion: 2, permissions },
    widened,
  ]) {
    replaceScope(scope);
    await f.open().refused("hello", f.hello());
  }
  const other = await f.auth(f.b);
  const revoke = ["setup", "--revoke-device", f.a.deviceId];
  const { plan } = f.cli(...revoke, "--dry-run");
  assert.deepEqual(plan.revoking.permissions, widened.permissions);
  assert.equal(f.cli(...revoke, "--yes", "--plan-id", plan.planId).revocation, "revoked");
  assert.deepEqual(
    f.cli("setup", "--list-devices").devices.map((device: { deviceId: string }) => device.deviceId),
    [f.b.deviceId],
  );
  assert.ok((await other.call("ping")).at);
});

test("revoking one live follower preserves the other and a single worker survives coordinator SIGKILL", {
  timeout: 25_000,
}, async (t) => {
  const f = await fixture(t);
  async function follow(p: ReturnType<typeof phone>) {
    const reader = await f.auth(p);
    const list = await reader.call("threads.list", { limit: 10 });
    const { subscriptionId } = await reader.call("threads.follow", { scope: "index", cursor: list.cursor });
    return { ...reader, list, subscriptionId };
  }
  type Follower = Awaited<ReturnType<typeof follow>>;
  const [a, b] = await Promise.all([follow(f.a), follow(f.b)]);
  assert.deepEqual(a.list.threads, []);
  assert.deepEqual(b.list.threads, []);
  const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
  const config = random(),
    credential = random();
  writeFileSync(join(f.env.HOME, "config"), config);
  const launchId = reserveWorker(f.paths, {
    project: f.env.HOME,
    provider: "claude",
    configDigest: digest(config),
    credentialDigest: digest(credential),
  });
  const grant = () => JSON.parse(readPrivate(grantPath(f.paths, launchId))!);
  const { readerId, startId } = grant();
  const worker = fork(new URL("../helpers/rexling-worker.ts", import.meta.url), [launchId], {
    cwd: f.env.HOME,
    env: { ...f.env, CREDENTIAL: credential },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  f.children.push(worker);
  const registrations: unknown[] = [];
  worker.on("message", (reply) => registrations.push(reply));
  async function registered(method: string) {
    const [reply] = await once(worker, "message");
    assert.deepEqual(reply, { method, readerId, pid: worker.pid });
  }
  function changed(reader: Follower, raw: unknown, revision: number) {
    const { event } = parseEvent(raw);
    assert.equal(event.type, "index.changed");
    assert.equal(event.readerId, readerId);
    assert.equal(event.subscriptionId, reader.subscriptionId);
    assert.equal(event.metaRevision, revision);
    assert.deepEqual(event.data, { change: revision % 2 ? "unavailable" : "upsert" });
  }
  function single(list: Follower["list"], revision: number) {
    assert.equal(list.next, null);
    assert.deepEqual(
      list.threads.map((v) => [v.readerId, v.startId, v.state, v.metaRevision, v.actions]),
      [[readerId, startId, "idle", revision, []]],
    );
    assert.equal(grant().revision, revision);
    assert.equal(registrations.length, revision / 2);
  }
  async function cycle(reader: Follower, revision: number) {
    const ready = registered("reconnect");
    worker.send("disconnect");
    changed(reader, (await reader.next()).event, revision - 1);
    changed(reader, (await reader.next()).event, revision);
    await ready;
    single(await reader.call("threads.list", { limit: 10 }), revision);
  }
  await registered("register");
  const proof = grant().proof;
  assert.equal(proof.method, "reconnect");
  for (const reader of [a, b]) changed(reader, (await reader.next()).event, 2);

  const revoke = ["setup", "--revoke-device", f.a.deviceId];
  const { plan, revocation } = f.cli(...revoke, "--dry-run");
  assert.equal(revocation, "would_revoke");
  const args = [CLI, "rexling", ...revoke, "--yes", "--plan-id", plan.planId, "--json"];
  const before = Date.now();
  const [{ stdout }] = await Promise.all([
    promisify(execFile)(process.execPath, args, { env: f.env, timeout: 10_000 }),
    cycle(b, 4),
  ]);
  assert.equal(JSON.parse(stdout).revocation, "revoked");
  // Only changes already published before the grant disappeared may precede the terminal frame.
  let frame = await a.next();
  for (let revision = 3; frame.event && revision <= 4; revision++) {
    changed(a, frame.event, revision);
    frame = await a.next();
  }
  assert.equal(frame.id, a.signed.connectionId);
  assert.equal(frame.error.code, "revoked");
  await a.eof();
  assert.ok(Date.now() - before < 3000);
  await f.open().refused("hello", f.hello(f.a));
  await cycle(b, 6);
  assert.ok((await b.call("ping")).at);
  assert.equal((await b.call("status")).state, "running");

  const reconnected = registered("reconnect");
  const exited = once(f.coordinator, "exit");
  f.coordinator.kill("SIGKILL");
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  await b.eof();
  await f.start();
  await reconnected;
  assert.deepEqual(grant().proof, proof);
  const fresh = await follow(f.b);
  assert.notEqual(fresh.challenge.nonce, b.challenge.nonce);
  assert.notEqual(fresh.signed.connectionId, b.signed.connectionId);
  single(fresh.list, 8);
  await cycle(fresh, 10);
});

test("same-UID socket access cannot enroll, approve, read or skip handshake steps", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t);
  const before = readPrivate(f.paths.installation);
  for (const [method, params] of [
    ["enroll", { deviceId: "stranger", publicKey: random() }],
    ["setup", {}],
    ["status", {}],
    ["capabilities", {}],
    ["ping", {}],
    ["threads.list", { limit: 1 }],
    [
      "requests.approve",
      { requestId: randomUUID(), readerId: randomUUID(), operationId: randomUUID(), binding: 1, seq: 1 },
    ],
    ["auth", { signature: randomBytes(64).toString("base64url") }],
  ] as const)
    await f.open().refused(method, params);
  await f.open().refused("hello", { ...f.hello(), anchor: "pane" }, "invalid_request");
  const version = await f.open().refused("hello", { ...f.hello(), versions: [2] }, "incompatible_version");
  assert.deepEqual(version.supportedVersions, [1]);
  const unknown = await f.open().refused("hello", { ...f.hello(), deviceId: "stranger" });
  for (const key of ["hostId", "accountId"]) {
    assert.deepEqual(await f.open().refused("hello", { ...f.hello(), [key]: randomUUID() }), unknown);
  }
  const c = f.open();
  await c.call("hello", f.hello());
  await c.refused("status");
  assert.equal(readPrivate(f.paths.installation), before);
});

test("nonce and signature are single-stream, single-attempt, key and payload bound", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t);
  const c = f.open();
  const { challenge } = await c.call("hello", f.hello());
  const signature = f.a.sign(challenge);
  await c.call("auth", { signature });
  await c.refused("auth", { signature });
  for (const mutation of ["replay", "wrong key", "altered", "payload", "malformed"]) {
    const next = f.open();
    const { challenge: fresh } = await next.call("hello", f.hello());
    assert.notEqual(fresh.nonce, challenge.nonce);
    const bytes = Buffer.from(f.a.sign(fresh), "base64url");
    bytes[3] ^= 1;
    const changed =
      mutation === "replay"
        ? signature
        : mutation === "wrong key"
          ? f.b.sign(fresh)
          : mutation === "payload"
            ? f.a.sign({ ...fresh, version: 2 })
            : mutation === "altered"
              ? bytes.toString("base64url")
              : "bad";
    await next.refused("auth", { signature: changed });
  }
});

test("10 s challenge timeout rejects an idle signer, only authenticated readers get a 20 s heartbeat", {
  timeout: 35_000,
}, async (t) => {
  const f = await fixture(t);
  const delayed = issueChallenge(f.paths, f.hello())!;
  const signature = f.a.sign(delayed.challenge);
  const a = await f.auth(),
    pending = f.open();
  const start = Date.now();
  const { challenge } = await pending.call("hello", f.hello());
  assert.ok(Date.parse(challenge.expiresAt) >= start + 10_000);
  const timeout = await pending.next();
  assert.equal(timeout.id, challenge.connectionId);
  assert.equal(timeout.error.code, "unauthorized");
  await pending.eof();
  assert.ok(Date.now() >= Date.parse(challenge.expiresAt) - 10);
  assert.equal(delayed.authenticate(signature), false);
  assert.equal(parseWireFrame(await a.next()).kind, "heartbeat");
  assert.ok((await a.call("ping")).at);
});

test("private one-use launches, two isolated worker contexts, restart and index reconciliation", {
  timeout: 25_000,
}, async (t) => {
  const f = await fixture(t);
  const reader = await f.auth();
  const { cursor } = await reader.call("threads.list", { limit: 1 });
  const { subscriptionId } = await reader.call("threads.follow", { scope: "index", cursor });
  const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
  const secrets: string[] = [];
  async function denied(request: object) {
    const socket = client(t, f.paths.worker);
    socket.write(request);
    assert.deepEqual(await socket.next(), { error: "unauthorized" });
    await socket.eof();
  }
  async function launch(name: string) {
    const project = join(f.env.HOME, name);
    mkdirSync(project);
    const config = random(),
      credential = random();
    writeFileSync(join(project, "config"), config);
    const context = {
      project,
      provider: "claude" as const,
      configDigest: digest(config),
      credentialDigest: digest(credential),
    };
    const launchId = reserveWorker(f.paths, context);
    const file = grantPath(f.paths, launchId);
    assert.equal(mode(file), 0o600);
    const { instanceId, readerId, proof } = JSON.parse(readPrivate(file)!);
    secrets.push(config, credential, context.configDigest, context.credentialDigest, proof.token);
    const request = {
      instanceId,
      launchId,
      context,
      method: "register",
      secret: proof.token,
      reconnectSecret: random(),
    };
    await denied({ ...request, secret: random() });
    await denied({ ...request, context: { ...context, credentialDigest: random() } });
    const child = fork(new URL("../helpers/rexling-worker.ts", import.meta.url), [launchId], {
      cwd: project,
      env: { ...f.env, CREDENTIAL: credential },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    f.children.push(child);
    const [reply] = await once(child, "message");
    assert.deepEqual(reply, { readerId, pid: child.pid, method: "register" });
    assert.ok(!readFileSync(file, "utf8").includes(proof.token));
    assert.equal(mode(file), 0o600);
    await denied(request);
    await denied({ instanceId, launchId, context, method: "reconnect", secret: proof.token });
    return { readerId, child, project };
  }
  const workers = await Promise.all([launch("first"), launch("second")]);
  const events = [];
  for (const _worker of workers) {
    const frame = await reader.next();
    const event = parseEvent(frame.event);
    assert.equal(event.type, "index.changed");
    assert.equal(event.event.subscriptionId, subscriptionId);
    assert.deepEqual(event.event.data, { change: "upsert" });
    events.push(frame);
  }
  const ids = workers.map((w) => w.readerId).sort();
  assert.deepEqual(events.map((e) => e.event.readerId).sort(), ids);
  const first = await reader.call("threads.list", { limit: 1 });
  assert.ok(first.next);
  const last = await reader.call("threads.list", { limit: 1, page: first.next });
  assert.equal(last.next, null);
  assert.equal(last.cursor, first.cursor);
  assert.deepEqual([...first.threads, ...last.threads].map((v) => v.readerId).sort(), ids);
  const wire = JSON.stringify([events, first, last]);
  for (const value of secrets) assert.ok(!wire.includes(value));
  assert.doesNotMatch(wire, /secret|transcript|credential|configDigest/i);
  const reconnects = workers.map(async ({ readerId, child }) => {
    const [reply] = await once(child, "message");
    assert.deepEqual(reply, { readerId, pid: child.pid, method: "reconnect" });
  });
  const exited = once(f.coordinator, "exit");
  f.coordinator.kill("SIGKILL");
  await exited;
  await f.start();
  await Promise.all(reconnects);
  const fresh = await f.auth();
  assert.equal((await fresh.request("threads.follow", { scope: "index", cursor })).error.code, "cursor_gap");
  const list = await fresh.call("threads.list", { limit: 10 });
  assert.deepEqual(list.threads.map((v) => v.readerId).sort(), ids);
  for (const w of workers) {
    const thread = list.threads.find((v) => v.readerId === w.readerId)!;
    assert.equal(thread.project, w.project);
    assert.equal(thread.state, "idle");
    assert.ok(thread.metaRevision > 2);
    assert.deepEqual(thread.actions, []);
  }
  workers[0]!.child.kill("SIGTERM");
  await once(workers[0]!.child, "exit");
  await fresh.call("threads.follow", { scope: "index", cursor: list.cursor });
  const gone = parseEvent((await fresh.next()).event);
  assert.deepEqual(gone.event.data, { change: "unavailable" });
  assert.equal(gone.event.readerId, workers[0]!.readerId);
  f.cli("stop");
  for (const path of [f.paths.reader, f.paths.worker, f.paths.health]) assert.ok(!existsSync(path));
  f.cli("uninstall", "--yes");
  assert.ok(!existsSync(join(f.paths.runtime, "workers")));
});

test("hello negotiates before v1 fields, ignores additions and reserves connectionId", {
  timeout: 15_000,
}, async (t) => {
  const f = await fixture(t);
  const c = f.open();
  const { challenge } = await c.call("hello", { ...f.hello(), versions: [2, 1], future: { option: true } });
  assert.equal(challenge.version, 1);
  await c.call("auth", { signature: f.a.sign(challenge) });
  assert.equal((await c.request("ping", { future: true })).error.code, "invalid_request");
  c.write({ id: challenge.connectionId, method: "ping", params: {} });
  assert.equal((await c.next()).error.code, "invalid_request");
  await c.eof();
  const refused = await f.open().refused("hello", { versions: [3, 2], future: true }, "incompatible_version");
  assert.deepEqual(refused.supportedVersions, [1]);
  await f.open().refused("hello", { ...f.hello(), anchor: null, future: true }, "invalid_request");
});

test("revocation ends an outstanding status call with only a connection-level error and EOF", {
  timeout: 15_000,
}, async (t) => {
  const f = await fixture(t);
  const status = f.cli("status");
  f.cli("stop");
  const entered = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<typeof status>();
  const stop = await startCoordinator(f.paths, status.runningVersion, () => {
    entered.resolve();
    return delayed.promise;
  });
  try {
    const a = await f.auth();
    a.write({ id: "in-progress", method: "status", params: {} });
    await entered.promise;
    writeFileSync(f.paths.transient, "foreign", { mode: 0o600 });
    Object.assign(f.env, { REX_PACK_STATE_DIR: join(f.env.HOME, "wrong") });
    assert.equal(f.cli("setup", "--revoke-device", f.a.deviceId, "--yes").revocation, "revoked");
    const terminal = await a.next();
    assert.equal(terminal.id, a.signed.connectionId);
    assert.equal(terminal.error.code, "revoked");
    delayed.resolve(status);
    await a.eof();
  } finally {
    delayed.resolve(status);
    await stop();
  }
});

test("a worker can reconnect after losing the registration reply without reusing the token", {
  timeout: 15_000,
}, async (t) => {
  const f = await fixture(t);
  const reader = await f.auth();
  const { cursor } = await reader.call("threads.list", { limit: 1 });
  await reader.call("threads.follow", { scope: "index", cursor });
  const context = {
    project: f.env.HOME,
    provider: "claude" as const,
    configDigest: random(),
    credentialDigest: random(),
  };
  const launchId = reserveWorker(f.paths, context);
  const file = grantPath(f.paths, launchId);
  const { instanceId, readerId, proof } = JSON.parse(readPrivate(file)!);
  const identity = { launchId, instanceId, context };
  const reconnectSecret = random();
  const registration = { ...identity, method: "register", secret: proof.token, reconnectSecret };
  const lost = createConnection(f.paths.worker);
  t.after(() => lost.destroy());
  lost.pause();
  lost.write(`${JSON.stringify(registration)}\n`);
  assert.equal((await reader.next()).event.data.change, "upsert");
  lost.destroy();
  assert.equal((await reader.next()).event.data.change, "unavailable");
  const persisted = readPrivate(file)!;
  assert.ok(!persisted.includes(proof.token) && !persisted.includes(reconnectSecret));
  for (const attempt of [registration, { ...identity, method: "reconnect", secret: proof.token }]) {
    const replay = client(t, f.paths.worker);
    replay.write(attempt);
    assert.equal((await replay.next()).error, "unauthorized");
    await replay.eof();
  }
  const reconnected = client(t, f.paths.worker);
  reconnected.write({ ...identity, method: "reconnect", secret: reconnectSecret });
  assert.deepEqual(await reconnected.next(), { readerId });
  assert.equal((await reader.next()).event.readerId, readerId);
  const { threads } = await reader.call("threads.list", { limit: 10 });
  assert.deepEqual(
    threads.map((t) => [t.readerId, t.state]),
    [[readerId, "idle"]],
  );
});
