import { appendFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { closePane, realClock, send, start, waitTurn, type Clock } from "../driver.ts";
import type { Decision } from "../host/session.ts";
import type { Rex, StatusRecord } from "../rex.ts";
import type { Job } from "../store.ts";
import type { LaunchOutcome, LaunchSpec, Transport, TurnOutcome } from "../transport.ts";
import { adapters } from "../workers.ts";

export const screenPath = (job: Pick<Job, "job_dir">) => join(job.job_dir, "screen.txt");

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
    const started = await start(this.rex, {
      dir: job.workdir,
      label: job.label,
      command: worker.command,
      args,
      ...(worker.adapter.kind ? { kind: worker.adapter.kind } : {}),
      anchor,
      split,
      opened,
      trust,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }, this.clock);
    writeFileSync(join(job.job_dir, "launch.log"), `${worker.command} ${args.join(" ")}\nin ${job.workdir}\n${JSON.stringify(started)}\n`);
    return started;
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
    const report = join(job.job_dir, "result.md");
    const hasResult = () => (statSync(report, { throwIfNoEntry: false })?.mtimeMs ?? -Infinity) >= since - 1000;
    const outcome = await waitTurn(this.rex, job.block_id, {
      since,
      timeoutMs,
      ...(adapters[job.provider]?.approveWritesInJobDir ? { approveIn: job.job_dir } : {}),
      finished: hasResult,
      onApproved: (path) => appendFileSync(join(job.job_dir, "approvals.log"), `${new Date().toISOString()} approved write ${path}\n`),
    }, this.clock);
    await this.saveScreen(job, job.block_id);
    if (outcome.status === "done" && !hasResult()) {
      return { ...position, status: "no_result", detail: `the turn ended without writing ${report}` };
    }
    if (outcome.status === "exited" && hasResult()) return { ...position, ...outcome, status: "done" };
    return { ...position, ...outcome };
  }

  async respond(_job: Job, _requestId: string, _decision: Decision): Promise<never> {
    throw new Error("answer it in the pane");
  }

  async stop(job: Job): Promise<"closed" | "unconfirmed"> {
    if (!job.block_id || !(await this.rex.exists(job.block_id))) return "closed";
    await this.saveScreen(job, job.block_id);
    return closePane(this.rex, job.block_id, this.clock);
  }

  async live(job: Job): Promise<(StatusRecord & { alive: boolean }) | null> {
    if (!job.block_id || !(await this.rex.exists(job.block_id))) return null;
    const rec = await this.rex.status(job.block_id);
    return { ...(rec ?? {}), alive: await this.rex.alive(job.block_id) };
  }

  private async saveScreen(job: Job, block: string): Promise<void> {
    try {
      const screen = await this.rex.screen(block);
      writeFileSync(screenPath(job), screen.split("\n").slice(-400).join("\n"));
    } catch {
      // The pane may be gone.
    }
  }
}
