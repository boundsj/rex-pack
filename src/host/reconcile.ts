import { OVERDUE_RESET_CAP_MS, validateResetWindow } from "../protocol/common.ts";
import type { HostSpec, LogEvent } from "../protocol/host.ts";
import { type Failure, type ProviderSession, transportFailure } from "../protocol/session.ts";
import { within } from "../sys/process.ts";
import type { EventLog } from "./eventlog.ts";
import {
  type ActiveTurn,
  type Continuation,
  type Ended,
  RESUME_NUDGE,
  type Retry,
  STOPPED,
  type TurnBy,
} from "./retry.ts";
import { eventsForEpoch, readTurnInput } from "./state.ts";

type Identity = { accountFingerprint?: string | null; effectiveModel?: string | null };
type Resume = NonNullable<HostSpec["resume"]>;
type Accepted = Extract<LogEvent, { type: "turn.accepted" }>;
export const RECONCILING = "host is reconciling previous turn; retry shortly";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * INVARIANT: a replacement host started without a resume plan refuses input while an earlier turn
 * has no recorded end (a wait counts as ended once its continuation chain ended), or while its
 * provider identity differs from, or has not yet confirmed, the earlier epoch's.
 */
export function replacementHold(spec: HostSpec, prior: LogEvent[], current: Identity): string | null {
  if (spec.epoch === 1) return null;
  const ended = new Set(prior.flatMap((event) => (event.type === "turn.ended" ? [event.turn] : [])));
  const continuedBy = new Map<number, number>();
  for (const event of prior) {
    if (event.type !== "turn.waiting") continue;
    const next = prior.find((e) => e.type === "turn.accepted" && e.continuationId === event.continuationId);
    if (next?.type === "turn.accepted") continuedBy.set(event.turn, next.turn);
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const [turn, next] of continuedBy) {
      if (ended.has(turn) || !ended.has(next)) continue;
      ended.add(turn);
      changed = true;
    }
  }
  const open = prior.find((event) => event.type === "turn.accepted" && !ended.has(event.turn));
  const closed = `host epoch ${spec.epoch}`;
  if (open?.type === "turn.accepted") {
    return `turn ${open.turn} from an earlier host has no recorded end; ${closed} takes no input until it is reconciled`;
  }
  const lastStart = prior.findLast((event) => event.type === "host.started");
  let account: string | null | undefined;
  let model: string | null | undefined;
  for (const event of lastStart?.type === "host.started" ? eventsForEpoch(prior, lastStart.epoch) : prior) {
    if (event.type !== "session.ready" && event.type !== "session.identified") continue;
    if (event.accountFingerprint !== undefined) account = event.accountFingerprint;
    if (event.effectiveModel !== undefined) model = event.effectiveModel;
  }
  if (account && current.accountFingerprint && account !== current.accountFingerprint) {
    return `${closed} signed in to a different provider account than the earlier host; it takes no input until it is reconciled`;
  }
  if (model && current.effectiveModel && model !== current.effectiveModel) {
    return `${closed} runs ${current.effectiveModel}, not the earlier host's ${model}; it takes no input until it is reconciled`;
  }
  if (model && !current.effectiveModel)
    return `${closed} has not confirmed it runs the earlier host's ${model}; it takes no input until it does`;
  return null;
}

/** What resume reconciliation needs from the host loop. */
export interface ReconcileHost {
  readonly spec: HostSpec;
  readonly log: EventLog;
  readonly retry: Retry;
  readonly stopping: boolean;
  readonly exited: boolean;
  readonly session: ProviderSession | undefined;
  readonly identity: Identity;
  readonly runModel: string | null | undefined;
  readonly sessionModel: string | null;
  active: ActiveTurn | null;
  stopRequested(): boolean;
  parentStopRequested(): boolean;
  freshReport(sentAt: number): boolean;
  finishTurn(turn: Pick<ActiveTurn, "turn" | "sentAt" | "model">, ended: Ended): void;
  accept(text: string, commandId: string, by: TurnBy, continuation: Continuation): unknown;
  judge(): void;
  notice(text: string): void;
  refresh(): void;
  shutdown(): Promise<void>;
}

export const heldFailure = (why: string): Failure => ({
  class: "provider",
  message: `held for inspection: ${why}`,
  code: "held_for_inspection",
  retryable: false,
});

/**
 * SAFETY: a resumed host settles the turn its predecessor left unfinished before it takes input. It
 * never sends the original input again once its dispatch may have begun, and never continues as
 * another account or model; anything it can't determine is held for a person.
 */
export class Reconciler {
  private state: "pending" | "done" | "closed" = "pending";
  private closedWhy: string | null = null;
  private settled = false;
  private readonly host: ReconcileHost;
  private readonly r: Resume;
  private readonly prior: LogEvent[];
  private readonly accepted: Accepted | undefined;
  private readonly sentAt: number;

