// Orchestration for `rex-pack update`: plan every selected host in parallel, then run the plan with
// confirmation gates, per-host sequential targets (Rex server last), parallel hosts, and redacted logs.
// Terminal I/O stays out of this module: progress goes through the optional `onEvent` callback and
// confirmations through injected hooks.

import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, type Config } from "../config.ts";
import { stateRoot } from "../jobs.ts";
import { createDefaultRexExec, discoverFleet, type FleetHost } from "./fleet.ts";
import {
  LocalRunner, RexRemoteRunner, type HostRunner, type RexRestartResult,
} from "./probe.ts";
import {
  classifyCliInstall, classifyRexServerInstall, orderTargets, parseOnlyFilter, resolveConfiguredTargets,
} from "./targets.ts";
import {
  compareUpdateVersions, formatDisplayCommand, logSlug, redactSecrets, UpdateError,
  type CliProbeInfo, type ExecAction, type ExecResult, type HostPlan, type HostReport, type HostStatus,
  type InstallMethod, type RexExec, type RexServerProbeInfo, type SkipReason, type TargetPlan, type TargetResult,
  type TargetSpec, type UpdatePlan, type UpdateReport,
} from "./types.ts";

// ---------------------------------------------------------------------------------------------------
// Public contracts

/** Progress events for a live display. Emitted synchronously; a throwing listener is ignored. */
export type UpdateEvent =
  | { type: "discovery_start" }
  | { type: "discovery_done"; hosts: FleetHost[]; warnings: string[] }
  | { type: "probe_start"; hostId: string; hostLabel: string }
  | { type: "probe_done"; host: HostPlan }
  | { type: "plan_ready"; plan: UpdatePlan }
  | {
    type: "target_start"; hostId: string; hostLabel: string;
    /** Canonical target ID (custom wrappers are never started, so this is always a TargetId in practice). */
    targetId: string; label: string; method: InstallMethod;
  }
  | { type: "target_done"; hostId: string; hostLabel: string; result: TargetResult }
  | { type: "host_done"; host: HostReport };

export interface RexRestartConfirmRequest {
  hostLabel: string;
  hostId: string;
  activeSessions: number | null;
  sessionStateUnknown: boolean;
  currentVersion: string | null;
}

export interface RunnerDeps {
  rexExec?: RexExec;
  /** Default: LocalRunner for the local host, RexRemoteRunner otherwise. */
  createRunner?: (host: FleetHost, rexExec: RexExec) => HostRunner;
  /** Default: loadConfig(). */
  config?: Config;
  /** Default: stateRoot(). Logs go to `<stateDir>/updates/<runId>`. */
  stateDir?: string;
  now?: () => Date;
  /** Main confirmation. Missing means "declined" (never run without consent). */
  confirmPlan?: (plan: UpdatePlan) => Promise<boolean>;
  /** Per-host Rex server restart confirmation. Calls are serialized. Missing means "declined". */
  confirmRexRestart?: (req: RexRestartConfirmRequest) => Promise<boolean>;
}

export interface PlanOptions {
  localOnly?: boolean;
  /** Raw `--hosts` values. */
  hosts?: string[];
  /** Raw `--only` values. */
  only?: string[];
  /** Per-target budget. Default 180s. Discovery calls use at most 30s each. */
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: UpdateEvent) => void;
  /** Recorded on the plan for display. */
  dryRun?: boolean;
}

export interface ExecuteOptions {
  dryRun?: boolean;
  yes?: boolean;
  forceRexRestart?: boolean;
  /** Per-target budget. Default 180s. */
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: UpdateEvent) => void;
}

export interface UpdateSummary {
  hostsTotal: number;
  hostsReachable: number;
  updated: number;
  alreadyLatest: number;
  skipped: number;
  failed: number;
  restartPending: number;
}

/** The report executeUpdates returns: the shared report shape plus the log directory and counts. */
export interface ExecutedUpdateReport extends UpdateReport {
  /** Null for dry runs, declined runs, and runs with nothing to log. */
  logDir: string | null;
  summary: UpdateSummary;
}

export const DEFAULT_TARGET_TIMEOUT_MS = 180_000;
const DISCOVERY_TIMEOUT_CAP_MS = 30_000;
const ERROR_MAX = 200;

