import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import {
  Base64Url32,
  Bid,
  CHALLENGE_TTL_MS,
  IdToken,
  Path,
  ProviderRequest,
  Selection,
  type Thread,
  Uuid,
} from "../protocol/rexling-v1.ts";
import { writeFileAtomic, writeFileExclusive } from "../sys/fs.ts";

import { ensurePrivateDirectory, privateEntry, type RexlingPaths, readPrivate } from "../sys/rexling-paths.ts";
import { receive, send } from "../sys/rexling-sockets.ts";
import type { ReaderDB } from "./db.ts";
import type { Launcher, readerRoutes } from "./launcher.ts";
import { LiveWorker } from "./live-worker.ts";
import { readInstallation } from "./store.ts";
import { REGISTRATION_TTL_MS, type WorkerRecovery } from "./worker-recovery.ts";

const Context = z.strictObject({
  project: Path,
  provider: ProviderRequest,
  selection: Selection.optional(),
  configDigest: Base64Url32,
  credentialDigest: Base64Url32,
});

import { REXLING_WORKER_PROTOCOL } from "../sys/rexling-drain.ts";
export const WORKER_PROTOCOL = REXLING_WORKER_PROTOCOL;
const Process = z.strictObject({
  pid: z.int().positive(),
  blockId: Bid,
  protocol: z
    .int()
    .min(WORKER_PROTOCOL - 1)
    .max(WORKER_PROTOCOL),
});
const Identity = {
  process: Process.optional(),
  feed: z
    .strictObject({
      activeTurnId: IdToken.nullable(),
      access: z
        .strictObject({ trusted: z.boolean(), grants: z.array(IdToken), stopped: z.boolean().optional() })
        .optional(),
      reason: z.literal("provider_session_closed").optional(),
      reconcile: z.boolean().optional(),
    })
    .optional(),
  launchId: Uuid,
  instanceId: Uuid,
  context: Context,
  secret: Base64Url32,
};
const Registration = z.discriminatedUnion("method", [
  z.strictObject({ ...Identity, method: z.literal("register"), reconnectSecret: Base64Url32 }),
  z.strictObject({ ...Identity, method: z.literal("reconnect") }),
]);
export const Grant = z.strictObject({
  scripted: z.literal(true).optional(),
  hostId: Uuid,
  accountId: Uuid,
  readerId: Uuid,
  startId: Uuid,
  instanceId: Uuid,
  context: Context,
  revision: z.int().nonnegative(),
  proof: z.discriminatedUnion("method", [
    z.strictObject({ method: z.literal("register"), token: Base64Url32, expires: z.int() }),
    z.strictObject({ method: z.literal("reconnect"), digest: Base64Url32 }),
  ]),
});

const secret = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const directory = (paths: RexlingPaths) => join(paths.runtime, "workers");
export const grantPath = (paths: RexlingPaths, launchId: string) => join(directory(paths), Uuid.parse(launchId));

export function scriptedContext(
  project: string,
  provider: ProviderRequest,
  selection: Selection | undefined,
  command?: string,
) {
  const st = statSync(project, { bigint: true });
  if (!st.isDirectory() || realpathSync(project) !== project) throw new Error("Invalid project.");
  const settings = [
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".mcp.json",
    ".mise.toml",
    "mise.toml",
    ".tool-versions",
  ].map((name) => {
    const file = lstatSync(join(project, name), { bigint: true, throwIfNoEntry: false });
    if (file && !file.isFile()) throw new Error("Invalid project settings.");
    return file ? [name, file.dev, file.ino, file.size, file.ctimeNs].join(":") : "";
  });
  return {
    project,
    provider,
    selection,
    configDigest: digest([project, st.dev, st.ino, ...settings.filter(Boolean)].join("\0")),
    credentialDigest: digest(command ?? "scripted"),
  };
}

