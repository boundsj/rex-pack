// Host runners for `rex-pack update`: the shared base (probe decoding, version reads, restart protocol)
// and the local runner, which runs supervised children on this machine.
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { nonTerminal } from "../jobs.ts";
import { Store } from "../store.ts";
import { isShimPath, resolveNonShimCommand, runSupervised } from "../sys/process.ts";
import { parseVersion } from "./adapters.ts";
import {
  firstLine,
  parseStatus,
  type RestartDeps,
  type RestartOptions,
  type RexRestartResult,
  type RexStatusInfo,
  restartRexServer,
  STATUS_ARGS,
} from "./rex-restart.ts";
import {
  ARCHIVE_SCRIPT,
  extractFramedJson,
  NONINTERACTIVE_ENV,
  newNonce,
  OUTPUT_TAIL_BYTES,
  probeArgs,
  VERSION_READ_SCRIPT,
} from "./scripts.ts";
import {
  type CliProbeInfo,
  CliProbeSchema,
  type ExecAction,
  type ExecOpts,
  type ExecResult,
  type HostInventory,
  ProbeEnvelopeSchema,
  REX_SERVER_TARGET,
  type RexExec,
  RexProbeSchema,
  type RexServerProbeInfo,
  redactSecrets,
  rexReleaseManifestUrl,
  type TargetSpec,
} from "./types.ts";

export type { RestartOptions, RexRestartResult, RexStatusInfo };
export interface ActiveRexSessions {
  count: number | null;
  unknown: boolean;
  sessionIds: string[];
}
export interface ReadVersionOptions {
  miseTool?: string | null;
  binaryPath?: string | null;
  stableLinkPath?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
}
export interface HostRunner {
  probeHost(targets: TargetSpec[], signal?: AbortSignal): Promise<HostInventory>;
  preflightTarget(target: TargetSpec, signal?: AbortSignal): Promise<CliProbeInfo | RexServerProbeInfo>;
  execAction(action: ExecAction, opts: ExecOpts): Promise<ExecResult>;
  readTargetVersion(target: TargetSpec, opts?: ReadVersionOptions): Promise<string | null>;
  queryRexStatus(signal?: AbortSignal, timeoutMs?: number): Promise<RexStatusInfo | null>;
  queryActiveRexSessions(excludeSessionIds: string[], signal?: AbortSignal): Promise<ActiveRexSessions>;
  restartRexServer(opts: RestartOptions): Promise<RexRestartResult>;
  unresolvedCleanupWarnings?(): string[];
}

export type JobCheck = { state: string; pairs: Array<[provider: string, worker: string, count: number]> };
export type Command = { file: string; args: string[]; env: Record<string, string | null>; cwd: string | null };
const KEG_PATH = /\/Cellar\/[^/]+\/[^/]+\//;

export async function runCommand(
  file: string,
  args: string[],
  opts: ExecOpts & { env: NodeJS.ProcessEnv; cwd: string; cap?: number },
) {
  const started = Date.now();
  const output = { cap: opts.cap ?? OUTPUT_TAIL_BYTES, keep: opts.cap ? ("head" as const) : ("tail" as const) };
  const run = await runSupervised(file, args, {
    env: opts.env,
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    output,
  });
  const result: ExecResult = {
    exitCode: run.timedOut || run.aborted ? null : run.code,
    ...{
      stdout: run.stdout,
      stderr: run.stderr,
      timedOut: run.timedOut,
      aborted: run.aborted,
      durationMs: Date.now() - started,
    },
  };
  if (run.spawnError !== null) result.transportError = `could not run ${file}: ${String(run.spawnError)}`;
  return result;
}

function childEnv(base: NodeJS.ProcessEnv, changes: Record<string, string | null>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!k.startsWith("REX_PACK_") && v !== undefined) env[k] = v;
  return applyEnv(env, changes);
}

function applyEnv(env: NodeJS.ProcessEnv, changes: Record<string, string | null>): NodeJS.ProcessEnv {
  for (const [k, v] of Object.entries(changes)) {
    if (v === null) delete env[k];
    else env[k] = v;
  }
  return env;
}

