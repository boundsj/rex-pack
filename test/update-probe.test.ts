import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  buildProbeScript, buildRexArchiveUpdateScript, extractFramedJson, extractFramedText, inventoryFromProbe,
  localActiveJobs, LocalRunner, restartRexServer, RexRemoteRunner, UPDATE_SESSION_PREFIX,
  type RestartDeps, type RestartOptions,
} from "../src/update/probe.ts";
import { resolveConfiguredTargets } from "../src/update/targets.ts";
import { Store } from "../src/store.ts";
import type { ExecAction, ExecResult, RexExec, TargetSpec } from "../src/update/types.ts";

// ---------------------------------------------------------------------------------------------------
// Fixtures

const SECRET = "sk-secret-token-1234567890";

/** Tools the probe needs, linked into a private bin so no jq, python, sqlite3, mise, or rex leaks in. */
const BASE_TOOLS = [
  "awk", "sed", "tr", "cut", "head", "tail", "cat", "mktemp", "rm", "base64", "uname", "realpath", "readlink",
  "grep", "dirname", "basename", "sleep", "wc", "env", "touch", "printf",
];

function tmp(prefix = "rp probe "): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function which(tool: string): string | null {
  for (const dir of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]) {
    if (existsSync(join(dir, tool))) return join(dir, tool);
  }
  return null;
}

function miniBin(root: string, extra: string[] = []): string {
  const dir = join(root, "minibin");
  mkdirSync(dir, { recursive: true });
  for (const tool of [...BASE_TOOLS, ...extra]) {
    const path = which(tool);
    if (path && !existsSync(join(dir, tool))) symlinkSync(path, join(dir, tool));
  }
  return dir;
}

function exe(path: string, body: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

function builtins(...ids: string[]): TargetSpec[] {
  const all = resolveConfiguredTargets({});
  return ids.map((id) => {
    const t = all.find((x) => x.id === id);
    assert.ok(t, id);
    return t;
  });
}

function probeArgv(nonce: string, dbCheck: boolean, targets: TargetSpec[]): string[] {
  const args = [nonce, dbCheck ? "1" : "0"];
  for (const t of targets) args.push(t.id, t.kind, t.cli ?? "-", t.command, t.customWrapper ? "1" : "0");
  return args;
}

function runProbe(env: NodeJS.ProcessEnv, targets: TargetSpec[], opts: { dbCheck?: boolean } = {}) {
  const nonce = "abc123def4567890";
  const r = spawnSync("/bin/sh", ["-c", buildProbeScript(), "rex-pack-probe", ...probeArgv(nonce, opts.dbCheck ?? false, targets)], {
    env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
  });
  const raw = extractFramedJson(r.stdout, nonce);
  const text = extractFramedText(r.stdout, nonce);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, raw, text, inv: inventoryFromProbe(raw, targets, "test") };
}

/** A host with a home dir and a private PATH: FAKE (tools under test), then the minimal toolset. */
function host(extraTools: string[] = []) {
  const root = tmp();
  const home = join(root, "home");
  const fake = join(root, "fake bin");
  const marks = join(root, "marks");
  mkdirSync(home, { recursive: true });
  mkdirSync(fake, { recursive: true });
  mkdirSync(marks, { recursive: true });
  // Default ps: nothing running.
  exe(join(fake, "ps"), "#!/bin/sh\nexit 0\n");
  const mini = miniBin(root, extraTools);
  const env: NodeJS.ProcessEnv = { PATH: `${fake}:${mini}`, HOME: home, MARKS: marks, LANG: "C" };
  return { root, home, fake, marks, mini, env, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// ---------------------------------------------------------------------------------------------------
// Probe script

test("probe passes paths with spaces and apostrophes as exact argv and never executes custom wrappers", () => {
  const h = host();
  try {
    const quoted = join(h.root, "dir with 'quotes'");
    const claude = exe(join(quoted, "claude"), [
      "#!/bin/sh",
      'printf "%s\\n" "$#" "$@" > "$MARKS/claude-argv"',
      'echo "2.1.400 (Claude Code)"',
    ].join("\n"));
    const wrapper = exe(join(quoted, "fake-claude"), '#!/bin/sh\ntouch "$MARKS/wrapper-ran"\n');
    const evilId = "evil$(touch pwned)'x";
    const targets: TargetSpec[] = [
      ...builtins("claude"),
      { id: evilId, kind: "cli", cli: "claude", label: "evil", command: wrapper, aliases: [], customWrapper: true },
    ];
    const r = runProbe({ ...h.env, PATH: `${quoted}:${h.env.PATH}` }, targets);
    assert.equal(r.status, 0, r.stderr);
    const c = r.inv.clis.claude!;
    assert.equal(c.installed, true);
    assert.equal(c.resolvedPath, claude);
    assert.equal(c.versionRaw, "2.1.400 (Claude Code)");
    assert.deepEqual(readFileSync(join(h.marks, "claude-argv"), "utf8").split("\n").filter(Boolean), ["1", "--version"]);
    const w = r.inv.clis[evilId]!;
    assert.ok(w, "custom wrapper keyed by its exact id");
    assert.equal(w.installed, true);
    assert.equal(w.resolvedPath, wrapper);
    assert.equal(w.versionRaw, null);
    assert.equal(w.customWrapper, true);
    assert.equal(existsSync(join(h.marks, "wrapper-ran")), false, "custom wrapper must never run");
    assert.equal(existsSync(join(process.cwd(), "pwned")), false);
    assert.equal(existsSync(join(h.home, "pwned")), false);
  } finally {
    h.cleanup();
  }
});

test("probe never runs a lazy mise shim: mise which fails -> not installed; succeeds -> real binary only", () => {
  const h = host();
  try {
    const shims = join(h.home, ".local/share/mise/shims");
    const codexReal = exe(join(h.home, ".local/share/mise/installs/codex/0.173.0/codex"), [
      "#!/bin/sh", 'printf "%s\\n" "$@" > "$MARKS/codex-real-argv"', 'echo "codex-cli 0.173.0"',
    ].join("\n"));
    const mise = exe(join(h.fake, "mise"), [
      "#!/bin/sh",
      'name=$(basename "$0")',
      'if [ "$name" != mise ]; then touch "$MARKS/shim-ran-$name"; echo "installing $name"; exit 0; fi',
      'echo "$*" >> "$MARKS/mise-calls"',
      `if [ "$1" = which ] && [ "$2" = codex ]; then echo '${codexReal}'; exit 0; fi`,
      'if [ "$1" = which ]; then echo "mise ERROR $2 is not installed" >&2; exit 1; fi',
      'touch "$MARKS/mise-other"; exit 1',
    ].join("\n"));
    mkdirSync(shims, { recursive: true });
    symlinkSync(mise, join(shims, "muse"));
    symlinkSync(mise, join(shims, "codex"));
    const r = runProbe({ ...h.env, PATH: `${shims}:${h.env.PATH}` }, builtins("muse", "codex"));
    assert.equal(r.status, 0, r.stderr);
    const muse = r.inv.clis.muse!;
    assert.equal(muse.installed, false);
    assert.equal(muse.isMiseShim, true);
    assert.equal(muse.versionRaw, null);
    const codex = r.inv.clis.codex!;
    assert.equal(codex.installed, true);
    assert.equal(codex.isMiseShim, true);
    assert.equal(codex.miseTool, "codex");
    assert.equal(codex.realPath, codexReal);
    assert.equal(codex.versionRaw, "codex-cli 0.173.0");
    assert.equal(readFileSync(join(h.marks, "codex-real-argv"), "utf8").trim(), "--version");
    const marks = readdirSync(h.marks);
    assert.ok(!marks.some((m) => m.startsWith("shim-ran-")), `a shim ran: ${marks.join(", ")}`);
    assert.ok(!marks.includes("mise-other"));
    assert.deepEqual(readFileSync(join(h.marks, "mise-calls"), "utf8").trim().split("\n").sort(), ["which codex", "which muse"]);
  } finally {
    h.cleanup();
  }
});

test("probe unsets MUSE_LAUNCHER_INSTALL and sets MUSE_NO_AUTO_UPDATE=1 before running muse", () => {
  const h = host();
  try {
    exe(join(h.fake, "muse"), [
      "#!/bin/sh",
      "# Muse launcher v4: execs muse-bin-<version>",
      'echo "MLI=${MUSE_LAUNCHER_INSTALL-unset} NAU=${MUSE_NO_AUTO_UPDATE-unset}" > "$MARKS/muse-env"',
      'if [ -n "${MUSE_LAUNCHER_INSTALL-}" ]; then touch "$MARKS/muse-installed"; fi',
      'echo "Muse Code 1.4.25 (1.4.25-R9361.1)"',
    ].join("\n"));
    const r = runProbe({ ...h.env, MUSE_LAUNCHER_INSTALL: "1", MUSE_NO_AUTO_UPDATE: "0" }, builtins("muse"));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(h.marks, "muse-env"), "utf8").trim(), "MLI=unset NAU=1");
    assert.equal(existsSync(join(h.marks, "muse-installed")), false);
    assert.equal(r.inv.clis.muse!.isMuseLauncher, true);
    assert.equal(r.inv.clis.muse!.versionRaw, "Muse Code 1.4.25 (1.4.25-R9361.1)");
  } finally {
    h.cleanup();
  }
});

