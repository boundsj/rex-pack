// The fixed POSIX scripts `rex-pack update` runs on each host, built from one shared prelude, plus the
// sentinel framing that carries their output back through Rex scrollback.
import { randomBytes } from "node:crypto";
import { CLI_ADAPTERS, type CliTargetAdapter } from "./adapters.ts";
import type { TargetSpec } from "./types.ts";

export const OUTPUT_TAIL_BYTES = 256 * 1024;
export const UPDATE_SESSION_PREFIX = "rex-pack-update-";
export const NONINTERACTIVE_ENV: Readonly<Record<string, string>> = {
  CI: "1",
  NONINTERACTIVE: "1",
  HOMEBREW_NO_AUTO_UPDATE: "1",
  GIT_TERMINAL_PROMPT: "0",
  DEBIAN_FRONTEND: "noninteractive",
  MISE_YES: "1",
  MUSE_LOGIN: "0",
};

export function sh(strings: TemplateStringsArray, ...values: Array<string | number>): string {
  let out = strings.raw[0]!;
  for (let i = 0; i < values.length; i++) out += String(values[i]) + strings.raw[i + 1]!;
  return out.replaceAll("$\\{", "${").replace(/^\n/, "");
}

const AWK_ESC = sh`function esc(s,   i, c, o) { o = ""; for (i = 1; i <= length(s); i++) { c = substr(s, i, 1); if (c == "\\") o = o "\\\\"; else if (c == "\"") o = o "\\\""; else if (c == "\t") o = o "\\t"; else if (c == "\r") o = o "\\r"; else o = o c } return o }`;

export const PRELUDE = sh`
esc_fn='${AWK_ESC}'
rp() {
  if command -v realpath >/dev/null 2>&1 && realpath "$1" 2>/dev/null; then return 0; fi
  readlink -f "$1" 2>/dev/null || printf '%s\n' "$1"
}
not_shim() {
  n_r=$(rp "$1")
  for n_x in "$1" "$n_r"; do
    case "$n_x" in */mise/shims/*|*/mise/command-wrappers/*|*/rtx/shims/*|*/asdf/shims/*|*/.asdf/shims/*) return 1 ;; esac
  done
  case "$n_r" in */mise|*/rtx) return 1 ;; esac
  return 0
}
verified_tool() {
  v_p=$(command -v "$1" 2>/dev/null) || return 1
  case "$v_p" in /*) ;; *) return 1 ;; esac
  not_shim "$v_p" || return 1
  printf '%s\n' "$v_p"
}
jget() {
  tr ',{}[' '\n\n\n\n' <"$2" | sed -n 's/^[[:space:]]*"'"$1"'"[[:space:]]*:[[:space:]]*"\{0,1\}\([^",]*\)"\{0,1\}[[:space:]]*$/\1/p' | sed -n '1p'
}
js() {
  if [ -z "$1" ]; then printf 'null'; return 0; fi
  printf '%s' "$1" | LC_ALL=C tr -d '\000-\010\013\014\016-\037\177' | LC_ALL=C awk "$esc_fn"'
    BEGIN { ORS = ""; printf "\"" } { if (NR > 1) printf "\\n"; printf "%s", esc($0) } END { printf "\"" }'
}
jn() { case "$1" in ''|*[!0-9]*) printf 'null' ;; *) printf '%s' "$1" ;; esac; }
b64() {
  if command -v base64 >/dev/null 2>&1; then base64 <"$1"; else openssl base64 <"$1"; fi
}
frame() { printf '\n__RP_UPD_BEGIN_%s__\n' "$1"; b64 "$2"; printf '\n__RP_UPD_END_%s__\n' "$1"; }
bounded() {
  b_secs=$1; b_out=$2; shift 2
  "$@" </dev/null >"$b_out" 2>"$b_out.err" &
  b_pid=$!
  ( sleep "$b_secs"; kill -TERM "$b_pid" 2>/dev/null; sleep 2; kill -KILL "$b_pid" 2>/dev/null ) </dev/null >/dev/null 2>&1 &
  b_dog=$!
  wait "$b_pid"; b_rc=$?
  kill "$b_dog" 2>/dev/null
  return "$b_rc"
}
redact() {
  LC_ALL=C sed -E \
    -e 's#([Cc][Oo][Oo][Kk][Ii][Ee]["]?[[:space:]]*:[[:space:]]*).*$#\1***#' \
    -e 's#([Aa]uthorization["]?[[:space:]]*[:=][[:space:]]*["]?)(([Bb]earer|[Bb]asic|[Tt]oken)[[:space:]]+)?[^[:space:]"]+#\1\2***#g' \
    -e 's#([Bb]earer[[:space:]]+)[A-Za-z0-9._~+/=-]+#\1***#g' \
    -e 's#sk-[A-Za-z0-9_-]{6,}#sk-***#g' \
    -e 's#(gh[pousr]_)[A-Za-z0-9]{8,}#\1***#g' \
    -e 's#github_pat_[A-Za-z0-9_]{8,}#github_pat_***#g' \
    -e 's#eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{2,}(\.[A-Za-z0-9_-]*)?#eyJ***#g' \
    -e 's#([A-Za-z][A-Za-z0-9+.-]*://)[^/@[:space:]:"]+:[^/@[:space:]"]+@#\1***:***@#g' \
    -e 's#([Hh][Tt][Tt][Pp][Ss]?://)[^/@[:space:]]+@#\1#g' \
    -e 's|([Hh][Tt][Tt][Pp][Ss]?://[^[:space:]'\''"<>?#]*)[?#][^[:space:]'\''"<>]*|\1|g' \
    -e 's|([Ss][Ss][Hh]://[^[:space:]'\''"<>?#]*)[?#][^[:space:]'\''"<>]*|\1|g' \
    -e 's#(--?[A-Za-z0-9-]*([Tt][Oo][Kk][Ee][Nn]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Pp][Aa][Ss][Ss][Ww][Oo]?[Rr]?[Dd]|[Aa][Pp][Ii]-?[Kk][Ee][Yy])[[:space:]]+)[^-[:space:]][^[:space:]]*#\1***#g' \
    -e 's#([A-Za-z0-9_.-]*([Tt][Oo][Kk][Ee][Nn]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Pp][Aa][Ss][Ss][Ww][Oo]?[Rr]?[Dd]|[Aa][Pp][Ii][_-]?[Kk][Ee][Yy])[A-Za-z0-9_.-]*["]?[[:space:]]*[=:][[:space:]]*["]?)[^[:space:]"&,;*][^[:space:]"&,;]*#\1***#g'
}
`;