export function localRexExec(opts: { bin?: string; env?: NodeJS.ProcessEnv } = {}): RexExec {
  const bin = opts.bin ?? "rex";
  return {
    async runRex(args, o = {}) {
      const base = opts.env ?? process.env;
      const resolved = resolveNonShimCommand(bin, base.PATH);
      if (resolved.path === null) {
        const why = resolved.shimOnly
          ? `${bin} on PATH is only a version-manager shim; not running it`
          : `${bin} CLI not found on PATH`;
        return {
          exitCode: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          aborted: false,
          durationMs: 0,
          transportError: why,
        };
      }
      const env = applyEnv({ ...base }, o.env ?? {});
      const r = await runCommand(resolved.path, args, {
        env,
        cwd: tmpdir(),
        timeoutMs: o.timeoutMs ?? 10_000,
        signal: o.signal,
        cap: 8 << 20,
      });
      if (!r.timedOut && !r.aborted && (r.exitCode === 126 || r.exitCode === 127))
        r.transportError ??= `could not run ${bin}`;
      return r;
    },
  };
}

export function localActiveJobs(dbPath: string): JobCheck {
  if (!existsSync(dbPath)) return { state: "absent", pairs: [] };
  try {
    const store = Store.readOnly(dbPath);
    try {
      const counts = new Map<string, JobCheck["pairs"][number]>();
      for (const job of store.list()) {
        if (!nonTerminal.some((s) => s === job.status)) continue;
        const pair = [job.provider ?? "", job.worker_name ?? ""] as const;
        const entry = counts.get(pair.join("\t")) ?? [...pair, 0];
        entry[2]++;
        counts.set(pair.join("\t"), entry);
      }
      return { state: "ok", pairs: [...counts.values()] };
    } finally {
      store.close();
    }
  } catch {
    return { state: "unreadable", pairs: [] };
  }
}

export function withWorkerNames<T extends TargetSpec>(targets: T[]): Array<T & { workerNames: string[] }> {
  const claimed = new Map(targets.flatMap((t) => t.aliases.map((a) => [a.toLowerCase(), t.id] as const)));
  return targets.map((t) => {
    if (t.workerNames) return { ...t, workerNames: [...t.workerNames] };
    const owner = claimed.get(t.id.toLowerCase());
    return { ...t, workerNames: [...(owner === undefined || owner === t.id ? [t.id] : []), ...t.aliases] };
  });
}

function jobCountFor(jobs: JobCheck, target: TargetSpec): number {
  const own = !target.customWrapper && target.cli ? [target.cli] : [];
  const providers = [...own, ...(target.providers ?? [])].map((p) => p.toLowerCase());
  const workers = (target.workerNames ?? [target.id, ...target.aliases]).map((n) => n.toLowerCase());
  return jobs.pairs.reduce(
    (sum, [p, w, n]) =>
      sum + ((p && providers.includes(p.toLowerCase())) || (w && workers.includes(w.toLowerCase())) ? n : 0),
    0,
  );
}

function emptyCli(probeError?: string): CliProbeInfo {
  return {
    ...CliProbeSchema.parse({}),
    ...(probeError === undefined ? {} : { probeError }),
    ...{ inUse: false, inUseReason: null, inUseUnknown: false },
  };
}

function emptyRex(
  os: RexServerProbeInfo["os"],
  arch: RexServerProbeInfo["arch"],
  probeError: string,
): RexServerProbeInfo {
  const { statusOk: _s, sessionCount: _c, pid: _p, ...rest } = RexProbeSchema.parse({});
  return { ...rest, probeError, os, arch, activeSessions: null, sessionStateUnknown: true };
}

function failedInventory(targets: TargetSpec[], hostLabel: string, error: string): HostInventory {
  const clis = Object.fromEntries(targets.filter((t) => t.kind === "cli").map((t) => [t.id, emptyCli(error)]));
  return {
    hostId: null,
    hostLabel,
    os: "unknown",
    arch: "unknown",
    clis,
    rexServer: emptyRex("unknown", "unknown", error),
    probeError: error,
  };
}