test("probe detects Pi's update override (env or settings) without running it or pi update", () => {
  const h = host();
  try {
    exe(join(h.fake, "pi"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$MARKS/pi-calls"\necho 1.6.1\n');
    const r = runProbe({ ...h.env, PI_SELF_UPDATE_COMMAND: `touch ${join(h.marks, "override-ran")}` }, builtins("pi"));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.inv.clis.pi!.piSelfUpdateOverride, "PI_SELF_UPDATE_COMMAND");
    assert.ok(!r.text!.includes("touch"), "the override command itself is not reported");

    mkdirSync(join(h.home, ".pi/agent"), { recursive: true });
    writeFileSync(join(h.home, ".pi/agent/settings.json"), JSON.stringify({ selfUpdateCommand: "sudo pi-updater" }, null, 2));
    const r2 = runProbe(h.env, builtins("pi"));
    assert.match(r2.inv.clis.pi!.piSelfUpdateOverride ?? "", /selfUpdateCommand/);

    writeFileSync(join(h.home, ".pi/agent/settings.json"), JSON.stringify({ theme: "dark" }));
    assert.equal(runProbe(h.env, builtins("pi")).inv.clis.pi!.piSelfUpdateOverride, null);

    assert.equal(existsSync(join(h.marks, "override-ran")), false);
    assert.deepEqual(readFileSync(join(h.marks, "pi-calls"), "utf8").trim().split("\n"), ["--version", "--version", "--version"]);
  } finally {
    h.cleanup();
  }
});

test("probe projects ps on the host: counts only, secrets never leave, helpers and rex-pack ignored", () => {
  const h = host();
  try {
    const lines = [
      "  100     1 /usr/local/bin/agy --resume abc",
      "  101     1 /home/u/.local/share/muse/muse-bin-1.4.25 --session x",
      "  102     1 node /home/u/.local/share/mise/installs/node/26/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js --mode rpc",
      "  103     1 /Users/u/.local/bin/claude --chrome-native-host chrome-extension://abc/",
      "  104     1 /Applications/Grok Bot.app/Contents/MacOS/grok --type=renderer",
      "  105     1 /Applications/ChatGPT for Chrome/codex --helper",
      "  106     1 rex-pack wait agy-123",
      "  107     1 node /Users/u/rex-pack/dist/cli.js wait agy-456",
      `  108     1 /usr/local/bin/claude --api-key ${SECRET} -p hello`,
      "  109     1 node /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js exec",
      "  110     1 /Library/Crashpad/grok_handler --database=x",
    ];
    exe(join(h.fake, "ps"), `#!/bin/sh\ncat <<'EOF'\n${lines.join("\n")}\nEOF\n`);
    const targets = builtins("claude", "codex", "agy", "pi", "grok", "muse");
    const r = runProbe(h.env, targets);
    assert.equal(r.status, 0, r.stderr);
    for (const out of [r.stdout, r.stderr, r.text ?? "", JSON.stringify(r.raw), JSON.stringify(r.inv)]) {
      assert.ok(!out.includes(SECRET), "secret leaked");
      assert.ok(!out.includes("sk-secret"), "secret prefix leaked");
      assert.ok(!out.includes("chrome-extension"), "raw ps args leaked");
    }
    const counts = (r.raw as { ps: { ok: boolean; counts: Record<string, number> } }).ps;
    assert.equal(counts.ok, true);
    assert.deepEqual(counts.counts, { claude: 1, codex: 1, agy: 1, pi: 1, muse: 1 });
    assert.equal(r.inv.clis.agy!.inUse, true);
    assert.equal(r.inv.clis.agy!.inUseReason, "1 running process");
    assert.equal(r.inv.clis.grok!.inUse, false);
    assert.equal(r.inv.clis.grok!.inUseUnknown, false);
  } finally {
    h.cleanup();
  }
});

test("probe reports inUseUnknown when ps fails", () => {
  const h = host();
  try {
    exe(join(h.fake, "ps"), "#!/bin/sh\necho 'ps: not permitted' >&2\nexit 1\n");
    const r = runProbe(h.env, builtins("claude"));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.inv.clis.claude!.inUseUnknown, true);
    assert.equal(r.inv.clis.claude!.inUse, false);
  } finally {
    h.cleanup();
  }
});

