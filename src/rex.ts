// The Rex calls rex-pack makes, all through the documented `rex` CLI. Kept behind one interface so
// tests can stand in a fake Rex, and so a structured transport can replace panes later.
import { execFile, spawn } from "node:child_process";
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
}

export interface Rex {
  open(o: OpenPane): Promise<string>;
  /** The pane's root status record (what its program last reported), or null if none. */
  status(block: string): Promise<StatusRecord | null>;
  /** Whether the pane has a running program, or null if the process query failed. */
  alive(block: string): Promise<boolean | null>;
  /** Screen and scrollback as text, soft wraps joined. */
  screen(block: string): Promise<string>;
  type(block: string, text: string): Promise<void>;
  key(block: string, key: string): Promise<void>;
  close(block: string): Promise<void>;
  exists(block: string): Promise<boolean>;
  /** Whether Rex lists the block, says it is gone, or could not answer. Prune needs the difference. */
  lookup?(block: string): Promise<PaneLookup>;
  /** Resolve on the next status or exit event for block, or after ms, whichever is first. */
  changed(block: string, ms: number): Promise<void>;
}

export type PaneLookup = "open" | "gone" | "unknown";

/**
 * Whether Rex lists the pane, says it is gone, or could not answer. Only "gone" proves the pane
 * closed; a Rex without a three-way lookup, or one that fails, gives "unknown".
 */
export async function paneState(rex: Rex, block: string): Promise<PaneLookup> {
  try {
    // Without a three-way lookup, "not listed" can't be told apart from "Rex failed".
    if (!rex.lookup) return (await rex.exists(block)) ? "open" : "unknown";
    return await rex.lookup(block);
  } catch {
    return "unknown";
  }
}

function run(args: string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile("rex", args, { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      resolve({ code, stdout: stdout.toString(), stderr: stderr.toString() });
    });
    if (input !== undefined) child.stdin?.end(input);
  });
}

async function ok(args: string[], input?: string): Promise<string> {
  const r = await run(args, input);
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

/** An error's text for a saved detail or an MCP result: a malformed reply is named, never quoted. */
export function safeReplyText(error: unknown): string {
  if (error instanceof MalformedReplyError) return error.safeMessage;
  return error instanceof Error ? error.message : String(error);
}

function parseReply(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new MalformedReplyError(error, what);
  }
}

/** The real Rex, scoped to the session that holds `session` (a session or block ID). */
export function cliRex(session: string): Rex {
  return {
    async open(o) {
      const out = await ok([
        "split", "-b", o.anchor, "--split", o.split ?? "right", "--focus=false", "--json",
        "--label", o.label, "--cwd", o.dir, "--", o.command, ...o.args,
      ]);
      const id = (parseReply(out, "split") as { block_ids?: string[] } | null)?.block_ids?.[0];
      if (!id) throw new Error("rex split returned no block ID");
      return id;
    },
    async status(block) {
      const r = await run(["block", "call", "-b", block, "program_status"]);
      if (r.code !== 0) return null;
      const parsed = z.object({ records: z.array(StatusRecord).default([]) }).safeParse(parseReply(r.stdout, "status"));
      return parsed.success ? rootRecord(parsed.data.records) : null;
    },
    async alive(block) {
      const r = await run(["block", "call", "-b", block, "process"]);
      if (r.code !== 0) return null;
      const p = parseReply(r.stdout, "process") as { last_exit?: unknown; child?: unknown } | null;
      if (p === null || typeof p !== "object") return null;
      return p.last_exit == null && p.child != null;
    },
    screen: (block) => ok(["capture", "-b", block, "--trim", "--unwrap"]),
    // Through stdin, so text that starts with "-" is not read as an option.
    async type(block, text) {
      await ok(["send", "-b", block], text);
    },
    async key(block, key) {
      await ok(["send-key", "-b", block, key]);
    },
    async close(block) {
      await run(["block", "close", block]);
    },
    async exists(block) {
      return (await run(["block", "inspect", block])).code === 0;
    },
    async lookup(block) {
      // rex exits 3 for a target it can't find; other failures (no server, 4) prove nothing.
      const { code } = await run(["block", "inspect", block]);
      return code === 0 ? "open" : code === 3 ? "gone" : "unknown";
    },
    changed(block, ms) {
      return new Promise((resolve) => {
        const child = spawn("rex", ["events", "-s", session, "--json"], { stdio: ["ignore", "pipe", "ignore"] });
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
