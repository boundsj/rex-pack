// Safe Rex server restart: atomic `server stop --if-idle` (or forced supervisor handoff), bound to the
// verified host and instance on remotes, then a check that a new instance with the expected version answers.
import { parseVersion } from "./adapters.ts";
import { PRELUDE, sh } from "./scripts.ts";
import {
  type ExecAction,
  type ExecOpts,
  type ExecResult,
  REX_SERVER_TARGET,
  type RexServiceManager,
  redactSecrets,
} from "./types.ts";

export interface RexStatusInfo {
  pid?: number | null;
  hostId: string | null;
  instanceId: string | null;
  rexVersion: string | null;
  sessionCount: number | null;
  endpoint: string | null;
}

export interface RexRestartResult {
  status: "restarted" | "skipped_active_sessions" | "restart_pending" | "failed";
  note: string | null;
  instanceId: string | null;
  rexVersion: string | null;
}

export interface RestartOptions {
  serviceManager: RexServiceManager;
  expectedHostId: string | null;
  expectedVersion: string | null;
  previousInstanceId: string | null;
  forceActiveSessions: boolean;
  serviceVerified?: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type BoundMode = "idle-stop" | "restart";
export type BoundStart =
  | "scheduled"
  | "handed_off"
  | "busy"
  | "mismatch"
  | "unsupported"
  | "too_late"
  | "failed"
  | "aborted";
export const BOUND_STOP_OUTCOMES = ["stopped", "refused", "mismatch", "too_old", "failed", "error", "expired"] as const;
export type BoundStopOutcome = (typeof BOUND_STOP_OUTCOMES)[number];

export interface RestartDeps {
  rex(args: string[], opts: ExecOpts): Promise<ExecResult>;
  exec(action: ExecAction, opts: ExecOpts): Promise<ExecResult>;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  now?(): number;
  pollIntervalMs?: number;
  boundRestart?(req: {
    mode: BoundMode;
    expectedHostId: string | null;
    previousInstanceId: string;
    serviceManager: RexServiceManager;
    timeoutMs: number;
    stopWithinMs?: number;
    signal?: AbortSignal;
  }): Promise<{ status: BoundStart; note: string | null; token: string | null }>;
  readBoundStopResult?(token: string, opts: ExecOpts): Promise<BoundStopOutcome | null>;
  boundStopQuietMs?: number;
  verifyService?(req: {
    previousInstanceId: string;
    serviceManager: RexServiceManager;
    expectedHostId?: string | null;
    pid?: number | null;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<boolean>;
}

export const STATUS_ARGS = ["server", "status", "--json", "--autostart=false"];
const LAUNCHD_LABEL = "com.superlogical.rex.server";
const MIN_STOP_WINDOW_MS = 5_000;
const IDLE_REFUSAL_SRC =
  "not idle|server is in use|active sessions?|sessions? (are |is )?(running|open|active|attached)|refus(ed|ing) to stop|" +
  "the server has [0-9]+ (sessions?|other client connections?)|other client connections?.*not stopped";
const IDLE_REFUSAL = new RegExp(IDLE_REFUSAL_SRC, "i");
const TRANSPORT_ERROR =
  /connection (?:reset|refused|closed|lost|aborted)|broken pipe|\bEOF\b|unexpected end|transport|disconnect|socket (?:closed|hang up)|ECONNRESET|EPIPE|timed? ?out/i;
const PENDING = "so the server was left running; restart it to finish";

export function parseStatus(stdout: string): RexStatusInfo | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    ...(n(r.pid) === null ? {} : { pid: n(r.pid) }),
    hostId: s(r.host_id),
    instanceId: s(r.instance_id),
    rexVersion: s(r.rex_version),
    sessionCount: n(r.session_count),
    endpoint: s(r.endpoint),
  };
}

export function firstLine(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  return redactSecrets(line.replace(/^Error:\s*/i, "")).slice(0, 300);
}

export const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = (): void => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", done);
      resolve();
    }, ms);
    signal?.addEventListener("abort", done, { once: true });
  });

function supervisorHandoff(manager: RexServiceManager): ExecAction | null {
  if (manager === "launchd") {
    return {
      kind: "argv",
      file: "/bin/sh",
      args: ["-c", `exec launchctl kickstart -k "gui/$(id -u)/${LAUNCHD_LABEL}"`],
    };
  }
  if (manager !== "systemd-user") return null;
  return {
    kind: "argv",
    file: "systemd-run",
    args: ["--user", "--collect", "--quiet", "systemctl", "--user", "restart", "rex.service"],
  };
}

