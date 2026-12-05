// The Rex calls rex-pack makes, all through the documented `rex` CLI. Kept behind one interface so
// tests can stand in a fake Rex, and so a structured transport can replace panes later.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { z } from "zod";

export const StatusRecord = z.looseObject({
  id: z.string().optional(),
  state: z.string().optional(),
  kind: z.string().optional(),
  app: z.string().optional(),
  effective_app: z.string().optional(),
  msg: z.string().optional(),
  updated_at: z.string().optional(),
});
export type StatusRecord = z.infer<typeof StatusRecord>;

export interface OpenPane {
  dir: string;
  label: string;
  command: string;
  args: string[];
  /** Block to split next to. */
  anchor: string;
  split?: "right" | "below";
  /**
   * The Rex session the job last ran in (`session:<id>`), when resuming it. A session-aware Rex
   * opens the pane there if that session is still open and no explicit target was named.
   */
  session?: string;
}

/**
 * Bounds for a read-only Rex query. When `signal` aborts or `timeoutMs` passes, the `rex` child is
 * killed and reaped before the call settles (as "could not answer").
 */
export interface RexCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface Rex {
  open(o: OpenPane): Promise<string>;
  /** The pane's root status record (what its program last reported), or null if none. */
  status(block: string): Promise<StatusRecord | null>;
  /** Whether the pane has a running program, or null if the process query failed. */
  alive(block: string, opts?: RexCallOptions): Promise<boolean | null>;
  /** Screen and scrollback as text, soft wraps joined. With `opts`, a cancelled capture's child is killed and reaped. */
  screen(block: string, opts?: RexCallOptions): Promise<string>;
  type(block: string, text: string): Promise<void>;
  key(block: string, key: string): Promise<void>;
  close(block: string): Promise<void>;
  exists(block: string, opts?: RexCallOptions): Promise<boolean>;
  /** Whether Rex lists the block, says it is gone, or could not answer. Prune needs the difference. */
  lookup?(block: string, opts?: RexCallOptions): Promise<PaneLookup>;
  /** Resolve on the next status or exit event for block, or after ms, whichever is first. */
  changed(block: string, ms: number): Promise<void>;
  /** Confirm Rex Server answers without needing a real parent block (HTTP prune). */
  reachable?(): Promise<boolean>;
  /** The Rex session this instance opens panes in, once known (HTTP mode). */
  sessionId?(): string | null;
}

/** Where `rex` runs from and with what environment. Defaults: `rex` on PATH, this process's env. */
export interface RexProcessOptions {
  env?: NodeJS.ProcessEnv;
  rexBin?: string;
}

type RunOptions = RexCallOptions & RexProcessOptions;

/**
 * The environment without REX_SESSION and REX_BLOCK, so `rex` resolves full block IDs across every
 * session and session-level calls name their session explicitly (HTTP mode).
 */
export function sanitizedRexEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const next = { ...env };
  delete next.REX_SESSION;
  delete next.REX_BLOCK;
  return next;
}

export type PaneLookup = "open" | "gone" | "unknown";

/**
 * Whether Rex lists the pane, says it is gone, or could not answer. Only "gone" proves the pane
 * closed; a Rex without a three-way lookup, or one that fails, gives "unknown".
 */
export async function paneState(rex: Rex, block: string, opts?: RexCallOptions): Promise<PaneLookup> {
  try {
    // Without a three-way lookup, "not listed" can't be told apart from "Rex failed".
    if (!rex.lookup) return (await (opts ? rex.exists(block, opts) : rex.exists(block))) ? "open" : "unknown";
    return await (opts ? rex.lookup(block, opts) : rex.lookup(block));
  } catch {
    return "unknown";
  }
}

/** Node timers overflow past 2^31-1 ms: longer waits are armed in steps. */
const MAX_TIMER_MS = 0x7fffffff;
/** How long a read that lost its race may take to settle once cancelled (a killed `rex` child to be reaped). */
const SETTLE_MS = 100;

