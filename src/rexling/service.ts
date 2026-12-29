import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { CLI, packageVersion } from "../install.ts";
import { REXLING_V1_MAJOR, type Status } from "../protocol/rexling-v1.ts";
import { writeFileAtomic } from "../sys/fs.ts";
import { MIN_NODE, supportsNode } from "../sys/node-version.ts";
import { isExecutableFile } from "../sys/process.ts";
import {
  assertRexlingDrainAllowed,
  drainBlockMessage,
  inspectRexlingDrain,
  npmVersionForNode,
  withTransactionalUpdate,
} from "../sys/rexling-drain.ts";
import {
  cleanStaleSockets,
  entry,
  gui,
  type Launchctl,
  launchctl,
  launchPlist,
  loadedJob,
  ownedPlist,
  privateEntry,
  probeSocket,
  type RexlingPaths,
  registryPaths,
  rexlingPaths,
  takeSingleton,
  target,
  waitForSingleton,
  withLifecycleLock,
} from "../sys/rexling-paths.ts";
import { capabilities, readerCaps } from "./auth.ts";
import { devSmokeFeatures, readerRoutes } from "./launcher.ts";
import { trustedFile } from "./prod-providers.ts";
import { startCoordinator } from "./server.ts";
import { ServiceError } from "./service-error.ts";
import {
  checkHistory,
  configure,
  configuredDevices,
  describeDevice,
  hasSupportedScope,
  type Installation,
  readInstallation,
  readRegistry,
  removeInstallation,
  type SetupOptions,
  saveInstallation,
  saveRegistry,
} from "./store.ts";
import { discoverTunnel } from "./tunnel-probe.ts";
import { removeWorkerGrants } from "./worker-registration.ts";

export interface ServiceDeps {
  env?: NodeJS.ProcessEnv;
  nodePath?: string;
  nodeVersion?: string;
  cliPath?: string;
  launchctl?: Launchctl;
  updateGuard?: (paths: RexlingPaths, dryRun: boolean) => Promise<void>;
}

export type Action = "status" | "setup" | "start" | "stop" | "update" | "uninstall";
export interface Request extends SetupOptions {
  action: Action;
  dryRun?: boolean;
  yes?: boolean;
  planId?: string;
  listDevices?: boolean;
  purgeHistory?: boolean;
  foreground?: boolean;
}

export { ServiceError } from "./service-error.ts";

// The process already runs the selected installation. Never execute a PATH candidate to discover its version.
export function discoverRuntime(deps: ServiceDeps = {}) {
  const nodePath = deps.nodePath ?? process.execPath;
  const cliPath = deps.cliPath ?? CLI;
  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  const missing: string[] = [];
  const recovery: string[] = [];
  const usableNode = trustedFile(nodePath) && isExecutableFile(nodePath);
  if (!usableNode || !supportsNode(nodeVersion)) {
    missing.push(usableNode ? "node_incompatible" : "node_missing");
    recovery.push(`Run this installation with Node >= ${MIN_NODE}.`);
  }
  const cli = entry(cliPath);
  if (!trustedFile(cliPath)) {
    missing.push("cli_missing");
    recovery.push("Restore the trusted rex-pack installation.");
  }
  return {
    nodePath,
    cliPath,
    nodeVersion: usableNode ? nodeVersion : null,
    npmVersion: usableNode ? npmVersionForNode(nodePath) : null,
    version: cli ? packageVersion() : null,
    missing,
    recovery,
  };
}

type Runtime = ReturnType<typeof discoverRuntime>;
type State = "absent" | "off" | "stopped" | "running" | "incompatible" | "blocked" | "unknown";

function statusFields(
  state: State,
  runtime: Runtime,
  record: Installation | null,
  runningVersion: string | null,
): Status {
  return {
    state,
    installedVersion: runtime.version,
    runningVersion,
    versions: [REXLING_V1_MAJOR],
    capabilities,
    hostId: record?.hostId ?? null,
    accountId: record?.accountId ?? null,
    rexCli: null,
    rexServer: null,
    tunnel: "unknown",
    login: record?.login ?? false,
    monitoring: record?.monitoring ?? false,
    providers: record?.providers ?? false,
    missing: [...runtime.missing],
    recovery: [...runtime.recovery],
  };
}

function moved(record: Installation, runtime: Runtime) {
  return record.cliPath !== runtime.cliPath || record.nodePath !== runtime.nodePath;
}

