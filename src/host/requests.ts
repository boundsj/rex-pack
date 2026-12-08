import type * as proto from "../protocol/host.ts";
import type { Decision, RequestDraft } from "../protocol/session.ts";
import type { EventLog } from "./eventlog.ts";
import { STOPPED } from "./retry.ts";

type Source = "cli" | "pane" | "policy" | "provider" | "turn_end" | "stop" | "death";
const CANCEL: Decision = { kind: "cancel" };

interface Entry {
  draft: RequestDraft;
  visible: proto.PendingRequest | null;
  turn: number | null;
  dispose: () => void;
  resolve: (decision: Decision) => void;
}

/** What the request broker needs from its host. */
interface RequestHost {
  readonly log: EventLog;
  readonly stopping: boolean;
  readonly exited: boolean;
  readonly active: { turn: number; nativeId?: string } | null;
  show(event: proto.LogEvent): void;
  notice(text: string): void;
  refresh(): void;
  forget(id: string): void;
  fence(): void;
  stopRequested(): boolean;
}

function answerMatches(request: proto.PendingRequest, decision: Decision): boolean {
  if (decision.kind === "cancel" || decision.kind === "deny") return true;
  if (request.kind === "elicitation") return false;
  if (decision.kind === "approve") {
    if (request.kind === "question") return false;
    return decision.persist === undefined || (request.persist?.includes(decision.persist) ?? false);
  }
  const ids = new Set((request.questions ?? []).map((question) => question.id));
  const keys = Object.keys(decision.answers);
  return request.kind === "question" && keys.length > 0 && keys.every((id) => ids.has(id));
}

/** Provider approval and question requests: held until a turn is known, shown, then settled once. */
export class Requests {
  private readonly host: RequestHost;
  private readonly pending = new Set<Entry>();
  private readonly shown = new Map<string, Entry>();
  private readonly resolved = new Map<string, Source>();
  private next: number;

  constructor(host: RequestHost) {
    this.host = host;
    this.next = host.log.lastRequest;
  }

  nextId(): string {
    return `r${++this.next}`;
  }

  visible(): proto.PendingRequest[] {
    return [...this.shown.values()].flatMap((entry) => (entry.visible ? [entry.visible] : []));
  }

  has({ turn, blocking }: { turn?: number; blocking?: true }): boolean {
    return [...this.pending].some((e) => (turn === undefined || e.turn === turn) && (!blocking || e.visible?.blocking));
  }

  /** Settle every pending request matching `which` (all when omitted). */
  cancel(by: Source, which: (e: { turn: number | null; nativeId: string }) => boolean = () => true, withdrawn = false) {
    for (const entry of this.pending) {
      if (which({ turn: entry.turn, nativeId: entry.draft.nativeId })) this.settle(entry, CANCEL, by, withdrawn);
    }
  }

  /** Once a turn has its native ID: reveal its held requests, and cancel any that named another turn. */
  started(turn: number, nativeId: string) {
    for (const entry of this.pending) {
      if (entry.turn !== turn || entry.visible) continue;
      if (entry.draft.nativeTurnId === nativeId) this.reveal(entry);
      else this.settle(entry, CANCEL, "turn_end");
    }
  }

  request(draft: RequestDraft, withdrawn: AbortSignal): Promise<Decision> {
    const { host } = this;
    const turn = host.active;
    const foreign = turn?.nativeId && draft.nativeTurnId !== null && draft.nativeTurnId !== turn.nativeId;
    if (host.stopping || host.exited || withdrawn.aborted || (!turn && draft.nativeTurnId !== null) || foreign) {
      return Promise.resolve(CANCEL);
    }
    return new Promise((resolve) => {
      const withdraw = () => this.settle(entry, CANCEL, "provider", true);
      const dispose = () => withdrawn.removeEventListener("abort", withdraw);
      const entry: Entry = { draft, turn: turn?.turn ?? null, visible: null, resolve, dispose };
      this.pending.add(entry);
      withdrawn.addEventListener("abort", withdraw, { once: true });
      if (draft.nativeTurnId === null || turn?.nativeId || draft.kind === "elicitation") this.reveal(entry);
    });
  }

  decide(id: string, seq: number, decision: Decision, by: "pane" | "cli"): proto.PendingRequest {
    const entry = this.shown.get(id);
    const request = entry?.visible;
    if (!entry || !request) {
      const source = this.resolved.get(id);
      throw new Error(source ? `${id} already resolved by ${source}` : `unknown request ${id}`);
    }
    if (request.seq !== seq) throw new Error(`sequence mismatch for ${id}`);
    if (!answerMatches(request, decision)) throw new Error(`invalid decision for ${id}`);
    this.host.fence();
    if (decision.kind !== "deny" && this.host.stopRequested()) throw new Error(STOPPED);
    this.settle(entry, decision, by);
    return request;
  }

  private reveal(entry: Entry) {
    const { host } = this;
    const request: proto.PendingRequest = {
      ...entry.draft,
      turn: entry.turn,
      id: this.nextId(),
      seq: host.log.nextSeq,
    };
    host.show(host.log.append({ type: "request.opened", request }));
    entry.visible = request;
    if (request.kind !== "elicitation") {
      this.shown.set(request.id, entry);
      return host.refresh();
    }
    host.notice("Provider elicitation declined by policy.");
    this.settle(entry, { kind: "deny" }, "policy");
  }

  private settle(entry: Entry, decision: Decision, by: Source, withdrawn = false): void {
    const { host } = this;
    if (!this.pending.delete(entry)) return;
    entry.dispose();
    const request = entry.visible;
    if (request) {
      this.shown.delete(request.id);
      this.resolved.set(request.id, by);
      host.forget(request.id);
      const outcome = withdrawn ? "withdrawn" : decision.kind;
      const persist =
        !withdrawn && decision.kind === "approve" && decision.persist ? { persist: decision.persist } : {};
      host.show(host.log.append({ type: "request.resolved", id: request.id, outcome, by, ...persist }));
    }
    entry.resolve(decision);
    // PROTOCOL: once the provider's callback has run, a person's decision is logged as delivered, so a
    // later epoch can tell a decision the provider took from one that died with this host.
    if (request && (by === "cli" || by === "pane" || by === "policy")) {
      setImmediate(() => {
        if (host.exited) return;
        try {
          host.show(host.log.append({ type: "request.delivered", turn: request.turn, id: request.id }));
        } catch {
          return;
        }
      });
    }
    host.refresh();
  }
}