  constructor(host: ReconcileHost, r: Resume, prior: LogEvent[]) {
    this.host = host;
    this.r = r;
    this.prior = prior;
    this.accepted = prior.find((e): e is Accepted => e.type === "turn.accepted" && e.turn === r.sourceTurn);
    this.sentAt = this.accepted ? Date.parse(this.accepted.at) : Number.POSITIVE_INFINITY;
  }

  private get model(): string | null {
    const ended = this.prior.findLast(
      (e) => e.type === "turn.ended" && e.turn === this.r.sourceTurn && e.model !== undefined,
    );
    return ended?.type === "turn.ended" ? (ended.model ?? this.host.sessionModel) : this.host.sessionModel;
  }

  /** Why the resumed session runs as someone or something other than the interrupted one, or null. */
  mismatch(strict: boolean): string | null {
    const expectedAccount = this.r.expectedAccountFingerprint ?? null;
    const expectedModel = this.r.expectedEffectiveModel ?? null;
    const account = this.host.identity.accountFingerprint ?? null;
    const model = this.host.identity.effectiveModel ?? this.host.runModel ?? null;
    if (strict && expectedAccount === null) return "the interrupted session's provider account was never verified";
    if (strict && expectedModel === null) return "the interrupted session's model was never recorded";
    const differs = (want: string | null, have: string | null) =>
      want !== null && have !== want && (strict || have !== null);
    if (differs(expectedAccount, account)) {
      return account === null
        ? "the provider account could not be confirmed"
        : "the provider is signed in to a different account than the interrupted session";
    }
    if (!differs(expectedModel, model)) return null;
    return model === null
      ? `the provider could not confirm it runs ${expectedModel}`
      : `the provider runs ${model}, not the interrupted session's ${expectedModel}`;
  }

  /** Why input stays closed, or null once reconciliation allows it. */
  hold(): string | null {
    const epoch = `host epoch ${this.host.spec.epoch}`;
    if (this.state === "pending")
      return `${epoch} is reconciling turn ${this.r.sourceTurn} from the earlier host; ${RECONCILING}`;
    if (this.state === "closed") return this.closedWhy;
    const mismatch = this.mismatch(false);
    return mismatch ? `${mismatch}; ${epoch} takes no input` : null;
  }

  /** End the source turn without sending anything, once. `held` marks an outcome nothing resumes by itself. */
  private settle(status: Ended["status"], extra: Omit<Ended, "status"> = {}, next: "done" | "closed" = "done"): void {
    this.state = next;
    if (this.settled) return;
    this.settled = true;
    this.host.finishTurn({ turn: this.r.sourceTurn, sentAt: this.sentAt, model: this.model }, { status, ...extra });
  }

  private holdFor(why: string): void {
    this.settle("failed", { failure: heldFailure(why), held: true });
  }

  private close(why: string, stopped = false): void {
    this.closedWhy = `${why}; host epoch ${this.host.spec.epoch} takes no input`;
    if (stopped) this.settle("interrupted", { failure: transportFailure(STOPPED) }, "closed");
    else this.settle("failed", { failure: heldFailure(why), held: true }, "closed");
  }

  private stopped(): boolean {
    if (!this.host.stopRequested() && !this.host.parentStopRequested()) return false;
    this.close(STOPPED, true);
    queueMicrotask(() => void this.host.shutdown());
    return true;
  }

  /** Whatever went wrong, the source turn is held and nothing continues it by itself. */
  fail(why: string, failure: Failure = heldFailure(why)): void {
    this.closedWhy = why;
    this.state = "closed";
    try {
      this.settle("failed", { failure, held: true }, "closed");
    } catch {
      this.state = "closed";
    }
  }

  async run() {
    const { host, r, accepted } = this;
    const source = r.sourceTurn;
    if (!accepted) return this.close(`turn ${source} has no record of being accepted`);
    const mismatch = this.mismatch(true);
    if (mismatch) return this.close(mismatch);
    if (this.stopped()) return;
    if (r.restoreWaitResetAt) return this.restoreWait(r.restoreWaitResetAt);
    if (host.freshReport(this.sentAt)) return this.settle("completed");
    const delivery = r.delivery ?? "uncertain_dispatch";
    if (delivery === "not_dispatched") {
      if (this.prior.some((e) => e.type === "turn.dispatching" && e.turn === source)) {
        return this.holdFor(`turn ${source} may have been sent before the host stopped`);
      }
      const text = readTurnInput(host.spec.hostDir, source);
      if (text === null) return this.holdFor(`turn ${source}'s input was not saved`);
      return this.send(text, `turn ${source} was never sent before the host stopped`);
    }
    const provider = host.session;
    if (!provider?.inspectTurn)
      return this.holdFor(`${host.spec.worker ?? host.spec.provider} can't report what became of turn ${source}`);
    const steers = this.prior.flatMap((e) => (e.type === "turn.steered" && e.turn === source ? [e.commandId] : []));
    let inspection: Awaited<ReturnType<NonNullable<ProviderSession["inspectTurn"]>>>;
    try {
      const ask = () => provider.inspectTurn!(r.nativeTurnId ?? null, r.commandId ?? accepted.commandId, steers);
      inspection = await within(ask, 30_000, "provider history check timed out");
    } catch (error) {
      return this.holdFor(`could not read the provider's history (${message(error)})`);
    }
    if (host.stopping || host.exited || this.stopped()) return;
    if (host.freshReport(this.sentAt)) return this.settle("completed");
    this.follow(inspection, delivery === "uncertain_dispatch");
  }

