// The Rex calls rex-pack makes, all through the documented `rex` CLI, behind one interface so tests can fake Rex.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import * as terminal from "./protocol/terminal.ts";
import {
  probeTerminal,
  type RexCallOptions,
  type RexProcessOptions,
  type RunOptions,
  type RunResult,
  rexVersions,
  run,
} from "./sys/rex-command.ts";

const optionalStrings = <K extends string>(...keys: K[]) =>
  Object.fromEntries(keys.map((key) => [key, z.string().optional()])) as Record<K, z.ZodOptional<z.ZodString>>;

export const StatusRecord = z.looseObject(
  optionalStrings("id", "state", "kind", "app", "effective_app", "msg", "updated_at"),
);
export type StatusRecord = z.infer<typeof StatusRecord>;

export interface OpenPane {
  dir: string;
  label: string;
  command: string;
  args: string[];
  anchor: string; // the block to split next to
  split?: "right" | "below";
  workerSession?: string | null; // recorded target on resume
  workerParent?: string | null;
  resume?: boolean;
  session?: string; // the Rex session (`session:<id>`) the job last ran in, preferred when resuming it
}

export interface Rex {
  open(o: OpenPane): Promise<string>;
  status(block: string, opts?: RexCallOptions & { strict?: boolean }): Promise<StatusRecord | null>; // the pane's root status record, or null if none
  alive(block: string, opts?: RexCallOptions): Promise<boolean | null>; // null if the process query failed
  /** Soft wraps joined. Defaults to active with history fallback. An explicit area must be honored. */
  screen(block: string, opts?: RexCallOptions & { area?: "active" | "scrollback" }): Promise<string>;
  /** Read-only capability check. Only null permits the legacy type/poll/Enter path. */
  prepareSubmit?(block: string, text: string): Promise<(() => Promise<void>) | null>;
  type(block: string, text: string): Promise<void>;
  key(block: string, key: string): Promise<void>;
  close(block: string): Promise<void>;
  exists(block: string, opts?: RexCallOptions): Promise<boolean>;
  lookup?(block: string, opts?: RexCallOptions): Promise<PaneLookup>;
  inspect?(block: string, opts?: RexCallOptions): Promise<BlockInspection>;
  changed(block: string, ms: number): Promise<void>; // the next status or exit event for block, or after ms
  reachable?(): Promise<boolean>;
  sessionId?(): string | null;
  workerTab?: boolean;
  workerParent?: string | null;
}

/** The env without REX_SESSION and REX_BLOCK, so `rex` resolves block IDs across every session. */
function sanitizedRexEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { REX_SESSION: _session, REX_BLOCK: _block, ...rest } = env;
  return rest;
}

export type PaneLookup = "open" | "gone" | "unknown";

/** Only "gone" proves the pane closed; a Rex without a three-way lookup, or one that fails, gives "unknown". */
export async function paneState(rex: Rex, block: string, opts?: RexCallOptions): Promise<PaneLookup> {
  try {
    if (!rex.lookup) return (await (opts ? rex.exists(block, opts) : rex.exists(block))) ? "open" : "unknown";
    return await (opts ? rex.lookup(block, opts) : rex.lookup(block));
  } catch {
    return "unknown";
  }
}

const MAX_TIMER_MS = 0x7fffffff;
const SETTLE_MS = 100;

// INVARIANT: `{ value }` when the read answers before `deadline`/`signal`, else null. A losing read is cancelled
// through its signal and gets SETTLE_MS to settle, so its `rex` child is reaped; a late rejection is swallowed.
export async function raceRead<T>(
  start: (signal: AbortSignal) => Promise<T>,
  { deadline, signal }: { deadline?: number; signal?: AbortSignal },
): Promise<{ value: T } | null> {
  if (signal?.aborted || (deadline !== undefined && Date.now() >= deadline)) return null;
  const cancel = new AbortController();
  const work = Promise.resolve(cancel.signal).then(start).then(box);
  work.catch(ignore);
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const stop = new Promise<null>((resolve) => {
    const arm = (): void => {
      const remaining = (deadline as number) - Date.now();
      if (remaining <= 0) resolve(null);
      else timer = setTimeout(arm, Math.min(remaining, MAX_TIMER_MS));
    };
    if (deadline !== undefined) arm();
    onAbort = () => resolve(null);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) resolve(null);
  });
  try {
    const won = await Promise.race([work, stop]);
    if (won !== null) return won;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
  cancel.abort();
  const settle = new AbortController();
  await Promise.race([work.then(ignore, ignore), sleep(SETTLE_MS, undefined, { signal: settle.signal }).catch(ignore)]);
  settle.abort();
  return null;
}

