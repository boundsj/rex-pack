// One-shot CLI usage sources: agy, Muse, Grok, OpenCode, and Pi (no I/O beyond read-only child processes).

import { spawn, type ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { tmpdir } from "node:os";
import { processInfo, reapGroup, type GroupIdentity } from "../host/hoststate.ts";
import {
  makeWindow, makeWindowFromFraction, normalizeTimestamp, safeLabel, unknownReading, windowNames,
  type SourceContext, type UsageAccount, type UsageReading, type UsageSource, type UsageWindow,
} from "./types.ts";

const CAP_BYTES = 256 * 1024;
const COULDNT_READ = "couldn't read usage.";

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  aborted: boolean;
}

/**
 * A command run under a tiny `/bin/sh` supervisor that stays alive as the process-group leader
 * until the parent reaps it. The group id therefore cannot be recycled while helpers the command
 * left behind (even ones with redirected pipes) are still running, so `reapGroup` can always
 * signal the whole group.
 *
 * fd 0 = control pipe (the supervisor blocks reading it), fd 3 = the command's stdin (a pipe, closed at
 * once unless `pipeStdin`), fd 4 = the supervisor writes the command's exit code there.
 */
export interface SupervisedChild {
  child: ChildProcess;
  stdin: Writable | null;
  stdout: Readable;
  stderr: Readable;
  /** Resolves with the command's exit code once the command has ended (null when unknown). */
  ended: Promise<number | null>;
  /** True once the supervisor process itself has exited. */
  isExited(): boolean;
  /** Kill the whole group (command and every descendant) and wait for it to go away. */
  reap(): Promise<void>;
}

// The supervisor survives SIGTERM (a non-empty trap, so the command still gets the default action)
// and idles on the control pipe: it exits on EOF (parent gone), but a signal-interrupted `read`
// (status > 128) keeps it looping. That keeps the verified leader alive until `reapGroup` escalates
// to SIGKILL, which takes down TERM-resistant helpers and the supervisor together.
const SUPERVISOR_SCRIPT = [
  "trap ':' TERM INT",
  '"$@" <&3 3<&- 4>&-',
  "code=$?",
  'printf \'%s\\n\' "$code" >&4',
  "exec 4>&-",
  "while true; do",
  "  read _ && continue",
  "  rc=$?",
  '  [ "$rc" -le 128 ] && break',
  "done",
  'exit "$code"',
].join("\n");

const DRAIN_GRACE_MS = 150;

export function spawnSupervised(
  command: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; pipeStdin: boolean },
): SupervisedChild {
  const child = spawn("/bin/sh", ["-c", SUPERVISOR_SCRIPT, "_", command, ...args], {
    cwd: opts.cwd, env: opts.env, detached: true,
    stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
  });
  const pid = child.pid;
  let exited = false;
  let identity: GroupIdentity | null = null;
  if (pid !== undefined) {
    try {
      const info = processInfo(pid);
      if (info) identity = { pid, pgid: info.pgid, startedAt: info.startedAt };
    } catch { /* fall back to a plain group kill */ }
  }
  const control = child.stdio[4] as Readable | null | undefined;
  const ended = new Promise<number | null>((resolve) => {
    let buffer = "";
    control?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        const parsed = Number(buffer.slice(0, newline));
        resolve(Number.isInteger(parsed) ? parsed : null);
      }
    });
    control?.on("error", () => {});
    child.on("error", () => { exited = true; resolve(null); });
    child.on("exit", (status) => { exited = true; resolve(status); });
  });
  let reaping: Promise<void> | undefined;
  const reap = (): Promise<void> => (reaping ??= reapOnce());
  const reapOnce = async (): Promise<void> => {
    try {
      // The leader must stay alive (control pipe open) until the group is gone.
      const killed = identity
        ? await reapGroup(identity, 200, true, () => exited).catch(() => false)
        : false;
      if (!killed && pid !== undefined && !exited) {
        try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
      }
    } finally {
      try { child.stdin?.destroy(); } catch { /* already closed */ }
      control?.destroy();
    }
  };
  // Once the command is gone, give buffered output a moment to drain, then take down whatever it
  // left behind. This also closes the pipes a lingering helper would otherwise hold open.
  void ended.then(async () => {
    await new Promise<void>((done) => {
      const timer = setTimeout(done, DRAIN_GRACE_MS);
      child.stdout?.once("end", () => { clearTimeout(timer); done(); });
    });
    await reap();
  });
  const stdinSocket = (child.stdio[3] as Writable | null | undefined) ?? null;
  stdinSocket?.on("error", () => {});
  // One-shot commands read EOF immediately.
  if (!opts.pipeStdin) stdinSocket?.end();
  const stdinStream = opts.pipeStdin ? stdinSocket : null;
  return {
    child, stdin: stdinStream, stdout: child.stdout as Readable, stderr: child.stderr as Readable,
    ended, isExited: () => exited, reap,
  };
}

