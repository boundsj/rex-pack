import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import {
  type Cancel,
  Decision,
  IdToken,
  type MethodParams,
  Receipt,
  Ref,
  type Target,
  type Thread,
} from "../protocol/rexling-v1.ts";

type Key = MethodParams<"requests.get">;
type Attempt = MethodParams<"requests.deny">;
type Delivery = MethodParams<"threads.check_delivery">;
const Row = Ref.extend({
  state: Decision.shape.state,
  operationId: Decision.shape.operationId,
  outcome: Decision.shape.outcome,
  owner: IdToken.nullable(),
});
type Row = z.infer<typeof Row>;
const projection = `request_id requestId,seq,kind,turn_id turnId,expires_at expiresAt,
 state,winning_operation_id operationId,disposition outcome,owner`;
export function decision({ readerId, binding }: Target, row: Row, current: Ref | null = null): Decision {
  const { requestId, seq, operationId, state, outcome } = row;
  return { readerId, binding, requestId, seq, operationId, state, outcome, current };
}
export class MutationStore {
  private readonly db: DatabaseSync;
  private readonly account: string;
  private readonly change: (readerId: string, work: (at: string) => void) => Thread;
  // Text comparisons stay in RAM. The durable operation is authoritative even when both processes exit.
  readonly tags = new Map<string, string>();
  constructor(db: DatabaseSync, account: string, change: MutationStore["change"]) {
    this.db = db;
    this.account = account;
    this.change = change;
  }
  operation(operationId: string) {
    const row = this.db
      .prepare(`SELECT method,reader_id readerId,binding,status,reason,updated_at updatedAt,scope_json
 FROM operations WHERE account_id=? AND operation_id=?`)
      .get(this.account, operationId);
    if (!row) return null;
    const scope = row.scope_json ? JSON.parse(String(row.scope_json)) : {};
    return {
      method: String(row.method),
      readerId: String(row.readerId),
      binding: Number(row.binding),
      status: String(row.status),
      reason: row.reason === null ? null : String(row.reason),
      updatedAt: String(row.updatedAt),
      operationId,
      turnId: scope.turnId as string | null,
      mode: scope.mode as string | null,
      evidence: scope.evidence as string | null,
      requestId: scope.requestId as string | undefined,
      seq: scope.seq as number | undefined,
    };
  }
  known({ readerId, binding }: Target) {
    return !!this.db.prepare("SELECT 1 FROM bindings WHERE reader_id=? AND generation=?").get(readerId, binding);
  }
  private insert(
    target: Target & { operationId: string },
    device: string,
    method: string,
    status: string,
    scope: object,
    at: string,
    reason: string | null = null,
  ) {
    const { operationId, readerId, binding } = target;
    this.db
      .prepare(`INSERT INTO operations(account_id,operation_id,method,device_id,reader_id,binding,status,scope_json,updated_at,reason)
 VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(this.account, operationId, method, device, readerId, binding, status, JSON.stringify(scope), at, reason);
  }
  declined({ readerId, binding }: Target) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM requests WHERE reader_id=? AND binding=? AND kind='folder' AND disposition='deny' LIMIT 1",
      )
      .get(readerId, binding);
  }
  cancelling({ readerId, binding, turnId }: MethodParams<"threads.cancel">) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM operations WHERE reader_id=? AND binding=? AND method='threads.cancel' AND status!='not_sent' AND json_extract(scope_json,'$.turnId')=?",
      )
      .get(readerId, binding, turnId);
  }
  blocked({ readerId, binding }: Target) {
    return !!this.db
      .prepare(`SELECT 1 FROM operations WHERE reader_id=? AND binding=? AND
 ((method='threads.send' AND status IN ('pending','unknown')) OR (method='threads.cancel' AND status='unknown')) LIMIT 1`)
      .get(readerId, binding);
  }
  unresolved({ readerId, binding }: Target) {
    return this.db
      .prepare(`SELECT operation_id FROM operations WHERE account_id=? AND reader_id=? AND binding=?
    AND status='unknown' AND method IN ('threads.send','threads.cancel','requests.approve','requests.deny','requests.answer')`)
      .all(this.account, readerId, binding)
      .map((row) => this.operation(String(row.operation_id))!);
  }
  reserveSend(p: MethodParams<"threads.send"> | Delivery, device: string) {
    const missing = "fenceIfMissing" in p;
    const scope = missing
      ? { turnId: null, mode: null, evidence: null }
      : { turnId: p.activeTurnId ?? p.operationId, mode: p.activeTurnId ? "steer" : "new", evidence: null };
    this.change(p.readerId, (at) =>
      this.insert(
        p,
        device,
        "threads.send",
        missing ? "not_sent" : "pending",
        scope,
        at,
        missing ? "fenced_missing" : null,
      ),
    );
    return Receipt.parse(this.operation(p.operationId));
  }
  pendingSend({ readerId, binding }: Target, operationId: string) {
    const op = this.operation(operationId);
    if (
      op?.readerId !== readerId ||
      op.binding !== binding ||
      op.method !== "threads.send" ||
      (op.status !== "pending" && op.status !== "unknown")
    )
      return null;
    return Receipt.parse(op);
  }
  settleSend(p: Receipt, status: "confirmed" | "not_sent" | "unknown", history = false, echo = "stream_echo") {
    const { turnId, mode } = p;
    const evidence =
      status === "confirmed" ? (history ? "history_check" : mode === "steer" ? "steer_ack" : echo) : null;
    const reason = status === "unknown" ? "dispatch_uncertain" : status === "not_sent" ? "dispatch_refused" : null;
    this.change(p.readerId, (at) => {
      this.db
        .prepare(`UPDATE operations SET status=?,reason=?,scope_json=?,updated_at=?
 WHERE account_id=? AND operation_id=? AND status IN ('pending','unknown')`)
        .run(status, reason, JSON.stringify({ turnId, mode, evidence }), at, this.account, p.operationId);
    });
    return Receipt.parse(this.operation(p.operationId));
  }
  settleEndedCancels(readerId: string, activeTurnId: string | null, at: string) {
    this.db
      .prepare(`UPDATE operations SET status='already_ended',reason=NULL,updated_at=?
      WHERE reader_id=? AND method='threads.cancel' AND status='unknown' AND json_extract(scope_json,'$.turnId') IS NOT ?`)
      .run(at, readerId, activeTurnId);
  }
  cancel(p: MethodParams<"threads.cancel">, device: string) {
    this.change(p.readerId, (at) => {
      this.insert(p, device, "threads.cancel", "pending", { turnId: p.turnId }, at);
      const changed = this.db
        .prepare("UPDATE threads SET state='cancelling' WHERE reader_id=? AND binding=? AND active_turn_id=?")
        .run(p.readerId, p.binding, p.turnId);
      if (!changed.changes) throw new Error("Changed turn.");
    });
  }
  settleCancel(p: MethodParams<"threads.cancel">, status: Cancel["status"]) {
    this.change(p.readerId, (at) => {
      this.db
        .prepare(
          "UPDATE operations SET status=?,reason=NULL,updated_at=? WHERE account_id=? AND operation_id=? AND status IN ('pending','unknown')",
        )
        .run(status, at, this.account, p.operationId);
      if (status === "not_sent")
        this.db
          .prepare(
            "UPDATE threads SET state='working' WHERE reader_id=? AND binding=? AND active_turn_id=? AND state='cancelling'",
          )
          .run(p.readerId, p.binding, p.turnId);
    });
    return { ...p, status };
  }
  latest({ readerId, binding }: Target, requestId: string) {
    const row = this.db
      .prepare(
        `SELECT ${projection} FROM requests WHERE reader_id=? AND binding=? AND request_id=? ORDER BY seq DESC LIMIT 1`,
      )
      .get(readerId, binding, requestId);
    return row ? Row.parse(row) : null;
  }
  read(key: Key) {
    const { readerId, binding, requestId, seq } = key;
    const row = this.db
      .prepare(`SELECT ${projection} FROM requests WHERE reader_id=? AND binding=? AND request_id=? AND seq=?`)
      .get(readerId, binding, requestId, seq);
    if (!row) return null;
    const current = this.latest(key, requestId);
    const result = decision(
      key,
      Row.parse(row),
      row.state === "superseded" && current?.state === "open" ? Ref.parse(current) : null,
    );
    return { result, owner: row.owner === null ? null : String(row.owner), currentSeq: current?.seq ?? seq };
  }
  private add({ readerId, binding }: Target, ref: Ref, owner: string | null, at: string) {
    const { requestId, seq, kind, turnId, expiresAt } = ref;
    this.db
      .prepare(`INSERT INTO requests(reader_id,binding,request_id,seq,kind,turn_id,state,opened_at,expires_at,owner)
 VALUES(?,?,?,?,?,?,'open',?,?,?)`)
      .run(readerId, binding, requestId, seq, kind, turnId, at, expiresAt, owner);
  }
  open(target: Target, ref: Ref, owner: string | null) {
    this.change(target.readerId, (at) => this.add(target, ref, owner, at));
  }
  close(target: Target, requestId: string, state: string) {
    const row = this.latest(target, requestId);
    if (row?.state !== "open") return null;
    this.change(target.readerId, () => {
      this.db
        .prepare("UPDATE requests SET state=? WHERE reader_id=? AND request_id=? AND seq=? AND state='open'")
        .run(state, target.readerId, requestId, row.seq);
    });
    return { result: decision(target, { ...row, state }), owner: row.owner };
  }
  commit(p: Attempt, device: string, method: string, outcome: Decision["outcome"]) {
    const { readerId, requestId, seq, operationId } = p;
    const state = outcome ? "committed" : "superseded";
    this.change(readerId, (at) => {
      const updated = this.db
        .prepare(`UPDATE requests SET state=?,winning_operation_id=?,disposition=?
 WHERE reader_id=? AND binding=? AND request_id=? AND seq=? AND state='open' RETURNING ${projection}`)
        .get(state, operationId, outcome, readerId, p.binding, requestId, seq);
      const row = Row.parse(updated);
      this.insert(p, device, method, state, { requestId, seq }, at);
      if (!outcome) this.add(p, { ...Ref.parse(row), seq: seq + 1 }, row.owner, at);
    });
    return this.read(p)!;
  }
  settleDecision(p: Attempt, state: "delivered" | "unknown" | "expired" | "withdrawn" | "superseded") {
    this.change(p.readerId, (at) => {
      const updated = this.db
        .prepare(`UPDATE requests SET state=?,disposition=CASE WHEN (kind='folder' AND disposition='deny') OR ? IN ('delivered','unknown') THEN disposition ELSE NULL END
        WHERE winning_operation_id=? AND state IN ('committed','unknown') RETURNING ${projection}`)
        .get(state, state, p.operationId);
      if (!updated) return;
      this.db
        .prepare(
          "UPDATE operations SET status=?,reason=NULL,updated_at=? WHERE account_id=? AND operation_id=? AND status IN ('committed','unknown')",
        )
        .run(state, at, this.account, p.operationId);
      if (state === "superseded") {
        const row = Row.parse(updated);
        this.add(p, { ...Ref.parse(row), seq: row.seq + 1 }, row.owner, at);
      }
    });
    return this.read(p)!;
  }
  disconnected(readerId: string, ended: boolean) {
    this.db
      .prepare(`UPDATE operations SET status='unknown',reason='dispatch_uncertain'
 WHERE reader_id=? AND status IN ('pending','committed')`)
      .run(readerId);
    this.db.prepare("UPDATE requests SET state='unknown' WHERE reader_id=? AND state='committed'").run(readerId);
    if (ended)
      this.db.prepare("UPDATE requests SET state='cancelled' WHERE reader_id=? AND state='open'").run(readerId);
  }
}
