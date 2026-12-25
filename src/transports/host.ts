import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { isUnknownDelivery, RejectedOperation } from "../host/control.ts";
import {
  assertSupportedProtocol,
  claimedEpochs,
  eventsForEpoch,
  hostLiveness,
  LegacyHostError,
  readHostLease,
  snapshot,
  withLeaseLock,
} from "../host/state.ts";
import { briefPath } from "../jobfiles.ts";
import {
  type Ctx,
  errorText,
  fieldsOf,
  findAnchor,
  holdJob,
  isActive,
  iso,
  joinDetail,
  judgeResume,
  layoutLock,
  notResumed,
  observeLive,
  parentStopped,
  type ResumeResult,
  type ResumeRun,
  resumeSource,
  type SentJob,
  settleDecision,
  settled,
  stopRequested,
  type TurnOutcome,
  unresolvedSend,
  writeOutcome,
} from "../lifecycle.ts";
import type { LogEvent, PendingRequest } from "../protocol/host.ts";
import { type ResumeDecision, recentAutoResumeCount, reserveAutoResume } from "../resume.ts";
import { paneState } from "../rex.ts";
import type { Job } from "../store.ts";
import { LockWaitEnded } from "../sys/locks.ts";
import {
  type AcceptedEvent,
  chainState,
  deadHostReason,
  HostProcess,
  providerExitUnconfirmed,
  type ResumeOutcome,
  type ResumePlan,
  sentNothing,
  undeliveredRequests,
} from "./host-process.ts";
import { pruneInspection } from "./host-prune.ts";

export type { ResumePlan } from "./host-process.ts";

type Takeover = Extract<ResumeDecision, { action: "resume" | "restore_wait" }>;
const MAX = Number.MAX_SAFE_INTEGER;
const isAccepted = (turn: number) => (e: LogEvent) => e.type === "turn.accepted" && e.turn === turn;

/** The newest logged event of `turn`'s window: its own events, its native turns', and its requests'. */
function turnActivityAt(events: LogEvent[], turn: number | null): string | null {
  const start = turn === null ? -1 : events.findLastIndex(isAccepted(turn));
  if (start < 0) return null;
  const native = new Set<string>();
  const requests = new Set<string>();
  let last: string | null = null;
  for (const e of events.slice(start)) {
    if (e.type === "turn.accepted" && e.turn !== turn) break;
    const own = "turn" in e && e.turn === turn;
    if (own && (e.type === "turn.started" || e.type === "turn.confirmed" || e.type === "turn.steered"))
      native.add(e.nativeTurnId);
    if (e.type === "request.opened" && e.request.turn === turn) requests.add(e.request.id);
    const mine =
      e.type === "turn.probed"
        ? own && e.state === "active"
        : own ||
          ("nativeTurnId" in e && native.has(e.nativeTurnId)) ||
          ("id" in e && requests.has(e.id)) ||
          (e.type === "request.opened" && requests.has(e.request.id));
    if (mine) last = e.at;
  }
  return last;
}

/** The host folder's published lease epoch and newest claim, to notice a takeover across an await. */
function hostOwners(hostDir: string): string {
  return `${readHostLease(hostDir)?.epoch ?? 0}:${claimedEpochs(hostDir).at(-1) ?? 0}`;
}

/**
 * PROTOCOL: for host jobs the event log, not the send reply, decides which turn the row follows, so a
 * lost reply or an exited CLI can't lose an accepted turn.
 */
function trySnapshot(...args: Parameters<typeof snapshot>): boolean {
  try {
    snapshot(...args);
    return true;
  } catch {
    return false;
  }
}

export class HostTransport extends HostProcess {
  readonly name = "host";
  readonly takeovers = true;
  readonly sharedReport = false;
  readonly closedPane = "cannot resume because its worker pane is closed";

  /** Structured workers have nothing to check before launch. */
  preflight(): void {
    return;
  }

  prompt(job: Job): string {
    return readFileSync(briefPath(job), "utf8");
  }

  reconcile(ctx: Ctx, job: Job, how: { pinned?: boolean; latest?: boolean; launch?: boolean; session?: boolean } = {}) {
    if (how.session) return this.recordNativeSession(ctx, job);
    let row = how.pinned ? this.followPinned(ctx, job) : this.reconcileAcceptance(ctx, job, how.latest === true);
    if (how.launch && row.turn === null && row.pending_command_id) row = this.reconcilePendingLaunch(ctx, row);
    return row;
  }

