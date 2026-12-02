import { test } from "node:test";
import assert from "node:assert/strict";
import type { Config } from "../src/config.ts";
import {
  classifyCliInstall, classifyRexServerInstall, orderTargets, parseOnlyFilter, resolveConfiguredTargets,
} from "../src/update/targets.ts";
import {
  compareUpdateVersions, formatDisplayCommand, logSlug, parseVersion, redactSecrets, toPublicHostPlan,
  toPublicUpdatePlan, toPublicUpdateReport, UpdateError, UpdatePlanSchema, UpdateReportSchema,
  type CliProbeInfo, type ExecAction, type HostPlan, type RexServerProbeInfo, type TargetSpec, type UpdateReport,
} from "../src/update/types.ts";

// ---------------------------------------------------------------------------------------------------
// Fixtures

const JESSE_CONFIG: Config = {
  workers: {
    inkling: { use: "pi", command: "/Users/jesse/.local/bin/pi-inkling" },
    opus: { use: "claude", model: "claude-opus-5-5", effort: "medium" },
    "opus-xhigh": { use: "claude", model: "claude-opus-5-5", effort: "xhigh" },
    sol: { use: "codex", model: "gpt-6.2-sol", effort: "high" },
    astra: { use: "codex", model: "gpt-6.2-astra", effort: "high" },
    "agy-high": { use: "agy", model: "gemini-4-neon-high" },
  },
};

function spec(id: string, overrides: Partial<TargetSpec> = {}): TargetSpec {
  const target = resolveConfiguredTargets({}).find((t) => t.id === id);
  assert.ok(target, `no target ${id}`);
  return { ...target, ...overrides };
}

function cli(overrides: Partial<CliProbeInfo> = {}): CliProbeInfo {
  return {
    installed: true,
    resolvedPath: "/Users/jesse/.local/bin/tool",
    realPath: "/Users/jesse/.local/bin/tool",
    versionRaw: "1.0.0",
    isMiseShim: false,
    miseTool: null,
    npmPrefix: null,
    currentNpmGlobalPrefix: null,
    npmPackage: null,
    npmPrefixWritable: true,
    brewFormula: null,
    piSelfUpdateOverride: null,
    isMuseLauncher: false,
    inUse: false,
    inUseReason: null,
    inUseUnknown: false,
    ...overrides,
  };
}

function rex(overrides: Partial<RexServerProbeInfo> = {}): RexServerProbeInfo {
  return {
    installed: true,
    runningVersion: "rex 0.1.0-preview.25",
    diskVersion: "rex 0.1.0-preview.25",
    runningBinaryPath: "/home/jesse/.local/bin/rex",
    pathBinaryPath: "/home/jesse/.local/bin/rex",
    instanceId: "inst-1",
    hostId: "host-1",
    channel: "preview",
    os: "linux",
    arch: "amd64",
    isRexAppManaged: false,
    brewFormula: null,
    isSystemPackage: false,
    binaryWritable: true,
    binaryMatchesRunning: true,
    serviceManager: "systemd-user",
    activeSessions: 0,
    sessionStateUnknown: false,
    ...overrides,
  };
}

function argv(action: ExecAction | null): Extract<ExecAction, { kind: "argv" }> {
  assert.ok(action && action.kind === "argv", "expected an argv action");
  return action;
}

// ---------------------------------------------------------------------------------------------------
// Versions

