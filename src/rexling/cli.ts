import { parseArgs } from "node:util";
import { REXLING_GRANT_SCOPE_VERSION, REXLING_V1_PERMISSIONS } from "../protocol/rexling-v1.ts";
import { type Request, rexlingService, rexlingStatus, ServiceError } from "./service.ts";
import { DeviceId, DeviceIdentity, type Enrollment } from "./store.ts";

const HELP = `rex-pack rexling <command> [--json]
  status                              Inspect offline without starting anything
  setup [--login on|off] [--providers on|off]
                                      Configure the companion without starting it
  setup --enroll-device ID --enroll-public-key BASE64URL [--enroll-label LABEL]
        [--enroll-via local|rex_guided]  (--enroll-device-id is an alias)
        [--scope-version ${REXLING_GRANT_SCOPE_VERSION}] [--permissions ${REXLING_V1_PERMISSIONS.join(",")}]
  setup --list-devices                Show enrolled device public keys
  setup --revoke-device ID            Revoke access for this device
  start [--foreground]                Start for this login unless login startup was enabled
  stop                                Stop the companion and keep the login preference
  update                              Review availability of a guarded rex-pack update
  uninstall [--purge-history]         Remove access and startup files, keeping history by default

For setup changes, update and uninstall, review with --dry-run --json.
Repeat the same options with --yes --plan-id ID to apply the reviewed plan.
--plan-id is required for rex_guided enrollment and optional for other changes.
Only enroll over a trusted Mac terminal, authenticated Rex pairing or verified SSH.
`;

const B = { type: "boolean" } as const;
const S = { type: "string" } as const;
const options = {
  json: B,
  "dry-run": B,
  yes: B,
  "plan-id": S,
  foreground: B,
  "purge-history": B,
  login: S,
  providers: S,
  "list-devices": B,
  "revoke-device": S,
  "enroll-device": S,
  "enroll-device-id": S,
  "enroll-public-key": S,
  "enroll-label": S,
  "enroll-via": S,
  "scope-version": S,
  permissions: S,
} as const;

const approval = ["dry-run", "yes", "plan-id"];
const allowed: Record<Request["action"], string[]> = {
  status: [],
  start: ["foreground"],
  stop: [],
  uninstall: [...approval, "purge-history"],
  update: approval,
  setup: [
    ...approval,
    "login",
    "providers",
    "revoke-device",
    "list-devices",
    "scope-version",
    "permissions",
    ...Object.keys(options).filter((k) => k.startsWith("enroll-")),
  ],
};

function invalid(message = "Invalid Rexling arguments. See rex-pack rexling --help."): never {
  throw new ServiceError("invalid_request", message);
}

function enrollmentScope(
  version?: string,
  csv?: string,
  planId?: string,
): Pick<Enrollment, "scopeVersion" | "permissions"> {
  const permissions = new Set(csv === undefined ? REXLING_V1_PERMISSIONS : csv.split(","));
  if (
    (version !== undefined && version !== String(REXLING_GRANT_SCOPE_VERSION)) ||
    permissions.size !== REXLING_V1_PERMISSIONS.length ||
    !REXLING_V1_PERMISSIONS.every((permission) => permissions.has(permission))
  ) {
    if (planId !== undefined) throw new ServiceError("plan_changed", "The grant scope changed. Review setup again.");
    throw new ServiceError("scope_mismatch", "Use scope version 1 with the complete v1 permissions.");
  }
  return { scopeVersion: REXLING_GRANT_SCOPE_VERSION, permissions: [...REXLING_V1_PERMISSIONS] };
}

function parseRequest(args: string[]): Request {
  const [action, ...rest] = args;
  if (!action || !Object.hasOwn(allowed, action)) invalid();
  const req: Request = { action: action as Request["action"] };
  // Unpadded base64url values can start with '-' and look like options to parseArgs.
  for (const flag of ["--enroll-public-key", "--plan-id"]) {
    const i = rest.indexOf(flag);
    const value = rest[i + 1];
    if (i >= 0 && value && /^-[\w-]{42}$/.test(value)) rest.splice(i, 2, `${flag}=${value}`);
  }
  const { values: v, tokens } = parseArgs({ args: rest, options, tokens: true });
  const keys = Object.keys(v);
  if (tokens.length !== keys.length || keys.some((k) => k !== "json" && !allowed[req.action].includes(k))) invalid();
  if (v["dry-run"] && v.yes) invalid("Choose --dry-run or --yes.");
  if (v["list-devices"]) {
    if (keys.some((k) => k !== "list-devices" && k !== "json")) invalid();
    return { ...req, listDevices: true };
  }
  if (allowed[req.action].includes("yes") && !v.yes && !v["dry-run"])
    invalid("Review with --dry-run first, then repeat with --yes.");
  if (v["plan-id"] !== undefined) {
    if (!v.yes || (v["enroll-via"] !== "rex_guided" && !/^[\w-]{43}$/.test(v["plan-id"]))) invalid();
    req.planId = v["plan-id"];
  }
  if (v.login !== undefined) {
    if (v.login !== "on" && v.login !== "off") invalid("Use --login on or --login off.");
    req.login = v.login === "on";
  }
  if (v.providers !== undefined) {
    if (v.providers !== "on" && v.providers !== "off") invalid("Use --providers on or --providers off.");
    req.providers = v.providers === "on";
  }
  if (v["revoke-device"] !== undefined) {
    if (v.login !== undefined || v.providers !== undefined)
      invalid("Revoke a device separately from login or provider changes.");
    req.revoke = DeviceId.parse(v["revoke-device"]);
  }
  if (keys.some((k) => k.startsWith("enroll-") || k === "scope-version" || k === "permissions")) {
    if (req.revoke || (v["enroll-device"] !== undefined && v["enroll-device-id"] !== undefined)) invalid();
    const deviceId = v["enroll-device-id"] ?? v["enroll-device"];
    const parsed = DeviceIdentity.safeParse({
      deviceId,
      label: v["enroll-label"] ?? deviceId,
      publicKey: v["enroll-public-key"],
      enrolledVia: v["enroll-via"] ?? "local",
    });
    if (!parsed.success)
      invalid("Provide a device ID, a raw Ed25519 public key in unpadded base64url and a valid label.");
    req.enroll = { ...parsed.data, ...enrollmentScope(v["scope-version"], v.permissions, req.planId) };
  }
  return {
    ...req,
    yes: !!v.yes,
    dryRun: !!v["dry-run"],
    foreground: !!v.foreground,
    purgeHistory: !!v["purge-history"],
  };
}

