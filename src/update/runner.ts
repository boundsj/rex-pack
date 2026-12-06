// Orchestration for `rex-pack update`: plan every selected host in parallel, then run each host's
// planned targets through executeTargetPipeline. Local Rex Server goes last, after remote hosts.
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Config, loadConfig } from "../config.ts";
import { stateRoot } from "../jobs.ts";
import {
  classifyCliInstall,
  classifyRexServerInstall,
  hostSkippedPlan,
  orderTargets,
  parseOnlyFilter,
  resolveConfiguredTargets,
} from "./adapters.ts";
import { discoverFleet, type FleetHost } from "./fleet.ts";
import * as pipe from "./pipeline.ts";
import { RexRemoteRunner } from "./remote.ts";
import { type HostRunner, LocalRunner, localRexExec, withWorkerNames } from "./runners.ts";
import type {
  CliProbeInfo,
  HostInventory,
  HostPlan,
  HostReport,
  HostStatus,
  InstallMethod,
  RexExec,
  SkipReason,
  TargetPlan,
  TargetResult,
  TargetSpec,
  UpdatePlan,
  UpdateReport,
} from "./types.ts";
import { logSlug, redactEndpoint, redactHostText, redactSecrets, UpdateError } from "./types.ts";

export {
  defaultProcessAncestry,
  hostKey,
  type ProcessInfo,
  type RexRestartConfirmRequest,
  shortError,
} from "./pipeline.ts";

const { hostKey, shortError, errorText, planToResult, outcome, writeLog } = pipe;

export type UpdateEvent =
  | { type: "discovery_start" }
  | { type: "discovery_done"; hosts: FleetHost[]; warnings: string[] }
  | { type: "probe_start"; hostId: string; hostLabel: string }
  | { type: "probe_done"; host: HostPlan }
  | { type: "plan_ready"; plan: UpdatePlan }
  | { type: "target_start"; hostId: string; hostLabel: string; targetId: string; label: string; method: InstallMethod }
  | { type: "target_done"; hostId: string; hostLabel: string; result: TargetResult }
  | { type: "host_done"; host: HostReport };

export interface RunnerDeps extends Partial<pipe.PipelineContext["deps"]> {
  rexExec?: RexExec;
  createRunner?: (host: FleetHost, rexExec: RexExec, opts?: { timeoutMs: number }) => HostRunner;
  config?: Config;
  stateDir?: string;
  now?: () => Date;
  confirmPlan?: (plan: UpdatePlan) => Promise<boolean>;
}
type Common = { force?: boolean; timeoutMs?: number; signal?: AbortSignal; onEvent?: (event: UpdateEvent) => void };
export type PlanOptions = Common & { localOnly?: boolean; hosts?: string[]; only?: string[]; dryRun?: boolean };
export type ExecuteOptions = Common & { dryRun?: boolean; yes?: boolean; forceRexRestart?: boolean };
export interface UpdateSummary {
  hostsTotal: number;
  hostsReachable: number;
  updated: number;
  alreadyLatest: number;
  skipped: number;
  failed: number;
  restartPending: number;
}
export interface ExecutedUpdateReport extends UpdateReport {
  logDir: string | null;
  summary: UpdateSummary;
}

export const DEFAULT_TARGET_TIMEOUT_MS = 180_000;
const planContexts = new WeakMap<UpdatePlan, { specs: TargetSpec[]; fleet: Map<HostPlan, FleetHost> }>();
const hostFailed = (status: HostStatus): boolean => status === "unreachable" || status === "probe_failed";
const runnerWarnings = (runner: HostRunner | null): string[] =>
  runner?.unresolvedCleanupWarnings?.().map(redactSecrets) ?? [];
const uniqueWarnings = (...lists: Array<string[] | undefined | null>): string[] => [
  ...new Set(lists.flatMap((l) => l ?? []).map(redactSecrets)),
];

