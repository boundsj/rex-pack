import { createHash, randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { z } from "zod";
import { GrantScope } from "../protocol/rexling-v1.ts";
import { writeFileAtomic, writeFileExclusive } from "../sys/fs.ts";
import {
  ensurePrivateDirectory,
  privateEntry,
  type RegistryPaths,
  type RexlingPaths,
  readPrivate,
} from "../sys/rexling-paths.ts";
import { ServiceError } from "./service-error.ts";

export const DeviceId = z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/);
export const DeviceIdentity = z.strictObject({
  deviceId: DeviceId,
  label: z
    .string()
    .min(1)
    .max(160)
    .refine((s) => s.trim() === s && !/[\p{Cc}\p{Cf}]/u.test(s) && s.isWellFormed()),
  publicKey: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{43}$/)
    .refine((s) => Buffer.from(s, "base64url").toString("base64url") === s),
  enrolledVia: z.enum(["local", "rex_guided"]),
});

export const Enrollment = DeviceIdentity.extend(GrantScope.shape);
export type Enrollment = z.infer<typeof Enrollment>;

// Keep unsupported grants inspectable and revocable without granting any implicit access.
export const Device = DeviceIdentity.extend({
  scopeVersion: z.number().nullable().catch(null),
  permissions: z.array(z.string()).catch([]),
  enrolledAt: z.iso.datetime({ precision: 3 }),
});
type Device = z.infer<typeof Device>;

export function hasSupportedScope(device: Device) {
  return GrantScope.safeParse(device).success;
}

const Path = z
  .string()
  .startsWith("/")
  .max(1024)
  .refine((s) => !/\p{Cc}/u.test(s));
const Installation = z.strictObject({
  hostId: z.uuid(),
  accountId: z.uuid(),
  setupVersion: z.string().min(1).max(128),
  login: z.boolean(),
  monitoring: z.boolean(),
  providers: z.boolean().optional(),
  stateDir: Path,
  nodePath: Path,
  cliPath: Path,
  devices: z.array(Device).max(256),
});
export type Installation = z.infer<typeof Installation>;

export function describeDevice<T extends Enrollment | Device>(device: T) {
  const fingerprint = createHash("sha256").update(Buffer.from(device.publicKey, "base64url")).digest("base64url");
  return { ...device, fingerprint: `SHA256:${fingerprint}` };
}

export function readRegistry(paths: RegistryPaths): Installation | null {
  const text = readPrivate(paths.installation);
  if (text === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("Invalid Rexling installation record.");
  }
  const parsed = Installation.safeParse(raw);
  if (!parsed.success) throw new Error("Invalid Rexling installation record.");
  const record = parsed.data;
  for (const key of ["deviceId", "publicKey"] as const) {
    if (new Set(record.devices.map((d) => d[key])).size !== record.devices.length)
      throw new Error("Ambiguous device registration.");
  }
  return record;
}

export function readInstallation(paths: RexlingPaths) {
  const record = readRegistry(paths);
  if (record && record.stateDir !== paths.state)
    throw new ServiceError("state_dir_mismatch", "Use the original Rexling state directory.");
  return record;
}

// Read the atomic snapshot on every check. A connection must not cache an enrollment across operations.
export function enrolledDevice(
  paths: RexlingPaths,
  deviceId: string,
  scope?: Pick<Installation, "hostId" | "accountId">,
) {
  const record = readInstallation(paths);
  if (scope && (record?.hostId !== scope.hostId || record.accountId !== scope.accountId)) return null;
  return record?.devices.find((device) => device.deviceId === deviceId && hasSupportedScope(device)) ?? null;
}

export interface SetupOptions {
  login?: boolean;
  providers?: boolean;
  enroll?: Enrollment;
  revoke?: string;
}

export function configuredDevices(current: Installation | null, options: SetupOptions) {
  const devices = current?.devices ?? [];
  if (options.revoke !== undefined) {
    return devices.filter((device) => device.deviceId !== options.revoke);
  }
  if (!options.enroll) return devices;
  const parsed = Enrollment.safeParse(options.enroll);
  if (!parsed.success) throw new ServiceError("scope_mismatch", "Expected a valid v1 device grant.");
  const grant = parsed.data;
  const match = devices.find((d) => d.deviceId === grant.deviceId || d.publicKey === grant.publicKey);
  if (match) {
    if (match.deviceId !== grant.deviceId || match.publicKey !== grant.publicKey)
      throw new ServiceError("device_key_conflict", "Revoke the existing device before changing its identity or key.");
    if (!hasSupportedScope(match))
      throw new ServiceError("scope_mismatch", "Revoke the existing device before changing its grant scope.");
    return devices;
  }
  if (devices.length >= 256) throw new ServiceError("device_limit", "Revoke an unused device first.");
  return [...devices, { ...grant, enrolledAt: new Date().toISOString() }];
}

export function configure(
  paths: RexlingPaths,
  current: Installation | null,
  options: SetupOptions,
  runtime: Pick<Installation, "setupVersion" | "nodePath" | "cliPath">,
): Installation {
  const providers = options.providers ?? current?.providers ?? false;
  return Installation.parse({
    hostId: current?.hostId ?? randomUUID(),
    accountId: current?.accountId ?? randomUUID(),
    stateDir: paths.state,
    ...runtime,
    login: options.login ?? current?.login ?? false,
    monitoring: current?.monitoring ?? false,
    ...(providers ? { providers: true } : {}),
    devices: configuredDevices(current, options),
  });
}

const MARKER = "rex-pack rexling history v1\n";

export function checkHistory(paths: RexlingPaths) {
  if (!privateEntry(paths.state, "directory")) return false;
  const marker = readPrivate(paths.marker);
  if (marker === MARKER) return true;
  if (marker !== null || readdirSync(paths.state).length) throw new Error("Unrecognized Rexling history directory.");
  return false;
}

export function saveInstallation(paths: RexlingPaths, record: Installation) {
  if (!checkHistory(paths)) {
    ensurePrivateDirectory(paths.state);
    writeFileExclusive(paths.marker, MARKER);
  }
  saveRegistry(paths, record);
}

export function saveRegistry(paths: RegistryPaths, record: Installation) {
  const text = JSON.stringify(Installation.parse(record));
  privateEntry(paths.installation);
  writeFileAtomic(paths.installation, `${text}\n`);
}

export function removeInstallation(paths: RexlingPaths, purgeHistory: boolean) {
  if (privateEntry(paths.installation)) rmSync(paths.installation);
  if (purgeHistory && checkHistory(paths)) rmSync(paths.state, { recursive: true });
}
