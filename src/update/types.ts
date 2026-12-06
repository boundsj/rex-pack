// Shared contracts for `rex-pack update`: Zod-first probe, plan, and report schemas plus pure helpers.
import { createHash } from "node:crypto";
import { z } from "zod";
import { redactSecrets } from "../secrets.ts";

export { redactSecrets };

/** Control characters plus Trojan Source bidi overrides and isolates, written as ASCII escapes. */
export const UNSAFE_TEXT_RE = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu;
export const replaceUnsafeText = (text: string): string => text.replace(UNSAFE_TEXT_RE, "?");

export const REX_SERVER_TARGET = "rex-server" as const;
export const TARGET_STATUSES = [
  "planned",
  "skipped",
  "failed",
  "updated",
  "already_latest",
  "restart_pending",
] as const;
export const INSTALL_METHODS = [
  "native",
  "mise",
  "npm",
  "homebrew",
  "muse_launcher",
  "rex_app",
  "release_archive",
  "system_package",
  "custom_wrapper",
  "unknown",
] as const;
export const SKIP_REASONS = [
  "not_installed",
  "in_use",
  "custom_wrapper",
  "custom_update_override",
  "unknown_install_method",
  "requires_sudo",
  "managed_by_rex_app",
  "probe_error",
  "active_sessions",
  "user_declined",
  "host_unreachable",
] as const;
export const REX_SERVICE_MANAGERS = ["launchd", "systemd-user", "rex-app", "none", "unknown"] as const;
const OS_VALUES = ["darwin", "linux", "freebsd", "unknown"] as const;
const ARCH_VALUES = ["arm64", "amd64", "unknown"] as const;

export type TargetStatus = (typeof TARGET_STATUSES)[number];
export type InstallMethod = (typeof INSTALL_METHODS)[number];
export type SkipReason = (typeof SKIP_REASONS)[number];
export type RexServiceManager = (typeof REX_SERVICE_MANAGERS)[number];

export type ExecAction =
  | { kind: "argv"; file: string; args: string[]; env?: Record<string, string | null>; cwd?: string }
  | {
      kind: "rex-archive";
      channel: string;
      os: "darwin" | "linux";
      arch: "arm64" | "amd64";
      destPath: string;
      serviceManager: RexServiceManager;
    };

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  transportError?: string;
  durationMs: number;
  cleanupWarning?: string;
}

export type ExecOpts = { timeoutMs: number; signal?: AbortSignal | undefined };

export interface RexExec {
  runRex(
    args: string[],
    opts?: { timeoutMs?: number; signal?: AbortSignal | undefined; env?: Record<string, string | null> },
  ): Promise<ExecResult>;
}

export interface TargetSpec {
  id: string;
  kind: "cli" | "rex-server";
  cli: string | null;
  label: string;
  command: string;
  aliases: string[];
  customWrapper: boolean;
  workerNames?: string[];
  providers?: string[];
}

const nstr = z.preprocess((v) => (typeof v === "string" && v !== "" ? v : null), z.string().nullable());
const flag = z.preprocess((v) => v === true, z.boolean());
const pick = <T extends readonly [string, ...string[]]>(values: T, fallback: T[number]) =>
  z.enum(values).catch(fallback);

export const CliProbeSchema = z.object({
  installed: flag,
  resolvedPath: nstr,
  realPath: nstr,
  resolvedExecutable: nstr,
  versionRaw: nstr,
  isMiseShim: flag,
  miseTool: nstr,
  miseCwd: nstr.optional(),
  npmPrefix: nstr,
  currentNpmGlobalPrefix: nstr,
  npmPackage: nstr,
  npmPrefixWritable: flag,
  npmBinaryPath: nstr,
  brewFormula: nstr,
  extras: z.record(z.string(), z.string()).catch({}),
  customWrapper: flag.optional(),
});
export type CliProbeInfo = z.infer<typeof CliProbeSchema> & {
  probeError?: string;
  inUse: boolean;
  inUseReason: string | null;
  inUseUnknown: boolean;
};

export const RexProbeSchema = z.object({
  installed: flag,
  statusOk: flag,
  hostId: nstr,
  instanceId: nstr,
  pid: z.number().int().nullable().catch(null),
  runningVersion: nstr,
  diskVersion: nstr,
  runningBinaryPath: nstr,
  pathBinaryPath: nstr,
  stableLinkPath: nstr,
  channel: nstr,
  isRexAppManaged: flag,
  serviceManager: pick(REX_SERVICE_MANAGERS, "unknown"),
  serviceVerified: flag,
  brewFormula: nstr,
  isSystemPackage: flag,
  binaryWritable: flag,
  binaryMatchesRunning: flag,
  sessionCount: z.number().int().nullable().catch(null),
});
export type RexServerProbeInfo = Omit<z.infer<typeof RexProbeSchema>, "statusOk" | "sessionCount" | "pid"> & {
  probeError?: string;
  os: (typeof OS_VALUES)[number];
  arch: (typeof ARCH_VALUES)[number];
  activeSessions: number | null;
  sessionStateUnknown: boolean;
};
export const ProbeEnvelopeSchema = z.object({
  v: z.literal(1),
  os: pick(OS_VALUES, "unknown"),
  arch: pick(ARCH_VALUES, "unknown"),
  clis: z.record(z.string(), z.unknown()),
  ps: z.object({ ok: flag, counts: z.record(z.string(), z.number()).catch({}) }).catch({ ok: false, counts: {} }),
  jobs: z
    .object({ state: z.string(), pairs: z.array(z.tuple([z.string(), z.string(), z.number()])).catch([]) })
    .catch({ state: "unreadable", pairs: [] }),
  rex: z.unknown(),
});

