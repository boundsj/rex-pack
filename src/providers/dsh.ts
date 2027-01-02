// DeepSeek Harness headless mode: one `dsh --profile headless --json` process per turn, JSON events on stdout.

import { randomUUID } from "node:crypto";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { HostSpec } from "../protocol/host.ts";
import { type Failure, type ProviderSession, type SessionHooks, transportFailure } from "../protocol/session.ts";
import { sanitizeText } from "../secrets.ts";
import { canonicalPath, inside } from "../sys/fs.ts";
import { descendants, type GroupIdentity, gitRepoRoot, killProcesses, runSupervised, within } from "../sys/process.ts";
import { classifyDsh, classifyDshError, ProviderFailure } from "./errors.ts";
import { JsonlProcess, STDERR_TAIL } from "./jsonl-process.ts";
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
  /** How long dsh may take to clean up after SIGTERM: a little over the 3s it gives its own commands. */
  stopMs?: number;
  /** INVARIANT: how long each of three forced steps may then take; with stopMs they fit the host's 5s deadline. */
  killMs?: number;
}

type Rec = Record<string, unknown>;
type Call = { title: string; command: string | undefined };
/** One turn and the process that runs it. The process outlives the turn while dsh shuts down. */
type Run = {
  nativeTurnId: string;
  proc: JsonlProcess;
  overlay: string | undefined;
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

const succeeds = (work: Promise<unknown>) =>
  work.then(
    () => true,
    () => false,
  );
const unavailable = (message: string) =>
  new ProviderFailure({ class: "model_unavailable", message, code: null, retryable: false });

export class DshSession implements ProviderSession {
  readonly capabilities = { approvals: false, questions: false, interrupt: true, modelList: "none" } as const;
  private readonly spec: HostSpec;
  private readonly hooks: SessionHooks;
  private readonly timings: Required<DshTimings>;
  private readonly temp = canonicalPath(tmpdir());
  private readonly closing = new AbortController();
  private opened = false;
  private sessionId: string | undefined;
  private run: Run | undefined;

  constructor(spec: HostSpec, hooks: SessionHooks, timings: DshTimings = {}) {
    this.spec = spec;
    this.hooks = hooks;
    this.timings = { probeMs: 20_000, startMs: 60_000, exitMs: 10_000, stopMs: 3_250, killMs: 300, ...timings };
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
    const over = last?.gone.promise.then(() => last.stopping);
    if (over) await this.bounded(over, waitMs, `The previous ${LABEL} process did not exit`);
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
    if (!this.run) return;
    this.run.interrupting = true;
    await this.stop(this.run);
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

  // SAFETY: a project's .env fills what is unset, and dsh's sandbox grants TMPDIR, so dsh gets the one the host checked.
  private env(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...childEnv(), TMPDIR: this.temp };
    const home = this.spec.configDirEnv;
    if (home === null) delete env.DSH_HOME;
    else env.DSH_HOME = home && this.protectedHome(home);
    return env;
  }

  // SAFETY: dsh runs code from DSH_HOME outside its sandbox, so the worker must not be able to write there. A link may
  // change between turns, so each process is checked and gets the resolved path.
  private protectedHome(home: string): string {
    const real = canonicalPath(home);
    const workdir = canonicalPath(this.spec.workdir);
    const checkout = gitRepoRoot(workdir)?.checkout ?? workdir;
    const roots = [workdir, checkout, canonicalPath(this.spec.jobDir), canonicalPath("/tmp"), this.temp];
    const root = roots.find((path) => inside(path, real));
    if (isAbsolute(home) && root === undefined) return real;
    const why = isAbsolute(home) ? `is inside ${root}, which the worker may write to` : "is not an absolute path";
    const message = `DSH_HOME (${home}) ${why}. dsh runs code from that folder, so move it elsewhere or unset DSH_HOME, then launch again.`;
    throw new ProviderFailure({ class: "provider", message, code: "dsh_home_writable", retryable: false });
  }

  /** PROTOCOL: shows only that dsh starts here and its help names these flags. `--patch` is in the launcher's help. */
  private async probe(): Promise<void> {
    await this.requireFlags(HEADLESS, REQUIRED_FLAGS);
    if (this.spec.model !== null) await this.requireFlags([], ["--patch"]);
  }

  private async requireFlags(app: readonly string[], flags: readonly string[]): Promise<void> {
    const options = { cwd: this.spec.workdir, env: this.env(), timeoutMs: this.timings.probeMs, output: PROBE_OUTPUT };
    const args = [...app, "--help"];
    const help = await runSupervised(this.spec.command, args, { ...options, signal: this.closing.signal });
    if (!this.isUsable()) throw new ProviderFailure(transportFailure(`${LABEL} closed`));
    if (help.code === 127) throw new ProviderFailure(classifyDsh({ code: "ENOENT" }));
    const listed = new Set(help.stdout.match(/--[a-z][a-z-]*/g));
    const missing = flags.filter((flag) => !listed.has(flag));
    if (help.code === 0 && !missing.length) return;
    const why = help.timedOut ? "timed out" : help.code === 0 ? `lacks ${missing.join(", ")}` : complaint(help.stderr);
    const message = `Could not use dsh's headless mode: ${why || "no reason given"}. Run \`dsh ${args.join(" ")}\` in the worker's folder to check it, and update DeepSeek Harness if it is old.`;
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

  // SAFETY: overlays can run code in dsh outside its sandbox, so each turn creates its own in the host's private
  // folder, which the worker can't write. "wx" never writes through an existing file or link. JSON is valid YAML.
  private writeOverlay(): string | undefined {
    const config = this.modelConfig();
    if (!config) return undefined;
    const overlay = join(this.spec.hostDir, `dsh-model-${randomUUID()}.yml`);
    writeFileSync(overlay, JSON.stringify([{ id: "agent-default-model", config }]), { flag: "wx", mode: 0o600 });
    return overlay;
  }

  private args(overlay: string | undefined): string[] {
    return [
      ...HEADLESS,
      ...(overlay === undefined ? [] : ["--patch", overlay]),
      "--json",
      // SAFETY: both are explicit so that neither a DSH_* variable nor a saved profile can widen them.
      ...["--permission-mode", "workspace-write", "--approval-policy", "never"],
      ...["--add-dir", realpathSync(this.spec.jobDir)],
      ...(this.sessionId === undefined ? [] : ["--session-id", this.sessionId]),
      "-",
    ];
  }

  private spawn(nativeTurnId: string): Run {
    const env = this.env(); // First, so that a refusal leaves no overlay behind.
    const overlay = this.writeOverlay();
    const proc = new JsonlProcess({
      label: LABEL,
      command: this.spec.command,
      args: this.args(overlay),
      cwd: this.spec.workdir,
      env,
      reapMs: this.timings.killMs,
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
        this.exited(run, [status, complaint(wholeLines(event.stderrTail))].filter(Boolean).join(": "));
      },
    });
    const [identified, gone] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const state = { started: false, ended: false, interrupting: false, spoke: false };
    const run: Run = { nativeTurnId, proc, overlay, identified, gone, calls: new Map(), ...state };
    this.run = run;
    return run;
  }

  private stop(run: Run): Promise<void> {
    run.stopping ??= this.shutDown(run);
    return run.stopping;
  }

  // SAFETY: each command has a process group of its own. SIGTERM lets dsh stop them; the second one, from close(),
  // makes it kill them and exit at once; SIGKILL is last. Commands seen below a live dsh are then checked and killed.
  private async shutDown({ proc, gone }: Run): Promise<void> {
    const deadline = Date.now() + this.timings.stopMs + this.timings.killMs * 3;
    const left = (cap: number) => Math.max(0, Math.min(cap, deadline - Date.now()));
    const before = commandsOf(proc);
    proc.child.kill("SIGTERM");
    const clean = await succeeds(within(() => gone.promise, left(this.timings.stopMs), "still running"));
    const late = clean ? [] : commandsOf(proc);
    const closed =
      clean || (await succeeds(within(() => proc.close(), left(this.timings.killMs * 2), "close timed out")));
    const stopped = await killProcesses([...(before ?? []), ...(late ?? [])], left(this.timings.killMs));
    if (closed && stopped && before !== null && late !== null) return;
    this.hooks.emit({ type: "notice", text: `Could not confirm that ${LABEL} and every command it ran have stopped` });
    // The host saves this, so stop and cleanup report that the worker may still be running.
    this.hooks.emit({ type: "spawn.unverified" });
  }

  private expectExit(run: Run, ms: number): void {
    clearTimeout(run.exitTimer);
    run.exitTimer = setTimeout(() => this.discard(run), ms).unref();
  }

  private discard(run: Run): void {
    void this.stop(run);
  }

  private exited(run: Run, detail: string): void {
    clearTimeout(run.exitTimer);
    run.gone.resolve();
    if (run.overlay !== undefined) rmSync(run.overlay, { force: true });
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
        if (!run.interrupting) this.end(run, "failed", reported(event));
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
      const message = `${LABEL} ended the turn without finishing it (${kind})`;
      this.end(run, "failed", reported(error, { message, code: kind }));
    }
  }
}

function reported(error: Rec | undefined, fallback: { message?: string; code?: string } = {}): Failure {
  const [message, code] = [str(error?.message) ?? fallback.message, str(error?.code) ?? fallback.code];
  return classifyDshError({ message, code, status: safeInt(error?.status) });
}

function commandsOf({ child }: JsonlProcess): GroupIdentity[] | null {
  // SAFETY: until Node has seen the child exit, its PID can't belong to another process.
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return [];
  try {
    return descendants(child.pid);
  } catch {
    return null;
  }
}

/** SAFETY: a full tail may start inside a secret, where no pattern would recognise it, so its first line goes. */
function wholeLines(tail: string): string {
  return tail.length < STDERR_TAIL ? tail : tail.slice(tail.indexOf("\n") + 1 || tail.length);
}

/** The reason dsh gave on stderr, which a stack trace may surround, else the last line. */
function complaint(raw: string): string {
  // SAFETY: redacted before it is cut, or a cut could leave half a secret that no longer looks like one.
  const stderr = sanitizeText(raw);
  const reason = /^(?:\w*Error: )?dsh: (.+)$/m.exec(stderr)?.[1] ?? stderr.trim().split("\n").at(-1) ?? "";
  return reason.trim().slice(0, 300);
}
