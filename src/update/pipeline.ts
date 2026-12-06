// One pipeline for every planned target: recheck right before running, run the update, verify the
// new version, and (for Rex Server) gate on active sessions and restart. Logs are redacted and 0600.
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classifyCliInstall, classifyRexServerInstall } from "./adapters.ts";
import type { RexRestartResult } from "./rex-restart.ts";
import type { HostRunner } from "./runners.ts";
import {
  type CliProbeInfo,
  compareUpdateVersions,
  type ExecAction,
  type ExecResult,
  formatDisplayCommand,
  type HostPlan,
  logSlug,
  type RexServerProbeInfo,
  redactHostText,
  redactSecrets,
  type SkipReason,
  type TargetPlan,
  type TargetResult,
  type TargetSpec,
} from "./types.ts";

export interface RexRestartConfirmRequest {
  hostLabel: string;
  hostId: string;
  activeSessions: number | null;
  sessionStateUnknown: boolean;
  currentVersion: string | null;
}
export type ProcessInfo = { pid: number; ppid: number; comm: string };
export interface PipelineContext {
  opts: { force?: boolean; yes?: boolean; forceRexRestart?: boolean; signal?: AbortSignal };
  timeoutMs: number;
  logDir: string;
  now: () => Date;
  prompts: { tail: Promise<unknown> };
  deps: {
    env?: NodeJS.ProcessEnv;
    confirmRexRestart?: (req: RexRestartConfirmRequest) => Promise<boolean>;
    processAncestry?: () => ProcessInfo[] | null;
  };
  pendingRemoteCleanup: () => string[];
}
export interface HostRun {
  host: HostPlan;
  runner: HostRunner | null;
  specs: Map<string, TargetSpec>;
  blocked: string | null;
  cleanupWarnings: string[];
}

export const TIMED_OUT = "timed out";
const UNVERIFIED = `${TIMED_OUT} before the new version could be verified`;

export function hostKey(host: Pick<HostPlan, "hostId" | "isLocal" | "selector" | "hostLabel">): string {
  return host.isLocal ? "local" : (host.hostId ?? host.selector ?? host.hostLabel);
}