/**
 * Run a read bounded by `deadline` and `signal`: `{ value }` when it answers first, null when they
 * end it first (or already had). A read that loses is cancelled through the signal it was given and
 * gets a moment to settle, so a cancelled `rex` child is reaped before this returns. A late
 * rejection is never an unhandled rejection.
 */
export async function raceRead<T>(
  start: (signal: AbortSignal) => Promise<T>, { deadline, signal }: { deadline?: number; signal?: AbortSignal },
): Promise<{ value: T } | null> {
  if (signal?.aborted || (deadline !== undefined && Date.now() >= deadline)) return null;
  const cancel = new AbortController();
  const work = Promise.resolve().then(() => start(cancel.signal)).then((value) => ({ value }));
  work.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const stop = new Promise<null>((resolve) => {
    if (deadline !== undefined) {
      const arm = (): void => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) resolve(null);
        else timer = setTimeout(arm, Math.min(remaining, MAX_TIMER_MS));
      };
      arm();
    }
    onAbort = () => resolve(null);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) resolve(null);
  });
  try {
    const won = await Promise.race([work, stop]);
    if (won !== null) return won;
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
  cancel.abort();
  let settle: NodeJS.Timeout | undefined;
  await Promise.race([
    work.then(() => undefined, () => undefined),
    new Promise<void>((resolve) => { settle = setTimeout(resolve, SETTLE_MS); }),
  ]);
  clearTimeout(settle);
  return null;
}

/**
 * Run `rex`. With a signal or timeout, a cancelled child is killed (SIGKILL) and reported as a
 * failed run, and the call settles only once the child has exited, so no `rex` process outlives it.
 */
function run(args: string[], input?: string, opts: RunOptions = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let result: { code: number; stdout: string; stderr: string } | null = null;
    let exited = false;
    const finish = (): void => {
      if (result && (exited || child.pid === undefined)) resolve(result);
    };
    const child = execFile(opts.rexBin ?? "rex", args, {
      maxBuffer: 64 * 1024 * 1024, killSignal: "SIGKILL",
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.timeoutMs !== undefined ? { timeout: Math.max(1, Math.min(opts.timeoutMs, MAX_TIMER_MS)) } : {}),
    }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      result = { code, stdout: stdout.toString(), stderr: stderr.toString() };
      finish();
    });
    child.once("exit", () => {
      exited = true;
      finish();
    });
    if (input !== undefined) child.stdin?.end(input);
  });
}