const ignore = (): undefined => undefined;
const box = <T>(value: T) => ({ value });

const failure = (what: string, r: RunResult) => new Error(`rex ${what} failed: ${r.stderr.trim() || `exit ${r.code}`}`);

async function ok(args: string[], input?: string, opts?: RunOptions): Promise<string> {
  const r = await run(args, input, opts);
  if (r.code !== 0) throw failure(args[0] as string, r);
  return r.stdout;
}

function rootRecord(records: StatusRecord[]): StatusRecord | null {
  const roots = records.filter((r) => !r.id && (r.app || r.effective_app));
  roots.sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
  return roots[0] ?? null;
}

/** A malformed Rex JSON reply: the parser's message, plus a `safeMessage` that never quotes the reply. */
export class MalformedReplyError extends SyntaxError {
  readonly safeMessage: string;
  constructor(cause: unknown, what: string) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "SyntaxError";
    this.safeMessage = `Rex returned malformed ${what} JSON`;
  }
}

export function safeMessageOf(error: unknown): string | undefined {
  const safe = error instanceof Error ? (error as Error & { safeMessage?: unknown }).safeMessage : undefined;
  return typeof safe === "string" ? safe : undefined;
}

export function safeReplyText(error: unknown): string {
  return safeMessageOf(error) ?? (error instanceof Error ? error.message : String(error));
}

/** Parse a JSON reply; when malformed, null if `what` is unset, else a MalformedReplyError naming `what`. */
function parseReply(text: string, what?: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (what === undefined) return null;
    throw new MalformedReplyError(error, what);
  }
}

const nonEmpty = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

/** The real Rex, scoped to the session holding `session` (empty: the watched block's own session). */
export function cliRex(session: string, proc: RexProcessOptions = {}): Rex {
  if (!session) proc = { ...proc, env: sanitizedRexEnv(proc.env) };
  const with_ = (opts?: RexCallOptions): RunOptions => ({ ...proc, ...opts });
  const inspect = async (block: string, opts?: RexCallOptions) =>
    (await run(["block", "inspect", block], undefined, with_(opts))).code;
  let active: boolean | undefined;
  return {
    async open(o) {
      if (o.workerSession) return workerPane({ ...proc, env: sanitizedRexEnv(proc.env) }, o.workerSession, o);
      const split = ["split", "-b", o.anchor, "--split", o.split ?? "right", ...paneArgs(o)];
      return firstBlockId(await ok(split, undefined, with_()), "split");
    },
    async status(block, { strict, ...opts } = {}) {
      const r = await run(["block", "call", "-b", block, "program_status"], undefined, with_(opts));
      if (r.code !== 0) {
        if (strict) throw new Error("Rex could not confirm worker status");
        return null;
      }
      const reply = z.object({ records: z.array(StatusRecord).default([]) }).safeParse(parseReply(r.stdout, "status"));
      if (strict && !reply.success) throw new Error("Rex returned invalid worker status");
      return reply.success ? rootRecord(reply.data.records) : null;
    },
    async alive(block, opts) {
      const r = await run(["block", "call", "-b", block, "process"], undefined, with_(opts));
      if (r.code !== 0) return null;
      const p = parseReply(r.stdout, "process") as { last_exit?: unknown; child?: unknown } | null;
      return p === null || typeof p !== "object" ? null : p.last_exit == null && p.child != null;
    },
    async screen(block, { area, ...opts } = {}) {
      const scrollback = area === "scrollback";
      if (!scrollback && active === undefined) {
        const start = Date.now();
        const supported = await probeTerminal("format", with_(opts));
        opts.signal?.throwIfAborted();
        if (opts.timeoutMs !== undefined) {
          opts.timeoutMs -= Date.now() - start;
          if (opts.timeoutMs <= 0) throw new Error("Rex screen query timed out");
        }
        active ??= supported;
      }
      if (area === "active" && !active) throw new Error("Rex could not confirm active screen support");
      const bounds = with_(opts);
      if (scrollback || !active) return ok(["capture", "-b", block, "--trim", "--unwrap"], undefined, bounds);
      const raw = await ok(["block", "call", "-b", block, "format", terminal.activeArea], undefined, bounds);
      return terminal.screenContent(parseReply(raw, "format"));
    },
    async prepareSubmit(block, text) {
      if (active === false) return null;
      const inputSupported = await probeTerminal("input", proc);
      if (!inputSupported) return null;
      if (active === undefined) {
        const supported = await probeTerminal("format", proc);
        active ??= supported;
      }
      if (!active || !terminal.canSubmit(active, inputSupported, await rexVersions(proc))) return null;
      return async () => {
        const input = terminal.pasteAndEnter(text);
        const r = await run(["block", "call", "-b", block, "input", "-"], input, proc);
        terminal.checkSubmission(r.code, parseReply(r.stdout));
      };
    },
    // Through stdin, so text that starts with "-" is not read as an option.
    type: async (block, text) => void (await ok(["send", "-b", block], text, with_())),
    key: async (block, key) => void (await ok(["send-key", "-b", block, key], undefined, with_())),
    close: async (block) => void (await run(["block", "close", block], undefined, with_())),
    exists: async (block, opts) => (await inspect(block, opts)) === 0,
    inspect: (block, opts) => inspectBlock(block, with_(opts)),
    // rex exits 3 for a target it can't find; other failures prove nothing.
    async lookup(block, opts) {
      const code = await inspect(block, opts);
      return code === 0 ? "open" : code === 3 ? "gone" : "unknown";
    },
    changed: (block, ms) => nextChange(proc, session || block, block, ms),
    reachable: () => checkRexReachable(proc),
  };
}