type Ctx = {
  deps: RestartDeps;
  opts: RestartOptions;
  now: () => number;
  remaining: () => number;
  budget: (cap: number) => number;
  sig: { signal?: AbortSignal };
  result: (status: RexRestartResult["status"], note: string | null, s?: RexStatusInfo | null) => RexRestartResult;
};

async function confirmLocal(ctx: Ctx): Promise<RexRestartResult | null> {
  const { deps, opts, budget, sig, result } = ctx;
  const res = await deps.rex(STATUS_ARGS, { timeoutMs: budget(10_000), ...sig });
  if (res.aborted || opts.signal?.aborted) return result("failed", "cancelled before the server stopped");
  const live = res.exitCode === 0 && !res.transportError ? parseStatus(res.stdout) : null;
  if (live?.instanceId == null)
    return result("restart_pending", `could not confirm the local server instance before stopping it, ${PENDING}`);
  if (opts.expectedHostId !== null && live.hostId !== opts.expectedHostId) {
    return result("failed", "local server host changed before stop; nothing was stopped", live);
  }
  if (live.instanceId !== opts.previousInstanceId)
    return result("failed", "local server instance changed before stop; nothing was stopped", live);
  const ok = await deps
    .verifyService?.({
      previousInstanceId: live.instanceId,
      serviceManager: opts.serviceManager,
      expectedHostId: opts.expectedHostId,
      pid: live.pid ?? null,
      timeoutMs: budget(30_000),
      ...sig,
    })
    .catch(() => false);
  if (opts.signal?.aborted) return result("failed", "cancelled before the server stopped");
  if (!ok) {
    const note = `the loaded service could not be verified again, right before stopping, to own the running server and restart it, ${PENDING}`;
    return result("restart_pending", note, live);
  }
  return ctx.remaining() <= 0 ? result("failed", "timed out before the restart; nothing was stopped") : null;
}

async function startBound(ctx: Ctx, mode: BoundMode, reserve: number): Promise<RexRestartResult | string> {
  const { deps, opts, remaining, result } = ctx;
  const stopWithinMs = mode === "idle-stop" ? Math.max(0, remaining() - reserve - 1000) : undefined;
  const tooLate = `insufficient time remaining before target timeout to schedule stop, ${PENDING}`;
  if (stopWithinMs !== undefined && stopWithinMs < MIN_STOP_WINDOW_MS) return result("restart_pending", tooLate);
  const b = await deps.boundRestart!({
    mode,
    expectedHostId: opts.expectedHostId,
    previousInstanceId: opts.previousInstanceId!,
    serviceManager: opts.serviceManager,
    timeoutMs: ctx.budget(60_000),
    ...(stopWithinMs === undefined ? {} : { stopWithinMs }),
    ...ctx.sig,
  });
  const why = b.note ? `: ${firstLine(b.note)}` : "";
  switch (b.status) {
    case "aborted":
      return result("failed", "cancelled before the server stopped");
    case "busy":
      return result("skipped_active_sessions", `server is in use, so it was not stopped${why}`);
    case "mismatch":
      return result("failed", `the Rex server on the host is not the one that was checked; nothing was stopped${why}`);
    case "unsupported":
      return result(
        "restart_pending",
        `no verified supervisor tool on the host could run the restart, ${PENDING}${why}`,
      );
    case "too_late":
      return result("restart_pending", tooLate);
    case "failed":
      return result("failed", `the restart could not be started on the host${why}`);
    default:
      return b.token ?? "";
  }
}

async function stopLocally(ctx: Ctx, handoff: ExecAction): Promise<RexRestartResult | null> {
  const { deps, opts, budget, sig, result } = ctx;
  if (opts.forceActiveSessions) {
    const ran = await deps.exec(handoff, { timeoutMs: budget(30_000), ...sig });
    if (ran.aborted) return result("failed", "cancelled during the restart handoff");
    if (ran.exitCode !== null && ran.exitCode !== 0 && !ran.transportError) {
      return result(
        "failed",
        `supervisor restart failed (exit ${ran.exitCode}): ${firstLine(ran.stderr || ran.stdout)}`,
      );
    }
    return null;
  }
  const stop = await deps.rex(["server", "stop", "--if-idle"], { timeoutMs: budget(30_000), ...sig });
  if (stop.aborted) return result("failed", "cancelled before the server stopped");
  const text = `${stop.stderr}\n${stop.stdout}`;
  const ambiguous =
    stop.exitCode === null || stop.transportError !== undefined || TRANSPORT_ERROR.test(text) || !text.trim();
  const detail = firstLine(stop.stderr || stop.stdout);
  if (stop.exitCode !== 0 && !ambiguous && IDLE_REFUSAL.test(text)) {
    return result("skipped_active_sessions", `server is in use, so it was not stopped${detail ? `: ${detail}` : ""}`);
  }
  if (stop.exitCode === 4 && !ambiguous)
    return result("restart_pending", "this server is too old for `server stop --if-idle`; restart it to finish");
  if (stop.exitCode !== 0 && !ambiguous)
    return result("failed", `server stop failed (exit ${stop.exitCode}): ${detail}`);
  return null;
}