test("parseVersion reads every CLI and rex version format", () => {
  assert.equal(parseVersion("claude", "2.1.334 (Claude Code)"), "2.1.334");
  assert.equal(parseVersion("codex", "codex-cli 0.172.0"), "0.172.0");
  assert.equal(parseVersion("codex", "WARNING: proceeding\ncodex-cli 0.173.0\n"), "0.173.0");
  assert.equal(parseVersion("agy", "1.5.21\n"), "1.5.21");
  assert.equal(parseVersion("pi", "1.6.1"), "1.6.1");
  assert.equal(parseVersion("grok", "grok 1.0.97 (3f2e1ab) [stable]"), "1.0.97");
  assert.equal(parseVersion("muse", "Muse Code 1.4.25 (1.4.25-R9361.1)"), "1.4.25-R9361.1");
  assert.equal(parseVersion("muse", "Muse Code 1.4.26"), "1.4.26");
  assert.equal(parseVersion("rex-server", "rex 0.1.0-preview.25"), "0.1.0-preview.25");
  assert.equal(parseVersion("rex-server", "0.1.0-preview.26"), "0.1.0-preview.26");
  assert.equal(parseVersion("claude", "\x1b[32m2.1.335\x1b[0m (Claude Code)"), "2.1.335");
});

test("parseVersion returns null for missing or unparseable output", () => {
  assert.equal(parseVersion("claude", null), null);
  assert.equal(parseVersion("codex", undefined), null);
  assert.equal(parseVersion("agy", ""), null);
  assert.equal(parseVersion("grok", "command not found"), null);
  assert.equal(parseVersion("pi", "error: something broke"), null);
});

test("compareUpdateVersions never calls unknown versions already latest", () => {
  assert.equal(compareUpdateVersions("1.0.0", "1.0.1"), "updated");
  assert.equal(compareUpdateVersions("1.0.1", "1.0.1"), "already_latest");
  assert.equal(compareUpdateVersions(null, null), "unverified");
  assert.equal(compareUpdateVersions(null, "1.0.1"), "unverified");
  assert.equal(compareUpdateVersions("1.0.1", null), "unverified");
  assert.equal(compareUpdateVersions(parseVersion("pi", "garbage"), parseVersion("pi", "garbage")), "unverified");
});

// ---------------------------------------------------------------------------------------------------
// Redaction

test("redactSecrets masks headers, token formats, key=value pairs and URL credentials", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJqZXNzZSJ9.c2lnbmF0dXJlLXZhbHVl";
  const cases: Array<[string, string]> = [
    ["Authorization: Bearer abc.def.ghi-123", "abc.def"],
    ["curl -H 'Bearer s3cr3tvalue123'", "s3cr3tvalue123"],
    ["Cookie: session=abcdef123; other=1", "session=abcdef"],
    ["X-API-Key: k3y-v4lue-123", "k3y-v4lue"],
    ["key sk-ant-api03-AbCdEf123456", "sk-ant-api03"],
    ["stripe sk_live_1234567890abcdef", "sk_live_1234567890"],
    ["pub pk-test-1234567890abc", "pk-test-1234567890"],
    ["gh ghp_ABCDEFGHIJKLMNOPQRSTuvwxyz0123", "ghp_ABCDEF"],
    ["gh gho_ABCDEFGHIJKLMNOPQRSTuvwxyz0123", "gho_ABCDEF"],
    ["gh ghs_ABCDEFGHIJKLMNOPQRSTuvwxyz0123", "ghs_ABCDEF"],
    ["gh github_pat_11ABCDEFG0123456789_abcdefghijkl", "github_pat_11ABC"],
    ["gl glpat-ABCDEFGHIJ0123456789", "glpat-ABCDEF"],
    ["slack xoxb-1234567890-abcdefghij", "xoxb-1234567890"],
    ["slack xoxp-1234567890-abcdefghij", "xoxp-1234567890"],
    ["aws AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
    [`jwt ${jwt}`, "eyJhbGciOiJIUzI1NiJ9"],
    ["token=abc123def", "abc123def"],
    ["GITHUB_TOKEN=abc123def", "abc123def"],
    ["client_secret: hunter2hunter2", "hunter2"],
    ["password=hunter2", "hunter2"],
    ["passwd=hunter2", "hunter2"],
    ["api_key=zzz999", "zzz999"],
    ["apikey=zzz999", "zzz999"],
    ["access_key=zzz999", "zzz999"],
    ["auth=zzz999", "zzz999"],
    ['{"token": "abc123def"}', "abc123def"],
    ["https://jesse:pa55word@rex-afk.example.ts.net/x", "pa55word"],
  ];
  for (const [input, secret] of cases) {
    const out = redactSecrets(input);
    assert.ok(!out.includes(secret), `${JSON.stringify(input)} leaked ${secret}: ${out}`);
    assert.ok(out.includes("***"), `${JSON.stringify(input)} not masked: ${out}`);
  }
  assert.equal(redactSecrets("https://user:pass@host.example/path"), "https://***@host.example/path");
});

