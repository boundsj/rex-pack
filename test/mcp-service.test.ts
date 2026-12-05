import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_HTTP_HOST, DEFAULT_HTTP_PATH, DEFAULT_HTTP_PORT, LAUNCHD_LABEL, SYSTEMD_UNIT_NAME,
  defaultTokenFilePath, installService, isLoopbackHost, parseLaunchdProgramArguments, parseSystemdExecStart,
  renderLaunchdPlist, renderSystemdUnit, serviceStatus, tailscaleServeHint, uninstallService,
  type RunResult, type ServiceDeps, type ServiceSpec,
} from "../src/mcp/service.ts";

const TOKEN = "f".repeat(64);
const TAILSCALE_JSON = JSON.stringify({ Self: { DNSName: "example-node.example-tailnet.ts.net." } });

interface Call { cmd: string; args: string[] }

/** Fake supervisor: tracks whether the service is loaded/running and answers launchctl/systemctl/tailscale. */
function fakeDeps(platform: NodeJS.Platform, o: { tailscale?: boolean; stayUp?: boolean; bootoutLag?: number; bootstrapFailures?: number; loaded?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "rex-pack-svc-"));
  const calls: Call[] = [];
  const sleeps: number[] = [];
  let loaded = o.loaded ?? false;
  let lag = 0;
  let bootstrapFailures = o.bootstrapFailures ?? 0;
  let restarts = 0;
  const stayUp = o.stayUp ?? true;
  const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
  const fail = (stderr: string, code = 1): RunResult => ({ code, stdout: "", stderr });
  const run = async (cmd: string, argsIn: readonly string[]): Promise<RunResult> => {
    const args = [...argsIn];
    calls.push({ cmd, args });
    if (cmd === "tailscale") return o.tailscale ? ok(TAILSCALE_JSON) : fail("spawn tailscale ENOENT", 127);
    if (cmd === "launchctl") {
      if (args[0] === "bootout") {
        if (!loaded) return fail("Boot-out failed: 3: No such process", 3);
        loaded = false; lag = o.bootoutLag ?? 0;
        return ok();
      }
      if (args[0] === "print") {
        if (lag > 0) { lag--; return ok("\tstate = exiting\n"); }
        if (!loaded) return fail(`Could not find service "${LAUNCHD_LABEL}" in domain for port`, 113);
        return ok(stayUp ? "\tstate = running\n\tpid = 4242\n" : "\tstate = spawn scheduled\n\tlast exit code = 1\n");
      }
      if (args[0] === "bootstrap") {
        if (lag > 0 || bootstrapFailures > 0) { bootstrapFailures--; return fail("Bootstrap failed: 5: Input/output error", 5); }
        loaded = true;
        return ok();
      }
    }
    if (cmd === "systemctl") {
      if (args.includes("enable")) { if (args.includes("--now")) loaded = true; return ok(); }
      if (args.includes("restart")) { restarts++; loaded = true; return ok(); }
      if (args.includes("disable")) { const was = loaded; loaded = false; return was ? ok() : fail("not loaded", 5); }
      if (args.includes("show")) {
        return ok(loaded
          ? (stayUp ? "LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=777\n" : "LoadState=loaded\nActiveState=failed\nSubState=failed\nMainPID=0\n")
          : "LoadState=not-found\nActiveState=inactive\nSubState=dead\nMainPID=0\n");
      }
      return ok();
    }
    return fail(`unexpected ${cmd}`);
  };
  const deps: Partial<ServiceDeps> = {
    platform, homeDir: home, uid: 501, user: "jesse",
    env: { PATH: "/opt/homebrew/bin::/usr/bin:", REX_BLOCK: "block:abc", REX_SESSION: "session:abc", REX_PACK_MCP_TOKEN: TOKEN },
    nodePath: "/opt/node/bin/node", cliPath: "/opt/rex-pack/dist/cli.js",
    run, sleep: async (ms) => { sleeps.push(ms); }, randomToken: () => TOKEN, verifyDelayMs: 0,
  };
  return { home, calls, sleeps, deps, isLoaded: () => loaded, restarts: () => restarts };
}