// ---------------------------------------------------------------------------------------------------
// Plan-time context kept off the public plan object

interface PlanContext {
  specs: TargetSpec[];
  fleet: Map<HostPlan, FleetHost>;
}

const planContexts = new WeakMap<UpdatePlan, PlanContext>();

/** Stable key for a host in events and log names. */
export function hostKey(host: Pick<HostPlan, "hostId" | "isLocal" | "selector" | "hostLabel">): string {
  if (host.isLocal) return "local";
  return host.hostId ?? host.selector ?? host.hostLabel;
}

function fleetHostFromPlan(host: HostPlan): FleetHost {
  return {
    id: hostKey(host),
    label: host.hostLabel,
    aliases: [host.hostLabel],
    isLocal: host.isLocal,
    selector: host.selector,
    hostId: host.hostId,
    endpoint: host.endpoint,
    reachable: host.status !== "unreachable",
    unreachableReason: host.status === "unreachable" ? host.error : null,
  };
}

function defaultCreateRunner(host: FleetHost, rexExec: RexExec): HostRunner {
  if (host.isLocal) return new LocalRunner({ hostLabel: host.label, rex: rexExec });
  return new RexRemoteRunner({ rex: rexExec, selector: host.selector ?? host.label, hostLabel: host.label });
}

function emitter(onEvent: ((event: UpdateEvent) => void) | undefined): (event: UpdateEvent) => void {
  return (event) => {
    if (!onEvent) return;
    try {
      onEvent(event);
    } catch {
      // A broken display must never break the update.
    }
  };
}

/** One redacted line, short enough for a summary row. */
export function shortError(text: string): string {
  const line = redactSecrets(text).split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return line.length > ERROR_MAX ? `${line.slice(0, ERROR_MAX - 1)}…` : line;
}

function errorText(err: unknown): string {
  return shortError(err instanceof Error ? err.message : String(err)) || "unknown error";
}

function newRunId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

function emptyCliProbe(error: string): CliProbeInfo {
  return {
    probeError: error, installed: false, resolvedPath: null, realPath: null, versionRaw: null, isMiseShim: false,
    miseTool: null, npmPrefix: null, currentNpmGlobalPrefix: null, npmPackage: null, npmPrefixWritable: false,
    brewFormula: null, piSelfUpdateOverride: null, isMuseLauncher: false, inUse: false, inUseReason: null,
    inUseUnknown: false,
  };
}

function hostSkippedTargets(specs: TargetSpec[], reason: SkipReason, note: string): TargetPlan[] {
  return orderTargets(specs.map((spec) => ({
    targetId: spec.id,
    kind: spec.kind,
    label: spec.label,
    aliases: [...spec.aliases],
    customWrapper: spec.customWrapper,
    status: "skipped",
    method: spec.customWrapper ? "custom_wrapper" : "unknown",
    reason,
    note,
    action: null,
    displayCommand: null,
    currentVersion: null,
    diskVersion: null,
    needsRestartConfirm: false,
  })));
}

function classifyTargets(specs: TargetSpec[], inventory: { clis: Record<string, CliProbeInfo>; rexServer: RexServerProbeInfo }): TargetPlan[] {
  return orderTargets(specs.map((spec) => {
    if (spec.kind === "rex-server") return classifyRexServerInstall(inventory.rexServer);
    return classifyCliInstall(spec, inventory.clis[spec.id] ?? emptyCliProbe("the probe did not report this target"));
  }));
}

// ---------------------------------------------------------------------------------------------------
// Planning

