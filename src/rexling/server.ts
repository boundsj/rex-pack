import type { Socket } from "node:net";
import {
  buildWireError,
  CHALLENGE_TTL_MS,
  HEARTBEAT_INTERVAL_MS,
  HelloOffer,
  IdToken,
  type KnownErrorCode,
  MAX_IN_FLIGHT_REQUESTS,
  type MethodParams,
  type ParsedRpcRequest,
  parseRpcRequest,
  REXLING_V1_MAJOR,
  type Status,
  type Target,
} from "../protocol/rexling-v1.ts";
import type { RexlingPaths } from "../sys/rexling-paths.ts";
import { listenPrivate, receive, send } from "../sys/rexling-sockets.ts";
import { issueChallenge, readerCaps } from "./auth.ts";
import { ReaderDB } from "./db.ts";
import { devAgySmoke } from "./dev-agy-smoke.ts";
import { devClaudeSmoke } from "./dev-claude-smoke.ts";
import { devPiSmoke } from "./dev-pi-smoke.ts";
import { isolatedHome, type Launcher, readerRoutes, scriptedLauncher } from "./launcher.ts";
import { scriptedProviders } from "./providers.ts";

import { ServiceError } from "./service-error.ts";
import { startService } from "./start.ts";
import { ThreadIndex } from "./thread-index.ts";
import { workerGrants, workerHandler } from "./worker-registration.ts";

type Request = Extract<ParsedRpcRequest, { ok: true }>;
type IndexStream = ReturnType<ThreadIndex["stream"]>;
type Inspect = () => Promise<Status>;

type Starts = ReturnType<typeof startService>;
async function readIndex(
  { id, method, params }: Request,
  index: IndexStream,
  starts: Starts,
  device: string,
  current: () => boolean,
  inspect: Inspect,
) {
  const unsupported = { error: buildWireError("unsupported_method", "Method unavailable.") };
  switch (method) {
    case "providers.list":
      return starts.providers?.list(params as MethodParams<"providers.list">) ?? unsupported;
    case "providers.models":
      return starts.providers?.models(params as MethodParams<"providers.models">) ?? unsupported;
    case "threads.attach":
      return starts.enabled ? index.attach(params as MethodParams<"threads.attach">) : unsupported;
    case "threads.history":
      return starts.enabled ? index.history(params as MethodParams<"threads.history">) : unsupported;
    case "status":
      return {
        result: { ...(await inspect()), capabilities: readerCaps(starts.enabled, starts.answers, starts.devFeatures) },
      };
    case "ping":
      return { result: { at: new Date().toISOString() } };
    case "capabilities":
      return { result: readerCaps(starts.enabled, starts.answers, starts.devFeatures) };
    case "threads.start":
      return starts.start(params as MethodParams<"threads.start">, device, current);
    case "threads.check_start":
      return starts.check(params as MethodParams<"threads.check_start">, device);
    case "threads.send":
    case "threads.cancel":
    case "threads.check_delivery":
    case "requests.get":
    case "requests.approve":
    case "requests.answer":
    case "requests.deny":
    case "requests.check":
      return starts.enabled ? index.mutate(method, params as Target, current) : unsupported;
    case "threads.list":
      return index.list(params as MethodParams<"threads.list">);
    case "threads.follow":
      if (!starts.enabled && (params as MethodParams<"threads.follow">).scope === "thread")
        return { error: buildWireError("unsupported_action", "Only the thread index is available.") };
      return index.follow(id, params as MethodParams<"threads.follow">);
    case "threads.unfollow":
      return index.unfollow(params as MethodParams<"threads.unfollow">);
    default:
      return unsupported;
  }
}

function rejectFrame(socket: Socket, id: string, code: KnownErrorCode) {
  if (!socket.writable) return;
  const options = code === "incompatible_version" ? { supportedVersions: [REXLING_V1_MAJOR] } : {};
  send(socket, { id, error: buildWireError(code, "Reader connection refused.", options) });
  socket.end(() => socket.destroy());
  const timeout = setTimeout(() => socket.destroy(), 500);
  socket.once("close", () => clearTimeout(timeout));
}

