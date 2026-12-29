import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import { z } from "zod";
import { reference } from "../protocol/rexling-review.ts";
import {
  buildWireError,
  Folder,
  jsonByteLength,
  METHOD_SCHEMAS,
  type MethodParams,
  NonNegInt,
  Pos,
  Ref,
  type Thread,
  UnicodeString,
  Uuid,
  type WireEvent,
} from "../protocol/rexling-v1.ts";
import { send } from "../sys/rexling-sockets.ts";
import type { ReaderDB } from "./db.ts";
import { recoverOperation } from "./mutation-results.ts";
import { LiveChange } from "./scripted.ts";
import { type Action, Control } from "./worker-actions.ts";

const snapshot = z.strictObject({
  title: UnicodeString.max(1024).nullable(),
  position: NonNegInt,
  folder: Folder,
  pending: z.array(Ref),
  steer: z.boolean().optional(),
});
const push = z.union([
  z.strictObject({ position: Pos, control: Control }),
  z.strictObject({ position: Pos, change: LiveChange }),
  z.strictObject({ position: Pos, metadata: z.literal(true) }),
]);
const reply = z.strictObject({ id: Uuid, result: z.unknown() });
const gap = { error: buildWireError("cursor_gap", "Reattach and refresh history.") };
const historyUnavailable = { error: buildWireError("history_unavailable", "No verified history source.") };
export const threadUnavailable = { error: buildWireError("thread_unavailable", "No verified live worker.") };
type Entry = {
  owner: string | null;
  position: number;
  event: Omit<WireEvent, "cursor" | "subscriptionId">;
  bytes: number;
};
type Listener = (entry: Entry) => void;

export class LiveWorker {
  private readonly socket: Socket;
  private readonly db: ReaderDB;
  private readonly verify: () => Promise<boolean>;
  private thread: Thread;
  private position = 0;
  private workerPosition = 0;
  private steer = false;
  private readonly trusted: Set<string>;
  private readonly defaultTrust: boolean;
  private readonly canReconcile: boolean;
  private recovering?: Promise<void> | undefined;
  private stopped = false;
  private tail = Promise.resolve();
  private queued = 0;
  private dispatching: string | null = null;
  private cancellations = 0;
  private key = randomBytes(32);
  private bytes = 0;
  private readonly recent: Entry[] = [];
  private readonly listeners = new Set<Listener>();
  private historyReads = 0;
  private readonly pending = new Map<string, (result: unknown) => void>();

  constructor(
    socket: Socket,
    db: ReaderDB,
    thread: Thread,
    verify: () => Promise<boolean>,
    access?: { trusted: boolean; grants: string[]; stopped?: boolean | undefined },
    canReconcile = false,
  ) {
    this.defaultTrust = access?.trusted ?? false;
    this.stopped = db.mutations.declined(thread) || access?.stopped === true;
    this.trusted = new Set(access?.grants);
    this.canReconcile = canReconcile;
    this.socket = socket;
    this.db = db;
    this.thread = thread;
    this.verify = verify;
    socket.once("close", () => {
      for (const finish of this.pending.values()) finish(undefined);
      this.publish("gap", { reason: "restart", refresh: "attach_history" });
    });
  }