  /** Save the provider's native session ID from the current epoch; never over a newer epoch's row. */
  private recordNativeSession(ctx: Ctx, job: Job): Job {
    const all = this.events(job);
    const epoch = this.observedEpoch(job, all);
    let id: string | null = null;
    for (const event of eventsForEpoch(all, epoch)) {
      if (event.type === "session.ready" && event.nativeSessionId) id = event.nativeSessionId;
      else if (event.type === "session.identified") id = event.nativeSessionId;
    }
    if (id === null || (id === job.native_session_id && job.host_epoch === epoch)) return job;
    const guard = { turn: job.turn, maxSeq: MAX, hostEpoch: epoch };
    return ctx.store.updateIf(job.id, guard, { native_session_id: id, host_epoch: epoch });
  }

  private recordAcceptance(ctx: Ctx, job: Job, accepted: AcceptedEvent): Job {
    if ((job.turn ?? 0) >= accepted.turn) return job;
    const guard = { turn: job.turn, maxSeq: accepted.seq - 1, pendingCommandId: job.pending_command_id };
    const pending = job.pending_command_id === accepted.commandId ? null : job.pending_command_id;
    const detail = job.turn === null ? job.detail : null;
    const fields = { ...rerun(accepted), pending_command_id: pending, detail, interruption_reason: null };
    return ctx.store.updateIf(job.id, guard, { ...fields, held_for_inspection: false });
  }

  /** The acceptance of the newest turn the host started by itself to continue the row's own turn. */
  private continuation(job: Job): AcceptedEvent | undefined {
    if (job.turn === null || job.status === "cancelled") return;
    const events = this.events(job);
    const { turn } = chainState(events, job.turn);
    return turn > job.turn ? (events.find(isAccepted(turn)) as AcceptedEvent | undefined) : undefined;
  }

  private reconcileAcceptance(ctx: Ctx, job: Job, latest = false): Job {
    if (job.status === "cancelled") return job;
    const pending = job.pending_command_id;
    if (pending && this.events(job).some((e) => e.type === "turn.steered" && e.commandId === pending)) {
      job = ctx.store.updateIf(
        job.id,
        { turn: job.turn, maxSeq: MAX, pendingCommandId: pending },
        { pending_command_id: null },
      );
    }
    const next = this.continuation(job);
    if (next) job = this.recordAcceptance(ctx, job, next);
    for (;;) {
      if (!latest && !job.pending_command_id) return job;
      const accepted = this.events(job).findLast(
        (e): e is AcceptedEvent => e.type === "turn.accepted" && (latest || e.by === "cli"),
      );
      if (!accepted || (job.turn ?? 0) >= accepted.turn) return job;
      const updated = this.recordAcceptance(ctx, job, accepted);
      if (updated.event_seq >= accepted.seq || updated.status === "cancelled") return updated;
      const same = (k: "turn" | "event_seq" | "pending_command_id") => updated[k] === job[k];
      if (same("turn") && same("event_seq") && same("pending_command_id")) return updated;
      job = updated;
    }
  }

  /** A launch whose first prompt is pending settles once its host is proven gone without accepting it. */
  private reconcilePendingLaunch(ctx: Ctx, job: Job): Job {
    if (job.status !== "launching" || job.turn !== null || !job.pending_command_id || !this.hostExited(job)) return job;
    const current = this.reconcileAcceptance(ctx, job);
    if (current.turn !== null || !current.pending_command_id) return current;
    const pending = current.pending_command_id;
    const guard = {
      turn: null,
      maxSeq: current.event_seq,
      statuses: ["launching"] as const,
      pendingCommandId: pending,
    };
    const settled = stopRequested(ctx, current)
      ? { status: "cancelled" as const, reset_at: null, wait_reason: null }
      : { status: "exited" as const, detail: "host exited before accepting the first prompt" };
    return ctx.store.updateIf(job.id, guard, { ...settled, pending_command_id: null, finished_at: iso(ctx) });
  }

  /** The stored row follows the pinned turn's continuation, and the pinned copy with it. */
  private followPinned(ctx: Ctx, job: Job): Job {
    const accepted = this.continuation(job);
    if (!accepted) return job;
    const row = ctx.store.get(job.id);
    const stored = row.status === "cancelled" ? row : this.recordAcceptance(ctx, row, accepted);
    if (stored.turn === accepted.turn) return stored;
    return { ...job, ...rerun(accepted), detail: null };
  }

