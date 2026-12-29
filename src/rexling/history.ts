import {
  type EventData,
  ITEM_ENVELOPE_RESERVE_BYTES,
  type Item,
  jsonByteLength,
  type MethodParams,
  type MethodResult,
  type Turn,
  truncateItemText,
} from "../protocol/rexling-v1.ts";

type ChangeType = "turn.started" | "turn.ended" | "text.delta" | "item.upsert" | "warning" | "gap";
type LiveChange = { [K in ChangeType]: { type: K; data: EventData<K> } }[ChangeType];

const memoryLimit = 8 * 1024 * 1024;

function displayItem(item: Item): Item {
  const { text, truncated } = truncateItemText(item.text);
  const result = { ...item, text, truncated: truncated || item.truncated };
  if (item.tool && jsonByteLength(item.tool) > ITEM_ENVELOPE_RESERVE_BYTES - 2048) {
    const { toolId, kind, status } = item.tool;
    result.tool = { toolId, kind, status, name: "Tool", title: "Tool", summary: null, paths: [] };
    result.truncated = true;
  }
  return result;
}

type Row = { item: Item; turnId: string; bytes: number };
type Page = MethodResult<"threads.history">;

type Seed = {
  turns: Turn[];
  coverage: Page["coverage"];
  coverageReason?: string | null | undefined;
  liveEvents: LiveChange[];
};
const expired: LiveChange = { type: "gap", data: { reason: "expired", refresh: "attach_history" } };

export class WorkerHistory {
  private readonly rows = new Map<string, Row>();
  // Keep the provider revision across suppressed deltas and row eviction.
  private readonly revisions = new Map<string, { turnId: string; revision: number }>();
  private readonly states = new Map<string, string>();
  private bytes = 0;
  private evicted = false;
  private readonly coverage: Page["coverage"];
  private readonly reason: string | null;
  activeTurnId: string | null = null;

  constructor({ turns, coverage, coverageReason }: Seed) {
    this.coverage = coverage;
    this.reason = coverageReason ?? null;
    for (const { turnId, state, items } of turns) {
      this.states.set(turnId, state);
      if (state === "working") this.activeTurnId = turnId;
      for (const item of items) this.upsert(turnId, item);
    }
  }

  hasEcho(turnId: string, operationId: string) {
    for (const row of this.rows.values())
      if (row.turnId === turnId && row.item.role === "user" && row.item.operationId === operationId) return true;
    return false;
  }

  private upsert(turnId: string, raw: Item) {
    const item = displayItem(raw);
    this.revisions.set(item.itemId, { turnId, revision: item.itemRevision });
    const bytes = jsonByteLength(item);
    this.bytes -= this.rows.get(item.itemId)?.bytes ?? 0;
    this.rows.set(item.itemId, { turnId, item, bytes });
    this.bytes += bytes;
    while (this.bytes > memoryLimit) {
      const oldest = this.rows.values().next().value!;
      this.bytes -= oldest.bytes;
      this.rows.delete(oldest.item.itemId);
      this.evicted = true;
    }
    return item;
  }

  apply(change: LiveChange): LiveChange | null {
    switch (change.type) {
      case "turn.started":
        this.activeTurnId = change.data.turnId;
        this.states.set(change.data.turnId, "working");
        break;
      case "turn.ended": {
        const { turnId, status } = change.data;
        this.states.set(turnId, status);
        if (this.activeTurnId === turnId) this.activeTurnId = null;
        for (const { turnId: id, item } of this.rows.values()) {
          if (turnId !== id) continue;
          const tool = item.tool;
          const unfinished = tool && ["started", "running"].includes(tool.status);
          if (item.partial || unfinished) {
            const revision = this.revisions.get(item.itemId)!.revision;
            if (revision === Number.MAX_SAFE_INTEGER) return expired;
            this.upsert(id, {
              ...item,
              itemRevision: revision + 1,
              partial: false,
              tool: unfinished ? { ...tool, status: "unknown" } : tool,
            });
          }
        }
        break;
      }
      case "text.delta": {
        const { turnId, itemId, itemRevision, baseItemRevision, text } = change.data;
        const prior = this.rows.get(itemId)?.item;
        const current = this.revisions.get(itemId);
        if (
          (current?.revision ?? 0) !== baseItemRevision ||
          itemRevision <= baseItemRevision ||
          (current && (current.turnId !== turnId || !prior))
        )
          return expired;
        if (current && prior?.truncated && prior.partial) {
          current.revision = itemRevision;
          return null;
        }
        const item = this.upsert(turnId, {
          itemId,
          itemRevision,
          role: "assistant",
          partial: true,
          tool: null,
          operationId: null,
          text: prior?.truncated ? prior.text : (prior?.text ?? "") + text,
          truncated: prior?.truncated ?? false,
        });
        if (item.truncated) return { type: "item.upsert", data: { turnId, item } };
        break;
      }
      case "item.upsert": {
        const { turnId, item } = change.data;
        const current = this.revisions.get(item.itemId);
        if (current && (current.turnId !== turnId || item.itemRevision <= current.revision)) return expired;
        return { type: "item.upsert", data: { turnId, item: this.upsert(turnId, item) } };
      }
      default:
        return change;
    }
    return change;
  }

  page({ before, limit, maxBytes }: MethodParams<"threads.history">): Page | null {
    const rows = [...this.rows.values()];
    const end = before === null ? rows.length : rows.findIndex((row) => row.item.itemId === before);
    if (end < 0) return null;
    const result: Page = {
      turns: [],
      earlier: null,
      coverage: this.evicted ? "partial" : this.coverage,
      reason: this.evicted ? "history_evicted" : this.reason,
    };
    const grouped = new Map<string, Turn>();
    let bytes = jsonByteLength(result);
    for (let i = end - 1; i >= 0 && end - i <= limit; i--) {
      const { turnId, item, bytes: size } = rows[i]!;
      const earlier = i === 0 ? null : item.itemId;
      const existing = grouped.get(turnId);
      const turn: Turn = existing ?? { turnId, state: this.states.get(turnId) ?? "working", items: [] };
      const extra = existing ? 1 : jsonByteLength(turn) + Number(grouped.size > 0);
      const total = bytes + extra + size + jsonByteLength(earlier) - jsonByteLength(result.earlier);
      if (total > maxBytes) break;
      bytes = total;
      if (existing) grouped.delete(turnId);
      grouped.set(turnId, turn);
      turn.items.unshift(item);
      result.earlier = earlier;
    }
    result.turns = [...grouped.values()].reverse();
    return result;
  }
}