export function shortError(text: string): string {
  const line =
    redactSecrets(text)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

export const errorText = (err: unknown): string =>
  shortError(err instanceof Error ? err.message : String(err)) || "unknown error";

export function planToResult(t: TargetPlan, overrides: Partial<TargetResult> = {}): TargetResult {
  const { targetId, label, status, reason, method, note, diskVersion, currentVersion: beforeVersion } = t;
  const displayCommand = t.action ? formatDisplayCommand(t.action) : t.displayCommand;
  const empty = { afterVersion: null, exitCode: null, durationMs: null, logPath: null };
  return {
    targetId,
    label,
    status,
    reason,
    method,
    note,
    beforeVersion,
    diskVersion,
    displayCommand,
    ...empty,
    ...overrides,
  };
}

export function outcome(
  t: TargetPlan,
  status: TargetResult["status"],
  reason: SkipReason | null,
  note: string | null,
  extra: Partial<TargetResult> = {},
): TargetResult {
  return planToResult(t, { ...extra, status, reason, note });
}

export function writeLog(path: string, lines: string[]): void {
  writeFileSync(path, `${lines.join("\n")}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export const logPathFor = (logDir: string, host: string, name: string): string =>
  join(logDir, `${logSlug(host)}-${logSlug(name)}.log`);

function execFailure(r: ExecResult, timeoutMs: number): string | null {
  if (r.aborted) return "cancelled";
  if (r.timedOut) return `timed out after ${Math.round(timeoutMs / 1000)}s`;
  if (r.transportError) return `transport error: ${shortError(r.transportError)}`;
  if (r.exitCode === 0) return null;
  const detail = shortError(r.stderr) || shortError(r.stdout);
  return `exit ${r.exitCode ?? "unknown"}${detail ? `: ${detail}` : ""}`;
}

export class TargetClock {
  private deadline: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly expiry = new AbortController();
  readonly signal: AbortSignal;
  constructor(timeoutMs: number, userSignal: AbortSignal | undefined) {
    this.deadline = Date.now() + timeoutMs;
    this.signal = userSignal ? AbortSignal.any([userSignal, this.expiry.signal]) : this.expiry.signal;
    this.arm();
  }
  private arm(): void {
    this.dispose();
    if (this.expiry.signal.aborted) return;
    this.timer = setTimeout(() => this.expiry.abort("deadline"), Math.max(0, this.deadline - Date.now()));
    this.timer.unref?.();
  }
  remaining = (): number => Math.max(1, this.deadline - Date.now());
  expired = (): boolean => this.expiry.signal.aborted || Date.now() >= this.deadline;
  async excluding<T>(fn: () => Promise<T>): Promise<T> {
    const started = Date.now();
    this.dispose();
    try {
      return await fn();
    } finally {
      this.deadline += Date.now() - started;
      this.arm();
    }
  }
  dispose(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}

export function specFor(run: HostRun, target: TargetPlan): TargetSpec {
  const spec = run.specs.get(target.targetId);
  if (!spec) {
    const { targetId: id, kind, label, customWrapper } = target;
    const command = kind === "rex-server" ? "rex" : id;
    return { id, kind, cli: null, label, command, aliases: [...target.aliases], customWrapper };
  }
  const aliases = [...new Set([...spec.aliases, ...target.aliases])];
  const members = (target.mergedTargetIds ?? []).filter((id) => id !== spec.id);
  if (members.length === 0) return { ...spec, aliases };
  const workerNames = new Set(spec.workerNames ?? [spec.id, ...spec.aliases]);
  const providers = new Set(spec.providers ?? []);
  for (const id of members) {
    const m = run.specs.get(id);
    for (const n of m ? (m.workerNames ?? [m.id, ...m.aliases]) : [id]) workerNames.add(n);
    for (const p of [...(m?.providers ?? []), ...(m && !m.customWrapper && m.cli ? [m.cli] : [])]) providers.add(p);
  }
  return { ...spec, aliases, workerNames: [...workerNames], providers: [...providers] };
}

function actionIdentity(action: ExecAction | null): string {
  if (action?.kind !== "argv") return JSON.stringify(action);
  const env = Object.entries(action.env ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(["argv", action.file, action.args, env, action.cwd ?? null]);
}

export function defaultProcessAncestry(): ProcessInfo[] | null {
  const chain: ProcessInfo[] = [];
  const env = { ...process.env, LC_ALL: "C" };
  for (let pid = process.pid, i = 0; i < 256; i++) {
    if (pid <= 1) return chain;
    const r = spawnSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8", timeout: 5000, env });
    const m = r.status === 0 ? /^\s*(\d+)\s+(.+?)\s*$/.exec(r.stdout.split("\n")[0] ?? "") : null;
    if (!m || Number(m[1]) === pid) return null;
    chain.push({ pid, ppid: Number(m[1]), comm: m[2]! });
    pid = Number(m[1]);
  }
  return null;
}

function coordinatorUnderLocalRex(ctx: PipelineContext, serverPid: number | null): string | null {
  const env = ctx.deps.env ?? process.env;
  const inside = "coordinator is running inside this Rex server";
  if (env.REX_SESSION?.trim() || env.REX_BLOCK?.trim()) return inside;
  let chain: ProcessInfo[] | null = null;
  try {
    chain = (ctx.deps.processAncestry ?? defaultProcessAncestry)();
  } catch {
    chain = null;
  }
  if (chain === null) return "could not verify that the coordinator runs outside this Rex server";
  const isRex = (c: string) =>
    /^rex(?:[ -]server)?$/i.test(c.split("/").pop() ?? c) || /\/Rex(?: Server)?\.app\//.test(c);
  const isServer = (p: ProcessInfo) => serverPid !== null && (p.pid === serverPid || p.ppid === serverPid);
  return chain.some((p) => isServer(p) || isRex(p.comm)) ? inside : null;
}

type Pipeline = { run: HostRun; target: TargetPlan; ctx: PipelineContext; clock: TargetClock; spec: TargetSpec };
type Ran = { before: string; base: Partial<TargetResult>; logPath: string; action: ExecAction };

async function gateRexSessions(p: Pipeline, pre: RexServerProbeInfo, running: string, disk: string) {
  const { run, target, ctx, clock } = p;
  const forced = Boolean(ctx.opts.yes && ctx.opts.forceRexRestart);
  const sessions = await run.runner!.queryActiveRexSessions([], clock.signal);
  ctx.opts.signal?.throwIfAborted();
  const unknown = sessions.unknown || sessions.count === null || pre.sessionStateUnknown;
  const count = sessions.unknown ? null : sessions.count;
  if ((!unknown && count === 0) || forced) return forced;
  const busy = unknown ? "could not check Rex sessions" : `${count} active Rex session${count === 1 ? "" : "s"}`;
  const notTouched = (reason: SkipReason, note: string, why: string): TargetResult =>
    disk === running
      ? outcome(target, "skipped", reason, note, { beforeVersion: running, diskVersion: disk })
      : outcome(
          target,
          "restart_pending",
          reason,
          `disk already at ${disk}, running ${running}; restart skipped (${why})`,
          {
            ...{ beforeVersion: running, afterVersion: disk, diskVersion: disk },
          },
        );
  if (ctx.opts.yes) {
    return notTouched(
      "active_sessions",
      `${busy}; not updated (use --force-rex-restart to update anyway)`,
      "active sessions",
    );
  }
  const confirm = ctx.deps.confirmRexRestart;
  const { hostLabel } = run.host;
  const req = {
    hostLabel,
    hostId: hostKey(run.host),
    activeSessions: count,
    sessionStateUnknown: unknown,
    currentVersion: running,
  };
  const ask = () => {
    const next = ctx.prompts.tail.then(() => confirm!(req));
    ctx.prompts.tail = next.catch(() => false);
    return next;
  };
  const ok = confirm ? await clock.excluding(ask) : false;
  ctx.opts.signal?.throwIfAborted();
  return ok || notTouched("user_declined", `${busy}; restart not confirmed`, "active sessions, not confirmed");
}

async function restartRex(
  p: Pipeline,
  pre: RexServerProbeInfo,
  disk: string,
  force: boolean,
): Promise<RexRestartResult> {
  const { run, clock } = p;
  try {
    const service = { serviceManager: pre.serviceManager, serviceVerified: pre.serviceVerified };
    const identity = { expectedHostId: run.host.hostId ?? pre.hostId, previousInstanceId: pre.instanceId };
    const timing = { timeoutMs: clock.remaining(), signal: clock.signal };
    return await run.runner!.restartRexServer({
      ...service,
      ...identity,
      ...timing,
      expectedVersion: disk,
      forceActiveSessions: force,
    });
  } catch (err) {
    return { status: "failed", note: errorText(err), instanceId: null, rexVersion: null };
  }
}

async function finishRex(p: Pipeline, pre: RexServerProbeInfo, ran: Ran, force: boolean): Promise<TargetResult> {
  const { run, target, ctx, clock, spec } = p;
  const { action, before: running, base, logPath } = ran;
  const fail = (note: string, extra: Partial<TargetResult>) => outcome(target, "failed", null, note, extra);
  const stableLinkPath = action.kind === "rex-archive" ? null : (pre.stableLinkPath ?? null);
  const binaryPath =
    action.kind === "rex-archive" ? action.destPath : (stableLinkPath ?? pre.pathBinaryPath ?? pre.runningBinaryPath);
  const timeoutMs = Math.min(clock.remaining(), 30_000);
  const disk = await run.runner!.readTargetVersion(spec, {
    binaryPath,
    stableLinkPath,
    timeoutMs,
    signal: clock.signal,
  });
  appendFileSync(logPath, `disk version after: ${disk === null ? "unknown" : redactSecrets(disk)}\n`);
  if (disk === null) {
    return fail(clock.expired() ? UNVERIFIED : "could not verify version after update", { ...base, diskVersion: null });
  }
  const onDisk = { ...base, diskVersion: disk, afterVersion: running };
  if (disk === running) return outcome(target, "already_latest", null, null, onDisk);
  const pending = (note: string, reason: SkipReason | null = null) =>
    outcome(target, "restart_pending", reason, note, onDisk);
  if (force && run.host.isLocal) {
    const status = await run
      .runner!.queryRexStatus(clock.signal, Math.min(clock.remaining(), 15_000))
      .catch(() => null);
    const inside = coordinatorUnderLocalRex(ctx, status?.pid ?? null);
    if (inside !== null) {
      appendFileSync(logPath, `restart: deferred (${inside})\n`);
      return pending(`updated on disk (${disk}); restart deferred (${inside})`);
    }
  }
  if (clock.expired()) return fail(`updated on disk (${disk}); ${TIMED_OUT} before the restart`, onDisk);
  const restart = await restartRex(p, pre, disk, force);
  appendFileSync(logPath, `restart: ${restart.status}${restart.note ? ` (${redactSecrets(restart.note)})` : ""}\n`);
  const why = shortError(restart.note ?? "");
  if (restart.status === "restarted") {
    const after = restart.rexVersion ?? disk;
    return outcome(target, "updated", null, `${running} -> ${after}`, { ...onDisk, afterVersion: after });
  }
  if (restart.status === "skipped_active_sessions") {
    return pending(`updated on disk (${disk}); restart skipped (session opened)`, "active_sessions");
  }
  if (restart.status === "restart_pending")
    return pending(`updated on disk (${disk}); restart pending${why ? ` (${why})` : ""}`);
  return fail(`updated on disk (${disk}); restart failed: ${why || "unknown error"}`, onDisk);
}

async function recheck(
  p: Pipeline,
  pre: CliProbeInfo | RexServerProbeInfo,
): Promise<TargetResult | (Ran & { force: boolean })> {
  const { target, ctx, spec } = p;
  const isRex = target.kind === "rex-server";
  if ("runningVersion" in pre !== isRex)
    return outcome(target, "failed", "probe_error", "recheck returned the wrong target info");
  const now =
    "runningVersion" in pre
      ? classifyRexServerInstall(pre)
      : classifyCliInstall(spec, pre, ctx.opts.force ? { force: true } : {});
  if (now.status !== "planned") {
    return outcome(target, now.status, now.reason, now.note, {
      beforeVersion: now.currentVersion,
      diskVersion: now.diskVersion,
    });
  }
  if (
    now.method !== target.method ||
    actionIdentity(now.action) !== actionIdentity(target.action) ||
    now.action === null
  ) {
    const note = `install changed since planning (${target.method} -> ${now.method}); run update again`;
    return outcome(target, "skipped", "unknown_install_method", note);
  }
  const before = now.currentVersion;
  if (before === null || (isRex && now.diskVersion === null)) {
    const what = isRex ? `the ${before === null ? "running" : "installed"} Rex Server version` : "the current version";
    const extra = { beforeVersion: before, diskVersion: now.diskVersion };
    return outcome(target, "failed", null, `could not read ${what} before updating; not updated`, extra);
  }
  const gate = "runningVersion" in pre ? await gateRexSessions(p, pre, before, now.diskVersion!) : false;
  if (typeof gate !== "boolean") return gate;
  return { before, force: gate, action: now.action, base: {}, logPath: "" };
}

function writeExecLog(p: Pipeline, logPath: string, command: string, startedAt: Date, r: ExecResult): void {
  const { run, target } = p;
  writeLog(logPath, [
    ...[`host: ${redactHostText(run.host.hostLabel)}`, `target: ${target.targetId}`, `method: ${target.method}`],
    ...[`command: ${command}`, `started: ${startedAt.toISOString()}`, `exit code: ${r.exitCode ?? "none"}`],
    ...[`timed out: ${r.timedOut ? "yes" : "no"}`, `cancelled: ${r.aborted ? "yes" : "no"}`],
    ...(r.transportError ? [`transport error: ${redactSecrets(r.transportError)}`] : []),
    ...[`duration: ${r.durationMs}ms`, "--- stdout ---", redactSecrets(r.stdout)],
    ...["--- stderr ---", redactSecrets(r.stderr)],
  ]);
}

export async function executeTargetPipeline(p: Pipeline): Promise<TargetResult> {
  const { run, target, ctx, clock, spec } = p;
  const runner = run.runner!;
  const late = () => clock.expired() && !ctx.opts.signal?.aborted;
  const isRex = target.kind === "rex-server";
  if (isRex && run.host.isLocal && ctx.pendingRemoteCleanup().length) {
    const note = "not updated: temporary sessions on other hosts may still be open (see cleanup warnings)";
    return outcome(target, "skipped", null, note);
  }
  const pre = await runner.preflightTarget(spec, clock.signal);
  if (late()) return outcome(target, "failed", null, TIMED_OUT);
  ctx.opts.signal?.throwIfAborted();
  const checked = await recheck(p, pre);
  if ("status" in checked) return checked;
  const { before, action, force } = checked;
  const command = formatDisplayCommand(action);
  const logPath = logPathFor(ctx.logDir, hostKey(run.host), target.targetId);
  const startedAt = ctx.now();
  const r = await runner.execAction(action, {
    timeoutMs: clock.remaining(),
    ...(ctx.opts.signal ? { signal: ctx.opts.signal } : {}),
  });
  if (r.cleanupWarning) run.cleanupWarnings.push(redactSecrets(r.cleanupWarning));
  writeExecLog(p, logPath, command, startedAt, r);
  const base = {
    beforeVersion: before,
    displayCommand: command,
    exitCode: r.exitCode,
    durationMs: r.durationMs,
    logPath,
  };
  const fail = (note: string, extra: Partial<TargetResult> = base) => outcome(target, "failed", null, note, extra);
  const failure = execFailure(r, ctx.timeoutMs);
  if (failure) return fail(failure);
  if (late()) {
    appendFileSync(logPath, `${isRex ? "disk " : ""}version after: not read (timed out)\n`);
    return fail(UNVERIFIED);
  }
  if ("runningVersion" in pre) return finishRex(p, pre, { before, base, logPath, action }, force);
  const miseTool = target.method === "mise" ? pre.miseTool : null;
  const timeoutMs = Math.min(clock.remaining(), 30_000);
  const after = await runner.readTargetVersion(spec, {
    miseTool,
    binaryPath: pre.resolvedPath,
    timeoutMs,
    signal: clock.signal,
  });
  appendFileSync(logPath, `version after: ${after === null ? "unknown" : redactSecrets(after)}\n`);
  if (after === null && late()) return fail(UNVERIFIED);
  const result = compareUpdateVersions(before, after);
  if (result === "unverified") return fail("could not verify version after update", { ...base, afterVersion: after });
  return outcome(target, result, null, result === "updated" ? `${before} -> ${after}` : null, {
    ...base,
    afterVersion: after,
  });
}
