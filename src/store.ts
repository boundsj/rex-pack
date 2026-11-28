// Job metadata in one local SQLite file. node:sqlite is release candidate, so all access stays here.
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

export const JobStatus = z.enum([
  "launching", // pane being opened
  "running", // prompt sent, turn in progress
  "blocked", // waiting on a person (permission, question, startup dialog)
  "done", // turn finished and result file present
  "no_result", // turn finished but the worker wrote no result file
  "error", // agent reported an error, or the driver failed
  "exited", // the agent process is gone
  "cancelled",
]);
export type JobStatus = z.infer<typeof JobStatus>;

export const Job = z.object({
  id: z.string(),
  parent_block: z.string(),
  block_id: z.string().nullable(),
  provider: z.string(), // the worker kind rex-pack drove (claude, codex, agy, grok, muse)
  model: z.string(), // the model passed to the CLI, or "cli-default"
  label: z.string(),
  workdir: z.string(),
  job_dir: z.string(),
  status: JobStatus,
  detail: z.string().nullable(),
  created_at: z.string(),
  sent_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  // Set when rex-pack made a worktree for the job (workdir is then that worktree).
  origin_dir: z.string().nullable().default(null),
  branch: z.string().nullable().default(null),
  base_commit: z.string().nullable().default(null),
});
export type Job = z.infer<typeof Job>;

const ADDED_COLUMNS = ["origin_dir", "branch", "base_commit"] as const;

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    // busy_timeout first: parallel `rex-pack launch` processes open the file at the same moment.
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        parent_block TEXT NOT NULL,
        block_id TEXT,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        label TEXT NOT NULL,
        workdir TEXT NOT NULL,
        job_dir TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT,
        finished_at TEXT
      );
    `);
    const have = new Set((this.db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>).map((c) => c.name));
    for (const col of ADDED_COLUMNS) if (!have.has(col)) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${col} TEXT`);
  }

  insert(job: Job): void {
    this.db
      .prepare(
        `INSERT INTO jobs (id, parent_block, block_id, provider, model, label, workdir, job_dir, status, detail, created_at, sent_at, finished_at, origin_dir, branch, base_commit)
         VALUES (:id, :parent_block, :block_id, :provider, :model, :label, :workdir, :job_dir, :status, :detail, :created_at, :sent_at, :finished_at, :origin_dir, :branch, :base_commit)`,
      )
      .run(job);
  }

  update(id: string, fields: Partial<Omit<Job, "id">>): Job {
    const keys = Object.keys(fields);
    if (keys.length) {
      const set = keys.map((k) => `${k} = :${k}`).join(", ");
      this.db.prepare(`UPDATE jobs SET ${set} WHERE id = :id`).run({ ...fields, id } as Record<string, string | null>);
    }
    return this.get(id);
  }

  get(id: string): Job {
    const row = this.db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id);
    if (!row) throw new Error(`no job ${id}`);
    return Job.parse(row);
  }

  list(parentBlock?: string): Job[] {
    const rows = parentBlock
      ? this.db.prepare(`SELECT * FROM jobs WHERE parent_block = ? ORDER BY created_at`).all(parentBlock)
      : this.db.prepare(`SELECT * FROM jobs ORDER BY created_at`).all();
    return rows.map((r) => Job.parse(r));
  }

  close(): void {
    this.db.close();
  }
}