export function defaultCreateRunner(host: FleetHost, rexExec: RexExec, opts?: { timeoutMs: number }): HostRunner {
  const probe = opts ? { probeTimeoutMs: opts.timeoutMs } : {};
  if (host.isLocal) return new LocalRunner({ hostLabel: host.label, rex: rexExec, ...probe });
  const remote = { selector: host.selector ?? host.label, hostLabel: host.label, expectedHostId: host.hostId };
  return new RexRemoteRunner({ rex: rexExec, ...remote, ...probe });
}

function emitter(onEvent: ((event: UpdateEvent) => void) | undefined): (event: UpdateEvent) => void {
  return (event) => {
    try {
      onEvent?.(event);
    } catch {
      return;
    }
  };
}

const installKey = (info: CliProbeInfo | undefined): string | null =>
  info?.installed ? (info.realPath ?? info.resolvedExecutable ?? info.resolvedPath ?? null) : null;

function mergeGroup(members: TargetPlan[], busy: TargetPlan | null): TargetPlan {
  const [keep, ...rest] = members as [TargetPlan, ...TargetPlan[]];
  const others = rest.flatMap((r) => [r.targetId, ...r.aliases]);
  const aliases = [...new Set([...keep.aliases, ...others])].filter((a) => a !== keep.targetId);
  const ids = [...(keep.mergedTargetIds ?? []), ...rest.flatMap((r) => [r.targetId, ...(r.mergedTargetIds ?? [])])];
  const mergedTargetIds = [...new Set(ids)].filter((id) => id !== keep.targetId);
  const merged = { ...keep, aliases, label: members.map((m) => m.label).join(", "), mergedTargetIds };
  if (busy === null) return merged;
  const note = `same installation as ${busy.label}, which is in use${busy.note ? ` (${busy.note})` : ""}`;
  return { ...merged, status: "skipped", reason: "in_use", action: null, displayCommand: null, note };
}

