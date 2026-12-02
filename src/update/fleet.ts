// Fleet discovery for `rex-pack update`: which machines to update and how to reach each one.
//
// `rex hosts --json` lists Rex Settings entries, and several entries often name the same machine
// (`afk` and `rex-afk.tail6bbdcb.ts.net`, `clawd` and `Clawd Mac Mini`). This module folds those
// entries into one host per machine, picks a friendly label, filters by `--hosts`, then proves each
// selected host is reachable and is the machine Rex recorded (by `host_id`) before anything runs there.

import { spawn } from "node:child_process";
import { hostname } from "node:os";
import { redactEndpoint, redactSecrets, UpdateError, type ExecResult, type RexExec } from "./types.ts";

export interface FleetHost {
  /** Canonical `host_id` when known, `local` for this machine, or a deterministic fallback. */
  id: string;
  /** Friendly display label. */
  label: string;
  /** Every label, hostname and endpoint that names this machine, for `--hosts` matching. */
  aliases: string[];
  isLocal: boolean;
  /** Verified label or endpoint to pass to `rex -S`. Null for the local host. */
  selector: string | null;
  /** Rex `host_id`, verified live for reachable remote hosts. */
  hostId: string | null;
  /** Redacted primary endpoint. */
  endpoint: string | null;
  reachable: boolean;
  unreachableReason: string | null;
  /** Set when Rex entries share an endpoint but disagree on `host_id`. */
  conflictError?: string | null;
}

export interface DiscoverFleetOptions {
  localOnly?: boolean;
  /** Raw `--hosts` values (comma-separated, repeatable). */
  hosts?: string[];
  /** Budget for each Rex call, and for all reachability attempts on one host. Default 10s. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Display label for this machine. Default: hostname without `.local`. */
  localLabel?: string;
}

export interface FleetDiscovery {
  hosts: FleetHost[];
  warnings: string[];
}

const DEFAULT_TIMEOUT_MS = 10_000;
const REASON_MAX = 160;

// ---------------------------------------------------------------------------------------------------
// Flags and endpoints

/** Split `--hosts` values on commas. Empty entries are a usage error. */
export function parseHostsFilter(rawFlags: string[]): string[] {
  const names: string[] = [];
  for (const flag of rawFlags) {
    for (const part of flag.split(",")) {
      const name = part.trim();
      if (name === "") throw new UpdateError("--hosts needs a comma-separated list of host names with no empty entries", 2);
      names.push(name);
    }
  }
  if (names.length === 0) throw new UpdateError("--hosts needs at least one host name", 2);
  return names;
}

/**
 * Canonical form of an endpoint for grouping: lowercase scheme and host, no credentials, query,
 * fragment or trailing slash. `https://REX-AFK.tail6bbdcb.ts.net/` -> `https://rex-afk.tail6bbdcb.ts.net`.
 */
