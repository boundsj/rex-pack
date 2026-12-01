import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { closePane, realClock, send, start, waitTurn, type Clock } from "../driver.ts";
import { resultPath, saveScreen, screenPath } from "../jobfiles.ts";
import { Failure, type Decision } from "../host/session.ts";
import { claudePaneCommand } from "../providers/claude-pane.ts";
import { paneState, type Rex, type StatusRecord } from "../rex.ts";
import type { Job } from "../store.ts";
import type { LaunchOutcome, LaunchSpec, Transport, TurnOutcome } from "../transport.ts";
import { adapters } from "../workers.ts";

export class PaneTransport implements Transport {
  readonly name = "pane";
  private readonly rex: Rex;
  private readonly clock: Clock;

  constructor(rex: Rex, clock: Clock = realClock) {
    this.rex = rex;
    this.clock = clock;
  }

  async launch(job: Job, spec: LaunchSpec): Promise<LaunchOutcome> {
    const { worker, anchor, split, opened, trust, timeoutMs } = spec;
    const args = worker.args(job.job_dir);
    const preflightDir = worker.adapter.name === "claude"
      ? mkdtempSync(join(dirname(job.job_dir), ".claude-preflight-")) : null;
    const report = preflightDir && join(preflightDir, "failure.json");
    const pane = report ? claudePaneCommand(worker.command, args, report, worker.speed) : { command: worker.command, args };
    let started: LaunchOutcome;
    try {
      const result = await start(this.rex, {
        dir: job.workdir, label: job.label, command: pane.command, args: pane.args,
        ...(worker.adapter.kind ? { kind: worker.adapter.kind } : {}),
        anchor, split, opened, trust,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      }, this.clock);
      // LaunchOutcome has no "launching" yet (Slice 1.4): until it does, an open, unsent pane is
      // reported as an error with its block kept, so the pane stays findable.
      started = !result.ok && result.status === "launching" ? { ...result, status: "error" } : result;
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
    writeFileSync(join(job.job_dir, "launch.log"), `${worker.command} ${args.join(" ")}\nin ${job.workdir}\n${JSON.stringify(started)}\n`);
    const detail = [started.ok ? "" : started.detail, worker.launchDetail].filter(Boolean).join("; ");
    return detail ? { ...started, detail } : started;
  }

  async send(job: Job, text: string, _commandId: string): Promise<{ turn: null; sentAt: number }> {
    if (!job.block_id) throw new Error(`job ${job.id} has no pane`);
    const sentAt = await send(this.rex, job.block_id, text, adapters[job.provider]?.kind, this.clock);
    return { turn: null, sentAt };
  }

  async wait(job: Job, { timeoutMs }: { timeoutMs: number }): Promise<TurnOutcome> {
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
    }, this.clock);
    if (outcome.status === "running" && outcome.unreachable) {
      // Rex could not answer: keep a blocked worker blocked rather than guessing it moved on.
      if (job.status === "blocked") return { ...position, status: "blocked", detail: job.detail ?? outcome.detail };
      return { ...position, status: "running", detail: outcome.detail };
    }
    const captured = await this.captureScreen(job, job.block_id);
    if (outcome.status === "done" && !hasResult()) {
      return { ...position, status: "no_result", detail: `the turn ended without writing ${report}` };
    }
    if (outcome.status === "exited" && hasResult()) return { ...position, status: "done", detail: outcome.detail };
    const detail = captured && (outcome.status === "exited" || outcome.status === "error")
      ? `${outcome.detail}; last screen saved to ${screenPath(job)}` : outcome.detail;
    return { ...position, status: outcome.status, detail };
  }

  /** Save the pane's screen; true only when this call wrote screen.txt (a gone pane leaves none). */
  private async captureScreen(job: Job, block: string): Promise<boolean> {
    const before = statSync(screenPath(job), { throwIfNoEntry: false })?.ino;
    await saveScreen(this.rex, job, block);
    const after = statSync(screenPath(job), { throwIfNoEntry: false })?.ino;
    return after !== undefined && after !== before;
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
    const rec = await this.rex.status(job.block_id);
    return { ...(rec ?? {}), alive: await this.rex.alive(job.block_id) };
  }
}
