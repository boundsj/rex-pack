import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { readEvents } from "../host/eventlog.ts";
import { MAX_SOCKET_FRAME, PANE_SHUTDOWN_CODE, SHUTDOWN_CODE, socketIdentity, socketIdentityPath, transportFailure } from "../host/host.ts";
import { hostAlive, hostDirectory, reapGroup, snapshot, snapshotPath, validateState, within } from "../host/hoststate.ts";
import { HostSpec, PendingRequest, type LogEvent, type SocketRequest } from "../host/protocol.ts";
import { renderEvents, safeText } from "../host/render.ts";
import type { Decision } from "../host/session.ts";
import { providers } from "../providers/index.ts";
import type { Rex } from "../rex.ts";
import type { Job } from "../store.ts";
import type { LaunchOutcome, LaunchSpec, Transport, TurnOutcome } from "../transport.ts";

type WithoutToken<T> = T extends SocketRequest ? Omit<T, "token"> : never;
type Operation = WithoutToken<SocketRequest>;
type AcceptedEvent = Extract<LogEvent, { type: "turn.accepted" }>;
const Acceptance = z.object({ turn: z.int().positive(), sentAt: z.number() });
const Reply = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: z.unknown().optional() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

interface HostOptions {
  cliDecisions?: (provider: HostSpec["provider"]) => boolean;
}

export class RejectedOperation extends Error {}

function optionalFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function jsonFile(path: string): Record<string, unknown> | undefined {
  const data = optionalFile(path);
  return data === undefined ? undefined : z.record(z.string(), z.unknown()).parse(JSON.parse(data));
}