test("redactSecrets strips ANSI escapes and leaves ordinary text alone", () => {
  assert.equal(redactSecrets("\x1b[31mred\x1b[0m \x1b]0;title\x07done"), "red done");
  const plain = "codex-cli 0.172.0 updated in /opt/homebrew/lib/node_modules/@openai/codex; author: Jesse; tokens: 5";
  assert.equal(redactSecrets(plain), plain);
  assert.equal(redactSecrets("task-runner disk-usage"), "task-runner disk-usage");
});

test("logSlug is deterministic, filesystem safe and collision resistant", () => {
  assert.equal(logSlug("claude"), "claude");
  assert.equal(logSlug("Clawd Mac Mini"), logSlug("Clawd Mac Mini"));
  assert.match(logSlug("Clawd Mac Mini"), /^clawd-mac-mini-[0-9a-f]{8}$/);
  assert.notEqual(logSlug("a/b"), logSlug("a b"));
  for (const raw of ["..", ".", "../../etc", "", "/", "x".repeat(300)]) {
    const slug = logSlug(raw);
    assert.match(slug, /^[a-z0-9][a-z0-9._-]*$/);
    assert.ok(slug.length <= 60);
    assert.ok(!slug.includes("/"));
  }
});

test("UpdateError carries its exit code", () => {
  const err = new UpdateError("bad flag", 2);
  assert.equal(err.exitCode, 2);
  assert.ok(err instanceof Error);
  assert.equal(new UpdateError("x").exitCode, 2);
});

// ---------------------------------------------------------------------------------------------------
// Configured targets and --only

test("resolveConfiguredTargets folds variants into their CLI, keeps wrappers, and puts rex-server last", () => {
  const targets = resolveConfiguredTargets(JESSE_CONFIG);
  assert.deepEqual(targets.map((t) => t.id), ["claude", "codex", "agy", "pi", "grok", "muse", "inkling", "rex-server"]);
  const byId = new Map(targets.map((t) => [t.id, t]));
  // The shipped claude-worker wrapper is the claude CLI, probed as `claude`.
  assert.equal(byId.get("claude")!.command, "claude");
  assert.equal(byId.get("claude")!.customWrapper, false);
  assert.deepEqual(byId.get("claude")!.aliases, ["opus", "opus-xhigh"]);
  assert.deepEqual(byId.get("codex")!.aliases, ["sol", "astra"]);
  assert.deepEqual(byId.get("agy")!.aliases, ["agy-high"]);
  const inkling = byId.get("inkling")!;
  assert.equal(inkling.kind, "cli");
  assert.equal(inkling.customWrapper, true);
  assert.equal(inkling.cli, "pi");
  assert.equal(inkling.command, "/Users/jesse/.local/bin/pi-inkling");
  assert.equal(targets.at(-1)!.kind, "rex-server");
});

test("resolveConfiguredTargets treats claude-worker and bare CLI commands as the built-in", () => {
  const targets = resolveConfiguredTargets({ workers: {
    work: { use: "claude", command: "/opt/rex-pack/libexec/claude-worker" },
    codex2: { use: "codex", command: "/opt/homebrew/bin/codex" },
    neonish: { use: "neon" },
    unknown: { use: "nope" },
  } });
  const byId = new Map(targets.map((t) => [t.id, t]));
  assert.deepEqual(byId.get("claude")!.aliases, ["work"]);
  assert.deepEqual(byId.get("codex")!.aliases, ["codex2"]);
  assert.deepEqual(byId.get("agy")!.aliases, ["neonish"]);
  assert.equal(byId.has("unknown"), false);
  assert.equal(targets.filter((t) => t.customWrapper).length, 0);
});

