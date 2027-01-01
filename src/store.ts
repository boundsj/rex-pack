// Job metadata in one local SQLite file. node:sqlite is release candidate, so all access stays here.
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { Failure } from "./protocol/session.ts";

// blocked: waiting on a person; waiting: the host waits out a usage limit; no_result: done without a result file
const ACTIVE = ["launching", "running", "blocked", "waiting"] as const;
export const JobStatus = z.enum([...ACTIVE, "done", "no_result", "error", "exited", "cancelled"]);
export type JobStatus = z.infer<typeof JobStatus>;

const nullString = () => z.string().nullable().default(null);
const nullStrings = <K extends string>(...keys: K[]) =>
  Object.fromEntries(keys.map((key) => [key, nullString()])) as Record<K, ReturnType<typeof nullString>>;

export const Job = z.object({
  id: z.string(),
  parent_block: z.string(),
  block_id: z.string().nullable(),
  provider: z.string(), // the worker kind (claude, codex, agy, grok, opencode, pi, muse, dsh)
  // the model passed to the CLI, or "cli-default"; host jobs record the model the provider reported
  model: z.string(),
  label: z.string(),
  workdir: z.string(),
  job_dir: z.string(),
  status: JobStatus,
  detail: z.string().nullable(),
  created_at: z.string(),
  sent_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  transport: z.enum(["pane", "host"]).default("pane"),
  turn: z.int().positive().nullable().default(null),
  command_id: z.string().nullable().default(null),
  pending_command_id: z.string().nullable().default(null),
  event_seq: z.int().nonnegative().default(0),
  failure: Failure.nullable().default(null),
  // worktree origin; requested effort/speed and the provider-reported speed; cancel time; worker alias; resume ID
  ...nullStrings("origin_dir", "branch", "base_commit", "effort", "requested_speed", "speed", "speed_note"),
  ...nullStrings("cancel_requested_at", "worker_name", "native_session_id"),
  // Retry settings resolved at launch. Null (older rows) means the default, true.
  retry_usage_limits: z.boolean().nullable().default(null),
  retry_after_interruption: z.boolean().nullable().default(null),
  // The host epoch whose observation produced this row state; fences writers from an older epoch.
  host_epoch: z.int().positive().nullable().default(null),
  ...nullStrings("reset_at", "wait_reason", "interruption_reason"),
  // Set when rex-pack could not tell what became of the work, so nothing resumes or closes it by itself.
  held_for_inspection: z.boolean().default(false),
  // The parent's durable identity (REX_PACK_PARENT_ID, else REX_SESSION) and launching job, for recovery.
  ...nullStrings("parent_identity", "parent_job_id"),
  ...nullStrings("worker_session", "worker_parent", "opened_at"),
  worktree_root: nullString(),
});
export type Job = z.infer<typeof Job>;

const ADDED_COLUMNS = (
  "origin_dir TEXT|branch TEXT|base_commit TEXT|transport TEXT NOT NULL DEFAULT 'pane'|turn INTEGER|command_id TEXT|" +
  "pending_command_id TEXT|event_seq INTEGER NOT NULL DEFAULT 0|failure TEXT|effort TEXT|requested_speed TEXT|" +
  "speed TEXT|speed_note TEXT|cancel_requested_at TEXT|worker_name TEXT|native_session_id TEXT|" +
  "retry_usage_limits INTEGER|retry_after_interruption INTEGER|host_epoch INTEGER|reset_at TEXT|wait_reason TEXT|" +
  "interruption_reason TEXT|held_for_inspection INTEGER|parent_identity TEXT|parent_job_id TEXT|worker_session TEXT|" +
  "worker_parent TEXT|opened_at TEXT|worktree_root TEXT"
).split("|");

const BOOLEAN_COLUMNS = ["retry_usage_limits", "retry_after_interruption", "held_for_inspection"] as const;
const COLUMNS = Object.keys(Job.shape);
const INSERT = `INSERT INTO jobs (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map((col) => `:${col}`).join(", ")})`;
const INSERT_DEFAULTS = { ...Object.fromEntries(COLUMNS.map((col) => [col, null])), held_for_inspection: 0 };

type JobFields = Partial<Omit<Job, "id">>;
interface UpdateGuard {
  turn: Job["turn"];
  maxSeq: number;
  statuses?: readonly JobStatus[];
  pendingCommandId?: string | null;
  hostEpoch?: number | null;
}

function encodeFields(fields: JobFields): Record<string, SQLInputValue> {
  const { failure, ...rest } = fields;
  const out: Record<string, unknown> = rest;
  if (failure !== undefined) out.failure = failure === null ? null : JSON.stringify(failure);
  for (const col of BOOLEAN_COLUMNS) {
    const value = fields[col];
    if (value === undefined) delete out[col];
    else out[col] = value === null ? null : Number(value);
  }
  return out as Record<string, SQLInputValue>;
}

function decodeJob(row: Record<string, unknown>): Job {
  const failure = typeof row.failure === "string" ? JSON.parse(row.failure) : row.failure;
  const decoded: Record<string, unknown> = { ...row, failure };
  for (const col of BOOLEAN_COLUMNS) {
    const value = row[col];
    if (typeof value === "number" || typeof value === "bigint") decoded[col] = Number(value) !== 0;
  }
  decoded.held_for_inspection ??= false;
  return Job.parse(decoded);
}

