// Direct access to a lock registry (locks.sqlite) for tests: seed claims a crashed or foreign holder
// would leave, and age existing ones. Production code goes through src/sys/locks.ts only.
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LOCK_REGISTRY_FILE, type LockTarget, lockKey, readLockClaim, takeLockSync } from "../../src/sys/locks.ts";

function registry(target: LockTarget): { db: DatabaseSync; name: string } {
  const key = lockKey(target);
  // Taking and releasing the lock once makes sure the file and table exist.
  if (readLockClaim(key) === null) takeLockSync(key)();
  return {
    db: new DatabaseSync(join(realpathSync(key.registry), LOCK_REGISTRY_FILE), { timeout: 5000 }),
    name: key.name,
  };
}

/** Move the key's current claim's acquisition time `ageMs` into the past. */
export function backdateClaim(target: LockTarget, ageMs: number): void {
  const { db, name } = registry(target);
  try {
    const changed = db.prepare("UPDATE claims SET acquired_at = ? WHERE lock_key = ?").run(Date.now() - ageMs, name);
    if (Number(changed.changes) !== 1) throw new Error(`no claim to backdate for ${name}`);
  } finally {
    db.close();
  }
}

/** Write a claim as another holder would have left it. Replaces any current claim for the key. */
export function seedClaim(
  target: LockTarget,
  claim: { pid: number; startedAt?: string | null; ageMs: number },
): bigint {
  const { db, name } = registry(target);
  try {
    db.prepare("DELETE FROM claims WHERE lock_key = ?").run(name);
    const statement = db.prepare(
      "INSERT INTO claims (lock_key, pid, started_at, acquired_at, token) VALUES (?, ?, ?, ?, 'seeded')",
    );
    statement.setReadBigInts(true);
    return BigInt(statement.run(name, claim.pid, claim.startedAt ?? null, Date.now() - claim.ageMs).lastInsertRowid);
  } finally {
    db.close();
  }
}

/** Remove the key's claim behind its holder's back, as a broken tool might. */
export function dropClaim(target: LockTarget): void {
  const { db, name } = registry(target);
  try {
    db.prepare("DELETE FROM claims WHERE lock_key = ?").run(name);
  } finally {
    db.close();
  }
}

/** The registry file a lock's row lives in. */
export function registryFile(target: LockTarget): string {
  const key = lockKey(target);
  return join(realpathSync(key.registry), LOCK_REGISTRY_FILE);
}

/**
 * The key's row through a plain read-write connection, as the next writer sees it: opening it rolls
 * back a hot journal a killed writer left.
 */
export function rawClaim(target: LockTarget): { claimId: bigint; pid: unknown; token: string } | null {
  const key = lockKey(target);
  const db = new DatabaseSync(registryFile(key), { timeout: 5000 });
  try {
    const statement = db.prepare("SELECT claim_id, pid, token FROM claims WHERE lock_key = ?");
    statement.setReadBigInts(true);
    const row = statement.get(key.name) as { claim_id: bigint; pid: unknown; token: string } | undefined;
    return row ? { claimId: row.claim_id, pid: row.pid, token: row.token } : null;
  } finally {
    db.close();
  }
}
