// Fleet discovery for `rex-pack update`: fold `rex hosts --json` entries that name one machine into
// one host, filter by `--hosts`, and prove each selected host's identity (`host_id`) before use.
import { hostname } from "node:os";
import { defaultSleep, STATUS_ARGS } from "./rex-restart.ts";
import { localRexExec } from "./runners.ts";
import { type ExecResult, type RexExec, redactEndpoint, redactHostText, redactSecrets, UpdateError } from "./types.ts";

export interface FleetHost {
  id: string;
  label: string;
  aliases: string[];
  isLocal: boolean;
  selector: string | null;
  hostId: string | null;
  endpoint: string | null;
  reachable: boolean;
  unreachableReason: string | null;
  conflictError?: string | null;
}

export interface DiscoverFleetOptions {
  localOnly?: boolean;
  hosts?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  localLabel?: string;
}

export interface FleetDiscovery {
  hosts: FleetHost[];
  warnings: string[];
  discoveryError?: string | null;
}

type Status = { hostId: string | null; url: string | null; dns: string | null };
type Entry = {
  index: number;
  label: string;
  rawLabel: string;
  endpoints: string[];
  hostId: string | null;
  icon: string | null;
};
type Group = { entries: Entry[]; hostId: string | null; conflicts: string[] };
type Remote = { host: FleetHost; candidates: string[]; expectedHostId: string | null; canonical: string[] };

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const rec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const json = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export function parseHostsFilter(rawFlags: string[]): string[] {
  const names = rawFlags.flatMap((f) => f.split(",").map((p) => p.trim()));
  if (names.some((n) => n === ""))
    throw new UpdateError("--hosts needs a comma-separated list of host names with no empty entries", 2);
  if (names.length === 0) throw new UpdateError("--hosts needs at least one host name", 2);
  return names;
}