async function inspect(paths: RexlingPaths, runtime: Runtime, run: Launchctl) {
  const record = readInstallation(paths);
  const file = ownedPlist(paths, record);
  const running = await probeSocket(paths.health, true);
  const loaded = file ? loadedJob(run, file) : false;
  const state = running ? "running" : record ? "stopped" : "off";
  const status = statusFields(state, runtime, record, running);
  if (!runtime.version) status.state = "absent";
  else if (runtime.missing.length) status.state = "incompatible";
  if (!record) {
    status.missing.push("setup_required");
    const retained = retainedHistory(paths, record);
    if (retained) status.missing.push("retained_history");
    status.recovery.push(retained ? retainedRecovery : "Review rex-pack rexling setup --dry-run --json.");
    return status;
  }
  if (moved(record, runtime) || (running && running !== runtime.version) || record.setupVersion !== runtime.version) {
    status.state = "incompatible";
    status.missing.push("installation_changed");
    status.recovery.push("Stop Rexling and review setup with the intended Node and rex-pack installation.");
  }
  if ((file === paths.login) !== record.login || !checkHistory(paths) || (loaded && !running)) {
    status.state = "blocked";
    status.missing.push("service_unavailable");
    status.recovery.push("Check the Rexling service files and restart the companion.");
  }
  if (!record.devices.some(hasSupportedScope)) {
    status.missing.push("pairing_required");
    status.recovery.push("Enroll a device public key through approved setup.");
  }
  return status;
}

export async function rexlingStatus(deps: ServiceDeps = {}) {
  try {
    const paths = rexlingPaths(deps.env);
    const env = deps.env ?? process.env;
    const routes = readerRoutes(env, paths);
    const enabled = routes.agy || routes.claude || routes.pi;
    const [status, tunnel] = await Promise.all([
      inspect(paths, discoverRuntime(deps), deps.launchctl ?? launchctl),
      enabled && !routes.production ? {} : discoverTunnel(paths.home, trustedFile),
    ]);
    return {
      ...status,
      ...tunnel,
      capabilities: readerCaps(enabled, routes.claude, devSmokeFeatures(paths.home, env)),
    };
  } catch {
    return statusFields(
      "unknown",
      {
        version: null,
        nodePath: "",
        cliPath: "",
        nodeVersion: null,
        npmVersion: null,
        missing: ["probe_failed"],
        recovery: ["Check directory ownership, private modes, state location and service health."],
      },
      null,
      null,
    );
  }
}

function planFiles(paths: RexlingPaths, req: Request, record: Installation | null, file: string | null) {
  const files: { path: string; change: string }[] = [];
  const write = (path: string) => files.push({ path, change: entry(path) ? "update" : "create" });
  const remove = (path: string) => files.push({ path, change: "remove" });
  if (req.action === "setup") {
    if (!entry(paths.runtime)) write(paths.runtime);
    if (!entry(paths.locks)) write(paths.locks);
    if (!checkHistory(paths)) {
      if (!entry(paths.state)) write(paths.state);
      write(paths.marker);
    }
    write(paths.installation);
    const login = req.login ?? record?.login ?? false;
    if (file && login !== (file === paths.login)) remove(file);
    if (login) write(paths.login);
  } else if (req.action === "uninstall") {
    if (file) remove(file);
    if (record) remove(paths.installation);
    if (req.purgeHistory && checkHistory(paths)) remove(paths.state);
  }
  return files;
}

const retainedRecovery =
  "Reader history remains from a previous installation. To permanently delete it, run rex-pack rexling uninstall --purge-history --yes before setup.";
function retainedHistory(paths: RexlingPaths, record: Installation | null) {
  return !record && !!entry(join(paths.state, "reader.sqlite"));
}