const CHANGE_EVENT = /program_status_(changed|removed)|child_exited|block_closed/;

function nextChange(proc: RexProcessOptions, session: string, block: string, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const opts = { stdio: ["ignore", "pipe", "ignore"] as ("ignore" | "pipe")[], ...(proc.env && { env: proc.env }) };
    const child = spawn(proc.rexBin ?? "rex", ["events", "-s", session, "--json"], opts);
    const done = () => {
      clearTimeout(timer);
      child.kill();
      resolve();
    };
    const timer = setTimeout(done, ms);
    let buf = "";
    child.stdout?.on("data", (d: Buffer) => {
      const lines = (buf + d.toString()).split("\n");
      buf = lines.pop() as string;
      if (lines.some((line) => line.includes(block) && CHANGE_EVENT.test(line))) done();
    });
    // SAFETY: a `rex events` that fails to spawn or exits at once (Rex down) waits out a short floor, so
    // callers polling `changed` never spin.
    const started = Date.now();
    const ended = (code: number | null) => {
      clearTimeout(timer);
      const floor = Math.min(ms, 500) - (Date.now() - started);
      if (code !== 0 && floor > 0) setTimeout(resolve, floor);
      else resolve();
    };
    child.on("error", () => ended(-1));
    child.on("exit", ended);
  });
}

const PANE_FLAGS = ["--focus=false", "--json"];
const paneArgs = (o: OpenPane) => [...PANE_FLAGS, "--label", o.label, "--cwd", o.dir, "--", o.command, ...o.args];

function firstBlockId(out: string, what: string): string {
  const ids = (parseReply(out, what) as { block_ids?: unknown } | null)?.block_ids;
  const first = nonEmpty(Array.isArray(ids) ? ids[0] : undefined);
  if (first === null) throw new Error(`rex ${what} returned no block ID`);
  return first;
}

export type BlockVerification = "open" | "gone" | "unknown";
type VerifyOptions = { rexBin?: string; timeoutMs?: number };
const PROBE_TIMEOUT_MS = 5_000;
type VerifyBlockRun = { status: number | null; signal: NodeJS.Signals | null; stdout: string; error?: Error };

/** `--autostart=false` never starts a dormant Rex Server; `--` keeps an option-shaped block from being a flag. */
function buildVerifyBlockArgs(block: string): string[] {
  return ["block", "inspect", "--autostart=false", "--json", "--", block];
}

/** "open" only when Rex exits 0 and names this exact block; exit 3 is "gone"; anything else is "unknown". */
function classifyVerifyBlockResult(block: string, res: VerifyBlockRun): BlockVerification {
  if (res.error || res.signal || (res.status !== 0 && res.status !== 3)) return "unknown";
  if (res.status === 3) return "gone";
  const parsed = parseReply(res.stdout) as { block?: { block_id?: unknown } } | null;
  return parsed?.block?.block_id === block ? "open" : "unknown";
}

