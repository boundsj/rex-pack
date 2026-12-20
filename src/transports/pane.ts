import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LegacyHostError } from "../host/state.ts";
import { briefPath, resultPath, saveScreen, screenPath } from "../jobfiles.ts";
import {
  type Clock,
  type Ctx,
  holdJob,
  isActive,
  judgeResume,
  type LaunchOutcome,
  type LaunchSpec,
  notResumed,
  type ObservedJob,
  type ResumeRun,
  type SentJob,
  settleDecision,
  stopRecorded,
  stopRequested,
  type TurnOutcome,
  withDispatchLock,
  writeOutcome,
} from "../lifecycle.ts";
import { Failure } from "../protocol/session.ts";
import { providerFor } from "../providers/registry.ts";
import { paneState, type Rex, type StatusRecord } from "../rex.ts";
import type { Job } from "../store.ts";
import { trustProblem, workerSettings } from "../trust.ts";
import { adapters, type Worker } from "../workers.ts";
import { probePaneActivity, seedPaneActivity, turnActivityAt } from "./pane-activity.ts";
import {
  closePane,
  type Dispatch,
  enterMayHaveLanded,
  handledApprovals,
  PromptNotSent,
  PromptStopped,
  realClock,
  send,
  start,
  waitTurn,
} from "./pane-driver.ts";

type PaneLive = (StatusRecord & { alive: boolean | null; unreachable?: true }) | null;

