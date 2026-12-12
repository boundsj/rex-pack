import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  assertSupportedProtocol,
  claimedEpochs,
  hostAlive,
  hostDirectory,
  hostLiveness,
  snapshot,
  validateState,
} from "../host/state.ts";
import { saveScreen } from "../jobfiles.ts";
import type { LaunchOutcome, LaunchSpec, TurnOutcome } from "../lifecycle.ts";
import {
  HostSpec,
  type InterruptionReason,
  type LogEvent,
  PANE_SHUTDOWN_CODE,
  PendingRequest,
  SHUTDOWN_CODE,
} from "../protocol/host.ts";
import { type Decision, type Failure, transportFailure } from "../protocol/session.ts";
import { PROVIDERS, type ProviderDescriptor } from "../providers/registry.ts";
import { paneState, safeReplyText } from "../rex.ts";
import type { Job } from "../store.ts";
import { writeFileAtomic } from "../sys/fs.ts";
import { reapGroup, within } from "../sys/process.ts";
import { hasProjectHooks, recordsFolderTrust } from "../trust.ts";
import { resolveCommand } from "../workers.ts";
import { isWorktreeDir } from "../worktrees.ts";
import {
  type AcceptedEvent,
  chainState,
  deadHostReason,
  type EpochView,
  groupGone,
  HostChannel,
  type Liveness,
  pause,
  providerExitUnconfirmed,
  type Readiness,
  requestsFrom,
  segmentAt,
  UNCONFIRMED,
  undeliveredRequests,
  type WaitingEvent,
} from "./host-channel.ts";

export {
  type AcceptedEvent,
  chainState,
  deadHostReason,
  providerExitUnconfirmed,
  sentNothing,
  undeliveredRequests,
} from "./host-channel.ts";

export type ResumePlan = NonNullable<HostSpec["resume"]>;
export type ResumeOutcome =
  | { ok: true; block: string; epoch: number }
  | {
      ok: false;
      block: string | null;
      epoch: number | null;
      status: "error" | "launching";
      /** The takeover waits for a person: the earlier provider may still run, or the new one refused. */
      held: boolean;
      detail: string;
      failure?: Failure;
      /** The caller's deadline passed or it went away before anything changed. */
      ended?: "deadline" | "aborted";
    };
interface ResumeOpen {
  anchor: string;
  split: "right" | "below";
  session?: string;
  opened: (block: string, epoch: number) => void;
  timeoutMs?: number;
  deadline?: number;
  signal?: AbortSignal;
  /** Checked right before the spec is rewritten: non-null ends the takeover with nothing changed. */
  ended?: () => "deadline" | "aborted" | null;
}

type Placement = Pick<ResumeOpen, "anchor" | "split" | "session" | "opened" | "signal"> & { deadline: () => number };
type Opened =
  | { block: string; deadline: number; result: Readiness }
  | { block: string | null; error: ReturnType<typeof crashed> };