function runReadOnly(
  command: string, args: string[], ctx: SourceContext, envOverrides: Record<string, string | null> = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(ctx.env)) {
      if (!key.startsWith("REX_PACK_")) env[key] = value;
    }
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === null) delete env[key];
      else env[key] = value;
    }
    let out = "";
    let err = "";
    let outBytes = 0;
    let errBytes = 0;
    let finished = false;
    let aborted = false;
    let code: number | null = null;
    let timer: NodeJS.Timeout | undefined;
    let drain: NodeJS.Timeout | undefined;

    if (ctx.signal.aborted) {
      resolve({ code: null, stdout: "", stderr: "", aborted: true });
      return;
    }
    let sup: SupervisedChild;
    try {
      sup = spawnSupervised(command, args, { cwd: tmpdir(), env, pipeStdin: false });
    } catch {
      resolve({ code: null, stdout: "", stderr: "", aborted: false });
      return;
    }

    const finish = (): void => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      if (drain) clearTimeout(drain);
      ctx.signal.removeEventListener("abort", onAbort);
      sup.stdout.removeAllListeners("data");
      sup.stderr.removeAllListeners("data");
      // Keep pipes open and draining until reaping completes so the supervisor never gets SIGPIPE
      // if /bin/sh logs "Terminated: 15" when SIGTERM hits the foreground command.
      sup.stdout.resume();
      sup.stderr.resume();
      void sup.reap().catch(() => {}).finally(() => {
        sup.stdout.destroy();
        sup.stderr.destroy();
      }).then(() => resolve({ code, stdout: out, stderr: err, aborted }));
    };
    const stop = (): void => {
      aborted = true;
      finish();
    };
    function onAbort(): void {
      stop();
    }
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(stop, Math.max(1, ctx.timeoutMs));

    let ended = 0;
    const streamEnded = (): void => {
      ended++;
      if (ended === 2 && commandDone) finish();
    };
    let commandDone = false;
    sup.stdout.on("data", (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > CAP_BYTES) return stop();
      out += chunk.toString("utf8");
    });
    sup.stderr.on("data", (chunk: Buffer) => {
      errBytes += chunk.length;
      if (errBytes > CAP_BYTES) return stop();
      err += chunk.toString("utf8");
    });
    sup.stdout.on("end", streamEnded);
    sup.stderr.on("end", streamEnded);
    sup.stdout.on("error", () => {});
    sup.stderr.on("error", () => {});
    void sup.ended.then((status) => {
      code = status;
      commandDone = true;
      // Output is already in the pipes; a helper holding them open must not stall the read.
      if (ended === 2) finish();
      else drain = setTimeout(finish, DRAIN_GRACE_MS);
    });
  });
}

const iso = (ctx: SourceContext): string => new Date(ctx.now()).toISOString();

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------
// agy
// ---------------------------------------------------------------------------------------------

const AGY_SOURCE = "agy /usage";
const AGY_VERSION_RE = /^(?:agy[ \t]+)?v?(\d+)\.(\d+)\.(\d+)$/;
const AGY_KNOWN_WINDOWS = new Map<string, [string, number, string]>([
  ["5h", ["5h", 300, "5h"]], ["weekly", ["weekly", 10080, "wk"]], ["daily", ["day", 1440, "day"]], ["day", ["day", 1440, "day"]],
]);

/** Exactly one stable version line: only surrounding spaces and trailing newlines are tolerated. */
function agyVersion(stdout: string): RegExpExecArray | null {
  const trimmed = stdout.replace(/^[ \t]+/, "").replace(/[ \t\r\n]+$/, "");
  if (/[\r\n]/.test(trimmed)) return null;
  return AGY_VERSION_RE.exec(trimmed);
}

/** Complete affirmative diagnostic lines: agy says an API key is in use, or quota requires login. */
const AGY_API_KEY_RE = new RegExp(
  String.raw`(?:^|\r?\n)[ \t]*(?:error:[ \t]*)?(?:` + [
    String.raw`GEMINI_API_KEY\s+(?:is|was)\s+set\b`,
    String.raw`using\s+(?:a|an|the)?\s*(?:GEMINI_API_KEY|api[ _-]?key)\b`,
    String.raw`(?:\/usage|usage|quota)\s+(?:is\s+)?not\s+available\s+(?:with|when\s+using)\s+(?:a|an|the)?\s*(?:GEMINI_API_KEY|api[ _-]?key)\b`,
    String.raw`(?:\/usage|usage|quota)\s+cannot\s+be\s+used\s+with\s+[^\n]*api[ _-]?key`,
    String.raw`api[ _-]?key\s+mode\s+(?:is\s+)?(?:active|enabled|in\s+use)\b`,
  ].join("|") + ")",
  "i",
);
const AGY_API_KEY_NEGATED_RE = /\b(?:disabled|not set|unset|missing|not using|without|no api key)\b/i;