async function inspectRun(block: string, opts: RunOptions) {
  const { code: status, stdout } = await run(buildVerifyBlockArgs(block), "", opts);
  return { stdout, verdict: classifyVerifyBlockResult(block, { status, signal: null, stdout }) };
}

/** Ask Rex whether `block` exists, never autostarting Rex. Resolves; never rejects. */
export async function verifyBlock(block: string, opts: VerifyOptions = {}): Promise<BlockVerification> {
  const proc = opts.rexBin === undefined ? {} : { rexBin: opts.rexBin };
  const { verdict } = await inspectRun(block, { ...proc, timeoutMs: opts.timeoutMs ?? PROBE_TIMEOUT_MS });
  return verdict;
}

export type RexSessionInfo = { sessionId: string; sessionLabel: string | null };

export type HttpRexSessionState = { attachedBlockId: string | null; session: RexSessionInfo | null };

type RexProbeOptions = RunOptions;

type Missing = { status: "gone" | "unknown" };
type BlockInspection = { status: "open"; blockId: string; sessionId: string | null; windowId: string | null } | Missing;
type SessionInspection =
  { status: "open"; sessionId: string; sessionLabel: string | null; focusedBlockId: string | null } | Missing;

function probeOptions({ env, timeoutMs, rexBin, signal }: RexProbeOptions): RunOptions {
  return {
    env: sanitizedRexEnv(env),
    timeoutMs: timeoutMs ?? PROBE_TIMEOUT_MS,
    ...(rexBin && { rexBin }),
    ...(signal && { signal }),
  };
}

/** Inspect a block across all sessions, never autostarting Rex. "open" only when Rex names this exact block. */
export async function inspectBlock(block: string, opts: RexProbeOptions = {}): Promise<BlockInspection> {
  const { stdout, verdict } = await inspectRun(block, probeOptions(opts));
  if (verdict !== "open") return { status: verdict };
  const info = parseReply(stdout) as { session_id?: unknown; block?: { window_id?: unknown } } | null;
  return {
    status: "open",
    blockId: block,
    sessionId: nonEmpty(info?.session_id),
    windowId: nonEmpty(info?.block?.window_id),
  };
}

type SessionReply = { session_id?: unknown; label?: unknown; active_window_id?: unknown; windows?: unknown };
type WindowReply = { window_id?: unknown; focused_block_id?: unknown };

/** Inspect a session (ID, label, or a block in it); the focused block is the active window's. */
export async function inspectSession(target: string, opts: RexProbeOptions = {}): Promise<SessionInspection> {
  const args = ["session", "inspect", "--autostart=false", "--json", "--", target];
  const r = await run(args, undefined, probeOptions(opts));
  if (r.code !== 0) return { status: r.code === 3 ? "gone" : "unknown" };
  const parsed = parseReply(r.stdout) as SessionReply | null;
  const sessionId = nonEmpty(parsed?.session_id);
  if (sessionId === null) return { status: "unknown" };
  const windows = Array.isArray(parsed?.windows) ? (parsed.windows as WindowReply[]) : [];
  const focused = windows.find((w) => w && w.window_id === parsed?.active_window_id)?.focused_block_id;
  return { status: "open", sessionId, sessionLabel: nonEmpty(parsed?.label), focusedBlockId: nonEmpty(focused) };
}

async function checkRexReachable(opts: RexProbeOptions = {}): Promise<boolean> {
  return (await run(["api", "call", "server.status", "--autostart=false"], undefined, probeOptions(opts))).code === 0;
}

const SESSION_ID = /^session:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const BLOCK_ID = /^block:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

async function workerSession(target: string, inspect = inspectSession): Promise<RexSessionInfo> {
  if (!target.trim()) throw new Error("Specify a full Rex session ID or a non-empty label");
  const info = await inspect(target);
  if (info.status === "gone") throw new Error(`Rex session ${target} was not found`);
  if (info.status !== "open")
    throw new Error(`Cannot verify Rex session ${target}; check Rex Server and use a unique label or full ID`);
  if (
    !SESSION_ID.test(info.sessionId) ||
    (target !== info.sessionId && (target.startsWith("session:") || target !== info.sessionLabel))
  ) {
    throw new Error(`Rex session ${target} did not match a full session ID or exact label`);
  }
  return { sessionId: info.sessionId, sessionLabel: info.sessionLabel };
}

const NEED_PARENT = "Verify the caller with Rex and reuse --session and --block (MCP: session and block)";