export function inventoryFromProbe(
  raw: unknown,
  targets: TargetSpec[],
  hostLabel: string,
  opts: { jobs?: JobCheck; ownSessions?: number } = {},
): HostInventory {
  const env = ProbeEnvelopeSchema.safeParse(raw);
  if (!env.success) return failedInventory(targets, hostLabel, "the host probe returned no readable result");
  const { os, arch, ps } = env.data;
  const jobs = opts.jobs ?? env.data.jobs;
  const clis: Record<string, CliProbeInfo> = {};
  for (const target of withWorkerNames(targets).filter((t) => t.kind === "cli")) {
    const parsed = CliProbeSchema.safeParse(env.data.clis[target.id]);
    if (!parsed.success || typeof env.data.clis[target.id] !== "object") {
      clis[target.id] = emptyCli("the probe did not report this target");
      continue;
    }
    const processes = ps.counts[target.id] ?? 0;
    const jobCount = jobCountFor(jobs, target);
    const reasons = [
      ...(processes > 0 ? [`${processes} running process${processes === 1 ? "" : "es"}`] : []),
      ...(jobCount > 0 ? [`${jobCount} active rex-pack job${jobCount === 1 ? "" : "s"}`] : []),
    ];
    clis[target.id] = {
      ...parsed.data,
      versionRaw: parsed.data.versionRaw === null ? null : redactSecrets(parsed.data.versionRaw),
      inUse: reasons.length > 0,
      inUseReason: reasons.length ? reasons.join(", ") : null,
      inUseUnknown: !ps.ok || jobs.state === "unreadable" || jobs.state === "no_sqlite",
    };
  }
  const rex = RexProbeSchema.safeParse(env.data.rex);
  if (!rex.success || typeof env.data.rex !== "object" || env.data.rex === null) {
    return { hostId: null, hostLabel, os, arch, clis, rexServer: emptyRex(os, arch, "not probed") };
  }
  const { statusOk, sessionCount, pid: _pid, ...r } = rex.data;
  const activeSessions = sessionCount === null ? null : Math.max(0, sessionCount - (opts.ownSessions ?? 0));
  const rexServer = { ...r, os, arch, activeSessions, sessionStateUnknown: !statusOk || sessionCount === null };
  return { hostId: r.hostId, hostLabel, os, arch, clis, rexServer };
}

const ManifestSchema = z.object({
  version: z.string().min(1),
  artifacts: z.array(
    z.object({
      os: z.string(),
      arch: z.string(),
      filename: z.string().optional(),
      sha256: z.string(),
      downloadUrl: z.string(),
    }),
  ),
});

export async function resolveRelease(url: string, os: string, arch: string, signal?: AbortSignal) {
  try {
    const timeout = AbortSignal.timeout(30_000);
    const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!res.ok) return `could not download the release manifest (HTTP ${res.status})`;
    const manifest = ManifestSchema.parse(await res.json());
    const arts = manifest.artifacts.filter((a) => a.os === os && a.arch === arch);
    const art = [".tar.gz", ".zip"]
      .map((ext) => arts.find((a) => (a.filename ?? a.downloadUrl).endsWith(ext)))
      .find(Boolean);
    if (!art) return `no ${os}-${arch} archive in the release manifest`;
    return { version: manifest.version, sha: art.sha256.toLowerCase(), url: art.downloadUrl };
  } catch (error) {
    return `could not read the release manifest: ${firstLine(String(error))}`;
  }
}

export function parseSessions(stdout: string): Array<{ id: string; label: string }> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  const list = Array.isArray(raw) ? raw : (raw as { sessions?: unknown } | null)?.sessions;
  if (!Array.isArray(list)) return null;
  const out: Array<{ id: string; label: string }> = [];
  for (const s of list as Array<Record<string, unknown> | null>) {
    const id = s?.session_id ?? s?.id;
    if (typeof id !== "string" || id === "") return null;
    out.push({ id, label: typeof s?.label === "string" ? s.label : "" });
  }
  return out;
}

const failed = (stderr: string, started: number): ExecResult => ({
  ...{ exitCode: 1, stdout: "", stderr, timedOut: false, aborted: false, durationMs: Date.now() - started },
});

export abstract class BaseRunner implements HostRunner {
  protected abstract readonly hostLabel: string;
  protected abstract readonly manifestUrl: (channel: string) => string;
  protected abstract rex(args: string[], opts: ExecOpts): Promise<ExecResult>;
  protected abstract spawnOnHost(cmd: Command, opts: ExecOpts): Promise<ExecResult>;
  abstract probeHost(targets: TargetSpec[], signal?: AbortSignal): Promise<HostInventory>;
  protected abstract restartDeps(): RestartDeps;