async function ok(args: string[], input?: string, opts?: RunOptions): Promise<string> {
  const r = await run(args, input, opts);
  if (r.code !== 0) throw new Error(`rex ${args[0]} failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  return r.stdout;
}

/** The pane's root record: no id, an app set, newest first. */
export function rootRecord(records: StatusRecord[]): StatusRecord | null {
  const roots = records.filter((r) => !r.id && (r.app || r.effective_app));
  roots.sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
  return roots[0] ?? null;
}

/**
 * A malformed Rex JSON reply. Its message is the parser's own, as the CLI has always printed it;
 * `safeMessage` names the reply without quoting it (the parser quotes the input it rejects), for
 * MCP results and saved job details.
 */
export class MalformedReplyError extends SyntaxError {
  readonly safeMessage: string;
  constructor(cause: unknown, what: string) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "SyntaxError";
    this.safeMessage = `Rex returned malformed ${what} JSON`;
  }
}

/** The safe form an error carries for saved details and MCP results (`safeMessage`), if any. */
export function safeMessageOf(error: unknown): string | undefined {
  const safe = error instanceof Error ? (error as Error & { safeMessage?: unknown }).safeMessage : undefined;
  return typeof safe === "string" ? safe : undefined;
}

/** An error's text for a saved detail or an MCP result: a malformed reply is named, never quoted. */
export function safeReplyText(error: unknown): string {
  const safe = safeMessageOf(error);
  if (safe !== undefined) return safe;
  return error instanceof Error ? error.message : String(error);
}

function parseReply(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new MalformedReplyError(error, what);
  }
}

/**
 * The real Rex, scoped to the session that holds `session` (a session or block ID). An empty
 * `session` scopes `rex events` to the watched block's own session. `proc` picks the `rex` binary
 * and its environment (default: `rex` on PATH with this process's env).
 */
export function cliRex(session: string, proc: RexProcessOptions = {}): Rex {
  const with_ = (opts?: RexCallOptions): RunOptions => ({ ...proc, ...opts });
  return {
    async open(o) {
      const out = await ok([
        "split", "-b", o.anchor, "--split", o.split ?? "right", "--focus=false", "--json",
        "--label", o.label, "--cwd", o.dir, "--", o.command, ...o.args,
      ], undefined, with_());
      return firstBlockId(out, "split");
    },
    async status(block) {
      const r = await run(["block", "call", "-b", block, "program_status"], undefined, with_());
      if (r.code !== 0) return null;
      const parsed = z.object({ records: z.array(StatusRecord).default([]) }).safeParse(parseReply(r.stdout, "status"));
      return parsed.success ? rootRecord(parsed.data.records) : null;
    },
    async alive(block, opts) {
      const r = await run(["block", "call", "-b", block, "process"], undefined, with_(opts));
      if (r.code !== 0) return null;
      const p = parseReply(r.stdout, "process") as { last_exit?: unknown; child?: unknown } | null;
      if (p === null || typeof p !== "object") return null;
      return p.last_exit == null && p.child != null;
    },
    screen: (block, opts) => ok(["capture", "-b", block, "--trim", "--unwrap"], undefined, with_(opts)),
    // Through stdin, so text that starts with "-" is not read as an option.
    async type(block, text) {
      await ok(["send", "-b", block], text, with_());
    },
    async key(block, key) {
      await ok(["send-key", "-b", block, key], undefined, with_());
    },
    async close(block) {
      await run(["block", "close", block], undefined, with_());
    },
    async exists(block, opts) {
      return (await run(["block", "inspect", block], undefined, with_(opts))).code === 0;
    },
    async lookup(block, opts) {
      // rex exits 3 for a target it can't find; other failures (no server, 4, a cancelled read) prove nothing.
      const { code } = await run(["block", "inspect", block], undefined, with_(opts));
      return code === 0 ? "open" : code === 3 ? "gone" : "unknown";
    },
    changed(block, ms) {
      return new Promise((resolve) => {
        const child = spawn(proc.rexBin ?? "rex", ["events", "-s", session || block, "--json"], {
          stdio: ["ignore", "pipe", "ignore"], ...(proc.env ? { env: proc.env } : {}),
        });
        const done = () => {
          clearTimeout(timer);
          child.kill();
          resolve();
        };
        const timer = setTimeout(done, ms);
        let buf = "";
        child.stdout.on("data", (d: Buffer) => {
          buf += d.toString();
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (line.includes(block) && /program_status_(changed|removed)|child_exited|block_closed/.test(line)) done();
          }
        });
        child.on("error", () => {
          // Spawn failed (no rex on PATH): same floor as a quick non-zero exit.
          clearTimeout(timer);
          setTimeout(resolve, Math.min(ms, 500));
        });
        const started = Date.now();
        // A `rex events` that fails at once (Rex down) would make callers spin; wait out a short floor.
        child.on("exit", (code) => {
          clearTimeout(timer);
          const floor = Math.min(ms, 500) - (Date.now() - started);
          if (code !== 0 && floor > 0) setTimeout(resolve, floor);
          else resolve();
        });
      });
    },
  };
}

/** The first new block ID in a `rex split` / `rex run` JSON reply. */
function firstBlockId(out: string, what: string): string {
  const id = (parseReply(out, what) as { block_ids?: unknown } | null)?.block_ids;
  const first = Array.isArray(id) ? id[0] : undefined;
  if (typeof first !== "string" || !first) throw new Error(`rex ${what} returned no block ID`);
  return first;
}

/** What `rex block inspect` said about a block: listed, gone (exit 3), or no trustworthy answer. */
export type BlockVerification = "open" | "gone" | "unknown";

/** How one `rex block inspect` run ended. */
export interface VerifyBlockRun {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  error?: Error;
}

/**
 * Arguments for checking a block without side effects: `--autostart=false` keeps a stale REX_BLOCK
 * from starting a dormant Rex Server, and `--` keeps an option-shaped value from being read as a flag.
 */
export function buildVerifyBlockArgs(block: string): string[] {
  return ["block", "inspect", "--autostart=false", "--json", "--", block];
}

/** "open" only when Rex exits 0 and names this exact block; exit 3 is "gone"; anything else is "unknown". */
export function classifyVerifyBlockResult(block: string, res: VerifyBlockRun): BlockVerification {
  if (res.error || res.signal) return "unknown";
  if (res.status === 3) return "gone";
  if (res.status !== 0) return "unknown";
  try {
    const parsed = JSON.parse(res.stdout) as { block?: { block_id?: unknown } } | null;
    return parsed?.block?.block_id === block ? "open" : "unknown";
  } catch {
    return "unknown";
  }
}

/** Ask Rex whether `block` exists, never autostarting Rex. Resolves; never rejects. */
export function verifyBlock(block: string, opts: { rexBin?: string; timeoutMs?: number } = {}): Promise<BlockVerification> {
  return new Promise((done) => {
    const child = execFile(opts.rexBin ?? "rex", buildVerifyBlockArgs(block), {
      encoding: "utf8", timeout: opts.timeoutMs ?? 5_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
    }, (err, stdout) => {
      let res: VerifyBlockRun;
      if (!err) res = { status: 0, signal: null, stdout };
      else if (typeof err.code === "number") res = { status: err.code, signal: (err.signal as NodeJS.Signals | null | undefined) ?? null, stdout };
      else if (err.signal) res = { status: null, signal: err.signal as NodeJS.Signals, stdout };
      else res = { status: null, signal: null, stdout, error: err };
      done(classifyVerifyBlockResult(block, res));
    });
    child.stdin?.end();
  });
}

// ---- HTTP mode: on-demand Rex sessions ----

/** A Rex session a remote MCP session works in. */
export interface RexSessionInfo {
  sessionId: string;
  sessionLabel: string | null;
}

/** Per-MCP-session Rex state, mutated as panes open. */
export interface HttpRexSessionState {
  /** Attached via X-Rex-Block at initialize, if any. */
  attachedBlockId: string | null;
  /** The Rex session created on demand or attached, once known. */
  session: RexSessionInfo | null;
}

/** Bounds and process options for an HTTP-mode probe. Probes always run with a sanitized env. */
export interface RexProbeOptions extends RexProcessOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type BlockInspection = { status: "open"; blockId: string; sessionId: string | null } | { status: "gone" | "unknown" };
export type SessionInspection =
  | { status: "open"; sessionId: string; sessionLabel: string | null; focusedBlockId: string | null }
  | { status: "gone" | "unknown" };

const PROBE_TIMEOUT_MS = 5_000;

function probeOptions(opts: RexProbeOptions): RunOptions {
  return {
    env: sanitizedRexEnv(opts.env),
    timeoutMs: opts.timeoutMs ?? PROBE_TIMEOUT_MS,
    ...(opts.rexBin ? { rexBin: opts.rexBin } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  };
}

function parseOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Inspect a block across all sessions, never autostarting Rex. "open" only when Rex names this exact block. */
export async function inspectBlock(block: string, opts: RexProbeOptions = {}): Promise<BlockInspection> {
  const r = await run(buildVerifyBlockArgs(block), undefined, probeOptions(opts));
  const verdict = classifyVerifyBlockResult(block, { status: r.code, signal: null, stdout: r.stdout });
  if (verdict !== "open") return { status: verdict };
  const sid = (parseOrNull(r.stdout) as { session_id?: unknown } | null)?.session_id;
  return { status: "open", blockId: block, sessionId: typeof sid === "string" && sid ? sid : null };
}

/**
 * Inspect a session (by ID, label, or a block in it), never autostarting Rex. The focused block is
 * the active window's `focused_block_id`, or null when the session has no windows.
 */
export async function inspectSession(target: string, opts: RexProbeOptions = {}): Promise<SessionInspection> {
  const r = await run(["session", "inspect", "--autostart=false", "--json", "--", target], undefined, probeOptions(opts));
  if (r.code === 3) return { status: "gone" };
  if (r.code !== 0) return { status: "unknown" };
  const parsed = parseOrNull(r.stdout) as {
    session_id?: unknown; label?: unknown; active_window_id?: unknown;
    windows?: Array<{ window_id?: unknown; focused_block_id?: unknown }> | unknown;
  } | null;
  if (!parsed || typeof parsed !== "object" || typeof parsed.session_id !== "string" || !parsed.session_id) {
    return { status: "unknown" };
  }
  const windows = Array.isArray(parsed.windows) ? parsed.windows as Array<{ window_id?: unknown; focused_block_id?: unknown }> : [];
  const active = windows.find((w) => w && w.window_id === parsed.active_window_id);
  const focused = active?.focused_block_id;
  return {
    status: "open",
    sessionId: parsed.session_id,
    sessionLabel: typeof parsed.label === "string" && parsed.label ? parsed.label : null,
    focusedBlockId: typeof focused === "string" && focused ? focused : null,
  };
}

/** Whether Rex Server answers, never autostarting it. */
export async function checkRexReachable(opts: RexProbeOptions = {}): Promise<boolean> {
  const r = await run(["api", "call", "server.status", "--autostart=false"], undefined, probeOptions(opts));
  return r.code === 0;
}

export interface SessionRexOptions extends RexProcessOptions {
  /** This call's target session (the `session` tool argument). Default: `state.session`. */
  targetSession?: RexSessionInfo | null;
  /** The target was named by the caller: a missing session is an error, never recreated. */
  explicitSession?: boolean;
  /** Bound for the inspect probes `open` runs. */
  probeTimeoutMs?: number;
}

/**
 * A Rex for HTTP mode: every call runs without REX_SESSION/REX_BLOCK, and `open` creates the Rex
 * session on demand with the first worker pane, then adds panes to that session.
 */
export function sessionRex(state: HttpRexSessionState, opts: SessionRexOptions = {}): Rex {
  const env = sanitizedRexEnv(opts.env);
  const proc: RexProcessOptions = { env, ...(opts.rexBin ? { rexBin: opts.rexBin } : {}) };
  const probe: RexProbeOptions = { ...proc, ...(opts.probeTimeoutMs !== undefined ? { timeoutMs: opts.probeTimeoutMs } : {}) };
  const base = cliRex("", proc);
  const target = (): RexSessionInfo | null => opts.targetSession ?? state.session;
  const paneArgs = (o: OpenPane): string[] => [
    "--focus=false", "--json", "--label", o.label, "--cwd", o.dir, "--", o.command, ...o.args,
  ];

  async function create(o: OpenPane): Promise<string> {
    const label = `rex-pack-${randomBytes(3).toString("hex")}`;
    const payload = {
      label,
      initial_windows: [{
        layout: {
          block: {
            flavor: "com.superlogical.terminal.shell",
            label: o.label,
            options: { cwd: o.dir, command: [o.command, ...o.args] },
          },
        },
      }],
    };
    const out = await ok(["api", "call", "session.create", "-"], JSON.stringify(payload), proc);
    const reply = parseReply(out, "session.create") as {
      session_id?: unknown; label?: unknown; initial_windows?: Array<{ block_ids?: unknown }> | unknown;
    } | null;
    const sessionId = reply?.session_id;
    const windows = Array.isArray(reply?.initial_windows) ? reply.initial_windows as Array<{ block_ids?: unknown }> : [];
    const ids = windows[0]?.block_ids;
    const blockId = Array.isArray(ids) ? ids[0] : undefined;
    if (typeof sessionId !== "string" || !sessionId) throw new Error("rex session.create returned no session ID");
    if (typeof blockId !== "string" || !blockId) throw new Error("rex session.create returned no block ID");
    state.session = { sessionId, sessionLabel: typeof reply?.label === "string" && reply.label ? reply.label : label };
    return blockId;
  }

  /** Open in an existing session: next to its focused pane, or in a new window. null when Rex says the session is gone. */
  async function openIn(sid: string, o: OpenPane): Promise<string | null> {
    const info = await inspectSession(sid, probe);
    if (info.status === "gone") return null;
    if (info.status === "open" && info.focusedBlockId) {
      const r = await run(["split", "-s", sid, "-b", info.focusedBlockId, "--split", "right", ...paneArgs(o)], undefined, proc);
      if (r.code === 0) return firstBlockId(r.stdout, "split");
      // The focused pane closed in between: fall back to a new window in the session.
      if (r.code !== 3) throw new Error(`rex split failed: ${r.stderr.trim() || `exit ${r.code}`}`);
    }
    const r = await run(["run", "-s", sid, ...paneArgs(o)], undefined, proc);
    if (r.code === 3) return null;
    if (r.code !== 0) throw new Error(`rex run failed: ${r.stderr.trim() || `exit ${r.code}`}`);
    return firstBlockId(r.stdout, "run");
  }

  /** The session the last successful `open` put its pane in. */
  let lastOpenedSessionId: string | null = null;

  /** This call's session: the resumed job's recorded session when it is still open, else the target. */
  async function pick(o: OpenPane): Promise<string | undefined> {
    if (!opts.targetSession && o.session) {
      const recorded = await inspectSession(o.session, probe);
      if (recorded.status === "open") return recorded.sessionId;
    }
    return target()?.sessionId;
  }

  async function place(o: OpenPane): Promise<{ block: string; sid: string }> {
    const sid = await pick(o);
    // Case 1: split next to a sibling pane, but only one in this call's session.
    if (sid && o.anchor.startsWith("block:")) {
      const anchor = await inspectBlock(o.anchor, probe);
      if (anchor.status === "open" && anchor.sessionId === sid) {
        const block = firstBlockId(await ok([
          "split", "-s", sid, "-b", o.anchor, "--split", o.split ?? "right", ...paneArgs(o),
        ], undefined, proc), "split");
        return { block, sid };
      }
    }
    // Case 3: a session exists; add a pane to it.
    if (sid) {
      const block = await openIn(sid, o);
      if (block !== null) return { block, sid };
      // The resumed job's session closed in between: open as if there were no hint.
      if (o.session && sid !== target()?.sessionId) {
        const { session: _gone, ...rest } = o;
        return place(rest);
      }
      if (opts.explicitSession) throw new Error(`Rex session ${opts.targetSession?.sessionLabel ?? sid} was not found`);
      // The on-demand session was closed in Rex: start a fresh one.
      if (state.session?.sessionId === sid) state.session = null;
    }
    // Case 2: no session yet; create it with this worker as its first pane.
    const block = await create(o);
    return { block, sid: state.session!.sessionId };
  }

  return {
    ...base,
    async open(o) {
      const { block, sid } = await place(o);
      lastOpenedSessionId = sid;
      return block;
    },
    reachable: () => checkRexReachable(probe),
    sessionId: () => lastOpenedSessionId ?? target()?.sessionId ?? null,
  };
}