test("parseOnlyFilter accepts names, aliases, workers and comma lists in target order", () => {
  const targets = resolveConfiguredTargets(JESSE_CONFIG);
  assert.deepEqual(parseOnlyFilter([], targets), targets.map((t) => t.id));
  assert.deepEqual(parseOnlyFilter(["rex,claude"], targets), ["claude", "rex-server"]);
  assert.deepEqual(parseOnlyFilter(["claude-code", "NEON"], targets), ["claude", "agy"]);
  assert.deepEqual(parseOnlyFilter(["gemini,antigravity"], targets), ["agy"]);
  assert.deepEqual(parseOnlyFilter(["Opus", "sol", "agy-high"], targets), ["claude", "codex", "agy"]);
  assert.deepEqual(parseOnlyFilter(["inkling"], targets), ["inkling"]);
  assert.deepEqual(parseOnlyFilter([" codex , rex-server "], targets), ["codex", "rex-server"]);
});

test("parseOnlyFilter prefers a configured worker over a shadowed alias", () => {
  const targets = resolveConfiguredTargets({ workers: { neon: { use: "codex" } } });
  assert.deepEqual(parseOnlyFilter(["neon"], targets), ["codex"]);
  assert.deepEqual(parseOnlyFilter(["gemini"], targets), ["agy"]);
});

test("parseOnlyFilter rejects empty values and unknown targets with exit 2", () => {
  const targets = resolveConfiguredTargets(JESSE_CONFIG);
  for (const bad of [[""], [" "], ["claude,"], [",codex"], ["claude,,codex"]]) {
    assert.throws(() => parseOnlyFilter(bad, targets), (e: unknown) => e instanceof UpdateError && e.exitCode === 2 && /empty/.test(e.message));
  }
  assert.throws(() => parseOnlyFilter(["claude,bogus"], targets),
    (e: unknown) => e instanceof UpdateError && e.exitCode === 2 && /unknown update target "bogus"/.test(e.message));
});

// ---------------------------------------------------------------------------------------------------
// CLI classifier

test("native installs use each CLI's own updater", () => {
  const expected: Array<[string, string[]]> = [
    ["claude", ["update"]],
    ["codex", ["update"]],
    ["agy", ["update"]],
    ["pi", ["update", "--self", "--no-approve"]],
    ["grok", ["update"]],
  ];
  for (const [id, args] of expected) {
    const plan = classifyCliInstall(spec(id), cli({ resolvedPath: `/Users/jesse/.local/bin/${id}`, versionRaw: "2.1.334 (Claude Code)" }));
    assert.equal(plan.status, "planned", id);
    assert.equal(plan.method, "native");
    const action = argv(plan.action);
    assert.equal(action.file, `/Users/jesse/.local/bin/${id}`);
    assert.deepEqual(action.args, args);
    assert.equal(action.env, undefined);
  }
  const claude = classifyCliInstall(spec("claude"), cli({ resolvedPath: "/Users/jesse/.local/bin/claude", versionRaw: "2.1.334 (Claude Code)" }));
  assert.equal(claude.currentVersion, "2.1.334");
  assert.equal(claude.displayCommand, "/Users/jesse/.local/bin/claude update");
});

