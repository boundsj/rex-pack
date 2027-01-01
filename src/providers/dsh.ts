// DeepSeek Harness headless mode: one `dsh --profile headless --json` process per turn, JSON events on stdout.

import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HostSpec } from "../protocol/host.ts";
import { type Failure, type ProviderSession, type SessionHooks, transportFailure } from "../protocol/session.ts";
import { runSupervised, within } from "../sys/process.ts";
import { classifyDsh, classifyDshError, ProviderFailure } from "./errors.ts";
import { JsonlProcess } from "./jsonl-process.ts";
import { asRecord, childEnv, safeInt, str } from "./shared.ts";
import { collectSafePaths, isNoMatchSearchCommand, namedToolMeta, summarizeSafeCommand } from "./tool-summary.ts";

const LABEL = "DeepSeek Harness";
const HEADLESS = ["--profile", "headless"];
const REQUIRED_FLAGS = ["--json", "--session-id", "--permission-mode", "--approval-policy", "--add-dir"];
const DEFAULT_ROUTE = "deepseek-official";
/** dsh reports a command's failure only in the last line of its result text. */
const EXIT_CODE = /(?:^|\n)\[exit code: (\d+)\]\s*$/;
const PROBE_OUTPUT = { cap: 64 * 1024, keep: "stop" } as const;

interface DshTimings {
  probeMs?: number;
  /** From spawn until dsh has booted, read the task and named its session. */
  startMs?: number;
  /** How long dsh may take to exit by itself after its last event. */
  exitMs?: number;
  /** How long dsh may take to clean up after SIGTERM; stays inside the host's 5s interrupt budget. */
  stopMs?: number;
}

type Rec = Record<string, unknown>;
type Call = { title: string; command: string | undefined };
/** One turn and the process that runs it. The process outlives the turn while dsh shuts down. */
type Run = {
  nativeTurnId: string;
  proc: JsonlProcess;
  identified: PromiseWithResolvers<void>;
  gone: PromiseWithResolvers<void>;
  started: boolean;
  ended: boolean;
  interrupting: boolean;
  calls: Map<string, Call>;
  /** The latest text when dsh cut it short; `final` may carry it whole. */
  cut?: string;
  spoke: boolean;
  fault?: Error;
  stopping?: Promise<void>;
  exitTimer?: NodeJS.Timeout;
};

const unavailable = (message: string) =>
  new ProviderFailure({ class: "model_unavailable", message, code: null, retryable: false });

export class DshSession implements ProviderSession {
  readonly capabilities = { approvals: false, questions: false, interrupt: true, modelList: "none" } as const;
  private readonly spec: HostSpec;
  private readonly hooks: SessionHooks;
  private readonly timings: Required<DshTimings>;
  private readonly closing = new AbortController();
  private opened = false;
  private sessionId: string | undefined;
  private run: Run | undefined;

  constructor(spec: HostSpec, hooks: SessionHooks, timings: DshTimings = {}) {
    this.spec = spec;
    this.hooks = hooks;
    this.timings = { probeMs: 20_000, startMs: 60_000, exitMs: 10_000, stopMs: 4_000, ...timings };
  }

  async open() {
    if (this.opened || !this.isUsable())
      throw new ProviderFailure(transportFailure(`${LABEL} can only be opened once`));
    this.opened = true;
    this.modelConfig();
    await this.probe();
    const { model, effort } = this.spec;
    return { model, account: null, effective: { model, reasoningEffort: effort } };
  }