function review(
  files: ReturnType<typeof planFiles>,
  runtime: Runtime,
  req: Request,
  record: Installation | null,
  deps: ServiceDeps,
  retained = false,
  paths?: RexlingPaths,
  live = false,
) {
  const update = req.action === "update";
  const uninstall = req.action === "uninstall";
  const removal = uninstall || !!req.revoke;
  const missing = removal ? [] : [...runtime.missing];
  const recovery = removal ? [] : [...runtime.recovery];
  const revoking = record?.devices.find((device) => device.deviceId === req.revoke);
  if (req.action === "setup" && !req.revoke) {
    if (retained) {
      missing.push("retained_history");
      recovery.push(retainedRecovery);
    }
    if (req.login && process.platform !== "darwin" && !deps.launchctl) {
      missing.push("launchd_missing");
      recovery.push("Login startup requires macOS.");
    }
    if (record?.login && moved(record, runtime) && req.login === undefined) {
      missing.push("login_confirmation_required");
      recovery.push("Explicitly choose --login on or --login off after changing installation paths.");
    }
  }
  if (update && !deps.updateGuard) {
    missing.push("update_guard_required");
    recovery.push(
      "Automatic updates require a verified release manifest. For a manual versioned update, stop Rexling (`rex-pack rexling stop`), install the reviewed version (`npm install --prefix ~/.rexling/prefix --no-save --package-lock=false --omit=optional --ignore-scripts --no-fund --no-audit rex-pack@<version>` or `rex-pack update --only rex-pack --yes`), and review with `rex-pack rexling setup --dry-run --json`.",
    );
  }
  if (update && paths) {
    const drain = inspectRexlingDrain(paths, live);
    if (!drain.allowed) {
      missing.push("upgrade_busy");
      recovery.push(drainBlockMessage(drain));
    }
  }
  if (update && !runtime.npmVersion) {
    missing.push("npm_missing");
    recovery.push("Use a Node installation with npm.");
  }
  const plan = {
    hostLabel: hostname(),
    accountLabel: userInfo().username,
    hostId: record?.hostId ?? null,
    accountId: record?.accountId ?? null,
    action: req.action,
    fromVersion: record?.setupVersion ?? runtime.version,
    toVersion: update ? null : runtime.version,
    nodePath: runtime.nodePath,
    cliPath: runtime.cliPath,
    nodeVersion: runtime.nodeVersion,
    npmVersion: runtime.npmVersion,
    installed: record
      ? { nodePath: record.nodePath, cliPath: record.cliPath, setupVersion: record.setupVersion }
      : null,
    sources: [],
    downloadBytes: update ? null : 0,
    installedBytes: update ? null : 0,
    estimate: update ? "unknown" : "measured",
    files,
    startup: !uninstall && (req.login ?? record?.login) ? "login" : "off",
    providers: !uninstall && (req.providers ?? record?.providers) ? "on" : "off",
    monitoring: record?.monitoring ?? false,
    removal: uninstall
      ? ["Remove the route separately on your phone.", "Running agent panes may continue until stopped or closed."]
      : ["rex-pack rexling uninstall --dry-run --json"],
    enroll: req.enroll ? describeDevice(req.enroll) : null,
    revoke: req.revoke ?? null,
    revoking: revoking ? describeDevice(revoking) : null,
    scope: req.enroll
      ? "Read account Reader threads and act subject to project trust. Agents with full Mac account access can change device grants. Available launch providers depend on current host readiness."
      : null,
    missing,
    recovery,
  };
  const planId = createHash("sha256").update(JSON.stringify(plan)).digest("base64url");
  if (req.planId !== undefined && req.planId !== planId)
    throw new ServiceError("plan_changed", "The plan changed. Review setup again.");
  if (req.action === "setup" && !req.revoke) configuredDevices(record, req);
  return { ...plan, planId };
}

async function until(check: () => Promise<boolean>, message: string) {
  const deadline = Date.now() + 5000;
  do {
    if (await check()) return;
    await sleep(100);
  } while (Date.now() < deadline);
  throw new ServiceError("transport_unavailable", message);
}

function requireSetup(record: Installation | null, runtime: Runtime): asserts record is Installation {
  if (!record) throw new ServiceError("setup_required", "Run rex-pack rexling setup first.");
  if (runtime.missing.length || moved(record, runtime) || record.setupVersion !== runtime.version)
    throw new ServiceError("plan_changed", "Node or rex-pack changed. Review setup before starting.");
}

async function start(
  paths: RexlingPaths,
  runtime: Runtime,
  record: Installation | null,
  file: string | null,
  run: Launchctl,
) {
  requireSetup(record, runtime);
  if (!checkHistory(paths) || record.login !== (file === paths.login))
    throw new ServiceError("setup_required", "Restore the Rexling state and startup configuration.");
  const live = await probeSocket(paths.health, true);
  if (live === runtime.version) return;
  if (live) throw new ServiceError("plan_changed", "Stop the old companion before starting this version.");
  if (run(["print", gui]).code !== 0)
    throw new ServiceError("prerequisite_missing", "Log in locally to the Mac GUI before starting Rexling.");
  if (loadedJob(run, file)) {
    if (run(["kickstart", target]).code !== 0)
      throw new ServiceError("transport_unavailable", "Could not restart the loaded Rexling job. Check status.");
  } else {
    const path = file ?? paths.transient;
    if (!file) writeFileAtomic(path, launchPlist(paths, record));
    if (run(["bootstrap", gui, path]).code !== 0)
      throw new ServiceError("transport_unavailable", "Could not bootstrap Rexling. Check status before retrying.");
  }
  await until(
    async () => (await probeSocket(paths.health, true)) === runtime.version,
    "Rexling did not become healthy.",
  );
}

