// Rex remote runner for `rex-pack update`: runs each command in a temporary `rex -S HOST new` session
// behind REMOTE_WRAPPER (host check, watchdog, framed output), then always cleans the session up.
import {
  BOUND_STOP_OUTCOMES,
  type BoundStopOutcome,
  boundRestartArgs,
  boundStartFrom,
  defaultSleep,
  firstLine,
  parseStatus,
  READ_STOP_RESULT_SCRIPT,
  type RestartDeps,
  type RestartOptions,
  type RexRestartResult,
  STATUS_ARGS,
} from "./rex-restart.ts";
import { BaseRunner, type Command, parseSessions } from "./runners.ts";
import {
  extractFramedJson,
  extractFramedText,
  NONINTERACTIVE_ENV,
  newNonce,
  probeArgs,
  REMOTE_WRAPPER,
  UPDATE_SESSION_PREFIX,
} from "./scripts.ts";
import {
  type ExecOpts,
  type ExecResult,
  type HostInventory,
  type RexExec,
  redactSecrets,
  rexReleaseManifestUrl,
  type TargetSpec,
} from "./types.ts";

export interface RexRemoteRunnerOptions {
  rex: RexExec;
  selector: string;
  hostLabel?: string;
  expectedHostId?: string | null;
  probeTimeoutMs?: number;
  cleanupBudgetMs?: number;
  manifestUrl?: (channel: string) => string;
  nonce?: () => string;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  restart?: Partial<RestartDeps>;
  idleStopDelaySecs?: number;
}

function envArgv(env: Record<string, string | null>, file: string, args: string[]): string[] {
  const unset = Object.entries(env).flatMap(([k, v]) => (v === null ? ["-u", k] : []));
  const set = Object.entries(env).flatMap(([k, v]) => (v === null ? [] : [`${k}=${v}`]));
  return ["env", ...unset, ...set, "/bin/sh", "-c", 'exec "$0" "$@"', file, ...args];
}

export class RexRemoteRunner extends BaseRunner {
  protected readonly hostLabel: string;
  protected readonly manifestUrl: (channel: string) => string;
  readonly registeredNonces = new Set<string>();
  private readonly unresolved = new Map<string, string>();
  private readonly expectedHostId: string | null;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly delaySecs: number;

  private readonly opts: RexRemoteRunnerOptions;

  constructor(opts: RexRemoteRunnerOptions) {
    super();
    this.opts = opts;
    this.hostLabel = opts.hostLabel ?? opts.selector;
    this.expectedHostId = opts.expectedHostId || null;
    this.manifestUrl = opts.manifestUrl ?? rexReleaseManifestUrl;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
    this.delaySecs = Math.max(0, Math.floor(opts.idleStopDelaySecs ?? 2));
  }

  unresolvedCleanupWarnings(): string[] {
    return [...this.unresolved.values()];
  }

  protected rex(args: string[], opts: ExecOpts): Promise<ExecResult> {
    return this.opts.rex.runRex(["-S", this.opts.selector, ...args], opts);
  }

  protected spawnOnHost(cmd: Command, opts: ExecOpts): Promise<ExecResult> {
    return this.runRemote(envArgv({ ...NONINTERACTIVE_ENV, ...cmd.env }, cmd.file, cmd.args), cmd.cwd, opts);
  }

  async probeHost(targets: TargetSpec[], signal?: AbortSignal): Promise<HostInventory> {
    const nonce = newNonce();
    const r = await this.runRemote(probeArgs(nonce, "d", targets), null, {
      timeoutMs: this.opts.probeTimeoutMs ?? 120_000,
      signal,
    });
    return this.decodeProbe(r, nonce, targets, { ownSessions: 1 });
  }

  override async restartRexServer(opts: RestartOptions): Promise<RexRestartResult> {
    const started = this.now();
    const left = (): number => opts.timeoutMs - (this.now() - started);
    const fail = (note: string): RexRestartResult => ({ status: "failed", note, instanceId: null, rexVersion: null });
    const pinned = this.expectedHostId;
    if (left() <= 0) return fail("timed out before the restart; nothing was stopped");
    if (pinned !== null) {
      if (opts.expectedHostId !== null && opts.expectedHostId !== pinned) {
        return fail("the restart was asked for a different Rex host than this runner verified; nothing was stopped");
      }
      const s = await this.queryRexStatus(opts.signal, left());
      if (s?.hostId == null) return fail("could not confirm the Rex host ID before restarting; nothing was stopped");
      if (s.hostId !== pinned) return fail("a different Rex host answered (host ID changed); nothing was stopped");
    }
    return super.restartRexServer({
      ...opts,
      expectedHostId: pinned ?? opts.expectedHostId,
      timeoutMs: Math.max(1, left()),
    });
  }