const launchctlVerbs = (calls: Call[]) => calls.filter((c) => c.cmd === "launchctl").map((c) => c.args[0]);

test("shared constants and loopback detection", () => {
  assert.equal(DEFAULT_HTTP_HOST, "127.0.0.1");
  assert.equal(DEFAULT_HTTP_PORT, 7429);
  assert.equal(DEFAULT_HTTP_PATH, "/mcp");
  assert.equal(LAUNCHD_LABEL, "dev.bounds.rex-pack.mcp");
  assert.equal(SYSTEMD_UNIT_NAME, "rex-pack-mcp.service");
  for (const h of ["localhost", "LOCALHOST", "::1", "[::1]", "127.0.0.1", "127.255.0.9"]) assert.ok(isLoopbackHost(h), h);
  for (const h of ["0.0.0.0", "128.0.0.1", "127.0.0.256", "100.64.0.1", "example.ts.net", "::"]) assert.ok(!isLoopbackHost(h), h);
  assert.equal(defaultTokenFilePath("/x/cfg"), "/x/cfg/rex-pack/mcp-token");
});

test("defaultTokenFilePath honors XDG_CONFIG_HOME like configPath", () => {
  const saved = process.env.XDG_CONFIG_HOME;
  try {
    process.env.XDG_CONFIG_HOME = "/tmp/xdg-cfg";
    assert.equal(defaultTokenFilePath(), "/tmp/xdg-cfg/rex-pack/mcp-token");
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved;
  }
});

const nastySpec: ServiceSpec = {
  programArguments: ["/opt/My Node/node", "/a&b/<c>/cli.js", "mcp", "--default-dir", `/Users/j "q" 'x' 100%$HOME\\z`],
  environment: { HOME: "/Users/j & k", PATH: "/a b:/c<d>", REX_BLOCK: "block:bad", REX_SESSION: "session:bad", REX_PACK_MCP_TOKEN: TOKEN },
  workingDirectory: "/Users/j & k",
  logPath: "/l/mcp-http.log",
  errLogPath: "/l/mcp-http.err.log",
};