async function stop(paths: RexlingPaths, file: string | null, run: Launchctl, remove?: () => void) {
  if (file && loadedJob(run, file)) {
    if (run(["bootout", target]).code !== 0)
      throw new ServiceError("transport_unavailable", "Rexling bootout failed. Check status before retrying.");
    await until(async () => !loadedJob(run, file), "Rexling is still loaded.");
  }
  if (privateEntry(paths.lease)) rmSync(paths.lease);
  await until(async () => (await probeSocket(paths.health, true)) === null, "Rexling did not stop.");
  const lock = await waitForSingleton(paths);
  try {
    await cleanStaleSockets(paths, lock);
    if (file === paths.transient) rmSync(file);
    remove?.();
  } finally {
    lock();
  }
}

export async function runForeground(deps: ServiceDeps = {}) {
  const paths = rexlingPaths(deps.env);
  const runtime = discoverRuntime(deps);
  requireSetup(readInstallation(paths), runtime);
  const lock = takeSingleton(paths);
  let close: (() => Promise<void>) | undefined;
  let cached: ReturnType<typeof rexlingStatus> | undefined;
  let expires = 0;
  const status = () => {
    if (!cached || Date.now() >= expires) {
      cached = rexlingStatus(deps);
      expires = Date.now() + 10_000;
    }
    return cached;
  };
  let stopping = false;
  const halt = () => {
    stopping = true;
  };
  process.on("SIGINT", halt).on("SIGTERM", halt);
  try {
    await cleanStaleSockets(paths, lock);
    requireSetup(readInstallation(paths), runtime);
    if (!checkHistory(paths)) throw new ServiceError("setup_required", "Restore the Rexling state directory.");
    writeFileAtomic(paths.lease, "running\n");
    close = await startCoordinator(paths, runtime.version!, status, deps.env);
    while (!stopping && privateEntry(paths.lease) && lock.held()) await sleep(250);
  } finally {
    process.off("SIGINT", halt).off("SIGTERM", halt);
    try {
      await close?.();
      if (privateEntry(paths.lease)) rmSync(paths.lease);
    } finally {
      lock();
    }
  }
}

async function applySetup(
  paths: RexlingPaths,
  runtime: Runtime,
  req: Request,
  current: Installation | null,
  file: string | null,
  run: Launchctl,
) {
  if (retainedHistory(paths, current)) throw new ServiceError("install_blocked", retainedRecovery);
  const next = configure(paths, current, req, {
    nodePath: runtime.nodePath,
    cliPath: runtime.cliPath,
    setupVersion: runtime.version!,
  });
  const replace = current && (moved(current, runtime) || current.setupVersion !== next.setupVersion);
  const providersChanged = (current?.providers ?? false) !== (next.providers ?? false);
  const live = (replace || providersChanged) && Boolean(await probeSocket(paths.health, true));
  if (replace && live) throw new ServiceError("upgrade_busy", "Stop the companion before changing installations.");
  if (providersChanged && (live || file)) {
    await stop(paths, file, run, next.providers ? undefined : () => removeWorkerGrants(paths));
  } else if (file && (replace || (file === paths.login) !== next.login)) {
    await stop(paths, file, run);
  }
  if (providersChanged && !next.providers) removeWorkerGrants(paths);
  if (file === paths.login && (replace || !next.login) && entry(file)) rmSync(file);
  saveInstallation(paths, next);
  if (next.login) {
    mkdirSync(dirname(paths.login), { recursive: true, mode: 0o700 });
    writeFileAtomic(paths.login, launchPlist(paths, next));
  }
}

interface ServiceResult {
  ok: true;
  status: Status;
  plan: ReturnType<typeof review> | null;
  devices?: ReturnType<typeof describeDevice>[];
  warning?: string;
  revocation?: "already_absent" | "revoked" | "would_revoke";
}