const awkString = (re: string): string => `"${re.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

function processMatcher(): string {
  const rules = Object.entries(CLI_ADAPTERS as Record<string, CliTargetAdapter>).map(([id, a]) => {
    const bin = awkString(a.procBin);
    const path = a.procPath ? ` || exe ~ ${awkString(a.procPath)} || script ~ ${awkString(a.procPath)}` : "";
    return `      if (b ~ ${bin} || s ~ ${bin}${path}) return "${id}"`;
  });
  if (rules.some((r) => r.includes("'"))) throw new Error("process matchers must not contain single quotes");
  return sh`
    BEGIN { nt = 0 }
    function base(p,   n) { n = p; sub(/.*\//, "", n); return n }
    function interp(b) { return b ~ /^(node|nodejs|bun|deno|python[0-9.]*|sh|bash|zsh|dash|ksh)$/ }
    function inline(b, t) {
      if (b ~ /^(node|nodejs|bun|deno)$/) return t ~ /^(-e|--eval|-p|--print)$/
      return t ~ /^(-c|-[a-z]*c)$/
    }
    function selfcli(p) { return p ~ /(^|\/)rex-pack$/ || p ~ /\/rex-pack\/dist\/cli\.js$/ }
    function helper(p) { return p ~ /\.app\/Contents\// || p ~ /Crashpad|ShipIt|ChatGPT for Chrome|Grok Bot/ }
    function cls(exe, script,   b, s) {
      b = base(exe); s = base(script)
${rules.join("\n")}
      return ""
    }
    FILENAME == ARGV[1] { split($0, f, "\t"); tid[nt] = f[1]; tcli[nt] = f[2]; tbase[nt] = f[3]; tcustom[nt] = f[4]; treal[nt] = f[5]; texe[nt] = f[6]; nt++; next }
    FILENAME == ARGV[2] { c = $0; sub(/^[ \t]*[0-9]+[ \t]+/, "", c); comm[$1] = c; next }
    {
      if ($1 == self || $2 == self) next
      line = $0; sub(/^[ \t]*[0-9]+[ \t]+[0-9]+[ \t]+/, "", line); sub(/[ \t]+$/, "", line)
      exe = $3; cm = comm[$1]
      if (cm ~ /^\// && index(line, cm) == 1) exe = cm
      n = split(substr(line, length(exe) + 2), tok, /[ \t]+/); i = 1; script = ""
      if (base(exe) == "env") { while (i <= n && (tok[i] ~ /^-/ || tok[i] ~ /^[A-Za-z_][A-Za-z0-9_]*=/)) i++; exe = tok[i]; i++ }
      if (interp(base(exe))) {
        while (i <= n && tok[i] ~ /^-/ && !inline(base(exe), tok[i])) i++
        if (i <= n && tok[i] !~ /^-/) script = tok[i]
      }
      if (selfcli(exe) || selfcli(script) || helper(exe) || helper(script)) next
      if (line ~ /(^|[ \t])--chrome-native-host([ \t=]|$)/) next
      c = cls(exe, script)
      for (i = 0; i < nt; i++) {
        if (tcustom[i] == "1") hit = base(exe) == tbase[i] || base(script) == tbase[i]
        else hit = (c != "" && tcli[i] == c) || (treal[i] != "" && (exe == treal[i] || script == treal[i] || index(line, treal[i]) == 1)) || (texe[i] != "" && (exe == texe[i] || script == texe[i]))
        if (hit) count[i]++
      }
    }
    END { ORS = ""; printf "{"; sep = ""; for (i = 0; i < nt; i++) if (count[i] > 0) { printf "%s\"%s\":%d", sep, esc(tid[i]), count[i]; sep = "," } printf "}" }`;
}

function extrasCases(): string {
  return Object.entries(CLI_ADAPTERS as Record<string, CliTargetAdapter>)
    .filter(([, a]) => a.probeExtraSh)
    .map(([id, a]) => `      ${id}) ${a.probeExtraSh} ;;`)
    .join("\n");
}

const PROBE_CLI = sh`
mise_which() {
  m_bin=$(command -v mise 2>/dev/null) || return 1
  case "$m_bin" in /*) ;; *) return 1 ;; esac
  bounded 20 "$work/mw" "$m_bin" which "$1" || return 1
  m_path=$(sed -n '1p' "$work/mw")
  case "$m_path" in /*) ;; *) return 1 ;; esac
  not_shim "$m_path" && printf '%s\n' "$m_path"
}
resolve_exe() { verified_tool "$1" || mise_which "$1"; }
is_mise_shim() {
  case "$1|$(rp "$1")" in */mise/shims/*|*/mise/command-wrappers/*|*/rtx/shims/*|*/mise|*/rtx) return 0 ;; esac
  return 1
}
extra() { c_extras="$c_extras$c_xsep$(js "$1"):$(js "$2")"; c_xsep=","; }
cli_sep=""
probe_cli() {
  c_id=$1; c_cli=$2; c_cmd=$3; c_custom=$4
  c_inst=false; c_real=""; c_exe=""; c_ver=""; c_shim=false; c_mise=""; c_npre=""; c_npkg=""; c_nw=false
  c_cur=""; c_nbin=""; c_brew=""; c_extras=""; c_xsep=""
  c_res=$(command -v "$c_cmd" 2>/dev/null) || c_res=""
  case "$c_res" in /*) ;; *) c_res="" ;; esac
  if [ -n "$c_res" ]; then
    c_real=$(rp "$c_res"); c_exe=$c_res; c_inst=true
    if ! not_shim "$c_res"; then
      c_shim=true
      if c_exe=$(mise_which "$\{c_cmd##*/}"); then c_real=$(rp "$c_exe")
      elif is_mise_shim "$c_res"; then c_inst=false; c_exe=""; c_real=""
      else c_exe=""
      fi
    fi
  fi
  if [ "$c_inst" = true ]; then
    c_mise=$(printf '%s\n' "$c_real" | sed -n 's|.*/mise/installs/\([^/]*\)/.*|\1|p')
    case "$c_real" in */lib/node_modules/*)
      c_npre=$\{c_real%%/lib/node_modules/*}
      c_rest=$\{c_real#"$c_npre/lib/node_modules/"}
      case "$c_rest" in @*) c_npkg=$(printf '%s\n' "$c_rest" | cut -d/ -f1-2) ;; *) c_npkg=$\{c_rest%%/*} ;; esac
      [ -w "$c_npre/lib/node_modules" ] && c_nw=true
      if c_nbin=$(resolve_exe npm) && bounded 30 "$work/np" "$c_nbin" prefix -g; then c_cur=$(sed -n '1p' "$work/np"); fi
      ;;
    esac
    c_brew=$(printf '%s\n' "$c_real" | sed -n -e 's|.*/Cellar/\([^/]*\)/.*|\1|p' -e 's|.*/Caskroom/\([^/]*\)/.*|\1|p' | sed -n '1p')
    if [ "$c_custom" != 1 ] && [ -n "$c_exe" ] && bounded 20 "$work/ver" "$c_exe" --version; then
      c_ver=$(head -c 4096 "$work/ver" | sed "s/$(printf '\033')\[[0-9;?]*[A-Za-z]//g" | redact | head -c 2000)
    fi
    case "$c_cli" in
${extrasCases()}
    esac
  fi
  printf '%s%s:{"installed":%s,"resolvedPath":%s,"realPath":%s,"resolvedExecutable":%s,"versionRaw":%s,"isMiseShim":%s,' \
    "$cli_sep" "$(js "$c_id")" "$c_inst" "$(js "$c_res")" "$(js "$c_real")" "$(js "$c_exe")" "$(js "$c_ver")" "$c_shim" >>"$work/clis"
  printf '"miseTool":%s,"npmPrefix":%s,"currentNpmGlobalPrefix":%s,"npmPackage":%s,"npmPrefixWritable":%s,"npmBinaryPath":%s,' \
    "$(js "$c_mise")" "$(js "$c_npre")" "$(js "$c_cur")" "$(js "$c_npkg")" "$c_nw" "$(js "$c_nbin")" >>"$work/clis"
  printf '"brewFormula":%s,"extras":{%s},"customWrapper":%s}' "$(js "$c_brew")" "$c_extras" \
    "$([ "$c_custom" = 1 ] && echo true || echo false)" >>"$work/clis"
  cli_sep=","
}
`;

const PROBE_REX = sh`
rex_status() {
  r_cmd=$(resolve_exe rex) || r_cmd=""
  r_pathreal=""; [ -n "$r_cmd" ] && r_pathreal=$(rp "$r_cmd")
  r_pid=""; r_inst=""; r_host=""; r_rver=""; r_sess=""; r_status=false; r_running=""; r_runreal=""
  if [ -n "$r_cmd" ] && bounded 15 "$work/rs" "$r_cmd" server status --json --autostart=false; then
    r_status=true; r_pid=$(jget pid "$work/rs"); r_inst=$(jget instance_id "$work/rs"); r_host=$(jget host_id "$work/rs")
    r_rver=$(jget rex_version "$work/rs"); r_sess=$(jget session_count "$work/rs")
  fi
  case "$r_pid" in ''|*[!0-9]*) r_pid="" ;; esac
  [ -n "$r_pid" ] || return 0
  [ -e "/proc/$r_pid/exe" ] && r_running=$(readlink "/proc/$r_pid/exe" 2>/dev/null | sed 's/ (deleted)$//')
  [ -n "$r_running" ] || r_running=$(ps -p "$r_pid" -o comm= 2>/dev/null | sed -n '1p')
  case "$r_running" in /*) r_runreal=$(rp "$r_running") ;; *) r_running="" ;; esac
}
rex_service() {
  r_app=false; r_svc=none; r_unit=""; r_svcok=false
  case "$r_runreal|$r_running" in *"/Rex Server.app/"*|*"/Rex.app/"*) r_app=true; r_svc=rex-app ;; esac
  if [ "$r_app" = false ] && [ "$os" = darwin ] && [ -f "$HOME/Library/LaunchAgents/com.superlogical.rex.server.plist" ]; then
    r_svc=launchd; r_unit="$HOME/Library/LaunchAgents/com.superlogical.rex.server.plist"
  elif [ "$r_app" = false ] && [ "$os" = linux ] && [ -f "$HOME/.config/systemd/user/rex.service" ]; then
    r_svc=systemd-user; r_unit="$HOME/.config/systemd/user/rex.service"
  fi
  if [ -n "$r_unit" ] && [ -n "$r_runreal" ] && ! grep -qF "$r_runreal" "$r_unit" 2>/dev/null \
    && ! grep -qF "$r_running" "$r_unit" 2>/dev/null && ! grep -qF "%h$\{r_runreal#"$HOME"}" "$r_unit" 2>/dev/null; then r_svc=unknown; fi
  [ -n "$r_pid" ] || return 0
  if [ "$r_svc" = systemd-user ] && s_ctl=$(resolve_exe systemctl) \
    && bounded 10 "$work/sd" "$s_ctl" --user show rex.service -p LoadState -p ActiveState -p MainPID -p Restart; then
    [ "$(sed -n 's/^LoadState=//p' "$work/sd")" = loaded ] && [ "$(sed -n 's/^ActiveState=//p' "$work/sd")" = active ] \
      && [ "$(sed -n 's/^MainPID=//p' "$work/sd")" = "$r_pid" ] || return 0
    if [ "$(sed -n 's/^Restart=//p' "$work/sd")" = always ]; then r_svcok=true
    elif bounded 10 "$work/ss" "$s_ctl" --user is-active rex.socket && [ "$(sed -n '1p' "$work/ss")" = active ] \
      && bounded 10 "$work/st" "$s_ctl" --user show rex.socket -p Triggers \
      && sed -n 's/^Triggers=//p' "$work/st" | tr ' ' '\n' | grep -qx 'rex.service'; then r_svcok=true
    fi
  elif [ "$r_svc" = launchd ] && s_ctl=$(resolve_exe launchctl) && s_uid=$(id -u 2>/dev/null) \
    && bounded 10 "$work/ld" "$s_ctl" print "gui/$s_uid/com.superlogical.rex.server"; then
    s_pid=$(sed -n 's/^[[:space:]]*pid = \([0-9][0-9]*\).*$/\1/p' "$work/ld" | sed -n '1p')
    [ "$s_pid" = "$r_pid" ] && grep -q '^[[:space:]]*properties = .*keepalive' "$work/ld" && r_svcok=true
  fi
  return 0
}
rex_brew() {
  r_brew=""; r_stable=$r_cmd
  case "$r_runreal" in */Cellar/rex/*) ;; *) return 0 ;; esac
  b_exe=$(resolve_exe brew) && bounded 30 "$work/bp" "$b_exe" --prefix || return 0
  b_pre=$(sed -n '1p' "$work/bp"); case "$b_pre" in /*) ;; *) return 0 ;; esac
  b_real=$(rp "$b_pre"); b_link_real=""; [ -e "$b_pre/bin/rex" ] && b_link_real=$(rp "$b_pre/bin/rex")
  case "$r_runreal" in "$b_pre/Cellar/rex/"*|"$b_real/Cellar/rex/"*) ;; *) return 0 ;; esac
  bounded 30 "$work/bl" "$b_exe" list --versions rex || return 0
  r_brew=rex; r_stable=""
  case "$b_link_real" in "$b_pre/Cellar/rex/"*|"$b_real/Cellar/rex/"*) r_stable="$b_pre/bin/rex" ;; esac
}
probe_rex() {
  rex_status; rex_brew
  r_bin=$r_runreal
  if [ -n "$r_brew" ] && [ -n "$r_stable" ]; then r_bin=$r_stable; elif [ -z "$r_bin" ] || [ ! -x "$r_bin" ]; then r_bin=$r_cmd; fi
  r_dver=""; [ -n "$r_bin" ] && bounded 15 "$work/rv" "$r_bin" version && r_dver=$(head -c 4096 "$work/rv" | redact | head -c 2000)
  r_v=$r_rver; [ -n "$r_v" ] || r_v=$(printf '%s' "$r_dver" | sed -n 's/^rex[[:space:]]*\([^[:space:]]*\).*/\1/p' | sed -n '1p')
  case "$r_v" in *-preview*) r_chan=preview ;; *-snapshot*) r_chan=snapshot ;; '') r_chan="" ;; *) r_chan=stable ;; esac
  rex_service
  r_sys=false
  case "$r_runreal" in ''|"$HOME"/*) ;; *)
    for r_pm in "dpkg -S" "rpm -qf" "pacman -Qo" "apk info --who-owns"; do
      set -- $r_pm
      command -v "$1" >/dev/null 2>&1 && bounded 10 "$work/pk" "$@" "$r_runreal" && { r_sys=true; break; }
    done ;;
  esac
  r_wpath=$r_runreal; [ -n "$r_brew" ] && [ -n "$r_stable" ] && r_wpath=$(rp "$r_stable")
  r_w=false; [ -n "$r_wpath" ] && [ -w "$r_wpath" ] && [ -w "$(dirname "$r_wpath")" ] && r_w=true
  r_match=false; [ -n "$r_runreal" ] && [ "$r_runreal" = "$r_pathreal" ] && r_match=true
  r_ok=false; { [ -n "$r_cmd" ] || [ "$r_status" = true ]; } && r_ok=true
  printf '{"installed":%s,"statusOk":%s,"hostId":%s,"instanceId":%s,"pid":%s,"runningVersion":%s,"diskVersion":%s,' \
    "$r_ok" "$r_status" "$(js "$r_host")" "$(js "$r_inst")" "$(jn "$r_pid")" "$(js "$r_rver")" "$(js "$r_dver")"
  printf '"runningBinaryPath":%s,"pathBinaryPath":%s,"stableLinkPath":%s,"channel":%s,"isRexAppManaged":%s,' \
    "$(js "$r_runreal")" "$(js "$r_pathreal")" "$(js "$r_stable")" "$(js "$r_chan")" "$r_app"
  printf '"serviceManager":"%s","serviceVerified":%s,"brewFormula":%s,"isSystemPackage":%s,"binaryWritable":%s,' \
    "$r_svc" "$r_svcok" "$(js "$r_brew")" "$r_sys" "$r_w"
  printf '"binaryMatchesRunning":%s,"sessionCount":%s}' "$r_match" "$(jn "$r_sess")"
}
`;

const PROBE_MAIN = sh`
nonce=$1; flags=$2
shift 2
case "$nonce" in ''|*[!A-Za-z0-9]*) echo "rex-pack update probe: bad nonce" >&2; exit 2 ;; esac
unset REX_SERVER MUSE_LAUNCHER_INSTALL
export MUSE_NO_AUTO_UPDATE=1 MUSE_LOGIN=0 MISE_AUTO_INSTALL=0 CI=1 NONINTERACTIVE=1 HOMEBREW_NO_AUTO_UPDATE=1 GIT_TERMINAL_PROMPT=0 DEBIAN_FRONTEND=noninteractive
self=$$
work=$(mktemp -d 2>/dev/null || mktemp -d -t rpupd 2>/dev/null) || work=""
[ -n "$work" ] && [ -d "$work" ] || { echo "rex-pack update probe: could not create a temp dir" >&2; exit 3; }
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
case "$(uname -s 2>/dev/null)" in Darwin) os=darwin ;; Linux) os=linux ;; FreeBSD) os=freebsd ;; *) os=unknown ;; esac
case "$(uname -m 2>/dev/null)" in arm64|aarch64) arch=arm64 ;; x86_64|amd64) arch=amd64 ;; *) arch=unknown ;; esac
emit() {
  { printf '{"v":1,"os":"%s","arch":"%s","clis":{' "$os" "$arch"; cat "$work/clis"
    printf '},"ps":{"ok":%s,"counts":%s},"jobs":{"state":"%s","pairs":%s},"rex":' "$1" "$2" "$3" "$4"; cat "$work/rex.json"; printf '}'
  } >"$work/result.json"
  frame "$nonce" "$work/result.json"
  exit 0
}
: >"$work/clis"; : >"$work/targets"
case "$flags" in *s*) rex_status; rex_service
  printf '{"statusOk":%s,"hostId":%s,"instanceId":%s,"pid":%s,"serviceManager":"%s","serviceVerified":%s}' \
    "$r_status" "$(js "$r_host")" "$(js "$r_inst")" "$(jn "$r_pid")" "$r_svc" "$r_svcok" >"$work/rex.json"
  emit false '{}' skipped '[]' ;;
esac
want_rex=false
while [ $# -ge 5 ]; do
  if [ "$2" = rex-server ]; then want_rex=true
  else
    probe_cli "$1" "$3" "$4" "$5"
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$3" "$\{4##*/}" "$5" "$c_real" "$c_exe" >>"$work/targets"
  fi
  shift 5