const OUTCOME_NOTES: Partial<Record<BoundStopOutcome, [RexRestartResult["status"], string]>> = {
  refused: ["skipped_active_sessions", "server is in use, so it was not stopped"],
  mismatch: ["failed", "the Rex server on the host changed before the scheduled stop; nothing was stopped"],
  too_old: ["restart_pending", "this server is too old for `server stop --if-idle`; restart it to finish"],
  expired: [
    "restart_pending",
    `the scheduled stop reached the target's deadline before the server was idle, ${PENDING}`,
  ],
  error: [
    "failed",
    "the scheduled stop failed on the host (not an idle refusal); the old server instance is still running",
  ],
};

async function awaitRestart(ctx: Ctx, token: string | null, reserve: number): Promise<RexRestartResult> {
  const { deps, opts, remaining, result } = ctx;
  const sleep = deps.sleep ?? defaultSleep;
  let sawOld = false;
  let sawWrongHost = false;
  let last: RexStatusInfo | null = null;
  while (remaining() - reserve > 0) {
    if (opts.signal?.aborted) return result("failed", "cancelled while waiting for the server to come back", last);
    const timeoutMs = Math.max(1, Math.min(remaining() - reserve, 10_000));
    const res = await deps.rex(STATUS_ARGS, { timeoutMs, ...ctx.sig });
    const status = res.exitCode === 0 && !res.transportError ? parseStatus(res.stdout) : null;
    if (status) {
      last = status;
      if (opts.expectedHostId !== null && status.hostId !== opts.expectedHostId) sawWrongHost = status.hostId !== null;
      else if (status.instanceId !== null && status.instanceId !== opts.previousInstanceId) {
        const version = parseVersion(REX_SERVER_TARGET, status.rexVersion);
        if (opts.expectedVersion === null || version === opts.expectedVersion) return result("restarted", null, status);
        const note = `server restarted but reports ${version ?? "an unknown version"}, expected ${opts.expectedVersion}`;
        return result("failed", note, status);
      } else sawOld = true;
    }
    if (remaining() - reserve <= 0) break;
    await sleep(Math.min(deps.pollIntervalMs ?? 1000, remaining() - reserve), opts.signal);
  }
  const stillOld = sawOld && last?.instanceId === opts.previousInstanceId;
  if (token !== null && deps.readBoundStopResult && !opts.signal?.aborted && remaining() > 0) {
    const outcome = await deps.readBoundStopResult(token, { timeoutMs: ctx.budget(15_000), ...ctx.sig });
    const mapped = outcome === null ? undefined : OUTCOME_NOTES[outcome];
    if (mapped) return result(mapped[0], mapped[1], last);
    if (outcome === null && stillOld)
      return result("failed", "the stop scheduled on the host had not run before the restart timeout", last);
  }
  if (sawWrongHost) return result("failed", "a different Rex host answered after the restart (host ID changed)", last);
  if (stillOld) return result("failed", "the old server instance is still running after the restart timeout", last);
  return result("failed", "the server did not come back before the restart timeout", last);
}

