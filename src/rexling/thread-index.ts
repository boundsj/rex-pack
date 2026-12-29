import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { buildWireError, MAX_SUBSCRIPTIONS, type MethodParams, type Thread } from "../protocol/rexling-v1.ts";
import type { ReaderDB } from "./db.ts";
import { type LiveWorker, threadUnavailable } from "./live-worker.ts";
import { mutationStream } from "./mutations.ts";

type Change = Pick<Thread, "readerId" | "binding" | "metaRevision"> & {
  at: string;
  type: "index.changed";
  data: { change: "upsert" | "unavailable" };
  position: number;
};

type Page = {
  expires: number;
  startId: string | null;
  cursor: string;
  threads: Thread[];
};

export class ThreadIndex {
  private threads = new Map<string, Thread>();
  private readonly key: string | Buffer;
  private position = 0;
  private recent: Change[] = [];
  private listeners = new Set<(change: Change) => void>();

  private readonly db: ReaderDB;
  private readonly live: Map<string, LiveWorker>;

  constructor(db: ReaderDB, durable: boolean, live: Map<string, LiveWorker>) {
    this.db = db;
    this.live = live;
    const { threads, position, recent } = db.snapshot(this.publish);
    this.key = durable ? db.incarnation : randomBytes(32);
    this.position = position;
    this.recent = recent;
    for (const thread of threads) this.threads.set(thread.readerId, thread);
  }
  publish = (thread: Thread, position = this.position + 1) => {
    this.position = position;
    const { readerId, binding, metaRevision } = thread;
    this.threads.set(readerId, thread);
    this.live.get(readerId)?.update(thread);
    const change: Change = {
      position,
      readerId,
      binding,
      metaRevision,
      at: thread.lastActivityAt,
      type: "index.changed",
      data: { change: thread.state === "unavailable" ? "unavailable" : "upsert" },
    };
    this.recent.push(change);
    if (this.recent.length > 10_000) this.recent.shift();
    for (const listener of this.listeners) listener(change);
  };

  private visible(thread: Thread, device: string) {
    const worker = this.live.get(thread.readerId);
    return worker?.current.binding === thread.binding ? { ...thread, actions: worker.actionsFor(device) } : thread;
  }

  stream(deviceId: string, emit: (frame: object) => void) {
    const subscriptions = new Map<string, () => void>();
    const indexes = new Set<string>();
    const attached = new Map<string, LiveWorker>();
    let closed = false;
    const pages = new Map<string, Page>();
    const cursorAt = (position: number) =>
      createHmac("sha256", this.key)
        .update(JSON.stringify([deviceId, position]))
        .digest("base64url");
    function notify(subscriptionId: string, { position, ...event }: Change) {
      emit({ event: { ...event, subscriptionId, cursor: cursorAt(position) } });
    }
    const listener = (change: Change) => {
      for (const id of indexes) notify(id, change);
    };
    this.listeners.add(listener);
    return {
      mutate: mutationStream(this.db.mutations, deviceId, attached, this.live),
      close: () => {
        closed = true;
        this.listeners.delete(listener);
        for (const stop of subscriptions.values()) stop();
        subscriptions.clear();
        attached.clear();
      },
      attach: async (params: MethodParams<"threads.attach">) => {
        const worker = this.live.get(params.readerId);
        if (!worker) return threadUnavailable;
        const response = await worker.attach(deviceId, params);
        if ("result" in response && !closed && this.live.get(params.readerId) === worker)
          attached.set(params.readerId, worker);
        return response;
      },
      history: (params: MethodParams<"threads.history">) =>
        this.live.get(params.readerId)?.history(deviceId, params) ?? {
          error: buildWireError("history_unavailable", "No verified history source."),
        },
      list: ({ page, limit, startId }: MethodParams<"threads.list">) => {
        const snapshot =
          page === null
            ? {
                cursor: startId === null ? cursorAt(this.position) : randomUUID(),
                startId,
                expires: Date.now() + 60_000,
                threads: [...this.threads.values()]
                  .filter((t) => !startId || t.startId === startId)
                  .sort(
                    (a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.readerId.localeCompare(b.readerId),
                  ),
              }
            : pages.get(page);
        if (!snapshot || snapshot.expires <= Date.now() || snapshot.startId !== startId)
          return { error: buildWireError("list_page_expired", "Refresh the thread list.") };
        const { threads, cursor } = snapshot;
        const next = threads.length > limit ? randomUUID() : null;
        if (next) {
          if (pages.size >= 16) pages.delete(pages.keys().next().value!);
          pages.set(next, { ...snapshot, threads: threads.slice(limit) });
        }
        return {
          result: {
            threads: threads.slice(0, limit).map((t) => this.visible(t, deviceId)),
            cursor,
            next,
          },
        };
      },
      follow: (id: string, params: MethodParams<"threads.follow">) => {
        const { cursor } = params;
        if (subscriptions.size >= MAX_SUBSCRIPTIONS)
          return { error: buildWireError("rate_limited", "Too many subscriptions.") };
        if (params.scope === "thread") {
          const worker = attached.get(params.readerId);
          if (!worker || worker !== this.live.get(params.readerId) || worker.current.binding !== params.binding)
            return threadUnavailable;
          return worker.follow(deviceId, cursor, id, subscriptions, emit);
        }
        const start =
          cursor === cursorAt(this.position)
            ? this.recent.length
            : this.recent.findIndex((e) => cursorAt(e.position - 1) === cursor);
        if (start < 0)
          return { error: buildWireError("cursor_gap", "Refresh the thread list.", { recovery: "refresh_list" }) };
        const subscriptionId = randomUUID();
        indexes.add(subscriptionId);
        subscriptions.set(subscriptionId, () => indexes.delete(subscriptionId));
        emit({ id, result: { subscriptionId, cursor } });
        for (const event of this.recent.slice(start)) notify(subscriptionId, event);
        return null;
      },
      unfollow: ({ subscriptionId }: MethodParams<"threads.unfollow">) => {
        subscriptions.get(subscriptionId)?.();
        return { result: { closed: subscriptions.delete(subscriptionId) } };
      },
    };
  }
}