function urlKey(raw: string, keepUser: boolean): string {
  const trimmed = raw.trim();
  if (URL.canParse(trimmed)) {
    const url = new URL(trimmed);
    const user = keepUser && url.username ? `${decodeURIComponent(url.username)}@` : "";
    return `${url.protocol.toLowerCase()}//${user}${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, "")}`;
  }
  const bare = trimmed.replace(/[?#].*$/s, "").replace(/\/+$/, "");
  const at = /^([^\s/@:]+)(?::[^\s/@]*)?@(.*)$/.exec(bare);
  if (!at) return bare.toLowerCase();
  return keepUser ? `${at[1]}@${at[2]!.toLowerCase()}` : at[2]!.toLowerCase();
}

export const normalizeEndpoint = (raw: string): string => urlKey(raw, false);
const routingKey = (raw: string): string => urlKey(raw, true);
const endpointHostname = (raw: string): string | null =>
  URL.canParse(raw.trim()) ? new URL(raw.trim()).hostname.toLowerCase().replace(/^\[|\]$/g, "") || null : null;

function reasonOf(result: ExecResult, timeoutMs: number): string {
  if (result.aborted) return "aborted";
  if (result.timedOut) return `timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s`;
  const text = (result.transportError ?? result.stderr).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (u) =>
    redactEndpoint(u),
  );
  const line = (
    redactSecrets(text)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? ""
  ).replace(/^(?:error|rex):\s*/i, "");
  return (line.length > 160 ? `${line.slice(0, 159)}…` : line) || `rex exited ${result.exitCode ?? "abnormally"}`;
}

function parseStatus(r: ExecResult): Status | null {
  const raw = r.exitCode === 0 ? json(r.stdout) : undefined;
  if (raw === undefined || Object.keys(rec(raw)).length === 0) return null;
  const tailscale = rec(rec(raw).tailscale);
  return {
    hostId: str(rec(raw).host_id),
    url: str(rec(tailscale.https).url),
    dns: str(tailscale.dns_name)?.replace(/\.$/, "").toLowerCase() ?? null,
  };
}

function parseHostsList(stdout: string): { entries: Entry[]; warnings: string[] } | null {
  const raw = rec(json(stdout));
  if (!Array.isArray(raw.hosts)) return null;
  const entries: Entry[] = [];
  for (const item of raw.hosts) {
    const host = rec(rec(item).host ?? item);
    const endpoints = Array.isArray(host.endpoints)
      ? host.endpoints.map(str).filter((e): e is string => e !== null)
      : [];
    const rawLabel = str(host.label) ?? endpoints[0];
    if (!rawLabel) continue;
    entries.push({
      index: entries.length,
      label: redactHostText(rawLabel),
      rawLabel,
      endpoints,
      hostId: str(host.host_id),
      icon: str(host.icon),
    });
  }
  const warnings = (Array.isArray(raw.warnings) ? raw.warnings : []).map(
    (w) =>
      `rex hosts: ${redactSecrets((typeof w === "string" ? w : JSON.stringify(w)).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (u) => redactEndpoint(u)))}`,
  );
  return { entries, warnings };
}

function groupEntries(entries: Entry[]): Group[] {
  const parent = entries.map((_, i) => i);
  const ids = entries.map((e) => e.hostId);
  const conflicts = entries.map((): string[] => []);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i]!;
    return i;
  };
  const labelsOf = (root: number) =>
    entries
      .filter((_, i) => find(i) === root)
      .map((e) => `"${e.label}"`)
      .join(", ");
  const union = (a: number, b: number, endpoint: string | null): void => {
    const [ra, rb] = [find(a), find(b)];
    if (ra === rb) return;
    const [ha, hb] = [ids[ra], ids[rb]];
    if (ha && hb && ha !== hb) {
      const message = `Rex hosts ${labelsOf(ra)} and ${labelsOf(rb)} share ${redactEndpoint(endpoint)} but report different host IDs (${ha} vs ${hb})`;
      conflicts[ra]!.push(message);
      conflicts[rb]!.push(message);
      return;
    }
    const [keep, drop] = ra < rb ? [ra, rb] : [rb, ra];
    parent[drop] = keep;
    ids[keep] = ha ?? hb ?? null;
    conflicts[keep]!.push(...conflicts[drop]!);
  };
  const seen = new Map<string, number>();
  entries.forEach((e, i) => {
    for (const key of [...(e.hostId ? [`id:${e.hostId}`] : []), ...e.endpoints.map((raw) => `ep:${routingKey(raw)}`)]) {
      const first = seen.get(key);
      if (first === undefined) seen.set(key, i);
      else union(first, i, key.startsWith("ep:") ? key.slice(3) : null);
    }
  });
  const groups = new Map<number, Group>();
  entries.forEach((e, i) => {
    const root = find(i);
    const group = groups.get(root) ?? {
      entries: [],
      hostId: ids[root] ?? null,
      conflicts: [...new Set(conflicts[root])],
    };
    group.entries.push(e);
    groups.set(root, group);
  });
  return [...groups.values()];
}

function dedupe(values: Iterable<string>): string[] {
  const seen = new Set<string>();
  return [...values].filter((v) => v !== "" && !seen.has(v.toLowerCase()) && seen.add(v.toLowerCase()));
}

function toRemote(group: Group, usedIds: Set<string>): Remote {
  const raw = (label: string) => label.includes("://") || /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.?$/i.test(label);
  const human = (label: string) => /\s|[A-Z]/.test(label);
  const unique = group.entries.filter(
    (e, i, all) => all.findIndex((x) => x.rawLabel.toLowerCase() === e.rawLabel.toLowerCase()) === i,
  );
  const ranked = unique.sort(
    (a, b) =>
      Number(raw(a.label)) - Number(raw(b.label)) ||
      Number(b.icon !== null) - Number(a.icon !== null) ||
      Number(human(b.label)) - Number(human(a.label)) ||
      b.label.length - a.label.length ||
      a.index - b.index,
  );
  const label = ranked[0]!.label;
  const endpoints = dedupe(group.entries.flatMap((e) => e.endpoints));
  const baseId = group.hostId ?? `label:${label.toLowerCase()}`;
  let id = baseId;
  for (let n = 2; usedIds.has(id); n++) id = `${baseId}#${n}`;
  usedIds.add(id);
  const conflictError = group.conflicts.length ? group.conflicts.join("; ") : null;
  const aliases = dedupe([
    ...ranked.map((e) => e.label),
    ...endpoints.map(endpointHostname).filter((h): h is string => h !== null),
    ...endpoints.map((e) => redactEndpoint(normalizeEndpoint(e))),
  ]);
  return {
    host: {
      ...{ id, label, aliases, isLocal: false, selector: null, hostId: group.hostId, reachable: false, conflictError },
      endpoint: endpoints[0] === undefined ? null : redactEndpoint(endpoints[0]),
      unreachableReason: conflictError ? "host identity conflict" : null,
    },
    candidates: dedupe([...ranked.map((e) => e.rawLabel), ...endpoints]),
    expectedHostId: group.hostId,
    canonical: endpoints.map(normalizeEndpoint),
  };
}

