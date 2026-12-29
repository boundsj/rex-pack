import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { CLI } from "../../src/install.ts";
import {
  buildAuthChallengeBytes,
  parseEvent,
  parseMethodResult,
  type RexlingMethod,
} from "../../src/protocol/rexling-v1.ts";
import { startCoordinator } from "../../src/rexling/server.ts";
import { grantPath } from "../../src/rexling/worker-registration.ts";
import { rexlingPaths } from "../../src/sys/rexling-paths.ts";

export async function sandbox(t: TestContext, seed?: object) {
  const HOME = mkdtempSync(join(realpathSync("/tmp"), "rxr-"));
  const file = join(HOME, "seed.json");
  const socket = join(HOME, "test.sock");
  const cleanup: Array<() => Promise<void>> = [];
  const server = createServer(() => assert.fail("unexpected Rex connection"));
  t.after(async () => {
    try {
      for (const stop of cleanup) await stop();
    } finally {
      if (server.listening) {
        server.close();
        await once(server, "close");
      }
      rmSync(HOME, { force: true, recursive: true });
    }
  });
  server.listen(socket);
  await once(server, "listening");
  chmodSync(socket, 0o600);
  if (seed) writeFileSync(file, JSON.stringify(seed), { mode: 0o600 });
  const env = {
    HOME,
    PATH: HOME,
    REX_PACK_REXLING_SCRIPTED_CLAUDE: "1",
    REX_PACK_REXLING_TEST_SOCKET: socket,
    ...(seed ? { REX_PACK_REXLING_SCRIPTED_FIXTURE: file } : {}),
  };
  return { env, paths: rexlingPaths(env), file, cleanup };
}

type Options = {
  expectedLaunches?: number;
  provider?: "claude" | "agy";
  selection?: object;
  project?: string;
  omitProject?: boolean;
  env?: NodeJS.ProcessEnv;
  prepare?: (home: string, env: NodeJS.ProcessEnv) => void;
  beforeStart?: (
    client: {
      call: (method: RexlingMethod, params: object) => Promise<unknown>;
      request: (method: string, params: object) => Promise<{ error?: { code: string }; result?: unknown }>;
      capabilities: { features: string[] };
    },
    home: string,
  ) => Promise<void>;
};
export async function setup(t: TestContext, seed?: object, options: Options = {}) {
  const { env, paths, cleanup } = await sandbox(t, seed);
  Object.assign(env, options.env);
  options.prepare?.(env.HOME, env);
  const phones = ["alpha", "beta"].map((deviceId) => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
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
    return { privateKey, deviceId, status };
  });
  const trap = join(env.HOME, "trap");
  writeFileSync(join(env.HOME, "claude"), `#!/bin/sh\necho invoked > "${trap}"\nexit 1\n`, { mode: 0o700 });
  const pane = { sessionId: `session:${randomUUID()}`, blockId: `block:${randomUUID()}` };
  let child: ChildProcess | undefined;
  let verified = true;
  let pause: (() => Promise<void>) | undefined;
  let launches = 0;
  let stdout = "",
    stderr = "";
  const launcher = {
    async prepare() {
      return async (id: string) => {
        launches++;
        child = spawn(process.execPath, [join(import.meta.dirname, "../../dist/rexling/worker-main.js"), id], {
          env: { ...env, REX_BLOCK: pane.blockId },
          stdio: ["ignore", "pipe", "pipe"],
        });
        child.stdout!.on("data", (b) => {
          stdout += b;
        });
        child.stderr!.on("data", (b) => {
          stderr += b;
        });
        return pane;
      };
    },
    async verify(target: typeof pane, pid: number) {
      if (pause) await pause();
      return verified && target.sessionId === pane.sessionId && target.blockId === pane.blockId && pid === child?.pid
        ? "verified"
        : null;
    },
  };
  const start = () => startCoordinator(paths, "1.0.0", async () => phones[0]!.status, env, launcher);
  let stop = await start();
  async function kill() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, "exit");
      child.kill();
      await exit;
    }
  }
  cleanup.push(async () => {
    await kill();
    await stop();
    assert.equal(stderr, "");
    assert.throws(() => readFileSync(trap), { code: "ENOENT" });
    assert.equal(launches, options.expectedLaunches ?? 1);
  });
  async function phone(index = 0) {
    const { deviceId, privateKey, status } = phones[index]!;
    const socket = createConnection(paths.reader);
    t.after(() => socket.destroy());
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    async function next() {
      const line = await lines.next();
      assert.ok(!line.done);
      return JSON.parse(line.value);
    }
    const events: unknown[] = [];
    async function request(method: string, params: object) {
      const id = randomUUID();
      socket.write(`${JSON.stringify({ id, method, params })}\n`);
      let reply = await next();
      while (reply.event) {
        events.push(reply.event);
        reply = await next();
      }
      assert.equal(reply.id, id);
      return reply;
    }
    async function call<M extends RexlingMethod>(method: M, params: object = {}) {
      const reply = await request(method, params);
      assert.equal(reply.error, undefined, reply.error?.code);
      return parseMethodResult(method, reply.result);
    }
    const { challenge } = await call("hello", {
      deviceId,
      hostId: status.hostId,
      accountId: status.accountId,
      versions: [1],
      clientVersion: "test",
    });
    const { capabilities } = await call("auth", {
      signature: sign(null, buildAuthChallengeBytes(challenge), privateKey).toString("base64url"),
    });
    const event = async () => parseEvent(events.shift() ?? (await next()).event).event;
    return { call, request, event, capabilities, socket, next };
  }
  const a = await phone();
  await options.beforeStart?.(a, env.HOME);
  const { readerId, binding } = await a.call("threads.start", {
    operationId: randomUUID(),
    provider: options.provider ?? "claude",
    selection: options.selection,
    ...(options.omitProject ? {} : { project: options.project ? join(env.HOME, options.project) : env.HOME }),
  });
  const target = { readerId, binding };
  const attach = { ...target, ...pane };
  async function wait(c: typeof a, state: string) {
    for (let i = 0; i < 300; i++) {
      const [thread] = (await c.call("threads.list", { limit: 1 })).threads;
      if (thread?.state === state) return thread;
      await sleep(25);
    }
    assert.fail(`Worker state timeout ${state}${stderr}`);
  }
  const thread = await wait(a, "idle");
  return {
    a,
    phone,
    thread,
    attach,
    target,
    kill,
    wait,
    paths,
    db: join(paths.state, "reader.sqlite"),
    pane: () => stdout,
    removeGrant: async () => {
      const exit = once(child!, "exit");
      unlinkSync(grantPath(paths, child!.spawnargs.at(-1)!));
      await stop();
      stop = async () => undefined;
      assert.deepEqual(await exit, [1, null]);
      assert.equal(stderr, "Rexling worker unavailable.\n");
      stderr = "";
    },
    restart: async (whileStopped?: () => Promise<void>) => {
      await stop();
      stop = async () => undefined;
      await whileStopped?.();
      stop = await start();
    },
    pauseVerification: () => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      pause = () => {
        pause = undefined;
        started.resolve();
        return release.promise;
      };
      return { started: started.promise, release: release.resolve };
    },
    invalidate: () => {
      verified = false;
    },
  };
}