export class HostProcess extends HostChannel {
  async launch(job: Job, spec: LaunchSpec): Promise<LaunchOutcome> {
    const { worker, anchor, split, opened, trust, trustHooks, inParentFolder, timeoutMs, located } = spec;
    try {
      const provider = worker.adapter.structured;
      if (!provider) throw new Error(`${worker.adapter.label} has no structured transport`);
      const descriptor: ProviderDescriptor = PROVIDERS[provider];
      const { configDirEnv: configVariable, configDirectory, folderTrust } = descriptor;
      const workdir = realpathSync(job.workdir);
      const configDir = configVariable ? process.env[configVariable] : undefined;
      const configDirEnv = configDir ? resolve(configDir) : (configDir ?? null);
      const configHome = resolve(configDirEnv || join(homedir(), configDirectory));
      const inParent = { inParentFolder: !!inParentFolder };
      const folder =
        folderTrust === "none" || trust || recordsFolderTrust(provider, configHome, workdir, configDirEnv, inParent);
      if (!folder) {
        const detail = `folder is untrusted: ${worker.adapter.label} has no saved trust for ${workdir} or its repository. If you made this folder for the task or it is the user's project, launch again with --trust`;
        return { ok: false, block: null, status: "blocked", detail };
      }
      const hooks = trustHooks || !hasProjectHooks(provider, workdir, configHome);
      const hooksDetail = "project hooks need approval; launch with --trust-hooks";
      if (!hooks) return { ok: false, block: null, status: "blocked", detail: hooksDetail };
      const command = located !== undefined ? located : resolveCommand(worker.command);
      if (!command) {
        const detail = `${worker.command} is not installed or executable`;
        const failure = { class: "not_installed" as const, message: detail, code: null, retryable: false };
        return { ok: false, block: null, status: "error", detail, failure };
      }
      const stateDir = realpathSync(this.stateDir);
      const hostDir = hostDirectory(stateDir, job.id);
      const reason =
        folderTrust === "none"
          ? `${worker.adapter.label} does not prompt for folder trust`
          : trust
            ? "explicit folder trust or rex-pack worktree"
            : "saved folder trust";
      const hostSpec = HostSpec.parse({
        version: 1,
        jobId: job.id,
        stateDir,
        hostDir,
        workdir,
        jobDir: realpathSync(job.job_dir),
        provider,
        command,
        model: worker.model,
        effort: worker.effort,
        approvals: worker.approvals,
        ...(worker.speed !== null ? { speed: worker.speed } : {}),
        trust: { folder, hooks, ...(trustHooks ? { explicitHooks: true } : {}), reason },
        configHome,
        configDirEnv,
        cliDecisions: this.options.cliDecisions?.(provider) ?? descriptor.cliDecisions,
        ...(worker.name ? { worker: worker.name } : {}),
        ...(job.label && job.label !== job.id ? { label: job.label } : {}),
        ...(job.branch ? { branch: job.branch } : {}),
        ...(job.parent_job_id ? { parentJobId: job.parent_job_id } : {}),
        retry: worker.retry,
        archiveThreads: worker.archiveThreads,
        epoch: 1,
      });
      mkdirSync(join(stateDir, "hosts"), { recursive: true, mode: 0o700 });
      mkdirSync(hostDir, { mode: 0o700 });
      validateState(hostSpec);
      const file = join(hostDir, "spec.json");
      writeFileSync(file, `${JSON.stringify(hostSpec)}\n`, { mode: 0o600, flag: "wx" });
      writeFileSync(join(hostDir, "token"), `${randomBytes(32).toString("hex")}\n`, { mode: 0o600, flag: "wx" });
      const deadline = () => Date.now() + (timeoutMs ?? 90_000);
      const run = await this.openAndAwait(job, file, workdir, 1, { anchor, split, deadline, opened });
      if ("error" in run) return { ok: false, block: run.block, status: "error", ...run.error };
      const { result } = run;
      if (result.state === "ready") {
        const warnings = result.ready.effective.warnings;
        const shown = Array.isArray(warnings) ? warnings.filter((w) => typeof w === "string") : [];
        const detail = [worker.launchDetail, ...shown].filter(Boolean).join("; ");
        return detail ? { ok: true, block: run.block, detail } : { ok: true, block: run.block };
      }
      const notReady = { ok: false as const, block: run.block };
      await saveScreen(this.rex, job, run.block);
      if (result.state === "failed") return { ...notReady, status: "error", ...failed(result.failure) };
      const waited = "started" in result && !result.started ? "did not start in time" : "session readiness timed out";
      return { ...notReady, status: "launching", detail: `host ${waited}; the prompt was not sent; look at the pane` };
    } catch (error) {
      return { ok: false, block: null, status: "error", ...crashed(error) };
    }
  }

  /** Open a host pane on `file` and wait for its epoch to be ready; a throw comes back with the pane's screen saved. */
  private async openAndAwait(job: Job, file: string, dir: string, epoch: number, o: Placement): Promise<Opened> {
    let block: string | null = null;
    try {
      block = await this.openHost(job, dir, file, o.anchor, o.split, epoch, o.session);
      o.opened(block, epoch);
      const deadline = o.deadline();
      const result = await this.awaitReady(job, block, epoch, deadline, o.signal);
      return { block, deadline, result };
    } catch (error) {
      await saveScreen(this.rex, job, block, { deadline: o.deadline(), ...(o.signal ? { signal: o.signal } : {}) });
      return { block, error: crashed(error) };
    }
  }