test("mise tools upgrade through mise with MISE_YES", () => {
  const plan = classifyCliInstall(spec("agy"), cli({
    resolvedPath: "/home/jesse/.local/share/mise/shims/agy",
    realPath: "/home/jesse/.local/share/mise/installs/antigravity-cli/1.5.21/agy",
    isMiseShim: true,
    miseTool: "antigravity-cli",
  }));
  assert.equal(plan.status, "planned");
  assert.equal(plan.method, "mise");
  const action = argv(plan.action);
  assert.equal(action.file, "mise");
  assert.deepEqual(action.args, ["upgrade", "antigravity-cli"]);
  assert.deepEqual(action.env, { MISE_YES: "1" });
  assert.equal(plan.displayCommand, "MISE_YES=1 mise upgrade antigravity-cli");

  const pinned = classifyCliInstall(spec("claude"), cli({ isMiseShim: true, miseTool: "claude", miseCwd: "/home/jesse/my proj" }));
  assert.equal(argv(pinned.action).cwd, "/home/jesse/my proj");
  assert.equal(pinned.displayCommand, "cd '/home/jesse/my proj' && MISE_YES=1 mise upgrade claude");
});

test("an uninstalled lazy mise shim is not installed, never planned", () => {
  const plan = classifyCliInstall(spec("muse"), cli({
    installed: false, resolvedPath: "/home/jesse/.local/share/mise/shims/muse", realPath: null,
    versionRaw: null, isMiseShim: true, miseTool: null,
  }));
  assert.equal(plan.status, "skipped");
  assert.equal(plan.reason, "not_installed");
  assert.equal(plan.action, null);
});

test("an npm global under mise's Node updates like npm, not via mise", () => {
  const plan = classifyCliInstall(spec("pi"), cli({
    resolvedPath: "/Users/jesse/.local/share/mise/shims/pi",
    realPath: "/Users/jesse/.local/share/mise/installs/node/26.13.1/bin/pi",
    isMiseShim: true,
    miseTool: "node",
    npmPrefix: "/Users/jesse/.local/share/mise/installs/node/26.13.1",
    currentNpmGlobalPrefix: "/Users/jesse/.local/share/mise/installs/node/26.13.1",
    npmPackage: "@earendil-works/pi-coding-agent",
  }));
  assert.equal(plan.status, "planned");
  assert.equal(plan.method, "npm");
  assert.deepEqual(argv(plan.action).args, ["update", "--self", "--no-approve"]);
});

test("codex under a different npm prefix installs into that prefix, or skips when unwritable", () => {
  const probe = cli({
    resolvedPath: "/opt/homebrew/bin/codex",
    realPath: "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js",
    versionRaw: "codex-cli 0.172.0",
    npmPrefix: "/opt/homebrew",
    currentNpmGlobalPrefix: "/Users/jesse/.local/share/mise/installs/node/26.13.1",
    npmPackage: "@openai/codex",
  });
  const plan = classifyCliInstall(spec("codex"), probe);
  assert.equal(plan.status, "planned");
  assert.equal(plan.method, "npm");
  assert.equal(plan.currentVersion, "0.172.0");
  const action = argv(plan.action);
  assert.equal(action.file, "npm");
  assert.deepEqual(action.args, ["--prefix", "/opt/homebrew", "install", "-g", "@openai/codex@latest"]);
  assert.deepEqual(action.env, { NPM_CONFIG_PREFIX: "/opt/homebrew" });

  const locked = classifyCliInstall(spec("codex"), { ...probe, npmPrefixWritable: false });
  assert.equal(locked.status, "skipped");
  assert.equal(locked.reason, "requires_sudo");
  assert.equal(locked.action, null);

  const matching = classifyCliInstall(spec("codex"), { ...probe, currentNpmGlobalPrefix: "/opt/homebrew" });
  assert.deepEqual(argv(matching.action).args, ["update"]);
});

test("Homebrew installs use brew upgrade", () => {
  const plan = classifyCliInstall(spec("codex"), cli({ resolvedPath: "/opt/homebrew/bin/codex", brewFormula: "codex" }));
  assert.equal(plan.method, "homebrew");
  const action = argv(plan.action);
  assert.equal(action.file, "brew");
  assert.deepEqual(action.args, ["upgrade", "codex"]);
});

