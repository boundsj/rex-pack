import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { folderReview, reference, toolReview, validAnswers, withheld } from "../protocol/rexling-review.ts";
import {
  type Detail,
  type Folder,
  Folder as FolderSchema,
  IdToken,
  isWithinDecisionBudget,
  type MethodParams,
  Ref as RefSchema,
  METHOD_SCHEMAS as rpc,
  Selection,
  Uuid,
} from "../protocol/rexling-v1.ts";
import { type Decision, TurnConfirmationEvidence } from "../protocol/session.ts";
import type { WorkerHistory } from "./history.ts";
import type { LiveChange, ScriptedFixture, SendScenario } from "./scripted.ts";
import { projectBlocked, type WorkerProfile, WorkerProvider } from "./worker-provider.ts";

export const Action = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("threads.send"), params: rpc["threads.send"].params }),
  z.strictObject({ method: z.literal("threads.cancel"), params: rpc["threads.cancel"].params }),
  z.strictObject({ method: z.literal("requests.get"), params: rpc["requests.get"].params }),
  z.strictObject({ method: z.literal("requests.approve"), params: rpc["requests.approve"].params }),
  z.strictObject({ method: z.literal("requests.deny"), params: rpc["requests.deny"].params }),
  z.strictObject({ method: z.literal("requests.answer"), params: rpc["requests.answer"].params }),
]);
export type Action = z.output<typeof Action>;
export const Control = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("opened"), ref: RefSchema, owner: IdToken.nullable() }),
  z.strictObject({ type: z.literal("closed"), requestId: Uuid, state: z.enum(["expired", "withdrawn", "cancelled"]) }),
  z.strictObject({ type: z.literal("folder"), owner: IdToken.nullable(), folder: FolderSchema }),
  z.strictObject({ type: z.literal("effective"), selection: Selection }),
  z.strictObject({ type: z.literal("delivery"), operationId: Uuid, evidence: TurnConfirmationEvidence.nullable() }),
  z.strictObject({ type: z.literal("unavailable") }),
  z.strictObject({ type: z.literal("steer"), enabled: z.boolean() }),
]);
export type Control = z.infer<typeof Control>;
type Ask = { resolve?: (decision: Decision) => void; detail: Detail; owner: string | null; timer?: NodeJS.Timeout };
type Turn = { turnId: string; scenario: SendScenario; timer?: NodeJS.Timeout };
export const textTag = (text: string) => createHash("sha256").update(text).digest("base64url");
export const answerTag = (answers: MethodParams<"requests.answer">["answers"]) =>
  textTag(
    JSON.stringify(answers.toSorted((a, b) => a.id.localeCompare(b.id, "en")).map(({ id, value }) => [id, value])),
  );