done
ps_ok=false; ps_counts='{}'
if ps -axo pid=,ppid=,args= >"$work/ps" 2>/dev/null || ps -eo pid=,ppid=,args= >"$work/ps" 2>/dev/null; then
  ps -axo pid=,comm= >"$work/pscomm" 2>/dev/null || ps -eo pid=,comm= >"$work/pscomm" 2>/dev/null || : >"$work/pscomm"
  ps_counts=$(LC_ALL=C awk -v self="$self" "$esc_fn"'${processMatcher()}
  ' "$work/targets" "$work/pscomm" "$work/ps") && ps_ok=true || ps_counts='{}'
fi
jobs_state=skipped; jobs_pairs='[]'
case "$flags" in *d*)
  jobs_db="$\{REX_PACK_STATE_DIR:-$\{XDG_STATE_HOME:-$HOME/.local/state}/rex-pack}/jobs.sqlite"
  if [ ! -e "$jobs_db" ]; then jobs_state=absent
  elif ! s_exe=$(verified_tool sqlite3); then jobs_state=no_sqlite
  elif bounded 15 "$work/jobs" "$s_exe" -readonly -cmd ".timeout 3000" "$jobs_db" \
    "SELECT provider || char(9) || COALESCE(worker_name, '') FROM jobs WHERE status IN ('launching','running','blocked','waiting');"; then
    jobs_state=ok
    jobs_pairs=$(LC_ALL=C awk -F '\t' "$esc_fn"'
      $1 != "" || $2 != "" { k = $1 "\t" $2; n[k]++; p[k] = $1; w[k] = $2 }
      END { ORS = ""; printf "["; sep = ""; for (k in n) { printf "%s[\"%s\",\"%s\",%d]", sep, esc(p[k]), esc(w[k]), n[k]; sep = "," } printf "]" }
    ' "$work/jobs") || { jobs_state=unreadable; jobs_pairs='[]'; }
  else jobs_state=unreadable
  fi ;;
esac
if [ "$want_rex" = true ]; then probe_rex >"$work/rex.json"; else printf 'null' >"$work/rex.json"; fi
emit "$ps_ok" "$ps_counts" "$jobs_state" "$jobs_pairs"
`;

export const PROBE_SCRIPT = PRELUDE + PROBE_CLI + PROBE_REX + PROBE_MAIN;

export function probeArgs(nonce: string, flags: string, targets: TargetSpec[]): string[] {
  const groups = targets.flatMap((t) => [t.id, t.kind, t.cli ?? "-", t.command, t.customWrapper ? "1" : "0"]);
  return ["/bin/sh", "-c", PROBE_SCRIPT, "rex-pack-probe", nonce, flags || "-", ...groups];
}

export const ARCHIVE_SCRIPT =
  PRELUDE +
  sh`
dl=$1; sha=$2; version=$3; dest=$4
fail() { printf 'rex update: %s\n' "$1" >&2; exit 1; }
[ -n "$dl" ] && [ -n "$version" ] && [ -n "$dest" ] || fail "missing arguments"
case "$dest" in /*) ;; *) fail "destination must be an absolute path" ;; esac
case "$sha" in ''|*[!0-9a-f]*) fail "the release manifest has no valid SHA-256" ;; esac
[ "$\{#sha}" -eq 64 ] || fail "the release manifest has no valid SHA-256"
case "$dl" in *.tar.gz) kind=tar ;; *.zip) kind=zip ;; *) fail "unknown archive type" ;; esac
curl=$(verified_tool curl) || fail "curl is required"
if [ ! -f "$dest" ] || [ -L "$dest" ] || [ ! -x "$dest" ]; then fail "$dest is not an installed rex binary; nothing was changed"; fi
[ -w "$dest" ] || fail "cannot write to $dest"
dir=$(dirname "$dest"); [ -d "$dir" ] && [ -w "$dir" ] || fail "cannot write to $dir"
identity() { ls -ilnd "$1" 2>/dev/null | awk '{ print $1, $2, $6, $7, $8, $9 }'; }
rex_version() { tr -d '\r' <"$1" | sed -e 's/[[:space:]]*$//' | sed -n 's/^rex \([0-9][^[:space:]]*\)$/\1/p' | sed -n '1p'; }
dest_id=$(identity "$dest"); [ -n "$dest_id" ] || fail "could not read the identity of $dest"
work=$(mktemp -d "$dir/.rex-update.XXXXXX" 2>/dev/null) || fail "could not create a temp dir beside $dest"
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if "$dest" version </dev/null >"$work/current" 2>/dev/null && [ "$(rex_version "$work/current")" = "$version" ]; then
  printf 'rex is already at %s\nversion=%s\n' "$version" "$version"; exit 0
fi
"$curl" -fsSL --connect-timeout 20 --retry 2 -o "$work/archive" "$dl" || fail "download failed; $dest was not changed"
got=$( { shasum -a 256 "$work/archive" 2>/dev/null || sha256sum "$work/archive" 2>/dev/null; } | awk '{ print $1 }')
[ -n "$got" ] || fail "no SHA-256 tool (shasum or sha256sum); $dest was not changed"
[ "$got" = "$sha" ] || fail "SHA-256 mismatch for the downloaded archive; $dest was not changed"
mkdir "$work/x" || fail "could not create an extraction dir"
if [ "$kind" = tar ]; then tar -xzf "$work/archive" -C "$work/x" || fail "could not extract the archive; $dest was not changed"
else unzip -q "$work/archive" -d "$work/x" || fail "could not extract the archive; $dest was not changed"
fi
new=$(find "$work/x" -type f -name rex | sed -n '1p')
[ -n "$new" ] || fail "the archive has no rex binary; $dest was not changed"
chmod 755 "$new" || fail "could not mark the new binary executable"
"$new" version </dev/null >"$work/staged" 2>/dev/null || fail "the downloaded rex does not run; $dest was not changed"
staged=$(rex_version "$work/staged" | cut -c 1-200)
[ "$staged" = "$version" ] || fail "the downloaded rex reports '$\{staged:-no version}', not $version from the release manifest; $dest was not changed"
if [ ! -f "$dest" ] || [ -L "$dest" ] || [ ! -w "$dest" ] || [ ! -x "$dest" ] || [ "$(identity "$dest")" != "$dest_id" ]; then
  fail "$dest was removed, replaced, or changed permissions during the update; nothing was changed"
fi
mv -f "$new" "$dest" || fail "could not replace $dest"
printf 'installed rex %s at %s\nversion=%s\n' "$version" "$dest" "$version"
`;

export const REMOTE_WRAPPER =
  PRELUDE +
  sh`
nonce=$1; secs=$2; cwd=$3; expect_host=$4
shift 4
case "$nonce" in ''|*[!A-Za-z0-9]*) echo "rex-pack update: bad nonce" >&2; exit 2 ;; esac
case "$secs" in ''|*[!0-9]*) secs=180 ;; esac
unset REX_SERVER
work=$(mktemp -d 2>/dev/null || mktemp -d -t rpupd 2>/dev/null) || { echo "rex-pack update: could not create a temp dir" >&2; exit 3; }
rc=0; to=false; host_check=ok; cancelled=false; pid=""
: >"$work/out"; : >"$work/err"
if [ -n "$expect_host" ]; then
  host_check=missing
  if hc_rex=$(verified_tool rex) && bounded 15 "$work/hs" "$hc_rex" server status --json --autostart=false; then
    hc_id=$(jget host_id "$work/hs")
    if [ "$hc_id" = "$expect_host" ]; then host_check=ok; elif [ -n "$hc_id" ]; then host_check=mismatch; fi
  fi
fi
sig_tree() { [ -n "$pid" ] && kill -"$1" -"$pid" 2>/dev/null; return 0; }
on_cancel() { cancelled=true; sig_tree TERM; ( sleep 5; sig_tree KILL ) </dev/null >/dev/null 2>&1 & }
if [ "$host_check" != ok ]; then
  rc=125; echo "rex-pack update: this host's Rex server did not confirm the expected host ID; nothing was run" >"$work/err"
elif [ -n "$cwd" ] && ! cd "$cwd" 2>"$work/err"; then rc=126
else
  trap 'on_cancel' HUP INT TERM
  set -m
  "$@" </dev/null >"$work/out" 2>"$work/err" &
  pid=$!
  ( sleep "$secs"; : >"$work/timedout"; sig_tree TERM; sleep 5; sig_tree KILL ) </dev/null >/dev/null 2>&1 &
  dog=$!
  set +m
  if ! kill -0 -"$pid" 2>/dev/null && kill -0 "$pid" 2>/dev/null; then
    kill -KILL "$pid" 2>/dev/null; rc=125
    echo "rex-pack update: the command did not get its own process group; it was stopped" >>"$work/err"
  fi
  wait "$pid"; w_rc=$?; [ "$rc" = 125 ] || rc=$w_rc
  while kill -0 "$pid" 2>/dev/null; do wait "$pid"; rc=$?; done
  if [ -f "$work/timedout" ]; then wait "$dog" 2>/dev/null; sig_tree KILL; to=true; rc=124
  else
    kill -TERM -"$dog" 2>/dev/null || kill -TERM "$dog" 2>/dev/null
    if [ "$cancelled" = true ]; then sleep 1; sig_tree KILL; [ "$rc" = 0 ] && rc=143; fi
  fi
  trap - HUP INT TERM
fi
tail -c ${OUTPUT_TAIL_BYTES} "$work/out" | redact >"$work/o"
tail -c ${OUTPUT_TAIL_BYTES} "$work/err" | redact >"$work/e"
printf '{"exitCode":%s,"timedOut":%s,"hostCheck":"%s"}' "$rc" "$to" "$host_check" >"$work/meta"
frame "$\{nonce}o" "$work/o"
frame "$\{nonce}e" "$work/e"
frame "$\{nonce}x" "$work/meta"
rm -rf "$work"
exit "$rc"
`;

export const SHIM_REFUSED_EXIT = 97;
export const VERSION_READ_SCRIPT =
  PRELUDE +
  sh`
unset REX_SERVER
p=$1; name=$1; shift
case "$p" in /*) ;; *) p=$(command -v "$p" 2>/dev/null) || { echo "rex-pack update: $name was not found" >&2; exit ${SHIM_REFUSED_EXIT}; } ;; esac
case "$p" in /*) ;; *) exit ${SHIM_REFUSED_EXIT} ;; esac
not_shim "$p" || { echo "rex-pack update: $p is a version-manager shim, so it was not run" >&2; exit ${SHIM_REFUSED_EXIT}; }
[ -f "$p" ] && [ -x "$p" ] || { echo "rex-pack update: $p is not an executable" >&2; exit ${SHIM_REFUSED_EXIT}; }
exec "$p" "$@"
`;

export function extractFramedText(output: string, nonce: string): string | null {
  const [begin, end] = [`__RP_UPD_BEGIN_${nonce}__`, `__RP_UPD_END_${nonce}__`];
  const endIdx = output.lastIndexOf(end);
  const beginIdx = endIdx < 0 ? -1 : output.lastIndexOf(begin, endIdx);
  if (beginIdx < 0) return null;
  const body = output.slice(beginIdx + begin.length, endIdx).replace(/\s+/g, "");
  if (body.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(body)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(body, "base64"));
  } catch {
    return null;
  }
}

export function extractFramedJson(output: string, nonce: string): unknown {
  const text = extractFramedText(output, nonce);
  try {
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

export const newNonce = (): string => randomBytes(8).toString("hex");