type Status = Awaited<ReturnType<typeof rexlingStatus>>;
function formatStatus(s: Status) {
  const lines = [
    `Rexling ${s.state}  ·  installed ${s.installedVersion ?? "unknown"}  ·  running ${s.runningVersion ?? "none"}`,
    `Login ${s.login ? "on" : "off"}  ·  providers ${s.providers ? "on" : "off"}  ·  monitoring ${s.monitoring ? "on" : "off"}  ·  tunnel ${s.tunnel}`,
  ];
  return [...lines, ...s.recovery].join("\n");
}

function formatResult(result: Awaited<ReturnType<typeof rexlingService>>, dryRun: boolean) {
  const { status, plan, devices, warning } = result;
  if (plan?.revoke && result.revocation) {
    const device = plan.revoking;
    if (!device) return `already_absent · No device with ID ${plan.revoke}. Check the ID.`;
    return [
      `${dryRun ? "Review revocation of" : "Revoked"} ${device.label} (${device.deviceId}) on ${plan.accountLabel}@${plan.hostLabel}`,
      device.fingerprint,
      ...(dryRun ? [`To apply, repeat with --yes --plan-id ${plan.planId} in place of --dry-run.`] : []),
    ].join("\n");
  }
  const lines = [formatStatus(status)];
  if (plan) {
    lines.push(
      `${dryRun ? "Review" : "Applied"} ${plan.action} for ${plan.accountLabel}@${plan.hostLabel}`,
      `Startup ${plan.startup}  ·  providers ${plan.providers}  ·  download ${plan.downloadBytes === null ? "unknown" : `${plan.downloadBytes} bytes`}`,
      `Node ${plan.nodeVersion ?? "missing"}  ·  npm ${plan.npmVersion ?? "unknown"}`,
      ...plan.files.map((f) => `${f.change}  ${f.path}`),
    );
    if (plan.enroll)
      lines.push(
        `Enroll ${plan.enroll.label} (${plan.enroll.deviceId}) via ${plan.enroll.enrolledVia}`,
        plan.enroll.publicKey,
        plan.enroll.fingerprint,
        plan.scope!,
      );
    lines.push(...plan.recovery, ...plan.removal);
    if (dryRun && !plan.missing.length)
      lines.push(`To apply, repeat with --yes --plan-id ${plan.planId} in place of --dry-run.`);
  }
  if (devices) {
    if (!devices.length) lines.push("No enrolled devices.");
    for (const device of devices)
      lines.push(`${device.deviceId}  ${device.label}  ${device.fingerprint}  ${device.publicKey}`);
  }
  if (warning) lines.push(warning);
  return lines.join("\n");
}

interface IO {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
}

export async function runRexling(args: string[], io: IO, env = process.env) {
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    io.stdout.write(HELP);
    return 0;
  }
  const json = args.includes("--json");
  let req: Request | undefined;
  try {
    req = parseRequest(args);
    if (req.action === "status") {
      const status = await rexlingStatus({ env });
      io.stdout.write(`${json ? JSON.stringify(status) : formatStatus(status)}\n`);
      return status.state === "unknown" ? 1 : 0;
    }
    const result = await rexlingService(req, { env });
    io.stdout.write(`${json ? JSON.stringify(result) : formatResult(result, !!req.dryRun)}\n`);
    return 0;
  } catch (err) {
    const bad = err instanceof ServiceError ? err.code === "invalid_request" : !req;
    const error = {
      code: err instanceof ServiceError ? err.code : bad ? "invalid_request" : "storage_unavailable",
      message:
        err instanceof ServiceError
          ? err.message
          : bad
            ? "Invalid arguments. See rex-pack rexling --help."
            : "Could not verify Rexling files or service. Check paths, ownership, private modes and setup.",
      effect:
        bad || req?.dryRun || req?.listDevices || (err instanceof ServiceError && err.code !== "transport_unavailable")
          ? "none"
          : "unknown",
      recovery: bad ? "fix_input" : "open_setup",
    };
    if (json) io.stdout.write(`${JSON.stringify({ ok: false, error })}\n`);
    else io.stderr.write(`rex-pack rexling: ${error.message}\n`);
    return bad ? 2 : 1;
  }
}
