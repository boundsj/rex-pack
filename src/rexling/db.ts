import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { Bid, type MethodParams, Sid, Start, Thread, Time, Uuid } from "../protocol/rexling-v1.ts";
import { writeFileExclusive } from "../sys/fs.ts";
import { privateEntry, type RexlingPaths } from "../sys/rexling-paths.ts";
import { MutationStore } from "./mutation-store.ts";
import { ServiceError } from "./service-error.ts";
import { readInstallation } from "./store.ts";

const schema = `
CREATE TABLE meta (
  schema_version INTEGER PRIMARY KEY CHECK(schema_version=1), host_id TEXT NOT NULL, account_id TEXT NOT NULL,
  incarnation TEXT NOT NULL, change_no INTEGER NOT NULL, epoch INTEGER NOT NULL
) STRICT;
CREATE TABLE threads (
  reader_id TEXT PRIMARY KEY, start_id TEXT NOT NULL UNIQUE, provider TEXT NOT NULL, project TEXT NOT NULL,
  session_id TEXT, block_id TEXT, conversation_id TEXT, state TEXT NOT NULL, reason TEXT,
  requested_json TEXT NOT NULL, effective_json TEXT NOT NULL, active_turn_id TEXT, binding INTEGER NOT NULL,
  meta_revision INTEGER NOT NULL, created_at TEXT NOT NULL, last_activity_at TEXT NOT NULL
) STRICT;
CREATE TABLE bindings (
  reader_id TEXT REFERENCES threads(reader_id), generation INTEGER, session_id TEXT, block_id TEXT,
  worker_instance TEXT NOT NULL UNIQUE, reconnect_verifier TEXT, pid INTEGER, started_at TEXT,
  worker_protocol INTEGER, verified_at TEXT, ended_at TEXT, PRIMARY KEY(reader_id,generation)
) STRICT;
CREATE UNIQUE INDEX live_reader ON bindings(reader_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX live_pane ON bindings(session_id,block_id) WHERE ended_at IS NULL;
CREATE TABLE operations (
  account_id TEXT, operation_id TEXT, method TEXT NOT NULL, device_id TEXT NOT NULL,
  reader_id TEXT, binding INTEGER, state TEXT, status TEXT NOT NULL, reason TEXT, updated_at TEXT NOT NULL,
  scope_json TEXT, PRIMARY KEY(account_id,operation_id),
  FOREIGN KEY(reader_id,binding) REFERENCES bindings(reader_id,generation)
) STRICT;
CREATE TABLE requests (
  reader_id TEXT, request_id TEXT, seq INTEGER, binding INTEGER NOT NULL, turn_id TEXT, kind TEXT NOT NULL,
  state TEXT NOT NULL, winning_operation_id TEXT, disposition TEXT, opened_at TEXT NOT NULL, expires_at TEXT,
  PRIMARY KEY(reader_id,request_id,seq), FOREIGN KEY(reader_id,binding) REFERENCES bindings(reader_id,generation)
) STRICT;
CREATE TABLE changes (
  change_no INTEGER PRIMARY KEY, incarnation TEXT NOT NULL, reader_id TEXT REFERENCES threads(reader_id),
  binding INTEGER NOT NULL, meta_revision INTEGER NOT NULL, change TEXT NOT NULL, at TEXT NOT NULL
) STRICT;`;

const columns = `reader_id readerId, start_id startId, provider, project, session_id sessionId, block_id blockId,
  conversation_id conversationId, state, reason, requested_json requested, effective_json effective,
  active_turn_id activeTurnId, binding, meta_revision metaRevision, last_activity_at lastActivityAt`;
const now = () => new Date().toISOString();
const unavailable = () => new ServiceError("storage_unavailable", "Reader metadata unavailable.");
type Input = MethodParams<"threads.start">;
export type Pane = { sessionId: string; blockId: string };
export type WorkerProof = Pane & {
  instanceId: string;
  pid: number;
  startedAt: string;
  protocol: number;
  verifier: string;
};