  /**
   * SAFETY: a takeover needs the current host proven dead and its provider group proven gone (a group
   * that can't be reaped holds it: the old provider may still be working). The spec is rewritten with
   * the new epoch and plan; the new host claims the epoch itself.
   */
  async takeover(job: Job, plan: ResumePlan, open: ResumeOpen): Promise<ResumeOutcome> {
    const { anchor, split, session, opened, timeoutMs, deadline: until, signal, ended } = open;
    const hostDir = this.directory(job);
    const none = { ok: false as const, block: null, epoch: null, status: "error" as const };
    const refuse = (detail: string, held = false): ResumeOutcome => ({ ...none, held, detail });
    assertSupportedProtocol(this.stateDir, job.id);
    const view = this.view(job);
    const host = this.hostIdentity(job, view);
    if (!host) return refuse("the earlier host never recorded its start, so it can't be proven stopped");
    const liveness = hostLiveness(host);
    if (liveness !== "dead")
      return refuse(`the earlier host ${liveness === "alive" ? "is still running" : "could not be proven stopped"}`);
    if (providerExitUnconfirmed(view.scoped))
      return refuse("the earlier provider process could not be confirmed exited", true);
    const group = view.scoped.findLast((event) => event.type === "provider.spawned");
    if (group?.type === "provider.spawned" && !groupGone(group.pgid)) {
      if (this.superseded(job, view.epoch)) return refuse("a newer host epoch took over");
      if (!(await reapGroup(group)))
        return refuse(`the earlier provider process group ${group.pgid} is still running`, true);
    }
    if (this.superseded(job, view.epoch)) return refuse("a newer host epoch took over");
    const giveUp = (): ResumeOutcome | null => {
      const stop = ended?.() ?? null;
      if (stop === null) return null;
      const detail =
        stop === "aborted"
          ? "the resume was cancelled before a replacement started"
          : "the resume ran out of time before a replacement started";
      return { ...none, held: false, detail, ended: stop };
    };
    const file = join(hostDir, "spec.json");
    const early = giveUp();
    if (early) return early;
    const previous = HostSpec.parse(JSON.parse(readFileSync(file, "utf8")));
    if (job.worktree_root && !isWorktreeDir(job.worktree_root, previous.workdir))
      return refuse("worktree folder changed before resume", true);
    const epoch = Math.max(view.epoch, ...claimedEpochs(hostDir)) + 1;
    const parent = job.parent_job_id ? { parentJobId: job.parent_job_id } : {};
    const next = HostSpec.parse({ ...previous, epoch, resume: plan, ...parent });
    validateState(next);
    const late = giveUp();
    if (late) return late;
    writeFileAtomic(file, `${JSON.stringify(next)}\n`, 0o600);
    const deadline = () => until ?? Date.now() + (timeoutMs ?? 90_000);
    const place = { anchor, split, ...(session ? { session } : {}), deadline, opened, ...(signal ? { signal } : {}) };
    const run = await this.openAndAwait(job, file, next.workdir, epoch, place);
    const { block } = run;
    const base = { ok: false as const, block, epoch, held: false };
    if ("error" in run) return { ...base, status: "error", ...run.error };
    const launching = (detail: string): ResumeOutcome => ({ ...base, block: run.block, status: "launching", detail });
    const { result } = run;
    switch (result.state) {
      case "ready":
        return { ok: true, block: run.block, epoch };
      case "failed":
        await saveScreen(this.rex, job, block, { deadline: run.deadline, ...(signal ? { signal } : {}) });
        return { ...base, status: "error", held: true, ...failed(result.failure) };
      case "aborted":
        return launching("stopped waiting for the replacement host to start; look at the pane");
      case "deadline":
        return launching("replacement host did not become ready before the deadline; look at the pane");
      case "unanswered":
        return launching("replacement host readiness timed out (Rex did not answer); look at the pane");
      default: {
        const waited = result.started ? "readiness timed out" : "did not start in time";
        return launching(`replacement host ${waited}; look at the pane`);
      }
    }
  }