  /**
   * INVARIANT: an earlier send with an unknown outcome keeps its command ID until the log settles it;
   * a refusal before any frame may have reached the host drops it.
   */
  async submit(ctx: Ctx, job: Job, text: string, _detail: string | null, followUp: boolean): Promise<SentJob> {
    if (job.pending_command_id !== null) throw unresolvedSend(job);
    const commandId = randomUUID();
    const mine = (turn: number | null) => ({ turn, maxSeq: MAX, pendingCommandId: commandId });
    const guard = { turn: job.turn, maxSeq: MAX, pendingCommandId: job.pending_command_id };
    const pending = ctx.store.updateIf(job.id, guard, { pending_command_id: commandId });
    if (pending.pending_command_id !== commandId) return pending;
    try {
      const { turn, steered } = await this.send(pending, text, commandId, { steer: followUp });
      if (steered) {
        const receipt = this.receipt(pending, commandId);
        if (!receipt?.steered || receipt.turn !== turn) throw new Error("host did not record the steered input");
        const settledRow = ctx.store.updateIf(job.id, mine(ctx.store.get(job.id).turn), { pending_command_id: null });
        return { ...settledRow, steered: true };
      }
      const accepted = this.acceptedCommand(pending, commandId);
      if (!accepted || accepted.turn !== turn) throw new Error("host did not record the accepted command");
      return this.reconcileAcceptance(ctx, ctx.store.get(job.id));
    } catch (error) {
      if (
        (error instanceof RejectedOperation && !error.unknown) ||
        error instanceof LegacyHostError ||
        sentNothing(error)
      ) {
        ctx.store.updateIf(job.id, mine(ctx.store.get(job.id).turn), { pending_command_id: null });
      }
      throw error;
    }
  }

  launchFailed(ctx: Ctx, job: Job, error: unknown, stopped: boolean): Job | null {
    if (job.pending_command_id) return this.reconcilePendingLaunch(ctx, job);
    if (stopped) return job;
    if (!sentNothing(error) || error instanceof RejectedOperation) return null;
    if (job.status !== "launching" || job.turn !== null) return null;
    const guard = { turn: null, maxSeq: job.event_seq, statuses: ["launching"] as const };
    if (this.hostExited(job)) {
      const detail = "host exited before accepting the first prompt";
      return ctx.store.updateIf(job.id, guard, { status: "exited", detail, finished_at: iso(ctx) });
    }
    const detail = joinDetail(job.detail, `the prompt was not sent (${errorText(error)})`);
    return ctx.store.updateIf(job.id, guard, { detail, finished_at: null });
  }

  async sendFailure(_ctx: Ctx, job: Job, error: unknown): Promise<unknown> {
    if (isUnknownDelivery(error) || error instanceof LegacyHostError || !job.block_id) return error;
    if ((await paneState(this.rex, job.block_id)) === "gone") return new Error(`job ${job.id} ${this.closedPane}`);
    const live = await this.live(job);
    if (live.alive === false) return new Error(`job ${job.id} cannot resume because its host has exited`);
    if (live.alive === null) return new Error(`job ${job.id}: its host could not be reached (${errorText(error)})`);
    return error;
  }

  /** Only the recorded host's proven death counts: a gone pane says nothing about the host. */
  async unsentGone(_ctx: Ctx, job: Job): Promise<string | null> {
    const host = this.hostIdentity(job);
    return host && hostLiveness(host) === "dead" ? "the host exited before its brief was sent" : null;
  }