function atLeast(parts: number[], min: number[]): boolean {
  for (let i = 0; i < min.length; i++) {
    if ((parts[i] ?? 0) !== min[i]) return (parts[i] ?? 0) > (min[i] ?? 0);
  }
  return true;
}

function agyWindows(data: unknown): { windows: UsageWindow[]; dropped: boolean } | null {
  if (!isObject(data) || !Array.isArray(data.groups)) return null;
  const windows: UsageWindow[] = [];
  const seen = new Set<string>();
  let dropped = false;
  data.groups.forEach((group: unknown, g: number) => {
    if (!isObject(group) || !Array.isArray(group.buckets)) {
      dropped = true;
      return;
    }
    const scope = safeLabel(group.name) ?? `group ${g + 1}`;
    const base = scope.replace(/\s+models$/i, "").replace(/\s+and\s+/gi, "+");
    group.buckets.forEach((bucket: unknown, b: number) => {
      if (!isObject(bucket)) {
        dropped = true;
        return;
      }
      const hit = typeof bucket.window === "string" ? AGY_KNOWN_WINDOWS.get(bucket.window) : undefined;
      let id = hit ? `agy:group:${g + 1}:${hit[0]}` : `agy:group:${g + 1}:${b + 1}`;
      if (seen.has(id)) id = `agy:group:${g + 1}:${b + 1}`;
      const mins = hit ? hit[1] : null;
      const suffix = hit ? hit[2] : "win";
      const [kind] = windowNames(mins);
      const room = Math.max(1, 14 - suffix.length - 1);
      const label = `${Array.from(base).slice(0, room).join("").trimEnd()} ${suffix}`;
      let resetsAt: string | null = null;
      const raw = bucket.reset_time;
      if (typeof raw === "string" && Date.parse(raw) === 0) resetsAt = null;
      else if (raw === null || raw === undefined) resetsAt = null;
      else {
        resetsAt = normalizeTimestamp(raw, "iso");
        // Keep the usable row, but never report a malformed reset as complete.
        if (resetsAt === null) dropped = true;
      }
      const window = makeWindowFromFraction({
        id, label, kind, durationMins: mins, scope, resetsAt,
        remainingFraction: bucket.remaining_fraction as number,
      });
      if (!window) {
        dropped = true;
        return;
      }
      seen.add(id);
      windows.push(window);
    });
  });
  return { windows, dropped };
}

export const agyUsage: UsageSource = async (account: UsageAccount, ctx: SourceContext): Promise<UsageReading> => {
  const fail = (reason: string): UsageReading => unknownReading(reason, AGY_SOURCE, iso(ctx));
  if (account.customCommand) return fail("custom agy command isn't probed for safety.");
  if (!account.command) return fail("agy isn't installed.");

  const version = await runReadOnly(account.command, ["--version"], ctx);
  const match = version.code === 0 && !version.aborted ? agyVersion(version.stdout) : null;
  if (!match) return fail("couldn't verify the agy version, so usage wasn't read.");
  if (!atLeast([Number(match[1]), Number(match[2]), Number(match[3])], [1, 1, 11])) {
    return fail("agy can't report usage without a turn (needs 1.1.11 or later).");
  }

  const run = await runReadOnly(account.command, ["-p", "/usage", "--output-format", "json"], ctx);
  if (run.aborted) return fail(COULDNT_READ);
  if (run.code === 2) {
    const text = `${run.stdout}\n${run.stderr}`;
    return fail(AGY_API_KEY_RE.test(text) && !AGY_API_KEY_NEGATED_RE.test(text)
      ? "agy uses an API key: no account quota."
      : COULDNT_READ);
  }
  if (run.code !== 0) return fail(COULDNT_READ);
  const parsed = parseJson(run.stdout);
  if (!isObject(parsed)) return fail(COULDNT_READ);
  const command = parsed.command;
  const usage = parsed.usage;
  if (parsed.num_turns !== 0 || !isObject(usage) || usage.total_tokens !== 0
    || !isObject(command) || command.name !== "usage") {
    return fail("agy answered /usage with a model turn, so rex-pack ignored it.");
  }
  const result = agyWindows(command.data);
  if (!result || result.windows.length === 0) return fail(COULDNT_READ);
  return {
    status: result.dropped ? "partial" : "ok",
    plan: null,
    windows: result.windows,
    reason: result.dropped ? "some usage windows were unavailable." : null,
    source: AGY_SOURCE,
    readAt: iso(ctx),
    asOf: null,
    flags: [],
  };
};