  /** INVARIANT: a shutdown settles only once its epoch's host is proven dead and its provider group reaped. */
  private async settleShutdown(job: Job, terminal: TurnOutcome, view: EpochView): Promise<TurnOutcome> {
    const code = terminal.failure?.code;
    if (code !== SHUTDOWN_CODE && code !== PANE_SHUTDOWN_CODE) return { ...terminal, epoch: view.epoch };
    const endIndex = view.all.findIndex((event) => event.seq === terminal.seq);
    const events = endIndex >= 0 ? segmentAt(view.all, endIndex) : view.scoped;
    const started = events.find((event) => event.type === "host.started");
    const endEpoch = started?.type === "host.started" ? started.epoch : view.epoch;
    const { failure, ...outcome } = terminal;
    const settledAs = {
      ...outcome,
      status: code === SHUTDOWN_CODE ? ("cancelled" as const) : ("exited" as const),
      detail: failure?.message ?? terminal.detail,
      epoch: view.epoch,
    };
    const kept = { seq: job.event_seq, ...(job.failure ? { failure: job.failure } : {}), epoch: view.epoch };
    if (endEpoch !== view.epoch) {
      if (this.abandoned(job, view, events, terminal.turn)) return settledAs;
      return { ...terminal, status: job.status, detail: job.detail ?? "", ...kept };
    }
    const group = events.findLast((event) => event.type === "provider.spawned");
    const exited = started !== undefined && this.provenDead(job, started) && !this.superseded(job, view.epoch);
    if (
      exited &&
      !providerExitUnconfirmed(events) &&
      (!group || (await reapGroup(group))) &&
      this.ownedBy(job, view.epoch)
    ) {
      this.removeDeadSocket(job, view);
      return settledAs;
    }
    return { ...outcome, ...kept };
  }

  /** Whether a turn ended by an earlier epoch's shutdown can no longer be continued by anyone. */
  private abandoned(job: Job, view: EpochView, ending: LogEvent[], turn: number | null): boolean {
    if (turn === null) return false;
    const later = (e: LogEvent) => (e.type === "turn.accepted" || e.type === "turn.started") && e.turn > turn;
    if (view.all.some(later)) return false;
    const endHost = ending.find((event) => event.type === "host.started");
    const current = this.hostIdentity(job, view);
    if (endHost?.type !== "host.started" || !current) return false;
    if (!this.provenDead(job, endHost) || !this.provenDead(job, current)) return false;
    for (const events of [ending, view.scoped]) {
      if (providerExitUnconfirmed(events)) return false;
      const group = events.findLast((event) => event.type === "provider.spawned");
      if (group?.type === "provider.spawned" && !groupGone(group.pgid)) return false;
    }
    return !this.superseded(job, view.epoch);
  }

  async wait(
    job: Job,
    { timeoutMs, signal }: { timeoutMs: number; stallAfterMs?: number; signal?: AbortSignal },
  ): Promise<TurnOutcome> {
    if (job.turn === null || !["running", "blocked", "waiting"].includes(job.status)) {
      return { turn: job.turn, seq: job.event_seq, status: job.status, detail: job.detail ?? "" };
    }
    const pinned = job.turn;
    const deadline = Date.now() + timeoutMs;
    const over = () => Date.now() >= deadline || signal?.aborted === true;
    const nap = (ms: number) => pause(Math.min(ms, Math.max(0, deadline - Date.now())), signal);
    const moved = (turn: number) => (turn === pinned ? {} : { continuationTurn: turn });
    const timedOut = {
      turn: pinned,
      seq: job.event_seq,
      status: "running" as const,
      detail: UNCONFIRMED,
      requests: [],
    };
    let backoff = 100;
    for (;;) {
      let view = this.view(job);
      const before = this.terminal(job, view.all, chainState(view.all, pinned).turn);
      if (before) return { ...(await this.finish(job, before, view)), ...moved(before.turn!) };
      const liveness = await this.liveness(job, view);
      const observed = view.epoch;
      view = this.view(job);
      const chain = chainState(view.all, pinned);
      const { turn } = chain;
      const afterProbe = view.epoch === observed ? this.terminal(job, view.all, turn) : undefined;
      if (afterProbe) return { ...(await this.finish(job, afterProbe, view)), ...moved(turn) };
      const requests = requestsFrom(view.scoped).filter((request) => request.turn === turn);
      const base = { turn, seq: view.all.at(-1)?.seq ?? job.event_seq, requests, epoch: view.epoch, ...moved(turn) };
      const dead = view.epoch === observed && liveness === "dead" ? await this.reapDead(job, view, turn) : undefined;
      if (view.epoch !== observed || dead === null) {
        if (over()) return { ...timedOut, stale: true };
        await nap(100);
        continue;
      }
      if (dead) return { ...base, ...dead };
      if (chain.waiting?.reason === "usage_limit") return { ...base, ...usageWait(chain.waiting) };
      const blocking = requests.some((request) => request.blocking);
      if (liveness === "unknown") {
        if (over()) {
          return blocking
            ? { ...base, status: "blocked", detail: `waiting for a response; ${UNCONFIRMED}` }
            : { ...base, status: "running", detail: UNCONFIRMED };
        }
        await nap(backoff);
        backoff = Math.min(backoff * 2, 2000);
        continue;
      }
      backoff = 100;
      if (blocking) {
        await saveScreen(this.rex, job, job.block_id);
        return { ...base, status: "blocked", detail: "waiting for a response" };
      }
      if (over()) {
        const why = Date.now() >= deadline ? "wait timed out" : "stopped waiting: another job needs attention";
        const w = chain.waiting;
        const retrying = w?.reason === "backoff" ? `; retrying after ${w.failure.message} (attempt ${w.attempt})` : "";
        return { ...base, status: "running", detail: `${why}${retrying}` };
      }
      await nap(100);
    }
  }