  async startTurn(_turn: number, text: string, commandId: string) {
    if (!this.opened || !this.isUsable()) throw new ProviderFailure(transportFailure(`${LABEL} session is closed`));
    const last = this.run;
    if (last && !last.ended) throw new Error(`A ${LABEL} turn is already active`);
    // INVARIANT: one process at a time holds the dsh session, so the last one must be gone before the next starts.
    const waitMs = this.timings.exitMs + this.timings.stopMs + 5_000;
    if (last) await this.bounded(last.gone.promise, waitMs, `The previous ${LABEL} process did not exit`);
    if (!this.isUsable()) throw new ProviderFailure(transportFailure(`${LABEL} session is closed`));
    const run = this.spawn(commandId);
    try {
      // The task goes in on stdin: an argument would show in process listings and has a size limit.
      run.proc.child.stdin.end(text);
      await this.bounded(run.identified.promise, this.timings.startMs, `${LABEL} did not start the turn in time`);
    } catch (error) {
      run.ended = true;
      this.discard(run);
      throw error;
    }
    const { model, effort } = this.spec;
    const effective = { ...(model === null ? {} : { model }), sessionId: this.sessionId, reasoningEffort: effort };
    // PROTOCOL: dsh names its session only after it has read the whole task, so the input has arrived.
    return { nativeTurnId: commandId, effective, confirmed: true };
  }

  async interrupt(): Promise<void> {
    const run = this.run;
    if (!run || run.ended) return;
    run.interrupting = true;
    await this.stop(run);
  }

  async close(): Promise<void> {
    this.closing.abort();
    if (this.run) await this.stop(this.run);
  }

  /** A dead process ends only its own turn: the next turn resumes the saved session in a new one. */
  isUsable(): boolean {
    return !this.closing.signal.aborted;
  }

  private async bounded(done: Promise<void>, ms: number, late: string): Promise<void> {
    try {
      await within(() => done, ms, late);
    } catch (error) {
      throw error instanceof ProviderFailure ? error : new ProviderFailure(transportFailure(late));
    }
  }

  private env(): NodeJS.ProcessEnv {
    const env = childEnv();
    if (this.spec.configDirEnv === null) delete env.DSH_HOME;
    else env.DSH_HOME = this.spec.configDirEnv;
    return env;
  }

  /** Checks that dsh starts in this folder and has the flags a turn needs, without a model call. */
  private async probe(): Promise<void> {
    const options = { cwd: this.spec.workdir, env: this.env(), timeoutMs: this.timings.probeMs, output: PROBE_OUTPUT };
    const args = [...HEADLESS, "--help"];
    const help = await runSupervised(this.spec.command, args, { ...options, signal: this.closing.signal });
    if (!this.isUsable()) throw new ProviderFailure(transportFailure(`${LABEL} closed`));
    if (help.code === 127) throw new ProviderFailure(classifyDsh({ code: "ENOENT" }));
    const missing = REQUIRED_FLAGS.filter((flag) => !help.stdout.includes(flag));
    if (help.code === 0 && !missing.length) return;
    const why = help.timedOut ? "timed out" : help.code === 0 ? `lacks ${missing.join(", ")}` : complaint(help.stderr);
    const message = `Could not use dsh's headless mode: ${why || "no reason given"}. Run \`dsh --profile headless --help\` in the worker's folder to check it, and update DeepSeek Harness if it is old.`;
    throw new ProviderFailure({ class: "provider", message, code: "dsh_headless_unavailable", retryable: false });
  }

  /** PROTOCOL: a dsh overlay replaces an entry's whole config, so effort alone would drop the user's own model. */
  private modelConfig(): Record<string, string> | undefined {
    const { model, effort } = this.spec;
    if (model === null) {
      if (effort === null) return undefined;
      throw unavailable(`${LABEL} takes a reasoning effort only together with a model; set both, or neither`);
    }
    const slash = model.indexOf("/");
    const [provider, id] = slash < 0 ? [DEFAULT_ROUTE, model] : [model.slice(0, slash), model.slice(slash + 1)];
    if (!provider || !id) throw unavailable(`${LABEL} models are <model> or <provider>/<model>, not "${model}"`);
    return { provider, model: id, ...(effort === null ? {} : { reasoningEffort: effort }) };
  }