  private follow(inspection: Awaited<ReturnType<NonNullable<ProviderSession["inspectTurn"]>>>, uncertain: boolean) {
    const { host, r, accepted } = this;
    const source = r.sourceTurn;
    const detail = inspection.detail ? ` (${inspection.detail})` : "";
    switch (inspection.state) {
      case "running": {
        const nativeId = inspection.nativeTurnId ?? r.nativeTurnId ?? undefined;
        if (!nativeId || !accepted)
          return this.holdFor(`the provider reports turn ${source} running but gave no turn ID${detail}`);
        host.active = {
          turn: source,
          sentAt: this.sentAt,
          commandId: accepted.commandId,
          nativeId,
          confirmed: true,
          dispatched: true,
          model: this.model,
          early: [],
          interruptPending: false,
          by: accepted.by,
          rootTurn: accepted.rootTurn ?? source,
          interrupting: false,
          lastActivityAt: Date.now(),
        };
        this.state = "done";
        host.notice(`Following turn ${source}, which the provider is still running.`);
        return host.refresh();
      }
      case "completed":
        return this.settle("completed");
      case "failed":
        if (inspection.failure && !inspection.failure.retryable)
          return this.settle("failed", { failure: inspection.failure });
        return this.send(RESUME_NUDGE, `turn ${source} failed when the host stopped`);
      case "interrupted":
        return this.send(RESUME_NUDGE, `turn ${source} was interrupted when the host stopped`);
      default:
        return this.holdFor(
          uncertain
            ? `rex-pack can't tell whether the provider got turn ${source}'s input${detail}; it was not sent again`
            : `the provider has no record of how turn ${source} ended${detail}`,
        );
    }
  }

  private send(text: string, why: string) {
    const { host, r } = this;
    const id = r.continuationId;
    if (!id) return this.holdFor("no continuation ID was given for the resume");
    if (host.log.seenContinuationIds.has(id) || host.log.seenCommandIds.has(id)) {
      return this.holdFor("the resume continuation was already sent");
    }
    this.state = "done";
    host.judge();
    const rootTurn = r.rootTurn ?? this.accepted?.rootTurn ?? r.sourceTurn;
    const failure = transportFailure(why);
    const deadlineMs = Date.now() + 10 * 60_000;
    host.accept(text, id, "resume", {
      rootTurn,
      sourceTurn: r.sourceTurn,
      continuationId: id,
      reason: "interruption",
      sourceSentAt: this.sentAt,
      deadlineMs,
      failure,
    });
  }

  private restoreWait(resetAtIso: string) {
    const { host, r } = this;
    const source = r.sourceTurn;
    const saved = this.prior.findLast(
      (e): e is Extract<LogEvent, { type: "turn.waiting" }> => e.type === "turn.waiting" && e.turn === source,
    );
    if (!saved) return this.holdFor(`turn ${source} has no recorded usage-limit wait to restore`);
    const window = validateResetWindow(resetAtIso, Date.now());
    const failure = r.restoreWaitFailure ?? saved.failure;
    if (!window.ok) {
      const overdue = `${failure.message}; not continued: the usage limit reset is more than 24 hours overdue`;
      return this.settle("failed", { failure: { ...failure, message: overdue } });
    }
    if (host.log.seenContinuationIds.has(saved.continuationId))
      return this.holdFor("the usage-limit continuation was already sent");
    this.state = "done";
    host.retry.restore(saved, {
      turn: source,
      rootTurn: saved.rootTurn,
      sentAt: this.sentAt,
      model: this.model,
      resetAt: new Date(window.resetAtMs).toISOString(),
      resetAtMs: window.resetAtMs,
      attempt: saved.attempt,
      continuationId: saved.continuationId,
      deadlineMs: window.resetAtMs + OVERDUE_RESET_CAP_MS,
      failure,
      confirmed: this.prior.some((e) => e.type === "turn.confirmed" && e.turn === source),
      accountFingerprint: r.expectedAccountFingerprint ?? host.identity.accountFingerprint,
      effectiveModel: r.expectedEffectiveModel ?? host.runModel,
    });
  }
}
