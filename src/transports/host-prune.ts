// What prune needs to know about a host folder: whether any epoch's host or provider may still run,
// when its job last did anything, and how to remove the folder safely.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readEvents } from "../host/eventlog.ts";
import {
  claimedEpochs,
  eventsForEpoch,
  type HostLease,
  hostLiveness,
  legacyLiveHost,
  readEpochClaim,
  readHostLease,
  withLeaseLock,
} from "../host/state.ts";
import { type Ctx, errorText } from "../lifecycle.ts";
import type { LogEvent } from "../protocol/host.ts";
import type { Job } from "../store.ts";
import { endedStatus, endOf, groupGone, providerExitUnconfirmed, unlinkHostSocket } from "./host-channel.ts";

export interface HostEvidence {
  events: LogEvent[];
  /** The epoch the lease named when the folder was judged (1 for a folder from before leases). */
  epoch: number;
  /** The newest epoch any claim or the lease named when judged, or 0 when none had. */
  newest: number;
  live: string | null;
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

const newestEpoch = (hostDir: string, lease: HostLease | null) =>
  Math.max(0, lease?.epoch ?? 0, claimedEpochs(hostDir).at(-1) ?? 0);

/** Why the newest claimant or the lease owner, of any protocol, may still run; null when none may. */
export function ownerReason(hostDir: string): string | null {
  try {
    const newest = claimedEpochs(hostDir).at(-1);
    const owners = [newest === undefined ? null : readEpochClaim(hostDir, newest), readHostLease(hostDir)];
    for (const owner of owners) {
      const liveness = owner ? hostLiveness(owner) : "dead";
      if (liveness === "alive") return `host epoch ${owner!.epoch} is still running`;
      if (liveness === "unknown") return `host epoch ${owner!.epoch} could not be confirmed stopped`;
    }
  } catch (error) {
    return `host lease can't be read: ${errorText(error)}`;
  }
  return null;
}

/** PROTOCOL: the one pre-v3 gate prune applies: a live older host keeps its folder. */
function legacyReason(hostDir: string): string | null {
  try {
    const legacy = legacyLiveHost(hostDir);
    if (!legacy) return null;
    const pid = Number.isInteger(legacy.pid) ? `process ${legacy.pid}` : "a process that can't be identified";
    return `a host from an older rex-pack (${pid}) may still be running`;
  } catch (error) {
    return `host folder can't be checked for a running older host: ${errorText(error)}`;
  }
}

/** Read-only look at a host folder; every epoch's host and provider group is judged from its own events. */
export function hostEvidence(hostDir: string): HostEvidence {
  let lease: HostLease | null;
  let newest: number;
  try {
    lease = readHostLease(hostDir);
    newest = newestEpoch(hostDir, lease);
  } catch (error) {
    return { events: [], epoch: 1, newest: 0, live: `host lease can't be read: ${errorText(error)}` };
  }
  const epoch = lease?.epoch ?? 1;
  const owner = legacyReason(hostDir) ?? ownerReason(hostDir);
  if (owner) return { events: [], epoch, newest, live: owner };
  let events: LogEvent[];
  try {
    events = readEvents(hostDir);
  } catch (error) {
    return { events: [], epoch, newest, live: `host log can't be read: ${errorText(error)}` };
  }
  const keep = (live: string) => ({ events, epoch, newest, live });
  const epochs = new Set<number>([1]);
  for (const event of events) if (event.type === "host.started") epochs.add(event.epoch);
  for (const n of [...epochs].sort((a, b) => b - a)) {
    const scoped = eventsForEpoch(events, n);
    const started = scoped.find((event) => event.type === "host.started");
    const liveness = started ? hostLiveness(started) : "dead";
    if (liveness === "alive") return keep("host process is still running");
    if (liveness === "unknown") return keep("host process could not be confirmed stopped");
    if (providerExitUnconfirmed(scoped)) return keep("provider exit is unconfirmed");
    const group = scoped.findLast((event) => event.type === "provider.spawned");
    if (group && !groupGone(group.pgid)) return keep(`provider process group ${group.pgid} is still running`);
  }
  return { events, epoch, newest, live: null };
}

/** Why a folder judged at `epoch` (newest claim `newest`) now belongs to a newer epoch, or null. */
export function newerEpoch(hostDir: string, epoch: number, newest: number): string | null {
  try {
    const current = readHostLease(hostDir);
    const lease = current?.epoch ?? 1;
    if (lease !== epoch) return `host epoch ${lease} took over during prune`;
    const claimed = claimedEpochs(hostDir).at(-1);
    if (claimed !== undefined && claimed > newest) return `host epoch ${claimed} claimed the job during prune`;
    const now = newestEpoch(hostDir, current);
    if (now > newest) return `host epoch ${now} claimed the job during prune`;
  } catch (error) {
    return `host lease can't be read: ${errorText(error)}`;
  }
  return null;
}

/** Why the folder must stay after all, checked again right before it is removed. */
export const recheckHost = (hostDir: string, epoch: number, newest: number) =>
  newerEpoch(hostDir, epoch, newest) ?? legacyReason(hostDir) ?? ownerReason(hostDir);

/** Remove the judged epoch's dead host socket, if no newer epoch claimed the folder. */
export function removeDeadSocket(hostDir: string, events: LogEvent[], epoch: number): void {
  if ((readHostLease(hostDir)?.epoch ?? 1) !== epoch) throw new Error(`a newer host epoch claimed ${hostDir}`);
  const started = eventsForEpoch(events, epoch).find((event) => event.type === "host.started");
  if (started) unlinkHostSocket(hostDir, started);
}

/** A host job's status and last activity as its log shows them, or why prune must keep it. */
export function pruneInspection(ctx: Ctx, job: Job, at: number) {
  const hostDir = join(ctx.stateDir, "hosts", job.id);
  const { events, live, epoch, newest } = hostEvidence(hostDir);
  if (live) return { keep: live, status: job.status };
  const accepted = events.filter((event) => event.type === "turn.accepted");
  const ended = (turn: number) => endOf(events, turn);
  let latest = Math.max(job.turn ?? 0, ...accepted.map((event) => event.turn));
  if (job.pending_command_id) {
    const id = job.pending_command_id;
    const mine = accepted.find((event) => event.by === "cli" && event.commandId === id);
    const steered = mine ? undefined : events.find((e) => e.type === "turn.steered" && e.commandId === id);
    const turn = mine?.turn ?? (steered?.type === "turn.steered" ? steered.turn : undefined);
    if (turn === undefined || !ended(turn)) return { keep: "a send to this job is unfinished", status: job.status };
    latest = Math.max(latest, turn);
  }
  const waited = events.findLast((event) => event.type === "turn.waiting");
  if (waited?.type === "turn.waiting" && !ended(waited.turn) && !accepted.some((event) => event.turn > waited.turn)) {
    return { keep: `turn ${waited.turn} is waiting to retry`, status: "waiting" as const };
  }
  let status = job.status;
  const last = ended(latest);
  if (latest > (job.turn ?? 0) || status === "running" || status === "blocked" || status === "waiting") {
    if (!last) {
      const why = latest > (job.turn ?? 0) ? `turn ${latest} from the worker pane has not ended` : `job is ${status}`;
      return { keep: why, status: job.status };
    }
    status = endedStatus(last);
  }
  for (const event of events) at = Math.max(at, Date.parse(event.at));
  return {
    status,
    at,
    recheck: () => recheckHost(hostDir, epoch, newest),
    ...(existsSync(hostDir) ? { locked: <T>(work: () => T) => withLeaseLock(hostDir, work) } : {}),
    folders: () => {
      try {
        removeDeadSocket(hostDir, readEvents(hostDir), epoch);
      } catch (error) {
        if (!missing(error)) {
          const why = `${hostDir}: its socket could not be removed, so the folder is kept for a later prune: ${errorText(error)}`;
          return { remove: [], error: why };
        }
      }
      return { remove: [hostDir] };
    },
  };
}