  /**
   * INVARIANT: the final lease check and row write happen under the host's lease lock, which a
   * takeover also holds to publish: an older epoch's observation never lands on a newer epoch's row.
   */
  async settle(ctx: Ctx, job: Job, outcome: TurnOutcome, pinned: boolean) {
    if (outcome.continuationTurn !== undefined) {
      const moved = this.followPinned(ctx, job);
      if (moved.turn === outcome.continuationTurn) job = moved;
    }
    const { epoch } = outcome;
    const write = () => {
      if (epoch !== undefined) {
        const now = this.observedEpoch(job);
        const current = ctx.store.get(job.id);
        if (now !== epoch) {
          const fenced =
            (current.host_epoch ?? 0) >= now
              ? current
              : ctx.store.updateIf(job.id, { turn: current.turn, maxSeq: MAX, hostEpoch: now }, { host_epoch: now });
          return { done: { ...fenced, requests: [] } };
        }
        if (this.newerClaimant(job, epoch)) return { done: { ...current, requests: [] } };
      }
      const written = writeOutcome(ctx, job, outcome, pinned);
      return "done" in written ? written : { current: this.recordNativeSession(ctx, written.current) };
    };
    const written = epoch !== undefined ? withLeaseLock(this.directory(job), write) : write();
    if ("done" in written) return written.done;
    const current = written.current;
    if (current.turn !== outcome.turn) {
      return { ...job, ...fieldsOf(ctx, outcome), turn: outcome.turn, requests: outcome.requests ?? [] };
    }
    if (current.event_seq > outcome.seq && isActive(current.status)) {
      const live = await this.live(current);
      return { ...current, requests: live.requests.filter((request) => request.turn === current.turn) };
    }
    return { ...current, requests: current.status === outcome.status ? (outcome.requests ?? []) : [] };
  }

  /** Settle only the tracked turn. Listing must never adopt a newer turn typed in the worker pane. */
  async listed(ctx: Ctx, job: Job): Promise<Job> {
    const row = this.reconcile(ctx, job, { launch: true });
    if (!isActive(row.status)) return row;
    const live = await this.live(row);
    if (live.outcome && settled.includes(live.outcome.status)) {
      await this.settle(ctx, row, live.outcome, false);
      return ctx.store.get(row.id);
    }
    return observeLive(ctx, row, live).job;
  }

  async status(ctx: Ctx, job: Job) {
    const row = this.reconcile(ctx, job, { launch: true });
    const pane = await this.live(row);
    const { job: observed, requests } = observeLive(ctx, row, pane);
    const at = turnActivityAt(this.events(observed), observed.turn) ?? observed.sent_at;
    const running = observed.status === "running" && pane.alive === true && at !== null;
    const quiet = running ? Math.max(0, Date.now() - Date.parse(at)) : null;
    return { job: observed, pane, requests, failure: observed.failure, last_activity_at: at, quiet_ms: quiet };
  }

  request(job: Job, requestId: string): PendingRequest {
    const opened = this.events(job).find((e) => e.type === "request.opened" && e.request.id === requestId);
    if (opened?.type !== "request.opened") throw new Error(`unknown request ${requestId}`);
    return opened.request;
  }

  stopNote(): string {
    return "host shutdown or provider exit is unconfirmed; the worker may still be running";
  }

  /** Closing the caller's observed epoch must never stop a newer epoch's host or turn. */
  async canClose(_ctx: Ctx, job: Job, observed: Job): Promise<boolean> {
    const epoch = observed.host_epoch ?? 1;
    if ((job.host_epoch ?? 1) !== epoch) return false;
    if (this.events(job).some((e) => e.type === "turn.accepted" && e.turn > (job.turn ?? 0))) return false;
    return this.observedEpoch(job) === epoch;
  }

  /** `latest: false` follows the caller's turn, so a newer turn typed in the pane isn't adopted. */
  async catchUp(ctx: Ctx, job: Job, latest = true): Promise<Job> {
    job = this.reconcile(ctx, job, { latest });
    if (!isActive(job.status)) return job;
    const { outcome } = await this.live(job);
    if (!outcome || !settled.includes(outcome.status)) return job;
    await this.settle(ctx, job, outcome, false);
    return ctx.store.get(job.id);
  }

  inspectForPrune(ctx: Ctx, job: Job, at: number) {
    return pruneInspection(ctx, job, at);
  }