function makeJobsDb(path: string, legacy: boolean, rows: Array<[string, string | null, string]>): void {
  const db = new DatabaseSync(path);
  db.exec(legacy
    ? "CREATE TABLE jobs (id TEXT PRIMARY KEY, provider TEXT NOT NULL, status TEXT NOT NULL)"
    : "CREATE TABLE jobs (id TEXT PRIMARY KEY, provider TEXT NOT NULL, worker_name TEXT, status TEXT NOT NULL)");
  rows.forEach(([provider, worker, status], i) => {
    if (legacy) db.prepare("INSERT INTO jobs VALUES (?, ?, ?)").run(`j${i}`, provider, status);
    else db.prepare("INSERT INTO jobs VALUES (?, ?, ?, ?)").run(`j${i}`, provider, worker, status);
  });
  db.close();
}

test("probe checks active rex-pack jobs read-only: current and legacy schema, unreadable, and no sqlite3", () => {
  const h = host(["sqlite3"]);
  try {
    const state = join(h.root, "state dir");
    mkdirSync(state, { recursive: true });
    const env = { ...h.env, REX_PACK_STATE_DIR: state };
    const targets = [...builtins("claude", "codex", "agy")].map((t) => (t.id === "claude" ? { ...t, aliases: ["opus"] } : t));
    const dbPath = join(state, "jobs.sqlite");

    makeJobsDb(dbPath, false, [["claude", "opus", "running"], ["codex", null, "done"], ["agy", null, "waiting"]]);
    const before = readFileSync(dbPath);
    let r = runProbe(env, targets, { dbCheck: true });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.inv.clis.claude!.inUse, true);
    assert.equal(r.inv.clis.claude!.inUseReason, "1 active rex-pack job");
    assert.equal(r.inv.clis.codex!.inUse, false);
    assert.equal(r.inv.clis.agy!.inUse, true);
    assert.ok(readFileSync(dbPath).equals(before), "the probe must not write the jobs database");

    rmSync(dbPath);
    makeJobsDb(dbPath, true, [["codex", null, "running"]]);
    r = runProbe(env, targets, { dbCheck: true });
    assert.equal(r.inv.clis.codex!.inUse, true);
    assert.equal(r.inv.clis.claude!.inUseUnknown, false);

    rmSync(dbPath);
    writeFileSync(dbPath, "this is not a database at all, not even close............................................");
    r = runProbe(env, targets, { dbCheck: true });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.inv.clis.claude!.inUseUnknown, true);

    // Same unreadable file, but no sqlite3 on the host: the job check is skipped, the probe still works.
    rmSync(join(h.mini, "sqlite3"));
    r = runProbe(env, targets, { dbCheck: true });
    assert.equal(r.status, 0, r.stderr);
    assert.equal((r.raw as { jobs: { state: string } }).jobs.state, "no_sqlite");
    assert.equal(r.inv.clis.claude!.inUseUnknown, false);

    // XDG_STATE_HOME fallback.
    const xdg = join(h.root, "xdg");
    mkdirSync(join(xdg, "rex-pack"), { recursive: true });
    symlinkSync(which("sqlite3")!, join(h.mini, "sqlite3"));
    makeJobsDb(join(xdg, "rex-pack", "jobs.sqlite"), false, [["agy", "agy-high", "blocked"]]);
    r = runProbe({ ...h.env, XDG_STATE_HOME: xdg }, targets.map((t) => (t.id === "agy" ? { ...t, aliases: ["agy-high"] } : t)), { dbCheck: true });
    assert.equal(r.inv.clis.agy!.inUse, true);
  } finally {
    h.cleanup();
  }
});