export interface HostInventory {
  hostId: string | null;
  hostLabel: string;
  os: RexServerProbeInfo["os"];
  arch: RexServerProbeInfo["arch"];
  clis: Record<string, CliProbeInfo>;
  rexServer: RexServerProbeInfo;
  probeError?: string;
}

const text = z.string().nullable();
const warnings = z.array(z.string()).optional();
const HostStatusSchema = z.enum(["ok", "unreachable", "probe_failed"]);
export type HostStatus = z.infer<typeof HostStatusSchema>;

export const PublicTargetPlanSchema = z.object({
  targetId: z.string(),
  kind: z.enum(["cli", "rex-server"]),
  label: z.string(),
  aliases: z.array(z.string()),
  customWrapper: z.boolean(),
  status: z.enum(["planned", "skipped", "failed"]),
  method: z.enum(INSTALL_METHODS),
  reason: z.enum(SKIP_REASONS).nullable(),
  note: text,
  displayCommand: text,
  currentVersion: text,
  diskVersion: text,
  needsRestartConfirm: z.boolean(),
});
const hostFields = {
  hostLabel: z.string(),
  hostId: text,
  endpoint: text,
  isLocal: z.boolean(),
  status: HostStatusSchema,
  error: text,
  cleanupWarnings: warnings,
};
const runFields = {
  runId: z.string(),
  dryRun: z.boolean(),
  discoveryError: text.optional(),
  warnings,
  cleanupWarnings: warnings,
};
export const PublicHostPlanSchema = z.object({
  ...hostFields,
  selector: text,
  targets: z.array(PublicTargetPlanSchema),
});
export const UpdatePlanSchema = z.object({ ...runFields, createdAt: z.string(), hosts: z.array(PublicHostPlanSchema) });
export const TargetResultSchema = z.object({
  targetId: z.string(),
  label: z.string(),
  status: z.enum(TARGET_STATUSES),
  reason: z.enum(SKIP_REASONS).nullable(),
  method: z.enum(INSTALL_METHODS),
  note: text,
  beforeVersion: text,
  afterVersion: text,
  diskVersion: text,
  displayCommand: text,
  exitCode: z.number().int().nullable(),
  durationMs: z.number().nullable(),
  logPath: text,
});
export const HostReportSchema = z.object({ ...hostFields, results: z.array(TargetResultSchema) });
export const UpdateReportSchema = z.object({
  ...runFields,
  startedAt: z.string(),
  finishedAt: z.string(),
  exitCode: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(130), z.literal(143)]),
  hosts: z.array(HostReportSchema),
});

export type PublicTargetPlan = z.infer<typeof PublicTargetPlanSchema>;
export type PublicHostPlan = z.infer<typeof PublicHostPlanSchema>;
export type PublicUpdatePlan = z.infer<typeof UpdatePlanSchema>;
export type PublicUpdateReport = z.infer<typeof UpdateReportSchema>;
export type TargetPlan = PublicTargetPlan & { action: ExecAction | null; mergedTargetIds?: string[] };
export type HostPlan = Omit<PublicHostPlan, "targets"> & { targets: TargetPlan[] };
export type UpdatePlan = Omit<PublicUpdatePlan, "hosts"> & { hosts: HostPlan[] };
export type TargetResult = z.infer<typeof TargetResultSchema>;
export type HostReport = z.infer<typeof HostReportSchema>;
export type UpdateReport = PublicUpdateReport;

export function rexReleaseManifestUrl(channel: string): string {
  return `https://blob.superlogical.com/api/releases/rex/${encodeURIComponent(channel)}`;
}

const shellQuote = (v: string): string =>
  v !== "" && /^[A-Za-z0-9_./:=@%+,-]+$/.test(v) ? v : `'${v.replaceAll("'", "'\\''")}'`;
const SECRET_ENV_NAME = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|AUTH|CREDENTIAL|COOKIE)/i;