  async execAction(action: ExecAction, opts: ExecOpts): Promise<ExecResult> {
    if (action.kind === "argv") {
      return this.spawnOnHost(
        { file: action.file, args: [...action.args], env: { ...(action.env ?? {}) }, cwd: action.cwd ?? null },
        opts,
      );
    }
    const started = Date.now();
    const rel = await resolveRelease(this.manifestUrl(action.channel), action.os, action.arch, opts.signal);
    if (typeof rel === "string") return failed(`rex update: ${rel}`, started);
    const args = ["-c", ARCHIVE_SCRIPT, "rex-pack-update", rel.url, rel.sha, rel.version, action.destPath];
    return this.spawnOnHost({ file: "/bin/sh", args, env: {}, cwd: null }, opts);
  }

  protected decodeProbe(
    r: ExecResult,
    nonce: string,
    targets: TargetSpec[],
    opts: Parameters<typeof inventoryFromProbe>[3],
  ) {
    if (r.aborted) return failedInventory(targets, this.hostLabel, "cancelled");
    if (r.timedOut) return failedInventory(targets, this.hostLabel, "the host probe timed out");
    const raw = r.transportError || r.exitCode !== 0 ? null : extractFramedJson(r.stdout, nonce);
    if (raw !== null) return inventoryFromProbe(raw, targets, this.hostLabel, opts);
    const why =
      r.transportError ?? `exit ${r.exitCode ?? "unknown"}${firstLine(r.stderr) ? `: ${firstLine(r.stderr)}` : ""}`;
    return failedInventory(targets, this.hostLabel, `the host probe failed: ${redactSecrets(why)}`);
  }

  async preflightTarget(target: TargetSpec, signal?: AbortSignal): Promise<CliProbeInfo | RexServerProbeInfo> {
    const inv = await this.probeHost([target], signal);
    if (target.kind === "rex-server") return inv.rexServer;
    return inv.clis[target.id] ?? emptyCli(inv.probeError ?? "the probe did not report this target");
  }

  async readTargetVersion(target: TargetSpec, opts: ReadVersionOptions = {}): Promise<string | null> {
    const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
    const left = (): number => deadline - Date.now();
    const env = { MUSE_LAUNCHER_INSTALL: null, MUSE_NO_AUTO_UPDATE: "1", MUSE_LOGIN: "0" };
    const exec = async (file: string, args: string[]) =>
      left() <= 0 || opts.signal?.aborted
        ? null
        : this.execAction({ kind: "argv", file, args, env }, { timeoutMs: Math.max(1, left()), signal: opts.signal });
    const ok = (r: ExecResult | null): r is ExecResult => r?.exitCode === 0 && !r.transportError && left() > 0;
    const read = async (t: string, file: string, args: string[]) => {
      const r = await exec("/bin/sh", ["-c", VERSION_READ_SCRIPT, "rex-pack-version", file, ...args]);
      return ok(r) ? parseVersion(t, r.stdout) : null;
    };
    const shimLike = (p: string) => isShimPath(p) || p.endsWith("/mise");
    if (target.kind === "rex-server") {
      const path =
        opts.stableLinkPath ?? (opts.binaryPath && !KEG_PATH.test(opts.binaryPath) ? opts.binaryPath : "rex");
      return read(REX_SERVER_TARGET, path, ["version"]);
    }
    if (target.cli === null || target.customWrapper) return null;
    let exe = opts.binaryPath && !shimLike(opts.binaryPath) ? opts.binaryPath : null;
    if (opts.miseTool) {
      const which = await exec("mise", ["which", target.command.split("/").pop() ?? target.command]);
      const path = ok(which) ? (which.stdout.split(/\r?\n/)[0]?.trim() ?? "") : "";
      if (!path.startsWith("/") || shimLike(path)) return null;
      exe = path;
    }
    if (exe !== null) return read(target.cli, exe, ["--version"]);
    if (left() <= 0) return null;
    const info = await this.preflightTarget(target, opts.signal);
    return "versionRaw" in info && info.probeError === undefined && left() > 0
      ? parseVersion(target.cli, info.versionRaw)
      : null;
  }