  /** Only a host proven dead is replaced; a provider that just exited gets a moment for its host to follow. */
  async resume(ctx: Ctx, job: Job, run: ResumeRun): Promise<ResumeResult> {
    const before = this.events(job);
    const last = eventsForEpoch(before, this.observedEpoch(job, before)).findLast((e) => e.type === "turn.ended");
    const exiting = last?.type === "turn.ended" && last.interruptionReason === "provider_exited";
    let live = await run.within(() => this.live(job));
    const until = Math.min(Date.now() + 15_000, run.bounded ? (run.opts.deadline ?? Infinity) : Infinity);
    while (exiting && live?.alive === true && Date.now() < until && run.ended() === null) {
      await sleep(Math.max(1, Math.min(200, until - Date.now())));
      if (run.ended() !== null) break;
      const next = await run.within(() => this.live(job));
      if (next === null) break;
      live = next;
    }
    if (live === null) return notResumed(job, "none", run.endedReason(run.ended() ?? "deadline"));
    if (live.alive !== false) {
      const why =
        live.alive === true
          ? "the worker's host is still running"
          : "the worker's host could not be checked (Rex or the host is unreachable); try again";
      return notResumed(job, "none", why, observeLive(ctx, job, live));
    }
    const events = this.events(job);
    job = this.reconcile(ctx, ctx.store.get(job.id));
    const hostDir = this.directory(job);
    const owners = hostOwners(hostDir);
    const source = run.opts.sourceTurn;
    const latest = (
      source !== undefined
        ? events.find(isAccepted(chainState(events, source).turn))
        : events.findLast((e) => e.type === "turn.accepted")
    ) as AcceptedEvent | undefined;
    const epoch = this.observedEpoch(job, events);
    const dead = eventsForEpoch(events, epoch);
    const { since, paneClosed } = resumeSource(job, events, latest);
    let paneGone = false;
    if (run.mode === "auto" && !paneClosed && job.block_id !== null) {
      const providerExited = dead.some(
        (e) => e.type === "session.exited" || (e.type === "turn.ended" && e.interruptionReason === "provider_exited"),
      );
      const host = this.hostIdentity(job);
      const restarted =
        job.interruption_reason === "machine_restarted" ||
        (host !== undefined && deadHostReason(host) === "machine_restarted");
      if (!providerExited && !restarted) paneGone = (await paneState(ctx.rex, job.block_id)) === "gone";
    }
    assertSupportedProtocol(ctx.stateDir, job.id);
    const published = readHostLease(hostDir)?.epoch;
    if (
      (published !== undefined && published !== epoch) ||
      hostOwners(hostDir) !== owners ||
      this.newerClaimant(job, epoch)
    ) {
      return notResumed(job, "none", `a newer host epoch took over job ${job.id}; it was not resumed`);
    }
    const decision = judgeResume(ctx, job, run, {
      events,
      latest,
      recentAutoResumes: recentAutoResumeCount(hostDir),
      paneGone,
      providerExitUnconfirmed: providerExitUnconfirmed(dead),
      undeliveredRequest: undeliveredRequests(dead).length > 0,
    });
    const settledResult = settleDecision(ctx, job, decision, () => {
      const turn = decision.action === "collect_report" ? decision.sourceTurn : 0;
      // The report check below says whether the turn's report was saved.
      trySnapshot(hostDir, job.job_dir, turn, since);
      return this.report({ ...job, turn }) ? turn : { failed: `the report for turn ${turn} could not be saved` };
    });
    return settledResult ?? this.takeOver(ctx, job, decision as Takeover, run);
  }