async function verifiedWindow(sid: string, block: string, proc: RunOptions = {}, allowGone = false) {
  if (!BLOCK_ID.test(block)) throw new Error(NEED_PARENT);
  const info = await inspectBlock(block, proc);
  if (allowGone && info.status === "gone") return null;
  if (info.status !== "open" || info.sessionId !== sid || !info.windowId)
    throw new Error(`Cannot verify pane in the requested session. ${NEED_PARENT}`);
  return info.windowId;
}

export async function workerPlacement(
  session: string | undefined,
  block: string | undefined,
  tab = false,
  inspect = inspectSession,
) {
  if (session === undefined && (block !== undefined || tab))
    throw new Error("--block and --tab require --session (MCP: session)");
  if (block !== undefined && tab) throw new Error("Choose either --block or --tab (MCP: block or tab)");
  const target = session === undefined ? null : await workerSession(session, inspect);
  const state = { attachedBlockId: null, session: target };
  if (!target || tab) return { state, options: { workerTab: true } };
  if (block === undefined) {
    const list = await run(
      ["block", "ls", "-s", target.sessionId, "--autostart=false", "-q", "--short=false"],
      undefined,
      probeOptions({}),
    );
    if (list.code !== 0 || !BLOCK_ID.test(list.stdout.trim()))
      throw new Error(`Cannot identify a sole pane in the requested session. ${NEED_PARENT}`);
    block = list.stdout.trim();
  }
  await verifiedWindow(target.sessionId, block);
  return { state, options: { workerParent: block } };
}

async function workerPane(proc: RunOptions, sid: string, o: OpenPane): Promise<string> {
  if (!SESSION_ID.test(sid)) throw new Error("Missing or invalid worker session ID");
  const window = o.workerParent ? await verifiedWindow(sid, o.workerParent, proc, o.resume) : null;
  if (window) {
    if (o.anchor !== o.workerParent && (await verifiedWindow(sid, o.anchor, proc)) !== window)
      throw new Error("Worker anchor is outside the parent window");
    const args = [
      "split",
      "-s",
      sid,
      "-b",
      o.anchor,
      "--split",
      o.split ?? "right",
      "--autostart=false",
      ...paneArgs(o),
    ];
    const block = firstBlockId(await ok(args, undefined, proc), "split");
    if (!BLOCK_ID.test(block) || block === o.anchor || block === o.workerParent)
      throw new Error("rex split returned an invalid block ID");
    return block;
  }
  // A window name is positional. Keep a dash-prefixed job label out of Rex's option parser.
  const name = o.label.startsWith("-") ? `worker ${o.label}` : o.label;
  const args = [
    "window",
    "new",
    "-s",
    sid,
    ...PANE_FLAGS,
    "--autostart=false",
    "--cwd",
    o.dir,
    name,
    "--",
    o.command,
    ...o.args,
  ];
  const r = await run(args, undefined, proc);
  if (r.code === 3) throw new Error(`Rex session ${sid} was not found`);
  if (r.code !== 0) throw failure("window new", r);
  const block = firstBlockId(r.stdout, "window new");
  if (!BLOCK_ID.test(block)) throw new Error("rex window new returned an invalid block ID");
  return block;
}

export interface SessionRexOptions extends RexProcessOptions {
  workerTab?: boolean;
  workerParent?: string | null;
  targetSession?: RexSessionInfo | null; // this call's target (the `session` tool argument); default `state.session`
  explicitSession?: boolean; // the caller named the target: a missing session is an error, never recreated
  probeTimeoutMs?: number;
}

type SessionCtx = { state: HttpRexSessionState; opts: SessionRexOptions; proc: RunOptions; probe: RunOptions };
const targetOf = (c: SessionCtx): RexSessionInfo | null => c.opts.targetSession ?? c.state.session;

type CreateReply = { session_id?: unknown; label?: unknown; initial_windows?: unknown };

async function createSession({ state, proc, opts }: SessionCtx, o: OpenPane): Promise<string> {
  const label = `rex-pack-${randomBytes(3).toString("hex")}`;
  const options = { cwd: o.dir, command: [o.command, ...o.args] };
  const block = { flavor: "com.superlogical.terminal.shell", label: o.label, options };
  const payload = JSON.stringify({ label, initial_windows: [{ layout: { block } }] });
  const out = await ok(["api", "call", "session.create", "-"], payload, proc);
  const reply = parseReply(out, "session.create") as CreateReply | null;
  const windows = Array.isArray(reply?.initial_windows) ? (reply.initial_windows as { block_ids?: unknown }[]) : [];
  const ids = windows[0]?.block_ids;
  const [sessionId, blockId] = [nonEmpty(reply?.session_id), nonEmpty(Array.isArray(ids) ? ids[0] : undefined)];
  if (sessionId === null) throw new Error("rex session.create returned no session ID");
  if (blockId === null) throw new Error("rex session.create returned no block ID");
  if (opts.workerTab && (!SESSION_ID.test(sessionId) || !BLOCK_ID.test(blockId)))
    throw new Error("rex session.create returned invalid IDs");
  state.session = { sessionId, sessionLabel: nonEmpty(reply?.label) ?? label };
  return blockId;
}