function routeMatches(candidate: string, name: string): boolean {
  const key = routingKey(candidate);
  const trimmed = name.trim();
  return (
    key === routingKey(name) ||
    (!trimmed.includes("://") && trimmed.includes("@") && key === routingKey(`ssh://${trimmed}`))
  );
}

function candidateMatches(candidate: string, name: string): boolean {
  const key = name.trim().toLowerCase();
  if (
    routeMatches(candidate, name) ||
    candidate.toLowerCase() === key ||
    redactHostText(candidate).toLowerCase() === key
  )
    return true;
  return (
    endpointHostname(candidate) === key ||
    (candidate.includes("://") && normalizeEndpoint(candidate) === normalizeEndpoint(name))
  );
}

async function verifyRoutes(
  remote: Remote,
  names: string[],
  rexExec: RexExec,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  const explicit = remote.candidates.filter((c) => names.some((n) => candidateMatches(c, n)));
  const candidates = [...explicit, ...remote.candidates.filter((c) => !explicit.includes(c))];
  const stagger = Math.max(50, Math.min(2000, Math.floor(timeoutMs / (candidates.length + 1))));
  const deadline = Date.now() + timeoutMs;
  const race = new AbortController();
  const stop = signal ? AbortSignal.any([signal, race.signal]) : race.signal;
  let mismatch: string | null = null;
  let lastReason: string | null = null;
  const attempts = candidates.map(async (candidate, i): Promise<[string, Status] | null> => {
    await defaultSleep(i * stagger, stop);
    const left = deadline - Date.now();
    if (stop.aborted || left <= 0) return null;
    const result = await rexExec.runRex(["-S", candidate, ...STATUS_ARGS], { timeoutMs: left, signal: stop });
    if (race.signal.aborted) return null;
    const status = parseStatus(result);
    if (!status) lastReason = result.exitCode === 0 ? "unexpected `rex server status` output" : reasonOf(result, left);
    else if (!status.hostId) lastReason = "`rex server status` reported no host ID, so the host identity is unverified";
    else if (remote.expectedHostId && status.hostId !== remote.expectedHostId) {
      mismatch = `${redactHostText(candidate)} answered as host ${status.hostId}, expected ${remote.expectedHostId}`;
    } else return [candidate, status];
    return null;
  });
  const won = await Promise.any(attempts.map((p) => p.then((w) => w ?? Promise.reject(new Error("no route"))))).catch(
    () => null,
  );
  race.abort();
  return { won, mismatch: mismatch as string | null, lastReason: lastReason as string | null };
}

function localHost(label: string): FleetHost {
  let sys: string | null = null;
  try {
    sys = hostname() || null;
  } catch {
    sys = null;
  }
  const aliases = dedupe(["local", "this", label, ...(sys ? [sys, sys.replace(/\.local$/i, "")] : [])]);
  return {
    id: "local",
    label,
    aliases,
    isLocal: true,
    selector: null,
    hostId: null,
    endpoint: null,
    reachable: true,
    unreachableReason: null,
    conflictError: null,
  };
}