/** Discover, probe, and classify. Every selected host stays in the plan, even when it fails. */
export async function planUpdates(opts: PlanOptions, deps: RunnerDeps = {}): Promise<UpdatePlan> {
  const emit = emitter(opts.onEvent);
  const config = deps.config ?? loadConfig();
  const now = deps.now ?? (() => new Date());
  const rexExec = deps.rexExec ?? createDefaultRexExec();
  const createRunner = deps.createRunner ?? defaultCreateRunner;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TARGET_TIMEOUT_MS;
  const signal = opts.signal;

  const configured = resolveConfiguredTargets(config);
  const selectedIds = new Set(parseOnlyFilter(opts.only ?? [], configured));
  const specs = configured.filter((t) => selectedIds.has(t.id));

  emit({ type: "discovery_start" });
  const discovery = await discoverFleet({
    ...(opts.localOnly !== undefined ? { localOnly: opts.localOnly } : {}),
    ...(opts.hosts !== undefined ? { hosts: opts.hosts } : {}),
    timeoutMs: Math.min(timeoutMs, DISCOVERY_TIMEOUT_CAP_MS),
    ...(signal ? { signal } : {}),
  }, rexExec);
  emit({ type: "discovery_done", hosts: discovery.hosts, warnings: discovery.warnings });
  signal?.throwIfAborted();

  const fleetByPlan = new Map<HostPlan, FleetHost>();
  const settled = await Promise.allSettled(discovery.hosts.map(async (fleetHost): Promise<HostPlan> => {
    const base: Omit<HostPlan, "status" | "error" | "targets"> = {
      hostLabel: fleetHost.label,
      selector: fleetHost.selector,
      hostId: fleetHost.hostId,
      endpoint: fleetHost.endpoint,
      isLocal: fleetHost.isLocal,
    };
    const unreachable = !fleetHost.reachable || Boolean(fleetHost.conflictError);
    let host: HostPlan;
    if (unreachable) {
      const error = shortError(fleetHost.conflictError ?? fleetHost.unreachableReason ?? "host unreachable") || "host unreachable";
      host = { ...base, status: "unreachable", error, targets: hostSkippedTargets(specs, "host_unreachable", "host unreachable") };
    } else {
      emit({ type: "probe_start", hostId: hostKey(base), hostLabel: base.hostLabel });
      try {
        const runner = createRunner(fleetHost, rexExec);
        const inventory = await runner.probeHost(specs, signal);
        if (inventory.probeError !== undefined) {
          const error = shortError(inventory.probeError) || "host probe failed";
          host = { ...base, status: "probe_failed", error, targets: hostSkippedTargets(specs, "probe_error", `host probe failed: ${error}`) };
        } else {
          host = {
            ...base, hostId: base.hostId ?? inventory.hostId, status: "ok", error: null,
            targets: classifyTargets(specs, inventory),
          };
        }
      } catch (err) {
        const error = errorText(err);
        host = { ...base, status: "probe_failed", error, targets: hostSkippedTargets(specs, "probe_error", `host probe failed: ${error}`) };
      }
    }
    fleetByPlan.set(host, fleetHost);
    emit({ type: "probe_done", host });
    return host;
  }));
  signal?.throwIfAborted();

  const hosts = settled.map((s, i): HostPlan => {
    if (s.status === "fulfilled") return s.value;
    // Defensive: the mapper catches everything, but never drop a selected host.
    const fleetHost = discovery.hosts[i]!;
    const host: HostPlan = {
      hostLabel: fleetHost.label, selector: fleetHost.selector, hostId: fleetHost.hostId, endpoint: fleetHost.endpoint,
      isLocal: fleetHost.isLocal, status: "probe_failed", error: errorText(s.reason),
      targets: hostSkippedTargets(specs, "probe_error", "host probe failed"),
    };
    fleetByPlan.set(host, fleetHost);
    return host;
  });

  const plan: UpdatePlan = { runId: newRunId(now()), createdAt: now().toISOString(), dryRun: opts.dryRun ?? false, hosts };
  planContexts.set(plan, { specs, fleet: fleetByPlan });
  emit({ type: "plan_ready", plan });
  return plan;
}

// ---------------------------------------------------------------------------------------------------
// Execution helpers

function planToResult(t: TargetPlan, overrides: Partial<TargetResult> = {}): TargetResult {
  return {
    targetId: t.targetId,
    label: t.label,
    status: t.status,
    reason: t.reason,
    method: t.method,
    note: t.note,
    beforeVersion: t.currentVersion,
    afterVersion: null,
    diskVersion: t.diskVersion,
    displayCommand: t.action ? formatDisplayCommand(t.action) : t.displayCommand,
    exitCode: null,
    durationMs: null,
    logPath: null,
    ...overrides,
  };
}