export class Store {
  private db: DatabaseSync;

  // Read-only, for previews: no journal-mode change or migration (SQLite may still create -shm/-wal sidecars).
  static readOnly(path: string): Store {
    const store = Object.create(Store.prototype) as Store;
    store.db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
    return store;
  }

  constructor(path: string) {
    // busy_timeout first: parallel `rex-pack launch` processes open the file at the same moment.
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec(`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, parent_block TEXT NOT NULL, block_id TEXT,
        provider TEXT NOT NULL, model TEXT NOT NULL, label TEXT NOT NULL, workdir TEXT NOT NULL, job_dir TEXT NOT NULL,
        status TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL, sent_at TEXT, finished_at TEXT);`);
    // Lock before reading the columns so concurrent openers cannot migrate the same column.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const info = this.db.prepare("PRAGMA table_info(jobs)").all();
      const have = new Set(info.map((col) => col.name));
      for (const added of ADDED_COLUMNS) {
        if (!have.has(added.split(" ")[0])) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${added}`);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      this.db.close();
      throw error;
    }
  }

  insert(job: Job): void {
    this.db.prepare(INSERT).run({ ...INSERT_DEFAULTS, ...encodeFields(job), id: job.id });
  }

  update(id: string, fields: JobFields): Job {
    return this.updateWhere(id, fields, "", []);
  }

  /** Compare against the current row in the UPDATE so a stale observation cannot win a race. */
  updateIf(id: string, { turn, maxSeq, statuses, pendingCommandId, hostEpoch }: UpdateGuard, fields: JobFields): Job {
    const statusGuard = statuses ? ` AND status IN (${statuses.map(() => "?").join(", ")})` : "";
    const pendingGuard = pendingCommandId === undefined ? "" : " AND pending_command_id IS ?";
    // INVARIANT: a writer that observed epoch N never overwrites a row a newer epoch wrote; null matches only null.
    const epochGuard = hostEpoch == null ? "" : " AND (host_epoch IS NULL OR host_epoch <= ?)";
    const guards = `${statusGuard}${pendingGuard}${hostEpoch === null ? " AND host_epoch IS NULL" : epochGuard}`;
    const params = [turn, maxSeq, ...(statuses ?? []), ...(pendingCommandId === undefined ? [] : [pendingCommandId])];
    if (hostEpoch != null) params.push(hostEpoch);
    return this.updateWhere(id, fields, ` AND turn IS ? AND event_seq <= ? AND status != 'cancelled'${guards}`, params);
  }

  private updateWhere(id: string, fields: JobFields, condition: string, params: SQLInputValue[]): Job {
    const entries = Object.entries(encodeFields(fields));
    if (entries.length) {
      const set = entries.map(([key]) => `${key} = ?`).join(", ");
      this.db
        .prepare(`UPDATE jobs SET ${set} WHERE id = ?${condition}`)
        .run(...entries.map(([, value]) => value), id, ...params);
    }
    return this.get(id);
  }

  get(id: string): Job {
    const row = this.db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id);
    if (!row) throw new Error(`no job ${id}`);
    return decodeJob(row);
  }

  list(parentBlock?: string): Job[] {
    const rows = parentBlock
      ? this.db.prepare(`SELECT * FROM jobs WHERE parent_block = ? ORDER BY created_at`).all(parentBlock)
      : this.db.prepare(`SELECT * FROM jobs ORDER BY created_at`).all();
    return rows.map(decodeJob);
  }

  // Launch order can differ from the order in which workers acquire the layout lock.
  layoutBlocks(parent: string, skip: string): string[] {
    return this.db
      .prepare(`SELECT block_id FROM jobs
      WHERE COALESCE(worker_parent, parent_block) = ? AND id != ? AND block_id IS NOT NULL
      AND (worker_session IS NULL OR worker_parent IS NOT NULL)
      ORDER BY COALESCE(opened_at, created_at) DESC, rowid DESC`)
      .all(parent, skip)
      .map((row) => String(row.block_id));
  }

  snapshot(id: string): Record<string, SQLInputValue> | null {
    const row = this.db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id);
    return (row as Record<string, SQLInputValue> | undefined) ?? null;
  }

  static decode(row: Record<string, unknown>): Job {
    return decodeJob(row);
  }

  /** Delete the row only if every column still matches its snapshot() (the row as stored). */
  deleteIfUnchanged(snapshot: Record<string, SQLInputValue>): boolean {
    const columns = Object.keys(snapshot);
    if (!columns.every((col) => /^[a-z_]+$/.test(col))) throw new Error("unexpected column name");
    const { changes } = this.db
      .prepare(`DELETE FROM jobs WHERE ${columns.map((col) => `${col} IS ?`).join(" AND ")}`)
      .run(...columns.map((col) => snapshot[col] ?? null));
    return Number(changes) === 1;
  }

  /** VACUUM, then fold the WAL in. False when a reader kept the checkpoint from finishing. */
  vacuum(): boolean {
    this.db.exec("VACUUM");
    const result = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    return Number(result?.busy ?? 1) === 0;
  }

  close(): void {
    this.db.close();
  }
}