  private async finish(job: Job, terminal: TurnOutcome, view: EpochView): Promise<TurnOutcome> {
    await saveScreen(this.rex, job, job.block_id);
    return this.settleShutdown(job, terminal, view);
  }

  /** Reap a dead epoch's provider group, recover its report, and say why it stopped; null if the job moved on. */
  private async reapDead(job: Job, view: EpochView, turn: number) {
    if (!this.ownedBy(job, view.epoch)) return null;
    this.removeDeadSocket(job, view);
    const events = view.scoped;
    const requests = requestsFrom(events).filter((request) => request.turn === turn);
    const group = events.findLast((event) => event.type === "provider.spawned");
    const reaped = !providerExitUnconfirmed(events) && (!group || (await reapGroup(group)));
    if (!this.ownedBy(job, view.epoch)) return null;
    const all = this.events(job);
    const accepted = all.find((e): e is AcceptedEvent => e.type === "turn.accepted" && e.turn === turn);
    let report = existsSync(this.reportPath(job, turn));
    const newer = all.some((e) => (e.type === "turn.accepted" || e.type === "turn.started") && e.turn > turn);
    if (!report && accepted && !newer) {
      report =
        snapshot(this.directory(job), job.job_dir, turn, Date.parse(accepted.at)) !== null ||
        existsSync(this.reportPath(job, turn));
    }
    const expired = requests.length ? `; expired requests: ${requests.map((request) => request.id).join(", ")}` : "";
    const orphan = reaped ? "" : "; provider group termination unconfirmed";
    const held = !report && (!reaped || undeliveredRequests(events).length > 0);
    const host = this.hostIdentity(job, view);
    const reason: InterruptionReason = host ? deadHostReason(host) : "host_stopped";
    await saveScreen(this.rex, job, job.block_id);
    if (!this.ownedBy(job, view.epoch)) return null;
    return {
      requests: [],
      status: report ? ("done" as const) : ("exited" as const),
      detail: `host exited${report ? "; recovered report" : ""}${expired}${orphan}${held ? "; held for inspection" : ""}`,
      ...(report ? {} : { interruptionReason: reason }),
      ...(held ? { heldForInspection: true as const } : {}),
    };
  }

  async respond(job: Job, id: string, decision: Decision, seq: number): Promise<PendingRequest> {
    if (decision.kind === "cancel") throw new Error("cancel is reserved for the host");
    assertSupportedProtocol(this.stateDir, job.id);
    const view = this.view(job);
    const opened = view.scoped.find((event) => event.type === "request.opened" && event.request.id === id);
    if (opened?.type !== "request.opened") throw new Error(`unknown request ${id}`);
    return PendingRequest.parse(await this.call(job, { op: "respond", id, seq, decision }, view));
  }