type Reservation = { readerId: string; startId: string; instanceId: string };
export function reserveWorker(
  paths: RexlingPaths,
  context: z.input<typeof Context>,
  reservation?: Reservation,
  expires = Date.now() + REGISTRATION_TTL_MS,
) {
  const installation = readInstallation(paths);
  if (!installation) throw new Error("Rexling setup required.");
  const { hostId, accountId } = installation;
  const launchId = randomUUID();
  const grant = Grant.parse({
    hostId,
    accountId,
    ...(reservation
      ? { ...reservation, scripted: true }
      : { readerId: randomUUID(), startId: randomUUID(), instanceId: randomUUID() }),
    context,
    revision: 0,
    proof: { method: "register", token: secret(), expires },
  });
  ensurePrivateDirectory(directory(paths));
  writeFileExclusive(grantPath(paths, launchId), JSON.stringify(grant));
  return launchId;
}

export function* workerGrants(paths: RexlingPaths) {
  const dir = directory(paths);
  if (!privateEntry(dir, "directory")) return;
  const installation = readInstallation(paths);
  for (const id of readdirSync(dir)) {
    if (Uuid.safeParse(id).data !== id) continue;
    const path = grantPath(paths, id);
    const grant = Grant.parse(JSON.parse(readPrivate(path) ?? "null"));
    if (installation?.accountId === grant.accountId && installation.hostId === grant.hostId) yield { path, grant };
  }
}

export function removeWorkerGrants(paths: RexlingPaths) {
  const dir = directory(paths);
  if (!privateEntry(dir, "directory")) return;
  for (const { path } of workerGrants(paths)) unlinkSync(path);
  if (!readdirSync(dir).length) rmdirSync(dir);
}

function authorize(paths: RexlingPaths, raw: unknown) {
  const req = Registration.safeParse(raw).data;
  if (!req || !privateEntry(directory(paths), "directory")) return null;
  const path = grantPath(paths, req.launchId);
  const text = readPrivate(path);
  if (!text) return null;
  const grant = Grant.parse(JSON.parse(text));
  const installation = readInstallation(paths);
  const { proof } = grant;
  if (
    installation?.hostId !== grant.hostId ||
    installation.accountId !== grant.accountId ||
    req.method !== proof.method ||
    grant.instanceId !== req.instanceId ||
    JSON.stringify(grant.context) !== JSON.stringify(req.context)
  )
    return null;
  if (proof.method === "register" && Date.now() >= proof.expires) return null;
  const expected = proof.method === "register" ? digest(proof.token) : proof.digest;
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(digest(req.secret)))) return null;
  if (req.method === "register") {
    if (req.secret === req.reconnectSecret) return null;
    grant.proof = { method: "reconnect", digest: digest(req.reconnectSecret) };
  }
  return { path, grant, identity: req.process, feed: req.feed };
}

function metadata(grant: z.output<typeof Grant>): Thread {
  const {
    readerId,
    startId,
    revision,
    context: { provider, project },
  } = grant;
  const selection = { model: null, effort: null, speed: null };
  return {
    readerId,
    startId,
    metaRevision: revision,
    binding: 1,
    provider,
    project,
    title: null,
    state: "idle",
    reason: null,
    sessionId: null,
    blockId: null,
    conversationId: null,
    requested: selection,
    effective: selection,
    activeTurnId: null,
    lastActivityAt: new Date().toISOString(),
    actions: [],
  };
}

type Accepted = NonNullable<ReturnType<typeof authorize>>;
type Workers = {
  routes: ReturnType<typeof readerRoutes>;
  live: Map<string, LiveWorker>;
  recovery: WorkerRecovery;
  db: ReaderDB;
  launcher: Launcher | null;
  pending: Map<string, Promise<void>>;
  stopped: boolean;
};