function selectHosts(
  requested: string[],
  local: FleetHost,
  remotes: Remote[],
  localRoutes: string[],
  listError: string | null,
) {
  const all: Array<FleetHost | Remote> = [local, ...remotes];
  const hostOf = (x: FleetHost | Remote): FleetHost => ("candidates" in x ? x.host : x);
  const privateMatch = (x: FleetHost | Remote, name: string) =>
    "candidates" in x
      ? x.candidates.some((c) => routeMatches(c, name))
      : localRoutes.some((c) => routeMatches(c, name));
  const publicMatch = (x: FleetHost | Remote, name: string) =>
    [hostOf(x).label, ...hostOf(x).aliases].some((a) => a.toLowerCase() === name.toLowerCase());
  const matches = (x: FleetHost | Remote, name: string) => publicMatch(x, name) || privateMatch(x, name);
  const unknown = requested.filter((name) => !all.some((x) => matches(x, name)));
  if (unknown.length) {
    const detail = listError ? ` (Rex hosts unavailable: ${listError})` : "";
    const message = `Unknown host${unknown.length > 1 ? "s" : ""}: ${unknown.map((n) => redactHostText(n)).join(", ")}. `;
    throw new UpdateError(
      `${message}Available: ${all.map((x) => hostOf(x).label).join(", ")}${detail}`,
      listError ? 1 : 2,
    );
  }
  const selected: Array<FleetHost | Remote> = [];
  const explicit = new Map<Remote, string[]>();
  for (const name of requested) {
    let found = all.filter((x) => matches(x, name));
    if (found.length > 1) {
      const route = found.filter((x) => privateMatch(x, name));
      found = route.length === 1 ? route : found.filter((x) => hostOf(x).label.toLowerCase() === name.toLowerCase());
      if (found.length !== 1) {
        const options = all
          .filter((x) => matches(x, name))
          .map((x) => hostOf(x).label)
          .join(", ");
        throw new UpdateError(
          `Host name "${redactHostText(name)}" is ambiguous: it matches ${options}. Use a more specific label or endpoint`,
          2,
        );
      }
    }
    const x = found[0]!;
    if ("candidates" in x) explicit.set(x, [...(explicit.get(x) ?? []), name]);
    if (!selected.includes(x)) selected.push(x);
  }
  return { selected, explicit };
}

type VerifyEnv = { rexExec: RexExec; timeoutMs: number; signal: AbortSignal | undefined; warnings: string[] };

async function verifyAll(selected: Array<Remote | FleetHost>, explicit: Map<Remote, string[]>, env: VerifyEnv) {
  const { rexExec, timeoutMs, signal, warnings } = env;
  const remotes = selected.filter((x): x is Remote => "candidates" in x && !x.host.conflictError);
  await Promise.all(
    remotes.map(async (remote) => {
      const names = explicit.get(remote) ?? [];
      const { won, mismatch, lastReason } = await verifyRoutes(remote, names, rexExec, timeoutMs, signal);
      if (won) {
        Object.assign(remote.host, {
          reachable: true,
          selector: won[0],
          hostId: won[1].hostId,
          unreachableReason: null,
        });
        if (won[1].url) remote.host.endpoint = redactEndpoint(won[1].url);
        return;
      }
      if (mismatch) warnings.push(`${remote.host.label}: ${redactSecrets(mismatch)}`);
      const fallback = signal?.aborted ? "aborted" : `timed out after ${Math.round(timeoutMs / 1000)}s`;
      remote.host.unreachableReason = mismatch
        ? "host identity mismatch (recycled endpoint)"
        : (lastReason ?? fallback);
    }),
  );
}