test("pi with a custom self-update command is skipped", () => {
  const plan = classifyCliInstall(spec("pi"), cli({ piSelfUpdateOverride: "sudo /usr/local/bin/update-pi" }));
  assert.equal(plan.status, "skipped");
  assert.equal(plan.reason, "custom_update_override");
  assert.match(plan.note!, /PI_SELF_UPDATE_COMMAND/);
  assert.match(plan.note!, /selfUpdateCommand/);
  assert.equal(plan.action, null);
});

test("the Muse launcher updates through its own sync-update path with a clean env", () => {
  const plan = classifyCliInstall(spec("muse"), cli({ resolvedPath: "/Users/jesse/.local/bin/muse", isMuseLauncher: true, versionRaw: "Muse Code 1.4.25 (1.4.25-R9361.1)" }));
  assert.equal(plan.status, "planned");
  assert.equal(plan.method, "muse_launcher");
  assert.equal(plan.currentVersion, "1.4.25-R9361.1");
  const action = argv(plan.action);
  assert.equal(action.file, "/Users/jesse/.local/bin/muse");
  assert.deepEqual(action.args, ["--version"]);
  assert.deepEqual(action.env, { MUSE_SYNC_UPDATE: "1", MUSE_LOGIN: "0", MUSE_LAUNCHER_INSTALL: null, MUSE_NO_AUTO_UPDATE: null });
  assert.equal(plan.displayCommand,
    "env -u MUSE_LAUNCHER_INSTALL -u MUSE_NO_AUTO_UPDATE MUSE_SYNC_UPDATE=1 MUSE_LOGIN=0 /Users/jesse/.local/bin/muse --version");

  const other = classifyCliInstall(spec("muse"), cli({ resolvedPath: "/usr/bin/muse" }));
  assert.equal(other.reason, "unknown_install_method");
});

test("busy CLIs are skipped, including when idleness is unknown", () => {
  const busy = classifyCliInstall(spec("claude"), cli({ inUse: true, inUseReason: "2 running processes" }));
  assert.equal(busy.reason, "in_use");
  assert.match(busy.note!, /2 running processes/);
  const unknown = classifyCliInstall(spec("claude"), cli({ inUseUnknown: true }));
  assert.equal(unknown.status, "skipped");
  assert.equal(unknown.reason, "in_use");
  assert.match(unknown.note!, /could not check/);
});

test("probe errors fail clearly and never look like not installed", () => {
  const plan = classifyCliInstall(spec("grok"), cli({ installed: false, probeError: "timed out reading token=abc123" }));
  assert.equal(plan.status, "failed");
  assert.equal(plan.reason, "probe_error");
  assert.match(plan.note!, /timed out/);
  assert.ok(!plan.note!.includes("abc123"));
});

test("custom wrappers are skipped without an action", () => {
  const targets = resolveConfiguredTargets(JESSE_CONFIG);
  const inkling = targets.find((t) => t.id === "inkling")!;
  const plan = classifyCliInstall(inkling, cli({ resolvedPath: "/Users/jesse/.local/bin/pi-inkling" }));
  assert.equal(plan.status, "skipped");
  assert.equal(plan.reason, "custom_wrapper");
  assert.equal(plan.method, "custom_wrapper");
  assert.equal(plan.action, null);
  const flagged = classifyCliInstall(spec("pi"), cli({ customWrapper: true }));
  assert.equal(flagged.reason, "custom_wrapper");
});

test("not installed CLIs are skipped", () => {
  const plan = classifyCliInstall(spec("grok"), cli({ installed: false, resolvedPath: null, realPath: null, versionRaw: null }));
  assert.equal(plan.reason, "not_installed");
});

// ---------------------------------------------------------------------------------------------------
// Rex server classifier