export function normalizeEndpoint(raw: string): string {
  const trimmed = raw.trim();
  try {
    const url = new URL(trimmed);
    const scheme = url.protocol.toLowerCase();
    const host = url.host.toLowerCase();
    const path = url.pathname.replace(/\/+$/, "");
    return `${scheme}//${host}${path}`;
  } catch {
    return trimmed.replace(/[?#].*$/s, "").replace(/^[^\s/@]+@/, "").replace(/\/+$/, "").toLowerCase();
  }
}

/** Hostname of an endpoint, lowercased, or null when it has none (a unix socket). */
function endpointHostname(raw: string): string | null {
  try {
    const name = new URL(raw.trim()).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return name === "" ? null : name;
  } catch {
    return null;
  }
}

function sanitizeReason(text: string): string {
  const line = redactSecrets(text).split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  const clean = line.replace(/^(?:error|rex):\s*/i, "");
  return clean.length > REASON_MAX ? `${clean.slice(0, REASON_MAX - 1)}…` : clean;
}

/** A short, redacted reason a Rex call failed. */
function failureReason(result: ExecResult, timeoutMs: number): string {
  if (result.aborted) return "aborted";
  if (result.timedOut) return `timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s`;
  if (result.transportError) return sanitizeReason(result.transportError) || "rex failed";
  const stderr = sanitizeReason(result.stderr);
  return stderr || `rex exited ${result.exitCode ?? "abnormally"}`;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

// ---------------------------------------------------------------------------------------------------
// Rex output parsing

interface ServerStatus {
  hostId: string | null;
  tailscaleUrl: string | null;
  tailscaleDnsName: string | null;
}

function parseServerStatus(stdout: string): ServerStatus | null {
  const json = parseJson(stdout);
  if (!isRecord(json)) return null;
  const tailscale = isRecord(json.tailscale) ? json.tailscale : {};
  const https = isRecord(tailscale.https) ? tailscale.https : {};
  return {
    hostId: str(json.host_id),
    tailscaleUrl: str(https.url),
    tailscaleDnsName: str(tailscale.dns_name)?.replace(/\.$/, "").toLowerCase() ?? null,
  };
}

interface HostEntry {
  index: number;
  label: string;
  endpoints: string[];
  hostId: string | null;
  icon: string | null;
}

function parseHostsList(stdout: string): { entries: HostEntry[]; warnings: string[] } | null {
  const json = parseJson(stdout);
  if (!isRecord(json) || !Array.isArray(json.hosts)) return null;
  const entries: HostEntry[] = [];
  for (const item of json.hosts) {
    const host = isRecord(item) && isRecord(item.host) ? item.host : item;
    if (!isRecord(host)) continue;
    const endpoints = Array.isArray(host.endpoints) ? host.endpoints.map(str).filter((e): e is string => e !== null) : [];
    const label = str(host.label) ?? endpoints[0] ?? null;
    if (label === null) continue;
    entries.push({ index: entries.length, label, endpoints, hostId: str(host.host_id), icon: str(host.icon) });
  }
  const warnings = Array.isArray(json.warnings)
    ? json.warnings.map((w) => (typeof w === "string" ? w : JSON.stringify(w))).map((w) => `rex hosts: ${redactSecrets(w)}`)
    : [];
  return { entries, warnings };
}

// ---------------------------------------------------------------------------------------------------
// Grouping

interface Group {
  entries: HostEntry[];
  hostId: string | null;
  conflicts: string[];
}

/**
 * Fold entries naming the same machine: same `host_id`, or a shared canonical endpoint. Two entries
 * with different non-null `host_id`s are never merged; the shared endpoint becomes a conflict on both.
 */
function groupEntries(entries: HostEntry[]): Group[] {
  const parent = entries.map((_, i) => i);
  const groupHostId = entries.map((e) => e.hostId);
  const conflicts = entries.map((): string[] => []);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
    return i;
  };
  const labelsOf = (root: number) => entries.filter((_, i) => find(i) === root).map((e) => `"${e.label}"`).join(", ");
  const union = (a: number, b: number, endpoint: string | null): void => {
    const ra = find(a), rb = find(b);
    if (ra === rb) return;
    const ha = groupHostId[ra], hb = groupHostId[rb];
    if (ha && hb && ha !== hb) {
      const message = `Rex hosts ${labelsOf(ra)} and ${labelsOf(rb)} share ${redactEndpoint(endpoint)} `
        + `but report different host IDs (${ha} vs ${hb})`;
      conflicts[ra]!.push(message);
      conflicts[rb]!.push(message);
      return;
    }
    const [keep, drop] = ra < rb ? [ra, rb] : [rb, ra];
    parent[drop] = keep;
    groupHostId[keep] = ha ?? hb ?? null;
    conflicts[keep]!.push(...conflicts[drop]!);
  };

  const byHostId = new Map<string, number>();
  entries.forEach((e, i) => {
    if (!e.hostId) return;
    const first = byHostId.get(e.hostId);
    if (first === undefined) byHostId.set(e.hostId, i);
    else union(first, i, null);
  });
  const byEndpoint = new Map<string, number>();
  entries.forEach((e, i) => {
    for (const raw of e.endpoints) {
      const key = normalizeEndpoint(raw);
      const first = byEndpoint.get(key);
      if (first === undefined) byEndpoint.set(key, i);
      else union(first, i, raw);
    }
  });

  const groups = new Map<number, Group>();
  entries.forEach((e, i) => {
    const root = find(i);
    let group = groups.get(root);
    if (!group) {
      group = { entries: [], hostId: groupHostId[root] ?? null, conflicts: [...new Set(conflicts[root])] };
      groups.set(root, group);
    }
    group.entries.push(e);
  });
  return [...groups.values()];
}

const FQDN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.?$/i;

/** Labels best-first: not a raw hostname or endpoint, then has an icon, then human-cased, then longer. */
function rankLabels(group: Group): string[] {
  // A bare short name (`afk`) is a friendly alias even when it is also an SSH hostname; a dotted
  // name or URL (`rex-afk.tail6bbdcb.ts.net`) is a raw address.
  const raw = (label: string): boolean => label.includes("://") || FQDN.test(label);
  const human = (label: string): boolean => /\s/.test(label) || /[A-Z]/.test(label);
  const seen = new Set<string>();
  const unique = group.entries.filter((e) => {
    const key = e.label.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique.sort((a, b) =>
    Number(raw(a.label)) - Number(raw(b.label))
    || Number(b.icon !== null) - Number(a.icon !== null)
    || Number(human(b.label)) - Number(human(a.label))
    || b.label.length - a.label.length
    || a.index - b.index,
  ).map((e) => e.label);
}

function dedupeCaseless(values: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const key = v.toLowerCase();
    if (v === "" || seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}

interface RemoteCandidate {
  host: FleetHost;
  /** Selectors to try in order: labels best-first, then raw endpoints. */
  candidates: string[];
  /** `host_id` recorded in Rex Settings, if any. */
  expectedHostId: string | null;
  canonicalEndpoints: string[];
}

function groupAliases(group: Group, labels: string[]): string[] {
  const endpoints = group.entries.flatMap((e) => e.endpoints);
  return dedupeCaseless([
    ...labels,
    ...endpoints.map(endpointHostname).filter((h): h is string => h !== null),
    ...endpoints.map(normalizeEndpoint),
  ]);
}

function toRemote(group: Group, usedIds: Set<string>): RemoteCandidate {
  const labels = rankLabels(group);
  const label = labels[0]!;
  const endpoints = dedupeCaseless(group.entries.flatMap((e) => e.endpoints));
  let id = group.hostId ?? `label:${label.toLowerCase()}`;
  for (let n = 2; usedIds.has(id); n++) id = `${group.hostId ?? `label:${label.toLowerCase()}`}#${n}`;
  usedIds.add(id);
  const conflictError = group.conflicts.length ? group.conflicts.join("; ") : null;
  return {
    host: {
      id,
      label,
      aliases: groupAliases(group, labels),
      isLocal: false,
      selector: null,
      hostId: group.hostId,
      endpoint: endpoints[0] === undefined ? null : redactEndpoint(endpoints[0]),
      reachable: false,
      unreachableReason: conflictError ? "host identity conflict" : null,
      conflictError,
    },
    candidates: dedupeCaseless([...labels, ...endpoints]),
    expectedHostId: group.hostId,
    canonicalEndpoints: endpoints.map(normalizeEndpoint),
  };
}

// ---------------------------------------------------------------------------------------------------
// Discovery

function defaultLocalLabel(): string {
  try {
    return hostname().replace(/\.local$/i, "") || "local";
  } catch {
    return "local";
  }
}

function safeHostname(): string | null {
  try {
    return hostname() || null;
  } catch {
    return null;
  }
}

function matchesName(host: FleetHost, name: string): boolean {
  const key = name.toLowerCase();
  return host.label.toLowerCase() === key || host.aliases.some((a) => a.toLowerCase() === key);
}

function mergeAliases(into: FleetHost, from: FleetHost): void {
  into.aliases = dedupeCaseless([...into.aliases, from.label, ...from.aliases]);
}

/**
 * Find the machines to update. The local host is always known (it needs no Rex). Remote hosts come
 * from `rex hosts --json`, are filtered by `--hosts` first, and only selected hosts are probed.
 */
export async function discoverFleet(
  opts: DiscoverFleetOptions,
  rexExec: RexExec = createDefaultRexExec(),
): Promise<FleetDiscovery> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const signal = opts.signal;
  const execOpts = signal ? { timeoutMs, signal } : { timeoutMs };
  const warnings: string[] = [];
  const requested = opts.hosts && opts.hosts.length ? dedupeCaseless(parseHostsFilter(opts.hosts)) : null;
  if (opts.localOnly && requested) throw new UpdateError("--local cannot be combined with --hosts", 2);
  signal?.throwIfAborted();

  // Local host. Rex being missing or down never blocks local updates.
  const localLabel = opts.localLabel ?? defaultLocalLabel();
  const sysHostname = safeHostname();
  const local: FleetHost = {
    id: "local",
    label: localLabel,
    aliases: dedupeCaseless(["local", "this", localLabel, ...(sysHostname ? [sysHostname, sysHostname.replace(/\.local$/i, "")] : [])]),
    isLocal: true,
    selector: null,
    hostId: null,
    endpoint: null,
    reachable: true,
    unreachableReason: null,
    conflictError: null,
  };
  const localStatusResult = await rexExec.runRex(["server", "status", "--json", "--autostart=false"], execOpts);
  signal?.throwIfAborted();
  const localStatus = localStatusResult.exitCode === 0 ? parseServerStatus(localStatusResult.stdout) : null;
  if (localStatus) {
    local.hostId = localStatus.hostId;
    if (localStatus.tailscaleUrl) {
      local.endpoint = redactEndpoint(localStatus.tailscaleUrl);
      local.aliases = dedupeCaseless([...local.aliases, normalizeEndpoint(localStatus.tailscaleUrl)]);
    }
    if (localStatus.tailscaleDnsName) local.aliases = dedupeCaseless([...local.aliases, localStatus.tailscaleDnsName]);
  } else if (!opts.localOnly) {
    warnings.push(`Could not read the local Rex server status (${failureReason(localStatusResult, timeoutMs)}); `
      + "this machine's Rex identity is unknown");
  }

  const finish = (hosts: FleetHost[]): FleetDiscovery => ({ hosts, warnings });
  if (opts.localOnly) return finish([local]);

  // Remote hosts from Rex Settings.
  const listResult = await rexExec.runRex(["hosts", "--json"], execOpts);
  signal?.throwIfAborted();
  const listed = listResult.exitCode === 0 ? parseHostsList(listResult.stdout) : null;
  let listError: string | null = null;
  if (!listed) {
    listError = listResult.exitCode === 0 ? "unexpected `rex hosts --json` output" : failureReason(listResult, timeoutMs);
    warnings.push(`Could not list Rex hosts (${listError}); only this machine is available`);
  } else {
    warnings.push(...listed.warnings);
  }

  const localCanonical = localStatus?.tailscaleUrl ? normalizeEndpoint(localStatus.tailscaleUrl) : null;
  const localDns = localStatus?.tailscaleDnsName ?? null;
  const usedIds = new Set<string>(["local"]);
  const remotes: RemoteCandidate[] = [];
  for (const group of groupEntries(listed?.entries ?? [])) {
    const remote = toRemote(group, usedIds);
    const sameId = local.hostId !== null && group.hostId === local.hostId;
    const sameUrl = (localCanonical !== null && remote.canonicalEndpoints.includes(localCanonical))
      || (localDns !== null && remote.host.aliases.some((a) => a.toLowerCase() === localDns));
    if (sameId || (sameUrl && (group.hostId === null || local.hostId === null))) {
      mergeAliases(local, remote.host);
      continue;
    }
    if (sameUrl) {
      const message = `Rex host "${remote.host.label}" uses this machine's address but reports host ID ${group.hostId}, `
        + `not ${local.hostId}`;
      remote.host.conflictError = remote.host.conflictError ? `${remote.host.conflictError}; ${message}` : message;
      remote.host.unreachableReason = "host identity conflict";
    }
    remotes.push(remote);
  }
  for (const r of remotes) if (r.host.conflictError) warnings.push(r.host.conflictError);

  // Select before probing, so unselected hosts are never contacted.
  let selected: Array<FleetHost | RemoteCandidate>;
  if (requested) {
    const all: Array<FleetHost | RemoteCandidate> = [local, ...remotes];
    const hostOf = (x: FleetHost | RemoteCandidate): FleetHost => ("candidates" in x ? x.host : x);
    const unknown = requested.filter((name) => !all.some((x) => matchesName(hostOf(x), name)));
    if (unknown.length) {
      const available = all.map((x) => hostOf(x).label).join(", ");
      const detail = listError ? ` (Rex hosts unavailable: ${listError})` : "";
      throw new UpdateError(`Unknown host${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. `
        + `Available: ${available}${detail}`, listError ? 1 : 2);
    }
    const picked = new Set<FleetHost | RemoteCandidate>();
    selected = [];
    for (const name of requested) {
      for (const x of all) {
        if (picked.has(x) || !matchesName(hostOf(x), name)) continue;
        picked.add(x);
        selected.push(x);
      }
    }
  } else {
    selected = [local, ...remotes];
  }

  // Verify each selected remote host in parallel.
  const probe = async (remote: RemoteCandidate): Promise<void> => {
    if (remote.host.conflictError) return;
    const deadline = Date.now() + timeoutMs;
    let mismatch: string | null = null;
    let lastReason: string | null = null;
    for (const candidate of remote.candidates) {
      const left = deadline - Date.now();
      if (left <= 0 || signal?.aborted) break;
      const opts = signal ? { timeoutMs: left, signal } : { timeoutMs: left };
      const result = await rexExec.runRex(["-S", candidate, "server", "status", "--json", "--autostart=false"], opts);
      if (result.aborted) {
        lastReason = "aborted";
        break;
      }
      const status = result.exitCode === 0 ? parseServerStatus(result.stdout) : null;
      if (!status) {
        lastReason = result.exitCode === 0 ? "unexpected `rex server status` output" : failureReason(result, left);
        continue;
      }
      if (remote.expectedHostId && status.hostId && status.hostId !== remote.expectedHostId) {
        mismatch = `${candidate} answered as host ${status.hostId}, expected ${remote.expectedHostId}`;
        continue;
      }
      remote.host.reachable = true;
      remote.host.selector = candidate;
      remote.host.hostId = status.hostId ?? remote.expectedHostId;
      remote.host.unreachableReason = null;
      if (status.tailscaleUrl) remote.host.endpoint = redactEndpoint(status.tailscaleUrl);
      return;
    }
    remote.host.reachable = false;
    if (mismatch) {
      remote.host.unreachableReason = "host identity mismatch (recycled endpoint)";
      warnings.push(`${remote.host.label}: ${redactSecrets(mismatch)}`);
    } else {
      remote.host.unreachableReason = lastReason ?? (signal?.aborted ? "aborted" : `timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
  };
  await Promise.all(selected.filter((x): x is RemoteCandidate => "candidates" in x).map(probe));
  signal?.throwIfAborted();

  // Hosts that only proved their identity live: fold onto this machine or onto an earlier remote.
  const out: FleetHost[] = [];
  const byHostId = new Map<string, FleetHost>();
  if (local.hostId) byHostId.set(local.hostId, local);
  for (const x of selected) {
    const host = "candidates" in x ? x.host : x;
    const twin = host.reachable && host.hostId ? byHostId.get(host.hostId) : undefined;
    if (twin && twin !== host) {
      mergeAliases(twin, host);
      if (!out.includes(twin)) out.push(twin);
      warnings.push(`${host.label} is the same machine as ${twin.label}; updating it once`);
      continue;
    }
    if (host.reachable && host.hostId) {
      byHostId.set(host.hostId, host);
      if (!host.isLocal) host.id = host.hostId;
    }
    if (!out.includes(host)) out.push(host);
  }
  return finish(out);
}

// ---------------------------------------------------------------------------------------------------
// Default Rex runner

const OUTPUT_CAP = 8 * 1024 * 1024;
const KILL_GRACE_MS = 2_000;

/** Runs the `rex` CLI with no stdin, a bounded runtime, and AbortSignal support. */
export function createDefaultRexExec(options: { bin?: string; defaultTimeoutMs?: number } = {}): RexExec {
  const bin = options.bin ?? "rex";
  const defaultTimeout = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    runRex(args, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? defaultTimeout;
      const signal = opts.signal;
      const started = Date.now();
      return new Promise<ExecResult>((resolve) => {
        const done = (r: Omit<ExecResult, "durationMs">): void => resolve({ ...r, durationMs: Date.now() - started });
        if (signal?.aborted) {
          done({ exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: true });
          return;
        }
        let stdout = "", stderr = "";
        let timedOut = false, aborted = false, settled = false;
        let spawnError: string | null = null;
        const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
        let killTimer: NodeJS.Timeout | undefined;
        const kill = (): void => {
          child.kill("SIGTERM");
          killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
          killTimer.unref();
        };
        const timer = setTimeout(() => {
          timedOut = true;
          kill();
        }, Math.max(1, timeoutMs));
        const onAbort = (): void => {
          aborted = true;
          kill();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        child.stdout.setEncoding("utf8").on("data", (d: string) => {
          if (stdout.length < OUTPUT_CAP) stdout += d;
        });
        child.stderr.setEncoding("utf8").on("data", (d: string) => {
          if (stderr.length < OUTPUT_CAP) stderr += d;
        });
        const finish = (code: number | null): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (killTimer) clearTimeout(killTimer);
          signal?.removeEventListener("abort", onAbort);
          const result: Omit<ExecResult, "durationMs"> = {
            exitCode: timedOut || aborted ? null : code,
            stdout,
            stderr,
            timedOut,
            aborted,
          };
          if (spawnError) result.transportError = spawnError;
          done(result);
        };
        child.on("error", (err: NodeJS.ErrnoException) => {
          spawnError = err.code === "ENOENT" ? `${bin} CLI not found on PATH` : `could not run ${bin}: ${err.message}`;
          finish(null);
        });
        child.on("close", (code) => finish(code));
      });
    },
  };
}