function decode(row: Record<string, unknown>) {
  return Thread.parse({
    ...row,
    title: null,
    actions: [],
    requested: JSON.parse(String(row.requested)),
    effective: JSON.parse(String(row.effective)),
  });
}

function scope({ provider, project, placement, selection }: Input) {
  const target =
    placement.kind === "new_session"
      ? { kind: placement.kind, label: placement.label && createHash("sha256").update(placement.label).digest("hex") }
      : placement;
  return JSON.stringify({ provider, project, target, selection });
}

function open(paths: RexlingPaths, hostId: string, accountId: string) {
  const file = join(paths.state, "reader.sqlite");
  let db: DatabaseSync | undefined;
  const previous = process.umask(0o077);
  try {
    if (!privateEntry(paths.state, "directory")) throw unavailable();
    const existing = privateEntry(file);
    for (const suffix of ["-wal", "-shm", "-journal"])
      if (privateEntry(file + suffix) && !existing) throw unavailable();
    if (!existing) writeFileExclusive(file, "");
    else if (!existing.size) throw unavailable();
    db = new DatabaseSync(file);
    if (
      existing &&
      (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok" || db.prepare("PRAGMA foreign_key_check").get())
    )
      throw unavailable();
    if (db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode !== "wal") throw unavailable();
    db.exec("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    if (!existing) {
      db.exec(schema);
      db.prepare("INSERT INTO meta VALUES (1,?,?,?,0,0)").run(hostId, accountId, randomUUID());
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('requests') WHERE name='owner'").get())
      db.exec("ALTER TABLE requests ADD COLUMN owner TEXT");
    const meta = db
      .prepare(
        "UPDATE meta SET epoch=epoch+1 WHERE schema_version=1 AND host_id=? AND account_id=? RETURNING incarnation,epoch",
      )
      .get(hostId, accountId);
    if (!meta || typeof meta.incarnation !== "string" || typeof meta.epoch !== "number") throw unavailable();
    for (const table of ["bindings", "operations", "requests", "threads", "changes"])
      db.prepare(`SELECT 1 FROM ${table} LIMIT 0`);
    for (const suffix of ["", "-wal", "-shm"]) if (!privateEntry(file + suffix)) throw unavailable();
    db.exec("COMMIT");
    return { db, incarnation: meta.incarnation, epoch: meta.epoch };
  } catch {
    db?.close();
    throw unavailable();
  } finally {
    process.umask(previous);
  }
}

const Binding = z.object({
  sessionId: Sid,
  blockId: Bid,
  instanceId: z.string(),
  pid: z.number().nullable(),
  startedAt: z.string().nullable(),
  protocol: z.number().nullable(),
  verifier: z.string().nullable(),
});

export class ReaderDB {
  private readonly db: DatabaseSync;
  private readonly accountId: string;
  readonly incarnation: string;
  readonly epoch: number;
  readonly mutations: MutationStore;
  private failed = false;
  private publish?: (thread: Thread, position: number) => void;

  constructor(paths: RexlingPaths) {
    const installation = readInstallation(paths);
    if (!installation) throw unavailable();
    this.accountId = installation.accountId;
    const { db, incarnation, epoch } = open(paths, installation.hostId, this.accountId);
    this.db = db;
    this.incarnation = incarnation;
    this.epoch = epoch;
    this.mutations = new MutationStore(db, this.accountId, this.change.bind(this));
  }

  liveBindings() {
    const live = z.object({
      readerId: Uuid,
      instanceId: Uuid,
      sessionId: Sid.nullable(),
      blockId: Bid.nullable(),
      pid: z.int().positive().nullable(),
      startedAt: z.string().nullable(),
      createdAt: Time,
      state: z.string(),
    });
    return this.db
      .prepare(`SELECT b.reader_id readerId, b.worker_instance instanceId, b.session_id sessionId,
      b.block_id blockId, b.pid, b.started_at startedAt, t.created_at createdAt, t.state
      FROM bindings b JOIN threads t ON t.reader_id=b.reader_id AND t.binding=b.generation
      WHERE b.ended_at IS NULL`)
      .all()
      .map((row) => live.parse(row));
  }

  close() {
    this.failed = true;
    this.db.close();
  }

  private transaction<T>(work: () => T) {
    if (this.failed) throw unavailable();
    try {
      this.db.exec("BEGIN IMMEDIATE");
      const value = work();
      this.db.exec("COMMIT");
      return value;
    } catch {
      this.failed = true;
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw unavailable();
    }
  }

  snapshot(publish: (thread: Thread, position: number) => void) {
    this.publish = publish;
    const threads = this.db.prepare(`SELECT ${columns} FROM threads`).all().map(decode);
    const position = Number(this.db.prepare("SELECT change_no FROM meta").get()!.change_no);
    const recent = this.db
      .prepare(`SELECT change_no position,reader_id readerId,binding,meta_revision metaRevision,change,at
      FROM changes ORDER BY change_no`)
      .all()
      .map((row) => ({
        position: Number(row.position),
        readerId: String(row.readerId),
        binding: Number(row.binding),
        metaRevision: Number(row.metaRevision),
        at: String(row.at),
        type: "index.changed" as const,
        data: { change: z.enum(["upsert", "unavailable"]).parse(row.change) },
      }));
    return { threads, position, recent };
  }

  private change(readerId: string, work: (at: string) => void) {
    const { thread, position } = this.transaction(() => {
      const at = now();
      work(at);
      const thread = decode(
        this.db
          .prepare(`UPDATE threads SET meta_revision=meta_revision+1,last_activity_at=?
        WHERE reader_id=? RETURNING ${columns}`)
          .get(at, readerId)!,
      );
      const position = Number(
        this.db.prepare("UPDATE meta SET change_no=change_no+1 RETURNING change_no").get()!.change_no,
      );
      this.db
        .prepare("INSERT INTO changes VALUES (?,?,?,?,?,?,?)")
        .run(
          position,
          this.incarnation,
          readerId,
          thread.binding,
          thread.metaRevision,
          thread.state === "unavailable" ? "unavailable" : "upsert",
          at,
        );
      this.db.prepare("DELETE FROM changes WHERE change_no<=?").run(position - 10_000);
      return { thread, position };
    });
    this.publish?.(thread, position);
    return thread;
  }

  lookup(operationId: string, input?: Input): Start | "conflict" | null {
    const row = this.db
      .prepare(`SELECT method,operation_id startId,status,reader_id readerId,binding,state,scope_json
      FROM operations WHERE account_id=? AND operation_id=?`)
      .get(this.accountId, operationId);
    if (!row) return null;
    if (row.method !== "threads.start" || (input && row.scope_json !== null && row.scope_json !== scope(input)))
      return "conflict";
    return Start.parse(row);
  }

  check({ operationId, fenceIfMissing }: MethodParams<"threads.check_start">, device: string) {
    const prior = this.lookup(operationId);
    if (prior || !fenceIfMissing) return prior;
    return this.transaction(() => {
      this.db
        .prepare(`INSERT INTO operations(account_id,operation_id,method,device_id,status,reason,updated_at)
      VALUES (?,?,'threads.start',?,'not_sent','fenced_missing',?)`)
        .run(this.accountId, operationId, device, now());
      return this.lookup(operationId);
    });
  }

  reserve(input: Input, device: string, project: string, readerId: string, instance: string) {
    const { operationId, provider, selection } = input;
    this.change(readerId, (at) => {
      this.db
        .prepare(`INSERT INTO threads(reader_id,start_id,provider,project,state,requested_json,effective_json,binding,meta_revision,created_at,last_activity_at)
        VALUES (?,?,?,?,'creating',?,?,1,0,?,?)`)
        .run(
          readerId,
          operationId,
          provider,
          project,
          JSON.stringify(selection),
          JSON.stringify({ model: null, effort: null, speed: null }),
          at,
          at,
        );
      this.db
        .prepare("INSERT INTO bindings(reader_id,generation,worker_instance) VALUES (?,1,?)")
        .run(readerId, instance);
      this.db
        .prepare(`INSERT INTO operations(account_id,operation_id,method,device_id,reader_id,binding,state,status,updated_at,scope_json)
        VALUES (?,?,'threads.start',?,?,1,'creating','accepted',?,?)`)
        .run(this.accountId, operationId, device, readerId, at, scope(input));
    });
    return { startId: operationId, status: "accepted", readerId, binding: 1, state: "creating" } satisfies Start;
  }

  bind(readerId: string, { sessionId, blockId }: Pane) {
    this.change(readerId, () => {
      this.db
        .prepare("UPDATE bindings SET session_id=?,block_id=? WHERE reader_id=? AND generation=1")
        .run(sessionId, blockId, readerId);
      this.db
        .prepare("UPDATE threads SET session_id=?,block_id=?,state='opening' WHERE reader_id=?")
        .run(sessionId, blockId, readerId);
    });
  }

  binding(readerId: string) {
    const row = this.db
      .prepare(`SELECT session_id sessionId,block_id blockId,worker_instance instanceId,pid,started_at startedAt,
      worker_protocol protocol,reconnect_verifier verifier FROM bindings WHERE reader_id=? AND generation=1 AND ended_at IS NULL`)
      .get(readerId);
    return row?.sessionId ? Binding.parse(row) : null;
  }

  effective(readerId: string, selection: Thread["effective"]) {
    return this.change(readerId, () => {
      this.db.prepare("UPDATE threads SET effective_json=? WHERE reader_id=?").run(JSON.stringify(selection), readerId);
    });
  }

  private setTurn(readerId: string, activeTurnId: string | null, reason: string | null, at: string) {
    this.mutations.settleEndedCancels(readerId, activeTurnId, at);
    this.db
      .prepare("UPDATE threads SET state=?,active_turn_id=?,reason=? WHERE reader_id=?")
      .run(reason ? "unavailable" : activeTurnId === null ? "idle" : "working", activeTurnId, reason, readerId);
  }

  turn(readerId: string, activeTurnId: string | null, reason: "provider_session_closed" | null = null) {
    return this.change(readerId, (at) => this.setTurn(readerId, activeTurnId, reason, at));
  }

  online(
    readerId: string,
    p: WorkerProof,
    activeTurnId: string | null = null,
    reason: "provider_session_closed" | null = null,
  ) {
    return this.change(readerId, (at) => {
      this.setTurn(readerId, activeTurnId, reason, at);
      this.db
        .prepare(`UPDATE bindings SET pid=?,started_at=?,worker_protocol=?,reconnect_verifier=?,verified_at=?
        WHERE reader_id=? AND generation=1`)
        .run(p.pid, p.startedAt, p.protocol, p.verifier, at, readerId);
    });
  }

  atCapacity() {
    const row = this.db.prepare("SELECT count(*) n FROM threads WHERE state NOT IN ('unavailable','ended')").get();
    return Number(row?.n) >= 64;
  }

  hasThreads() {
    const row = this.db.prepare("SELECT count(*) n FROM threads").get();
    return Number(row?.n) > 0;
  }

  hasProviderThread(provider: string) {
    const row = this.db.prepare("SELECT count(*) n FROM threads WHERE provider=?").get(provider);
    return Number(row?.n) > 0;
  }

  offline(readerId: string, reason: string, ended = false) {
    this.change(readerId, (at) => {
      this.mutations.disconnected(readerId, ended);
      if (ended)
        this.db
          .prepare("UPDATE bindings SET ended_at=?,reconnect_verifier=NULL WHERE reader_id=? AND ended_at IS NULL")
          .run(at, readerId);
      this.db.prepare("UPDATE threads SET state='unavailable',reason=? WHERE reader_id=?").run(reason, readerId);
    });
  }
}