/** The typed failure a preflight wrote to `path`, or null when it wrote none that parses. */
function reportedFailure(path: string): Failure | null {
  try {
    return Failure.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

export class PaneTransport {
  readonly name = "pane";
  readonly takeovers = false;
  readonly sharedReport = true;
  readonly closedPane = "has a closed worker pane";
  private readonly rex: Rex;
  private readonly clock: Clock;
  private readonly isStopped: (jobId: string) => boolean;
  private readonly dispatch: (jobId: string) => Dispatch;

  /** `isStopped` is read right before each submitting or approving keystroke, inside `dispatch`. */
  constructor(
    rex: Rex,
    clock: Clock = realClock,
    isStopped: (jobId: string) => boolean = () => false,
    dispatch: (jobId: string) => Dispatch = () => (work) => work(),
  ) {
    this.rex = rex;
    this.clock = clock;
    this.isStopped = isStopped;
    this.dispatch = dispatch;
  }

  static for(ctx: Ctx): PaneTransport {
    const dispatch = (id: string) => (work: () => Promise<unknown>) => withDispatchLock(ctx, id, work);
    return new PaneTransport(ctx.rex, ctx.clock, (id) => stopRecorded(ctx, id), dispatch as (id: string) => Dispatch);
  }

  preflight(ctx: Ctx, worker: Worker, located: string | null): void {
    if (ctx.skipInstallCheck || located !== null) return;
    const where = `\`${worker.command}\` is not on PATH (see \`rex-pack workers\`)`;
    throw new Error(`${worker.adapter.label} isn't installed here: ${where}`);
  }

  async launch(job: Job, spec: LaunchSpec): Promise<LaunchOutcome> {
    const { worker, anchor, split, opened, trust, timeoutMs } = spec;
    const provider = worker.adapter.structured;
    if (provider) {
      const detail = trustProblem(workerSettings(provider, job.workdir), spec);
      if (detail) return { ok: false, block: null, status: "blocked", detail };
    }
    const args = worker.args(job.job_dir);
    const executable = spec.located ?? worker.command;
    const descriptor = providerFor(worker.adapter.name);
    if (descriptor?.paneDefaults) args.unshift(...(await descriptor.paneDefaults(executable, args)));
    const preflight = descriptor?.panePreflight;
    const preflightDir = preflight
      ? mkdtempSync(join(dirname(job.job_dir), `.${worker.adapter.name}-preflight-`))
      : null;
    const report = preflightDir && join(preflightDir, "failure.json");
    const pane =
      preflight && report ? preflight(executable, args, report, worker.speed) : { command: executable, args };
    let started: LaunchOutcome;
    try {
      const guard = { isStopped: () => this.isStopped(job.id), dispatch: this.dispatch(job.id) };
      const kind = worker.adapter.kind ? { kind: worker.adapter.kind } : {};
      const o = { dir: job.workdir, label: job.label, command: pane.command, args: pane.args, ...kind };
      const timeout = timeoutMs !== undefined ? { timeoutMs } : {};
      started = await start(this.rex, { ...o, anchor, split, opened, trust, ...timeout, ...guard }, this.clock);
      const failure = !started.ok && report ? reportedFailure(report) : null;
      if (!started.ok && failure) started = { ...started, status: "error", detail: failure.message, failure };
    } finally {
      if (preflightDir) rmSync(preflightDir, { recursive: true, force: true });
    }
    const diagnostic = !started.ok && "diagnostic" in started ? started.diagnostic : undefined;
    if (!started.ok && "diagnostic" in started) {
      const { diagnostic: _omitted, ...safe } = started;
      started = safe;
    }
    const log = `${worker.command} ${args.join(" ")}\nin ${job.workdir}\n${JSON.stringify(started)}\n`;
    writeFileSync(join(job.job_dir, "launch.log"), log);
    const detail = [started.ok ? "" : started.detail, worker.launchDetail].filter(Boolean).join("; ");
    const shown = diagnostic === undefined ? undefined : [diagnostic, worker.launchDetail].filter(Boolean).join("; ");
    return detail ? { ...started, detail, ...(shown !== undefined ? { diagnostic: shown } : {}) } : started;
  }

  prompt(job: Job): string {
    return `Read ${briefPath(job)} and do what it says.`;
  }

  reconcile(_ctx: Ctx, job: Job): Job {
    return job;
  }

  async send(job: Job, text: string, _commandId?: string): Promise<{ turn: null; sentAt: number }> {
    if (!job.block_id) throw new Error(`job ${job.id} has no pane`);
    const kind = adapters[job.provider]?.kind;
    const stopped = () => this.isStopped(job.id);
    const sentAt = await send(this.rex, job.block_id, text, kind, this.clock, stopped, this.dispatch(job.id));
    return { turn: null, sentAt };
  }

  /**
   * INVARIANT: a follow-up records its command ID as pending before Enter can land, so a run still
   * collecting the previous turn sees the next report is not its own. A send refused before Enter
   * restores the earlier pending ID; one whose Enter may have landed stays pending.
   */
  async submit(ctx: Ctx, job: Job, text: string, detail: string | null, followUp: boolean): Promise<SentJob> {
    const commandId = randomUUID();
    const fresh = { finished_at: null, failure: null, detail, speed: null, speed_note: null };
    if (!followUp) {
      const { sentAt } = await this.send(job, text);
      const sent = ctx.store.updateIf(
        job.id,
        { turn: job.turn, maxSeq: job.event_seq },
        {
          status: "running",
          turn: null,
          command_id: commandId,
          event_seq: job.event_seq + 1,
          sent_at: new Date(sentAt).toISOString(),
          ...fresh,
        },
      );
      return this.seeded(sent);
    }
    const prevPending = job.pending_command_id;
    const guard = { turn: job.turn, maxSeq: job.event_seq };
    const pending = ctx.store.updateIf(job.id, guard, { pending_command_id: commandId });
    if (pending.pending_command_id !== commandId) {
      throw new Error(`job ${job.id} changed while its follow-up was being prepared; try again`);
    }
    const mine = { turn: pending.turn, maxSeq: Number.MAX_SAFE_INTEGER, pendingCommandId: commandId };
    let sentAt: number;
    try {
      ({ sentAt } = await this.send(pending, text));
    } catch (error) {
      if (!enterMayHaveLanded(error)) ctx.store.updateIf(job.id, mine, { pending_command_id: prevPending });
      throw error;
    }
    const sent = ctx.store.updateIf(
      job.id,
      { ...mine, maxSeq: pending.event_seq },
      {
        status: "running",
        turn: null,
        command_id: commandId,
        event_seq: pending.event_seq + 1,
        pending_command_id: null,
        sent_at: new Date(sentAt).toISOString(),
        ...fresh,
      },
    );
    return this.seeded(sent);
  }

  /** The turn's activity baseline is best effort: the prompt is already sent and recorded. */
  private async seeded(sent: SentJob): Promise<SentJob> {
    await seedPaneActivity(this.rex, sent, () => this.clock.now()).catch(() => undefined);
    return sent;
  }

  launchFailed(ctx: Ctx, job: Job, error: unknown, stopped: boolean, baseDetail: string | null): Job | null {
    if (error instanceof PromptStopped || stopped) return job;
    if (!(error instanceof PromptNotSent)) return null;
    const detail = [baseDetail, error.safeMessage].filter(Boolean).join("; ");
    const guard = { turn: null, maxSeq: 0, statuses: ["launching"] as const };
    return ctx.store.updateIf(job.id, guard, { detail, finished_at: null });
  }

  async sendFailure(_ctx: Ctx, job: Job, error: unknown): Promise<unknown> {
    if (error instanceof LegacyHostError || !job.block_id) return error;
    const gone = (await paneState(this.rex, job.block_id)) === "gone";
    return gone ? new Error(`job ${job.id} ${this.closedPane}`) : error;
  }

  async unsentGone(_ctx: Ctx, job: Job): Promise<string | null> {
    const block = job.block_id!;
    const gone =
      (await paneState(this.rex, block)) === "gone" || (await this.rex.alive(block).catch(() => null)) === false;
    return gone ? "the worker pane closed before its brief was sent" : null;
  }

  async wait(
    job: Job,
    { timeoutMs, stallAfterMs, signal }: { timeoutMs: number; stallAfterMs?: number; signal?: AbortSignal },
  ): Promise<TurnOutcome> {
    const position = { turn: job.turn, seq: job.event_seq };
    if (!job.block_id || !job.sent_at) return { ...position, status: job.status, detail: job.detail ?? "" };
    const since = Date.parse(job.sent_at);
    const report = resultPath(job);
    const hasResult = () => (statSync(report, { throwIfNoEntry: false })?.mtimeMs ?? -Infinity) >= since - 1000;
    const approvals = join(job.job_dir, "approvals.log");
    const outcome = await waitTurn(
      this.rex,
      job.block_id,
      {
        since,
        timeoutMs,
        ...(adapters[job.provider]?.approveWritesInJobDir ? { approveIn: job.job_dir } : {}),
        finished: hasResult,
        onApproved: (path) => appendFileSync(approvals, `${new Date().toISOString()} approved write ${path}\n`),
        isStopped: () => this.isStopped(job.id),
        dispatch: this.dispatch(job.id),
        handled: handledApprovals(job.job_dir),
        ...(signal ? { signal } : {}),
        ...(stallAfterMs !== undefined ? { stallAfterMs } : {}),
        ...(job.status === "blocked" ? { rebaseline: true } : {}),
        probeActivity: (o) => probePaneActivity(this.rex, job, () => this.clock.now(), o),
      },
      this.clock,
    );
    if (outcome.status === "running" && "stalled" in outcome) {
      await saveScreen(this.rex, job, job.block_id, signal ? { signal } : {}).catch(() => false);
      const { lastActivityAt, quietMs } = outcome;
      return { ...position, status: "running", detail: outcome.detail, stalled: true, lastActivityAt, quietMs };
    }
    if (outcome.status === "running" && outcome.stopped) {
      return { ...position, status: job.status, detail: outcome.detail, stale: true };
    }
    if (outcome.status === "running" && outcome.unreachable) {
      const status = job.status === "blocked" ? "blocked" : "running";
      const detail = status === "blocked" ? (job.detail ?? outcome.detail) : outcome.detail;
      return { ...position, status, detail, stale: true };
    }
    const captured = await saveScreen(this.rex, job, job.block_id);
    if (outcome.status === "done" && !hasResult()) {
      return { ...position, status: "no_result", detail: `the turn ended without writing ${report}` };
    }
    if (outcome.status === "exited" && hasResult()) return { ...position, status: "done", detail: outcome.detail };
    const screen = captured && existsSync(screenPath(job)) ? `; last screen saved to ${screenPath(job)}` : "";
    if (outcome.status === "exited" && !this.isStopped(job.id)) {
      const look = screen ? "the saved screen and the job folder" : "the job folder";
      const manual =
        job.provider === "agy"
          ? `agy runs in pane mode, which rex-pack doesn't resume by itself. Inspect ${look}, or run \`agy --resume <id>\` yourself; rex-pack doesn't record a verified agy conversation ID, so don't guess with --continue`
          : `${job.provider} runs in pane mode, which rex-pack doesn't resume by itself; inspect ${look}`;
      const detail = `${outcome.detail}${screen}; ${manual}`;
      return { ...position, status: "exited", detail, interruptionReason: "pane_closed", heldForInspection: true };
    }
    const failed = outcome.status === "exited" || outcome.status === "error";
    return { ...position, status: outcome.status, detail: failed ? `${outcome.detail}${screen}` : outcome.detail };
  }

  async settle(ctx: Ctx, job: Job, outcome: TurnOutcome, pinned: boolean): Promise<ObservedJob> {
    if (outcome.stalled) return this.stalled(ctx, job, outcome);
    const written = writeOutcome(ctx, job, outcome, pinned);
    return "done" in written ? written.done : written.current;
  }

  /** INVARIANT: a stall never ends or cancels the turn; it only clears a blocked status the pane moved past. */
  private stalled(ctx: Ctx, job: Job, outcome: TurnOutcome): ObservedJob {
    const current = ctx.store.get(job.id);
    const same = isActive(current.status) && current.command_id === job.command_id && !stopRequested(ctx, current);
    if (!same || (current.status !== "running" && current.status !== "blocked")) return current;
    const guard = { turn: current.turn, maxSeq: current.event_seq, statuses: ["blocked"] as const };
    const row =
      current.status === "blocked" ? ctx.store.updateIf(job.id, guard, { status: "running", detail: null }) : current;
    if (row.status !== "running") return row;
    const activity = { last_activity_at: outcome.lastActivityAt ?? null, quiet_ms: outcome.quietMs ?? null };
    return { ...row, status: "running", detail: outcome.detail, stalled: true, ...activity };
  }

  async status(_ctx: Ctx, job: Job) {
    const pane = await this.live(job);
    return { job, pane, requests: [], failure: job.failure, ...(await this.activity(job, pane)) };
  }

  /** Quiet time is only reported while the turn is confirmed running and its screen could be read. */
  private async activity(
    job: Job,
    pane: PaneLive,
  ): Promise<{ last_activity_at: string | null; quiet_ms: number | null }> {
    if (!job.sent_at) return { last_activity_at: null, quiet_ms: null };
    const settledState = ["done", "idle", "blocked", "error"].includes(pane?.state ?? "");
    const fresh = Date.parse(pane?.updated_at ?? "") > Date.parse(job.sent_at);
    const busy = job.status === "running" && pane?.alive === true && !pane.unreachable && !(settledState && fresh);
    if (!busy) return { last_activity_at: turnActivityAt(job), quiet_ms: null };
    const probe = await probePaneActivity(this.rex, job, () => this.clock.now());
    if (!probe.ok) return { last_activity_at: probe.lastActivityAt ?? turnActivityAt(job), quiet_ms: null };
    return { last_activity_at: probe.lastActivityAt, quiet_ms: probe.quietMs };
  }

  request(): never {
    throw new Error("answer it in the worker pane");
  }

  async respond(): Promise<never> {
    throw new Error("answer it in the pane");
  }

  report(job: Job): string | null {
    try {
      return readFileSync(resultPath(job), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return null;
    }
  }

  async stop(job: Job): Promise<"closed" | "unconfirmed"> {
    if (!job.block_id) return "closed";
    const state = await paneState(this.rex, job.block_id);
    if (state === "gone") return "closed";
    if (state === "unknown") return "unconfirmed";
    await saveScreen(this.rex, job, job.block_id);
    return closePane(this.rex, job.block_id, this.clock);
  }

  stopNote(job: Job): string {
    return `asked Rex to close ${job.block_id}, but it is still listed; it may still be running`;
  }

  async canClose(_ctx: Ctx, job: Job, _observed: Job, open: boolean): Promise<boolean> {
    if (!open) return true;
    const live = await this.live(job);
    if (live?.alive === null) return false;
    if (!live?.alive) return true;
    const busy = !live.state || live.state === "working" || live.state === "blocked";
    return !busy && !(Date.parse(live.updated_at ?? "") > Date.parse(job.finished_at ?? ""));
  }

  async catchUp(_ctx: Ctx, job: Job): Promise<Job> {
    return job;
  }

  async resume(ctx: Ctx, job: Job, run: ResumeRun) {
    const decision = judgeResume(ctx, job, run, { events: [], latest: undefined });
    const why = "pane workers can't be resumed";
    return (
      settleDecision(ctx, job, decision, () => job.turn) ?? notResumed(holdJob(ctx, job, why), decision.action, why)
    );
  }

  inspectForPrune(_ctx: Ctx, job: Job, at: number) {
    if (job.pending_command_id) return { keep: "a send to this job is unfinished", status: job.status };
    return { status: job.status, at };
  }

  /** Null only when the pane is confirmed gone; an unreachable Rex gives alive: null and unreachable: true. */
  async live(job: Job): Promise<PaneLive> {
    if (!job.block_id) return null;
    const state = await paneState(this.rex, job.block_id);
    if (state === "gone") return null;
    if (state === "unknown") return { alive: null, unreachable: true };
    const rec = await this.rex.status(job.block_id).catch(() => null);
    const alive = await this.rex.alive(job.block_id).catch(() => null);
    if (rec === null && alive === null) return { alive: null, unreachable: true };
    return { ...(rec ?? {}), alive };
  }
}