function recordsFolderTrust(provider: HostSpec["provider"], configHome: string, workdir: string): boolean {
  try {
    if (provider === "claude") {
      const state = jsonFile(join(configHome, ".claude.json"))
        ?? (configHome === join(homedir(), ".claude") ? jsonFile(join(homedir(), ".claude.json")) : undefined);
      const projects = state?.projects as Record<string, { hasTrustDialogAccepted?: boolean }> | undefined;
      return projects?.[workdir]?.hasTrustDialogAccepted === true;
    }

    // Recognize the trust entry written by Codex. Other TOML spellings require explicit trust.
    const config = optionalFile(join(configHome, "config.toml"));
    if (!config || /"{3}|'{3}/.test(config)) return false;
    const lines = config.split(/\r?\n/);
    let project = false;
    for (const raw of lines) {
      const line = raw.trim();
      if (line.startsWith("[")) {
        const key = /^\[\s*projects\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*\]\s*(?:#.*)?$/.exec(line)?.[1];
        project = !!key && (key.startsWith("'") ? key.slice(1, -1) : JSON.parse(key)) === workdir;
      } else if (project && /^trust_level\s*=\s*(?:"trusted"|'trusted')\s*(?:#.*)?$/.test(line)) return true;
    }
  } catch {
    // Missing or unreadable trust evidence requires explicit consent.
  }
  return false;
}

function hasProjectHooks(provider: HostSpec["provider"], workdir: string, configHome: string): boolean {
  try {
    if (provider === "claude") {
      return ["settings.json", "settings.local.json"].some((name) => {
        const hooks = jsonFile(join(workdir, ".claude", name))?.hooks;
        return hooks !== undefined && (typeof hooks !== "object" || hooks === null || Object.keys(hooks).length > 0);
      });
    }
    // Codex can discover a project root above the nearest .git through custom markers.
    // Check every possible project layer before starting the provider.
    for (let layer = workdir; ; layer = dirname(layer)) {
      const directory = join(layer, ".codex");
      if (directory !== configHome) {
        if (lstatSync(join(directory, "hooks.json"), { throwIfNoEntry: false })) return true;
        const config = optionalFile(join(directory, "config.toml")) ?? "";
        if (/^\s*(?:\[\[?\s*(?:hooks|["']hooks["'])(?:\s*\.|\s*\])|(?:hooks|["']hooks["'])\s*[.=])/m
          .test(config)) return true;
      }
      if (layer === dirname(layer)) return false;
    }
  } catch {
    // Unreadable settings cannot establish that the directory has no hooks.
    return true;
  }
}

function resolveCommand(command: string): string | undefined {
  const candidates = command.includes("/") ? [resolve(command)] : (process.env.PATH ?? "").split(delimiter)
    .map((directory) => resolve(directory, command));
  return candidates.find((candidate) => {
    try {
      accessSync(candidate, constants.X_OK);
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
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

  private async call(job: Job, op: Operation, events = this.events(job), timeoutMs = 2000): Promise<unknown> {
    const started = events.find((event) => event.type === "host.started");
    if (!started) throw new Error("host has not started");
    const hostDir = this.directory(job);
    const path = started.socketPath ?? join(hostDir, "host.sock");
    const expected = optionalFile(socketIdentityPath(hostDir));
    if (expected && socketIdentity(path) !== expected) throw new Error("host socket identity changed");
    const token = readFileSync(join(hostDir, "token"), "utf8").trim();
    return new Promise((resolve, reject) => {
      const connection = createConnection(path);
      const timer = setTimeout(() => finish(new Error("host socket timed out")), timeoutMs);
      let reply = "";
      function finish(error: Error | null, value?: unknown): void {
        clearTimeout(timer);
        connection.destroy();
        if (error) reject(error);
        else resolve(value);
      }
      connection.setEncoding("utf8");
      connection.once("connect", () => connection.write(JSON.stringify({ ...op, token }) + "\n"));
      connection.on("data", (chunk: string) => {
        reply += chunk;
        if (reply.length > MAX_SOCKET_FRAME) {
          finish(new Error("host reply too large"));
          return;
        }
        const lf = reply.indexOf("\n");
        if (lf < 0) return;
        try {
          const data = Reply.parse(JSON.parse(reply.slice(0, lf)));
          if (data.ok) finish(null, data.value);
          else finish(new RejectedOperation(data.error));
        } catch (error) {
          finish(error as Error);
        }
      });
      connection.once("error", (error) => finish(error));
      connection.once("end", () => finish(new Error("host closed before replying")));
    });
  }

  async launch(job: Job, { worker, anchor, split, opened, trust, trustHooks, timeoutMs }: LaunchSpec): Promise<LaunchOutcome> {
    let block: string | null = null;
    try {
      const provider = z.enum(["codex", "claude"]).parse(worker.adapter.name);
      const workdir = realpathSync(job.workdir);
      const configDir = process.env[provider === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"];
      const configDirEnv = configDir ? resolve(configDir) : configDir ?? null;
      const configHome = resolve(configDirEnv || join(homedir(), provider === "codex" ? ".codex" : ".claude"));
      const folder = trust || recordsFolderTrust(provider, configHome, workdir);
      if (!folder) return { ok: false, block, status: "blocked", detail: "folder is untrusted; launch with --trust" };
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
        provider, command, model: worker.model, effort: worker.effort,
        trust: { folder, hooks, reason: trust ? "explicit folder trust or rex-pack worktree" : "saved folder trust" },
        configHome, configDirEnv, cliDecisions: this.options.cliDecisions?.(provider) ?? providers[provider].cliDecisions,
        scrubEnv: provider === "claude" ? [
          "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK",
          "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDECODE",
          ...Object.keys(process.env).filter((key) => key.startsWith("CLAUDE_CODE_")),
        ] : [],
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
          await this.saveScreen(job, block);
          return { ok: false, block, status: "error", detail: failed.failure.message, failure: failed.failure };
        }
        const host = events.find((event) => event.type === "host.started");
        if (events.some((event) => event.type === "session.ready") && !events.some((event) => event.type === "session.exited")) {
          return worker.launchDetail ? { ok: true, block, detail: worker.launchDetail } : { ok: true, block };
        }
        const now = Date.now();
        const gone = !(await this.rex.alive(block)) || (host !== undefined && !hostAlive(host));
        if (gone || (!host && now - start >= 30_000) || now >= deadline) {
          throw new Error(gone || !host ? "host failed to start" : "host session readiness timed out");
        }
        await sleep(Math.min(100, deadline - now));
      }
    } catch (error) {
      await this.saveScreen(job, block);
      const detail = (error as Error).message;
      return { ok: false, block, status: "error", detail, failure: transportFailure(detail) };
    }
  }

  async send(job: Job, text: string, commandId: string): Promise<{ turn: number; sentAt: number }> {
    const find = () => this.acceptedCommand(job, commandId);
    const existing = find();
    if (existing) return acceptance(existing);
    for (let attempt = 0; ; attempt++) {
      try {
        return Acceptance.parse(await this.call(job, { op: "send", text, commandId }));
      } catch (error) {
        const accepted = find();
        if (accepted) return acceptance(accepted);
        if (error instanceof RejectedOperation || attempt >= 1) throw error;
      }
    }
  }

  private async isAlive(job: Job, events: LogEvent[]): Promise<boolean> {
    try {
      await this.call(job, { op: "hello" }, events);
      return true;
    } catch {
      const host = events.find((event) => event.type === "host.started");
      if (!host || !hostAlive(host)) return false;
      try {
        return job.block_id !== null && await this.rex.exists(job.block_id);
      } catch {
        return true; // Rex being unavailable does not establish that a live PID is dead.
      }
    }
  }

  private terminal(job: Job, events: LogEvent[]): TurnOutcome | undefined {
    const turn = job.turn;
    const ended = events.find((event) => event.type === "turn.ended" && event.turn === turn);
    if (ended?.type !== "turn.ended") return;
    const base = { turn, seq: ended.seq, ...(ended.model ? { model: ended.model } : {}), requests: [] };
    if (ended.status === "completed") {
      if (!ended.report) {
        return { ...base, status: "no_result", detail: `the turn ended without writing a fresh ${join(job.job_dir, "result.md")}` };
      }
      const firstLine = ended.model && optionalFile(this.reportPath(job, ended.turn))?.split("\n", 1)[0];
      const declared = firstLine && /^Model: (.+)$/.exec(firstLine.trimEnd())?.[1];
      const warning = ended.model && declared !== ended.model
        ? safeText(`; warning: report names ${declared ? JSON.stringify(declared) : "no model"} but the provider served ${JSON.stringify(ended.model)}`)
        : "";
      return { ...base, status: "done", detail: "report saved" + warning };
    }
    if (ended.failure?.code === SHUTDOWN_CODE || ended.failure?.code === PANE_SHUTDOWN_CODE) {
      return { ...base, status: job.status, detail: job.detail ?? "", failure: ended.failure };
    }
    const failure = ended.failure ?? transportFailure(ended.status === "interrupted" ? "interrupted in the pane" : "provider turn failed");
    return { ...base, status: "error", detail: failure.message, failure };
  }

  private removeDeadSocket(job: Job, events: LogEvent[]): void {
    const started = events.find((event) => event.type === "host.started");
    if (!started || hostAlive(started)) return;
    const directory = this.directory(job);
    const path = started.socketPath ?? join(directory, "host.sock");
    const expected = optionalFile(socketIdentityPath(directory));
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
    if ((!started || !hostAlive(started))
      && !providerExitUnconfirmed(events) && (!group || await reapGroup(group))) {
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
    for (;;) {
      let events = this.events(job);
      const terminal = this.terminal(job, events);
      if (terminal) {
        await this.saveScreen(job, job.block_id);
        return this.settleShutdown(job, terminal, events);
      }
      const alive = await this.isAlive(job, events);
      // Use the log after the liveness probe rather than a possibly stale request set.
      events = this.events(job);
      const afterProbe = this.terminal(job, events);
      if (afterProbe) {
        await this.saveScreen(job, job.block_id);
        return this.settleShutdown(job, afterProbe, events);
      }
      const requests = requestsFrom(events).filter((request) => request.turn === turn);
      const seq = events.at(-1)?.seq ?? job.event_seq;
      const base = { turn, seq, requests };
      if (!alive) {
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
        await this.saveScreen(job, job.block_id);
        return {
          ...base, requests: [], status: report ? "done" : "exited",
          detail: `host exited${report ? "; recovered report" : ""}${expired}${orphan}`,
        };
      }
      if (requests.some((request) => request.blocking)) {
        await this.saveScreen(job, job.block_id);
        return { ...base, status: "blocked", detail: "waiting for a response" };
      }
      if (Date.now() >= deadline) return { ...base, status: "running", detail: "wait timed out" };
      await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
    }
  }

  async respond(job: Job, id: string, decision: Decision, seq?: number): Promise<PendingRequest> {
    if (decision.kind === "cancel") throw new Error("cancel is reserved for the host");
    const events = this.events(job);
    const opened = events.find((event) => event.type === "request.opened" && event.request.id === id);
    if (opened?.type !== "request.opened") throw new Error(`unknown request ${id}`);
    return PendingRequest.parse(await this.call(job, { op: "respond", id, seq: seq ?? opened.request.seq, decision }, events));
  }

  async stop(job: Job): Promise<"closed" | "unconfirmed"> {
    const deadline = Date.now() + 15_000;
    try {
      await within(async () => {
        const events = this.events(job);
        const started = events.find((event) => event.type === "host.started");
        const shutdownAt = Date.now();
        if (started && hostAlive(started)) {
          try {
            await this.call(job, { op: "shutdown" }, events);
            // Give the host time to settle requests before Rex sends SIGHUP on close.
            while (hostAlive(started) && Date.now() - shutdownAt < 11_000) await sleep(50);
          } catch {
            // A broken socket still needs pane/group cleanup.
          }
        }
        await this.saveScreen(job, job.block_id);
        const beforeClose = this.events(job);
        if (providerExitUnconfirmed(beforeClose)) {
          this.removeDeadSocket(job, beforeClose);
          throw new Error("provider exit is unconfirmed");
        }
        if (job.block_id !== null && await this.rex.exists(job.block_id)) await this.rex.close(job.block_id);
        const finalEvents = this.events(job);
        const group = finalEvents.findLast((event) => event.type === "provider.spawned");
        const finalHost = finalEvents.find((event) => event.type === "host.started");
        if (finalHost && hostAlive(finalHost)) {
          while (hostAlive(finalHost) && Date.now() < Math.min(deadline - 1000, shutdownAt + 12_000)) await sleep(50);
          if (hostAlive(finalHost)) throw new Error("host is still alive");
        }
        this.removeDeadSocket(job, finalEvents);
        if (providerExitUnconfirmed(finalEvents)) throw new Error("provider exit is unconfirmed");
        if (group && !(await reapGroup(group, Math.max(0, Math.min(2000, (deadline - Date.now() - 100) / 2))))) {
          throw new Error("provider group is still alive");
        }
        if (job.block_id !== null && await this.rex.exists(job.block_id)) throw new Error("pane is still open");
      }, 15_000, "host stop timed out");
      return "closed";
    } catch {
      return "unconfirmed";
    }
  }

  async live(job: Job): Promise<{ alive: boolean; requests: PendingRequest[]; outcome?: TurnOutcome }> {
    const alive = await this.isAlive(job, this.events(job));
    const events = this.events(job);
    if (!alive) this.removeDeadSocket(job, events);
    const terminal = this.terminal(job, events);
    const outcome = terminal && await this.settleShutdown(job, terminal, events);
    return { alive, requests: alive ? requestsFrom(events) : [], ...(outcome ? { outcome } : {}) };
  }

  private async saveScreen(job: Job, block: string | null): Promise<void> {
    if (!block) return;
    try {
      const screen = await within(() => this.rex.screen(block), 1500, "screen capture timed out");
      const stagingDir = mkdtempSync(join(this.directory(job), "screen-"));
      try {
        const path = join(stagingDir, "capture");
        writeFileSync(path, screen.split("\n").slice(-400).join("\n"), { flag: "wx", mode: 0o600 });
        renameSync(path, join(job.job_dir, "screen.txt"));
      } finally {
        rmSync(stagingDir, { recursive: true, force: true });
      }
    } catch {
      // The pane may already be gone.
    }
  }
}

function providerExitUnconfirmed(events: LogEvent[]): boolean {
  return events.findLast((event) => event.type === "provider.spawn_unverified" || event.type === "session.exited")
    ?.type === "provider.spawn_unverified";
}