  update(thread: Thread) {
    if (thread.binding === this.thread.binding) this.thread = thread;
  }
  get current() {
    const actions = ["attach", "history"];
    if (!this.stopped) {
      const blocked = this.db.mutations.blocked(this.thread);
      if (this.thread.state === "idle" && !blocked) actions.push("send");
      if (this.thread.state === "working") actions.push("cancel", ...(this.steer && !blocked ? ["steer"] : []));
    }
    return { ...this.thread, actions };
  }
  private permitted(device: string) {
    return !this.stopped && (this.defaultTrust || this.trusted.has(device));
  }
  fenceFolder() {
    this.stopped = true;
  }
  stop() {
    send(this.socket, { method: "stop" });
  }
  actionsFor(device: string) {
    if (this.permitted(device)) return this.current.actions;
    return this.stopped && this.thread.reason === "provider_session_closed" ? ["attach"] : ["attach", "folder", "deny"];
  }
  reconcile() {
    if (!this.canReconcile) return;
    this.recovering ??= this.recover().finally(() => {
      this.recovering = undefined;
    });
    return this.recovering;
  }
  private async recover() {
    const store = this.db.mutations;
    const { readerId, binding } = this.thread;
    for (const op of store.unresolved(this.thread)) {
      const reply = await this.query({
        method: "reconcile",
        operationId: op.operationId,
        turnId: op.turnId ?? null,
        requestId: op.requestId ?? null,
      });
      if (!this.socket.writable) return;
      const event = recoverOperation(store, { readerId, binding }, op, reply, this.thread.activeTurnId);
      if (event) this.publish(event.type, event.data, event.owner);
    }
  }
  async verified() {
    return (await this.verify().catch(() => false)) && this.socket.writable;
  }
  serialize<T>(action: Action, work: () => Promise<T>) {
    if (this.queued >= 64)
      return Promise.resolve({ error: buildWireError("rate_limited", "Too many worker actions.") });
    // An idle send cannot wait out another dispatch or cancellation and silently become a later turn.
    const sendId = action.method === "threads.send" ? action.params.operationId : null;
    if (sendId && (this.cancellations || (this.dispatching && this.dispatching !== sendId))) {
      return Promise.resolve({
        error: buildWireError("busy", "Another turn operation is in progress.", { operationId: sendId }),
      });
    }
    if (sendId) this.dispatching = sendId;
    if (action.method === "threads.cancel") this.cancellations++;
    this.queued++;
    const bypass =
      action.method === "threads.cancel" &&
      action.params.turnId === this.dispatching &&
      action.params.turnId === this.thread.activeTurnId;
    const pending = (bypass ? Promise.resolve() : this.tail).then(work).finally(() => {
      this.queued--;
      if (sendId && sendId === this.dispatching) this.dispatching = null;
      if (action.method === "threads.cancel") this.cancellations--;
    });
    const done = pending.then(
      () => undefined,
      () => undefined,
    );
    this.tail = bypass ? Promise.all([this.tail, done]).then(() => undefined) : done;
    return pending;
  }
  private metadata() {
    const { state, reason, activeTurnId, effective, actions } = this.current;
    this.publish("thread.changed", { state, reason, activeTurnId, effective, actions });
  }
  private control(event: Control) {
    const store = this.db.mutations;
    switch (event.type) {
      case "delivery": {
        const pending = store.pendingSend(this.thread, event.operationId);
        if (!pending || pending.turnId !== event.operationId || pending.mode !== "new") break;
        const result = store.settleSend(
          pending,
          event.evidence ? "confirmed" : "not_sent",
          false,
          event.evidence ?? undefined,
        );
        this.publish("delivery.changed", result);
        if (!this.thread.activeTurnId) this.metadata();
        break;
      }
      case "unavailable":
        if (this.thread.reason === "provider_session_closed") break;
        this.thread = this.db.turn(this.thread.readerId, null, "provider_session_closed");
        this.metadata();
        break;
      case "effective":
        if (JSON.stringify(event.selection) !== JSON.stringify(this.thread.effective)) {
          this.thread = this.db.effective(this.thread.readerId, event.selection);
          this.metadata();
        }
        break;
      case "steer":
        this.steer = event.enabled;
        break;
      case "opened":
        if (!store.latest(this.thread, event.ref.requestId)) {
          store.open(this.thread, event.ref, event.owner);
          this.publish("request.opened", event.ref, event.owner);
        }
        break;
      case "closed": {
        const closed = store.close(this.thread, event.requestId, event.state);
        if (closed) this.publish("request.changed", closed.result, closed.owner);
        break;
      }
      default:
        if (event.owner) {
          if (event.folder.state === "trusted") this.trusted.add(event.owner);
          else this.trusted.delete(event.owner);
        } else this.stopped = true;
        this.publish("folder.changed", event.folder, event.owner);
        break;
    }
  }
  private cursor(device: string, position: number) {
    const tag = createHmac("sha256", this.key)
      .update(JSON.stringify([device, position]))
      .digest("base64url");
    return `${position}.${tag}`;
  }

  publish(type: string, data: WireEvent["data"], owner: string | null = null) {
    if (type !== "gap") this.position++;
    const { readerId, binding, metaRevision } = this.thread;
    const event = { type, data, readerId, binding, metaRevision, at: new Date().toISOString() };
    const entry = { owner, event, position: this.position, bytes: jsonByteLength(event) + 160 };
    if (type === "gap") {
      this.recent.length = 0;
      this.bytes = 0;
      this.key = randomBytes(32);
    } else {
      this.recent.push(entry);
      this.bytes += entry.bytes;
      while (this.bytes > 2 * 1024 * 1024) this.bytes -= this.recent.shift()!.bytes;
    }
    for (const listener of this.listeners) listener(entry);
  }