  protected restartDeps(): RestartDeps {
    return {
      rex: (args, o) => this.rex(args, o),
      exec: (action, o) => this.execAction(action, o),
      boundRestart: async (req) => {
        const token = newNonce();
        const r = await this.execAction(boundRestartArgs(req.mode, req, token, this.delaySecs), req);
        const note = r.transportError ?? (firstLine(r.stderr) || null);
        return { status: boundStartFrom(req.mode, r), note: note === null ? null : redactSecrets(note), token };
      },
      readBoundStopResult: async (token, o) => {
        const r = await this.execAction(
          { kind: "argv", file: "/bin/sh", args: ["-c", READ_STOP_RESULT_SCRIPT, "rex-pack-stop-result", token] },
          o,
        );
        const word = r.exitCode === 0 && !r.transportError ? r.stdout.trim().split(/\s+/)[0] : "";
        return BOUND_STOP_OUTCOMES.find((o) => o === word) ?? (null as BoundStopOutcome | null);
      },
      boundStopQuietMs: (this.delaySecs + 2) * 1000,
      ...this.opts.restart,
    };
  }

  async runRemote(argv: string[], cwd: string | null, opts: ExecOpts): Promise<ExecResult> {
    const started = this.now();
    const deadline = started + opts.timeoutMs;
    const nonce = (this.opts.nonce ?? newNonce)();
    const label = `${UPDATE_SESSION_PREFIX}${nonce}`;
    const base = (extra: Partial<ExecResult>): ExecResult => ({
      ...{
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: false,
        durationMs: this.now() - started,
        ...extra,
      },
    });
    if (opts.signal?.aborted) return base({ aborted: true });
    this.registeredNonces.add(nonce);
    const created: { sessionId: string; blockId: string }[] = [];
    let result: ExecResult;
    try {
      result = await this.runInSession(argv, cwd, nonce, label, deadline, opts, created, base);
    } catch (error) {
      result = base({ transportError: redactSecrets(String(error)) });
    }
    const warning = await this.cleanup(nonce, label, created[0] ?? null);
    return { ...result, durationMs: this.now() - started, ...(warning === null ? {} : { cleanupWarning: warning }) };
  }

