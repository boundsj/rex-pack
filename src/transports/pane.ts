import { appendFileSync, closeSync, existsSync, fsyncSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { closePane, realClock, send, start, waitTurn, type Clock, type Dispatch, type HandledApprovals } from "../driver.ts";
import { resultPath, saveScreen, screenPath } from "../jobfiles.ts";
import { Failure, type Decision } from "../protocol/session.ts";
import { providerFor } from "../providers/registry.ts";
import { paneState, type Rex, type StatusRecord } from "../rex.ts";
import type { Job } from "../store.ts";
import type { LaunchOutcome, LaunchSpec, Transport, TurnOutcome } from "../transport.ts";
import { adapters } from "../workers.ts";

/**
 * A pane outcome. `interruptionReason` is set when the worker's pane closed mid-turn with nobody
 * asking; such an outcome is also `heldForInspection`, so nothing closes the pane or resumes the work
 * by itself.
 */
export type PaneTurnOutcome = TurnOutcome & { interruptionReason?: "pane_closed"; heldForInspection?: true };

export class PaneTransport implements Transport {
  readonly name = "pane";
  private readonly rex: Rex;
  private readonly clock: Clock;
  private readonly isStopped: (jobId: string) => boolean;
  private readonly dispatch: (jobId: string) => Dispatch;

  /**
   * `isStopped` says whether a stop was recorded for a job; it is read right before each keystroke
   * that submits or approves. `dispatch` wraps that check and keystroke in the job's critical
   * section shared with stop recording.
   */
  constructor(
    rex: Rex, clock: Clock = realClock, isStopped: (jobId: string) => boolean = () => false,
    dispatch: (jobId: string) => Dispatch = () => (work) => work(),
  ) {
    this.rex = rex;
    this.clock = clock;
    this.isStopped = isStopped;
    this.dispatch = dispatch;
  }

  async launch(job: Job, spec: LaunchSpec): Promise<LaunchOutcome> {
    const { worker, anchor, split, opened, trust, timeoutMs } = spec;
    const args = worker.args(job.job_dir);
    // The pane runs the file launch located from the caller's folder, never a bare name its own
    // folder could resolve differently. `worker.command` stays the configured name for display.
    const executable = spec.located ?? worker.command;
    const preflight = providerFor(worker.adapter.name)?.panePreflight;
    const preflightDir = preflight ? mkdtempSync(join(dirname(job.job_dir), `.${worker.adapter.name}-preflight-`)) : null;
    const report = preflightDir && join(preflightDir, "failure.json");
    const pane = preflight && report ? preflight(executable, args, report, worker.speed) : { command: executable, args };
    let started: LaunchOutcome;
    try {
      const result = await start(this.rex, {
        dir: job.workdir, label: job.label, command: pane.command, args: pane.args,
        ...(worker.adapter.kind ? { kind: worker.adapter.kind } : {}),
        anchor, split, opened, trust,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        isStopped: () => this.isStopped(job.id),
        dispatch: this.dispatch(job.id),
      }, this.clock);
      // An open, unsent pane comes back as "launching" with its block kept, so it stays findable.
      started = result;
      if (!started.ok && report) {
        try {
          const failure = Failure.parse(JSON.parse(readFileSync(report, "utf8")));
          started = { ...started, status: "error", detail: failure.message, failure };
        } catch {
          // The pane can exit or fail to start for reasons other than preflight.
        }
      }
    } finally {
      if (preflightDir) rmSync(preflightDir, { recursive: true, force: true });
    }
    // The original error text is for the CLI's display only: the log on disk keeps the safe detail.
    const diagnostic = !started.ok && "diagnostic" in started ? started.diagnostic : undefined;
    if (!started.ok && "diagnostic" in started) {
      const { diagnostic: _omitted, ...safe } = started;
      started = safe;
    }
    writeFileSync(join(job.job_dir, "launch.log"), `${worker.command} ${args.join(" ")}\nin ${job.workdir}\n${JSON.stringify(started)}\n`);
    const detail = [started.ok ? "" : started.detail, worker.launchDetail].filter(Boolean).join("; ");
    const shown = diagnostic === undefined ? undefined : [diagnostic, worker.launchDetail].filter(Boolean).join("; ");
    return detail ? { ...started, detail, ...(shown !== undefined ? { diagnostic: shown } : {}) } : started;
  }

  async send(job: Job, text: string, _commandId: string): Promise<{ turn: null; sentAt: number }> {
    if (!job.block_id) throw new Error(`job ${job.id} has no pane`);
    const sentAt = await send(
      this.rex, job.block_id, text, adapters[job.provider]?.kind, this.clock, () => this.isStopped(job.id), this.dispatch(job.id),
    );
    return { turn: null, sentAt };
  }

  async wait(job: Job, { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal }): Promise<PaneTurnOutcome> {
    const position = { turn: job.turn, seq: job.event_seq };
    if (!job.block_id || !job.sent_at) return { ...position, status: job.status, detail: job.detail ?? "" };

    const since = Date.parse(job.sent_at);
    const report = resultPath(job);
    const hasResult = () => (statSync(report, { throwIfNoEntry: false })?.mtimeMs ?? -Infinity) >= since - 1000;
    const outcome = await waitTurn(this.rex, job.block_id, {
      since,
      timeoutMs,
      ...(adapters[job.provider]?.approveWritesInJobDir ? { approveIn: job.job_dir } : {}),
      finished: hasResult,
      onApproved: (path) => appendFileSync(join(job.job_dir, "approvals.log"), `${new Date().toISOString()} approved write ${path}\n`),
      isStopped: () => this.isStopped(job.id),
      dispatch: this.dispatch(job.id),
      handled: handledApprovals(job.job_dir),
      ...(signal ? { signal } : {}),
    }, this.clock);
    // The caller stopped waiting (a sibling job needs attention): nothing fresh was learned.
    if (outcome.status === "running" && outcome.stopped) {
      return { ...position, status: job.status, detail: outcome.detail, stale: true };
    }
    if (outcome.status === "running" && outcome.unreachable) {
      // No fresh turn status: keep a blocked worker blocked rather than guessing it moved on, and
      // tell the caller so it keeps whatever the row holds by now.
      if (job.status === "blocked") return { ...position, status: "blocked", detail: job.detail ?? outcome.detail, stale: true };
      return { ...position, status: "running", detail: outcome.detail, stale: true };
    }
    const captured = await saveScreen(this.rex, job, job.block_id);
    if (outcome.status === "done" && !hasResult()) {
      return { ...position, status: "no_result", detail: `the turn ended without writing ${report}` };
    }
    if (outcome.status === "exited" && hasResult()) return { ...position, status: "done", detail: outcome.detail };
    // Only point at a saved screen that is really there.
    const screen = captured && existsSync(screenPath(job)) ? `; last screen saved to ${screenPath(job)}` : "";
    if (outcome.status === "exited" && !this.isStopped(job.id)) {
      // The worker went away mid-turn with no report and nobody asked it to stop. Pane workers
      // aren't resumed automatically: say what a person can do.
      const look = screen ? "the saved screen and the job folder" : "the job folder";
      const manual = job.provider === "agy"
        ? `agy runs in pane mode, which rex-pack doesn't resume by itself. Inspect ${look}, or run \`agy --resume <id>\` yourself; rex-pack doesn't record a verified agy conversation ID, so don't guess with --continue`
        : `${job.provider} runs in pane mode, which rex-pack doesn't resume by itself; inspect ${look}`;
      return {
        ...position, status: "exited", detail: `${outcome.detail}${screen}; ${manual}`, interruptionReason: "pane_closed",
        heldForInspection: true,
      };
    }
    const detail = outcome.status === "exited" || outcome.status === "error" ? `${outcome.detail}${screen}` : outcome.detail;
    return { ...position, status: outcome.status, detail };
  }

  async respond(_job: Job, _requestId: string, _decision: Decision, _seq: number): Promise<never> {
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
    // Only Rex saying the pane is gone confirms closure; an unreachable Rex proves nothing.
    if (state === "gone") return "closed";
    if (state === "unknown") return "unconfirmed";
    await saveScreen(this.rex, job, job.block_id);
    return closePane(this.rex, job.block_id, this.clock);
  }

  /** null only when the pane is confirmed gone; an unreachable Rex gives alive: null and unreachable: true. */
  async live(job: Job): Promise<(StatusRecord & { alive: boolean | null; unreachable?: true }) | null> {
    if (!job.block_id) return null;
    const state = await paneState(this.rex, job.block_id);
    if (state === "gone") return null;
    if (state === "unknown") return { alive: null, unreachable: true };
    const rec = await this.rex.status(job.block_id).catch(() => null);
    const alive = await this.rex.alive(job.block_id).catch(() => null);
    // Inspect answered but neither query did: a partial outage, not fresh evidence about the turn.
    if (rec === null && alive === null) return { alive: null, unreachable: true };
    return { ...(rec ?? {}), alive };
  }
}

/**
 * Write prompts answered for a job, in its folder: "reserved <key>" before the Enter and "sent <key>"
 * once Rex took it. Read and appended inside the job's dispatch section, so every wait, in any process,
 * sees each attempt before it presses a key. A bare key line, from an older rex-pack, was written
 * before dispatch and is therefore treated as reserved (unconfirmed).
 */
export function handledApprovals(jobDir: string): HandledApprovals {
  const file = join(jobDir, "approved-prompts.log");
  const line = (key: string) => key.replace(/[\r\n]+/g, " ");
  const append = (text: string) => {
    // Synced before (and after) the key is pressed, so a crash can't let a later wait answer again.
    const fd = openSync(file, "a");
    try {
      writeSync(fd, `${text}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  };
  return {
    state(key) {
      let lines: string[];
      try {
        lines = readFileSync(file, "utf8").split("\n");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return "none";
      }
      const k = line(key);
      if (lines.includes(`sent ${k}`)) return "sent";
      return lines.includes(`reserved ${k}`) || lines.includes(k) ? "reserved" : "none";
    },
    reserve: (key) => append(`reserved ${line(key)}`),
    markSent: (key) => append(`sent ${line(key)}`),
  };
}
