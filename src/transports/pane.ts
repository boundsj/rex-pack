import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { closePane, realClock, send, start, waitTurn, type Clock } from "../driver.ts";
import type { Decision, Failure } from "../host/session.ts";
import { checkClaudeAuthStatus, checkClaudePaneSettings, claudeConfigDirEnv, claudeEnvironment } from "../providers/claude-auth.ts";
import type { Rex, StatusRecord } from "../rex.ts";
import type { Job } from "../store.ts";
import type { LaunchOutcome, LaunchSpec, Transport, TurnOutcome } from "../transport.ts";
import { adapters } from "../workers.ts";

export const screenPath = (job: Pick<Job, "job_dir">) => join(job.job_dir, "screen.txt");

function authFailure(code: string, message: string): Failure {
  return { class: "sign_in", code, message, retryable: false };
}

function claudeSettingsFailure(configHome: string, cwd: string, args: string[]): Failure | null {
  const flags = checkClaudePaneSettings(args, []);
  if (flags) return flags;
  const paths = [
    join(configHome, "settings.json"),
    join(cwd, ".claude", "settings.json"),
    join(cwd, ".claude", "settings.local.json"),
  ];
  const toplevel = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", timeout: 5_000 });
  const root = toplevel.status === 0 ? toplevel.stdout.trim() : cwd;
  if (root !== cwd) paths.push(join(root, ".claude", "settings.json"), join(root, ".claude", "settings.local.json"));
  for (const path of paths) {
    try {
      const failure = checkClaudePaneSettings([], [{ path, text: readFileSync(path, "utf8") }]);
      if (failure) return failure;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return authFailure("auth_settings_unreadable", `Could not read Claude auth settings in ${path}.`);
      }
    }
  }
  const managed = process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code";
  const dropIns = join(managed, "managed-settings.d");
  const managedPaths = [join(managed, "managed-settings.json")];
  try {
    managedPaths.push(...readdirSync(dropIns).filter((name) => !name.startsWith(".") && name.endsWith(".json"))
      .map((name) => join(dropIns, name)));
  } catch {
    // Only readable managed files can be inspected.
  }
  for (const path of managedPaths) {
    let text: string;
    try { text = readFileSync(path, "utf8"); } catch { continue; }
    const failure = checkClaudePaneSettings([], [{ path, text }]);
    if (failure) return failure;
  }
  return null;
}

function claudePaneProbe(command: string, args: string[], cwd: string, configDirEnv: string | null): Failure | null {
  const configHome = resolve(configDirEnv || join(homedir(), ".claude"));
  const settingsFailure = claudeSettingsFailure(configHome, cwd, args);
  if (settingsFailure) return settingsFailure;
  const probe = spawnSync(command, ["auth", "status", "--json"], {
    cwd, env: claudeEnvironment(configDirEnv, []), encoding: "utf8", timeout: 10_000,
    killSignal: "SIGKILL", maxBuffer: 128 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  const failure = checkClaudeAuthStatus(probe.stdout ?? "");
  if (failure) return failure;
  return probe.status === 0 ? null : authFailure("auth_status_failed", "Claude auth status failed.");
}

// Rex starts panes in its own environment. Use the same config override and command lookup as the probe.
if (import.meta.main) {
  const [configDirArg, path, command, ...args] = process.argv.slice(2);
  if (configDirArg === undefined || path === undefined || !command) throw new Error("missing Claude pane launch arguments");
  const configDirEnv = JSON.parse(configDirArg) as string | null;
  const inherited = { ...process.env, PATH: path };
  if (!process.execve) throw new Error("Claude pane launch requires execve");
  process.execve("/usr/bin/env", ["env", "--", command, ...args], claudeEnvironment(configDirEnv, [], inherited));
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
    if (worker.adapter.name === "claude") {
      const configDirEnv = claudeConfigDirEnv();
      const failure = claudePaneProbe(command, args, job.workdir, configDirEnv);
      if (failure) return { ok: false, block: null, status: "error", detail: failure.message, failure };
      const entry = fileURLToPath(import.meta.url);
      paneArgs = [...(entry.endsWith(".ts") ? ["--experimental-strip-types"] : []),
        entry, JSON.stringify(configDirEnv), process.env.PATH ?? "/usr/bin:/bin", command, ...args];
      command = process.execPath;
    }
    const started = await start(this.rex, {
      dir: job.workdir,
      label: job.label,
      command,
      args: paneArgs,
      ...(worker.adapter.kind ? { kind: worker.adapter.kind } : {}),
      anchor,
      split,
      opened,
      trust,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }, this.clock);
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