async function revokeDevice(req: Request, deps: ServiceDeps): Promise<ServiceResult> {
  if (!req.dryRun && !req.yes) throw new ServiceError("invalid_request", "Review revocation before applying.");
  const paths = registryPaths(deps.env);
  const perform = async (): Promise<ServiceResult> => {
    const record = readRegistry(paths);
    // The revocation plan must remain usable when the installation or launch environment has moved.
    const runtime: Runtime = {
      nodePath: record?.nodePath ?? process.execPath,
      cliPath: record?.cliPath ?? CLI,
      version: record?.setupVersion ?? null,
      nodeVersion: null,
      npmVersion: null,
      missing: [],
      recovery: [],
    };
    const devices = configuredDevices(record, req);
    const found = record && devices.length !== record.devices.length;
    const files = found ? [{ path: paths.installation, change: "update" }] : [];
    const plan = review(files, runtime, req, record, deps);
    if (record && found && !req.dryRun) saveRegistry(paths, { ...record, devices });
    return {
      ok: true,
      plan,
      status: statusFields("unknown", runtime, record, null),
      revocation: !found ? "already_absent" : req.dryRun ? "would_revoke" : "revoked",
    };
  };
  if (req.dryRun || !privateEntry(paths.runtime, "directory")) return perform();
  return withLifecycleLock(paths, perform);
}

export async function rexlingService(req: Request, deps: ServiceDeps = {}): Promise<ServiceResult> {
  if (req.action === "setup" && req.yes && req.enroll?.enrolledVia === "rex_guided" && !req.planId)
    throw new ServiceError(
      "invalid_request",
      "For guided enrollment, run --dry-run --json first, then repeat with --yes --plan-id <planId>.",
    );
  if (req.action === "setup" && req.revoke !== undefined) return revokeDevice(req, deps);
  const paths = rexlingPaths(deps.env);
  const run = deps.launchctl ?? launchctl;
  const runtime = discoverRuntime(deps);
  const result = async (
    plan: ReturnType<typeof review> | null,
    devices?: ReturnType<typeof describeDevice>[],
  ): Promise<ServiceResult> => ({
    ok: true,
    status: req.action === "status" ? await rexlingStatus(deps) : await inspect(paths, runtime, run),
    plan,
    ...(devices ? { devices } : {}),
    ...(req.action === "stop" ? { warning: "Work may continue in visible agent panes." } : {}),
  });
  if (req.listDevices) return result(null, (readInstallation(paths)?.devices ?? []).map(describeDevice));
  if (req.action === "status") return result(null);
  if (req.action === "start" && req.foreground) {
    await runForeground(deps);
    return result(null);
  }
  const needsConsent = req.action !== "start" && req.action !== "stop";
  if (needsConsent && !req.dryRun && !req.yes)
    throw new ServiceError("invalid_request", "Review with --dry-run first, then repeat with --yes.");
  const current = readInstallation(paths);
  const file = ownedPlist(paths, current);
  if (req.action === "start") requireSetup(current, runtime);
  const live = req.action === "update" ? Boolean(await probeSocket(paths.health, true)) : false;
  const plan = needsConsent
    ? review(
        planFiles(paths, req, current, file),
        runtime,
        req,
        current,
        deps,
        req.action === "setup" && retainedHistory(paths, current),
        paths,
        live,
      )
    : null;
  if (req.dryRun) {
    if (req.action === "update") await deps.updateGuard?.(paths, true);
    return result(plan);
  }
  if (plan?.missing.length) throw new ServiceError("install_blocked", plan.recovery.join(" "));
  if (
    !current &&
    !file &&
    (req.action === "stop" || (req.action === "uninstall" && !(req.purgeHistory && checkHistory(paths))))
  )
    return result(plan);
  return withLifecycleLock(paths, async () => {
    const record = readInstallation(paths);
    const plist = ownedPlist(paths, record);
    if (JSON.stringify(record) !== JSON.stringify(current) || (req.action !== "start" && plist !== file))
      throw new ServiceError("plan_changed", "Rexling changed. Review the current status before continuing.");
    switch (req.action) {
      case "start":
        await start(paths, runtime, record, plist, run);
        break;
      case "stop":
        await stop(paths, plist, run);
        break;
      case "setup":
        await applySetup(paths, runtime, req, record, plist, run);
        break;
      case "uninstall":
        await stop(paths, plist, run, () => {
          if (plist === paths.login) rmSync(plist);
          removeWorkerGrants(paths);
          removeInstallation(paths, !!req.purgeHistory);
        });
        break;
      case "update": {
        const wasRunning = Boolean(await probeSocket(paths.health, true));
        assertRexlingDrainAllowed(paths, wasRunning);
        if (wasRunning) await stop(paths, plist, run);
        await withTransactionalUpdate(
          paths,
          plist,
          async () => {
            // Re-check drain after stopping the companion so work that raced stop() cannot be dropped.
            assertRexlingDrainAllowed(paths, false);
            await deps.updateGuard!(paths, false);
          },
          wasRunning ? () => start(paths, runtime, record, plist, run) : undefined,
        );
        break;
      }
      default:
        throw new ServiceError("invalid_request", "Unknown Rexling action.");
    }
    return result(plan);
  });
}