/** Open next to the session's focused pane, or in a new window. null when Rex says the session is gone. */
async function openIn({ proc, probe }: SessionCtx, sid: string, o: OpenPane): Promise<string | null> {
  const info = await inspectSession(sid, probe);
  if (info.status === "gone") return null;
  if (info.status === "open" && info.focusedBlockId) {
    const split = ["split", "-s", sid, "-b", info.focusedBlockId, "--split", o.split ?? "right", ...paneArgs(o)];
    const r = await run(split, undefined, proc);
    if (r.code === 0) return firstBlockId(r.stdout, "split");
    // The focused pane closed in between (exit 3): fall back to a new window in the session.
    if (r.code !== 3) throw failure("split", r);
  }
  const r = await run(["run", "-s", sid, ...paneArgs(o)], undefined, proc);
  if (r.code === 3) return null;
  if (r.code !== 0) throw failure("run", r);
  return firstBlockId(r.stdout, "run");
}

async function place(c: SessionCtx, o: OpenPane): Promise<{ block: string; sid: string }> {
  if (c.opts.workerTab || c.opts.workerParent || o.workerSession) {
    const sid = o.workerSession ?? targetOf(c)?.sessionId;
    if (sid) return { block: await workerPane(c.proc, sid, { workerParent: c.opts.workerParent ?? null, ...o }), sid };
  }
  const recorded = !c.opts.targetSession && o.session ? await inspectSession(o.session, c.probe) : null;
  const sid = recorded?.status === "open" ? recorded.sessionId : targetOf(c)?.sessionId;
  // Split next to a sibling pane, but only one in this call's session.
  if (sid && o.anchor.startsWith("block:")) {
    const anchor = await inspectBlock(o.anchor, c.probe);
    if (anchor.status === "open" && anchor.windowId && anchor.sessionId === sid) {
      const split = ["split", "-s", sid, "-b", o.anchor, "--split", o.split ?? "right", ...paneArgs(o)];
      return { block: firstBlockId(await ok(split, undefined, c.proc), "split"), sid };
    }
  }
  if (sid) {
    const block = await openIn(c, sid, o);
    if (block !== null) return { block, sid };
    // The resumed job's session closed in between: open as if there were no hint.
    if (o.session && sid !== targetOf(c)?.sessionId) {
      const { session: _gone, ...rest } = o;
      return place(c, rest);
    }
    const label = c.opts.targetSession?.sessionLabel ?? sid;
    if (c.opts.explicitSession) throw new Error(`Rex session ${label} was not found`);
    // The on-demand session was closed in Rex: start a fresh one.
    if (c.state.session?.sessionId === sid) c.state.session = null;
  }
  const block = await createSession(c, o);
  return { block, sid: (c.state.session as RexSessionInfo).sessionId };
}

/** No REX_SESSION/REX_BLOCK; `open` creates the Rex session on demand, then adds panes to it. */
export function sessionRex(state: HttpRexSessionState, opts: SessionRexOptions = {}): Rex {
  const proc: RunOptions = { env: sanitizedRexEnv(opts.env), ...(opts.rexBin && { rexBin: opts.rexBin }) };
  const probe = { ...proc, ...(opts.probeTimeoutMs !== undefined && { timeoutMs: opts.probeTimeoutMs }) };
  const c: SessionCtx = { state, opts, proc, probe };
  let lastOpenedSessionId: string | null = null;
  return {
    ...cliRex("", proc),
    workerTab: opts.workerTab === true,
    workerParent: opts.workerParent ?? null,
    async open(o) {
      const { block, sid } = await place(c, o);
      lastOpenedSessionId = sid;
      return block;
    },
    reachable: () => checkRexReachable(probe),
    sessionId: () => lastOpenedSessionId ?? targetOf(c)?.sessionId ?? null,
  };
}
