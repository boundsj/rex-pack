import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { callControl, RejectedOperation, recordedSocketIdentity, socketIdentity, UnknownDelivery, type ControlOperation } from "../host/control.ts";
import { readEvents } from "../host/eventlog.ts";
import { hostAlive, hostDirectory, hostLiveness, reapGroup, snapshot, snapshotPath, validateState, within } from "../host/hoststate.ts";
import { HostSpec, PANE_SHUTDOWN_CODE, PendingRequest, SHUTDOWN_CODE, type LogEvent } from "../host/protocol.ts";
import { renderEvents } from "../host/render.ts";
import { transportFailure, type Decision } from "../host/session.ts";
import { providers } from "../providers/index.ts";
import { paneState, type Rex } from "../rex.ts";
import { saveScreen } from "../jobfiles.ts";
import type { Job } from "../store.ts";
import type { LaunchOutcome, LaunchSpec, Transport, TurnOutcome } from "../transport.ts";
import { hasProjectHooks, recordsFolderTrust } from "../trust.ts";
import { resolveCommand } from "../workers.ts";

type AcceptedEvent = Extract<LogEvent, { type: "turn.accepted" }>;
/** Whether the host is running. Only "dead" is proof; "unknown" means it could not be checked. */
export type Liveness = "alive" | "dead" | "unknown";
const UNCONFIRMED = "host liveness could not be confirmed";
const Acceptance = z.object({ turn: z.int().positive(), sentAt: z.number(), steered: z.literal(true).exactOptional() });

/**
 * The longest one send may take across its attempts. The pane lock is held for the whole send and a
 * lock older than 30 s counts as abandoned, so this stays well under that. The host answers a
 * steer within its own 15 s deadline.
 */
export const SEND_BUDGET_MS = 20_000;

interface HostOptions {
  cliDecisions?: (provider: HostSpec["provider"]) => boolean;
  sendBudgetMs?: number;
}

function requestsFrom(events: LogEvent[]): PendingRequest[] {
  const pending = new Map<string, PendingRequest>();
  for (const event of events) {
    if (event.type === "request.opened") pending.set(event.request.id, event.request);
    else if (event.type === "request.resolved") pending.delete(event.id);
  }
  return [...pending.values()];
}

function acceptance(event: AcceptedEvent): z.infer<typeof Acceptance> {
  return { turn: event.turn, sentAt: Date.parse(event.at) };
}

export class HostTransport implements Transport {
  readonly name = "host";

  private readonly rex: Rex;
  private readonly stateDir: string;
  private readonly options: HostOptions;

  constructor(rex: Rex, stateDir: string, options: HostOptions = {}) {
    this.rex = rex;
    this.stateDir = stateDir;
    this.options = options;
  }

  private directory(job: Pick<Job, "id">): string {
    return hostDirectory(this.stateDir, job.id);
  }

  events(job: Pick<Job, "id">): LogEvent[] {
    return readEvents(this.directory(job));
  }

  acceptedCommand(job: Pick<Job, "id">, commandId: string): AcceptedEvent | undefined {
    return this.events(job).find((event): event is AcceptedEvent =>
      event.type === "turn.accepted" && event.commandId === commandId);
  }

  /**
   * What the log says about a send, read once: the turn it started, or the running turn it was added
   * to (with that turn's original sentAt). Undefined if the log has no record of the command.
   */
  receipt(job: Pick<Job, "id">, commandId: string): z.infer<typeof Acceptance> | undefined {
    const events = this.events(job);
    const accepted = events.find((event): event is AcceptedEvent =>
      event.type === "turn.accepted" && event.commandId === commandId);
    if (accepted) return acceptance(accepted);
    const steered = events.find((event) => event.type === "turn.steered" && event.commandId === commandId);
    if (steered?.type !== "turn.steered") return;
    const original = events.find((event): event is AcceptedEvent => event.type === "turn.accepted" && event.turn === steered.turn);
    return original ? { ...acceptance(original), steered: true } : undefined;
  }