  /** SAFETY: an automatic attempt is reserved, durably, before anything opens; a stop recorded meanwhile wins. */
  private async takeOver(ctx: Ctx, job: Job, decision: Takeover, run: ResumeRun): Promise<ResumeResult> {
    const stopped = run.ended();
    if (stopped !== null) return notResumed(job, "none", run.endedReason(stopped));
    if (run.mode === "auto") {
      const reserved = reserveAutoResume(this.directory(job));
      if (!reserved.allowed) {
        const reason = `${reserved.count} automatic resumes in the last 5 minutes; run rex-pack resume ${job.id} if appropriate`;
        return notResumed(holdJob(ctx, job, reason), "cap_reached", reason);
      }
    }
    if (stopRequested(ctx, ctx.store.get(job.id)) || parentStopped(ctx, job)) {
      return notResumed(job, "keep_stopped", "the job was stopped; a stopped job is never resumed");
    }
    const waitOut = decision.action === "restore_wait";
    const plan: ResumePlan = {
      nativeSessionId: decision.nativeSessionId,
      sourceTurn: decision.sourceTurn,
      expectedAccountFingerprint: decision.accountFingerprint,
      expectedEffectiveModel: decision.effectiveModel,
      mode: run.mode,
      rootTurn: decision.rootTurn,
      continuationId: decision.continuationId,
      ...(decision.action === "resume"
        ? { delivery: decision.delivery, commandId: decision.commandId, nativeTurnId: decision.nativeTurnId }
        : { restoreWaitResetAt: decision.resetAt }),
    };
    const look = (block: string) => run.within((signal) => paneState(ctx.rex, block, signal ? { signal } : undefined));
    const oldBlock = job.block_id;
    const oldState = oldBlock === null ? null : await look(oldBlock);
    if (oldBlock !== null && oldState === null)
      return notResumed(job, "none", run.endedReason(run.ended() ?? "deadline"));
    const oldPane = oldBlock && oldState === "open" ? oldBlock : undefined;
    let layout: () => void;
    try {
      layout = await layoutLock(ctx, run.lockOpts);
    } catch (error) {
      if (!(error instanceof LockWaitEnded)) throw error;
      return notResumed(job, "none", `${run.endedReason(error.why)}: another rex-pack command holds the layout lock`);
    }
    let opened: Job | null = null;
    let outcome: ResumeOutcome;
    try {
      const place = await findAnchor(ctx, job, run, oldPane);
      if (place === null) return notResumed(job, "none", run.endedReason(run.ended() ?? "deadline"));
      const session = job.parent_identity?.startsWith("session:") ? { session: job.parent_identity } : {};
      const { deadline, timeoutMs, signal } = run.opts;
      const budget = deadline !== undefined ? { deadline } : timeoutMs !== undefined ? { timeoutMs } : {};
      outcome = await this.takeover(job, plan, {
        ...place,
        ended: run.ended,
        ...session,
        ...budget,
        ...(signal ? { signal } : {}),
        opened: (block, newEpoch) => {
          const sid = ctx.rex.sessionId?.();
          opened = ctx.store.update(job.id, {
            block_id: block,
            ...(place.anchor !== oldPane ? { opened_at: iso(ctx) } : {}),
            host_epoch: newEpoch,
            ...(!job.worker_session && sid && sid !== job.parent_identity ? { parent_identity: sid } : {}),
            turn: decision.sourceTurn,
            status: waitOut ? "waiting" : "running",
            detail: `resumed in host epoch ${newEpoch}`,
            failure: null,
            finished_at: null,
            held_for_inspection: false,
            reset_at: waitOut ? decision.resetAt : null,
            wait_reason: waitOut ? "usage_limit" : null,
          });
          layout();
        },
      });
    } finally {
      layout();
    }
    if (!outcome.ok) return this.failedTakeover(ctx, job, decision, outcome, opened !== null, run);
    if (oldPane && oldPane !== outcome.block) await ctx.rex.close(oldPane).catch(() => undefined);
    const row = this.recordNativeSession(ctx, ctx.store.get(job.id));
    return { job: row, action: decision.action, resumed: true, reason: null };
  }

  private failedTakeover(
    ctx: Ctx,
    job: Job,
    decision: Takeover,
    outcome: Extract<ResumeOutcome, { ok: false }>,
    opened: boolean,
    run: ResumeRun,
  ): ResumeResult {
    if (outcome.ended) return notResumed(job, "none", run.endedReason(outcome.ended));
    if (opened && outcome.status === "launching" && !outcome.held) {
      const row = ctx.store.update(job.id, { detail: `resumed in host epoch ${outcome.epoch}; ${outcome.detail}` });
      return { job: row, action: decision.action, resumed: true, reason: outcome.detail };
    }
    const reason = `the replacement host did not start: ${outcome.detail}`;
    const { failure } = outcome;
    const settled = outcome.held
      ? { status: "error" as const, held_for_inspection: true, detail: `held for inspection: ${outcome.detail}` }
      : { status: "exited" as const, detail: reason };
    const extra = outcome.held
      ? { failure: failure ?? null, reset_at: null, wait_reason: null }
      : failure
        ? { failure }
        : {};
    const row = ctx.store.update(job.id, { ...settled, ...extra, finished_at: iso(ctx) });
    return notResumed(row, "hold", reason);
  }
}

const cleared = { speed: null, speed_note: null, reset_at: null, wait_reason: null };
/** The row fields a newly accepted turn resets: running again, with nothing left of the turn before. */
const rerun = (a: AcceptedEvent) => {
  const at = { turn: a.turn, command_id: a.commandId, event_seq: a.seq, sent_at: a.at };
  return { status: "running" as const, ...at, finished_at: null, failure: null, ...cleared };
};
