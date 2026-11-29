import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { closePane, realClock, send, start, waitTurn, type Clock } from "../driver.ts";
import { resultPath, saveScreen } from "../jobfiles.ts";
import { Failure, type Decision } from "../host/session.ts";
import { claudePaneCommand } from "../providers/claude-pane.ts";
import type { Rex, StatusRecord } from "../rex.ts";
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
      started = await start(this.rex, {
        dir: job.workdir, label: job.label, command: pane.command, args: pane.args,
        ...(worker.adapter.kind ? { kind: worker.adapter.kind } : {}),
        anchor, split, opened, trust,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      }, this.clock);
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
    await saveScreen(this.rex, job, job.block_id);
    if (outcome.status === "done" && !hasResult()) {
      return { ...position, status: "no_result", detail: `the turn ended without writing ${report}` };
    }
    if (outcome.status === "exited" && hasResult()) return { ...position, ...outcome, status: "done" };
    return { ...position, ...outcome };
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
    if (!job.block_id || !(await this.rex.exists(job.block_id))) return "closed";
    await saveScreen(this.rex, job, job.block_id);
    return closePane(this.rex, job.block_id, this.clock);
  }

  async live(job: Job): Promise<(StatusRecord & { alive: boolean | null }) | null> {
    if (!job.block_id || !(await this.rex.exists(job.block_id))) return null;
    const rec = await this.rex.status(job.block_id);
    return { ...(rec ?? {}), alive: await this.rex.alive(job.block_id) };
  }
}
