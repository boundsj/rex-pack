import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { writeFileAtomic } from "./fs.ts";
import { isExecutableFile } from "./process.ts";
import { entry, privateEntry, type RexlingPaths, takeSingleton } from "./rexling-paths.ts";

export const REXLING_WORKER_PROTOCOL = 2;

export interface DrainStatus {
  allowed: boolean;
  reasons: string[];
  workingTurns: number;
  pendingRequests: number;
  unresolvedOperations: number;
  idleWorkers: number;
  unopenedWorkers: number;
  incompatibleWorkers: number;
}

const ZERO_DRAIN: DrainStatus = {
  allowed: true,
  reasons: [],
  workingTurns: 0,
  pendingRequests: 0,
  unresolvedOperations: 0,
  idleWorkers: 0,
  unopenedWorkers: 0,
  incompatibleWorkers: 0,
};

function count(db: DatabaseSync, sql: string, ...params: (string | number)[]): number {
  const row = db.prepare(sql).get(...params) as { n?: unknown } | undefined;
  return typeof row?.n === "number" ? row.n : 0;
}

export function npmVersionForNode(node: string) {
  const bin = dirname(node);
  if (!isExecutableFile(join(bin, "npm"))) return null;
  const path = join(bin, "../lib/node_modules/npm/package.json");
  const stat = entry(path);
  if (!stat?.isFile() || stat.size > 1_048_576) return null;
  try {
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    return manifest.name === "npm" && typeof manifest.version === "string" && /^\d+\.\d+\.\d+$/.test(manifest.version)
      ? (manifest.version as string)
      : null;
  } catch {
    return null;
  }
}

// SAFETY: Read-only drain guard shared by `rex-pack update --only rex-pack` and `rex-pack rexling update`.
// Allows updates with idle or unopened preloaded workers (protocol N / N-1), blocks on working turns,
// pending decisions, unresolved/unknown operations, incompatible worker protocol, live service with
// missing/unverified DB, or unreadable/corrupt DB. Never writes to disk.
export function inspectRexlingDrain(paths: RexlingPaths, live = false): DrainStatus {
  const file = join(paths.state, "reader.sqlite");
  const existing = privateEntry(file);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (privateEntry(file + suffix) && !existing) {
      return { ...ZERO_DRAIN, allowed: false, reasons: ["unknown_state"] };
    }
  }
  if (!existing) {
    if (live) return { ...ZERO_DRAIN, allowed: false, reasons: ["unknown_state"] };
    if (privateEntry(paths.installation)) {
      try {
        JSON.parse(readFileSync(paths.installation, "utf8"));
      } catch {
        return { ...ZERO_DRAIN, allowed: false, reasons: ["unknown_state"] };
      }
    }
    return { ...ZERO_DRAIN };
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const workingTurns = count(
      db,
      "SELECT count(*) n FROM threads WHERE state IN ('working','cancelling','starting') OR active_turn_id IS NOT NULL",
    );
    const unknownThreads = count(
      db,
      "SELECT count(*) n FROM threads WHERE state NOT IN ('idle','unavailable','ended','working','cancelling','starting')",
    );
    const pendingRequests = count(db, "SELECT count(*) n FROM requests WHERE state='open'");
    const unresolvedOperations = count(db, "SELECT count(*) n FROM operations WHERE status IN ('pending','unknown')");
    const incompatibleWorkers = count(
      db,
      "SELECT count(*) n FROM bindings WHERE ended_at IS NULL AND worker_protocol IS NOT NULL AND worker_protocol NOT IN (?,?)",
      REXLING_WORKER_PROTOCOL,
      REXLING_WORKER_PROTOCOL - 1,
    );
    const idleWorkers = count(
      db,
      `SELECT count(*) n FROM threads t JOIN bindings b ON b.reader_id=t.reader_id AND b.generation=t.binding
       WHERE b.ended_at IS NULL AND t.state='idle' AND t.active_turn_id IS NULL AND b.worker_protocol IN (?,?)`,
      REXLING_WORKER_PROTOCOL,
      REXLING_WORKER_PROTOCOL - 1,
    );
    const unopenedWorkers = count(
      db,
      `SELECT count(*) n FROM threads t JOIN bindings b ON b.reader_id=t.reader_id AND b.generation=t.binding
       WHERE b.ended_at IS NULL AND b.worker_protocol IS NULL AND t.state NOT IN ('working','cancelling','starting') AND t.active_turn_id IS NULL`,
    );
    const reasons: string[] = [];
    if (workingTurns > 0) reasons.push("working_turns");
    if (pendingRequests > 0) reasons.push("pending_decisions");
    if (unresolvedOperations > 0) reasons.push("unknown_operations");
    if (unknownThreads > 0) reasons.push("unknown_state");
    if (incompatibleWorkers > 0) reasons.push("incompatible_worker_protocol");
    return {
      allowed: reasons.length === 0,
      reasons,
      workingTurns,
      pendingRequests,
      unresolvedOperations,
      idleWorkers,
      unopenedWorkers,
      incompatibleWorkers,
    };
  } catch {
    return { ...ZERO_DRAIN, allowed: false, reasons: ["unknown_state"] };
  } finally {
    db?.close();
  }
}