test("Rex.app ownership is checked first, even when brew or PATH info exists", () => {
  const plan = classifyRexServerInstall(rex({
    isRexAppManaged: true, brewFormula: "rex", os: "darwin", arch: "arm64", serviceManager: "rex-app",
    binaryWritable: false, binaryMatchesRunning: false, probeError: "partial",
  }));
  assert.equal(plan.status, "skipped");
  assert.equal(plan.reason, "managed_by_rex_app");
  assert.equal(plan.note, "managed by Rex.app");
  assert.equal(plan.action, null);
});

test("standalone Linux and macOS servers update from the release archive", () => {
  const linux = classifyRexServerInstall(rex());
  assert.equal(linux.status, "planned");
  assert.equal(linux.method, "release_archive");
  assert.equal(linux.currentVersion, "0.1.0-preview.25");
  assert.deepEqual(linux.action, {
    kind: "rex-archive", channel: "preview", os: "linux", arch: "amd64",
    destPath: "/home/jesse/.local/bin/rex", serviceManager: "systemd-user",
  });
  assert.equal(linux.needsRestartConfirm, false);
  assert.match(linux.displayCommand!, /blob\.superlogical\.com\/api\/releases\/rex\/preview/);

  const mac = classifyRexServerInstall(rex({
    os: "darwin", arch: "arm64", serviceManager: "launchd",
    runningBinaryPath: "/Users/jesse/bin/rex", pathBinaryPath: "/Users/jesse/bin/rex",
  }));
  assert.equal(mac.action?.kind, "rex-archive");
  assert.equal(mac.action?.kind === "rex-archive" && mac.action.destPath, "/Users/jesse/bin/rex");

  const freebsd = classifyRexServerInstall(rex({ os: "freebsd" }));
  assert.equal(freebsd.reason, "unknown_install_method");
  const noChannel = classifyRexServerInstall(rex({ channel: null }));
  assert.equal(noChannel.reason, "unknown_install_method");
});

test("Homebrew rex upgrades with brew", () => {
  const plan = classifyRexServerInstall(rex({ brewFormula: "rex", os: "darwin", arch: "arm64" }));
  assert.equal(plan.method, "homebrew");
  assert.deepEqual(argv(plan.action).args, ["upgrade", "rex"]);
});

test("system packages and unwritable binaries need sudo and are skipped", () => {
  const pkg = classifyRexServerInstall(rex({ isSystemPackage: true }));
  assert.equal(pkg.reason, "requires_sudo");
  assert.equal(pkg.method, "system_package");
  const ro = classifyRexServerInstall(rex({ binaryWritable: false }));
  assert.equal(ro.reason, "requires_sudo");
  assert.equal(ro.action, null);
});

test("a PATH rex shadowing a different running binary is never overwritten", () => {
  const plan = classifyRexServerInstall(rex({ binaryMatchesRunning: false, pathBinaryPath: "/usr/local/bin/rex" }));
  assert.equal(plan.status, "skipped");
  assert.equal(plan.reason, "unknown_install_method");
  assert.match(plan.note!, /\/usr\/local\/bin\/rex/);
  assert.match(plan.note!, /not the running server binary/);
});

test("rex probe errors and missing installs are reported", () => {
  assert.equal(classifyRexServerInstall(rex({ probeError: "rex status failed" })).status, "failed");
  assert.equal(classifyRexServerInstall(rex({ installed: false })).reason, "not_installed");
});

test("restart needs confirmation when sessions are active or unknown", () => {
  assert.equal(classifyRexServerInstall(rex({ activeSessions: 2 })).needsRestartConfirm, true);
  assert.equal(classifyRexServerInstall(rex({ activeSessions: null })).needsRestartConfirm, true);
  assert.equal(classifyRexServerInstall(rex({ sessionStateUnknown: true })).needsRestartConfirm, true);
  assert.equal(classifyRexServerInstall(rex({ activeSessions: 0 })).needsRestartConfirm, false);
  assert.equal(classifyRexServerInstall(rex({ brewFormula: "rex", activeSessions: 1 })).needsRestartConfirm, true);
});

// ---------------------------------------------------------------------------------------------------
// Ordering, display and public JSON