  receive(frame: Record<string, unknown>) {
    if ("id" in frame) {
      const { id, result } = reply.parse(frame);
      this.pending.get(id)?.(result);
      return;
    }
    const message = push.parse(frame);
    if (message.position !== ++this.workerPosition) throw new Error("Worker feed out of sequence.");
    if ("control" in message) return this.control(message.control);
    if ("metadata" in message) return this.metadata();
    const { type, data } = message.change;
    if (type === "turn.started" || (type === "turn.ended" && data.turnId === this.thread.activeTurnId)) {
      this.thread = this.db.turn(this.thread.readerId, type === "turn.started" ? data.turnId : null);
    }
    this.publish(type, data);
  }

  query(request: object) {
    if (!this.socket.writable || this.pending.size >= 64) return undefined;
    const id = randomUUID();
    return new Promise<unknown>((done) => {
      const timer = setTimeout(() => finish(undefined), 10000);
      const finish = (value: unknown) => {
        clearTimeout(timer);
        this.pending.delete(id);
        done(value);
      };
      this.pending.set(id, finish);
      send(this.socket, { id, ...request });
    });
  }

  async attach(deviceId: string, input: MethodParams<"threads.attach">) {
    const { binding, sessionId, blockId } = this.thread;
    if (binding !== input.binding || sessionId !== input.sessionId || blockId !== input.blockId)
      return { error: buildWireError("stale_binding", "Refresh the exact pane binding.") };
    if (!(await this.verify().catch(() => false))) return threadUnavailable;
    await this.reconcile();
    const read = snapshot.safeParse(await this.query({ method: "attach", deviceId })).data;
    if (
      !read ||
      !this.socket.writable ||
      read.folder.project !== this.thread.project ||
      read.position !== this.workerPosition
    )
      return threadUnavailable;
    const trusted = read.folder.state === "trusted";
    if (trusted && this.stopped) return threadUnavailable;
    if (trusted) this.trusted.add(deviceId);
    else this.trusted.delete(deviceId);
    this.steer = read.steer ?? false;
    const pending = read.pending.flatMap((ref) => {
      const row = this.db.mutations.latest(this.thread, ref.requestId);
      return row?.state === "open" && (!row.owner || row.owner === deviceId) ? [reference(row)] : [];
    });
    return {
      result: {
        thread: { ...this.current, title: read.title, actions: this.actionsFor(deviceId) },
        folder: read.folder,
        pending,
        cursor: this.cursor(deviceId, this.position),
      },
    };
  }

  async history(deviceId: string, params: MethodParams<"threads.history">) {
    if (params.binding !== this.thread.binding) return historyUnavailable;
    // Reserve space for live traffic on the shared 4 MiB socket even at maximum page size.
    if (this.historyReads >= 3 || this.pending.size >= 64)
      return { error: buildWireError("rate_limited", "Retry history after outstanding reads finish.") };
    this.historyReads++;
    let raw: unknown;
    try {
      raw = await this.query({ method: "history", deviceId, params });
    } finally {
      this.historyReads--;
    }
    if (this.stopped || raw === "trust_required")
      return { error: buildWireError("trust_required", "Review the folder first.") };
    if (raw === null) return { error: buildWireError("history_anchor_missing", "Refresh the newest history page.") };
    const result = METHOD_SCHEMAS["threads.history"].result.safeParse(raw).data;
    if (!this.socket.writable || !result || jsonByteLength(result) > params.maxBytes) return historyUnavailable;
    return { result };
  }

  follow(
    device: string,
    cursor: string,
    id: string,
    subscriptions: Map<string, () => void>,
    emit: (frame: object) => void,
  ) {
    const position = Number(cursor.split(".")[0]);
    if (
      !this.socket.writable ||
      !Number.isSafeInteger(position) ||
      position < this.position - this.recent.length ||
      position > this.position ||
      cursor !== this.cursor(device, position)
    )
      return gap;
    const subscriptionId = randomUUID();
    let last = cursor;
    const notify: Listener = ({ event, position, owner }) => {
      if (owner && owner !== device) return;
      if (!this.permitted(device) && ["item.upsert", "text.delta", "warning"].includes(event.type)) return;
      if (event.type === "gap") {
        this.listeners.delete(notify);
        subscriptions.delete(subscriptionId);
      } else last = this.cursor(device, position);
      const data =
        event.type === "thread.changed" && !this.permitted(device)
          ? { ...event.data, actions: this.actionsFor(device) }
          : event.data;
      emit({ event: { ...event, data, subscriptionId, cursor: last } });
    };
    subscriptions.set(subscriptionId, () => this.listeners.delete(notify));
    this.listeners.add(notify);
    emit({ id, result: { subscriptionId, cursor } });
    for (const entry of this.recent.slice(this.recent.length + position - this.position)) notify(entry);
    send(this.socket, { method: "watch" });
    return null;
  }
}