export async function restartRexServer(deps: RestartDeps, opts: RestartOptions): Promise<RexRestartResult> {
  const now = deps.now ?? Date.now;
  const deadline = now() + opts.timeoutMs;
  const remaining = (): number => Math.max(0, deadline - now());
  const ctx: Ctx = {
    deps,
    opts,
    now,
    remaining,
    budget: (cap) => Math.max(1, Math.min(remaining(), cap)),
    sig: opts.signal ? { signal: opts.signal } : {},
    result: (status, note, s) => ({
      status,
      note,
      instanceId: s?.instanceId ?? null,
      rexVersion: s?.rexVersion ?? null,
    }),
  };
  const handoff = supervisorHandoff(opts.serviceManager);
  if (handoff === null)
    return ctx.result("restart_pending", `no supervisor (launchd or systemd) would start the server again, ${PENDING}`);
  if (opts.serviceVerified !== true) {
    return ctx.result(
      "restart_pending",
      `the loaded service was not verified to own the running server and restart it, ${PENDING}`,
    );
  }
  if (!opts.previousInstanceId) {
    return ctx.result(
      "failed",
      "the running server's instance ID is unknown, so a restart could not be verified; nothing was stopped",
    );
  }
  if (remaining() <= 0) return ctx.result("failed", "timed out before the restart; nothing was stopped");
  if (!deps.boundRestart) {
    const early = (await confirmLocal(ctx)) ?? (await stopLocally(ctx, handoff));
    return early ?? awaitRestart(ctx, null, 0);
  }
  const idle = !opts.forceActiveSessions;
  const reserve = idle && deps.readBoundStopResult ? Math.min(15_000, Math.floor(remaining() / 4)) : 0;
  const started = await startBound(ctx, idle ? "idle-stop" : "restart", reserve);
  if (typeof started !== "string") return started;
  if (idle) await (deps.sleep ?? defaultSleep)(Math.min(deps.boundStopQuietMs ?? 4000, remaining()), opts.signal);
  return awaitRestart(ctx, idle && started ? started : null, idle ? reserve : 0);
}

const IDLE_STOP_JOB =
  PRELUDE +
  sh`
rex_bin=$1; expect_host=$2; prev=$3; result=$4; delay=$5; expiry=$6; lc=$\{7:-}; label=$\{8:-}
unset REX_SERVER
case "$delay" in ''|*[!0-9]*) delay=2 ;; esac
finish() {
  printf '%s\n' "$1" >"$result.tmp" 2>/dev/null && mv -f "$result.tmp" "$result"
  rm -f "$result.status" "$result.out"
  [ -n "$lc" ] && "$lc" remove "$label" >/dev/null 2>&1
  exit 0
}
expired() { e_now=$(date +%s 2>/dev/null); case "$expiry$e_now" in ''|*[!0-9]*) return 0 ;; esac; [ "$e_now" -ge "$expiry" ]; }
if [ -e "$result" ]; then [ -n "$lc" ] && "$lc" remove "$label" >/dev/null 2>&1; exit 0; fi
expired && finish expired
sleep "$delay"
n=0
while :; do
  expired && finish expired
  "$rex_bin" server status --json --autostart=false </dev/null >"$result.status" 2>/dev/null || finish failed
  if [ -n "$expect_host" ] && [ "$(jget host_id "$result.status")" != "$expect_host" ]; then finish mismatch; fi
  [ "$(jget instance_id "$result.status")" = "$prev" ] || finish mismatch
  [ "$(jget session_count "$result.status")" = 0 ] && break
  n=$((n + 1)); [ "$n" -lt 30 ] || finish refused
  sleep 1
done
expired && finish expired
"$rex_bin" server stop --if-idle </dev/null >"$result.out" 2>&1
case $? in 0) finish stopped ;; 4) finish too_old ;; esac
grep -Eiq '${IDLE_REFUSAL_SRC}' "$result.out" 2>/dev/null && finish refused
finish error
`;

export const BOUND_EXIT = {
  hostMismatch: 81,
  instanceMismatch: 82,
  busy: 83,
  unsupported: 84,
  statusUnreadable: 85,
  tooLate: 86,
};