// ---------------------------------------------------------------------------------------------
// Muse
// ---------------------------------------------------------------------------------------------

const MUSE_SOURCE = "muse usage";

function museWindow(raw: unknown, kind: "window" | "weekly"): UsageWindow | null {
  if (!isObject(raw)) return null;
  let resetsAt: string | null = null;
  if (raw.resetsAtMs !== null && raw.resetsAtMs !== undefined) {
    resetsAt = normalizeTimestamp(raw.resetsAtMs, "epoch_ms");
    if (resetsAt === null) return null;
  }
  if (kind === "weekly") {
    return makeWindow({
      id: "muse:weekly", label: "weekly", kind: "weekly", durationMins: 10080, scope: null,
      usedPercent: raw.usedPercent as number, resetsAt,
    });
  }
  const five = raw.windowDurationMins === 300;
  return makeWindow({
    id: "muse:window", label: five ? "5-hour" : "window", kind: five ? "5h" : "other",
    durationMins: five ? 300 : null, scope: null, usedPercent: raw.usedPercent as number, resetsAt,
  });
}

export const museUsage: UsageSource = async (account: UsageAccount, ctx: SourceContext): Promise<UsageReading> => {
  const fail = (reason: string): UsageReading => unknownReading(reason, MUSE_SOURCE, iso(ctx));
  if (!account.command) return fail("Muse isn't installed.");
  const run = await runReadOnly(account.command, ["usage", "--json"], ctx);
  if (run.aborted) return fail(COULDNT_READ);
  if (/not logged in/i.test(`${run.stdout}\n${run.stderr}`)) return fail("Muse is not signed in.");
  if (run.code !== 0) return fail(COULDNT_READ);
  const parsed = parseJson(run.stdout);
  if (!isObject(parsed) || parsed.schemaVersion !== 1 || !("allowance" in parsed)) return fail(COULDNT_READ);
  if (parsed.allowance === null) return fail("Muse reported no allowance.");
  const allowance = parsed.allowance;
  if (!isObject(allowance)) return fail(COULDNT_READ);

  const windows: UsageWindow[] = [];
  let dropped = false;
  for (const [key, kind] of [["window", "window"], ["weekly", "weekly"]] as const) {
    const raw = allowance[key];
    if (raw === null || raw === undefined) continue;
    const window = museWindow(raw, kind);
    if (window) windows.push(window);
    else dropped = true;
  }
  if (windows.length === 0) return fail(COULDNT_READ);
  return {
    status: dropped ? "partial" : "ok",
    plan: safeLabel(allowance.tier),
    windows,
    reason: dropped ? "some usage windows were unavailable." : null,
    source: MUSE_SOURCE,
    readAt: iso(ctx),
    asOf: normalizeTimestamp(allowance.asOfMs, "epoch_ms"),
    flags: [],
  };
};

// ---------------------------------------------------------------------------------------------
// Grok
// ---------------------------------------------------------------------------------------------

export const grokUsage: UsageSource = async (account: UsageAccount, ctx: SourceContext): Promise<UsageReading> => {
  const fail = (reason: string): UsageReading => unknownReading(reason, "grok usage", iso(ctx));
  if (!account.command) return fail("grok isn't installed.");
  const run = await runReadOnly(account.command, ["usage", "--json"], ctx, { GROK_HOME: account.configDir });
  if (run.aborted) return fail(COULDNT_READ);
  const text = `${run.stdout}\n${run.stderr}`;
  if (/can't show your plan's usage here yet|\/usage inside grok/i.test(text)) {
    return fail("grok shows plan usage only inside its TUI (/usage).");
  }
  if (/managed by your team/i.test(text)) return fail("grok usage limits are managed by your team.");
  if (/not (?:logged|signed) in/i.test(text)) return fail("grok is not signed in.");
  if (run.code === 0 && parseJson(run.stdout) !== undefined) return fail("grok's usage format isn't verified yet.");
  return fail(COULDNT_READ);
};

// ---------------------------------------------------------------------------------------------
// Pi
// ---------------------------------------------------------------------------------------------

export const piUsage: UsageSource = async (_account: UsageAccount, ctx: SourceContext): Promise<UsageReading> =>
  unknownReading("pi doesn't report usage.", null, iso(ctx));

// ---------------------------------------------------------------------------------------------
// OpenCode
// ---------------------------------------------------------------------------------------------

export const opencodeUsage: UsageSource = async (_account: UsageAccount, ctx: SourceContext): Promise<UsageReading> =>
  unknownReading("opencode doesn't report usage.", null, iso(ctx));
