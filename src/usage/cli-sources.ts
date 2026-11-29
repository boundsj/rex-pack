// One-shot CLI usage sources: agy, Muse, Grok, and Pi (no I/O beyond read-only child processes).

import { spawn } from "node:child_process";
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

function runReadOnly(command: string, args: string[], ctx: SourceContext): Promise<RunResult> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(ctx.env)) {
      if (!key.startsWith("REX_PACK_")) env[key] = value;
    }
    let out = "";
    let err = "";
    let outBytes = 0;
    let errBytes = 0;
    let exited = false;
    let finished = false;
    let aborted = false;
    let code: number | null = null;
    let identity: GroupIdentity | null = null;
    let timer: NodeJS.Timeout | undefined;

    if (ctx.signal.aborted) {
      resolve({ code: null, stdout: "", stderr: "", aborted: true });
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { cwd: tmpdir(), env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch {
      resolve({ code: null, stdout: "", stderr: "", aborted: false });
      return;
    }
    const pid = child.pid;
    if (pid !== undefined) {
      try {
        const info = processInfo(pid);
        if (info) identity = { pid, pgid: info.pgid, startedAt: info.startedAt };
      } catch { /* fall back to a plain group kill */ }
    }

    const finish = (): void => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
      child.stdout?.removeAllListeners("data");
      child.stderr?.removeAllListeners("data");
      child.stdout?.destroy();
      child.stderr?.destroy();
      const done = () => resolve({ code, stdout: out, stderr: err, aborted });
      if (exited && !aborted) {
        done();
        return;
      }
      const killed = identity
        ? reapGroup(identity, 500, true, () => exited).catch(() => false)
        : Promise.resolve(false);
      void killed.then((ok) => {
        if (!ok && pid !== undefined && !exited) {
          try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
        }
        done();
      });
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

    child.stdout?.on("data", (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > CAP_BYTES) return stop();
      out += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      errBytes += chunk.length;
      if (errBytes > CAP_BYTES) return stop();
      err += chunk.toString("utf8");
    });
    child.on("error", () => {
      exited = true;
      finish();
    });
    child.on("close", (status) => {
      exited = true;
      code = status;
      finish();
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
const AGY_VERSION_RE = /^(?:agy\s+)?v?(\d+)\.(\d+)\.(\d+)$/;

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
      const known: Record<string, [string, number, string]> = {
        "5h": ["5h", 300, "5h"], weekly: ["weekly", 10080, "wk"], daily: ["day", 1440, "day"], day: ["day", 1440, "day"],
      };
      const hit = typeof bucket.window === "string" ? known[bucket.window] : undefined;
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
        if (resetsAt === null) {
          dropped = true;
          return;
        }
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
  const readAt = iso(ctx);
  const fail = (reason: string): UsageReading => unknownReading(reason, AGY_SOURCE, readAt);
  if (account.customCommand) return fail("custom agy command isn't probed for safety.");
  if (!account.command) return fail("agy isn't installed.");

  const version = await runReadOnly(account.command, ["--version"], ctx);
  const match = version.code === 0 && !version.aborted ? AGY_VERSION_RE.exec(version.stdout.trim()) : null;
  if (!match) return fail("couldn't verify the agy version, so usage wasn't read.");
  if (!atLeast([Number(match[1]), Number(match[2]), Number(match[3])], [1, 1, 11])) {
    return fail("agy can't report usage without a turn (needs 1.1.11 or later).");
  }

  const run = await runReadOnly(account.command, ["-p", "/usage", "--output-format", "json"], ctx);
  if (run.aborted) return fail(COULDNT_READ);
  if (run.code === 2) {
    return fail(/api[ _-]?key|GEMINI_API_KEY/i.test(`${run.stdout}\n${run.stderr}`)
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
    readAt,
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
  const readAt = iso(ctx);
  const fail = (reason: string): UsageReading => unknownReading(reason, MUSE_SOURCE, readAt);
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
    readAt,
    asOf: normalizeTimestamp(allowance.asOfMs, "epoch_ms"),
    flags: [],
  };
};

// ---------------------------------------------------------------------------------------------
// Grok
// ---------------------------------------------------------------------------------------------

export const grokUsage: UsageSource = async (account: UsageAccount, ctx: SourceContext): Promise<UsageReading> => {
  const readAt = iso(ctx);
  const fail = (reason: string): UsageReading => unknownReading(reason, "grok usage", readAt);
  if (!account.command) return fail("grok isn't installed.");
  const run = await runReadOnly(account.command, ["usage", "--json"], ctx);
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