  private args(): string[] {
    const config = this.modelConfig();
    const overlay = join(this.spec.hostDir, "dsh-model.yml");
    // SAFETY: overlays can run code in dsh outside its sandbox, so this one lives in the host's private folder,
    // which the worker can't write, and is written again for every turn. JSON is valid YAML.
    if (config) writeFileSync(overlay, JSON.stringify([{ id: "agent-default-model", config }]), { mode: 0o600 });
    return [
      ...HEADLESS,
      ...(config ? ["--patch", overlay] : []),
      "--json",
      // SAFETY: both are explicit so that neither a DSH_* variable nor a saved profile can widen them.
      ...["--permission-mode", "workspace-write", "--approval-policy", "never"],
      ...["--add-dir", realpathSync(this.spec.jobDir)],
      ...(this.sessionId === undefined ? [] : ["--session-id", this.sessionId]),
      "-",
    ];
  }

  private spawn(nativeTurnId: string): Run {
    const proc = new JsonlProcess({
      label: LABEL,
      command: this.spec.command,
      args: this.args(),
      cwd: this.spec.workdir,
      env: this.env(),
      // Only a fallback: expectExit() stops a broken process sooner and lets it clean up.
      faultDelayMs: this.timings.stopMs + 5_000,
      record: (value) => this.record(run, asRecord(value) ?? {}),
      onFault: (error) => {
        run.fault ??= error;
        // A failed spawn has no process, so no exit event follows.
        if (proc.child.pid === undefined) this.exited(run, "");
        // stdout also closes on a normal exit, and the exit itself carries the status and stderr.
        else this.expectExit(run, 1_000);
      },
      emit: (event) => {
        if (event.type !== "exited") {
          this.hooks.emit(event);
          return;
        }
        // INVARIANT: the host reads `exited` as the end of the session; here it ends only one turn's process.
        const status = event.signal ?? (event.code === null ? "" : `exit code ${event.code}`);
        this.exited(run, [status, complaint(event.stderrTail)].filter(Boolean).join(": "));
      },
    });
    const [identified, gone] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const state = { started: false, ended: false, interrupting: false, spoke: false };
    const run: Run = { nativeTurnId, proc, identified, gone, calls: new Map(), ...state };
    this.run = run;
    return run;
  }

  /**
   * SAFETY: dsh runs each command in a process group of its own, so only dsh can stop them all. Let it clean up
   * after SIGTERM before its own group is killed.
   */
  private stop(run: Run): Promise<void> {
    run.stopping ??= (async () => {
      run.proc.child.kill("SIGTERM");
      await within(() => run.gone.promise, this.timings.stopMs, "still running").catch(() => run.proc.close());
    })();
    return run.stopping;
  }

  private expectExit(run: Run, ms: number): void {
    clearTimeout(run.exitTimer);
    run.exitTimer = setTimeout(() => this.discard(run), ms).unref();
  }

  /** Stops a process nobody waits for; a failure to stop it becomes a notice. */
  private discard(run: Run): void {
    void this.stop(run).catch(() => run.proc.closeAfterFault());
  }

  private exited(run: Run, detail: string): void {
    clearTimeout(run.exitTimer);
    run.gone.resolve();
    if (run.interrupting || !this.isUsable()) {
      this.end(run, "interrupted");
      return;
    }
    const fault = classifyDsh(run.fault);
    this.end(run, "failed", { ...fault, message: detail ? `${fault.message} (${detail})` : fault.message });
  }

  private end(run: Run, status: "completed" | "interrupted" | "failed", failure?: Failure): void {
    if (run.ended) return;
    run.ended = true;
    if (!run.started) {
      run.identified.reject(
        new ProviderFailure(failure ?? transportFailure(`${LABEL} stopped before the turn started`)),
      );
      return;
    }
    this.flush(run);
    this.hooks.emit({ type: "turn.ended", nativeTurnId: run.nativeTurnId, status, ...(failure ? { failure } : {}) });
  }

  /** PROTOCOL: dsh shrinks long events and may drop their fields, so every field here is optional. */
  private record(run: Run, event: Rec): void {
    if (run.ended) return;
    switch (event.type) {
      case "session":
        this.identify(run, str(event.sessionId));
        break;
      case "thinking":
        this.flush(run);
        break;
      case "text":
        this.text(run, str(event.text), event.truncated === true);
        break;
      case "tool_call":
        this.toolCall(run, event);
        break;
      case "tool_result":
        this.toolResult(run, event);
        break;
      case "final":
        this.final(run, event);
        break;
      case "error":
        // A terminated dsh reports an error about its own shutdown; its exit then ends the turn as interrupted.
        if (!run.interrupting) this.end(run, "failed", classifyDshError({ message: str(event.message) }));
        this.expectExit(run, this.timings.exitMs);
        break;
      default:
        break;
    }
  }