  /** Shut the host down and close its pane; with `expectedEpoch`, only that epoch's host. */
  async stop(job: Job, expectedEpoch?: number): Promise<"closed" | "unconfirmed"> {
    assertSupportedProtocol(this.stateDir, job.id);
    const deadline = Date.now() + 15_000;
    const fail = (why: string): never => {
      throw new Error(why);
    };
    try {
      await within(
        async () => {
          const view = this.view(job);
          if (expectedEpoch !== undefined && view.epoch !== expectedEpoch) fail("a newer host epoch took over");
          const started = view.scoped.find((event) => event.type === "host.started");
          const shutdownAt = Date.now();
          if (started && hostLiveness(started) !== "dead") {
            try {
              await this.call(job, { op: "shutdown" }, view);
              while (hostAlive(started) && Date.now() - shutdownAt < 11_000) await sleep(50);
            } catch {
              void 0;
            }
          }
          await saveScreen(this.rex, job, job.block_id);
          const beforeClose = this.view(job);
          if (beforeClose.epoch !== view.epoch) fail("a newer host epoch took over");
          if (providerExitUnconfirmed(beforeClose.scoped)) {
            this.removeDeadSocket(job, beforeClose);
            fail("provider exit is unconfirmed");
          }
          if (job.block_id !== null) {
            const pane = await paneState(this.rex, job.block_id);
            if (pane === "unknown") fail("pane state is unknown");
            if (pane === "open") await this.rex.close(job.block_id);
          }
          const finalView = this.view(job);
          if (finalView.epoch !== view.epoch) fail("a newer host epoch took over");
          const group = finalView.scoped.findLast((event) => event.type === "provider.spawned");
          const finalHost = finalView.scoped.find((event) => event.type === "host.started");
          if (group && !finalHost) fail("host exit is unconfirmed");
          if (finalHost) {
            const until = Math.min(deadline - 1000, shutdownAt + 12_000);
            while (hostLiveness(finalHost) !== "dead" && Date.now() < until) await sleep(50);
            if (hostLiveness(finalHost) !== "dead") fail("host exit is unconfirmed");
          }
          this.removeDeadSocket(job, finalView);
          if (providerExitUnconfirmed(finalView.scoped)) fail("provider exit is unconfirmed");
          if (group && this.superseded(job, finalView.epoch)) fail("a newer host epoch took over");
          const reapMs = Math.max(0, Math.min(2000, (deadline - Date.now() - 100) / 2));
          if (group && !(await reapGroup(group, reapMs))) fail("provider group is still alive");
          if (job.block_id !== null && (await paneState(this.rex, job.block_id)) !== "gone") {
            fail("pane closure is unconfirmed");
          }
        },
        15_000,
        "host stop timed out",
      );
      return "closed";
    } catch {
      return "unconfirmed";
    }
  }

  /** The host's state for status and follow-up checks; `alive` is null when liveness is unconfirmed. */
  async live(job: Job): Promise<{
    alive: boolean | null;
    unreachable?: true;
    requests: PendingRequest[];
    outcome?: TurnOutcome;
  }> {
    const probed = this.view(job);
    const liveness = await this.liveness(job, probed);
    const view = this.view(job);
    const state: Liveness = view.epoch === probed.epoch ? liveness : "unknown";
    if (state === "dead") this.removeDeadSocket(job, view);
    const chain = job.turn === null ? undefined : chainState(view.all, job.turn);
    const moved = chain && chain.turn !== job.turn ? { continuationTurn: chain.turn } : {};
    const terminal = this.terminal(job, view.all, chain?.turn ?? job.turn);
    let outcome = terminal ? { ...(await this.settleShutdown(job, terminal, view)), ...moved } : undefined;
    if (!outcome && chain?.waiting?.reason === "usage_limit" && state !== "dead") {
      const seq = view.all.at(-1)?.seq ?? job.event_seq;
      outcome = { turn: chain.turn, seq, epoch: view.epoch, ...moved, ...usageWait(chain.waiting) };
    }
    const alive = state === "unknown" ? null : state === "alive";
    const requests = state === "dead" ? [] : requestsFrom(view.scoped);
    return {
      alive,
      ...(alive === null ? { unreachable: true as const } : {}),
      requests,
      ...(outcome ? { outcome } : {}),
    };
  }
}

const failed = (failure: Failure) => ({ detail: failure.message, failure });

/** An error's safe text for the row, with the raw message kept for CLI display when they differ. */
function crashed(error: unknown) {
  const detail = safeReplyText(error);
  const diagnostic = error instanceof Error ? error.message : String(error);
  return { detail, failure: transportFailure(detail), ...(diagnostic !== detail ? { diagnostic } : {}) };
}

/** A usage-limit wait settles the turn for now: the caller learns when it resets. */
function usageWait(waiting: WaitingEvent) {
  const { resetAt, failure } = waiting;
  const detail = `usage limit; the worker resumes by itself at ${resetAt}`;
  return { requests: [], status: "waiting" as const, resetAt, waitReason: "usage_limit", failure, detail };
}
