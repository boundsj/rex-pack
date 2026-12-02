// Host runners for `rex-pack update`: the on-host POSIX probe and release-archive scripts, a local
// runner (supervised children), a Rex remote runner (`rex -S HOST new ... --keep-open`), and the safe
// Rex server restart protocol. Nothing here decides what to update; targets.ts does that from the
// inventory these runners return.
//
// Privacy: the probe classifies `ps` output on the host it runs on and only ever prints per-target
// counts, so raw command lines (which can hold tokens) never reach Rex scrollback, JSON, or logs.

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stateRoot } from "../jobs.ts";
import { Store } from "../store.ts";
import { spawnSupervised, type SupervisedChild } from "../usage/cli-sources.ts";
import {
  isBuiltinCliTarget, parseVersion, redactSecrets, rexReleaseManifestUrl, REX_SERVER_TARGET,
  type BuiltinCliTarget, type CliProbeInfo, type ExecAction, type ExecResult, type HostInventory,
  type RexExec, type RexServerProbeInfo, type RexServiceManager, type TargetSpec,
} from "./types.ts";

// ---------------------------------------------------------------------------------------------------
// Public contracts

export interface RexStatusInfo {
  hostId: string | null;
  instanceId: string | null;
  rexVersion: string | null;
  sessionCount: number | null;
  endpoint: string | null;
}

export interface RexRestartResult {
  /**
   * restarted: a new server instance with the expected version answered on the pinned host.
   * skipped_active_sessions: `server stop --if-idle` refused because something was using the server.
   * restart_pending: the binary on disk is updated but the running server was not restarted.
   * failed: the restart was attempted and could not be verified.
   */
  status: "restarted" | "skipped_active_sessions" | "restart_pending" | "failed";
  note: string | null;
  instanceId: string | null;
  rexVersion: string | null;
}