  async queryRexStatus(signal?: AbortSignal, timeoutMs = 15_000): Promise<RexStatusInfo | null> {
    const r = await this.rex(STATUS_ARGS, { timeoutMs: Math.max(1, Math.min(timeoutMs, 15_000)), signal });
    return r.exitCode === 0 && !r.transportError ? parseStatus(r.stdout) : null;
  }

  async queryActiveRexSessions(excludeSessionIds: string[], signal?: AbortSignal): Promise<ActiveRexSessions> {
    const r = await this.rex(["ls", "--json"], { timeoutMs: 15_000, signal });
    const sessions = r.exitCode === 0 ? parseSessions(r.stdout) : null;
    if (sessions === null) return { count: null, unknown: true, sessionIds: [] };
    const ids = sessions.filter((s) => !excludeSessionIds.includes(s.id)).map((s) => s.id);
    return { count: ids.length, unknown: false, sessionIds: ids };
  }

  restartRexServer(opts: RestartOptions): Promise<RexRestartResult> {
    return restartRexServer(this.restartDeps(), opts);
  }
}

export interface LocalRunnerOptions {
  hostLabel?: string;
  env?: NodeJS.ProcessEnv;
  rex?: RexExec;
  jobsDbPath?: string;
  probeTimeoutMs?: number;
  manifestUrl?: (channel: string) => string;
  restart?: Partial<RestartDeps>;
}

export class LocalRunner extends BaseRunner {
  protected readonly hostLabel: string;
  protected readonly manifestUrl: (channel: string) => string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly rexExec: RexExec;

  private readonly opts: LocalRunnerOptions;

  constructor(opts: LocalRunnerOptions = {}) {
    super();
    this.opts = opts;
    this.hostLabel = opts.hostLabel ?? "local";
    this.env = opts.env ?? process.env;
    this.rexExec = opts.rex ?? localRexExec({ env: this.env });
    this.manifestUrl = opts.manifestUrl ?? rexReleaseManifestUrl;
  }

  protected rex(args: string[], opts: ExecOpts): Promise<ExecResult> {
    return this.rexExec.runRex(args, { ...opts, env: { REX_SERVER: null } });
  }

  protected spawnOnHost(cmd: Command, opts: ExecOpts): Promise<ExecResult> {
    const env = childEnv(this.env, { ...NONINTERACTIVE_ENV, REX_SERVER: null, ...cmd.env });
    return runCommand(cmd.file, cmd.args, { env, cwd: cmd.cwd ?? this.env.HOME ?? homedir(), ...opts });
  }

  private jobsDb(): string {
    const state = join(this.env.XDG_STATE_HOME || join(this.env.HOME || homedir(), ".local", "state"), "rex-pack");
    return this.opts.jobsDbPath ?? join(this.env.REX_PACK_STATE_DIR || state, "jobs.sqlite");
  }

  async probeHost(targets: TargetSpec[], signal?: AbortSignal): Promise<HostInventory> {
    const nonce = newNonce();
    const [file, ...args] = probeArgs(nonce, "l", targets);
    const r = await this.spawnOnHost(
      { file: file!, args, env: {}, cwd: null },
      { timeoutMs: this.opts.probeTimeoutMs ?? 120_000, signal },
    );
    return this.decodeProbe(r, nonce, targets, { jobs: localActiveJobs(this.jobsDb()) });
  }

  protected restartDeps(): RestartDeps {
    return {
      rex: (args, o) => this.rex(args, o),
      exec: (action, o) => this.execAction(action, o),
      verifyService: async (req) => {
        const nonce = newNonce();
        const [file, ...args] = probeArgs(nonce, "s", []);
        const r = await this.spawnOnHost(
          { file: file!, args, env: {}, cwd: null },
          { timeoutMs: Math.max(1, req.timeoutMs), signal: req.signal },
        );
        const rex = (
          r.exitCode === 0 ? (extractFramedJson(r.stdout, nonce) as { rex?: Record<string, unknown> } | null) : null
        )?.rex;
        if (rex?.statusOk !== true || rex.serviceVerified !== true) return false;
        if (rex.serviceManager !== req.serviceManager || rex.instanceId !== req.previousInstanceId) return false;
        return (
          (req.expectedHostId == null || rex.hostId === req.expectedHostId) && (req.pid == null || rex.pid === req.pid)
        );
      },
      ...this.opts.restart,
    };
  }
}