function hostFailed(status: HostStatus): boolean {
  return status === "unreachable" || status === "probe_failed";
}

export function summarizeReport(report: Pick<UpdateReport, "hosts">): UpdateSummary {
  const summary: UpdateSummary = {
    hostsTotal: report.hosts.length,
    hostsReachable: report.hosts.filter((h) => h.status !== "unreachable").length,
    updated: 0, alreadyLatest: 0, skipped: 0, failed: 0, restartPending: 0,
  };
  for (const host of report.hosts) {
    for (const r of host.results) {
      if (r.status === "updated") summary.updated++;
      else if (r.status === "already_latest") summary.alreadyLatest++;
      else if (r.status === "skipped") summary.skipped++;
      else if (r.status === "failed") summary.failed++;
      else if (r.status === "restart_pending") summary.restartPending++;
    }
  }
  return summary;
}

function abortExitCode(signal: AbortSignal): 130 | 143 {
  const reason: unknown = signal.reason;
  if (reason === "SIGTERM") return 143;
  if (reason && typeof reason === "object") {
    const r = reason as { signal?: unknown; message?: unknown; code?: unknown };
    if (r.signal === "SIGTERM" || r.code === "SIGTERM") return 143;
    if (typeof r.message === "string" && /\bSIGTERM\b/.test(r.message)) return 143;
  }
  return 130;
}

function computeExitCode(hosts: HostReport[], signal: AbortSignal | undefined): 0 | 1 | 130 | 143 {
  if (signal?.aborted) return abortExitCode(signal);
  const bad = hosts.some((h) => hostFailed(h.status) || h.results.some((r) => r.status === "failed"));
  return bad ? 1 : 0;
}

function finishReport(
  plan: UpdatePlan, hosts: HostReport[], startedAt: Date, finishedAt: Date, dryRun: boolean,
  logDir: string | null, signal: AbortSignal | undefined,
): ExecutedUpdateReport {
  const report: UpdateReport = {
    runId: plan.runId,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    dryRun,
    exitCode: computeExitCode(hosts, signal),
    hosts,
  };
  return { ...report, logDir, summary: summarizeReport(report) };
}

function hostReportFrom(host: HostPlan, results: TargetResult[], error: string | null = host.error): HostReport {
  return {
    hostLabel: host.hostLabel, hostId: host.hostId, endpoint: host.endpoint, isLocal: host.isLocal,
    status: host.status, error, results,
  };
}