export interface RestartOptions {
  serviceManager: RexServiceManager;
  expectedHostId: string | null;
  /** Parsed version the restarted server must report, or null to accept any new instance. */
  expectedVersion: string | null;
  previousInstanceId: string | null;
  forceActiveSessions: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface ActiveRexSessions {
  /** Sessions other than the excluded ones and rex-pack's own temporary update sessions. */
  count: number | null;
  unknown: boolean;
  sessionIds: string[];
}

export interface HostRunner {
  /** Inspect every target on the host in one probe run. Never throws; failures land in probeError. */
  probeHost(targets: TargetSpec[], signal?: AbortSignal): Promise<HostInventory>;
  /** Lightweight re-check of one target right before mutating it. */
  preflightTarget(target: TargetSpec, signal?: AbortSignal): Promise<CliProbeInfo | RexServerProbeInfo>;
  execAction(action: ExecAction, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult>;
  /**
   * Parsed version of a target as installed now. For a mise tool, `mise which` is resolved again
   * first, because `mise upgrade` can remove the versioned path the probe saw.
   */
  readTargetVersion(target: TargetSpec, opts?: ReadVersionOptions): Promise<string | null>;
  queryRexStatus(signal?: AbortSignal): Promise<RexStatusInfo | null>;
  queryActiveRexSessions(excludeSessionIds: string[], signal?: AbortSignal): Promise<ActiveRexSessions>;
  restartRexServer(opts: RestartOptions): Promise<RexRestartResult>;
}

export interface ReadVersionOptions {
  miseTool?: string | null;
  binaryPath?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** ExecResult from a remote run, plus a warning when the temporary Rex session may still exist. */
export interface RemoteExecResult extends ExecResult {
  cleanupWarning?: string;
}

/** Environment every update child gets, so nothing waits on a prompt or auto-updates itself. */
export const NONINTERACTIVE_ENV: Readonly<Record<string, string>> = {
  CI: "1",
  NONINTERACTIVE: "1",
  HOMEBREW_NO_AUTO_UPDATE: "1",
  GIT_TERMINAL_PROMPT: "0",
  DEBIAN_FRONTEND: "noninteractive",
  MISE_YES: "1",
  MUSE_LOGIN: "0",
};

/** Label prefix of every temporary Rex session `rex-pack update` creates. */
export const UPDATE_SESSION_PREFIX = "rex-pack-update-";

const DEFAULT_PROBE_TIMEOUT_MS = 120_000;
const DEFAULT_VERSION_TIMEOUT_MS = 30_000;
const CLEANUP_BUDGET_MS = 5_000;
const OUTPUT_TAIL_BYTES = 256 * 1024;
const ACTIVE_JOB_STATUSES = ["launching", "running", "blocked", "waiting"] as const;

// ---------------------------------------------------------------------------------------------------
// Scripts

/**
 * Template tag for shell scripts: keeps backslashes as written, and turns `$\{` into `${` so
 * parameter expansions can be written without clashing with template interpolation.
 */
function sh(strings: TemplateStringsArray, ...values: Array<string | number>): string {
  let out = strings.raw[0]!;
  for (let i = 0; i < values.length; i++) out += String(values[i]) + strings.raw[i + 1]!;
  return out.replaceAll("$\\{", "${").replace(/^\n/, "");
}

/** awk helper: JSON-escape a string without gsub (replacement-string rules differ between awks). */
const AWK_ESC = sh`function esc(s,   i, c, o) { o = ""; for (i = 1; i <= length(s); i++) { c = substr(s, i, 1); if (c == "\\") o = o "\\\\"; else if (c == "\"") o = o "\\\""; else if (c == "\t") o = o "\\t"; else if (c == "\r") o = o "\\r"; else o = o c } return o }`;

const SH_COMMON = sh`
esc_fn='${AWK_ESC}'
b64() {
  if command -v base64 >/dev/null 2>&1; then base64 <"$1"
  elif command -v openssl >/dev/null 2>&1; then openssl base64 <"$1"
  else echo "rex-pack update: base64 is required" >&2; exit 4
  fi
}
frame() {
  printf '\n__RP_UPD_BEGIN_%s__\n' "$1"
  b64 "$2"
  printf '\n__RP_UPD_END_%s__\n' "$1"
}
`;

const PROBE_SCRIPT = SH_COMMON + sh`
# rex-pack update probe. Arguments: NONCE DBCHECK, then groups of five: ID KIND CLI COMMAND CUSTOM.
# Read-only: never runs a mise shim, never runs a custom wrapper, never prints raw ps lines.
nonce=$1
dbcheck=$2
shift 2
case "$nonce" in ''|*[!A-Za-z0-9]*) echo "rex-pack update probe: bad nonce" >&2; exit 2 ;; esac
unset MUSE_LAUNCHER_INSTALL
MUSE_NO_AUTO_UPDATE=1 MUSE_LOGIN=0 MISE_AUTO_INSTALL=0 CI=1 NONINTERACTIVE=1 HOMEBREW_NO_AUTO_UPDATE=1
GIT_TERMINAL_PROMPT=0 DEBIAN_FRONTEND=noninteractive
export MUSE_NO_AUTO_UPDATE MUSE_LOGIN MISE_AUTO_INSTALL CI NONINTERACTIVE HOMEBREW_NO_AUTO_UPDATE GIT_TERMINAL_PROMPT DEBIAN_FRONTEND
self=$$
work=$(mktemp -d 2>/dev/null || mktemp -d -t rpupd 2>/dev/null) || work=""
if [ -z "$work" ] || [ ! -d "$work" ]; then echo "rex-pack update probe: could not create a temp dir" >&2; exit 3; fi
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

js() {
  if [ -z "$1" ]; then printf 'null'; return 0; fi
  printf '%s' "$1" | LC_ALL=C tr -d '\000-\010\013\014\016-\037\177' | LC_ALL=C awk "$esc_fn"'
    BEGIN { ORS = ""; printf "\"" } { if (NR > 1) printf "\\n"; printf "%s", esc($0) } END { printf "\"" }'
}
jn() { case "$1" in ''|*[!0-9]*) printf 'null' ;; *) printf '%s' "$1" ;; esac; }

# bounded SECS OUT CMD...: stdin from /dev/null, stdout to OUT, stderr to OUT.err, killed after SECS.
bounded() {
  b_secs=$1; b_out=$2; shift 2
  "$@" </dev/null >"$b_out" 2>"$b_out.err" &
  b_pid=$!
  ( sleep "$b_secs"; kill -TERM "$b_pid" 2>/dev/null; sleep 2; kill -KILL "$b_pid" 2>/dev/null ) </dev/null >/dev/null 2>&1 &
  b_dog=$!
  wait "$b_pid"
  b_rc=$?
  kill "$b_dog" 2>/dev/null
  return "$b_rc"
}

rp() {
  if command -v realpath >/dev/null 2>&1 && realpath "$1" 2>/dev/null; then return 0; fi
  if readlink -f "$1" 2>/dev/null; then return 0; fi
  printf '%s\n' "$1"
}

is_shim() {
  case "$1" in */mise/shims/*|*/mise/command-wrappers/*) return 0 ;; esac
  case "$2" in */mise) return 0 ;; esac
  return 1
}

# mise_which NAME: the real executable mise would run, without ever running the shim.
mise_which() {
  m_bin=$(command -v mise 2>/dev/null) || return 1
  case "$m_bin" in /*) ;; *) return 1 ;; esac
  bounded 20 "$work/mw" "$m_bin" which "$1" || return 1
  m_path=$(sed -n '1p' "$work/mw")
  case "$m_path" in /*) printf '%s\n' "$m_path" ;; *) return 1 ;; esac
}

# resolve_exe NAME: a runnable path for NAME that is never a mise shim.
resolve_exe() {
  r_p=$(command -v "$1" 2>/dev/null) || return 1
  case "$r_p" in /*) ;; *) return 1 ;; esac
  r_r=$(rp "$r_p")
  if is_shim "$r_p" "$r_r"; then mise_which "$\{1##*/}"; return $?; fi
  printf '%s\n' "$r_p"
}

case "$(uname -s 2>/dev/null)" in Darwin) os=darwin ;; Linux) os=linux ;; FreeBSD) os=freebsd ;; *) os=unknown ;; esac
case "$(uname -m 2>/dev/null)" in arm64|aarch64) arch=arm64 ;; x86_64|amd64) arch=amd64 ;; *) arch=unknown ;; esac

cli_sep=""
probe_cli() {
  c_id=$1; c_cli=$2; c_cmd=$3; c_custom=$4
  c_installed=false; c_resolved=""; c_real=""; c_ver=""; c_shim=false; c_misetool=""; c_npmprefix=""
  c_npmpkg=""; c_npmw=false; c_curnpm=""; c_brew=""; c_piov=""; c_muse=false; c_exe=""
  c_resolved=$(command -v "$c_cmd" 2>/dev/null) || c_resolved=""
  case "$c_resolved" in /*) ;; *) c_resolved="" ;; esac
  if [ -n "$c_resolved" ]; then
    c_real=$(rp "$c_resolved")
    c_exe=$c_resolved
    if is_shim "$c_resolved" "$c_real"; then
      c_shim=true
      if c_exe=$(mise_which "$\{c_cmd##*/}"); then c_installed=true; c_real=$(rp "$c_exe"); else c_exe=""; c_real=""; fi
    else
      c_installed=true
    fi
  fi
  if [ "$c_installed" = true ]; then
    c_misetool=$(printf '%s\n' "$c_real" | sed -n 's|.*/mise/installs/\([^/]*\)/.*|\1|p' | sed -n '1p')
    case "$c_real" in
      */lib/node_modules/*)
        c_npmprefix=$(printf '%s\n' "$c_real" | sed 's|/lib/node_modules/.*||')
        c_rest=$\{c_real#"$c_npmprefix/lib/node_modules/"}
        case "$c_rest" in
          @*) c_npmpkg=$(printf '%s\n' "$c_rest" | cut -d/ -f1-2) ;;
          *) c_npmpkg=$(printf '%s\n' "$c_rest" | cut -d/ -f1) ;;
        esac
        if [ -w "$c_npmprefix/lib/node_modules" ]; then c_npmw=true; fi
        if n_exe=$(resolve_exe npm) && bounded 30 "$work/np" "$n_exe" prefix -g; then c_curnpm=$(sed -n '1p' "$work/np"); fi
        ;;
    esac
    case "$c_real" in
      */Cellar/*) c_brew=$(printf '%s\n' "$c_real" | sed -n 's|.*/Cellar/\([^/]*\)/.*|\1|p' | sed -n '1p') ;;
      */Caskroom/*) c_brew=$(printf '%s\n' "$c_real" | sed -n 's|.*/Caskroom/\([^/]*\)/.*|\1|p' | sed -n '1p') ;;
    esac
    if [ "$c_custom" != 1 ] && [ -n "$c_exe" ]; then
      bounded 20 "$work/ver" "$c_exe" --version
      c_ver=$(cat "$work/ver" "$work/ver.err" 2>/dev/null | sed -n '1,5p' | cut -c 1-200)
    fi
    if [ "$c_cli" = muse ] && [ -f "$c_real" ]; then
      if [ "$(head -c 2 "$c_real" 2>/dev/null)" = '#!' ] && grep -q 'muse-bin' "$c_real" 2>/dev/null; then c_muse=true; fi
    fi
    if [ "$c_cli" = pi ]; then
      if [ -n "$\{PI_SELF_UPDATE_COMMAND:-}" ]; then
        c_piov="PI_SELF_UPDATE_COMMAND"
      elif [ -f "$HOME/.pi/agent/settings.json" ] && grep -q '"selfUpdateCommand"[[:space:]]*:[[:space:]]*"[^"]' "$HOME/.pi/agent/settings.json" 2>/dev/null; then
        c_piov="selfUpdateCommand in ~/.pi/agent/settings.json"
      fi
    fi
  fi
  {
    printf '%s%s:{"installed":%s,"resolvedPath":%s,"realPath":%s,"versionRaw":%s,"isMiseShim":%s,' \
      "$cli_sep" "$(js "$c_id")" "$c_installed" "$(js "$c_resolved")" "$(js "$c_real")" "$(js "$c_ver")" "$c_shim"
    printf '"miseTool":%s,"npmPrefix":%s,"currentNpmGlobalPrefix":%s,"npmPackage":%s,"npmPrefixWritable":%s,' \
      "$(js "$c_misetool")" "$(js "$c_npmprefix")" "$(js "$c_curnpm")" "$(js "$c_npmpkg")" "$c_npmw"
    printf '"brewFormula":%s,"piSelfUpdateOverride":%s,"isMuseLauncher":%s,"customWrapper":%s}' \
      "$(js "$c_brew")" "$(js "$c_piov")" "$c_muse" "$([ "$c_custom" = 1 ] && echo true || echo false)"
  } >>"$work/clis"
  cli_sep=","
}

jkey() {
  tr ',{}[' '\n\n\n\n' <"$2" | sed -n 's/^[[:space:]]*"'"$1"'"[[:space:]]*:[[:space:]]*"\{0,1\}\([^",]*\)"\{0,1\}[[:space:]]*$/\1/p' | sed -n '1p'
}

probe_rex() {
  r_cmd=$(resolve_exe rex) || r_cmd=""
  r_pathreal=""; [ -n "$r_cmd" ] && r_pathreal=$(rp "$r_cmd")
  r_pid=""; r_inst=""; r_host=""; r_rver=""; r_sess=""; r_status=false; r_running=""; r_runreal=""
  if [ -n "$r_cmd" ] && bounded 15 "$work/rs" "$r_cmd" server status --json --autostart=false; then
    r_status=true
    r_pid=$(jkey pid "$work/rs"); r_inst=$(jkey instance_id "$work/rs"); r_host=$(jkey host_id "$work/rs")
    r_rver=$(jkey rex_version "$work/rs"); r_sess=$(jkey session_count "$work/rs")
  fi
  case "$r_pid" in ''|*[!0-9]*) r_pid="" ;; esac
  if [ -n "$r_pid" ]; then
    if [ -e "/proc/$r_pid/exe" ]; then r_running=$(readlink "/proc/$r_pid/exe" 2>/dev/null | sed 's/ (deleted)$//'); fi
    if [ -z "$r_running" ]; then r_running=$(ps -p "$r_pid" -o comm= 2>/dev/null | sed -n '1p'); fi
    case "$r_running" in /*) r_runreal=$(rp "$r_running") ;; *) r_running="" ;; esac
  fi
  r_bin=$r_runreal
  if [ -z "$r_bin" ] || [ ! -x "$r_bin" ]; then r_bin=$r_cmd; fi
  r_dver=""
  if [ -n "$r_bin" ] && bounded 15 "$work/rv" "$r_bin" version; then r_dver=$(sed -n '1p' "$work/rv" | cut -c 1-200); fi
  r_v=$r_rver; [ -n "$r_v" ] || r_v=$r_dver
  case "$r_v" in *-preview*) r_chan=preview ;; *-snapshot*) r_chan=snapshot ;; '') r_chan="" ;; *) r_chan=stable ;; esac
  r_app=false
  case "$r_runreal|$r_running" in *"/Rex Server.app/"*|*"/Rex.app/"*) r_app=true ;; esac
  r_svc=none; r_unit=""
  if [ "$r_app" = true ]; then r_svc=rex-app
  elif [ "$os" = darwin ] && [ -f "$HOME/Library/LaunchAgents/com.superlogical.rex.server.plist" ]; then
    r_svc=launchd; r_unit="$HOME/Library/LaunchAgents/com.superlogical.rex.server.plist"
  elif [ "$os" = linux ] && [ -f "$HOME/.config/systemd/user/rex.service" ]; then
    r_svc=systemd-user; r_unit="$HOME/.config/systemd/user/rex.service"
  fi
  if [ -n "$r_unit" ] && [ -n "$r_runreal" ]; then
    r_hrel="%h$\{r_runreal#"$HOME"}"
    if ! grep -qF "$r_runreal" "$r_unit" 2>/dev/null && ! grep -qF "$r_running" "$r_unit" 2>/dev/null \
      && ! grep -qF "$r_hrel" "$r_unit" 2>/dev/null; then r_svc=unknown; fi
  fi
  r_brew=""
  case "$r_runreal" in
    */Cellar/rex/*) if b_exe=$(resolve_exe brew) && bounded 30 "$work/bl" "$b_exe" list --versions rex; then r_brew=rex; fi ;;
  esac
  r_sys=false
  if [ -n "$r_runreal" ]; then
    case "$r_runreal" in
      "$HOME"/*) ;;
      *)
        if command -v dpkg >/dev/null 2>&1 && bounded 10 "$work/pk" dpkg -S "$r_runreal"; then r_sys=true
        elif command -v rpm >/dev/null 2>&1 && bounded 10 "$work/pk" rpm -qf "$r_runreal"; then r_sys=true
        elif command -v pacman >/dev/null 2>&1 && bounded 10 "$work/pk" pacman -Qo "$r_runreal"; then r_sys=true
        elif command -v apk >/dev/null 2>&1 && bounded 10 "$work/pk" apk info --who-owns "$r_runreal"; then r_sys=true
        fi
        ;;
    esac
  fi
  r_w=false
  if [ -n "$r_runreal" ] && [ -w "$r_runreal" ] && [ -w "$(dirname "$r_runreal")" ]; then r_w=true; fi
  r_match=false
  if [ -n "$r_runreal" ] && [ "$r_runreal" = "$r_pathreal" ]; then r_match=true; fi
  r_inst_ok=false
  if [ -n "$r_cmd" ] || [ "$r_status" = true ]; then r_inst_ok=true; fi
  printf '{"installed":%s,"statusOk":%s,"hostId":%s,"instanceId":%s,"runningVersion":%s,"diskVersion":%s,' \
    "$r_inst_ok" "$r_status" "$(js "$r_host")" "$(js "$r_inst")" "$(js "$r_rver")" "$(js "$r_dver")"
  printf '"runningBinaryPath":%s,"pathBinaryPath":%s,"channel":%s,"isRexAppManaged":%s,"serviceManager":"%s",' \
    "$(js "$r_runreal")" "$(js "$r_pathreal")" "$(js "$r_chan")" "$r_app" "$r_svc"
  printf '"brewFormula":%s,"isSystemPackage":%s,"binaryWritable":%s,"binaryMatchesRunning":%s,"sessionCount":%s}' \
    "$(js "$r_brew")" "$r_sys" "$r_w" "$r_match" "$(jn "$r_sess")"
}

want_rex=false
: >"$work/clis"
: >"$work/targets"
while [ $# -ge 5 ]; do
  if [ "$2" = rex-server ]; then
    want_rex=true
  else
    probe_cli "$1" "$3" "$4" "$5"
    printf '%s\t%s\t%s\t%s\n' "$1" "$3" "$\{4##*/}" "$5" >>"$work/targets"
  fi
  shift 5
done

# In-use processes, classified here so raw command lines never leave this host.
ps_ok=false
if ps -axo pid=,ppid=,args= >"$work/ps" 2>/dev/null; then ps_ok=true
elif ps -eo pid=,ppid=,args= >"$work/ps" 2>/dev/null; then ps_ok=true
fi
ps_counts='{}'
if [ "$ps_ok" = true ]; then
  ps_counts=$(LC_ALL=C awk -v self="$self" "$esc_fn"'
    function base(p,   n) { n = p; sub(/.*\//, "", n); return n }
    function cls(a0, a1,   b, i1) {
      b = base(a0)
      i1 = (b ~ /^(node|nodejs|bun|deno|python[0-9.]*)$/) ? a1 : ""
      if (b == "claude" || a0 ~ /\/claude\/versions\// || i1 ~ /@anthropic-ai\/claude-code\//) return "claude"
      if (b == "codex" || b ~ /^codex-(x86_64|aarch64)/ || base(i1) == "codex.js" || i1 ~ /@openai\/codex\//) return "codex"
      if (b == "agy" || b ~ /^antigravity(-cli)?$/) return "agy"
      if (b == "pi" || i1 ~ /\/dist\/bundle\/cli\.js$/ || i1 ~ /pi-coding-agent\//) return "pi"
      if (b == "grok" || b ~ /^grok-[0-9]/) return "grok"
      if (b == "muse" || b ~ /^muse-bin/) return "muse"
      return ""
    }
    BEGIN { nt = 0 }
    FILENAME == ARGV[1] { split($0, f, "\t"); tid[nt] = f[1]; tcli[nt] = f[2]; tbase[nt] = f[3]; tcustom[nt] = f[4]; nt++; next }
    {
      if ($1 == self || $2 == self) next
      a0 = $3; a1 = $4; b0 = base(a0)
      if (b0 == "rex-pack" || (b0 ~ /^(node|nodejs|bun|deno)$/ && a1 ~ /rex-pack/)) next
      if ($0 ~ /--chrome-native-host/ || $0 ~ /\.app\/Contents\// || $0 ~ /Crashpad|ShipIt|ChatGPT for Chrome|Grok Bot/) next
      c = cls(a0, a1)
      for (i = 0; i < nt; i++) {
        if (tcustom[i] == "1") { if (b0 == tbase[i]) count[i]++ }
        else if (c != "" && tcli[i] == c) count[i]++
      }
    }
    END { ORS = ""; printf "{"; sep = ""; for (i = 0; i < nt; i++) if (count[i] > 0) { printf "%s\"%s\":%d", sep, esc(tid[i]), count[i]; sep = "," } printf "}" }
  ' "$work/targets" "$work/ps") || { ps_ok=false; ps_counts='{}'; }
fi
rm -f "$work/ps"

# Active rex-pack jobs, read-only. Current schema has worker_name; older ones only provider.
jobs_state=skipped
jobs_names='{}'
if [ "$dbcheck" = 1 ]; then
  jobs_db="$\{REX_PACK_STATE_DIR:-$\{XDG_STATE_HOME:-$HOME/.local/state}/rex-pack}/jobs.sqlite"
  jobs_where="WHERE status IN ('launching','running','blocked','waiting')"
  if [ ! -e "$jobs_db" ]; then jobs_state=absent
  elif ! command -v sqlite3 >/dev/null 2>&1; then jobs_state=no_sqlite
  elif bounded 15 "$work/jobs" sqlite3 -readonly -cmd ".timeout 3000" "$jobs_db" "SELECT COALESCE(worker_name, provider) FROM jobs $jobs_where;"; then jobs_state=ok
  elif bounded 15 "$work/jobs" sqlite3 -readonly -cmd ".timeout 3000" "$jobs_db" "SELECT provider FROM jobs $jobs_where;"; then jobs_state=ok
  else jobs_state=unreadable
  fi
  if [ "$jobs_state" = ok ]; then
    jobs_names=$(LC_ALL=C awk "$esc_fn"'
      NF > 0 { n[$0]++ }
      END { ORS = ""; printf "{"; sep = ""; for (k in n) { printf "%s\"%s\":%d", sep, esc(k), n[k]; sep = "," } printf "}" }
    ' "$work/jobs") || { jobs_state=unreadable; jobs_names='{}'; }
  fi
fi

if [ "$want_rex" = true ]; then probe_rex >"$work/rex.json"; else printf 'null' >"$work/rex.json"; fi

{
  printf '{"v":1,"os":"%s","arch":"%s","clis":{' "$os" "$arch"
  cat "$work/clis"
  printf '},"ps":{"ok":%s,"counts":%s},"jobs":{"state":"%s","names":%s},"rex":' "$ps_ok" "$ps_counts" "$jobs_state" "$jobs_names"
  cat "$work/rex.json"
  printf '}'
} >"$work/result.json"
frame "$nonce" "$work/result.json"
`;

/**
 * The on-host probe: a fixed POSIX `/bin/sh` script. Run it as
 * `/bin/sh -c SCRIPT NAME NONCE DBCHECK [ID KIND CLI COMMAND CUSTOM]...`, so target names only ever
 * arrive as positional arguments. It prints one sentinel-framed base64 JSON document; read it back
 * with `extractFramedJson(output, NONCE)`. Needs no jq or python.
 */
export function buildProbeScript(): string {
  return PROBE_SCRIPT;
}

const ARCHIVE_SCRIPT = sh`
# rex-pack update: install the official Rex release archive. Arguments: MANIFEST_URL OS ARCH DEST.
# The destination is replaced only after the download and SHA-256 check both succeed.
url=$1; os=$2; arch=$3; dest=$4
fail() { printf 'rex update: %s\n' "$1" >&2; exit 1; }
if [ -z "$url" ] || [ -z "$os" ] || [ -z "$arch" ] || [ -z "$dest" ]; then fail "missing arguments"; fi
case "$dest" in /*) ;; *) fail "destination must be an absolute path" ;; esac
command -v curl >/dev/null 2>&1 || fail "curl is required"
dir=$(dirname "$dest")
if [ ! -d "$dir" ] || [ ! -w "$dir" ]; then fail "cannot write to $dir"; fi
work=$(mktemp -d "$dir/.rex-update.XXXXXX" 2>/dev/null) || fail "could not create a temp dir beside $dest"
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
curl -fsSL --connect-timeout 20 --retry 2 -o "$work/manifest.json" "$url" || fail "could not download the release manifest"
exts=""
if command -v tar >/dev/null 2>&1; then exts="tar.gz"; fi
if command -v unzip >/dev/null 2>&1; then exts="$exts zip"; fi
[ -n "$exts" ] || fail "tar or unzip is required"
if command -v python3 >/dev/null 2>&1; then
  python3 -I -c '
import json, sys
m = json.load(open(sys.argv[1]))
os_, arch, exts = sys.argv[2], sys.argv[3], sys.argv[4:]
arts = [a for a in (m.get("artifacts") or []) if a.get("os") == os_ and a.get("arch") == arch]
for ext in exts:
    for a in arts:
        if str(a.get("filename") or a.get("downloadUrl") or "").endswith("." + ext):
            print(m.get("version") or ""); print(a.get("sha256") or ""); print(a.get("downloadUrl") or "")
            sys.exit(0)
sys.exit(1)
' "$work/manifest.json" "$os" "$arch" $exts >"$work/pick" || fail "no $os-$arch archive in the release manifest"
elif command -v node >/dev/null 2>&1; then
  node -e '
const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const [os, arch, ...exts] = process.argv.slice(2);
const arts = (m.artifacts || []).filter((a) => a.os === os && a.arch === arch);
for (const ext of exts) for (const a of arts) {
  if (String(a.filename || a.downloadUrl || "").endsWith("." + ext)) {
    console.log(m.version || ""); console.log(a.sha256 || ""); console.log(a.downloadUrl || ""); process.exit(0);
  }
}
process.exit(1);
' "$work/manifest.json" "$os" "$arch" $exts >"$work/pick" || fail "no $os-$arch archive in the release manifest"
elif command -v jq >/dev/null 2>&1; then
  jq -r --arg os "$os" --arg arch "$arch" --arg exts "$exts" '
    . as $m | [ ($exts | split(" ") | map(select(. != "")))[] as $e | ($m.artifacts // [])[]
      | select(.os == $os and .arch == $arch and (((.filename // .downloadUrl) // "") | endswith("." + $e))) ]
    | if length == 0 then error("none") else .[0] as $a | ($m.version // ""), ($a.sha256 // ""), ($a.downloadUrl // "") end
  ' "$work/manifest.json" >"$work/pick" 2>/dev/null || fail "no $os-$arch archive in the release manifest"
else
  fail "python3, node, or jq is required to read the release manifest"
fi
version=$(sed -n '1p' "$work/pick")
sha=$(sed -n '2p' "$work/pick" | tr 'ABCDEF' 'abcdef')
dl=$(sed -n '3p' "$work/pick")
[ -n "$version" ] || fail "the release manifest has no version"
case "$sha" in ''|*[!0-9a-f]*) fail "the release manifest has no valid SHA-256" ;; esac
[ "$(printf '%s' "$sha" | wc -c | tr -d ' ')" = 64 ] || fail "the release manifest has no valid SHA-256"
case "$dl" in *.tar.gz) kind=tar ;; *.zip) kind=zip ;; *) fail "unknown archive type" ;; esac
current=""
if [ -x "$dest" ]; then current=$("$dest" version </dev/null 2>/dev/null | sed -n '1p'); fi
case " $current " in *" $version "*) printf 'rex is already at %s\n' "$version"; printf 'version=%s\n' "$version"; exit 0 ;; esac
curl -fsSL --connect-timeout 20 --retry 2 -o "$work/archive" "$dl" || fail "download failed; $dest was not changed"
if command -v shasum >/dev/null 2>&1; then got=$(shasum -a 256 "$work/archive" | awk '{ print $1 }')
elif command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$work/archive" | awk '{ print $1 }')
elif command -v openssl >/dev/null 2>&1; then got=$(openssl dgst -sha256 "$work/archive" | sed 's/.*= *//')
else fail "no SHA-256 tool (shasum, sha256sum, or openssl); $dest was not changed"
fi
[ "$got" = "$sha" ] || fail "SHA-256 mismatch for the downloaded archive; $dest was not changed"
mkdir "$work/x" || fail "could not create an extraction dir"
if [ "$kind" = tar ]; then tar -xzf "$work/archive" -C "$work/x" || fail "could not extract the archive; $dest was not changed"
else unzip -q "$work/archive" -d "$work/x" || fail "could not extract the archive; $dest was not changed"
fi
new=$(find "$work/x" -type f -name rex | sed -n '1p')
[ -n "$new" ] || fail "the archive has no rex binary; $dest was not changed"
chmod 755 "$new" || fail "could not mark the new binary executable"
"$new" version </dev/null >/dev/null 2>&1 || fail "the downloaded rex does not run; $dest was not changed"
mv -f "$new" "$dest" || fail "could not replace $dest"
printf 'installed rex %s at %s\n' "$version" "$dest"
printf 'version=%s\n' "$version"
`;

/**
 * Fixed POSIX script that installs a Rex release archive. Positional arguments:
 * `$1` manifest URL, `$2` os, `$3` arch, `$4` destination path. Downloads beside the destination so
 * the final `mv` is an atomic rename, and leaves the destination untouched on any failure.
 */
export function buildRexArchiveUpdateScript(): string {
  return ARCHIVE_SCRIPT;
}

const REMOTE_WRAPPER = SH_COMMON + sh`
# rex-pack update remote wrapper. Arguments: NONCE TIMEOUT_SECS CWD COMMAND [ARG]...
# Runs COMMAND off the pane's terminal with a host-side watchdog, so the child dies on time even if
# the Rex connection that started it is gone. Prints framed stdout, stderr, and the exit status.
nonce=$1; secs=$2; cwd=$3
shift 3
case "$nonce" in ''|*[!A-Za-z0-9]*) echo "rex-pack update: bad nonce" >&2; exit 2 ;; esac
case "$secs" in ''|*[!0-9]*) secs=180 ;; esac
work=$(mktemp -d 2>/dev/null || mktemp -d -t rpupd 2>/dev/null) || work=""
if [ -z "$work" ] || [ ! -d "$work" ]; then echo "rex-pack update: could not create a temp dir" >&2; exit 3; fi
rc=0; to=false
: >"$work/out"; : >"$work/err"
if [ -n "$cwd" ] && ! cd "$cwd" 2>"$work/err"; then
  rc=126
else
  set -m 2>/dev/null
  "$@" </dev/null >"$work/out" 2>"$work/err" &
  pid=$!
  ( sleep "$secs"; : >"$work/timedout"; kill -TERM -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
    sleep 5; kill -KILL -"$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null ) </dev/null >/dev/null 2>&1 &
  dog=$!
  set +m 2>/dev/null
  trap 'kill -TERM -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null' HUP INT TERM
  wait "$pid"; rc=$?
  while kill -0 "$pid" 2>/dev/null; do wait "$pid"; rc=$?; done
  trap - HUP INT TERM
  kill -TERM -"$dog" 2>/dev/null || kill -TERM "$dog" 2>/dev/null
  if [ -f "$work/timedout" ]; then to=true; rc=124; fi
fi
tail -c ${OUTPUT_TAIL_BYTES} "$work/out" >"$work/out.tail"
tail -c ${OUTPUT_TAIL_BYTES} "$work/err" >"$work/err.tail"
printf '{"exitCode":%s,"timedOut":%s}' "$rc" "$to" >"$work/meta"
frame "$nonce"o "$work/out.tail"
frame "$nonce"e "$work/err.tail"
frame "$nonce"x "$work/meta"
rm -rf "$work"
exit "$rc"
`;

/** The fixed wrapper `RexRemoteRunner` runs in each temporary Rex session. */
export function buildRemoteWrapperScript(): string {
  return REMOTE_WRAPPER;
}

// ---------------------------------------------------------------------------------------------------
// Frames

const frameMarkers = (nonce: string): [string, string] => [`__RP_UPD_BEGIN_${nonce}__`, `__RP_UPD_END_${nonce}__`];

/**
 * Decode the last complete frame for `nonce` in captured output. Shell banners and other noise around
 * the frame are ignored, and every whitespace character inside it (hard-wrapped base64, terminal
 * soft wraps, CRs) is dropped before decoding. Returns null for a missing or damaged frame.
 */
export function extractFramedText(output: string, nonce: string): string | null {
  const [begin, end] = frameMarkers(nonce);
  const endIdx = output.lastIndexOf(end);
  if (endIdx < 0) return null;
  const beginIdx = output.lastIndexOf(begin, endIdx);
  if (beginIdx < 0) return null;
  const body = output.slice(beginIdx + begin.length, endIdx).replace(/\s+/g, "");
  if (body.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(body)) return null;
  const bytes = Buffer.from(body, "base64");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Parse the JSON document in the last complete frame for `nonce`, or null when absent or damaged. */
export function extractFramedJson(output: string, nonce: string): unknown {
  const text = extractFramedText(output, nonce);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function newNonce(): string {
  return randomBytes(8).toString("hex");
}

// ---------------------------------------------------------------------------------------------------
// Probe output -> inventory

type Raw = Record<string, unknown>;

const isObj = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const bool = (v: unknown): boolean => v === true;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

interface JobCheck {
  state: "ok" | "absent" | "no_sqlite" | "unreadable" | "skipped";
  names: Record<string, number>;
}

function emptyCli(probeError?: string): CliProbeInfo {
  return {
    ...(probeError === undefined ? {} : { probeError }),
    installed: false, resolvedPath: null, realPath: null, versionRaw: null, isMiseShim: false, miseTool: null,
    npmPrefix: null, currentNpmGlobalPrefix: null, npmPackage: null, npmPrefixWritable: false, brewFormula: null,
    piSelfUpdateOverride: null, isMuseLauncher: false, inUse: false, inUseReason: null, inUseUnknown: false,
  };
}

function emptyRex(os: RexServerProbeInfo["os"], arch: RexServerProbeInfo["arch"], probeError?: string): RexServerProbeInfo {
  return {
    ...(probeError === undefined ? {} : { probeError }),
    installed: false, runningVersion: null, diskVersion: null, runningBinaryPath: null, pathBinaryPath: null,
    instanceId: null, hostId: null, channel: null, os, arch, isRexAppManaged: false, brewFormula: null,
    isSystemPackage: false, binaryWritable: false, binaryMatchesRunning: false, serviceManager: "unknown",
    activeSessions: null, sessionStateUnknown: true,
  };
}

const OS_VALUES = ["darwin", "linux", "freebsd", "unknown"] as const;
const ARCH_VALUES = ["arm64", "amd64", "unknown"] as const;
const SERVICE_VALUES: readonly RexServiceManager[] = ["launchd", "systemd-user", "rex-app", "none", "unknown"];

function pick<T extends string>(values: readonly T[], v: unknown, fallback: T): T {
  return typeof v === "string" && (values as readonly string[]).includes(v) ? (v as T) : fallback;
}

/** Job worker names and providers that count against a target. */
function jobMatchesTarget(name: string, target: TargetSpec): boolean {
  const key = name.toLowerCase();
  if (key === target.id.toLowerCase() || target.aliases.some((a) => a.toLowerCase() === key)) return true;
  return !target.customWrapper && target.cli !== null && key === target.cli;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "es"}`;
}

/** Turn the probe's raw JSON into inventory. `jobs` overrides the probe's own job check (local hosts). */
export function inventoryFromProbe(
  raw: unknown, targets: TargetSpec[], hostLabel: string, opts: { jobs?: JobCheck; ownSessions?: number } = {},
): HostInventory {
  if (!isObj(raw) || raw.v !== 1 || !isObj(raw.clis)) {
    return failedInventory(targets, hostLabel, "the host probe returned no readable result");
  }
  const os = pick(OS_VALUES, raw.os, "unknown");
  const arch = pick(ARCH_VALUES, raw.arch, "unknown");
  const ps = isObj(raw.ps) ? raw.ps : {};
  const psOk = ps.ok === true;
  const counts = isObj(ps.counts) ? ps.counts : {};
  let jobs: JobCheck;
  if (opts.jobs) jobs = opts.jobs;
  else {
    const rj = isObj(raw.jobs) ? raw.jobs : {};
    const state = pick(["ok", "absent", "no_sqlite", "unreadable", "skipped"] as const, rj.state, "unreadable");
    const names: Record<string, number> = {};
    if (isObj(rj.names)) for (const [k, v] of Object.entries(rj.names)) if (typeof v === "number") names[k] = v;
    jobs = { state, names };
  }

  const clis: Record<string, CliProbeInfo> = {};
  for (const target of targets) {
    if (target.kind !== "cli") continue;
    const c = raw.clis[target.id];
    if (!isObj(c)) {
      clis[target.id] = emptyCli("the probe did not report this target");
      continue;
    }
    const processes = num(counts[target.id]) ?? 0;
    let jobCount = 0;
    for (const [name, n] of Object.entries(jobs.names)) if (jobMatchesTarget(name, target)) jobCount += n;
    const reasons: string[] = [];
    if (processes > 0) reasons.push(`${plural(processes, "running process")}`);
    if (jobCount > 0) reasons.push(`${jobCount} active rex-pack job${jobCount === 1 ? "" : "s"}`);
    clis[target.id] = {
      installed: bool(c.installed),
      resolvedPath: str(c.resolvedPath),
      realPath: str(c.realPath),
      versionRaw: c.versionRaw === null || c.versionRaw === undefined ? null : redactSecrets(String(c.versionRaw)),
      isMiseShim: bool(c.isMiseShim),
      miseTool: str(c.miseTool),
      npmPrefix: str(c.npmPrefix),
      currentNpmGlobalPrefix: str(c.currentNpmGlobalPrefix),
      npmPackage: str(c.npmPackage),
      npmPrefixWritable: bool(c.npmPrefixWritable),
      brewFormula: str(c.brewFormula),
      piSelfUpdateOverride: str(c.piSelfUpdateOverride),
      isMuseLauncher: bool(c.isMuseLauncher),
      inUse: reasons.length > 0,
      inUseReason: reasons.length > 0 ? reasons.join(", ") : null,
      inUseUnknown: !psOk || jobs.state === "unreadable",
      ...(bool(c.customWrapper) ? { customWrapper: true } : {}),
    };
  }

  let rexServer = emptyRex(os, arch, "not probed");
  let hostId: string | null = null;
  if (isObj(raw.rex)) {
    const r = raw.rex;
    hostId = str(r.hostId);
    const sessions = num(r.sessionCount);
    const statusOk = r.statusOk === true;
    rexServer = {
      installed: bool(r.installed),
      runningVersion: str(r.runningVersion),
      diskVersion: str(r.diskVersion),
      runningBinaryPath: str(r.runningBinaryPath),
      pathBinaryPath: str(r.pathBinaryPath),
      instanceId: str(r.instanceId),
      hostId,
      channel: str(r.channel),
      os,
      arch,
      isRexAppManaged: bool(r.isRexAppManaged),
      brewFormula: str(r.brewFormula),
      isSystemPackage: bool(r.isSystemPackage),
      binaryWritable: bool(r.binaryWritable),
      binaryMatchesRunning: bool(r.binaryMatchesRunning),
      serviceManager: pick(SERVICE_VALUES, r.serviceManager, "unknown"),
      activeSessions: sessions === null ? null : Math.max(0, sessions - (opts.ownSessions ?? 0)),
      sessionStateUnknown: !statusOk || sessions === null,
    };
  }
  return { hostId, hostLabel, os, arch, clis, rexServer };
}

function failedInventory(targets: TargetSpec[], hostLabel: string, error: string): HostInventory {
  const clis: Record<string, CliProbeInfo> = {};
  for (const t of targets) if (t.kind === "cli") clis[t.id] = emptyCli(error);
  return {
    hostId: null, hostLabel, os: "unknown", arch: "unknown", clis,
    rexServer: emptyRex("unknown", "unknown", error), probeError: error,
  };
}

function probeArgs(nonce: string, dbCheck: boolean, targets: TargetSpec[]): string[] {
  const args = [nonce, dbCheck ? "1" : "0"];
  for (const t of targets) {
    args.push(t.id, t.kind, t.cli ?? "-", t.command, t.customWrapper ? "1" : "0");
  }
  return args;
}

/** Read the local jobs database without writing to it. Legacy schemas fall back to `provider`. */
export function localActiveJobs(dbPath = join(stateRoot(), "jobs.sqlite")): JobCheck {
  if (!existsSync(dbPath)) return { state: "absent", names: {} };
  const names: Record<string, number> = {};
  const add = (name: string | null | undefined): void => {
    if (name) names[name] = (names[name] ?? 0) + 1;
  };
  try {
    const store = Store.readOnly(dbPath);
    try {
      for (const job of store.list()) {
        if ((ACTIVE_JOB_STATUSES as readonly string[]).includes(job.status)) add(job.worker_name ?? job.provider);
      }
      return { state: "ok", names };
    } finally {
      store.close();
    }
  } catch { /* fall through to a raw read for older or partly unreadable rows */ }
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 3000 });
    try {
      const cols = new Set(db.prepare("PRAGMA table_info(jobs)").all().map((c) => String(c.name)));
      if (!cols.has("status") || !cols.has("provider")) return { state: "unreadable", names: {} };
      const nameExpr = cols.has("worker_name") ? "COALESCE(worker_name, provider)" : "provider";
      const placeholders = ACTIVE_JOB_STATUSES.map(() => "?").join(", ");
      const rows = db.prepare(`SELECT ${nameExpr} AS name FROM jobs WHERE status IN (${placeholders})`).all(...ACTIVE_JOB_STATUSES);
      for (const row of rows) add(typeof row.name === "string" ? row.name : null);
      return { state: "ok", names };
    } finally {
      db.close();
    }
  } catch {
    return { state: "unreadable", names: {} };
  }
}

// ---------------------------------------------------------------------------------------------------
// Local children

const EMPTY_RESULT = (started: number, extra: Partial<ExecResult> = {}): ExecResult => ({
  exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: false, durationMs: Date.now() - started, ...extra,
});

class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  private readonly cap: number;
  constructor(cap: number) {
    this.cap = cap;
  }
  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.cap && this.chunks.length > 1) this.size -= this.chunks.shift()!.length;
  }
  text(): string {
    const all = Buffer.concat(this.chunks);
    return all.subarray(Math.max(0, all.length - this.cap)).toString("utf8");
  }
}

/**
 * Run one command as a supervised process group: stdin closed, output kept (last 256 KiB per stream),
 * and the whole group killed on timeout or abort.
 */
export function runSupervisedCommand(
  file: string, args: string[], opts: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number; signal?: AbortSignal },
): Promise<ExecResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    if (opts.signal?.aborted) return resolve(EMPTY_RESULT(started, { aborted: true }));
    let sup: SupervisedChild;
    try {
      sup = spawnSupervised(file, args, { cwd: opts.cwd, env: opts.env, pipeStdin: false });
    } catch (error) {
      return resolve(EMPTY_RESULT(started, { stderr: String(error) }));
    }
    const out = new TailBuffer(OUTPUT_TAIL_BYTES);
    const err = new TailBuffer(OUTPUT_TAIL_BYTES);
    let finished = false;
    let timedOut = false;
    let aborted = false;
    let code: number | null = null;
    let spawnError: string | undefined;
    let drain: NodeJS.Timeout | undefined;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (drain) clearTimeout(drain);
      opts.signal?.removeEventListener("abort", onAbort);
      sup.stdout.removeAllListeners("data");
      sup.stderr.removeAllListeners("data");
      sup.stdout.resume();
      sup.stderr.resume();
      void sup.reap().catch(() => {}).finally(() => {
        sup.stdout.destroy();
        sup.stderr.destroy();
        resolve({
          exitCode: timedOut || aborted ? null : code,
          stdout: out.text(),
          stderr: spawnError ? `${err.text()}${spawnError}` : err.text(),
          timedOut,
          aborted,
          durationMs: Date.now() - started,
        });
      });
    };
    const onAbort = (): void => {
      aborted = true;
      finish();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      finish();
    }, Math.max(1, opts.timeoutMs));
    sup.child.on("error", (e) => { spawnError = String(e); });
    sup.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    sup.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    sup.stdout.on("error", () => {});
    sup.stderr.on("error", () => {});
    let ended = 0;
    let commandDone = false;
    const streamEnded = (): void => {
      ended++;
      if (ended === 2 && commandDone) finish();
    };
    sup.stdout.on("end", streamEnded);
    sup.stderr.on("end", streamEnded);
    void sup.ended.then((status) => {
      code = status;
      commandDone = true;
      if (ended === 2) finish();
      else drain = setTimeout(finish, 150);
    });
  });
}

function childEnv(base: NodeJS.ProcessEnv, changes: Record<string, string | null> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!k.startsWith("REX_PACK_") && v !== undefined) env[k] = v;
  for (const [k, v] of Object.entries({ ...NONINTERACTIVE_ENV, ...changes })) {
    if (v === null) delete env[k];
    else env[k] = v;
  }
  return env;
}

/** A RexExec that runs the local `rex` CLI as a supervised child. */
export function localRexExec(opts: { rexPath?: string; env?: NodeJS.ProcessEnv } = {}): RexExec {
  return {
    runRex(args, o = {}) {
      return runSupervisedCommand(opts.rexPath ?? "rex", args, {
        env: childEnv(opts.env ?? process.env), cwd: homedir(), timeoutMs: o.timeoutMs ?? 30_000,
        ...(o.signal ? { signal: o.signal } : {}),
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// Rex server restart

export interface RestartDeps {
  /** Run `rex` against the target host (already scoped with `-S` for a remote host). */
  rex(args: string[], opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult>;
  /** Run a command on the target host (for the supervisor handoff). */
  exec(action: ExecAction, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult>;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  now?(): number;
  pollIntervalMs?: number;
}

const LAUNCHD_LABEL = "com.superlogical.rex.server";

/** Supervisor command that restarts the server from outside its own process tree. */
function supervisorHandoff(manager: RexServiceManager): ExecAction | null {
  if (manager === "launchd") {
    return { kind: "argv", file: "/bin/sh", args: ["-c", `exec launchctl kickstart -k "gui/$(id -u)/${LAUNCHD_LABEL}"`] };
  }
  if (manager === "systemd-user") {
    return {
      kind: "argv",
      file: "systemd-run",
      args: ["--user", "--collect", "--quiet", "systemctl", "--user", "restart", "rex.service"],
    };
  }
  return null;
}

function parseStatus(stdout: string): RexStatusInfo | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isObj(raw)) return null;
  return {
    hostId: str(raw.host_id),
    instanceId: str(raw.instance_id),
    rexVersion: str(raw.rex_version),
    sessionCount: num(raw.session_count),
    endpoint: str(raw.endpoint),
  };
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return redactSecrets(line.replace(/^Error:\s*/i, "")).slice(0, 300);
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(() => { signal?.removeEventListener("abort", done); resolve(); }, ms);
    const done = (): void => { clearTimeout(t); resolve(); };
    signal?.addEventListener("abort", done, { once: true });
  });

/**
 * Restart a Rex server safely.
 *
 * Unforced: `server stop --if-idle` is the atomic idle guard; a refusal means a session or client is
 * using the server, so nothing is interrupted. Forced: hand off to a supervisor that survives the
 * stop (launchd kickstart, or systemctl through systemd-run so it runs outside the server's tree).
 * Either way, success means the pinned host answers with a new instance ID and the expected version.
 * Without a surviving supervisor the server is left running and the restart is reported pending.
 */
export async function restartRexServer(deps: RestartDeps, opts: RestartOptions): Promise<RexRestartResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const pollMs = deps.pollIntervalMs ?? 1000;
  const deadline = now() + opts.timeoutMs;
  const remaining = (): number => Math.max(0, deadline - now());
  const sig = opts.signal ? { signal: opts.signal } : {};
  const result = (status: RexRestartResult["status"], note: string | null, s?: RexStatusInfo | null): RexRestartResult => ({
    status, note, instanceId: s?.instanceId ?? null, rexVersion: s?.rexVersion ?? null,
  });
  const handoff = supervisorHandoff(opts.serviceManager);
  if (handoff === null) {
    return result("restart_pending",
      "no supervisor (launchd or systemd) would start the server again, so it was left running; restart it to finish");
  }

  if (!opts.forceActiveSessions) {
    const stop = await deps.rex(["server", "stop", "--if-idle"], { timeoutMs: Math.min(remaining(), 30_000), ...sig });
    if (stop.aborted) return result("failed", "cancelled before the server stopped");
    if (stop.exitCode === 1 && !stop.transportError) {
      return result("skipped_active_sessions",
        `server is in use, so it was not stopped${firstLine(stop.stderr || stop.stdout) ? `: ${firstLine(stop.stderr || stop.stdout)}` : ""}`);
    }
    if (stop.exitCode === 4) {
      return result("restart_pending", "this server is too old for `server stop --if-idle`; restart it to finish");
    }
    // Exit 0, or an ambiguous transport failure (the connection can drop as the server stops): poll.
  } else {
    const ran = await deps.exec(handoff, { timeoutMs: Math.min(remaining(), 30_000), ...sig });
    if (ran.aborted) return result("failed", "cancelled during the restart handoff");
    if (ran.exitCode !== null && ran.exitCode !== 0 && !ran.transportError) {
      return result("failed", `supervisor restart failed (exit ${ran.exitCode}): ${firstLine(ran.stderr || ran.stdout)}`);
    }
    // A transport error is expected here: the server (and any session running the handoff) restarts.
  }

  let sawOld = false;
  let sawWrongHost = false;
  let last: RexStatusInfo | null = null;
  while (true) {
    if (opts.signal?.aborted) return result("failed", "cancelled while waiting for the server to come back", last);
    const left = remaining();
    if (left <= 0) break;
    const res = await deps.rex(["server", "status", "--json", "--autostart=false"], { timeoutMs: Math.min(left, 10_000), ...sig });
    const status = res.exitCode === 0 ? parseStatus(res.stdout) : null;
    if (status) {
      last = status;
      if (opts.expectedHostId !== null && status.hostId !== opts.expectedHostId) {
        sawWrongHost = status.hostId !== null;
      } else if (status.instanceId !== null && status.instanceId !== opts.previousInstanceId) {
        const version = parseVersion(REX_SERVER_TARGET, status.rexVersion);
        if (opts.expectedVersion === null || version === opts.expectedVersion) {
          return result("restarted", null, status);
        }
        return result("failed",
          `server restarted but reports ${version ?? "an unknown version"}, expected ${opts.expectedVersion}`, status);
      } else {
        sawOld = true;
      }
    }
    if (remaining() <= 0) break;
    await sleep(Math.min(pollMs, remaining()), opts.signal);
  }
  if (sawWrongHost) return result("failed", "a different Rex host answered after the restart (host ID changed)", last);
  if (sawOld && last?.instanceId === opts.previousInstanceId) {
    return result("failed", "the old server instance is still running after the restart timeout", last);
  }
  return result("failed", "the server did not come back before the restart timeout", last);
}

// ---------------------------------------------------------------------------------------------------
// Shared runner behavior

const SHIM_PATH = /\/mise\/shims\/|\/mise\/command-wrappers\/|\/mise$/;

abstract class BaseRunner implements HostRunner {
  protected abstract readonly hostLabel: string;
  protected abstract readonly manifestUrl: (channel: string) => string;
  protected abstract rex(args: string[], opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult>;
  abstract execAction(action: ExecAction, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult>;
  abstract probeHost(targets: TargetSpec[], signal?: AbortSignal): Promise<HostInventory>;

  /** Turn an action into the argv the host should run. */
  protected actionCommand(action: ExecAction): { file: string; args: string[]; env: Record<string, string | null>; cwd: string | null } {
    if (action.kind === "rex-archive") {
      return {
        file: "/bin/sh",
        args: ["-c", ARCHIVE_SCRIPT, "rex-pack-update", this.manifestUrl(action.channel), action.os, action.arch, action.destPath],
        env: {},
        cwd: null,
      };
    }
    return { file: action.file, args: [...action.args], env: { ...(action.env ?? {}) }, cwd: action.cwd ?? null };
  }

  async preflightTarget(target: TargetSpec, signal?: AbortSignal): Promise<CliProbeInfo | RexServerProbeInfo> {
    const inv = await this.probeHost([target], signal);
    if (target.kind === "rex-server") return inv.rexServer;
    return inv.clis[target.id] ?? emptyCli(inv.probeError ?? "the probe did not report this target");
  }

  async readTargetVersion(target: TargetSpec, opts: ReadVersionOptions = {}): Promise<string | null> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS;
    const sig = opts.signal ? { signal: opts.signal } : {};
    const run = (file: string, args: string[]): Promise<ExecResult> => this.execAction(
      { kind: "argv", file, args, env: { MUSE_LAUNCHER_INSTALL: null, MUSE_NO_AUTO_UPDATE: "1", MUSE_LOGIN: "0" } },
      { timeoutMs, ...sig },
    );
    const output = (r: ExecResult): string => (r.stdout.trim() ? r.stdout : r.stderr);
    if (target.kind === "rex-server") {
      const r = await run(opts.binaryPath ?? "rex", ["version"]);
      return r.exitCode === 0 ? parseVersion(REX_SERVER_TARGET, output(r)) : null;
    }
    const cli: BuiltinCliTarget | null = target.cli ?? (isBuiltinCliTarget(target.id) ? target.id : null);
    if (cli === null || target.customWrapper) return null;
    let exe: string | null = null;
    if (opts.miseTool) {
      const name = target.command.split("/").pop() ?? target.command;
      const which = await run("mise", ["which", name]);
      const path = which.exitCode === 0 ? which.stdout.split(/\r?\n/)[0]?.trim() ?? "" : "";
      if (!path.startsWith("/")) return null;
      exe = path;
    } else if (opts.binaryPath && !SHIM_PATH.test(opts.binaryPath)) {
      exe = opts.binaryPath;
    }
    if (exe === null) {
      const info = await this.preflightTarget(target, opts.signal);
      return "versionRaw" in info ? parseVersion(cli, info.versionRaw) : null;
    }
    const r = await run(exe, ["--version"]);
    if (r.exitCode !== 0) return null;
    return parseVersion(cli, output(r));
  }

  async queryRexStatus(signal?: AbortSignal): Promise<RexStatusInfo | null> {
    const r = await this.rex(["server", "status", "--json", "--autostart=false"], { timeoutMs: 15_000, ...(signal ? { signal } : {}) });
    return r.exitCode === 0 ? parseStatus(r.stdout) : null;
  }

  async queryActiveRexSessions(excludeSessionIds: string[], signal?: AbortSignal): Promise<ActiveRexSessions> {
    const r = await this.rex(["ls", "--json"], { timeoutMs: 15_000, ...(signal ? { signal } : {}) });
    const sessions = r.exitCode === 0 ? parseSessions(r.stdout) : null;
    if (sessions === null) return { count: null, unknown: true, sessionIds: [] };
    const exclude = new Set(excludeSessionIds);
    const ids = sessions
      .filter((s) => !exclude.has(s.id) && !s.label.startsWith(UPDATE_SESSION_PREFIX))
      .map((s) => s.id);
    return { count: ids.length, unknown: false, sessionIds: ids };
  }

  restartRexServer(opts: RestartOptions): Promise<RexRestartResult> {
    return restartRexServer({
      rex: (args, o) => this.rex(args, o),
      exec: (action, o) => this.execAction(action, o),
      ...this.restartTuning(),
    }, opts);
  }

  protected restartTuning(): Partial<RestartDeps> {
    return {};
  }
}

function parseSessions(stdout: string): Array<{ id: string; label: string }> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  const list = isObj(raw) && Array.isArray(raw.sessions) ? raw.sessions : Array.isArray(raw) ? raw : null;
  if (list === null) return null;
  const out: Array<{ id: string; label: string }> = [];
  for (const s of list) {
    if (!isObj(s)) continue;
    const id = str(s.session_id) ?? str(s.id);
    if (id) out.push({ id, label: str(s.label) ?? "" });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// LocalRunner

export interface LocalRunnerOptions {
  hostLabel?: string;
  /** Environment for children (defaults to process.env). REX_PACK_* variables are never passed on. */
  env?: NodeJS.ProcessEnv;
  /** Runs the local `rex` CLI. */
  rex?: RexExec;
  /** Jobs database to check for active rex-pack jobs (defaults to the configured state root). */
  jobsDbPath?: string;
  probeTimeoutMs?: number;
  manifestUrl?: (channel: string) => string;
  restart?: Partial<RestartDeps>;
}

/** Runs everything on this machine as supervised children. */
export class LocalRunner extends BaseRunner {
  protected readonly hostLabel: string;
  protected readonly manifestUrl: (channel: string) => string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly rexExec: RexExec;
  private readonly jobsDbPath: string | undefined;
  private readonly probeTimeoutMs: number;
  private readonly restartOpts: Partial<RestartDeps>;

  constructor(opts: LocalRunnerOptions = {}) {
    super();
    this.hostLabel = opts.hostLabel ?? "local";
    this.env = opts.env ?? process.env;
    this.rexExec = opts.rex ?? localRexExec({ env: this.env });
    this.jobsDbPath = opts.jobsDbPath;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.manifestUrl = opts.manifestUrl ?? rexReleaseManifestUrl;
    this.restartOpts = opts.restart ?? {};
  }

  protected override restartTuning(): Partial<RestartDeps> {
    return this.restartOpts;
  }

  protected rex(args: string[], opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult> {
    return this.rexExec.runRex(args, opts);
  }

  execAction(action: ExecAction, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult> {
    const cmd = this.actionCommand(action);
    return runSupervisedCommand(cmd.file, cmd.args, {
      env: childEnv(this.env, cmd.env),
      cwd: cmd.cwd ?? this.env.HOME ?? homedir(),
      timeoutMs: opts.timeoutMs,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  async probeHost(targets: TargetSpec[], signal?: AbortSignal): Promise<HostInventory> {
    const nonce = newNonce();
    const r = await this.execAction(
      { kind: "argv", file: "/bin/sh", args: ["-c", PROBE_SCRIPT, "rex-pack-probe", ...probeArgs(nonce, false, targets)] },
      { timeoutMs: this.probeTimeoutMs, ...(signal ? { signal } : {}) },
    );
    if (r.aborted) return failedInventory(targets, this.hostLabel, "cancelled");
    if (r.timedOut) return failedInventory(targets, this.hostLabel, "the host probe timed out");
    const raw = extractFramedJson(r.stdout, nonce);
    if (raw === null) {
      return failedInventory(targets, this.hostLabel,
        `the host probe failed${r.exitCode !== null ? ` (exit ${r.exitCode})` : ""}: ${firstLine(r.stderr) || "no result"}`);
    }
    const jobs = localActiveJobs(this.jobsDbPath ?? join(this.env.REX_PACK_STATE_DIR
      ?? join(this.env.XDG_STATE_HOME ?? join(this.env.HOME ?? homedir(), ".local", "state"), "rex-pack"), "jobs.sqlite"));
    return inventoryFromProbe(raw, targets, this.hostLabel, { jobs });
  }
}

// ---------------------------------------------------------------------------------------------------
// RexRemoteRunner

export interface RexRemoteRunnerOptions {
  rex: RexExec;
  /** Value for `rex -S`. */
  selector: string;
  hostLabel?: string;
  probeTimeoutMs?: number;
  /** Budget for killing (or finding and killing) the temporary session, even after an abort. */
  cleanupBudgetMs?: number;
  manifestUrl?: (channel: string) => string;
  /** Called with each temporary session label before `rex new` runs. */
  onSessionNonce?: (label: string) => void;
  nonce?: () => string;
  now?: () => number;
  restart?: Partial<RestartDeps>;
}

interface WaitPayload {
  exitCode: number | null;
}

function parseWaitPayload(stdout: string): WaitPayload | null {
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const raw: unknown = JSON.parse(trimmed);
      if (isObj(raw) && typeof raw.exit_code === "number") return { exitCode: raw.exit_code };
    } catch { /* not the payload */ }
  }
  return null;
}

function parseCreated(stdout: string): { sessionId: string; blockId: string } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isObj(raw)) return null;
  const sessionId = str(raw.session_id);
  const windows = Array.isArray(raw.initial_windows) ? raw.initial_windows : [];
  const first = isObj(windows[0]) ? windows[0] : null;
  const blocks = first && Array.isArray(first.block_ids) ? first.block_ids : [];
  const blockId = str(blocks[0]);
  return sessionId && blockId ? { sessionId, blockId } : null;
}

/**
 * Runs commands on another host in temporary Rex sessions (`rex -S HOST new ... --keep-open`). Each
 * run shares one deadline across new, wait, and capture, and always cleans up its session with a
 * separate short budget, even after an abort.
 */
export class RexRemoteRunner extends BaseRunner {
  protected readonly hostLabel: string;
  protected readonly manifestUrl: (channel: string) => string;
  /** Nonces of sessions that may still exist on the host (removed once cleanup is confirmed). */
  readonly registeredNonces = new Set<string>();
  /** Every cleanup that could not be confirmed. */
  readonly cleanupWarnings: string[] = [];
  private readonly rexExec: RexExec;
  private readonly selector: string;
  private readonly probeTimeoutMs: number;
  private readonly cleanupBudgetMs: number;
  private readonly onSessionNonce: ((label: string) => void) | undefined;
  private readonly makeNonce: () => string;
  private readonly now: () => number;
  private readonly restartOpts: Partial<RestartDeps>;

  constructor(opts: RexRemoteRunnerOptions) {
    super();
    this.rexExec = opts.rex;
    this.selector = opts.selector;
    this.hostLabel = opts.hostLabel ?? opts.selector;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.cleanupBudgetMs = opts.cleanupBudgetMs ?? CLEANUP_BUDGET_MS;
    this.manifestUrl = opts.manifestUrl ?? rexReleaseManifestUrl;
    this.onSessionNonce = opts.onSessionNonce;
    this.makeNonce = opts.nonce ?? newNonce;
    this.now = opts.now ?? Date.now;
    this.restartOpts = opts.restart ?? {};
  }

  protected override restartTuning(): Partial<RestartDeps> {
    return this.restartOpts;
  }

  protected rex(args: string[], opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult> {
    return this.rexExec.runRex(["-S", this.selector, ...args], opts);
  }

  execAction(action: ExecAction, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<RemoteExecResult> {
    const cmd = this.actionCommand(action);
    const env: Record<string, string | null> = { ...NONINTERACTIVE_ENV, ...cmd.env };
    const unset = Object.entries(env).filter(([, v]) => v === null).flatMap(([k]) => ["-u", k]);
    const set = Object.entries(env).filter((e): e is [string, string] => e[1] !== null).map(([k, v]) => `${k}=${v}`);
    // `exec "$0"` keeps a file path containing `=` from being read as another assignment by env.
    const argv = ["env", ...unset, ...set, "/bin/sh", "-c", 'exec "$0" "$@"', cmd.file, ...cmd.args];
    return this.runRemote(argv, cmd.cwd, opts);
  }

  async probeHost(targets: TargetSpec[], signal?: AbortSignal): Promise<HostInventory> {
    const nonce = newNonce();
    const r = await this.runRemote(
      ["/bin/sh", "-c", PROBE_SCRIPT, "rex-pack-probe", ...probeArgs(nonce, true, targets)],
      null,
      { timeoutMs: this.probeTimeoutMs, ...(signal ? { signal } : {}) },
    );
    if (r.aborted) return failedInventory(targets, this.hostLabel, "cancelled");
    if (r.timedOut) return failedInventory(targets, this.hostLabel, "the host probe timed out");
    const raw = extractFramedJson(r.stdout, nonce);
    if (raw === null) {
      const why = r.transportError ?? (firstLine(r.stderr) || "no result");
      return failedInventory(targets, this.hostLabel, `the host probe failed: ${redactSecrets(why)}`);
    }
    // The probe's own temporary session was open when it counted sessions.
    return inventoryFromProbe(raw, targets, this.hostLabel, { ownSessions: 1 });
  }

  /** Run argv in a temporary session on the host. Never throws. */
  async runRemote(argv: string[], cwd: string | null, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<RemoteExecResult> {
    const started = this.now();
    const deadline = started + opts.timeoutMs;
    const remaining = (): number => Math.max(0, deadline - this.now());
    const sig = opts.signal ? { signal: opts.signal } : {};
    const nonce = this.makeNonce();
    const label = `${UPDATE_SESSION_PREFIX}${nonce}`;
    const base = (extra: Partial<ExecResult>): ExecResult => ({
      exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: false, durationMs: this.now() - started, ...extra,
    });
    if (opts.signal?.aborted) return base({ aborted: true });

    // Register before `new`, so even a lost reply leaves something to reconcile.
    this.registeredNonces.add(nonce);
    this.onSessionNonce?.(label);
    let created: { sessionId: string; blockId: string } | null = null;
    let result: ExecResult;
    try {
      result = await this.runInSession(argv, cwd, nonce, label, opts.timeoutMs, remaining, sig, (c) => { created = c; }, base);
    } catch (error) {
      result = base({ transportError: redactSecrets(String(error)) });
    }
    const warning = await this.cleanup(nonce, label, created);
    result = { ...result, durationMs: this.now() - started };
    return warning === null ? result : { ...result, cleanupWarning: warning };
  }

  private async runInSession(
    argv: string[], cwd: string | null, nonce: string, label: string, timeoutMs: number, remaining: () => number,
    sig: { signal?: AbortSignal }, onCreated: (c: { sessionId: string; blockId: string }) => void,
    base: (extra: Partial<ExecResult>) => ExecResult,
  ): Promise<ExecResult> {
    const watchdogSecs = Math.max(1, Math.ceil(timeoutMs / 1000));
    const made = await this.rex(
      ["new", label, "--keep-open", "--json", "--", "/bin/sh", "-c", REMOTE_WRAPPER, "rex-pack-update", nonce, String(watchdogSecs), cwd ?? "", ...argv],
      { timeoutMs: Math.max(1, remaining()), ...sig },
    );
    const created = made.exitCode === 0 ? parseCreated(made.stdout) : null;
    if (created === null) {
      if (made.aborted) return base({ aborted: true });
      if (made.timedOut || remaining() <= 0) return base({ timedOut: true, transportError: "rex new did not answer in time" });
      return base({ transportError: `rex new failed: ${firstLine(made.stderr || made.stdout) || "no session in reply"}` });
    }
    onCreated(created);

    // Keep a little of the deadline for reading the output back.
    const reserve = Math.min(5000, Math.floor(timeoutMs / 4));
    const waitMs = Math.max(1000, remaining() - reserve);
    const waited = await this.rex(
      ["wait", "-s", created.sessionId, "--for", `${Math.ceil(waitMs / 1000)}s`, "--json", created.blockId],
      { timeoutMs: Math.max(1, Math.min(remaining(), waitMs + 2000)), ...sig },
    );
    if (waited.aborted) return base({ aborted: true });
    const payload = parseWaitPayload(waited.stdout);
    if (payload === null) {
      const text = `${waited.stderr}\n${waited.stdout}`;
      if (waited.timedOut || /timed out|deadline exceeded/i.test(text) || remaining() <= reserve) {
        return base({ timedOut: true });
      }
      return base({ transportError: `rex wait failed: ${firstLine(text) || "no exit status"}` });
    }

    const captured = await this.rex(
      ["capture", "-s", created.sessionId, "-b", created.blockId],
      { timeoutMs: Math.max(1000, remaining()), ...sig },
    );
    if (captured.aborted) return base({ aborted: true, exitCode: payload.exitCode });
    const meta = extractFramedJson(captured.stdout, `${nonce}x`);
    const stdout = extractFramedText(captured.stdout, `${nonce}o`);
    const stderr = extractFramedText(captured.stdout, `${nonce}e`);
    const timedOut = isObj(meta) && meta.timedOut === true;
    const metaExit = isObj(meta) ? num(meta.exitCode) : null;
    if (captured.exitCode !== 0 || !isObj(meta) || stdout === null || stderr === null) {
      return base({
        exitCode: timedOut ? null : payload.exitCode,
        timedOut,
        stdout: stdout ?? "",
        stderr: stderr ?? "",
        transportError: captured.exitCode !== 0
          ? `rex capture failed: ${firstLine(captured.stderr) || "no output"}`
          : "the command's output frame was missing or damaged",
      });
    }
    return base({ exitCode: timedOut ? null : (metaExit ?? payload.exitCode), timedOut, stdout, stderr });
  }

  /** Kill the session (or find it by nonce when `new` never answered). Returns a warning or null. */
  private async cleanup(nonce: string, label: string, created: { sessionId: string } | null): Promise<string | null> {
    const deadline = this.now() + this.cleanupBudgetMs;
    const left = (): number => Math.max(1, deadline - this.now());
    // A fresh signal: cleanup must still run after the caller's signal fired.
    const signal = AbortSignal.timeout(this.cleanupBudgetMs);
    const kill = async (sessionId: string): Promise<string | null> => {
      const k = await this.rex(["kill", sessionId], { timeoutMs: left(), signal });
      if (k.exitCode === 0) return null;
      return `could not confirm cleanup of Rex session ${label} (${sessionId}) on ${this.hostLabel}: `
        + `${firstLine(k.stderr || k.stdout) || (k.timedOut || k.aborted ? "no reply" : `exit ${k.exitCode ?? "unknown"}`)}`;
    };
    let warning: string | null;
    if (created) {
      warning = await kill(created.sessionId);
    } else {
      const listed = await this.rex(["ls", "--json"], { timeoutMs: left(), signal });
      const sessions = listed.exitCode === 0 ? parseSessions(listed.stdout) : null;
      if (sessions === null) {
        warning = `could not confirm cleanup on ${this.hostLabel}: rex new gave no clear answer and listing sessions to find ${label} failed`;
      } else {
        const warnings: string[] = [];
        for (const s of sessions.filter((x) => x.label === label)) {
          const w = await kill(s.id);
          if (w) warnings.push(w);
        }
        warning = warnings.length ? warnings.join("; ") : null;
      }
    }
    if (warning === null) this.registeredNonces.delete(nonce);
    else this.cleanupWarnings.push(redactSecrets(warning));
    return warning === null ? null : redactSecrets(warning);
  }
}