function collapseSharedInstalls(targets: TargetPlan[], clis: Record<string, CliProbeInfo>): TargetPlan[] {
  const groups = new Map<string, TargetPlan[]>();
  for (const t of targets) {
    const key = t.kind === "cli" && !t.customWrapper ? installKey(clis[t.targetId]) : null;
    if (key !== null) groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  const drop = new Set<TargetPlan>();
  const replace = new Map<TargetPlan, TargetPlan>();
  for (const members of groups.values()) {
    const busy = members.find((t) => t.status === "skipped" && t.reason === "in_use") ?? null;
    for (const method of new Set(members.filter((t) => t.status === "planned").map((t) => t.method))) {
      const same = members.filter((t) => t.status === "planned" && t.method === method);
      if (same.length === 1 && busy === null) continue;
      replace.set(same[0]!, mergeGroup(same, busy));
      for (const r of same.slice(1)) drop.add(r);
    }
  }
  return targets.filter((t) => !drop.has(t)).map((t) => replace.get(t) ?? t);
}

function classifyTargets(specs: TargetSpec[], inv: HostInventory, force?: boolean): TargetPlan[] {
  const opts = force ? { force } : {};
  const plans = specs.map((spec) =>
    spec.kind === "rex-server"
      ? classifyRexServerInstall(inv.rexServer)
      : classifyCliInstall(spec, inv.clis[spec.id] ?? { ...MISSING_CLI }, opts),
  );
  return collapseSharedInstalls(orderTargets(plans), inv.clis);
}

const MISSING_CLI: CliProbeInfo = Object.freeze({
  ...{ installed: false, resolvedPath: null, realPath: null, resolvedExecutable: null, versionRaw: null },
  ...{ isMiseShim: false, miseTool: null, npmPrefix: null, currentNpmGlobalPrefix: null, npmPackage: null },
  ...{ npmPrefixWritable: false, npmBinaryPath: null, brewFormula: null, extras: {}, inUse: false },
  ...{ inUseReason: null, inUseUnknown: false, probeError: "the probe did not report this target" },
});

type PlanEnv = { specs: TargetSpec[]; opts: PlanOptions; rexExec: RexExec; deps: RunnerDeps };

async function planHost(fleetHost: FleetHost, env: PlanEnv, emit: (e: UpdateEvent) => void): Promise<HostPlan> {
  const { specs, opts, deps } = env;
  const { label: hostLabel, selector, hostId, endpoint, isLocal } = fleetHost;
  const base = { hostLabel, selector, hostId, endpoint, isLocal };
  const skipAll = (reason: SkipReason, note: string) =>
    orderTargets(specs.map((s) => hostSkippedPlan(s, reason, note)));
  const probeFailed = (error: string): HostPlan => {
    const targets = skipAll("probe_error", `host probe failed: ${error}`);
    return { ...base, status: "probe_failed", error, targets };
  };
  if (!fleetHost.reachable || fleetHost.conflictError) {
    const why = fleetHost.conflictError ?? fleetHost.unreachableReason ?? "host unreachable";
    const targets = skipAll("host_unreachable", "host unreachable");
    return { ...base, status: "unreachable", error: shortError(why) || "host unreachable", targets };
  }
  if (!isLocal && !hostId) return probeFailed("host identity not verified (no Rex host ID)");
  emit({ type: "probe_start", hostId: hostKey(base), hostLabel });
  let runner: HostRunner | null = null;
  let host: HostPlan;
  try {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TARGET_TIMEOUT_MS;
    runner = (deps.createRunner ?? defaultCreateRunner)(fleetHost, env.rexExec, { timeoutMs });
    const inv = await runner.probeHost(specs, opts.signal);
    if (inv.probeError !== undefined) host = probeFailed(shortError(inv.probeError) || "host probe failed");
    else if (!isLocal && inv.hostId && inv.hostId !== hostId) host = probeFailed("host identity mismatch");
    else {
      const targets = classifyTargets(specs, inv, opts.force);
      host = { ...base, hostId: hostId ?? (isLocal ? inv.hostId : null), status: "ok", error: null, targets };
    }
  } catch (err) {
    host = probeFailed(errorText(err));
  }
  const leftovers = runnerWarnings(runner);
  return leftovers.length ? { ...host, cleanupWarnings: uniqueWarnings(leftovers) } : host;
}

export async function planUpdates(opts: PlanOptions, deps: RunnerDeps = {}): Promise<UpdatePlan> {
  const emit = emitter(opts.onEvent);
  const rexExec = deps.rexExec ?? localRexExec();
  const configured = withWorkerNames(resolveConfiguredTargets(deps.config ?? loadConfig()));
  const selected = new Set(parseOnlyFilter(opts.only ?? [], configured));
  const specs = configured.filter((t) => selected.has(t.id));
  emit({ type: "discovery_start" });
  const filters = { ...(opts.localOnly ? { localOnly: true } : {}), ...(opts.hosts ? { hosts: opts.hosts } : {}) };
  const timeoutMs = Math.min(opts.timeoutMs ?? DEFAULT_TARGET_TIMEOUT_MS, 30_000);
  const signal = opts.signal ? { signal: opts.signal } : {};
  const discovery = await discoverFleet({ ...filters, timeoutMs, ...signal }, rexExec);
  emit({ type: "discovery_done", hosts: discovery.hosts, warnings: discovery.warnings });
  opts.signal?.throwIfAborted();
  const fleet = new Map<HostPlan, FleetHost>();
  const env = { specs, opts, rexExec, deps };
  const hosts = await Promise.all(
    discovery.hosts.map(async (fleetHost) => {
      const host = await planHost(fleetHost, env, emit);
      fleet.set(host, fleetHost);
      emit({ type: "probe_done", host });
      return host;
    }),
  );
  opts.signal?.throwIfAborted();
  const at = (deps.now ?? (() => new Date()))();
  const stamp = at
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const discoveryError = discovery.discoveryError ? redactSecrets(discovery.discoveryError) : null;
  const warnings = uniqueWarnings(discovery.warnings);
  const cleanupWarnings = uniqueWarnings(...hosts.map((h) => h.cleanupWarnings));
  const runId = `${stamp}-${randomBytes(3).toString("hex")}`;
  const plan: UpdatePlan = {
    runId,
    createdAt: at.toISOString(),
    dryRun: opts.dryRun ?? false,
    hosts,
    discoveryError,
    warnings,
    cleanupWarnings,
  };
  planContexts.set(plan, { specs, fleet });
  emit({ type: "plan_ready", plan });
  return plan;
}

export function summarizeReport(report: Pick<UpdateReport, "hosts">): UpdateSummary {
  const all = report.hosts.flatMap((h) => h.results);
  const count = (status: TargetResult["status"]) => all.filter((r) => r.status === status).length;
  const hostsReachable = report.hosts.filter((h) => h.status !== "unreachable").length;
  const [updated, alreadyLatest, skipped] = [count("updated"), count("already_latest"), count("skipped")];
  const [failed, restartPending] = [count("failed"), count("restart_pending")];
  return { hostsTotal: report.hosts.length, hostsReachable, updated, alreadyLatest, skipped, failed, restartPending };
}

type RunLike = {
  hosts: Array<{ status: HostStatus; targets?: Array<{ status: string }>; results?: Array<{ status: string }> }>;
  discoveryError?: string | null | undefined;
  cleanupWarnings?: string[] | undefined;
};
export function planOrReportFailed(run: RunLike): boolean {
  if (run.discoveryError || (run.cleanupWarnings?.length ?? 0) > 0) return true;
  const failed = (h: RunLike["hosts"][number]) =>
    [...(h.targets ?? []), ...(h.results ?? [])].some((t) => t.status === "failed");
  return run.hosts.some((h) => hostFailed(h.status) || failed(h));
}

type Finish = { plan: UpdatePlan; startedAt: Date; now: () => Date; dryRun: boolean; signal?: AbortSignal | undefined };

function isSigterm(signal: AbortSignal | undefined): boolean {
  const reason = signal?.reason as { signal?: unknown; code?: unknown; message?: unknown } | string | undefined;
  if (typeof reason !== "object") return reason === "SIGTERM";
  return reason.signal === "SIGTERM" || reason.code === "SIGTERM" || /\bSIGTERM\b/.test(String(reason.message));
}

function finishReport(f: Finish, hosts: HostReport[], logDir: string | null = null): ExecutedUpdateReport {
  const { plan, signal } = f;
  const cleanupWarnings = uniqueWarnings(plan.cleanupWarnings, ...hosts.map((h) => h.cleanupWarnings));
  const warnings = uniqueWarnings(plan.warnings);
  const run = { hosts, discoveryError: plan.discoveryError ?? null, warnings, cleanupWarnings };
  const exitCode = signal?.aborted ? (isSigterm(signal) ? 143 : 130) : planOrReportFailed(run) ? 1 : 0;
  const times = { startedAt: f.startedAt.toISOString(), finishedAt: f.now().toISOString() };
  const report: UpdateReport = { runId: plan.runId, ...times, dryRun: f.dryRun, exitCode, ...run };
  return { ...report, logDir, summary: summarizeReport(report) };
}

function hostReportFrom(host: HostPlan, results: TargetResult[], error = host.error, extra: string[] = []): HostReport {
  const warnings = uniqueWarnings(host.cleanupWarnings, extra);
  const { hostLabel, hostId, endpoint, isLocal, status } = host;
  const cleanup = warnings.length ? { cleanupWarnings: warnings } : {};
  return { hostLabel, hostId, endpoint, isLocal, status, error, results, ...cleanup };
}

type Ctx = pipe.PipelineContext & { emit: (event: UpdateEvent) => void };

async function runTarget(run: pipe.HostRun, target: TargetPlan, ctx: Ctx): Promise<TargetResult> {
  if (target.status !== "planned") return planToResult(target);
  if (run.runner === null) return outcome(target, "failed", "probe_error", run.blocked ?? "no runner for this host");
  if (ctx.opts.signal?.aborted) return outcome(target, "skipped", null, "cancelled before it ran");
  const { targetId, label, method } = target;
  ctx.emit({ type: "target_start", hostId: hostKey(run.host), hostLabel: run.host.hostLabel, targetId, label, method });
  const clock = new pipe.TargetClock(ctx.timeoutMs, ctx.opts.signal);
  let result: TargetResult;
  try {
    result = await pipe.executeTargetPipeline({ run, target, ctx, clock, spec: pipe.specFor(run, target) });
  } catch (err) {
    const note = ctx.opts.signal?.aborted ? "cancelled" : clock.expired() ? pipe.TIMED_OUT : errorText(err);
    result = outcome(target, "failed", null, note);
  } finally {
    clock.dispose();
  }
  return { ...result, note: result.note === null ? null : redactSecrets(result.note) };
}

async function runTargets(run: pipe.HostRun, targets: TargetPlan[], ctx: Ctx): Promise<TargetResult[]> {
  const results: TargetResult[] = [];
  const [hostId, hostLabel] = [hostKey(run.host), run.host.hostLabel];
  for (const target of targets) {
    let result = await runTarget(run, target, ctx).catch((err) => outcome(target, "failed", null, errorText(err)));
    if (result.status === "failed" && result.logPath === null && target.status !== "skipped") {
      const logPath = pipe.logPathFor(ctx.logDir, hostId, result.targetId);
      const before = result.beforeVersion === null ? "unknown" : redactSecrets(result.beforeVersion);
      const reason = redactSecrets(result.note ?? result.reason ?? "unknown error");
      writeLog(logPath, [
        ...[`host: ${redactHostText(hostLabel)}`, `target: ${result.targetId}`, `method: ${result.method}`],
        ...["status: failed", `reason: ${reason}`, `before version: ${before}`, `logged: ${ctx.now().toISOString()}`],
      ]);
      result = { ...result, logPath };
    }
    ctx.emit({ type: "target_done", hostId, hostLabel, result });
    results.push(result);
  }
  return results;
}

function logFailedHosts(plan: UpdatePlan, logDir: string): Map<HostPlan, { error: string; logPath: string }> {
  const failed = new Map<HostPlan, { error: string; logPath: string }>();
  for (const host of plan.hosts.filter((h) => hostFailed(h.status))) {
    const logPath = join(logDir, `${logSlug(hostKey(host))}-probe.log`);
    const why = host.error ?? (host.status === "unreachable" ? "host unreachable" : "host probe failed");
    const error = redactSecrets(why);
    const endpoint = `endpoint: ${redactEndpoint(host.endpoint) ?? "none"}`;
    writeLog(logPath, [
      `host: ${redactHostText(host.hostLabel)}`,
      `status: ${host.status}`,
      endpoint,
      `error: ${error}`,
    ]);
    failed.set(host, { error: `${shortError(error) || host.status} (log: ${logPath})`, logPath });
  }
  return failed;
}

function hostRuns(plan: UpdatePlan, deps: RunnerDeps, timeoutMs: number): pipe.HostRun[] {
  const context = planContexts.get(plan);
  const configured = withWorkerNames(context?.specs ?? resolveConfiguredTargets(deps.config ?? loadConfig()));
  const specs = new Map(configured.map((s) => [s.id, s]));
  const rexExec = deps.rexExec ?? localRexExec();
  const create = deps.createRunner ?? defaultCreateRunner;
  return plan.hosts.map((host) => {
    const active = !hostFailed(host.status) && host.targets.some((t) => t.status === "planned");
    const unverified = active && !host.isLocal && !host.hostId;
    const blocked = unverified ? "host identity not verified (no Rex host ID); nothing was run" : null;
    const { hostLabel: label, isLocal, selector, hostId, endpoint } = host;
    const base = { id: hostKey(host), label, aliases: [label], isLocal, selector, endpoint };
    const fleetHost = {
      ...(context?.fleet.get(host) ?? { ...base, reachable: true, unreachableReason: null }),
      hostId,
    };
    const runner = active && !blocked ? create(fleetHost, rexExec, { timeoutMs }) : null;
    return { host, runner, specs, blocked, cleanupWarnings: [] };
  });
}

export async function executeUpdates(
  plan: UpdatePlan,
  opts: ExecuteOptions,
  deps: RunnerDeps = {},
): Promise<ExecutedUpdateReport> {
  if (opts.forceRexRestart && !opts.yes) throw new UpdateError("--force-rex-restart requires --yes", 2);
  const now = deps.now ?? (() => new Date());
  const emit = emitter(opts.onEvent);
  const f: Finish = { plan, startedAt: now(), now, dryRun: Boolean(opts.dryRun), signal: opts.signal };
  const asPlanned = (h: HostPlan) =>
    hostReportFrom(
      h,
      h.targets.map((t) => planToResult(t)),
    );
  if (opts.dryRun) return finishReport(f, plan.hosts.map(asPlanned));
  const anyPlanned = plan.hosts.some((h) => h.targets.some((t) => t.status === "planned"));
  if (!opts.yes && anyPlanned && !(await deps.confirmPlan?.(plan))) {
    const declined = (t: TargetPlan) =>
      t.status === "planned" ? outcome(t, "skipped", "user_declined", "not confirmed") : planToResult(t);
    return finishReport(
      f,
      plan.hosts.map((h) => hostReportFrom(h, h.targets.map(declined))),
    );
  }
  opts.signal?.throwIfAborted();
  if (!anyPlanned && !planOrReportFailed({ hosts: plan.hosts })) {
    const hosts = plan.hosts.map(asPlanned);
    for (const host of hosts) emit({ type: "host_done", host });
    return finishReport(f, hosts);
  }
  const logDir = join(deps.stateDir ?? stateRoot(), "updates", logSlug(plan.runId));
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  chmodSync(logDir, 0o700);
  const failedHosts = logFailedHosts(plan, logDir);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TARGET_TIMEOUT_MS;
  const runs = hostRuns(plan, deps, timeoutMs);
  const remoteRuns = runs.filter((r) => !r.host.isLocal);
  const warningsOf = (run: pipe.HostRun) =>
    uniqueWarnings(run.runner?.unresolvedCleanupWarnings ? runnerWarnings(run.runner) : run.cleanupWarnings);
  const pendingRemoteCleanup = () =>
    uniqueWarnings(...remoteRuns.flatMap((r) => [r.host.cleanupWarnings, warningsOf(r)]));
  const prompts = { tail: Promise.resolve() as Promise<unknown> };
  const ctx: Ctx = { opts, timeoutMs, emit, logDir, now, prompts, deps, pendingRemoteCleanup };
  const reports = new Map<HostPlan, HostReport>();
  const settle = (run: pipe.HostRun, rex: boolean | null) =>
    runTargets(
      run,
      run.host.targets.filter((t) => rex === null || (t.kind === "rex-server") === rex),
      ctx,
    );
  const finishHost = (run: pipe.HostRun, results: TargetResult[]): void => {
    const failed = failedHosts.get(run.host);
    const final = failed ? results.map((r) => ({ ...r, logPath: r.logPath ?? failed.logPath })) : results;
    const report = hostReportFrom(run.host, final, failed ? failed.error : run.host.error, warningsOf(run));
    reports.set(run.host, report);
    emit({ type: "host_done", host: report });
  };
  const remoteDone = Promise.all(remoteRuns.map(async (run) => finishHost(run, await settle(run, null))));
  const localRun = async (run: pipe.HostRun) => {
    const cli = await settle(run, false);
    await remoteDone;
    finishHost(run, [...cli, ...(await settle(run, true))]);
  };
  await Promise.all([remoteDone, ...runs.filter((r) => r.host.isLocal).map(localRun)]);
  return finishReport(
    f,
    plan.hosts.map((h) => reports.get(h) ?? asPlanned(h)),
    logDir,
  );
}