export class WorkerActions {
  private readonly project: string;
  private readonly profile: WorkerProfile;
  private readonly bridge?: WorkerProvider;
  private unavailable = false;
  private effective?: Selection;
  private readonly fixture: ScriptedFixture;
  private readonly history: WorkerHistory;
  private readonly valid: () => boolean;
  private readonly emit: (event: LiveChange | Control) => void;
  private readonly grants = new Set<string>();
  private readonly asks = new Map<string, Ask>();
  private readonly processed = new Map<string, unknown>();
  readonly tags = new Map<string, string>();
  private phase: string;
  private turn: Turn | undefined;
  constructor(
    profile: WorkerProfile,
    bridge: boolean,
    fixture: ScriptedFixture,
    history: WorkerHistory,
    valid: () => boolean,
    emit: WorkerActions["emit"],
  ) {
    this.project = profile.project;
    this.profile = profile;
    this.fixture = fixture;
    this.history = history;
    this.valid = valid;
    this.emit = emit;
    this.phase = fixture.folder?.initialState ?? "trusted";
    if (bridge) {
      this.phase = projectBlocked(profile) ?? this.phase;
      this.bridge = new WorkerProvider(profile, {
        emit,
        valid,
        review: (detail, signal) => this.review(detail, signal),
        effective: (selection) => {
          this.effective = selection;
          emit({ type: "effective", selection });
        },
        accepted: (id, text) => this.item(id, text, id),
        settled: (operationId, evidence) => {
          if (this.processed.get(operationId) !== "unknown") return;
          this.processed.set(operationId, evidence ? { echo: operationId, evidence } : "not_sent");
          emit({ type: "delivery", operationId, evidence });
        },
        unavailable: () => {
          this.unavailable = true;
          emit({ type: "unavailable" });
        },
        blocked: () => this.stop("changed"),
        end: (id, status) => this.end(id, status),
      });
    } else {
      this.effective = profile.selection;
      if (profile.provider === "agy" || profile.provider === "pi")
        for (const scenario of fixture.sendScenarios) scenario.allowSteer = false;
    }
  }
  shutdown() {
    return this.bridge?.close();
  }
  private async review(detail: Detail, signal: AbortSignal): Promise<Decision> {
    if (signal.aborted || this.stopped || detail.turnId !== this.history.activeTurnId) return { kind: "cancel" };
    const { promise, resolve } = Promise.withResolvers<Decision>();
    const ask = { detail, owner: null, resolve };
    const abort = () => this.close(ask, "withdrawn");
    signal.addEventListener("abort", abort, { once: true });
    this.remember(ask);
    try {
      return await promise;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  folder(device: string): Folder {
    if (
      !this.valid() ||
      (this.bridge && this.phase !== "hooks" && this.phase !== "settings" && projectBlocked(this.profile))
    )
      this.stop("changed");
    const state = this.grants.has(device) ? "trusted" : this.phase;
    const challenge = [...this.asks.values()].find((a) => a.owner === device);
    return { project: this.project, state, requestId: challenge?.detail.requestId ?? null };
  }
  private remember(ask: Ask, ms?: number) {
    const { detail, owner } = ask;
    this.asks.set(detail.requestId, ask);
    if (ms !== undefined)
      ask.timer = setTimeout(() => {
        this.close(ask, owner ? "expired" : "withdrawn");
        this.schedule();
      }, ms);
    this.emit({ type: "opened", ref: reference(detail), owner });
  }
  private close(ask: Ask, state?: "withdrawn" | "expired" | "cancelled") {
    clearTimeout(ask.timer);
    const { requestId } = ask.detail;
    if (!this.asks.delete(requestId)) return;
    if (state) ask.resolve?.({ kind: "cancel" });
    if (state) this.emit({ type: "closed", requestId, state });
  }
  attach(device: string) {
    let current = this.folder(device);
    if (current.state === "request" && !current.requestId) {
      const ms = this.fixture.folder?.challengeExpiresMs ?? 120000;
      this.remember({ detail: folderReview(randomUUID(), this.project, ms), owner: device }, ms);
      current = this.folder(device);
      this.emit({ type: "folder", owner: device, folder: current });
    }
    const pending = [...this.asks.values()]
      .filter((a) => !a.owner || a.owner === device)
      .map((a) => reference(a.detail));
    return { folder: current, pending, steer: this.turn?.scenario.allowSteer ?? false };
  }
  private item(turnId: string, text: string, operationId: string | null) {
    this.emit({
      type: "item.upsert",
      data: {
        turnId,
        item: {
          itemId: randomUUID(),
          itemRevision: 1,
          text,
          role: operationId ? "user" : "assistant",
          partial: false,
          truncated: false,
          operationId,
          tool: null,
        },
      },
    });
  }
  private end(turnId: string, status: "interrupted" | "completed" | "failed") {
    if (this.history.activeTurnId !== turnId) return;
    clearTimeout(this.turn?.timer);
    this.turn = undefined;
    for (const a of this.asks.values()) if (a.detail.turnId === turnId) this.close(a, "cancelled");
    this.emit({ type: "turn.ended", data: { turnId, status, reason: null, speed: null } });
  }
  get stopped() {
    return this.phase === "declined" || this.phase === "changed";
  }
  stop(state: "declined" | "changed") {
    if (this.stopped) return;
    this.phase = state;
    void this.shutdown();
    this.grants.clear();
    const closeState = state === "changed" ? "withdrawn" : "cancelled";
    for (const a of this.asks.values()) this.close(a, closeState);
    if (state === "declined") {
      if (this.history.activeTurnId) this.end(this.history.activeTurnId, "interrupted");
      this.emit({ type: "folder", owner: null, folder: { project: this.project, state, requestId: null } });
      return;
    }
    this.emit({ type: "folder", owner: null, folder: { project: this.project, state, requestId: null } });
    if (this.bridge) {
      this.unavailable = true;
      this.emit({ type: "unavailable" });
    }
    if (this.history.activeTurnId) this.end(this.history.activeTurnId, "interrupted");
  }
  private schedule() {
    const active = this.turn;
    if (!active || active.timer || [...this.asks.values()].some((a) => !a.owner)) return;
    const { turnId, scenario } = active;
    active.timer = setTimeout(
      () => {
        if (this.turn !== active || this.history.activeTurnId !== turnId) return;
        if (!this.valid()) return this.stop("changed");
        if (scenario.replyText !== undefined) this.item(turnId, scenario.replyText, null);
        this.end(turnId, "completed");
      },
      scenario.delayMs ?? (scenario.behavior === "slow_for_cancel" ? 30000 : 0),
    );
  }
  private dispatch(params: Extract<Action, { method: "threads.send" }>["params"]) {
    const { text, operationId, activeTurnId } = params;
    this.tags.set(operationId, textTag(text));
    if (this.bridge) {
      this.emit({ type: "turn.started", data: { turnId: operationId, operationId } });
      return this.bridge.send(operationId, text);
    }
    const scenarios = this.fixture.sendScenarios;
    const i = scenarios.findIndex((s) => !s.matchText || text.includes(s.matchText));
    const scenario = i < 0 ? undefined : scenarios.splice(i, 1)[0];
    if (scenario?.behavior === "drop_before_dispatch") return "not_sent";
    const turnId = activeTurnId ?? operationId;
    if (!activeTurnId) {
      this.turn = { turnId, scenario: scenario ?? { behavior: "complete", allowSteer: false, requests: [] } };
      this.emit({ type: "steer", enabled: this.turn.scenario.allowSteer });
      this.emit({ type: "turn.started", data: { turnId, operationId } });
    }
    this.item(turnId, text, operationId);
    if (scenario?.requests.length && this.turn) {
      clearTimeout(this.turn.timer);
      delete this.turn.timer;
      for (const ask of scenario.requests)
        this.remember({ detail: this.scriptedDetail(turnId, ask), owner: null }, ask.withdrawAfterMs);
    }
    this.schedule();
    return scenario?.behavior === "drop_after_dispatch" ? "unknown" : { echo: operationId };
  }
  private scriptedDetail(turnId: string, ask: SendScenario["requests"][number]) {
    const detail = toolReview(randomUUID(), this.project, turnId, ask);
    return this.profile.provider === "agy" && detail.kind === "question"
      ? withheld(detail, "unsupported_action")
      : detail;
  }
  async handle(device: string, action: Action, apply: boolean) {
    if (!apply || !("operationId" in action.params)) return this.execute(device, action, apply);
    const { operationId } = action.params;
    if (this.processed.has(operationId)) return "unknown";
    if (action.method === "requests.answer") this.tags.set(operationId, answerTag(action.params.answers));
    this.processed.set(operationId, "unknown");
    const result = await this.execute(device, action, true);
    if (this.processed.get(operationId) === "unknown") this.processed.set(operationId, result);
    return this.processed.get(operationId);
  }
  feed() {
    return {
      activeTurnId: this.history.activeTurnId,
      access: {
        trusted: this.phase === "trusted",
        grants: [...this.grants],
        ...(this.stopped && { stopped: true }),
      },
      reconcile: true,
      ...(this.unavailable && { reason: "provider_session_closed" }),
    };
  }
  reconcile(operationId: string, turnId: string | null, requestId: string | null) {
    // Fence an unseen ID synchronously before reporting absence to the coordinator.
    if (!this.processed.has(operationId)) this.processed.set(operationId, "not_sent");
    const result = this.processed.get(operationId);
    if (!this.bridge && result === "unknown" && turnId && this.history.hasEcho(turnId, operationId))
      return { echo: operationId, history: true };
    if (result === "not_sent" && requestId && this.asks.has(requestId)) return "fenced_open";
    return result;
  }
  private execute(device: string, action: Action, apply: boolean) {
    const { method, params } = action;
    const { state } = this.folder(device);
    const trusted = state === "trusted";
    if (
      (this.profile.provider === "agy" || this.profile.provider === "pi") &&
      (method === "requests.answer" || (method === "threads.send" && params.activeTurnId))
    )
      return "unsupported_action";
    if (state === "changed") return "project_changed";
    if (state === "hooks") return "hooks_blocked";
    if (state === "settings") return "settings_changed";

    if (method === "threads.send" || method === "threads.cancel") {
      if (!trusted) return "trust_required";
      if (this.unavailable) return "thread_unavailable";
      if (method === "threads.cancel") {
        if (params.turnId !== this.history.activeTurnId) return "turn_changed";
        if (apply && this.bridge) return this.bridge.cancel().catch(() => "unknown");
        if (apply) this.end(params.turnId, "interrupted");
        return "ok";
      }
      if ([...this.asks.values()].some((a) => !a.owner)) return "busy";
      if (params.activeTurnId !== this.history.activeTurnId) return params.activeTurnId ? "turn_changed" : "busy";
      if (params.activeTurnId && !this.turn?.scenario.allowSteer) return "unsupported_action";
      return apply ? this.dispatch(params) : "ok";
    }
    const ask = this.asks.get(params.requestId);
    if (!ask || (ask.owner && ask.owner !== device)) return "stale_request";
    const detail = { ...ask.detail, seq: params.seq };
    if (detail.expiresAt && Date.parse(detail.expiresAt) <= Date.now()) return "request_expired";
    if (!ask.owner && !trusted && method !== "requests.deny")
      return method === "requests.get" ? withheld(detail, "trust_required") : "trust_required";
    if (method === "requests.get")
      return isWithinDecisionBudget(detail) ? detail : withheld(detail, "details_too_large");
    const outcome = method.slice("requests.".length);
    if (!detail.allowed.includes(outcome) || (!isWithinDecisionBudget(detail) && outcome !== "deny"))
      return "details_unavailable";
    if (method === "requests.answer" && !validAnswers(detail, params.answers)) return "invalid_answer";
    if (apply) {
      this.close(ask);
      if (ask.owner) {
        if (method === "requests.deny") this.stop("declined");
        else {
          this.grants.add(device);
          this.emit({ type: "folder", owner: device, folder: this.folder(device) });
        }
      } else if (ask.resolve) {
        if (method === "requests.answer")
          ask.resolve({ kind: "answer", answers: Object.fromEntries(params.answers.map((a) => [a.id, a.value])) });
        else ask.resolve({ kind: method === "requests.approve" ? "approve" : "deny" });
      } else this.schedule();
    }
    return "ok";
  }
  reconnect() {
    if (this.unavailable) this.emit({ type: "unavailable" });
    if (this.effective) this.emit({ type: "effective", selection: this.effective });
    if (this.stopped)
      this.emit({ type: "folder", owner: null, folder: { project: this.project, state: this.phase, requestId: null } });
    for (const { detail, owner } of this.asks.values()) this.emit({ type: "opened", ref: reference(detail), owner });
    this.emit({ type: "steer", enabled: this.turn?.scenario.allowSteer ?? false });
  }
}