/** Serializes async sections so two hosts never prompt at the same time. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}

function writeLog(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function formatExecLog(
  host: HostPlan, target: TargetPlan, command: string, r: ExecResult, startedAt: Date,
): string {
  const lines = [
    `host: ${redactSecrets(host.hostLabel)}`,
    `target: ${target.targetId}`,
    `method: ${target.method}`,
    `command: ${redactSecrets(command)}`,
    `started: ${startedAt.toISOString()}`,
    `exit code: ${r.exitCode === null ? "none" : r.exitCode}`,
    `timed out: ${r.timedOut ? "yes" : "no"}`,
    `cancelled: ${r.aborted ? "yes" : "no"}`,
    ...(r.transportError ? [`transport error: ${redactSecrets(r.transportError)}`] : []),
    `duration: ${r.durationMs}ms`,
    "--- stdout ---",
    redactSecrets(r.stdout),
    "--- stderr ---",
    redactSecrets(r.stderr),
    "",
  ];
  return lines.join("\n");
}

/** Short reason a command failed, or null when it succeeded. */
function execFailure(r: ExecResult, timeoutMs: number): string | null {
  if (r.aborted) return "cancelled";
  if (r.timedOut) return `timed out after ${Math.round(timeoutMs / 1000)}s`;
  if (r.transportError) return `transport error: ${shortError(r.transportError)}`;
  if (r.exitCode !== 0) {
    const detail = shortError(r.stderr) || shortError(r.stdout);
    return `exit ${r.exitCode === null ? "unknown" : r.exitCode}${detail ? `: ${detail}` : ""}`;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------
// Execution

interface ExecContext {
  opts: ExecuteOptions;
  timeoutMs: number;
  signal: AbortSignal | undefined;
  emit: (event: UpdateEvent) => void;
  logDir: string;
  now: () => Date;
  promptMutex: Mutex;
  confirmRexRestart: ((req: RexRestartConfirmRequest) => Promise<boolean>) | undefined;
}

interface HostRun {
  host: HostPlan;
  runner: HostRunner | null;
  specs: Map<string, TargetSpec>;
}

function specFor(run: HostRun, target: TargetPlan): TargetSpec {
  return run.specs.get(target.targetId) ?? {
    id: target.targetId,
    kind: target.kind,
    cli: null,
    label: target.label,
    command: target.kind === "rex-server" ? "rex" : target.targetId,
    aliases: [...target.aliases],
    customWrapper: target.customWrapper,
  };
}

async function runCliTarget(run: HostRun, target: TargetPlan, ctx: ExecContext): Promise<TargetResult> {
  const runner = run.runner!;
  const spec = specFor(run, target);
  const sig = ctx.signal ? { signal: ctx.signal } : {};

  // Recheck right before mutating: still installed, same method, still idle.
  const pre = await runner.preflightTarget(spec, ctx.signal);
  if (!("versionRaw" in pre)) return planToResult(target, { status: "failed", reason: "probe_error", note: "recheck returned no CLI info" });
  const recheck = classifyCliInstall(spec, pre);
  if (recheck.status !== "planned") {
    return planToResult(target, {
      status: recheck.status, reason: recheck.reason, note: recheck.note, beforeVersion: recheck.currentVersion ?? target.currentVersion,
    });
  }
  if (recheck.method !== target.method || recheck.displayCommand !== target.displayCommand) {
    return planToResult(target, {
      status: "skipped", reason: "unknown_install_method",
      note: `install changed since planning (${target.method} -> ${recheck.method}); run update again`,
    });
  }
  const action = target.action!;
  const beforeVersion = recheck.currentVersion ?? target.currentVersion;
  const command = formatDisplayCommand(action);
  const logPath = join(ctx.logDir, `${logSlug(hostKey(run.host))}-${logSlug(target.targetId)}.log`);
  const startedAt = ctx.now();
  const r = await runner.execAction(action, { timeoutMs: ctx.timeoutMs, ...sig });
  writeLog(logPath, formatExecLog(run.host, target, command, r, startedAt));
  const base = { beforeVersion, displayCommand: command, exitCode: r.exitCode, durationMs: r.durationMs, logPath };
  const failure = execFailure(r, ctx.timeoutMs);
  if (failure) return planToResult(target, { ...base, status: "failed", reason: null, note: failure });

  const after = await runner.readTargetVersion(spec, {
    miseTool: target.method === "mise" ? pre.miseTool : null,
    binaryPath: pre.resolvedPath,
    timeoutMs: Math.min(ctx.timeoutMs, 30_000),
    ...sig,
  });
  appendFileSync(logPath, `version after: ${after === null ? "unknown" : redactSecrets(after)}\n`);
  const outcome = compareUpdateVersions(beforeVersion, after);
  if (outcome === "unverified") {
    return planToResult(target, { ...base, afterVersion: after, status: "failed", reason: null, note: "could not verify version after update" });
  }
  return planToResult(target, {
    ...base, afterVersion: after, status: outcome, reason: null,
    note: outcome === "updated" ? `${beforeVersion} -> ${after}` : null,
  });
}

async function runRexServerTarget(run: HostRun, target: TargetPlan, ctx: ExecContext): Promise<TargetResult> {
  const runner = run.runner!;
  const spec = specFor(run, target);
  const sig = ctx.signal ? { signal: ctx.signal } : {};
  const { opts } = ctx;

  // Recheck the install and the session state right before acting.
  const pre = await runner.preflightTarget(spec, ctx.signal);
  if (!("runningVersion" in pre)) return planToResult(target, { status: "failed", reason: "probe_error", note: "recheck returned no Rex server info" });
  const recheck = classifyRexServerInstall(pre);
  if (recheck.status !== "planned") {
    return planToResult(target, {
      status: recheck.status, reason: recheck.reason, note: recheck.note,
      beforeVersion: recheck.currentVersion, diskVersion: recheck.diskVersion,
    });
  }
  if (recheck.method !== target.method || recheck.displayCommand !== target.displayCommand) {
    return planToResult(target, {
      status: "skipped", reason: "unknown_install_method",
      note: `install changed since planning (${target.method} -> ${recheck.method}); run update again`,
    });
  }
  const runningVersion = recheck.currentVersion;
  const sessions = await runner.queryActiveRexSessions([], ctx.signal);
  const activeSessions = sessions.unknown ? null : sessions.count;
  const sessionStateUnknown = sessions.unknown || sessions.count === null || pre.sessionStateUnknown;
  const busy = sessionStateUnknown || (activeSessions ?? 0) > 0;
  const skipBase = { beforeVersion: runningVersion, diskVersion: recheck.diskVersion };
  const busyNote = sessionStateUnknown ? "could not check Rex sessions" : `${activeSessions} active Rex session${activeSessions === 1 ? "" : "s"}`;

  let allowForceRestart = false;
  if (busy) {
    if (opts.yes && !opts.forceRexRestart) {
      return planToResult(target, {
        ...skipBase, status: "skipped", reason: "active_sessions",
        note: `${busyNote}; not updated (use --force-rex-restart to update anyway)`,
      });
    }
    if (opts.yes && opts.forceRexRestart) {
      allowForceRestart = true;
    } else {
      const confirm = ctx.confirmRexRestart;
      const ok = confirm ? await ctx.promptMutex.run(() => confirm({
        hostLabel: run.host.hostLabel,
        hostId: hostKey(run.host),
        activeSessions,
        sessionStateUnknown,
        currentVersion: runningVersion,
      })) : false;
      if (!ok) {
        return planToResult(target, { ...skipBase, status: "skipped", reason: "user_declined", note: `${busyNote}; restart not confirmed` });
      }
      allowForceRestart = true;
    }
    ctx.signal?.throwIfAborted();
  }

  const action: ExecAction = target.action!;
  const command = formatDisplayCommand(action);
  const logPath = join(ctx.logDir, `${logSlug(hostKey(run.host))}-${logSlug(target.targetId)}.log`);
  const startedAt = ctx.now();
  const r = await runner.execAction(action, { timeoutMs: ctx.timeoutMs, ...sig });
  writeLog(logPath, formatExecLog(run.host, target, command, r, startedAt));
  const base = { beforeVersion: runningVersion, displayCommand: command, exitCode: r.exitCode, durationMs: r.durationMs, logPath };
  const failure = execFailure(r, ctx.timeoutMs);
  if (failure) return planToResult(target, { ...base, status: "failed", reason: null, note: failure });

  const binaryPath = action.kind === "rex-archive" ? action.destPath : (pre.pathBinaryPath ?? pre.runningBinaryPath);
  const diskVersion = await runner.readTargetVersion(spec, { binaryPath, timeoutMs: Math.min(ctx.timeoutMs, 30_000), ...sig });
  appendFileSync(logPath, `disk version after: ${diskVersion === null ? "unknown" : redactSecrets(diskVersion)}\n`);
  if (diskVersion === null) {
    return planToResult(target, { ...base, diskVersion: null, status: "failed", reason: null, note: "could not verify version after update" });
  }
  if (runningVersion !== null && diskVersion === runningVersion) {
    return planToResult(target, { ...base, diskVersion, afterVersion: runningVersion, status: "already_latest", reason: null, note: null });
  }

  let restart: RexRestartResult;
  try {
    restart = await runner.restartRexServer({
      serviceManager: pre.serviceManager,
      expectedHostId: run.host.hostId ?? pre.hostId,
      expectedVersion: diskVersion,
      previousInstanceId: pre.instanceId,
      forceActiveSessions: allowForceRestart,
      timeoutMs: ctx.timeoutMs,
      ...sig,
    });
  } catch (err) {
    restart = { status: "failed", note: errorText(err), instanceId: null, rexVersion: null };
  }
  appendFileSync(logPath, `restart: ${restart.status}${restart.note ? ` (${redactSecrets(restart.note)})` : ""}\n`);
  const disk = { ...base, diskVersion };
  switch (restart.status) {
    case "restarted":
      return planToResult(target, {
        ...disk, status: "updated", reason: null, afterVersion: restart.rexVersion ?? diskVersion,
        note: `${runningVersion ?? "unknown"} -> ${restart.rexVersion ?? diskVersion}`,
      });
    case "skipped_active_sessions":
      return planToResult(target, {
        ...disk, status: "restart_pending", reason: "active_sessions", afterVersion: runningVersion,
        note: `updated on disk (${diskVersion}); restart skipped (session opened)`,
      });
    case "restart_pending":
      return planToResult(target, {
        ...disk, status: "restart_pending", reason: null, afterVersion: runningVersion,
        note: `updated on disk (${diskVersion}); restart pending`,
      });
    default:
      return planToResult(target, {
        ...disk, status: "failed", reason: null,
        note: `updated on disk (${diskVersion}); restart failed: ${shortError(restart.note ?? "unknown error") || "unknown error"}`,
      });
  }
}

/** Run some of a host's targets in order. One failure never stops the rest. */
async function runTargets(run: HostRun, targets: TargetPlan[], ctx: ExecContext): Promise<TargetResult[]> {
  const results: TargetResult[] = [];
  const key = hostKey(run.host);
  const label = run.host.hostLabel;
  for (const target of targets) {
    let result: TargetResult;
    if (target.status !== "planned" || run.runner === null) {
      result = planToResult(target);
    } else if (ctx.signal?.aborted) {
      result = planToResult(target, { status: "skipped", reason: null, note: "cancelled before it ran" });
    } else {
      ctx.emit({ type: "target_start", hostId: key, hostLabel: label, targetId: target.targetId, label: target.label, method: target.method });
      try {
        result = target.kind === "rex-server" ? await runRexServerTarget(run, target, ctx) : await runCliTarget(run, target, ctx);
      } catch (err) {
        result = ctx.signal?.aborted
          ? planToResult(target, { status: "failed", reason: null, note: "cancelled" })
          : planToResult(target, { status: "failed", reason: null, note: errorText(err) });
      }
      result = { ...result, note: result.note === null ? null : redactSecrets(result.note) };
    }
    ctx.emit({ type: "target_done", hostId: key, hostLabel: label, result });
    results.push(result);
  }
  return results;
}

function settledResults(
  outcome: PromiseSettledResult<TargetResult[]>, targets: TargetPlan[],
): TargetResult[] {
  if (outcome.status === "fulfilled") return outcome.value;
  const note = errorText(outcome.reason);
  return targets.map((t) => (t.status === "planned" ? planToResult(t, { status: "failed", reason: null, note }) : planToResult(t)));
}

/**
 * Run a plan. Dry runs and declined runs never create logs or run anything. Remote hosts run in
 * parallel with the local host's CLIs; a local Rex server step waits for every remote host.
 */
export async function executeUpdates(
  plan: UpdatePlan, opts: ExecuteOptions, deps: RunnerDeps = {},
): Promise<ExecutedUpdateReport> {
  if (opts.forceRexRestart && !opts.yes) throw new UpdateError("--force-rex-restart requires --yes", 2);
  const now = deps.now ?? (() => new Date());
  const emit = emitter(opts.onEvent);
  const signal = opts.signal;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TARGET_TIMEOUT_MS;
  const startedAt = now();

  if (opts.dryRun) {
    const hosts = plan.hosts.map((h) => hostReportFrom(h, h.targets.map((t) => planToResult(t))));
    return finishReport(plan, hosts, startedAt, now(), true, null, signal);
  }

  const anyPlanned = plan.hosts.some((h) => h.targets.some((t) => t.status === "planned"));
  if (!opts.yes && anyPlanned) {
    const ok = deps.confirmPlan ? await deps.confirmPlan(plan) : false;
    if (!ok) {
      const hosts = plan.hosts.map((h) => hostReportFrom(h, h.targets.map((t) => (t.status === "planned"
        ? planToResult(t, { status: "skipped", reason: "user_declined", note: "not confirmed" })
        : planToResult(t)))));
      return finishReport(plan, hosts, startedAt, now(), false, null, signal);
    }
  }
  signal?.throwIfAborted();

  const anyHostFailed = plan.hosts.some((h) => hostFailed(h.status));
  if (!anyPlanned && !anyHostFailed) {
    const hosts = plan.hosts.map((h) => hostReportFrom(h, h.targets.map((t) => planToResult(t))));
    for (const h of hosts) emit({ type: "host_done", host: h });
    return finishReport(plan, hosts, startedAt, now(), false, null, signal);
  }

  const logDir = join(deps.stateDir ?? stateRoot(), "updates", logSlug(plan.runId));
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  chmodSync(logDir, 0o700);

  const context = planContexts.get(plan);
  const config = context ? null : (deps.config ?? loadConfig());
  const specList = context?.specs ?? resolveConfiguredTargets(config!);
  const specs = new Map(specList.map((s) => [s.id, s]));
  const rexExec = deps.rexExec ?? createDefaultRexExec();
  const createRunner = deps.createRunner ?? defaultCreateRunner;

  const ctx: ExecContext = {
    opts, timeoutMs, signal, emit, logDir, now,
    promptMutex: new Mutex(),
    confirmRexRestart: deps.confirmRexRestart,
  };

  // Hosts that never got planned: one failure log each, so every failure has a log path.
  const failedHostError = new Map<HostPlan, { error: string; logPath: string }>();
  for (const host of plan.hosts) {
    if (!hostFailed(host.status)) continue;
    const logPath = join(logDir, `${logSlug(hostKey(host))}-probe.log`);
    const error = redactSecrets(host.error ?? (host.status === "unreachable" ? "host unreachable" : "host probe failed"));
    writeLog(logPath, [
      `host: ${redactSecrets(host.hostLabel)}`,
      `status: ${host.status}`,
      `endpoint: ${host.endpoint === null ? "none" : redactSecrets(host.endpoint)}`,
      `error: ${error}`,
      "",
    ].join("\n"));
    failedHostError.set(host, { error: `${shortError(error) || host.status} (log: ${logPath})`, logPath });
  }

  const runs = plan.hosts.map((host): HostRun => {
    let runner: HostRunner | null = null;
    if (!hostFailed(host.status) && host.targets.some((t) => t.status === "planned")) {
      const fleetHost = context?.fleet.get(host) ?? fleetHostFromPlan(host);
      runner = createRunner(fleetHost, rexExec);
    }
    return { host, runner, specs };
  });

  const reports = new Map<HostPlan, HostReport>();
  const finishHost = (run: HostRun, results: TargetResult[]): void => {
    const failed = failedHostError.get(run.host);
    const finalResults = failed ? results.map((r) => ({ ...r, logPath: r.logPath ?? failed.logPath })) : results;
    const report = hostReportFrom(run.host, finalResults, failed ? failed.error : run.host.error);
    reports.set(run.host, report);
    emit({ type: "host_done", host: report });
  };

  const remoteRuns = runs.filter((r) => !r.host.isLocal);
  const localRuns = runs.filter((r) => r.host.isLocal);

  const remoteDone = Promise.allSettled(remoteRuns.map(async (run) => {
    const outcome = await Promise.allSettled([runTargets(run, run.host.targets, ctx)]);
    finishHost(run, settledResults(outcome[0]!, run.host.targets));
  }));

  // Local CLIs run alongside remotes; the local Rex server step waits for every remote host.
  const localDone = Promise.allSettled(localRuns.map(async (run) => {
    const cliTargets = run.host.targets.filter((t) => t.kind !== "rex-server");
    const rexTargets = run.host.targets.filter((t) => t.kind === "rex-server");
    const cliOutcome = await Promise.allSettled([runTargets(run, cliTargets, ctx)]);
    const cliResults = settledResults(cliOutcome[0]!, cliTargets);
    await remoteDone;
    const rexOutcome = await Promise.allSettled([runTargets(run, rexTargets, ctx)]);
    finishHost(run, [...cliResults, ...settledResults(rexOutcome[0]!, rexTargets)]);
  }));

  await Promise.all([remoteDone, localDone]);

  const hosts = plan.hosts.map((h) => reports.get(h) ?? hostReportFrom(h, h.targets.map((t) => planToResult(t))));
  return finishReport(plan, hosts, startedAt, now(), false, logDir, signal);
}