test("launchd plist escapes XML and leaks no secrets or Rex pane variables", () => {
  const xml = renderLaunchdPlist(nastySpec);
  assert.match(xml, /<string>\/opt\/My Node\/node<\/string>/);
  assert.match(xml, /<string>\/a&amp;b\/&lt;c&gt;\/cli\.js<\/string>/);
  assert.match(xml, /&quot;q&quot; &apos;x&apos; 100%\$HOME\\z/);
  assert.match(xml, /<key>HOME<\/key>\s*<string>\/Users\/j &amp; k<\/string>/);
  assert.match(xml, /<key>WorkingDirectory<\/key>\s*<string>\/Users\/j &amp; k<\/string>/);
  assert.match(xml, /<key>StandardErrorPath<\/key>\s*<string>\/l\/mcp-http\.err\.log<\/string>/);
  assert.match(xml, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(xml, /<key>ThrottleInterval<\/key>\s*<integer>5<\/integer>/);
  assert.match(xml, /<key>Label<\/key>\s*<string>dev\.bounds\.rex-pack\.mcp<\/string>/);
  for (const bad of [TOKEN, "REX_BLOCK", "REX_SESSION", "REX_PACK_MCP_TOKEN"]) assert.ok(!xml.includes(bad), bad);
  // No raw specials outside tags.
  assert.ok(!/<string>[^<]*[&](?!amp;|lt;|gt;|quot;|apos;)/.test(xml));
  assert.deepEqual(parseLaunchdProgramArguments(xml), nastySpec.programArguments);
});

test("systemd unit escapes values and leaks no secrets or Rex pane variables", () => {
  const unit = renderSystemdUnit(nastySpec);
  assert.match(unit, /^\[Unit\]/);
  assert.match(unit, /Type=simple\nRestart=on-failure\nRestartSec=3\nRestartPreventExitStatus=2\nWorkingDirectory=\/Users\/j & k\n/);
  assert.match(unit, /Environment="HOME=\/Users\/j & k"/);
  assert.match(unit, /Environment="PATH=\/a b:\/c<d>"/);
  assert.match(unit, /ExecStart="\/opt\/My Node\/node" "\/a&b\/<c>\/cli.js" "mcp" "--default-dir" "\/Users\/j \\"q\\" 'x' 100%%\$\$HOME\\\\z"/);
  assert.match(unit, /\[Install\]\nWantedBy=default.target/);
  for (const bad of [TOKEN, "REX_BLOCK", "REX_SESSION", "REX_PACK_MCP_TOKEN"]) assert.ok(!unit.includes(bad), bad);
  assert.deepEqual(parseSystemdExecStart(unit), nastySpec.programArguments);
  assert.throws(() => renderSystemdUnit({ ...nastySpec, programArguments: ["/x\nExecStartPre=/bin/evil"] }), /control character/);
});

test("install generates a 0600 token by default, reuses it, and regenerates only with --generate-token", async () => {
  const f = fakeDeps("darwin");
  const r = await installService({}, f.deps);
  const tokenFile = join(f.home, ".config", "rex-pack", "mcp-token");
  assert.equal(r.tokenFile, tokenFile);
  assert.equal(r.tokenAction, "generated");
  assert.equal(r.authEnabled, true);
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  assert.equal(statSync(join(f.home, ".config", "rex-pack")).mode & 0o777, 0o700);
  assert.equal(readFileSync(tokenFile, "utf8"), TOKEN + "\n");
  // The token is in the file only: not in the plist, the result, or the commands.
  const plist = readFileSync(r.servicePath, "utf8");
  assert.ok(!plist.includes(TOKEN));
  assert.ok(!JSON.stringify(r).includes(TOKEN));
  assert.deepEqual(r.programArguments.slice(-2), ["--token-file", tokenFile]);

  writeFileSync(tokenFile, "keep-me\n", { mode: 0o600 });
  const again = await installService({}, f.deps);
  assert.equal(again.tokenAction, "reused");
  assert.equal(readFileSync(tokenFile, "utf8"), "keep-me\n");

  const regen = await installService({ generateToken: true }, f.deps);
  assert.equal(regen.tokenAction, "generated");
  assert.equal(readFileSync(tokenFile, "utf8"), TOKEN + "\n");
});

test("install with an explicit --token-file reuses it and refuses a missing one without --generate-token", async () => {
  const f = fakeDeps("linux");
  const custom = join(f.home, "secrets", "tok");
  await assert.rejects(installService({ tokenFile: custom }, f.deps), /does not exist.*--generate-token/);
  assert.ok(!existsSync(custom));
  const gen = await installService({ tokenFile: custom, generateToken: true }, f.deps);
  assert.equal(gen.tokenAction, "generated");
  assert.equal(statSync(custom).mode & 0o777, 0o600);
  writeFileSync(custom, "existing\n", { mode: 0o600 });
  const reuse = await installService({ tokenFile: custom }, f.deps);
  assert.equal(reuse.tokenAction, "reused");
  assert.equal(readFileSync(custom, "utf8"), "existing\n");
});

test("--no-auth works on loopback, is refused on non-loopback, and gets no tailscale serve command", async () => {
  const f = fakeDeps("darwin", { tailscale: true });
  const r = await installService({ noAuth: true, host: "localhost" }, f.deps);
  assert.equal(r.authEnabled, false);
  assert.equal(r.tokenAction, "none");
  assert.ok(!r.programArguments.includes("--token-file"));
  assert.ok(!existsSync(join(f.home, ".config", "rex-pack", "mcp-token")));
  assert.equal(r.tailscaleServeHint.command, undefined);
  assert.match(r.tailscaleServeHint.note, /token/);

  await assert.rejects(installService({ noAuth: true, host: "0.0.0.0" }, f.deps), /refusing --no-auth on non-loopback/);
  await assert.rejects(installService({ noAuth: true, generateToken: true }, f.deps), /cannot be combined/);
  // Non-loopback with the default token file is allowed.
  const remote = await installService({ host: "0.0.0.0" }, f.deps);
  assert.equal(remote.authEnabled, true);
});

test("--dry-run writes nothing (not even the token file) and runs no launchctl/systemctl", async () => {
  for (const platform of ["darwin", "linux"] as const) {
    const f = fakeDeps(platform, { tailscale: true });
    const r = await installService({ dryRun: true, generateToken: true, port: 17429 }, f.deps);
    assert.equal(r.dryRun, true);
    assert.equal(r.tokenAction, "would-generate");
    assert.ok(!existsSync(r.tokenFile!), "token file must not be written");
    assert.ok(!existsSync(r.servicePath), "service file must not be written");
    assert.ok(!existsSync(join(f.home, ".local")), "log dir must not be created");
    assert.ok(!existsSync(join(f.home, ".config")), "config dir must not be created");
    assert.deepEqual(f.calls.filter((c) => c.cmd !== "tailscale"), []);
    assert.ok(r.commands.length > 0);
    if (platform === "linux") {
      assert.deepEqual(r.commands, [
        "systemctl --user daemon-reload", `systemctl --user enable ${SYSTEMD_UNIT_NAME}`, `systemctl --user restart ${SYSTEMD_UNIT_NAME}`,
      ]);
    }
    assert.match(r.serviceFile, /17429/);
    assert.ok(!r.serviceFile.includes(TOKEN));

    const u = await uninstallService({ dryRun: true }, f.deps);
    assert.equal(u.removed, false);
    assert.deepEqual(f.calls.filter((c) => c.cmd !== "tailscale"), []);
  }
});

test("install sanitizes PATH, drops Rex pane variables, pins node and cli, and works from $HOME", async () => {
  const f = fakeDeps("darwin");
  const def = join(f.home, "Dev Folder");
  mkdirSync(def);
  const r = await installService({ defaultDir: def }, f.deps);
  assert.deepEqual(r.programArguments.slice(0, 4), ["/opt/node/bin/node", "/opt/rex-pack/dist/cli.js", "mcp", "--http"]);
  assert.equal(r.defaultDir, def);
  const plist = readFileSync(r.servicePath, "utf8");
  assert.match(plist, /<key>PATH<\/key>\s*<string>\/opt\/homebrew\/bin:\/usr\/bin:\/opt\/node\/bin<\/string>/);
  assert.match(plist, new RegExp(`<key>WorkingDirectory</key>\\s*<string>${f.home}</string>`));
  for (const bad of ["REX_BLOCK", "REX_SESSION", "REX_PACK_MCP_TOKEN", "block:abc", "session:abc"]) assert.ok(!plist.includes(bad), bad);
  assert.equal(r.logPath, join(f.home, ".local", "state", "rex-pack", "logs", "mcp-http.log"));
  assert.equal(r.errLogPath, join(f.home, ".local", "state", "rex-pack", "logs", "mcp-http.err.log"));
  assert.ok(existsSync(join(f.home, ".local", "state", "rex-pack", "logs")));

  await assert.rejects(installService({ defaultDir: join(f.home, "nope") }, f.deps), /not a folder/);
  await assert.rejects(installService({ port: 0 }, f.deps), /--port/);
  await assert.rejects(installService({ path: "mcp" }, f.deps), /--path/);
  await assert.rejects(installService({}, { ...f.deps, platform: "win32" }), /supports macOS .* and Linux/);
});

test("darwin install boots out, polls until unloaded, then bootstraps and verifies", async () => {
  const f = fakeDeps("darwin", { loaded: true, bootoutLag: 3, tailscale: true });
  const r = await installService({}, f.deps);
  assert.deepEqual(launchctlVerbs(f.calls), ["bootout", "print", "print", "print", "print", "bootstrap", "print"]);
  assert.equal(f.sleeps.filter((ms) => ms === 150).length, 3);
  const boot = f.calls.find((c) => c.args[0] === "bootstrap")!;
  assert.deepEqual(boot.args, ["bootstrap", "gui/501", join(f.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`)]);
  assert.equal(f.calls[0]!.args[1], `gui/501/${LAUNCHD_LABEL}`);
  assert.equal(r.running, true);
  assert.equal(r.pid, 4242);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.tailscaleServeHint.command, "tailscale serve --bg --set-path=/mcp http://127.0.0.1:7429/mcp");
  assert.equal(r.tailscaleServeHint.url, "https://example-node.example-tailnet.ts.net/mcp");
});

test("darwin install retries a racing bootstrap and warns with the error log when the job will not stay up", async () => {
  const f = fakeDeps("darwin", { bootstrapFailures: 2, stayUp: false });
  const r = await installService({}, f.deps);
  assert.equal(launchctlVerbs(f.calls).filter((v) => v === "bootstrap").length, 3);
  assert.equal(r.running, false);
  assert.equal(r.warnings.length, 1);
  assert.ok(r.warnings[0]!.includes(r.errLogPath!));

  const g = fakeDeps("darwin", { bootstrapFailures: 10 });
  await assert.rejects(installService({}, g.deps), /launchctl bootstrap failed: Bootstrap failed: 5/);
});

test("darwin status: running, stopped, and not installed; uninstall keeps the token", async () => {
  const f = fakeDeps("darwin", { tailscale: true });
  const none = await serviceStatus({}, f.deps);
  assert.equal(none.installed, false);
  assert.equal(none.running, false);
  assert.equal(none.tailscaleServeHint, undefined);

  const def = mkdtempSync(join(tmpdir(), "rex-pack-def-"));
  await installService({ port: 17429, path: "/rp/", defaultDir: def }, f.deps);
  const up = await serviceStatus({}, f.deps);
  assert.equal(up.installed, true);
  assert.equal(up.running, true);
  assert.equal(up.pid, 4242);
  assert.equal(up.port, 17429);
  assert.equal(up.path, "/rp");
  assert.equal(up.host, "127.0.0.1");
  assert.equal(up.defaultDir, def);
  assert.equal(up.authEnabled, true);
  assert.equal(up.tokenFile, join(f.home, ".config", "rex-pack", "mcp-token"));
  assert.equal(up.errLogPath, join(f.home, ".local", "state", "rex-pack", "logs", "mcp-http.err.log"));
  assert.equal(up.tailscaleServeHint?.command, "tailscale serve --bg --set-path=/rp http://127.0.0.1:17429/rp");
  assert.ok(!JSON.stringify(up).includes(TOKEN));

  // Stopped: plist present, launchd no longer has the job.
  await f.deps.run!("launchctl", ["bootout", `gui/501/${LAUNCHD_LABEL}`]);
  const down = await serviceStatus({}, f.deps);
  assert.equal(down.installed, true);
  assert.equal(down.running, false);
  assert.equal(down.pid, undefined);

  await f.deps.run!("launchctl", ["bootstrap", "gui/501", up.servicePath]);
  const u = await uninstallService({}, f.deps);
  assert.equal(u.removed, true);
  assert.ok(!existsSync(up.servicePath));
  assert.equal(u.tokenFile, up.tokenFile);
  assert.ok(existsSync(up.tokenFile!), "token file is kept");
  assert.equal(f.isLoaded(), false);
  assert.equal((await serviceStatus({}, f.deps)).installed, false);
});

test("linux install, status, and uninstall drive systemctl --user and hint enable-linger", async () => {
  const f = fakeDeps("linux", { tailscale: true });
  const r = await installService({}, f.deps);
  const unitPath = join(f.home, ".config", "systemd", "user", SYSTEMD_UNIT_NAME);
  assert.equal(r.servicePath, unitPath);
  const unit = readFileSync(unitPath, "utf8");
  assert.match(unit, /ExecStart="\/opt\/node\/bin\/node" "\/opt\/rex-pack\/dist\/cli.js" "mcp" "--http"/);
  assert.match(unit, new RegExp(`WorkingDirectory=${f.home}\n`));
  assert.ok(!unit.includes(TOKEN) && !unit.includes("REX_BLOCK") && !unit.includes("REX_SESSION"));
  assert.deepEqual(f.calls.filter((c) => c.cmd === "systemctl").map((c) => c.args.join(" ")), [
    "--user daemon-reload",
    `--user enable ${SYSTEMD_UNIT_NAME}`,
    `--user restart ${SYSTEMD_UNIT_NAME}`,
    `--user show ${SYSTEMD_UNIT_NAME} --property=LoadState,ActiveState,SubState,MainPID`,
  ]);
  assert.equal(r.running, true);
  assert.equal(r.pid, 777);
  assert.ok(r.notes.some((n) => n.includes("loginctl enable-linger jesse")));
  assert.equal(r.logPath, undefined);

  const up = await serviceStatus({}, f.deps);
  assert.deepEqual([up.installed, up.running, up.pid, up.authEnabled], [true, true, 777, true]);
  assert.equal(up.tailscaleServeHint?.url, "https://example-node.example-tailnet.ts.net/mcp");

  const u = await uninstallService({}, f.deps);
  assert.equal(u.removed, true);
  assert.ok(!existsSync(unitPath));
  assert.ok(existsSync(u.tokenFile!));
  assert.deepEqual(u.commands, [`systemctl --user disable --now ${SYSTEMD_UNIT_NAME}`, "systemctl --user daemon-reload"]);
  const gone = await serviceStatus({}, f.deps);
  assert.deepEqual([gone.installed, gone.running], [false, false]);

  const bad = fakeDeps("linux", { stayUp: false });
  const failed = await installService({}, bad.deps);
  assert.equal(failed.running, false);
  assert.match(failed.warnings[0]!, /journalctl --user -u rex-pack-mcp.service/);
});

test("linux: reinstalling over an active unit restarts it so the new port takes effect", async () => {
  const f = fakeDeps("linux");
  await installService({}, f.deps);
  assert.equal(f.isLoaded(), true);
  assert.equal(f.restarts(), 1);
  f.calls.length = 0;

  const again = await installService({ port: 8000 }, f.deps);
  assert.match(readFileSync(again.servicePath, "utf8"), /"--port" "8000"/);
  assert.deepEqual(f.calls.filter((c) => c.cmd === "systemctl").map((c) => c.args.join(" ")), [
    "--user daemon-reload",
    `--user enable ${SYSTEMD_UNIT_NAME}`,
    `--user restart ${SYSTEMD_UNIT_NAME}`,
    `--user show ${SYSTEMD_UNIT_NAME} --property=LoadState,ActiveState,SubState,MainPID`,
  ]);
  assert.equal(f.restarts(), 2, "the running service is restarted, not left on the old port");
  assert.ok(!f.calls.some((c) => c.args.includes("--now")), "enable --now is a no-op on an active unit");
  assert.equal(again.running, true);
});

test("tailscaleServeHint: with DNS name, without tailscale, and with auth off", async () => {
  const withTs = fakeDeps("darwin", { tailscale: true });
  const a = await tailscaleServeHint({ host: "127.0.0.1", port: 9000, path: "/x", authEnabled: true }, withTs.deps);
  assert.equal(a.command, "tailscale serve --bg --set-path=/x http://127.0.0.1:9000/x");
  assert.equal(a.url, "https://example-node.example-tailnet.ts.net/x");
  assert.deepEqual(withTs.calls[0], { cmd: "tailscale", args: ["status", "--json"] });

  const noTs = fakeDeps("darwin");
  const b = await tailscaleServeHint({ host: "127.0.0.1", port: 7429, path: "/mcp", authEnabled: true }, noTs.deps);
  assert.equal(b.command, "tailscale serve --bg --set-path=/mcp http://127.0.0.1:7429/mcp");
  assert.equal(b.url, undefined);

  const v6 = await tailscaleServeHint({ host: "::1", port: 7429, path: "/mcp", authEnabled: true }, noTs.deps);
  assert.equal(v6.command, "tailscale serve --bg --set-path=/mcp http://[::1]:7429/mcp");

  const off = await tailscaleServeHint({ host: "127.0.0.1", port: 7429, path: "/mcp", authEnabled: false }, withTs.deps);
  assert.equal(off.command, undefined);
  assert.equal(off.url, undefined);
  assert.match(off.note, /token.*tailscale serve/);
});