export const BOUND_RESTART_SCRIPT =
  PRELUDE +
  sh`
mode=$1; expect_host=$2; prev=$3; manager=$4; token=$5; delay=$6; within=$7; job=$8
unset REX_SERVER
case "$token" in ''|*[!A-Za-z0-9]*) echo "rex-pack update: bad token" >&2; exit 2 ;; esac
case "$mode" in idle-stop|restart) ;; *) echo "rex-pack update: bad mode" >&2; exit 2 ;; esac
[ -n "$prev" ] || { echo "rex-pack update: no instance ID to check" >&2; exit 82; }
rex_bin=$(verified_tool rex) || { echo "rex-pack update: no verified rex executable on this host" >&2; exit 85; }
st=$(mktemp 2>/dev/null) || exit 85
"$rex_bin" server status --json --autostart=false </dev/null >"$st" 2>/dev/null || { rm -f "$st"; echo "rex-pack update: could not read this host's Rex server status" >&2; exit 85; }
host=$(jget host_id "$st"); inst=$(jget instance_id "$st"); sess=$(jget session_count "$st"); rm -f "$st"
if [ -n "$expect_host" ] && [ "$host" != "$expect_host" ]; then echo "rex-pack update: this machine's Rex server reports a different host ID" >&2; exit 81; fi
[ "$inst" = "$prev" ] || { echo "rex-pack update: the Rex server is no longer the instance that was checked" >&2; exit 82; }
case "$manager" in
  systemd-user) sup=$(verified_tool systemd-run) && sc=$(verified_tool systemctl) || { echo "rex-pack update: systemd-run is not available" >&2; exit 84; } ;;
  launchd) sup=$(verified_tool launchctl) || { echo "rex-pack update: launchctl is not available" >&2; exit 84; } ;;
  *) echo "rex-pack update: no supervisor" >&2; exit 84 ;;
esac
uid=$(id -u 2>/dev/null)
if [ "$mode" = restart ]; then
  [ "$manager" = systemd-user ] && exec "$sup" --user --collect --quiet "$sc" --user restart rex.service
  exec "$sup" kickstart -k "gui/$uid/${LAUNCHD_LABEL}"
fi
case "$sess" in ''|*[!0-9]*) echo "rex-pack update: could not read the session count" >&2; exit 85 ;; esac
[ "$sess" -gt 1 ] && { echo "rex-pack update: $((sess - 1)) other Rex session(s) open" >&2; exit 83; }
case "$delay" in ''|*[!0-9]*) delay=2 ;; esac
case "$within" in ''|*[!0-9]*) within=0 ;; esac
[ "$within" -ge $((delay + 3)) ] || { echo "rex-pack update: insufficient time remaining before target timeout to schedule stop" >&2; exit 86; }
now_s=$(date +%s 2>/dev/null); case "$now_s" in ''|*[!0-9]*) exit 85 ;; esac
expiry=$((now_s + within - 1))
state="$\{XDG_STATE_HOME:-$HOME/.local/state}/rex-pack"
mkdir -p "$state" 2>/dev/null || exit 85
result="$state/idle-stop-$token"; rm -f "$result"
if [ "$manager" = systemd-user ]; then
  exec "$sup" --user --collect --quiet --unit="rex-pack-idle-stop-$token" /bin/sh -c "$job" rex-pack-idle-stop "$rex_bin" "$expect_host" "$prev" "$result" "$delay" "$expiry"
fi
label="com.superlogical.rex-pack.idle-stop.$token"
exec "$sup" submit -l "$label" -- /bin/sh -c "$job" rex-pack-idle-stop "$rex_bin" "$expect_host" "$prev" "$result" "$delay" "$expiry" "$sup" "$label"
`;

export const READ_STOP_RESULT_SCRIPT = sh`
case "$1" in ''|*[!A-Za-z0-9]*) exit 2 ;; esac
f="$\{XDG_STATE_HOME:-$HOME/.local/state}/rex-pack/idle-stop-$1"
if [ -f "$f" ]; then sed -n '1p' "$f"; rm -f "$f"; else echo none; fi
`;

export function boundRestartArgs(
  mode: BoundMode,
  req: Parameters<NonNullable<RestartDeps["boundRestart"]>>[0],
  token: string,
  delaySecs: number,
) {
  const within = req.stopWithinMs === undefined ? "" : String(Math.floor(req.stopWithinMs / 1000));
  return {
    kind: "argv" as const,
    file: "/bin/sh",
    args: [
      "-c",
      BOUND_RESTART_SCRIPT,
      "rex-pack-restart",
      mode,
      req.expectedHostId ?? "",
      req.previousInstanceId,
      req.serviceManager,
      token,
      String(delaySecs),
      within,
      IDLE_STOP_JOB,
    ],
  };
}

export function boundStartFrom(mode: BoundMode, r: ExecResult): BoundStart {
  if (r.aborted) return "aborted";
  if (r.transportError && /^host identity check failed/.test(r.transportError)) return "mismatch";
  const ok = mode === "restart" ? "handed_off" : "scheduled";
  switch (r.exitCode) {
    case 0:
      return ok;
    case BOUND_EXIT.hostMismatch:
    case BOUND_EXIT.instanceMismatch:
      return "mismatch";
    case BOUND_EXIT.busy:
      return "busy";
    case BOUND_EXIT.unsupported:
      return "unsupported";
    case BOUND_EXIT.tooLate:
      return "too_late";
    default: {
      const killedByRestart = mode === "restart" && [129, 137, 143].includes(r.exitCode ?? 0);
      return (r.exitCode === null || r.transportError !== undefined || killedByRestart) && !r.timedOut ? ok : "failed";
    }
  }
}