test("localActiveJobs reads through Store.readOnly and tolerates legacy and unreadable databases", () => {
  const root = tmp();
  try {
    assert.equal(localActiveJobs(join(root, "missing.sqlite")).state, "absent");

    const current = join(root, "current.sqlite");
    new Store(current).close();
    const db = new DatabaseSync(current);
    const insert = db.prepare(`INSERT INTO jobs (id, parent_block, provider, model, label, workdir, job_dir, status, created_at, worker_name)
      VALUES (?, 'block:x', ?, 'cli-default', 'l', '/w', '/j', ?, '2026-12-01T00:00:00Z', ?)`);
    insert.run("a", "claude", "running", "opus");
    insert.run("b", "codex", "done", null);
    insert.run("c", "agy", "launching", null);
    db.close();
    assert.deepEqual(localActiveJobs(current), { state: "ok", names: { opus: 1, agy: 1 } });

    const legacy = join(root, "legacy.sqlite");
    makeJobsDb(legacy, true, [["grok", null, "running"], ["muse", null, "cancelled"]]);
    assert.deepEqual(localActiveJobs(legacy), { state: "ok", names: { grok: 1 } });

    const junk = join(root, "junk.sqlite");
    writeFileSync(junk, "garbage".repeat(100));
    assert.equal(localActiveJobs(junk).state, "unreadable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("probe reports the Rex server without jq or python", () => {
  const h = host();
  try {
    const bin = join(h.home, ".local/bin");
    const rex = exe(join(bin, "rex"), [
      "#!/bin/sh",
      'case "$1 $2" in',
      '  "server status") cat <<EOF',
      "{",
      '  "endpoint": "unix:///tmp/rex.sock",',
      `  "pid": $$,`,
      '  "instance_id": "inst-1",',
      '  "host_id": "host-1",',
      '  "rex_version": "0.1.0-preview.25",',
      '  "session_count": 3,',
      '  "tailscale": { "account": { "login_name": "someone@example.com" } }',
      "}",
      "EOF",
      "  ;;",
      '  "version ") echo "rex 0.1.0-preview.25"; echo "commit: abc" ;;',
      "  *) exit 2 ;;",
      "esac",
    ].join("\n"));
    // The running server's pid is the fake's own pid; ps -p reports the fake binary.
    exe(join(h.fake, "ps"), `#!/bin/sh\nif [ "$1" = -p ]; then echo '${rex}'; fi\nexit 0\n`);
    mkdirSync(join(h.home, ".config/systemd/user"), { recursive: true });
    writeFileSync(join(h.home, ".config/systemd/user/rex.service"), `[Service]\nExecStart=%h/.local/bin/rex server run\n`);
    const r = runProbe({ ...h.env, PATH: `${bin}:${h.env.PATH}` }, builtins("rex-server"));
    assert.equal(r.status, 0, r.stderr);
    const s = r.inv.rexServer;
    assert.equal(s.installed, true);
    assert.equal(s.hostId, "host-1");
    assert.equal(r.inv.hostId, "host-1");
    assert.equal(s.instanceId, "inst-1");
    assert.equal(s.runningVersion, "0.1.0-preview.25");
    assert.equal(s.diskVersion, "rex 0.1.0-preview.25");
    assert.equal(s.channel, "preview");
    assert.equal(s.runningBinaryPath, rex);
    assert.equal(s.pathBinaryPath, rex);
    assert.equal(s.binaryMatchesRunning, true);
    assert.equal(s.binaryWritable, true);
    assert.equal(s.isRexAppManaged, false);
    assert.equal(s.isSystemPackage, false);
    assert.equal(s.activeSessions, 3);
    assert.equal(s.sessionStateUnknown, false);
    if (s.os === "linux") assert.equal(s.serviceManager, "systemd-user");
    else assert.equal(s.serviceManager, "none");
    assert.ok(!r.text!.includes("someone@example.com"));
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------------
// Frames

function frame(nonce: string, json: unknown, width = 0): string {
  const b64 = Buffer.from(JSON.stringify(json)).toString("base64");
  const body = width > 0 ? b64.match(new RegExp(`.{1,${width}}`, "g"))!.join("\r\n") : b64;
  return `__RP_UPD_BEGIN_${nonce}__\n${body}\n__RP_UPD_END_${nonce}__`;
}

test("extractFramedJson handles hard-wrapped base64, banner noise, and damaged or missing frames", () => {
  const doc = { v: 1, path: "/Users/x/dir with 'quotes'/claude", ünï: "çødé" };
  const noisy = `Last login: Mon Dec 1 on ttys001\r\nWelcome to fish!\n${frame("n1", doc, 13)}\n$ \n`;
  assert.deepEqual(extractFramedJson(noisy, "n1"), doc);
  // Terminal soft wraps can split base64 lines anywhere, even mid-quad.
  assert.deepEqual(extractFramedJson(frame("n1", doc, 7), "n1"), doc);
  // Last complete frame wins.
  assert.deepEqual(extractFramedJson(`${frame("n1", { a: 1 })}\n${frame("n1", { a: 2 })}`, "n1"), { a: 2 });
  // Wrong nonce, missing end, missing begin, damaged body, truncated body, non-JSON.
  assert.equal(extractFramedJson(noisy, "n2"), null);
  assert.equal(extractFramedJson(noisy.replace("__RP_UPD_END_n1__", ""), "n1"), null);
  assert.equal(extractFramedJson(noisy.replace("__RP_UPD_BEGIN_n1__", ""), "n1"), null);
  assert.equal(extractFramedJson(noisy.replace(/(__RP_UPD_BEGIN_n1__\s+\S{4})/, "$1!*"), "n1"), null);
  const full = frame("n1", doc);
  assert.equal(extractFramedJson(full.replace(/(__RP_UPD_BEGIN_n1__\n\S{8})\S{4}/, "$1"), "n1"), null);
  assert.equal(extractFramedJson(`__RP_UPD_BEGIN_n1__\n${Buffer.from("not json").toString("base64")}\n__RP_UPD_END_n1__`, "n1"), null);
  assert.equal(extractFramedText(`__RP_UPD_BEGIN_n1__\n\n__RP_UPD_END_n1__`, "n1"), "");
});

// ---------------------------------------------------------------------------------------------------
// Release archive updater

function archiveFixture() {
  const root = tmp("rp archive ");
  const dest = join(root, "rex bin dir", "rex");
  exe(dest, '#!/bin/sh\necho "rex 0.1.0-preview.25"\n');
  const stage = join(root, "stage");
  exe(join(stage, "rex-linux-amd64", "rex"), '#!/bin/sh\necho "rex 0.1.0-preview.27"\n');
  const archive = join(root, "downloads", "rex-darwin-arm64.tar.gz");
  mkdirSync(join(archive, ".."), { recursive: true });
  const tar = spawnSync("tar", ["-czf", archive, "-C", stage, "rex-linux-amd64"]);
  assert.equal(tar.status, 0, String(tar.stderr));
  const sha = createHash("sha256").update(readFileSync(archive)).digest("hex");
  const manifest = (overrides: { sha?: string; url?: string; version?: string } = {}): string => {
    const path = join(root, `manifest-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(path, JSON.stringify({
      schemaVersion: 1, product: "rex", channel: "preview", version: overrides.version ?? "0.1.0-preview.27",
      artifacts: [
        { os: "linux", arch: "amd64", filename: "rex-linux-amd64.tar.gz", sha256: "0".repeat(64), downloadUrl: "file:///nonexistent.tar.gz" },
        {
          os: "darwin", arch: "arm64", filename: "rex-darwin-arm64.tar.gz", sha256: overrides.sha ?? sha,
          downloadUrl: overrides.url ?? pathToFileURL(archive).href,
        },
      ],
    }));
    return pathToFileURL(path).href;
  };
  const run = (manifestUrl: string) => spawnSync("/bin/sh", ["-c", buildRexArchiveUpdateScript(), "rex-archive", manifestUrl, "darwin", "arm64", dest], {
    encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: root }, timeout: 60_000,
  });
  const leftovers = () => readdirSync(join(dest, "..")).filter((f) => f !== "rex");
  return { root, dest, manifest, run, leftovers, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("rex archive updater verifies SHA-256 and atomically replaces the binary", () => {
  const f = archiveFixture();
  try {
    const r = f.run(f.manifest());
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /version=0\.1\.0-preview\.27/);
    assert.match(readFileSync(f.dest, "utf8"), /0\.1\.0-preview\.27/);
    assert.deepEqual(f.leftovers(), []);
    // Already current: no download needed (a broken download URL is never touched).
    const again = f.run(f.manifest({ url: "file:///does/not/exist.tar.gz" }));
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /already at 0\.1\.0-preview\.27/);
  } finally {
    f.cleanup();
  }
});

test("rex archive updater leaves the existing binary intact on bad SHA-256 or failed download", () => {
  const f = archiveFixture();
  try {
    const original = readFileSync(f.dest);
    const bad = f.run(f.manifest({ sha: "a".repeat(64) }));
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /SHA-256 mismatch/);
    assert.ok(readFileSync(f.dest).equals(original));
    assert.deepEqual(f.leftovers(), []);

    const missing = f.run(f.manifest({ url: pathToFileURL(join(f.root, "nope.tar.gz")).href }));
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /download failed/);
    assert.ok(readFileSync(f.dest).equals(original));
    assert.deepEqual(f.leftovers(), []);

    const noManifest = f.run(pathToFileURL(join(f.root, "no-manifest.json")).href);
    assert.notEqual(noManifest.status, 0);
    assert.ok(readFileSync(f.dest).equals(original));
  } finally {
    f.cleanup();
  }
});

test("LocalRunner runs the archive action through the same script", async () => {
  const f = archiveFixture();
  try {
    const url = f.manifest();
    const runner = new LocalRunner({ env: { PATH: "/usr/bin:/bin", HOME: f.root }, manifestUrl: () => url });
    const action: ExecAction = { kind: "rex-archive", channel: "preview", os: "darwin", arch: "arm64", destPath: f.dest, serviceManager: "none" };
    const r = await runner.execAction(action, { timeoutMs: 60_000 });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(readFileSync(f.dest, "utf8"), /preview\.27/);
  } finally {
    f.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------------
// LocalRunner

test("LocalRunner keeps argv exact, applies env changes non-interactively, and kills on timeout or abort", async () => {
  const root = tmp();
  try {
    const runner = new LocalRunner({ env: { PATH: "/usr/bin:/bin", HOME: root, MUSE_LAUNCHER_INSTALL: "1", REX_PACK_STATE_DIR: "/x" } });
    const r = await runner.execAction({
      kind: "argv", file: "/bin/sh",
      args: ["-c", 'printf "[%s]\\n" "$@"; echo "CI=$CI MLI=${MUSE_LAUNCHER_INSTALL-unset} X=$X RP=${REX_PACK_STATE_DIR-unset}"; pwd', "sh", "a b", "it's", "$(nope)"],
      env: { MUSE_LAUNCHER_INSTALL: null, X: "1" },
      cwd: root,
    }, { timeoutMs: 10_000 });
    assert.equal(r.exitCode, 0, r.stderr);
    const lines = r.stdout.trim().split("\n");
    assert.deepEqual(lines.slice(0, 3), ["[a b]", "[it's]", "[$(nope)]"]);
    assert.equal(lines[3], "CI=1 MLI=unset X=1 RP=unset");
    assert.ok([root, realpathSync(root)].includes(lines[4]!), lines[4]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const runner = new LocalRunner({ env: { PATH: "/usr/bin:/bin" } });
  const t0 = Date.now();
  const slow = await runner.execAction({ kind: "argv", file: "/bin/sh", args: ["-c", "sleep 30"] }, { timeoutMs: 300 });
  assert.equal(slow.timedOut, true);
  assert.equal(slow.exitCode, null);
  assert.ok(Date.now() - t0 < 5000);

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const aborted = await runner.execAction({ kind: "argv", file: "/bin/sh", args: ["-c", "sleep 30"] }, { timeoutMs: 30_000, signal: ac.signal });
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.exitCode, null);
});

test("LocalRunner probes with its local jobs database and re-resolves mise which for versions", async () => {
  const h = host(["sqlite3"]);
  try {
    const state = join(h.root, "state");
    mkdirSync(state, { recursive: true });
    makeJobsDb(join(state, "jobs.sqlite"), true, [["grok", null, "running"]]);
    exe(join(h.fake, "grok"), "#!/bin/sh\necho 'grok 1.0.97 (abc) [stable]'\n");
    // After `mise upgrade`, the old versioned path is gone; `mise which` names the new one.
    const newGrok = exe(join(h.home, ".local/share/mise/installs/grok/1.0.98/grok"), "#!/bin/sh\necho 'grok 1.0.98 (def) [stable]'\n");
    exe(join(h.fake, "mise"), `#!/bin/sh\n[ "$1" = which ] && [ "$2" = grok ] && { echo '${newGrok}'; exit 0; }\nexit 1\n`);
    const runner = new LocalRunner({ env: { ...h.env, REX_PACK_STATE_DIR: state } });
    const [grok] = builtins("grok");
    const inv = await runner.probeHost([grok!]);
    assert.equal(inv.probeError, undefined);
    assert.equal(inv.clis.grok!.inUse, true);
    assert.match(inv.clis.grok!.inUseReason ?? "", /rex-pack job/);
    assert.equal(await runner.readTargetVersion(grok!, { miseTool: "grok" }), "1.0.98");
    assert.equal(await runner.readTargetVersion(grok!, {}), "1.0.97");
    const pre = await runner.preflightTarget(grok!);
    assert.ok("versionRaw" in pre && pre.installed);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------------
// RexRemoteRunner

type Handler = (args: string[], opts: { timeoutMs?: number; signal?: AbortSignal }) => Promise<Partial<ExecResult>> | Partial<ExecResult>;

class FakeRex implements RexExec {
  calls: Array<{ args: string[]; signalAborted: boolean | null; at: number }> = [];
  events: string[];
  private handlers: Record<string, Handler>;
  constructor(handlers: Record<string, Handler>, events: string[] = []) {
    this.handlers = handlers;
    this.events = events;
  }
  async runRex(args: string[], opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ExecResult> {
    assert.equal(args[0], "-S");
    const rest = args.slice(2);
    const sub = rest[0] === "server" ? `server ${rest[1]}` : rest[0]!;
    this.calls.push({ args: rest, signalAborted: opts.signal ? opts.signal.aborted : null, at: Date.now() });
    this.events.push(`rex ${sub}`);
    const handler = this.handlers[sub];
    const r = handler ? await handler(rest, opts) : { exitCode: 0 };
    return { exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: false, durationMs: 1, ...r };
  }
  sub(name: string) {
    return this.calls.filter((c) => (c.args[0] === "server" ? `server ${c.args[1]}` : c.args[0]) === name);
  }
}

const CREATED = (sid = "session:s1", bid = "block:b1") => JSON.stringify({
  session_id: sid, initial_windows: [{ window_id: "window:w1", block_ids: [bid], revision: 1 }],
});

/** A fake Rex host that really runs the session command locally and serves a hard-wrapped capture. */
function executingRex(env: NodeJS.ProcessEnv, extra: Record<string, Handler> = {}) {
  let output = "";
  let code = 0;
  const rex = new FakeRex({
    new: (args) => {
      const dash = args.indexOf("--");
      const [file, ...rest] = args.slice(dash + 1);
      const r = spawnSync(file!, rest, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
      code = r.status ?? 1;
      const merged = `Last login: today\r\n${r.stdout}${r.stderr}`;
      // An 80-column terminal hard-wraps long lines.
      output = merged.split("\n").flatMap((l) => l.match(/.{1,80}/g) ?? [""]).join("\n");
      return { exitCode: 0, stdout: CREATED() };
    },
    wait: () => ({ exitCode: code, stdout: JSON.stringify({ exit_code: code, ...(code ? { error: `exit status ${code}` } : {}) }) }),
    capture: () => ({ exitCode: 0, stdout: output }),
    kill: () => ({ exitCode: 0 }),
    ...extra,
  });
  return rex;
}

test("RexRemoteRunner: new -> wait -> capture -> kill, with exact argv and separate stdout/stderr", async () => {
  const events: string[] = [];
  const rex = executingRex({ PATH: "/usr/bin:/bin", HOME: tmpdir() });
  rex.events = events;
  const runner = new RexRemoteRunner({
    rex, selector: "afk", hostLabel: "afk", nonce: () => "feedc0de12345678",
    onSessionNonce: (label) => events.push(`register ${label}`),
  });
  const r = await runner.execAction({
    kind: "argv", file: "/bin/sh",
    args: ["-c", 'printf "[%s]\\n" "$@"; echo "warn CI=$CI" >&2; exit 3', "sh", "dir with 'quotes'", "$(x)"],
  }, { timeoutMs: 20_000 });
  assert.equal(r.exitCode, 3);
  assert.equal(r.stdout, "[dir with 'quotes']\n[$(x)]\n");
  assert.equal(r.stderr, "warn CI=1\n");
  assert.equal(r.transportError, undefined);
  assert.equal(r.cleanupWarning, undefined);
  assert.deepEqual(events, [`register ${UPDATE_SESSION_PREFIX}feedc0de12345678`, "rex new", "rex wait", "rex capture", "rex kill"]);
  const newArgs = rex.sub("new")[0]!.args;
  assert.deepEqual(newArgs.slice(0, 5), ["new", `${UPDATE_SESSION_PREFIX}feedc0de12345678`, "--keep-open", "--json", "--"]);
  const waitArgs = rex.sub("wait")[0]!.args;
  assert.deepEqual([waitArgs[1], waitArgs[2], waitArgs[5], waitArgs[6]], ["-s", "session:s1", "--json", "block:b1"]);
  assert.deepEqual(rex.sub("kill")[0]!.args, ["kill", "session:s1"]);
  assert.equal(runner.registeredNonces.size, 0);
});

test("RexRemoteRunner probes a remote host through the wrapper and subtracts its own session", async () => {
  const h = host(["sqlite3"]);
  try {
    exe(join(h.fake, "codex"), "#!/bin/sh\necho 'codex-cli 0.172.0'\n");
    exe(join(h.fake, "ps"), `#!/bin/sh\necho '  9 1 /usr/bin/codex --token ${SECRET}'\n`);
    const rex = executingRex(h.env);
    const runner = new RexRemoteRunner({ rex, selector: "clawd", hostLabel: "Clawd Mac Mini" });
    const inv = await runner.probeHost(builtins("codex", "claude"));
    assert.equal(inv.probeError, undefined);
    assert.equal(inv.hostLabel, "Clawd Mac Mini");
    assert.equal(inv.clis.codex!.installed, true);
    assert.equal(inv.clis.codex!.versionRaw, "codex-cli 0.172.0");
    assert.equal(inv.clis.codex!.inUse, true);
    assert.equal(inv.clis.claude!.installed, false);
    const captured = (await rex.runRex(["-S", "clawd", "capture"])).stdout;
    assert.ok(!captured.includes(SECRET), "secret reached remote scrollback");
    assert.ok(!JSON.stringify(inv).includes(SECRET));
  } finally {
    h.cleanup();
  }
});

test("RexRemoteRunner reconciles an ambiguous `new` by nonce and kills the orphan", async () => {
  let label = "";
  const rex = new FakeRex({
    new: (args) => {
      label = args[1]!;
      return { exitCode: null, timedOut: false, transportError: "connection reset", stderr: "Error: connection reset by peer" };
    },
    ls: () => ({
      exitCode: 0,
      stdout: JSON.stringify({ sessions: [{ session_id: "session:other", label: "work" }, { session_id: "session:orphan", label }] }),
    }),
    kill: () => ({ exitCode: 0 }),
  });
  const runner = new RexRemoteRunner({ rex, selector: "afk" });
  const r = await runner.execAction({ kind: "argv", file: "true", args: [] }, { timeoutMs: 10_000 });
  assert.equal(r.exitCode, null);
  assert.match(r.transportError ?? "", /rex new failed/);
  assert.deepEqual(rex.sub("kill").map((c) => c.args), [["kill", "session:orphan"]]);
  assert.equal(r.cleanupWarning, undefined);
  assert.equal(runner.registeredNonces.size, 0);
  assert.equal(rex.sub("wait").length, 0);
});

test("RexRemoteRunner reports unconfirmed cleanup when ls or kill replies are lost", async () => {
  const rex = executingRex({ PATH: "/usr/bin:/bin" }, {
    kill: () => ({ exitCode: null, transportError: "EOF", stderr: "Error: connection lost" }),
  });
  const runner = new RexRemoteRunner({ rex, selector: "afk", hostLabel: "afk" });
  const r = await runner.execAction({ kind: "argv", file: "/bin/echo", args: ["ok"] }, { timeoutMs: 20_000 });
  assert.equal(r.exitCode, 0, "the command's own result is not masked");
  assert.equal(r.stdout, "ok\n");
  assert.match(r.cleanupWarning ?? "", /could not confirm cleanup of Rex session rex-pack-update-[0-9a-f]+ \(session:s1\) on afk/);
  assert.equal(runner.cleanupWarnings.length, 1);
  assert.equal(runner.registeredNonces.size, 1, "the nonce stays registered for later reconciliation");

  const lost = new FakeRex({ new: () => ({ exitCode: null, timedOut: true }), ls: () => ({ exitCode: null, transportError: "down" }) });
  const runner2 = new RexRemoteRunner({ rex: lost, selector: "afk", hostLabel: "afk" });
  const r2 = await runner2.execAction({ kind: "argv", file: "true", args: [] }, { timeoutMs: 2_000 });
  assert.equal(r2.timedOut, true);
  assert.match(r2.cleanupWarning ?? "", /could not confirm cleanup on afk/);
});

function hangingWait(): Handler {
  return (_args, opts) => new Promise((resolve) => {
    const done = (r: Partial<ExecResult>) => { clearTimeout(t); resolve(r); };
    const t = setTimeout(() => done({ exitCode: 1, stderr: "Error: wait timed out after 1s: context deadline exceeded", timedOut: false }), opts.timeoutMs ?? 60_000);
    opts.signal?.addEventListener("abort", () => done({ exitCode: null, aborted: true }), { once: true });
  });
}

test("RexRemoteRunner timeout still runs a bounded cleanup kill", async () => {
  const rex = new FakeRex({ new: () => ({ exitCode: 0, stdout: CREATED() }), wait: hangingWait(), kill: () => ({ exitCode: 0 }) });
  const runner = new RexRemoteRunner({ rex, selector: "afk" });
  const t0 = Date.now();
  const r = await runner.execAction({ kind: "argv", file: "sleep", args: ["600"] }, { timeoutMs: 1_500 });
  assert.equal(r.timedOut, true);
  assert.equal(r.exitCode, null);
  assert.ok(Date.now() - t0 < 6_000);
  assert.equal(rex.sub("kill").length, 1);
  // The remote watchdog gets the same budget as the target.
  const newArgs = rex.sub("new")[0]!.args;
  const wrapperArgs = newArgs.slice(newArgs.indexOf("rex-pack-update") + 1);
  assert.equal(wrapperArgs[1], "2");
});

test("RexRemoteRunner abort still runs cleanup kill with its own live signal", async () => {
  const rex = new FakeRex({ new: () => ({ exitCode: 0, stdout: CREATED("session:abc") }), wait: hangingWait(), kill: () => ({ exitCode: 0 }) });
  const runner = new RexRemoteRunner({ rex, selector: "afk" });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  const r = await runner.execAction({ kind: "argv", file: "sleep", args: ["600"] }, { timeoutMs: 60_000, signal: ac.signal });
  assert.equal(r.aborted, true);
  const kills = rex.sub("kill");
  assert.equal(kills.length, 1);
  assert.deepEqual(kills[0]!.args, ["kill", "session:abc"]);
  assert.equal(kills[0]!.signalAborted, false);
  assert.equal(runner.registeredNonces.size, 0);

  // Aborted while `new` was in flight: reconcile by nonce.
  const rex2 = new FakeRex({
    new: (_a, opts) => new Promise((resolve) => opts.signal?.addEventListener("abort", () => resolve({ aborted: true }), { once: true })),
    ls: () => ({ exitCode: 0, stdout: JSON.stringify({ sessions: [] }) }),
  });
  const runner2 = new RexRemoteRunner({ rex: rex2, selector: "afk" });
  const ac2 = new AbortController();
  setTimeout(() => ac2.abort(), 50);
  const r2 = await runner2.execAction({ kind: "argv", file: "true", args: [] }, { timeoutMs: 60_000, signal: ac2.signal });
  assert.equal(r2.aborted, true);
  assert.equal(rex2.sub("ls").length, 1);
  assert.equal(rex2.sub("ls")[0]!.signalAborted, false);
});

test("the remote wrapper's watchdog kills a hanging child even with nobody waiting", () => {
  const rex = executingRex({ PATH: "/usr/bin:/bin" });
  // Drive the wrapper directly as Rex would, with a 1-second watchdog.
  return (async () => {
    const runner = new RexRemoteRunner({ rex, selector: "afk" });
    const t0 = Date.now();
    const r = await runner.execAction({ kind: "argv", file: "/bin/sh", args: ["-c", "sleep 60"] }, { timeoutMs: 1_000 });
    assert.ok(Date.now() - t0 < 10_000, "the session command ended on its own watchdog");
    assert.equal(r.timedOut, true);
    assert.equal(r.exitCode, null);
  })();
});

// ---------------------------------------------------------------------------------------------------
// restartRexServer

function restartHarness(statuses: Array<Partial<ExecResult> | null>, handlers: { stop?: Partial<ExecResult>; exec?: Partial<ExecResult> } = {}) {
  let t = 0;
  const calls: string[] = [];
  const execs: ExecAction[] = [];
  let i = 0;
  const deps: RestartDeps = {
    now: () => t,
    sleep: async (ms) => { t += ms; },
    pollIntervalMs: 1000,
    async rex(args) {
      t += 100;
      calls.push(args.join(" "));
      const base: ExecResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false, durationMs: 1 };
      if (args[1] === "stop") return { ...base, ...handlers.stop };
      const next = statuses[Math.min(i++, statuses.length - 1)];
      return next === null ? { ...base, exitCode: null, transportError: "connection refused" } : { ...base, ...next };
    },
    async exec(action) {
      execs.push(action);
      return { exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: false, durationMs: 1, ...handlers.exec };
    },
  };
  return { deps, calls, execs };
}

const status = (instance: string, version = "0.1.0-preview.27", host = "host-1"): Partial<ExecResult> => ({
  exitCode: 0, stdout: JSON.stringify({ host_id: host, instance_id: instance, rex_version: version, session_count: 0, endpoint: "unix:///x" }),
});

const RESTART: RestartOptions = {
  serviceManager: "systemd-user", expectedHostId: "host-1", expectedVersion: "0.1.0-preview.27",
  previousInstanceId: "old", forceActiveSessions: false, timeoutMs: 20_000,
};

test("restart: `server stop --if-idle` refusing a racing session is skipped, not forced", async () => {
  const h = restartHarness([status("old")], { stop: { exitCode: 1, stderr: "Error: server is in use: 1 session, 1 other client" } });
  const r = await restartRexServer(h.deps, RESTART);
  assert.equal(r.status, "skipped_active_sessions");
  assert.match(r.note ?? "", /in use/);
  assert.deepEqual(h.calls, ["server stop --if-idle"]);
  assert.equal(h.execs.length, 0);
});

test("restart: transient disconnect, then new instance on the pinned host with the expected version", async () => {
  const h = restartHarness([null, status("old"), null, status("new-1")]);
  const r = await restartRexServer(h.deps, RESTART);
  assert.equal(r.status, "restarted", r.note ?? "");
  assert.equal(r.instanceId, "new-1");
  assert.equal(r.rexVersion, "0.1.0-preview.27");
  assert.equal(h.calls[0], "server stop --if-idle");
  assert.ok(h.calls.slice(1).every((c) => c === "server status --json --autostart=false"));
});

test("restart: the old instance staying up past the timeout is a failure", async () => {
  const h = restartHarness([status("old", "0.1.0-preview.25")]);
  const r = await restartRexServer(h.deps, { ...RESTART, timeoutMs: 5_000 });
  assert.equal(r.status, "failed");
  assert.match(r.note ?? "", /old server instance is still running/);
});

test("restart: a new instance with the wrong version or host is not success", async () => {
  const wrongVersion = await restartRexServer(restartHarness([status("new", "0.1.0-preview.25")]).deps, RESTART);
  assert.equal(wrongVersion.status, "failed");
  assert.match(wrongVersion.note ?? "", /reports 0\.1\.0-preview\.25, expected 0\.1\.0-preview\.27/);
  const wrongHost = await restartRexServer(restartHarness([status("new", "0.1.0-preview.27", "host-2")]).deps, { ...RESTART, timeoutMs: 3_000 });
  assert.equal(wrongHost.status, "failed");
  assert.match(wrongHost.note ?? "", /different Rex host/);
});

test("restart: no surviving supervisor leaves the server running and reports restart_pending", async () => {
  for (const serviceManager of ["none", "unknown", "rex-app"] as const) {
    for (const forceActiveSessions of [false, true]) {
      const h = restartHarness([status("new")]);
      const r = await restartRexServer(h.deps, { ...RESTART, serviceManager, forceActiveSessions });
      assert.equal(r.status, "restart_pending");
      assert.deepEqual(h.calls, [], "never stops a server nothing would start again");
      assert.equal(h.execs.length, 0);
    }
  }
});

test("restart: forced path hands off to the supervisor and verifies the new instance", async () => {
  const systemd = restartHarness([null, status("new-2")], { exec: { exitCode: null, transportError: "session ended" } });
  const r = await restartRexServer(systemd.deps, { ...RESTART, forceActiveSessions: true });
  assert.equal(r.status, "restarted", r.note ?? "");
  assert.equal(systemd.calls.includes("server stop --if-idle"), false);
  const action = systemd.execs[0]!;
  assert.equal(action.kind, "argv");
  if (action.kind === "argv") {
    assert.equal(action.file, "systemd-run");
    assert.deepEqual(action.args, ["--user", "--collect", "--quiet", "systemctl", "--user", "restart", "rex.service"]);
  }

  const launchd = restartHarness([status("new-3")], { exec: { exitCode: 0 } });
  const r2 = await restartRexServer(launchd.deps, { ...RESTART, serviceManager: "launchd", forceActiveSessions: true });
  assert.equal(r2.status, "restarted");
  const a2 = launchd.execs[0]!;
  assert.ok(a2.kind === "argv" && a2.args.join(" ").includes("launchctl kickstart -k \"gui/$(id -u)/com.superlogical.rex.server\""));
  assert.ok(a2.kind === "argv" && !a2.args.join(" ").includes("nohup"));

  const refused = restartHarness([status("old")], { exec: { exitCode: 5, stderr: "Failed to restart" } });
  const r3 = await restartRexServer(refused.deps, { ...RESTART, forceActiveSessions: true });
  assert.equal(r3.status, "failed");
  assert.match(r3.note ?? "", /supervisor restart failed \(exit 5\)/);
});

test("RexRemoteRunner restart and session queries are scoped to the selector", async () => {
  const rex = new FakeRex({
    "server stop": () => ({ exitCode: 0 }),
    "server status": () => status("new-9"),
    ls: () => ({
      exitCode: 0,
      stdout: JSON.stringify({ sessions: [
        { session_id: "session:a", label: "work" },
        { session_id: "session:b", label: "rex-pack-update-0011" },
        { session_id: "session:c", label: "mine" },
      ] }),
    }),
  });
  const runner = new RexRemoteRunner({ rex, selector: "afk", restart: { sleep: async () => {}, pollIntervalMs: 1 } });
  const r = await runner.restartRexServer(RESTART);
  assert.equal(r.status, "restarted");
  assert.deepEqual(await runner.queryActiveRexSessions(["session:c"]), { count: 1, unknown: false, sessionIds: ["session:a"] });
  assert.deepEqual(await runner.queryRexStatus(), {
    hostId: "host-1", instanceId: "new-9", rexVersion: "0.1.0-preview.27", sessionCount: 0, endpoint: "unix:///x",
  });
  const broken = new RexRemoteRunner({ rex: new FakeRex({ ls: () => ({ exitCode: null, transportError: "x" }) }), selector: "afk" });
  assert.deepEqual(await broken.queryActiveRexSessions([]), { count: null, unknown: true, sessionIds: [] });
});