function reader(socket: Socket, paths: RexlingPaths, threads: ThreadIndex, inspect: Inspect, starts: Starts) {
  let pending: ReturnType<typeof issueChallenge> = null;
  let index: IndexStream | undefined;
  let inFlight = 0;
  const ids = new Set<string>();
  let timer = setTimeout(() => socket.destroy(), CHALLENGE_TTL_MS);

  const close = (id: string, code: KnownErrorCode) => rejectFrame(socket, id, code);

  function current() {
    if (!pending || !socket.writable) return false;
    const id = pending.challenge.connectionId;
    try {
      if (pending.current()) return true;
    } catch {
      close(id, "storage_unavailable");
      return false;
    }
    close(id, index ? "revoked" : "unauthorized");
    return false;
  }

  function emit(frame: object) {
    if (!index || !current()) return;
    send(socket, frame);
    timer.refresh();
  }

  const poll = setInterval(current, 200);
  socket.once("close", () => {
    clearInterval(poll);
    clearTimeout(timer);
    index?.close();
  });

  function handshake({ id, method, params }: Request) {
    if (!pending) {
      if (method !== "hello") return close(id, "unauthorized");
      const hello = params as MethodParams<"hello">;
      pending = issueChallenge(paths, hello);
      if (!pending) return close(id, "unauthorized");
      const { challenge } = pending;
      clearTimeout(timer);
      timer = setTimeout(() => close(challenge.connectionId, "unauthorized"), CHALLENGE_TTL_MS);
      send(socket, { id, result: { challenge } });
      return;
    }
    if (method !== "auth" || !pending.authenticate((params as MethodParams<"auth">).signature))
      return close(id, "unauthorized");
    const { version, connectionId, hostId, accountId } = pending.challenge;
    index = threads.stream(starts.enabled ? pending.principal : pending.challenge.deviceId, emit);
    clearTimeout(timer);
    timer = setTimeout(() => emit({ heartbeat: { at: new Date().toISOString() } }), HEARTBEAT_INTERVAL_MS);
    const capabilities = readerCaps(starts.enabled, starts.answers, starts.devFeatures);
    emit({ id, result: { version, connectionId, hostId, accountId, capabilities } });
  }

  receive(socket, (frame) => {
    const id = IdToken.safeParse(frame.id).data;
    if (!id) return socket.destroy();
    if (pending && !current()) return;
    if (id === pending?.challenge.connectionId) return close(id, "invalid_request");
    if (ids.has(id)) return close(id, "duplicate_id");
    if (ids.size >= 65_536 || inFlight >= MAX_IN_FLIGHT_REQUESTS) return close(id, "rate_limited");
    ids.add(id);
    if (!pending && frame.method === "hello") {
      const offer = HelloOffer.safeParse(frame);
      if (offer.success && !offer.data.params.versions.includes(REXLING_V1_MAJOR))
        return close(id, "incompatible_version");
    }
    const request = parseRpcRequest(frame);
    if (!request.ok) {
      if (!index) return close(id, !pending && frame.method === "hello" ? "invalid_request" : "unauthorized");
      return emit({
        id,
        error: buildWireError(
          request.error.code === "unsupported_method" ? "unsupported_method" : "invalid_request",
          "Invalid Reader request.",
        ),
      });
    }
    if (!index) return handshake(request);
    if (request.method === "hello" || request.method === "auth") return close(id, "unauthorized");
    inFlight++;
    void readIndex(request, index, starts, pending!.challenge.deviceId, current, inspect)
      .then((response) => {
        if (response) emit({ id, ...response });
      })
      .catch(() =>
        emit({
          id,
          error: buildWireError("storage_unavailable", "Reader storage unavailable.", { effect: "unknown" }),
        }),
      )
      .finally(() => inFlight--);
  });
}

export async function startCoordinator(
  paths: RexlingPaths,
  version: string,
  inspect: Inspect,
  env: NodeJS.ProcessEnv = process.env,
  launcher: Launcher | null = scriptedLauncher(paths, env),
) {
  const routes = readerRoutes(env, paths);
  if (!routes.production && (routes.claude || routes.agy || routes.pi) && !isolatedHome(paths.home))
    throw new ServiceError("install_blocked", "Scripted workers require an isolated home directory.");
  devClaudeSmoke(paths.home, env);
  devPiSmoke(paths.home, env);
  devAgySmoke(paths.home, env);
  const providers = scriptedProviders(paths.home, env, paths);
  const db = new ReaderDB(paths);
  const starts = startService(paths, db, launcher, env, providers);
  const listeners: Array<() => Promise<void>> = [];
  const stop = async () => {
    starts.workers.stopped = true;
    starts.workers.recovery.close();
    await Promise.all(listeners.map((close) => close()));
    db.close();
  };
  try {
    starts.workers.recovery.restore(workerGrants(paths));
    const threads = new ThreadIndex(db, starts.enabled, starts.workers.live);
    listeners.push(await listenPrivate(paths.worker, workerHandler(paths, threads.publish, starts.workers)));
    listeners.push(await listenPrivate(paths.reader, (socket) => reader(socket, paths, threads, inspect, starts)));
    listeners.push(
      await listenPrivate(paths.health, (socket) => {
        socket.end(version);
        socket.setTimeout(1000, () => socket.destroy());
      }),
    );
    return stop;
  } catch (err) {
    await stop();
    throw err;
  }
}