  private identify(run: Run, sessionId: string | undefined): void {
    if (!sessionId || run.started) return;
    run.started = true;
    if (this.sessionId !== sessionId) this.hooks.emit({ type: "session.identified", nativeSessionId: sessionId });
    this.sessionId = sessionId;
    run.identified.resolve();
  }

  private say(run: Run, text: string): void {
    run.spoke = true;
    this.hooks.emit({ type: "message", nativeTurnId: run.nativeTurnId, text });
  }

  private flush(run: Run): void {
    const text = run.cut;
    delete run.cut;
    if (text !== undefined) this.say(run, `${text}\n[dsh cut this message short]`);
  }

  private text(run: Run, text: string | undefined, truncated: boolean): void {
    this.flush(run);
    if (!text) return;
    if (truncated) run.cut = text;
    else this.say(run, text);
  }

  private toolCall(run: Run, event: Rec): void {
    this.flush(run);
    const [id, name, input] = [str(event.callId), str(event.tool), asRecord(event.input)];
    if (!id || !name) return;
    const meta = namedToolMeta(name);
    const command = meta.kind === "run" ? str(input?.command) : undefined;
    const safe = command === undefined ? undefined : summarizeSafeCommand(command);
    const paths = collectSafePaths([input?.file_path, input?.path]);
    const title = safe?.summary ?? name;
    run.calls.set(id, { title, command });
    const details = { ...meta, ...safe, ...(paths.length ? { paths } : {}) };
    this.hooks.emit({ type: "tool", nativeTurnId: run.nativeTurnId, id, status: "started", title, ...details });
  }

  private toolResult(run: Run, event: Rec): void {
    const id = str(event.callId);
    const call = id === undefined ? undefined : run.calls.get(id);
    if (!id || !call) return;
    run.calls.delete(id);
    const { title, command } = call;
    const code = command === undefined ? undefined : EXIT_CODE.exec(str(event.result) ?? "")?.[1];
    const exitCode = code === undefined ? undefined : safeInt(Number(code));
    const noMatches = exitCode === 1 && command !== undefined && isNoMatchSearchCommand(command);
    const status = event.status === "error" || (exitCode && !noMatches) ? "failed" : "completed";
    const details = { ...(exitCode === undefined ? {} : { exitCode }), ...(noMatches ? { noMatches } : {}) };
    this.hooks.emit({ type: "tool", nativeTurnId: run.nativeTurnId, id, status, title, ...details });
  }

  private final(run: Run, event: Rec): void {
    const text = str(event.text) ?? "";
    // PROTOCOL: `final` repeats the last message in full, so it only speaks when that message came cut or not at all.
    if (run.cut !== undefined ? text.startsWith(run.cut) : text && !run.spoke) {
      delete run.cut;
      this.say(run, text);
    }
    this.expectExit(run, this.timings.exitMs);
    const reason = asRecord(event.reason);
    const error = asRecord(reason?.error);
    const kind = str(reason?.kind) ?? "no reason given";
    if (kind === "completed") this.end(run, "completed");
    else if (run.interrupting || kind === "aborted" || kind === "interrupted") this.end(run, "interrupted");
    else {
      const message = str(error?.message) ?? `${LABEL} ended the turn without finishing it (${kind})`;
      const code = str(error?.code) ?? kind;
      this.end(run, "failed", classifyDshError({ message, code, status: safeInt(error?.status) }));
    }
  }
}

/** The reason dsh gave on stderr, which a stack trace may surround, else the last line. */
function complaint(stderr: string): string {
  const reason = /^(?:\w*Error: )?dsh: (.+)$/m.exec(stderr)?.[1] ?? stderr.trim().split("\n").at(-1) ?? "";
  return reason.trim().slice(0, 300);
}