async function verifyWorker({ grant, identity }: Accepted, workers: Workers, registering = true) {
  const { readerId, instanceId, proof, context } = grant;
  if (!identity || !workers.launcher || proof.method !== "reconnect") return null;
  const { provider, selection, project } = context;
  if ((provider !== "agy" && provider !== "claude" && provider !== "pi") || !workers.routes[provider]) return null;
  const command = workers.routes.commands[provider];
  await workers.pending.get(readerId);
  if (workers.stopped) return null;
  const pane = workers.db.binding(readerId);
  const { blockId, pid, protocol } = identity;
  if (
    !pane ||
    pane.blockId !== blockId ||
    pane.instanceId !== instanceId ||
    (pane.pid !== null && (pane.pid !== pid || pane.protocol !== protocol || pane.verifier !== proof.digest))
  )
    return null;
  const startedAt = await workers.launcher.verify(pane, pid);
  if (
    !startedAt ||
    (pane.startedAt !== null && pane.startedAt !== startedAt) ||
    (registering && JSON.stringify(context) !== JSON.stringify(scriptedContext(project, provider, selection, command)))
  )
    return null;
  return { sessionId: pane.sessionId, blockId, instanceId, pid, protocol, startedAt, verifier: proof.digest };
}

export function workerHandler(paths: RexlingPaths, publish: (thread: Thread) => void, workers: Workers) {
  const active = new Set<string>();
  return (socket: Socket) => {
    const timer = setTimeout(() => socket.destroy(), CHALLENGE_TTL_MS);
    socket.once("close", () => clearTimeout(timer));
    let attempted = false;
    let live: LiveWorker | undefined;
    function deny() {
      send(socket, { error: "unauthorized" });
      socket.end();
    }
    async function register(frame: object) {
      const accepted = authorize(paths, frame);
      if (!accepted || active.has(accepted.grant.readerId)) return deny();
      const { path, grant } = accepted;
      const { readerId } = grant;
      const proof = grant.scripted ? await verifyWorker(accepted, workers) : null;
      if (workers.stopped || !socket.writable) return;
      if (
        grant.scripted &&
        (!proof || active.has(readerId) || !workers.db.binding(readerId) || !authorize(paths, frame))
      )
        return deny();
      if (!grant.scripted && (workers.launcher || accepted.identity || workers.db.binding(readerId))) return deny();
      // Replace the one-use credential before acknowledgement. A lost reply can only reconnect.
      grant.revision += 2;
      writeFileAtomic(path, JSON.stringify(grant));
      const thread = proof
        ? workers.db.online(readerId, proof, accepted.feed?.activeTurnId, accepted.feed?.reason)
        : metadata(grant);
      clearTimeout(timer);
      active.add(readerId);
      if (proof) workers.recovery.connected(readerId);
      if (proof && accepted.feed) {
        live = new LiveWorker(
          socket,
          workers.db,
          thread,
          async () => {
            // The live worker checks its pinned project on both validation and dispatch and retires changed grants.
            const verified = await verifyWorker(accepted, workers, false);
            return verified?.sessionId === proof.sessionId && verified.startedAt === proof.startedAt;
          },
          accepted.feed.access,
          accepted.feed.reconcile,
        );
        workers.live.set(readerId, live);
      }
      socket.once("close", () => {
        workers.live.delete(readerId);
        active.delete(readerId);
        if (workers.stopped) return;
        if (!proof) return publish({ ...thread, state: "unavailable", metaRevision: thread.metaRevision + 1 });
        try {
          workers.db.offline(readerId, "worker_disconnected");
          workers.recovery.disconnected(readerId, path, proof);
        } catch {
          process.emitWarning("Reader storage unavailable.");
        }
      });
      if (!proof) publish(thread);
      send(
        socket,
        proof
          ? { readerId, binding: 1, sessionId: proof.sessionId, blockId: proof.blockId, epoch: workers.db.epoch }
          : { readerId },
      );
      if (live && workers.db.mutations.declined(thread)) live.stop();
      await live?.reconcile();
    }
    receive(socket, (frame) => {
      if (live) return live.receive(frame);
      if (attempted) return void socket.destroy();
      attempted = true;
      void register(frame).catch(() => socket.destroy());
    });
  };
}