function mergeTwins(selected: Array<Remote | FleetHost>, local: FleetHost, warnings: string[]): FleetHost[] {
  const out: FleetHost[] = [];
  const byHostId = new Map<string, FleetHost>(local.hostId ? [[local.hostId, local]] : []);
  for (const host of selected.map((x) => ("candidates" in x ? x.host : x))) {
    const twin = host.reachable && host.hostId ? byHostId.get(host.hostId) : undefined;
    if (twin && twin !== host) {
      twin.aliases = dedupe([...twin.aliases, host.label, ...host.aliases]);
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
  return out;
}

export async function discoverFleet(
  opts: DiscoverFleetOptions,
  rexExec: RexExec = localRexExec(),
): Promise<FleetDiscovery> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const { signal } = opts;
  const warnings: string[] = [];
  const requested = opts.hosts?.length ? dedupe(parseHostsFilter(opts.hosts)) : null;
  if (opts.localOnly && requested) throw new UpdateError("--local cannot be combined with --hosts", 2);
  signal?.throwIfAborted();
  const local = localHost(opts.localLabel ?? (hostname().replace(/\.local$/i, "") || "local"));
  const statusResult = await rexExec.runRex(STATUS_ARGS, { timeoutMs, signal, env: { REX_SERVER: null } });
  signal?.throwIfAborted();
  const own = parseStatus(statusResult);
  if (own) {
    local.hostId = own.hostId;
    if (own.url) local.endpoint = redactEndpoint(own.url);
    local.aliases = dedupe([
      ...local.aliases,
      ...(own.url ? [redactEndpoint(normalizeEndpoint(own.url))] : []),
      ...(own.dns ? [own.dns] : []),
    ]);
  } else if (!opts.localOnly) {
    warnings.push(
      `Could not read the local Rex server status (${reasonOf(statusResult, timeoutMs)}); this machine's Rex identity is unknown`,
    );
  }
  if (opts.localOnly) return { hosts: [local], warnings, discoveryError: null };
  const listResult = await rexExec.runRex(["hosts", "--json"], { timeoutMs, signal });
  signal?.throwIfAborted();
  const listed = listResult.exitCode === 0 ? parseHostsList(listResult.stdout) : null;
  const listError = listed
    ? null
    : listResult.exitCode === 0
      ? "unexpected `rex hosts --json` output"
      : reasonOf(listResult, timeoutMs);
  if (listError) warnings.push(`Could not list Rex hosts (${listError}); only this machine is available`);
  warnings.push(...(listed?.warnings ?? []));
  const discoveryError = listError ? `Could not list Rex hosts (${listError}); the fleet is incomplete` : null;

  const localUrl = own?.url ? normalizeEndpoint(own.url) : null;
  const usedIds = new Set(["local"]);
  const remotes: Remote[] = [];
  const localRoutes: string[] = [];
  const atLocalUrl = new Set<Remote>();
  const conflict = (remote: Remote, message: string): void => {
    remote.host.conflictError = remote.host.conflictError ? `${remote.host.conflictError}; ${message}` : message;
    remote.host.unreachableReason = "host identity conflict";
  };
  for (const group of groupEntries(listed?.entries ?? [])) {
    const remote = toRemote(group, usedIds);
    if (local.hostId !== null && group.hostId === local.hostId && group.conflicts.length === 0) {
      local.aliases = dedupe([...local.aliases, remote.host.label, ...remote.host.aliases]);
      localRoutes.push(...remote.candidates);
      continue;
    }
    const sameUrl = localUrl !== null && remote.canonical.includes(localUrl);
    const sameDns = own?.dns != null && remote.host.aliases.some((a) => a.toLowerCase() === own.dns);
    const label = `Rex host "${remote.host.label}" uses this machine's address`;
    if (sameUrl && group.hostId !== null && local.hostId !== null)
      conflict(remote, `${label} but reports host ID ${group.hostId}, not ${local.hostId}`);
    else if ((sameUrl || sameDns) && local.hostId === null) {
      conflict(
        remote,
        `${label}, but this machine's Rex host ID is unknown, so it cannot be verified as a different machine`,
      );
    } else if (sameUrl) atLocalUrl.add(remote);
    remotes.push(remote);
  }
  for (const r of remotes) if (r.host.conflictError) warnings.push(r.host.conflictError);
  const { selected, explicit } = requested
    ? selectHosts(requested, local, remotes, localRoutes, listError)
    : { selected: [local, ...remotes], explicit: new Map<Remote, string[]>() };

  await verifyAll(selected, explicit, { rexExec, timeoutMs, signal, warnings });
  signal?.throwIfAborted();
  for (const remote of atLocalUrl) {
    if (!remote.host.reachable || remote.host.hostId === local.hostId) continue;
    const message = `Rex host "${remote.host.label}" uses this machine's address but answered as host ${remote.host.hostId}, not ${local.hostId}`;
    Object.assign(remote.host, { reachable: false, selector: null });
    conflict(remote, message);
    warnings.push(message);
  }
  return { hosts: mergeTwins(selected, local, warnings), warnings, discoveryError };
}
