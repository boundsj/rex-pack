import { randomUUID } from "node:crypto";
import { realpathSync, statSync, unlinkSync } from "node:fs";
import { buildWireError, type MethodParams, Path, type Start } from "../protocol/rexling-v1.ts";
import type { RexlingPaths } from "../sys/rexling-paths.ts";
import type { ReaderDB } from "./db.ts";
import { devAgySmoke } from "./dev-agy-smoke.ts";
import { devClaudeSmoke } from "./dev-claude-smoke.ts";
import { devPiSmoke } from "./dev-pi-smoke.ts";
import { type Launch, type Launcher, readerRoutes } from "./launcher.ts";
import type { LiveWorker } from "./live-worker.ts";
import type { scriptedProviders } from "./providers.ts";
import { REGISTRATION_TTL_MS, WorkerRecovery } from "./worker-recovery.ts";
import { grantPath, reserveWorker, scriptedContext } from "./worker-registration.ts";

type Input = MethodParams<"threads.start">;
const conflict = { error: buildWireError("operation_scope_conflict", "Operation already used for another target.") };
const unsupported = { error: buildWireError("unsupported_action", "Worker launch is disabled.") };
const unavailable = { error: buildWireError("provider_unavailable", "Refresh provider readiness before starting.") };
const invalid = { error: buildWireError("invalid_request", "Invalid project or pane placement.") };
const reply = (result: Start | "conflict") => (result === "conflict" ? conflict : { result });

function resolveSmoke(home: string, env: NodeJS.ProcessEnv) {
  const claude = devClaudeSmoke(home, env);
  const pi = devPiSmoke(home, env);
  const agy = devAgySmoke(home, env);
  const any = Boolean(claude || pi || agy);
  const features = [
    ...(claude ? ["dev.claude_smoke"] : []),
    ...(pi ? ["dev.pi_smoke"] : []),
    ...(agy ? ["dev.agy_smoke"] : []),
  ];
  return { claude, pi, agy, any, features };
}

function unsupportedSelection(
  input: Input,
  smoke: ReturnType<typeof resolveSmoke>,
  routes: ReturnType<typeof readerRoutes>,
) {
  if (
    input.provider === "agy" &&
    (smoke.agy || routes.production) &&
    (input.selection.model || input.selection.effort || input.selection.speed)
  )
    return true;
  return (
    (input.provider === "agy" || input.provider === "pi") &&
    !!(routes.commands[input.provider] || routes.production) &&
    !!input.selection.speed
  );
}

export function startService(
  paths: RexlingPaths,
  db: ReaderDB,
  launcher: Launcher | null,
  env: NodeJS.ProcessEnv,
  providers: ReturnType<typeof scriptedProviders>,
) {
  const routes = readerRoutes(env, paths);
  const smoke = resolveSmoke(paths.home, env);
  const enabled = routes.claude || routes.agy || routes.pi;
  const pending = new Map<string, Promise<void>>();
  const workers = {
    live: new Map<string, LiveWorker>(),
    routes,
    db,
    launcher,
    pending,
    recovery: new WorkerRecovery(db),
    stopped: false,
  };

  async function dispatch(readerId: string, launchId: string, launch: Launch, deadline: number) {
    try {
      const pane = await launch(launchId);
      if (workers.stopped) return;
      db.bind(readerId, pane);
      workers.recovery.awaitRegistration(readerId, grantPath(paths, launchId), deadline);
    } catch {
      if (!workers.stopped) {
        db.offline(readerId, "start_unknown", true);
        unlinkSync(grantPath(paths, launchId));
      }
    } finally {
      pending.delete(readerId);
    }
  }

  async function start(input: Input, device: string, current: () => boolean) {
    if (!enabled) return unsupported;
    const { operationId } = input;
    const prior = db.lookup(operationId, input);
    if (prior) return reply(prior);
    if ((input.provider !== "claude" && input.provider !== "agy" && input.provider !== "pi") || !routes[input.provider])
      return unsupported;
    const providerSmoke = smoke[input.provider];
    if ((smoke.any && !providerSmoke) || unsupportedSelection(input, smoke, routes)) return unsupported;
    const probeBlocked = () =>
      providerSmoke || routes.production
        ? !providers?.verifiedProbe(input.provider)
        : Boolean(providers?.failedProbe(input.provider));
    if (probeBlocked()) return unavailable;
    if (!launcher) return { error: buildWireError("transport_unavailable", "Configure an isolated Rex socket.") };
    let context: ReturnType<typeof scriptedContext>;
    try {
      const fallback = routes.production ? paths.home : undefined;
      const project = Path.parse(
        input.project ?? providerSmoke?.project ?? env.REX_PACK_REXLING_DEFAULT_PROJECT ?? fallback,
      );
      const realProject = Path.parse(realpathSync(project));
      if (!statSync(realProject).isDirectory()) return invalid;
      if (providerSmoke && realProject !== providerSmoke.project) return invalid;
      context = scriptedContext(realProject, input.provider, input.selection, routes.commands[input.provider]);
    } catch {
      return invalid;
    }
    const launch = await launcher.prepare(input.placement).catch(() => undefined);
    if (workers.stopped || !current()) return null;
    // A check or a second caller can win while Rex is inspecting the target.
    const winner = db.lookup(operationId, input);
    if (winner) return reply(winner);
    if (probeBlocked()) return unavailable;
    if (launch === undefined) return { error: buildWireError("transport_unavailable", "Cannot verify Rex placement.") };
    if (!launch) return invalid;
    if (db.atCapacity() || (providerSmoke && db.hasProviderThread(input.provider)))
      return {
        error: buildWireError(
          "rate_limited",
          providerSmoke ? "Dev smoke allows only one launch per provider." : "Worker limit reached.",
        ),
      };
    const readerId = randomUUID(),
      instanceId = randomUUID();
    const result = db.reserve(input, device, context.project, readerId, instanceId);
    try {
      const deadline = Date.now() + REGISTRATION_TTL_MS;
      const launchId = reserveWorker(paths, context, { readerId, startId: operationId, instanceId }, deadline);
      pending.set(
        readerId,
        dispatch(readerId, launchId, launch, deadline).catch(() => process.emitWarning("Reader storage unavailable.")),
      );
    } catch {
      db.offline(readerId, "storage_unavailable", true);
    }
    return { result };
  }

  function check(input: MethodParams<"threads.check_start">, device: string) {
    if (!enabled) return unsupported;
    const start = db.check(input, device);
    return start === "conflict" ? conflict : { result: { start } };
  }
  return { workers, start, check, enabled, answers: routes.claude, devFeatures: smoke.features, providers };
}