test("orderTargets puts rex-server strictly last and keeps CLI order", () => {
  const server = classifyRexServerInstall(rex());
  const a = classifyCliInstall(spec("claude"), cli());
  const b = classifyCliInstall(spec("codex"), cli());
  assert.deepEqual(orderTargets([server, a, b]).map((t) => t.targetId), ["claude", "codex", "rex-server"]);
  assert.deepEqual(orderTargets([a, server, b]).map((t) => t.targetId), ["claude", "codex", "rex-server"]);
});

test("formatDisplayCommand shell-quotes argv and redacts secrets", () => {
  assert.equal(formatDisplayCommand({ kind: "argv", file: "/Users/j/My Tools/it's", args: ["a b", "plain"] }),
    "'/Users/j/My Tools/it'\\''s' 'a b' plain");
  assert.equal(formatDisplayCommand({ kind: "argv", file: "x", args: [], env: { API_TOKEN: "abc", MODE: "1" } }),
    "API_TOKEN=*** MODE=1 x");
  assert.equal(formatDisplayCommand({ kind: "argv", file: "curl", args: ["https://u:p@h.example/"] }),
    "curl https://***@h.example/");
});

test("public plans and reports drop ExecAction and redact endpoints and text", () => {
  const host: HostPlan = {
    hostLabel: "afk",
    selector: "afk",
    hostId: "host-1",
    endpoint: "https://jesse:hunter2@REX-AFK.example.ts.net/?token=abc#frag",
    isLocal: false,
    status: "ok",
    error: null,
    targets: orderTargets([
      classifyRexServerInstall(rex()),
      classifyCliInstall(spec("codex"), cli({ resolvedPath: "/opt/homebrew/bin/codex", brewFormula: "codex" })),
    ]),
  };
  const pub = toPublicHostPlan(host);
  assert.equal(pub.endpoint, "https://rex-afk.example.ts.net");
  for (const t of pub.targets) assert.equal("action" in t, false);
  const plan = toPublicUpdatePlan({ runId: "r1", createdAt: "2026-12-01T00:00:00Z", dryRun: true, hosts: [host] });
  const json = JSON.stringify(plan);
  assert.ok(!json.includes("hunter2"));
  assert.ok(!json.includes("\"action\""));
  assert.ok(!json.includes("serviceManager"));
  UpdatePlanSchema.parse(JSON.parse(json));

  const report: UpdateReport = {
    runId: "r1",
    startedAt: "2026-12-01T00:00:00Z",
    finishedAt: "2026-12-01T00:01:00Z",
    dryRun: false,
    exitCode: 1,
    hosts: [{
      hostLabel: "afk",
      hostId: "host-1",
      endpoint: "https://jesse:hunter2@rex-afk.example.ts.net/",
      isLocal: false,
      status: "ok",
      error: null,
      results: [{
        targetId: "codex", label: "Codex", status: "failed", reason: null, method: "npm",
        note: "npm ERR! Authorization: Bearer abcdef123456", beforeVersion: "0.172.0", afterVersion: null,
        diskVersion: null, displayCommand: "npm install token=zzz999", exitCode: 1, durationMs: 1234,
        logPath: "/tmp/updates/r1/afk-codex.log",
      }],
      // An internal field that must not leak into public JSON.
      ...({ action: { kind: "argv", file: "npm", args: [] } } as object),
    }],
  };
  const pubReport = toPublicUpdateReport(report);
  const reportJson = JSON.stringify(pubReport);
  assert.ok(!reportJson.includes("hunter2"));
  assert.ok(!reportJson.includes("abcdef123456"));
  assert.ok(!reportJson.includes("zzz999"));
  assert.ok(!reportJson.includes("\"action\""));
  assert.equal(pubReport.hosts[0]!.endpoint, "https://rex-afk.example.ts.net");
  UpdateReportSchema.parse(JSON.parse(reportJson));
});