  hostExited(job: Pick<Job, "id">): boolean {
    const host = this.events(job).find((event) => event.type === "host.started");
    return host !== undefined && !hostAlive(host);
  }

  transcript(job: Pick<Job, "id">): string {
    return renderEvents(this.events(job));
  }

  reportPath(job: Pick<Job, "id">, turn: number): string {
    if (!Number.isSafeInteger(turn) || turn < 1) throw new Error("invalid turn number");
    return snapshotPath(this.directory(job), turn);
  }

  report(job: Job): string | null {
    if (job.turn === null) return null;
    let text: string;
    try {
      text = readFileSync(this.reportPath(job, job.turn), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return null;
    }
    const events = this.events(job);
    const ended = events.find((event) => event.type === "turn.ended" && event.turn === job.turn);
    const started = events.find((event) => event.type === "turn.started" && event.turn === job.turn);
    const turnModel = events.findLast((event) => event.type === "model" && started?.type === "turn.started"
      && event.nativeTurnId === started.nativeTurnId);
    const ready = events.find((event) => event.type === "session.ready");
    const model = (ended?.type === "turn.ended" && ended.model)
      || (turnModel?.type === "model" && turnModel.model) || ready?.model || "unknown";
    const body = text.replace(/^\uFEFF?Model:[^\r\n]*(?:\r?\n(?:[ \t]*\r?\n)?|$)/, "");
    const speedLine = ended?.type !== "turn.ended" ? "" : ended.speed
      ? `\nSpeed: ${ended.speed}${ended.speed_note ? ` (${ended.speed_note})` : ""}`
      : ended.speed_note ? `\nSpeed: unverified (${ended.speed_note})` : "";
    return `Model: ${model}${job.effort ? `\nEffort: ${job.effort}` : ""}${speedLine}\n\n${body}`;
  }

  private async call(job: Job, op: ControlOperation, events = this.events(job), timeoutMs = 2000): Promise<unknown> {
    const started = events.find((event) => event.type === "host.started");
    if (!started) throw new Error("host has not started");
    const hostDir = this.directory(job);
    return callControl(hostDir, started.socketPath ?? join(hostDir, "host.sock"), op, timeoutMs);
  }

  async launch(job: Job, { worker, anchor, split, opened, trust, trustHooks, inParentFolder, timeoutMs }: LaunchSpec): Promise<LaunchOutcome> {
    let block: string | null = null;
    try {
      const provider = worker.adapter.structured;
      if (!provider) throw new Error(`${worker.adapter.label} has no structured transport`);
      const { configVariable, configDirectory } = providers[provider];
      const workdir = realpathSync(job.workdir);
      const configDir = configVariable ? process.env[configVariable] : undefined;
      const configDirEnv = configDir ? resolve(configDir) : configDir ?? null;
      const configHome = resolve(configDirEnv || join(homedir(), configDirectory));
      const folder = trust || recordsFolderTrust(provider, configHome, workdir, configDirEnv, { inParentFolder: !!inParentFolder });
      if (!folder) return { ok: false, block, status: "blocked", detail: `folder is untrusted: ${worker.adapter.label} has no saved trust for ${workdir} or its repository. If you made this folder for the task or it is the user's project, launch again with --trust` };
      const hooks = trustHooks || !hasProjectHooks(provider, workdir, configHome);
      if (!hooks) return { ok: false, block, status: "blocked", detail: "project hooks need approval; launch with --trust-hooks" };
      const command = resolveCommand(worker.command);
      if (!command) {
        const detail = `${worker.command} is not installed or executable`;
        return { ok: false, block, status: "error", detail, failure: { class: "not_installed", message: detail, code: null, retryable: false } };
      }
      const stateDir = realpathSync(this.stateDir);
      const hostDir = hostDirectory(stateDir, job.id);
      const spec = HostSpec.parse({
        version: 1, jobId: job.id, stateDir, hostDir, workdir, jobDir: realpathSync(job.job_dir),
        provider, command, model: worker.model, effort: worker.effort, approvals: worker.approvals,
        ...(worker.speed !== null ? { speed: worker.speed } : {}),
        trust: { folder, hooks, reason: trust ? "explicit folder trust or rex-pack worktree" : "saved folder trust" },
        configHome, configDirEnv, cliDecisions: this.options.cliDecisions?.(provider) ?? providers[provider].cliDecisions,
        ...(worker.name ? { worker: worker.name } : {}),
        ...(job.label && job.label !== job.id ? { label: job.label } : {}),
        ...(job.branch ? { branch: job.branch } : {}),
      });
      mkdirSync(join(stateDir, "hosts"), { recursive: true, mode: 0o700 });
      mkdirSync(hostDir, { mode: 0o700 });
      validateState(spec);
      const file = join(hostDir, "spec.json");
      writeFileSync(file, JSON.stringify(spec) + "\n", { mode: 0o600, flag: "wx" });
      writeFileSync(join(hostDir, "token"), randomBytes(32).toString("hex") + "\n", { mode: 0o600, flag: "wx" });

      const hostMain = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../host/main.ts" : "../host/main.js", import.meta.url));
      const args = [...(hostMain.endsWith(".ts") ? ["--experimental-strip-types"] : []), hostMain, "--spec", file];
      if (process.env.REX_PACK_FAKE_PROVIDER) args.push("--fake", realpathSync(process.env.REX_PACK_FAKE_PROVIDER));
      block = await this.rex.open({ dir: workdir, label: job.label, command: process.execPath, args, anchor, split });
      opened(block);
      const start = Date.now();
      const deadline = start + (timeoutMs ?? 90_000);
      for (;;) {
        const events = this.events(job);
        const failed = events.find((event) => event.type === "session.failed");
        if (failed) {
          await saveScreen(this.rex, job, block);
          return { ok: false, block, status: "error", detail: failed.failure.message, failure: failed.failure };
        }
        const host = events.find((event) => event.type === "host.started");
        const ready = events.find((event) => event.type === "session.ready");
        if (ready && !events.some((event) => event.type === "session.exited")) {
          const warnings = ready.effective.warnings;
          const detail = [worker.launchDetail, ...(Array.isArray(warnings) ? warnings.filter((w) => typeof w === "string") : [])]
            .filter(Boolean).join("; ");
          return detail ? { ok: true, block, detail } : { ok: true, block };
        }
        const now = Date.now();
        const gone = (await this.rex.alive(block)) === false || (host !== undefined && hostLiveness(host) === "dead");
        if (gone) throw new Error("host failed to start");
        if ((!host && now - start >= 30_000) || now >= deadline) {
          // No proof the host died, and the brief was never sent: keep the launch observable.
          await saveScreen(this.rex, job, block);
          const waited = host ? "host session readiness timed out" : "host did not start in time";
          return { ok: false, block, status: "launching", detail: `${waited}; the prompt was not sent; look at the pane` };
        }
        await sleep(Math.min(100, deadline - now));
      }
    } catch (error) {
      await saveScreen(this.rex, job, block);
      const detail = (error as Error).message;
      return { ok: false, block, status: "error", detail, failure: transportFailure(detail) };
    }
  }

  async send(job: Job, text: string, commandId: string, { steer = false }: { steer?: boolean } = {}): Promise<z.infer<typeof Acceptance>> {
    const existing = this.receipt(job, commandId);
    if (existing) return existing;
    const budget = this.options.sendBudgetMs ?? SEND_BUDGET_MS;
    const end = Date.now() + budget;
    const asked = steer;
    // Set once a request may have reached the host without an answer coming back.
    let ambiguous = false;
    for (let attempt = 0; ; attempt++) {
      try {
        const op: ControlOperation = steer
          ? { op: "send", text, commandId, steer: true }
          : { op: "send", text, commandId };
        return Acceptance.parse(await this.call(job, op, this.events(job), Math.max(1, end - Date.now())));
      } catch (error) {
        const receipt = this.receipt(job, commandId);
        if (receipt) return receipt;
        // A host started by an older rex-pack rejects the steer flag. Send once more without it.
        if (steer && error instanceof RejectedOperation && error.message === "invalid host request") {
          steer = false;
          attempt--;
          continue;
        }
        if (error instanceof UnknownDelivery) ambiguous = true;
        if (error instanceof RejectedOperation) throw error;
        if (attempt >= 1 || Date.now() >= end) {
          // A busy send whose answer was lost is unknown, whatever the last attempt said.
          if (asked && ambiguous) {
            throw new UnknownDelivery(`rex-pack can't tell whether the running turn got this input (${(error as Error).message}). Don't send it again; wait for the turn and read its report.`);
          }
          // Only a busy-send outcome is "unknown". An idle send keeps its plain error and liveness checks.
          throw error instanceof UnknownDelivery ? new Error(error.message) : error;
        }
      }
    }
  }

  /**
   * Whether the host is running. "dead" needs proof: the recorded PID is gone or belongs to another
   * process. A host whose PID is alive counts as alive even when its socket or Rex does not answer,
   * and a host that never recorded its start is "unknown", because nothing shows it died.
   */
  private async liveness(job: Job, events: LogEvent[]): Promise<Liveness> {
    try {
      await this.call(job, { op: "hello" }, events);
      return "alive";
    } catch {
      const host = events.findLast((event) => event.type === "host.started");
      if (!host) return "unknown";
      return hostLiveness(host);
    }
  }

  private terminal(job: Job, events: LogEvent[]): TurnOutcome | undefined {
    const turn = job.turn;
    const ended = events.find((event) => event.type === "turn.ended" && event.turn === turn);
    if (ended?.type !== "turn.ended") return;
    const base = { turn, seq: ended.seq, ...(ended.model ? { model: ended.model } : {}),
      ...(ended.speed !== undefined ? { speed: ended.speed } : {}),
      ...(ended.speed_note !== undefined ? { speedNote: ended.speed_note } : {}), requests: [] };
    if (ended.status === "completed") {
      if (!ended.report) {
        return { ...base, status: "no_result", detail: `the turn ended without writing a fresh ${join(job.job_dir, "result.md")}` };
      }
      return { ...base, status: "done", detail: "report saved" };
    }
    if (ended.failure?.code === SHUTDOWN_CODE || ended.failure?.code === PANE_SHUTDOWN_CODE) {
      return { ...base, status: job.status, detail: job.detail ?? "", failure: ended.failure };
    }
    const failure = ended.failure ?? transportFailure(ended.status === "interrupted" ? "interrupted in the pane" : "provider turn failed");
    return { ...base, status: "error", detail: failure.message, failure };
  }

  private removeDeadSocket(job: Job, events: LogEvent[]): void {
    const started = events.find((event) => event.type === "host.started");
    if (!started || hostLiveness(started) !== "dead") return;
    const directory = this.directory(job);
    const path = started.socketPath ?? join(directory, "host.sock");
    const expected = recordedSocketIdentity(directory);
    if (expected && socketIdentity(path) === expected) rmSync(path, { force: true });
  }

  private async settleShutdown(job: Job, terminal: TurnOutcome, events: LogEvent[]): Promise<TurnOutcome> {
    const code = terminal.failure?.code;
    if (code !== SHUTDOWN_CODE && code !== PANE_SHUTDOWN_CODE) return terminal;
    const started = events.find((event) => event.type === "host.started");
    const group = events.findLast((event) => event.type === "provider.spawned");
    const { failure, ...outcome } = terminal;
    // Turn settlement follows process exit. The pane can remain listed if the CLI
    // never reached its close request or if the pane received EOF.
    // Settle, and reap the provider group, only on proof the host exited: its recorded PID is dead.
    // Without a recorded start, a gone pane or an unreachable Rex proves nothing about the host.
    const exited = started !== undefined && hostLiveness(started) === "dead";
    if (exited && !providerExitUnconfirmed(events) && (!group || await reapGroup(group))) {
      this.removeDeadSocket(job, events);
      return { ...outcome, status: code === SHUTDOWN_CODE ? "cancelled" : "exited", detail: failure?.message ?? terminal.detail };
    }
    return { ...outcome, seq: job.event_seq, ...(job.failure ? { failure: job.failure } : {}) };
  }

  async wait(job: Job, { timeoutMs }: { timeoutMs: number }): Promise<TurnOutcome> {
    if (job.turn === null || !["running", "blocked"].includes(job.status)) {
      return { turn: job.turn, seq: job.event_seq, status: job.status, detail: job.detail ?? "" };
    }
    const turn = job.turn;
    const deadline = Date.now() + timeoutMs;
    let backoff = 100;
    for (;;) {
      let events = this.events(job);
      const terminal = this.terminal(job, events);
      if (terminal) {
        await saveScreen(this.rex, job, job.block_id);
        return this.settleShutdown(job, terminal, events);
      }
      const liveness = await this.liveness(job, events);
      // Use the log after the liveness probe rather than a possibly stale request set.
      events = this.events(job);
      const afterProbe = this.terminal(job, events);
      if (afterProbe) {
        await saveScreen(this.rex, job, job.block_id);
        return this.settleShutdown(job, afterProbe, events);
      }
      const requests = requestsFrom(events).filter((request) => request.turn === turn);
      const seq = events.at(-1)?.seq ?? job.event_seq;
      const base = { turn, seq, requests };
      const blocking = requests.some((request) => request.blocking);
      if (liveness === "dead") {
        this.removeDeadSocket(job, events);
        const group = events.findLast((event) => event.type === "provider.spawned");
        const reaped = !providerExitUnconfirmed(events) && (!group || await reapGroup(group));
        const accepted = events.find((event): event is AcceptedEvent => event.type === "turn.accepted" && event.turn === turn);
        let report = existsSync(this.reportPath(job, turn));
        if (!report && accepted) {
          report = snapshot(this.directory(job), job.job_dir, turn, Date.parse(accepted.at)) !== null
            || existsSync(this.reportPath(job, turn));
        }
        const expired = requests.length ? `; expired requests: ${requests.map((request) => request.id).join(", ")}` : "";
        const orphan = reaped ? "" : "; provider group termination unconfirmed";
        await saveScreen(this.rex, job, job.block_id);
        return {
          ...base, requests: [], status: report ? "done" : "exited",
          detail: `host exited${report ? "; recovered report" : ""}${expired}${orphan}`,
        };
      }
      if (liveness === "unknown") {
        // Not proof of death: keep the provider group, socket, and pending requests, and look again.
        if (Date.now() >= deadline) {
          return blocking
            ? { ...base, status: "blocked", detail: `waiting for a response; ${UNCONFIRMED}` }
            : { ...base, status: "running", detail: UNCONFIRMED };
        }
        await sleep(Math.min(backoff, Math.max(0, deadline - Date.now())));
        backoff = Math.min(backoff * 2, 2000);
        continue;
      }
      backoff = 100;
      if (blocking) {
        await saveScreen(this.rex, job, job.block_id);
        return { ...base, status: "blocked", detail: "waiting for a response" };
      }
      if (Date.now() >= deadline) return { ...base, status: "running", detail: "wait timed out" };
      await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
    }
  }

  async respond(job: Job, id: string, decision: Decision, seq: number): Promise<PendingRequest> {
    if (decision.kind === "cancel") throw new Error("cancel is reserved for the host");
    const events = this.events(job);
    const opened = events.find((event) => event.type === "request.opened" && event.request.id === id);
    if (opened?.type !== "request.opened") throw new Error(`unknown request ${id}`);
    return PendingRequest.parse(await this.call(job, { op: "respond", id, seq, decision }, events));
  }

  async stop(job: Job): Promise<"closed" | "unconfirmed"> {
    const deadline = Date.now() + 15_000;
    try {
      await within(async () => {
        const events = this.events(job);
        const started = events.find((event) => event.type === "host.started");
        const shutdownAt = Date.now();
        if (started && hostLiveness(started) !== "dead") {
          try {
            await this.call(job, { op: "shutdown" }, events);
            // Give the host time to settle requests before Rex sends SIGHUP on close.
            while (hostAlive(started) && Date.now() - shutdownAt < 11_000) await sleep(50);
          } catch {
            // A broken socket still needs pane/group cleanup.
          }
        }
        await saveScreen(this.rex, job, job.block_id);
        const beforeClose = this.events(job);
        if (providerExitUnconfirmed(beforeClose)) {
          this.removeDeadSocket(job, beforeClose);
          throw new Error("provider exit is unconfirmed");
        }
        if (job.block_id !== null) {
          const pane = await paneState(this.rex, job.block_id);
          // Rex could not say whether the pane is open, so closing it can't be confirmed either.
          if (pane === "unknown") throw new Error("pane state is unknown");
          if (pane === "open") await this.rex.close(job.block_id);
        }
        const finalEvents = this.events(job);
        const group = finalEvents.findLast((event) => event.type === "provider.spawned");
        const finalHost = finalEvents.find((event) => event.type === "host.started");
        // Reaping the provider group needs proof the host is gone: a recorded host that is dead.
        if (group && !finalHost) throw new Error("host exit is unconfirmed");
        if (finalHost && hostLiveness(finalHost) !== "dead") {
          while (hostLiveness(finalHost) !== "dead" && Date.now() < Math.min(deadline - 1000, shutdownAt + 12_000)) await sleep(50);
          if (hostLiveness(finalHost) !== "dead") throw new Error("host exit is unconfirmed");
        }
        this.removeDeadSocket(job, finalEvents);
        if (providerExitUnconfirmed(finalEvents)) throw new Error("provider exit is unconfirmed");
        if (group && !(await reapGroup(group, Math.max(0, Math.min(2000, (deadline - Date.now() - 100) / 2))))) {
          throw new Error("provider group is still alive");
        }
        if (job.block_id !== null && await paneState(this.rex, job.block_id) !== "gone") throw new Error("pane closure is unconfirmed");
      }, 15_000, "host stop timed out");
      return "closed";
    } catch {
      return "unconfirmed";
    }
  }

  /**
   * The host's state for status and follow-up checks. `alive` is null when liveness could not be
   * confirmed; pending requests are kept then, since nothing shows they expired.
   */
  async live(job: Job): Promise<{ alive: boolean | null; unreachable?: true; requests: PendingRequest[]; outcome?: TurnOutcome }> {
    const liveness = await this.liveness(job, this.events(job));
    const events = this.events(job);
    if (liveness === "dead") this.removeDeadSocket(job, events);
    const terminal = this.terminal(job, events);
    const outcome = terminal && await this.settleShutdown(job, terminal, events);
    const alive = liveness === "unknown" ? null : liveness === "alive";
    return {
      alive, ...(alive === null ? { unreachable: true as const } : {}),
      requests: liveness === "dead" ? [] : requestsFrom(events), ...(outcome ? { outcome } : {}),
    };
  }
}

export function providerExitUnconfirmed(events: LogEvent[]): boolean {
  return events.findLast((event) => event.type === "provider.spawn_unverified" || event.type === "session.exited")
    ?.type === "provider.spawn_unverified";
}