export function formatDisplayCommand(action: ExecAction): string {
  if (action.kind === "rex-archive") {
    const { channel, os, arch, destPath } = action;
    return redactSecrets(
      `install rex ${shellQuote(channel)} release (${os}-${arch}) from ${rexReleaseManifestUrl(channel)} ` +
        `to ${shellQuote(destPath)} after SHA-256 check`,
    );
  }
  const env = Object.entries(action.env ?? {});
  const unset = env.filter(([, v]) => v === null).flatMap(([k]) => ["-u", shellQuote(k)]);
  const parts = unset.length ? ["env", ...unset] : [];
  for (const [k, v] of env) if (v !== null) parts.push(`${k}=${SECRET_ENV_NAME.test(k) ? "***" : shellQuote(v)}`);
  const line = [...parts, shellQuote(action.file), ...action.args.map(shellQuote)].join(" ");
  return redactSecrets(action.cwd === undefined ? line : `cd ${shellQuote(action.cwd)} && ${line}`);
}

export function redactEndpoint(endpoint: string): string;
export function redactEndpoint(endpoint: string | null): string | null;
export function redactEndpoint(endpoint: string | null): string | null {
  if (endpoint === null) return null;
  const trimmed = endpoint.trim();
  if (URL.canParse(trimmed) && /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    const url = new URL(trimmed);
    return redactSecrets(`${url.protocol}//${url.host}${url.pathname === "/" ? "" : url.pathname}`);
  }
  return redactSecrets(trimmed.replace(/[?#].*$/s, "").replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^\s/@]*@/i, "$1"));
}

export function redactHostText(value: string): string;
export function redactHostText(value: string | null): string | null;
export function redactHostText(value: string | null): string | null {
  if (value === null) return null;
  return /:\/\/|@|[?#]/.test(value) ? redactEndpoint(value) : redactSecrets(value);
}

const red = (v: string | null): string | null => (v === null ? null : redactSecrets(v));
const redList = (v: string[] | undefined) => v?.map(redactSecrets);
const runExtras = (run: {
  discoveryError?: string | null | undefined;
  warnings?: string[] | undefined;
  cleanupWarnings?: string[] | undefined;
}) => ({
  ...(run.discoveryError === undefined ? {} : { discoveryError: red(run.discoveryError) }),
  ...(run.warnings === undefined ? {} : { warnings: redList(run.warnings) }),
  ...(run.cleanupWarnings === undefined ? {} : { cleanupWarnings: redList(run.cleanupWarnings) }),
});
const hostExtras = (h: {
  hostLabel: string;
  endpoint: string | null;
  error: string | null;
  cleanupWarnings?: string[] | undefined;
}) => ({
  hostLabel: redactHostText(h.hostLabel),
  endpoint: redactEndpoint(h.endpoint),
  error: red(h.error),
  cleanupWarnings: redList(h.cleanupWarnings),
});

export function toPublicTargetPlan(plan: TargetPlan): PublicTargetPlan {
  const command = plan.action ? formatDisplayCommand(plan.action) : red(plan.displayCommand);
  return PublicTargetPlanSchema.parse({
    ...plan,
    aliases: [...plan.aliases],
    note: red(plan.note),
    displayCommand: plan.displayCommand === null ? null : command,
    currentVersion: red(plan.currentVersion),
    diskVersion: red(plan.diskVersion),
  });
}

export function toPublicHostPlan(host: HostPlan): PublicHostPlan {
  return PublicHostPlanSchema.parse({
    ...host,
    ...hostExtras(host),
    selector: redactHostText(host.selector),
    targets: host.targets.map(toPublicTargetPlan),
  });
}

export function toPublicUpdatePlan(plan: UpdatePlan): PublicUpdatePlan {
  return UpdatePlanSchema.parse({ ...plan, ...runExtras(plan), hosts: plan.hosts.map(toPublicHostPlan) });
}

export function toPublicUpdateReport(report: UpdateReport): PublicUpdateReport {
  const result = (r: TargetResult) => ({
    ...r,
    note: red(r.note),
    beforeVersion: red(r.beforeVersion),
    afterVersion: red(r.afterVersion),
    diskVersion: red(r.diskVersion),
    displayCommand: red(r.displayCommand),
  });
  const hosts = report.hosts.map((h) => ({ ...h, ...hostExtras(h), results: h.results.map(result) }));
  return UpdateReportSchema.parse({ ...report, ...runExtras(report), hosts });
}

export function compareUpdateVersions(
  before: string | null,
  after: string | null,
): "updated" | "already_latest" | "unverified" {
  if (!before || !after) return "unverified";
  return before === after ? "already_latest" : "updated";
}

export function logSlug(part: string): string {
  const cleaned = part
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 48)
    .replace(/[-.]+$/g, "");
  if (cleaned === part && cleaned !== "") return cleaned;
  const hash = createHash("sha256").update(part).digest("hex").slice(0, 8);
  return cleaned ? `${cleaned}-${hash}` : hash;
}

export class UpdateError extends Error {
  readonly exitCode: 1 | 2;
  constructor(message: string, exitCode: 1 | 2 = 2) {
    super(message);
    this.name = "UpdateError";
    this.exitCode = exitCode;
  }
}
