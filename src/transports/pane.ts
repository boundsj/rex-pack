import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { closePane, realClock, send, start, waitTurn, type Clock } from "../driver.ts";
import { safeText } from "../host/render.ts";
import { Failure, type Decision } from "../host/session.ts";
import { checkClaudeAuthStatus, checkClaudePaneSettings, claudeConfigDirEnv, claudeEnvironment } from "../providers/claude-auth.ts";
import { readClaudeSettings } from "../providers/claude-settings.ts";
import type { Rex, StatusRecord } from "../rex.ts";
import type { Job } from "../store.ts";
import type { LaunchOutcome, LaunchSpec, Transport, TurnOutcome } from "../transport.ts";
import { adapters } from "../workers.ts";

export const screenPath = (job: Pick<Job, "job_dir">) => join(job.job_dir, "screen.txt");

function authFailure(code: string, message: string): Failure {
  return { class: "sign_in", code, message, retryable: false };
}

function claudePaneProbe(command: string, args: string[], env: NodeJS.ProcessEnv): Failure | null {
  try {
    const failure = checkClaudePaneSettings(args, readClaudeSettings(process.cwd(), env));
    if (failure) return failure;
  } catch (error) {
    return authFailure("auth_settings_unreadable", (error as Error).message);
  }
  const probe = spawnSync("/usr/bin/env", ["--", command, "auth", "status", "--json"], {
    env, encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL",
    maxBuffer: 128 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  if (probe.error) return authFailure("auth_status_failed", "Could not run Claude auth status.");
  const failure = checkClaudeAuthStatus(probe.stdout ?? "");
  if (failure) return failure;
  return probe.status === 0 ? null : authFailure("auth_status_failed", "Claude auth status failed.");
}

// Run inside the Rex pane. Probe and exec share the command, cwd and environment.
if (import.meta.main) {
  const [configDirArg, path, report, command, ...args] = process.argv.slice(2);
  if (configDirArg === undefined || path === undefined || !report || !command) {
    throw new Error("missing Claude pane launch arguments");
  }
  const configDirEnv = JSON.parse(configDirArg) as string | null;
  const env = claudeEnvironment(configDirEnv, [], { ...process.env, PATH: path });
  const failure = claudePaneProbe(command, args, env);
  if (failure) {
    try {
      writeFileSync(report, JSON.stringify(failure), { flag: "wx", mode: 0o600 });
    } catch {
      // The caller may have already timed out. The pane still shows the failure.
    }
    console.error(safeText(failure.message));
    process.exitCode = 1;
  } else {
    if (!process.execve) throw new Error("Claude pane launch requires execve");
    process.execve("/usr/bin/env", ["env", "--", command, ...args], env);
  }
}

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
    let command = worker.command;
    let paneArgs = args;
    const preflightDir = worker.adapter.name === "claude"
      ? mkdtempSync(join(dirname(job.job_dir), ".claude-preflight-")) : null;
    const report = preflightDir && join(preflightDir, "failure.json");
    if (report) {
      const entry = fileURLToPath(import.meta.url);
      paneArgs = [...(entry.endsWith(".ts") ? ["--experimental-strip-types"] : []),
        entry, JSON.stringify(claudeConfigDirEnv()), process.env.PATH ?? "/usr/bin:/bin", report, command, ...args];
      command = process.execPath;
    }
    let started: LaunchOutcome;
    try {
      started = await start(this.rex, {
        dir: job.workdir, label: job.label, command, args: paneArgs,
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

  async live(job: Job): Promise<(StatusRecord & { alive: boolean | null }) | null> {
    if (!job.block_id || !(await this.rex.exists(job.block_id))) return null;
    const rec = await this.rex.status(job.block_id);
    return { ...(rec ?? {}), alive: await this.rex.alive(job.block_id) };
  }

  private async saveScreen(job: Job, block: string): Promise<void> {
    try {
      const screen = await this.rex.screen(block);
      // Stage on the same filesystem, outside the worker's writable job directory.
      const temporary = mkdtempSync(join(dirname(job.job_dir), ".screen-"));
      try {
        const file = join(temporary, "screen.txt");
        writeFileSync(file, screen.split("\n").slice(-400).join("\n"), { flag: "wx", mode: 0o600 });
        renameSync(file, screenPath(job));
      } finally {
        rmSync(temporary, { recursive: true, force: true });
      }
    } catch {
      // The pane may be gone.
    }
  }
}