  private async runInSession(
    argv: string[],
    cwd: string | null,
    nonce: string,
    label: string,
    deadline: number,
    opts: ExecOpts,
    created: { sessionId: string; blockId: string }[],
    base: (extra: Partial<ExecResult>) => ExecResult,
  ): Promise<ExecResult> {
    const remaining = (): number => Math.max(1, deadline - this.now());
    const secs = String(Math.max(1, Math.ceil(opts.timeoutMs / 1000)));
    const wrapper = [
      "/bin/sh",
      "-c",
      REMOTE_WRAPPER,
      "rex-pack-update",
      nonce,
      secs,
      cwd ?? "",
      this.expectedHostId ?? "",
    ];
    const made = await this.rex(["new", label, "--keep-open", "--json", "--", ...wrapper, ...argv], {
      timeoutMs: remaining(),
      signal: opts.signal,
    });
    const reply = made.exitCode === 0 ? (JSON.parse(made.stdout || "null") as Record<string, unknown> | null) : null;
    const sessionId = reply?.session_id;
    const blockId = (reply?.initial_windows as Array<{ block_ids?: string[] }> | undefined)?.[0]?.block_ids?.[0];
    if (typeof sessionId !== "string" || typeof blockId !== "string") {
      if (made.aborted) return base({ aborted: true });
      if (made.timedOut || deadline <= this.now())
        return base({ timedOut: true, transportError: "rex new did not answer in time" });
      return base({
        transportError: `rex new failed: ${firstLine(made.stderr || made.stdout) || "no session in reply"}`,
      });
    }
    created.push({ sessionId, blockId });
    const reserve = Math.min(5000, Math.floor(opts.timeoutMs / 4));
    const waitMs = Math.max(1000, remaining() - reserve);
    const waitArgs = ["wait", "-s", sessionId, "--for", `${Math.ceil(waitMs / 1000)}s`, "--json", blockId];
    const waited = await this.rex(waitArgs, { timeoutMs: Math.min(remaining(), waitMs + 2000), signal: opts.signal });
    if (waited.aborted) return base({ aborted: true });
    const exitLine = waited.stdout
      .split(/\r?\n/)
      .reverse()
      .find((l) => /"exit_code"\s*:\s*-?\d/.test(l));
    const waitExit = exitLine ? Number(/"exit_code"\s*:\s*(-?\d+)/.exec(exitLine)?.[1]) : null;
    if (waitExit === null) {
      const text = `${waited.stderr}\n${waited.stdout}`;
      if (waited.timedOut || /timed out|deadline exceeded/i.test(text) || remaining() <= reserve)
        return base({ timedOut: true });
      return base({ transportError: `rex wait failed: ${firstLine(text) || "no exit status"}` });
    }
    const captured = await this.rex(["capture", "-s", sessionId, "-b", blockId], {
      timeoutMs: remaining(),
      signal: opts.signal,
    });
    if (captured.aborted) return base({ aborted: true, exitCode: waitExit });
    const meta = extractFramedJson(captured.stdout, `${nonce}x`) as {
      exitCode?: number;
      timedOut?: boolean;
      hostCheck?: string;
    } | null;
    const stdout = extractFramedText(captured.stdout, `${nonce}o`);
    const stderr = extractFramedText(captured.stdout, `${nonce}e`);
    const timedOut = meta?.timedOut === true;
    const io = { stdout: stdout ?? "", stderr: stderr ?? "" };
    if (meta?.hostCheck !== undefined && meta.hostCheck !== "ok") {
      const why =
        meta.hostCheck === "mismatch" ? "a different Rex host answered" : "the host did not report its Rex host ID";
      return base({
        ...io,
        transportError: `host identity check failed on ${this.hostLabel}: ${why}; nothing was run`,
      });
    }
    if (captured.exitCode !== 0 || meta === null || stdout === null || stderr === null) {
      const transportError =
        captured.exitCode !== 0
          ? `rex capture failed: ${firstLine(captured.stderr) || "no output"}`
          : "the command's output frame was missing or damaged";
      return base({ ...io, exitCode: timedOut ? null : waitExit, timedOut, transportError });
    }
    return base({
      ...io,
      exitCode: timedOut ? null : typeof meta.exitCode === "number" ? meta.exitCode : waitExit,
      timedOut,
    });
  }

  private async cleanup(nonce: string, label: string, created: { sessionId: string } | null): Promise<string | null> {
    const budget = this.opts.cleanupBudgetMs ?? 5_000;
    const deadline = this.now() + budget;
    const signal = AbortSignal.timeout(budget);
    const left = (): number => Math.max(1, deadline - this.now());
    const listed = async (): Promise<Array<{ id: string; label: string }> | null> => {
      if (this.expectedHostId !== null) {
        const st = await this.rex(STATUS_ARGS, { timeoutMs: left(), signal });
        if (st.exitCode !== 0 || parseStatus(st.stdout)?.hostId !== this.expectedHostId) return null;
      }
      const r = await this.rex(["ls", "--json"], { timeoutMs: left(), signal });
      return r.exitCode === 0 && !r.transportError ? parseSessions(r.stdout) : null;
    };
    let ids = created ? [created.sessionId] : null;
    while (!created) {
      const sessions = await listed();
      ids = sessions?.filter((s) => s.label === label).map((s) => s.id) ?? null;
      if (ids?.length || deadline - this.now() <= 300) break;
      await this.sleep(Math.min(250, deadline - this.now() - 300), signal);
    }
    const problems: string[] = [];
    if (ids === null)
      problems.push(
        `could not confirm cleanup on ${this.hostLabel}: rex new gave no clear answer and no verified listing showed whether ${label} exists`,
      );
    for (const id of ids ?? []) {
      const k = await this.rex(["kill", id], { timeoutMs: left(), signal });
      if (k.exitCode === 0) continue;
      const after = await listed();
      if (after !== null && !after.some((s) => s.id === id || s.label === label)) continue;
      const why =
        firstLine(k.stderr || k.stdout) || (k.timedOut || k.aborted ? "no reply" : `exit ${k.exitCode ?? "unknown"}`);
      problems.push(`could not confirm cleanup of Rex session ${label} (${id}) on ${this.hostLabel}: ${why}`);
    }
    if (problems.length === 0) {
      this.registeredNonces.delete(nonce);
      return null;
    }
    const safe = redactSecrets(problems.join("; "));
    this.unresolved.set(nonce, `${safe} (the temporary session ${label} may still be open on ${this.hostLabel})`);
    return safe;
  }
}