export function drainBlockMessage(status: DrainStatus): string {
  return `Rexling Reader cannot update yet (${status.reasons.join(", ")}). Let active turns and pending decisions finish first.`;
}

export function assertRexlingDrainAllowed(paths: RexlingPaths, live = false): DrainStatus {
  const status = inspectRexlingDrain(paths, live);
  if (!status.allowed) throw Object.assign(new Error(drainBlockMessage(status)), { code: "upgrade_busy" });
  return status;
}

export function assertRexlingStoppedForSelfUpdate(paths: RexlingPaths): DrainStatus {
  const live = Boolean(privateEntry(paths.lease));
  const status = assertRexlingDrainAllowed(paths, live);
  if (live) {
    throw Object.assign(
      new Error("Rexling companion is running. Stop Rexling before running rex-pack update --only rex-pack."),
      { code: "upgrade_busy" },
    );
  }
  return status;
}

export function withSelfUpdateLock<T>(paths: RexlingPaths, dryRun: boolean, work: () => T): T {
  assertRexlingStoppedForSelfUpdate(paths);
  const configured = Boolean(privateEntry(paths.installation) || privateEntry(join(paths.state, "reader.sqlite")));
  if (dryRun || !configured) return work();
  if (!privateEntry(paths.runtime, "directory")) {
    throw Object.assign(new Error("Rexling runtime directory is missing. Check rexling status before updating."), {
      code: "upgrade_busy",
    });
  }
  let release: ReturnType<typeof takeSingleton>;
  try {
    release = takeSingleton(paths);
  } catch {
    throw Object.assign(
      new Error("Rexling coordinator lock is held. Stop Rexling before running rex-pack update --only rex-pack."),
      { code: "upgrade_busy" },
    );
  }
  try {
    assertRexlingStoppedForSelfUpdate(paths);
    return work();
  } finally {
    release();
  }
}

export async function withTransactionalUpdate<T>(
  paths: RexlingPaths,
  plist: string | null,
  work: () => Promise<T>,
  onRollback?: () => Promise<void>,
): Promise<T> {
  const savedInstall = privateEntry(paths.installation) ? readFileSync(paths.installation, "utf8") : null;
  const loginPath = plist === paths.login ? paths.login : null;
  const savedLogin = loginPath && privateEntry(loginPath) ? readFileSync(loginPath, "utf8") : null;
  try {
    return await work();
  } catch (error) {
    try {
      if (savedInstall !== null) writeFileAtomic(paths.installation, savedInstall);
      else if (privateEntry(paths.installation)) rmSync(paths.installation);
      if (loginPath) {
        if (savedLogin !== null) writeFileAtomic(loginPath, savedLogin);
        else if (privateEntry(loginPath)) rmSync(loginPath);
      }
      await onRollback?.();
    } catch {
      void 0;
    }
    throw error;
  }
}
