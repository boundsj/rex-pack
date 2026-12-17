// `rex-pack install-cli`: the generated /bin/sh launcher run for real under hostile PATHs (broken mise
// shims, old Node, no Node at all), its fallback when the pinned Node disappears, safe overwrite rules,
// and the PATH, shim, and worktree warnings.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  classifyVersionManagerDir,
  type InstallCliDeps,
  InstallCliError,
  type InstallCliResult,
  inspectPath,
  installCli,
  LAUNCHER_MARKER,
  renderInstallCliText,
  renderLauncher,
  runInstallCli,
  shellSingleQuote,
} from "../../src/install-cli.ts";
import { MIN_NODE, supportsNode } from "../../src/sys/node-version.ts";
import { DIST_CLI, tempDir } from "../helpers/mcp-harness.ts";

const REPO = dirname(dirname(DIST_CLI));
const NODE = process.execPath;
const PKG = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as {
  engines: { node: string };
  scripts: Record<string, string>;
};

type Run = { code: number | null; stdout: string; stderr: string };

function run(command: string, args: string[], env: Record<string, string>, cwd?: string): Run {
  const r = spawnSync(command, args, { env, cwd, encoding: "utf8", timeout: 30_000 });
  if (r.error) throw r.error;
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function sandbox(t: TestContext) {
  const root = tempDir(t, "rex-pack-install-cli-");
  const env = (path: string): Record<string, string> => ({
    HOME: root,
    REX_PACK_CONFIG: join(root, "config.json"),
    PATH: path,
    TMPDIR: tmpdir(),
  });
  return { root, env };
}

function writeExe(path: string, body: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

const brokenMiseNode = (dir: string) =>
  writeExe(join(dir, "node"), '#!/bin/sh\necho "mise ERROR No version is set for shim: node" >&2\nexit 1\n');
const oldNode = (dir: string) =>
  writeExe(join(dir, "node"), '#!/bin/sh\necho "20"\n[ "$1" = "--version" ] && echo v20.11.0\nexit 0\n');

/** A rex-pack package outside any git checkout, so installs from it emit no worktree warning. */
function fixturePackage(root: string, name = "rex-pack", body = "process.exit(0);\n"): string {
  const pkg = join(root, `pkg-${name}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name }));
  writeFileSync(join(pkg, "dist", "cli.js"), body);
  return realpathSync(join(pkg, "dist", "cli.js"));
}

const codes = (r: InstallCliResult) => r.warnings.map((w) => w.code);
const isExecutable = (path: string) => (statSync(path).mode & 0o111) !== 0;

function cliInstall(args: string[], env: Record<string, string>): Run & { json?: InstallCliResult } {
  const r = run(NODE, [DIST_CLI, "install-cli", ...args], env);
  const json = args.includes("--json") && r.code === 0 ? (JSON.parse(r.stdout) as InstallCliResult) : undefined;
  return { ...r, ...(json ? { json } : {}) };
}

function captureIo(deps: InstallCliDeps) {
  const out = { stdout: "", stderr: "" };
  const io = {
    ...deps,
    stdout: { write: (s: string) => (out.stdout += s) },
    stderr: { write: (s: string) => (out.stderr += s) },
  };
  return { io, out };
}

test("require a Node release with the JSON.parse fix", () => {
  for (const version of ["24.22.1", "26.9.9", "26.14.99", "26.15.0", "26.15.1-rc.1", "26.15"]) {
    assert.equal(supportsNode(version), false, version);
  }
  for (const version of ["26.15.1", "v26.15.2", "26.16.0", "27.0.0"]) {
    assert.equal(supportsNode(version), true, version);
  }
});

test("CLI, MCP, host and pane reject unpatched Node before handling input", (t) => {
  const { root, env } = sandbox(t);
  const preload = join(root, "old.cjs");
  writeFileSync(preload, 'Object.defineProperty(process.versions, "node", { value: "26.15.0" });');
  for (const args of [
    [DIST_CLI, "--help"],
    [DIST_CLI, "mcp"],
    [join(REPO, "dist/host/main.js")],
    [join(REPO, "dist/providers/claude-pane.js")],
  ]) {
    const result = run(NODE, ["--require", preload, ...args], env(""), root);
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stderr, /needs Node >= 26\.15\.1/);
    assert.equal(result.stdout, "");
  }
});

test("launcher template: header, marker, literal \\n, minimum Node from engines, valid sh syntax", (t) => {
  const { root } = sandbox(t);
  const script = renderLauncher("/opt/node/bin/node", "/opt/rex pack/dist/cli.js");
  const lines = script.split("\n");
  assert.equal(lines[0], "#!/bin/sh");
  assert.equal(lines[1], "# rex-pack-cli-launcher: v1");
  assert.equal(lines[1], LAUNCHER_MARKER);
  assert.match(script, /printf '%s\\n' \\$/m);
  assert.ok(!script.includes("printf '%s\n'"), "printf format must contain a literal backslash-n");
  assert.ok(script.includes("PINNED_NODE='/opt/node/bin/node'\n"));
  assert.ok(script.includes("CLI_PATH='/opt/rex pack/dist/cli.js'\n"));
  assert.equal(PKG.engines.node, `>=${MIN_NODE}`);
  assert.ok(script.includes(`MIN_NODE=${MIN_NODE}\n`));
  assert.ok(!/^set -[a-z]*u/m.test(script), 'set -u breaks empty "$@" on older /bin/sh');
  const file = join(root, "launcher.sh");
  writeFileSync(file, script);
  const syntax = run("/bin/sh", ["-n", file], { PATH: "/usr/bin:/bin" });
  assert.equal(syntax.code, 0, syntax.stderr);
});

test("shellSingleQuote round-trips hostile strings through real /bin/sh", () => {
  const values = ["plain", "with space", "it's", "'", "''", "$HOME", "`id`", "$(id)", "*", "a\nb", "\\n", "é ☃", ""];
  for (const value of values) {
    const r = run("/bin/sh", ["-c", `printf '%s' ${shellSingleQuote(value)}`], { PATH: "/usr/bin:/bin" });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, value);
  }
});

test("launcher quoting: hostile node and cli paths, args, zero args, exit code passthrough", (t) => {
  const { root, env } = sandbox(t);
  const weird = join(root, "it's a $HOME `dir` *[x]");
  mkdirSync(weird, { recursive: true });
  const nodeLink = join(weird, "node $x");
  symlinkSync(NODE, nodeLink);
  mkdirSync(join(weird, "dist"));
  writeFileSync(
    join(weird, "dist", "cli.js"),
    "process.stdout.write(JSON.stringify(process.argv.slice(2)));\nprocess.exit(Number(process.env.EXIT_CODE ?? 0));\n",
  );
  const binDir = join(root, "bin dir");
  const result = installCli(
    { dir: binDir },
    { env: { PATH: "" }, nodePath: nodeLink, cliPath: join(weird, "dist", "cli.js") },
  );
  assert.equal(result.action, "created");
  assert.equal(result.nodePath, nodeLink);
  const launcher = result.launcherPath;
  assert.ok(isExecutable(launcher));
  const emptyDir = join(root, "empty");
  mkdirSync(emptyDir);
  const args = ["a b", "it's", "$HOME", "`id`", "*", "", "--json", "a\nb", "-"];
  const hostile = run(launcher, args, env(emptyDir), root);
  assert.equal(hostile.code, 0, hostile.stderr);
  assert.deepEqual(JSON.parse(hostile.stdout), args);
  assert.equal(hostile.stderr, "");
  const none = run(launcher, [], env(emptyDir), root);
  assert.equal(none.code, 0, none.stderr);
  assert.deepEqual(JSON.parse(none.stdout), []);
  const onlyEmpty = run(launcher, [""], env(emptyDir), root);
  assert.deepEqual(JSON.parse(onlyEmpty.stdout), [""]);
  for (const code of [1, 2, 37, 127]) {
    const r = run(launcher, ["x"], { ...env(emptyDir), EXIT_CODE: String(code) }, root);
    assert.equal(r.code, code);
  }
  const viaSh = run("/bin/sh", [launcher, "via sh"], env(emptyDir), root);
  assert.equal(viaSh.code, 0, viaSh.stderr);
  assert.deepEqual(JSON.parse(viaSh.stdout), ["via sh"]);
});

test("install is idempotent: created, unchanged, then updated on content or mode drift", (t) => {
  const { root } = sandbox(t);
  const cliPath = fixturePackage(root);
  const deps: InstallCliDeps = { env: { PATH: "" }, cliPath, nodePath: NODE };
  const dir = join(root, "nested", "bin");
  const first = installCli({ dir }, deps);
  assert.equal(first.action, "created");
  assert.equal(first.dryRun, false);
  assert.equal(first.binDir, dir);
  assert.equal(first.launcherPath, join(dir, "rex-pack"));
  assert.equal(first.cliPath, cliPath);
  assert.equal(first.nodeVersion, process.versions.node);
  assert.equal(readFileSync(first.launcherPath, "utf8"), renderLauncher(NODE, cliPath));
  assert.ok(isExecutable(first.launcherPath));
  assert.equal(installCli({ dir }, deps).action, "unchanged");
  writeFileSync(first.launcherPath, `${readFileSync(first.launcherPath, "utf8")}# edited\n`);
  assert.equal(installCli({ dir }, deps).action, "updated");
  assert.equal(readFileSync(first.launcherPath, "utf8"), renderLauncher(NODE, cliPath));
  chmodSync(first.launcherPath, 0o644);
  assert.equal(installCli({ dir }, deps).action, "updated");
  assert.ok(isExecutable(first.launcherPath));
  assert.equal(installCli({ dir }, deps).action, "unchanged");
});

test("--dir expands ~ against HOME and resolves relative paths against cwd; default is ~/.local/bin", (t) => {
  const { root } = sandbox(t);
  const cliPath = fixturePackage(root);
  const deps: InstallCliDeps = { env: { PATH: "" }, cliPath, homeDir: root, cwd: join(root, "work") };
  assert.equal(installCli({ dryRun: true }, deps).binDir, join(root, ".local", "bin"));
  assert.equal(installCli({ dir: "~/bin", dryRun: true }, deps).binDir, join(root, "bin"));
  assert.equal(installCli({ dir: "rel/bin", dryRun: true }, deps).binDir, join(root, "work", "rel", "bin"));
  assert.throws(
    () => installCli({ dir: "  " }, deps),
    (e) => e instanceof InstallCliError && e.exitCode === 2,
  );
});

test("launcher runs pinned Node under hostile PATHs: broken mise shim, Node 20, empty PATH", (t) => {
  const { root, env } = sandbox(t);
  const binDir = join(root, "local-bin");
  const result = installCli({ dir: binDir }, { env: { PATH: "" }, nodePath: NODE, cliPath: DIST_CLI });
  const launcher = result.launcherPath;
  const mise = join(root, "mise", "shims");
  brokenMiseNode(mise);
  writeExe(join(mise, "rex-pack"), '#!/bin/sh\necho "mise ERROR No version is set for shim: rex-pack" >&2\nexit 1\n');
  const old = join(root, "old-node");
  oldNode(old);
  const empty = join(root, "empty");
  mkdirSync(empty);
  const paths: Record<string, string> = {
    "broken mise shim": `${mise}:${empty}`,
    "node 20": `${old}:${empty}`,
    "empty PATH": empty,
  };
  for (const [label, path] of Object.entries(paths)) {
    const help = run(launcher, ["--help"], env(path), root);
    assert.equal(help.code, 0, `${label}: ${help.stderr}`);
    assert.equal(help.stderr, "", label);
    assert.match(help.stdout, /rex-pack install-cli/, label);
    const workers = run(launcher, ["workers"], env(path), root);
    assert.equal(workers.code, 0, `${label}: ${workers.stderr}`);
    assert.equal(workers.stderr, "", label);
    const list = JSON.parse(workers.stdout) as { name: string }[];
    assert.ok(
      list.some((w) => w.name === "claude"),
      label,
    );
  }
});

function missingPinFixture(t: TestContext) {
  const box = sandbox(t);
  const pinDir = join(box.root, "pinned");
  mkdirSync(pinDir);
  const pin = join(pinDir, "node");
  symlinkSync(NODE, pin);
  const binDir = join(box.root, "local-bin");
  const result = installCli({ dir: binDir }, { env: { PATH: "" }, nodePath: pin, cliPath: DIST_CLI });
  assert.equal(result.nodePath, pin);
  unlinkSync(pin);
  return { ...box, pin, binDir, launcher: result.launcherPath };
}

test("pinned Node gone + supported Node on PATH: silent fallback, and install-cli self-heals the pin", (t) => {
  const { root, env, pin, binDir, launcher } = missingPinFixture(t);
  const nodeDir = dirname(NODE);
  const help = run(launcher, ["--help"], env(nodeDir), root);
  assert.equal(help.code, 0, help.stderr);
  assert.equal(help.stderr, "");
  assert.match(help.stdout, /install-cli/);
  const heal = run(launcher, ["install-cli", "--dir", binDir, "--json"], env(nodeDir), root);
  assert.equal(heal.code, 0, heal.stderr);
  assert.equal(heal.stderr, "");
  const healed = JSON.parse(heal.stdout) as InstallCliResult;
  assert.equal(healed.action, "updated");
  assert.equal(healed.nodePath, NODE);
  const script = readFileSync(launcher, "utf8");
  assert.ok(script.includes(`PINNED_NODE=${shellSingleQuote(NODE)}\n`));
  assert.ok(!script.includes(pin));
  const empty = join(root, "empty");
  mkdirSync(empty);
  const after = run(launcher, ["--help"], env(empty), root);
  assert.equal(after.code, 0, after.stderr);
});

test("pinned Node gone + Node 20 on PATH: exit 127 naming the pin, v20, minimum, and install-cli", (t) => {
  const { root, env, pin, launcher } = missingPinFixture(t);
  const old = join(root, "old-node");
  const fake = oldNode(old);
  const r = run(launcher, ["--help"], env(old), root);
  assert.equal(r.code, 127);
  assert.equal(r.stdout, "");
  assert.ok(r.stderr.includes(pin), r.stderr);
  assert.ok(r.stderr.includes(fake), r.stderr);
  assert.match(r.stderr, /is v20 \(requires >= 26\.15\.1\)/);
  assert.match(r.stderr, /install-cli/);
});

test("pinned Node gone + broken mise shim on PATH: exit 127, fallback failed, install-cli hint", (t) => {
  const { root, env, pin, launcher } = missingPinFixture(t);
  const shims = join(root, "mise", "shims");
  brokenMiseNode(shims);
  const r = run(launcher, ["--help"], env(shims), root);
  assert.equal(r.code, 127);
  assert.equal(r.stdout, "");
  assert.ok(r.stderr.includes(pin), r.stderr);
  assert.match(r.stderr, /fallback 'node' \(.*mise\/shims\/node\) failed to run/);
  assert.match(r.stderr, /install-cli \(with Node >= 26\.15\.1\)/);
  assert.ok(!r.stderr.includes("No version is set"), "probe stderr stays quiet");
});

test("pinned Node gone + no node on PATH: exit 127, no node found, install-cli hint", (t) => {
  const { root, env, launcher } = missingPinFixture(t);
  const empty = join(root, "empty");
  mkdirSync(empty);
  for (const path of [empty, ""]) {
    const r = run(launcher, ["--help"], env(path), root);
    assert.equal(r.code, 127, `PATH=${JSON.stringify(path)}`);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /no 'node' was found on PATH/);
    assert.match(r.stderr, /install-cli/);
  }
});

test("missing CLI_PATH: exit 127 with install-cli hint, even when Node is fine", (t) => {
  const { root, env } = sandbox(t);
  const cliPath = fixturePackage(root);
  const result = installCli({ dir: join(root, "bin") }, { env: { PATH: "" }, nodePath: NODE, cliPath });
  rmSync(cliPath);
  const r = run(result.launcherPath, ["--help"], env(dirname(NODE)), root);
  assert.equal(r.code, 127);
  assert.equal(r.stdout, "");
  assert.ok(r.stderr.includes(`CLI entrypoint not found at ${cliPath}`), r.stderr);
  assert.match(r.stderr, /npm run install-cli/);
});

test("real CLI replaces a managed launcher and a symlink to dist/cli.js without --force", (t) => {
  const { root, env } = sandbox(t);
  const managedDir = join(root, "managed");
  const pin = join(root, "old-node");
  symlinkSync(NODE, pin);
  installCli({ dir: managedDir }, { env: { PATH: "" }, nodePath: pin, cliPath: DIST_CLI });
  const managed = cliInstall(["--dir", managedDir, "--json"], env("/usr/bin:/bin"));
  assert.equal(managed.code, 0, managed.stderr);
  assert.equal(managed.stderr, "");
  assert.equal(managed.json?.action, "updated");
  assert.equal(managed.json?.cliPath, realpathSync(DIST_CLI));
  const linkDir = join(root, "linked");
  mkdirSync(linkDir);
  symlinkSync(DIST_CLI, join(linkDir, "rex-pack"));
  const before = readFileSync(DIST_CLI);
  const linked = cliInstall(["--dir", linkDir, "--json"], env("/usr/bin:/bin"));
  assert.equal(linked.code, 0, linked.stderr);
  assert.equal(linked.json?.action, "updated");
  assert.ok(lstatSync(join(linkDir, "rex-pack")).isFile());
  assert.deepEqual(readFileSync(DIST_CLI), before);
});

test("module: symlinks to this or another rex-pack package's dist/cli.js count as managed", (t) => {
  const { root } = sandbox(t);
  const cliPath = fixturePackage(root);
  const other = fixturePackage(root);
  const notRexPack = fixturePackage(root, "something-else");
  const deps: InstallCliDeps = { env: { PATH: "" }, nodePath: NODE, cliPath };
  for (const [label, target, expected] of [
    ["own cli", cliPath, "updated"],
    ["other rex-pack", other, "updated"],
  ] as const) {
    const dir = join(root, label);
    mkdirSync(dir);
    symlinkSync(target, join(dir, "rex-pack"));
    const before = readFileSync(target, "utf8");
    assert.equal(installCli({ dir }, deps).action, expected, label);
    assert.ok(lstatSync(join(dir, "rex-pack")).isFile(), label);
    assert.equal(readFileSync(target, "utf8"), before, label);
  }
  const dir = join(root, "foreign-pkg");
  mkdirSync(dir);
  symlinkSync(notRexPack, join(dir, "rex-pack"));
  assert.throws(
    () => installCli({ dir }, deps),
    (e) => e instanceof InstallCliError && e.exitCode === 2,
  );
  assert.ok(lstatSync(join(dir, "rex-pack")).isSymbolicLink());
});

test("foreign regular file: exit 2 keeps it, --force overwrites it", (t) => {
  const { root, env } = sandbox(t);
  const dir = join(root, "foreign-bin");
  const target = writeExe(join(dir, "rex-pack"), "#!/bin/sh\necho keep-me\n");
  const refused = cliInstall(["--dir", dir, "--json"], env("/usr/bin:/bin"));
  assert.equal(refused.code, 2);
  assert.equal(refused.stdout, "");
  assert.match(refused.stderr, /not a rex-pack launcher; re-run with --force/);
  assert.equal(readFileSync(target, "utf8"), "#!/bin/sh\necho keep-me\n");
  const dry = cliInstall(["--dir", dir, "--force", "--dry-run", "--json"], env("/usr/bin:/bin"));
  assert.equal(dry.json?.action, "would-overwrite");
  assert.equal(readFileSync(target, "utf8"), "#!/bin/sh\necho keep-me\n");
  const forced = cliInstall(["--dir", dir, "--force", "--json"], env("/usr/bin:/bin"));
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(forced.json?.action, "overwritten");
  assert.ok(readFileSync(target, "utf8").startsWith(`#!/bin/sh\n${LAUNCHER_MARKER}\n`));
  assert.ok(isExecutable(target));
});

test("foreign-looking files: big, binary, or marker not on line 2 are all foreign", (t) => {
  const { root } = sandbox(t);
  const deps: InstallCliDeps = { env: { PATH: "" }, nodePath: NODE, cliPath: fixturePackage(root) };
  const bodies: Record<string, string | Buffer> = {
    big: `#!/bin/sh\n${LAUNCHER_MARKER}\n${"#".repeat(20_000)}\n`,
    nul: Buffer.from(`#!/bin/sh\n${LAUNCHER_MARKER}\n\0\n`),
    late: `#!/bin/sh\n\n${LAUNCHER_MARKER}\n`,
    bash: `#!/bin/bash\n${LAUNCHER_MARKER}\n`,
  };
  for (const [label, body] of Object.entries(bodies)) {
    const dir = join(root, label);
    mkdirSync(dir);
    writeFileSync(join(dir, "rex-pack"), body);
    assert.throws(() => installCli({ dir }, deps), InstallCliError, label);
    assert.equal(installCli({ dir, force: true }, deps).action, "overwritten", label);
  }
});

test("foreign and dangling symlinks: exit 2, and --force replaces the link, never its target", (t) => {
  const { root, env } = sandbox(t);
  const otherTool = join(root, "other", "tool");
  writeExe(otherTool, "#!/bin/sh\necho other\n");
  const foreignDir = join(root, "foreign-link");
  mkdirSync(foreignDir);
  symlinkSync(otherTool, join(foreignDir, "rex-pack"));
  const danglingDir = join(root, "dangling-link");
  mkdirSync(danglingDir);
  symlinkSync(join(root, "nowhere", "rex-pack"), join(danglingDir, "rex-pack"));
  for (const dir of [foreignDir, danglingDir]) {
    const refused = cliInstall(["--dir", dir, "--json"], env("/usr/bin:/bin"));
    assert.equal(refused.code, 2, dir);
    assert.ok(lstatSync(join(dir, "rex-pack")).isSymbolicLink());
    const forced = cliInstall(["--dir", dir, "--force", "--json"], env("/usr/bin:/bin"));
    assert.equal(forced.code, 0, forced.stderr);
    assert.equal(forced.json?.action, "overwritten");
    const stat = lstatSync(join(dir, "rex-pack"));
    assert.ok(stat.isFile() && !stat.isSymbolicLink());
  }
  assert.equal(readFileSync(otherTool, "utf8"), "#!/bin/sh\necho other\n");
  assert.ok(!existsSync(join(root, "nowhere")));
});

test("a directory at <dir>/rex-pack, or a file at <dir>, is refused even with --force", (t) => {
  const { root, env } = sandbox(t);
  const dir = join(root, "bin");
  mkdirSync(join(dir, "rex-pack"), { recursive: true });
  for (const extra of [[], ["--force"]]) {
    const r = cliInstall(["--dir", dir, ...extra], env("/usr/bin:/bin"));
    assert.equal(r.code, 2);
    assert.match(r.stderr, /is a directory; refusing to replace it/);
    assert.ok(statSync(join(dir, "rex-pack")).isDirectory());
  }
  const fileDir = join(root, "not-a-dir");
  writeFileSync(fileDir, "x");
  const r = cliInstall(["--dir", fileDir, "--force"], env("/usr/bin:/bin"));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /exists and is not a directory/);
  assert.equal(readFileSync(fileDir, "utf8"), "x");
});

test("--dry-run writes nothing and reports would-* actions with warnings", (t) => {
  const { root, env } = sandbox(t);
  const dir = join(root, "new", "bin");
  const dry = cliInstall(["--dir", dir, "--dry-run", "--json"], env("/usr/bin:/bin"));
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.stderr, "");
  assert.equal(dry.json?.action, "would-create");
  assert.equal(dry.json?.dryRun, true);
  assert.ok(dry.json && codes(dry.json).includes("path_missing"));
  assert.ok(!existsSync(join(root, "new")));
  const human = cliInstall(["--dir", dir, "--dry-run"], env("/usr/bin:/bin"));
  assert.equal(human.code, 0);
  assert.match(human.stdout, /^Dry run: would install the rex-pack CLI launcher \(nothing written\)\./);
  assert.match(human.stdout, /^Warning: .* is not on PATH/m);
  assert.ok(!existsSync(join(root, "new")));
  const deps: InstallCliDeps = { env: { PATH: "" }, nodePath: NODE, cliPath: fixturePackage(root) };
  const kept = join(root, "kept");
  installCli({ dir: kept }, deps);
  assert.equal(installCli({ dir: kept, dryRun: true }, deps).action, "would-keep");
  writeFileSync(join(kept, "rex-pack"), `#!/bin/sh\n${LAUNCHER_MARKER}\nold\n`);
  assert.equal(installCli({ dir: kept, dryRun: true }, deps).action, "would-update");
  assert.equal(readFileSync(join(kept, "rex-pack"), "utf8"), `#!/bin/sh\n${LAUNCHER_MARKER}\nold\n`);
});

test("validation: Node < 26, missing dist/cli.js, bad flags exit 2; --help exits 0", async (t) => {
  const { root } = sandbox(t);
  const dir = join(root, "bin");
  const old = captureIo({ env: { PATH: "" }, nodeVersion: "24.0.0", cliPath: fixturePackage(root) });
  assert.equal(await runInstallCli(["--dir", dir], old.io), 2);
  assert.match(old.out.stderr, /needs Node >= 26\.15\.1, but this is v24\.0\.0/);
  assert.equal(old.out.stdout, "");
  const missing = captureIo({ env: { PATH: "" }, cliPath: join(root, "nope", "dist", "cli.js") });
  assert.equal(await runInstallCli(["--dir", dir], missing.io), 2);
  assert.match(missing.out.stderr, /dist\/cli\.js not found at .*nope\/dist\/cli\.js; run `npm run build` first/);
  const notExe = captureIo({ env: { PATH: "" }, nodePath: join(root, "no-node"), cliPath: fixturePackage(root) });
  assert.equal(await runInstallCli(["--dir", dir], notExe.io), 2);
  for (const bad of [["--bogus"], ["extra"], ["--dir"]]) {
    const io = captureIo({ env: { PATH: "" } });
    assert.equal(await runInstallCli(bad, io.io), 2, bad.join(" "));
    assert.match(io.out.stderr, /^rex-pack install-cli: /);
  }
  for (const flag of ["--help", "-h"]) {
    const io = captureIo({ env: { PATH: "" } });
    assert.equal(await runInstallCli([flag], io.io), 0);
    assert.match(io.out.stdout, /rex-pack install-cli \[--dir DIR\] \[--force\] \[--dry-run\] \[--json\]/);
  }
  assert.ok(!existsSync(dir));
});

test("human output: headline, launcher, node, cli, and Warning lines", async (t) => {
  const { root } = sandbox(t);
  const cliPath = fixturePackage(root);
  const dir = join(root, "bin");
  const { io, out } = captureIo({ env: { PATH: "/usr/bin" }, nodePath: NODE, cliPath });
  assert.equal(await runInstallCli(["--dir", dir], io), 0);
  assert.equal(out.stderr, "");
  const lines = out.stdout.trimEnd().split("\n");
  assert.equal(lines[0], "Installed rex-pack CLI launcher.");
  assert.equal(lines[1], `  Launcher: ${join(dir, "rex-pack")}`);
  assert.equal(lines[2], `  Node:     ${NODE} (v${process.versions.node})`);
  assert.equal(lines[3], `  CLI:      ${cliPath}`);
  assert.match(lines[4] ?? "", /^Warning: .* is not on PATH/);
  const json = captureIo({ env: { PATH: `${dir}:/usr/bin` }, nodePath: NODE, cliPath });
  assert.equal(await runInstallCli(["--dir", dir, "--json"], json.io), 0);
  const parsed = JSON.parse(json.out.stdout) as InstallCliResult;
  assert.equal(parsed.action, "unchanged");
  assert.deepEqual(parsed.warnings, []);
  assert.equal(renderInstallCliText(parsed).split("\n")[0], "rex-pack CLI launcher is already up to date.");
});

test("classifyVersionManagerDir recognizes each version manager and nothing else", () => {
  const cases: [string, string | null][] = [
    ["/Users/me/.local/share/mise/shims", "mise"],
    ["/Users/me/.local/share/mise/installs/node/26.1.0/bin", "mise"],
    ["/Users/me/.local/share/rtx/shims/", "mise"],
    ["/Users/me/.asdf/shims", "asdf"],
    ["/Users/me/.nodenv/shims", "nodenv"],
    ["/Users/me/.volta/bin", "volta"],
    ["/Users/me/.nvm/versions/node/v20.11.0/bin", "nvm"],
    ["/Users/me/.local/state/fnm_multishells/1234_5678/bin", "fnm"],
    ["/Users/me/.fnm/aliases/default/bin", "fnm"],
    ["/Users/me/.local/share/fnm/node-versions/v22.0.0/installation/bin", "fnm"],
    ["/usr/local/bin", null],
    ["/opt/homebrew/bin", null],
    ["/Users/me/.local/bin", null],
    ["/Users/me/mise-notes/shims-old", null],
  ];
  for (const [dir, expected] of cases) assert.equal(classifyVersionManagerDir(dir), expected, dir);
});

test("warnings: path_missing, ordered_after_version_manager for every manager, clean PATH", (t) => {
  const { root } = sandbox(t);
  const deps = (path: string): InstallCliDeps => ({
    env: { PATH: path },
    nodePath: NODE,
    cliPath: fixturePackage(root),
  });
  const binDir = join(root, ".local", "bin");
  const missing = installCli({ dir: binDir }, deps("/usr/bin:/bin"));
  assert.deepEqual(codes(missing), ["path_missing"]);
  assert.ok(missing.warnings[0]?.message.includes(`export PATH="${binDir}:$PATH"`));
  assert.deepEqual(missing.warnings[0]?.paths, [binDir]);
  const managers: Record<string, string> = {
    mise: join(root, ".local", "share", "mise", "shims"),
    asdf: join(root, ".asdf", "shims"),
    nvm: join(root, ".nvm", "versions", "node", "v20.11.0", "bin"),
    fnm: join(root, ".local", "state", "fnm_multishells", "123_456", "bin"),
    volta: join(root, ".volta", "bin"),
    nodenv: join(root, ".nodenv", "shims"),
  };
  for (const [manager, dir] of Object.entries(managers)) {
    mkdirSync(dir, { recursive: true });
    const r = installCli({ dir: binDir }, deps(`/usr/bin:${dir}:${binDir}:/bin`));
    const warning = r.warnings.find((w) => w.code === "ordered_after_version_manager");
    assert.ok(warning, manager);
    assert.deepEqual(warning.paths, [dir], manager);
    assert.ok(warning.message.includes(`after ${manager} directories`), warning.message);
    assert.ok(!codes(r).includes("path_missing"), manager);
  }
  const all = installCli({ dir: binDir }, deps(`${Object.values(managers).join(":")}:${binDir}`));
  const both = all.warnings.find((w) => w.code === "ordered_after_version_manager");
  assert.deepEqual(both?.paths, Object.values(managers));
  const after = installCli({ dir: binDir }, deps(`${binDir}:${Object.values(managers).join(":")}`));
  assert.deepEqual(after.warnings, []);
  const clean = installCli({ dir: binDir }, deps(`${binDir}:/usr/bin:/bin`));
  assert.deepEqual(clean.warnings, []);
});

test("warnings: shadowed_by_existing for a mise shim (reshim hint) and a plain npm global bin", (t) => {
  const { root } = sandbox(t);
  const deps = (path: string): InstallCliDeps => ({
    env: { PATH: path },
    nodePath: NODE,
    cliPath: fixturePackage(root),
  });
  const binDir = join(root, "local-bin");
  const shim = writeExe(join(root, "mise", "shims", "rex-pack"), "#!/bin/sh\nexit 1\n");
  const npmBin = join(root, "npm-global", "bin");
  const npmLauncher = writeExe(join(npmBin, "rex-pack"), "#!/bin/sh\nexit 0\n");
  const notExe = join(root, "plain");
  mkdirSync(notExe);
  writeFileSync(join(notExe, "rex-pack"), "not executable");

  const viaMise = installCli({ dir: binDir }, deps(`${dirname(shim)}:${binDir}`));
  const miseWarning = viaMise.warnings.find((w) => w.code === "shadowed_by_existing");
  assert.deepEqual(miseWarning?.paths, [shim]);
  assert.match(miseWarning?.message ?? "", /mise reshim/);
  assert.match(miseWarning?.message ?? "", /npm unlink -g rex-pack/);
  const miseOrder = viaMise.warnings.find((w) => w.code === "ordered_after_version_manager");
  assert.ok(miseOrder);
  assert.doesNotMatch(miseOrder.message, /The launcher works now/);

  const asdfShim = writeExe(join(root, ".asdf", "shims", "rex-pack"), "#!/bin/sh\nexit 1\n");
  const viaAsdf = installCli({ dir: binDir }, deps(`${dirname(asdfShim)}:${binDir}`));
  const asdfShadow = viaAsdf.warnings.find((w) => w.code === "shadowed_by_existing");
  assert.deepEqual(asdfShadow?.paths, [asdfShim]);
  assert.doesNotMatch(asdfShadow?.message ?? "", /mise reshim/);

  const viaNpm = installCli({ dir: binDir }, deps(`${notExe}:${npmBin}:${binDir}:/usr/bin`));
  assert.deepEqual(codes(viaNpm), ["shadowed_by_existing"]);
  assert.deepEqual(viaNpm.warnings[0]?.paths, [npmLauncher]);
  assert.match(viaNpm.warnings[0]?.message ?? "", /npm unlink -g rex-pack/);
  assert.ok(viaNpm.warnings[0]?.message.includes(`put ${binDir} earlier in PATH`));
  assert.doesNotMatch(viaNpm.warnings[0]?.message ?? "", /reshim/);

  const missing = installCli({ dir: binDir }, deps(`${npmBin}:/usr/bin`));
  assert.deepEqual(codes(missing), ["path_missing", "shadowed_by_existing"]);
  const behind = installCli({ dir: binDir }, deps(`${binDir}:${npmBin}:${dirname(shim)}`));
  assert.deepEqual(behind.warnings, []);
  const selfLink = join(root, "self-link");
  mkdirSync(selfLink);
  symlinkSync(join(binDir, "rex-pack"), join(selfLink, "rex-pack"));
  assert.deepEqual(installCli({ dir: binDir }, deps(`${selfLink}:${binDir}`)).warnings, []);
});

test("warnings: env without PATH never falls back to process.env.PATH", (t) => {
  const { root } = sandbox(t);
  const binDir = join(root, "bin");
  const cliPath = fixturePackage(root);
  const saved = process.env.PATH;
  process.env.PATH = `${binDir}:${saved ?? ""}`;
  try {
    const r = installCli({ dir: binDir, dryRun: true }, { env: {}, nodePath: NODE, cliPath });
    assert.deepEqual(codes(r), ["path_missing"]);
    const withPath = installCli({ dir: binDir, dryRun: true }, { env: { PATH: binDir }, nodePath: NODE, cliPath });
    assert.deepEqual(withPath.warnings, []);
  } finally {
    process.env.PATH = saved;
  }
  assert.deepEqual(
    inspectPath(binDir, join(binDir, "rex-pack"), "", root).map((w) => w.code),
    ["path_missing"],
  );
});

test("warnings: /var vs /private/var style aliases and relative PATH entries match binDir", (t) => {
  const raw = mkdtempSync(join(tmpdir(), "rex-pack-install-alias-"));
  t.after(() => rmSync(raw, { recursive: true, force: true }));
  const real = realpathSync(raw);
  const binDir = join(raw, "bin");
  const target = join(binDir, "rex-pack");
  assert.deepEqual(inspectPath(binDir, target, `${join(real, "bin")}:/usr/bin`, real), []);
  assert.deepEqual(inspectPath(join(real, "bin"), join(real, "bin", "rex-pack"), `${binDir}:/usr/bin`, real), []);
  assert.deepEqual(inspectPath(binDir, target, "bin:/usr/bin", raw), []);
  const empty = inspectPath(binDir, target, ":/usr/bin", binDir);
  assert.deepEqual(
    empty.map((w) => w.code),
    ["path_missing"],
  );
});

test("warnings: installing from a linked git worktree emits worktree_install naming both checkouts", (t) => {
  const { root } = sandbox(t);
  const gitEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const main = join(root, "main");
  const wt = join(root, "wt");
  mkdirSync(main);
  for (const args of [
    ["init", "-q", main],
    ["-C", main, "commit", "-q", "--allow-empty", "-m", "init"],
    ["-C", main, "worktree", "add", "-q", "-b", "feature", wt],
  ]) {
    const r = run("git", args, gitEnv);
    if (r.code !== 0) return t.skip(`git unavailable: ${r.stderr}`);
  }
  const cliIn = (checkout: string) => {
    mkdirSync(join(checkout, "dist"), { recursive: true });
    writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "rex-pack" }));
    writeFileSync(join(checkout, "dist", "cli.js"), "");
    return join(checkout, "dist", "cli.js");
  };
  const binDir = join(root, "bin");
  const deps = (cliPath: string): InstallCliDeps => ({ env: { PATH: binDir }, nodePath: NODE, cliPath });
  const fromWt = installCli({ dir: binDir }, deps(cliIn(wt)));
  assert.equal(fromWt.action, "created");
  assert.equal(fromWt.cliPath, join(wt, "dist", "cli.js"));
  assert.deepEqual(codes(fromWt), ["worktree_install"]);
  assert.deepEqual(fromWt.warnings[0]?.paths, [wt, main]);
  assert.ok(fromWt.warnings[0]?.message.includes(wt));
  assert.ok(fromWt.warnings[0]?.message.includes(main));
  const fromMain = installCli({ dir: binDir }, deps(cliIn(main)));
  assert.equal(fromMain.action, "updated");
  assert.deepEqual(fromMain.warnings, []);
});

test("entry points: npm script and rex-pack --help list install-cli", (t) => {
  const { root, env } = sandbox(t);
  assert.equal(PKG.scripts["install-cli"], "npm run build && node dist/cli.js install-cli");
  const help = run(NODE, [DIST_CLI, "--help"], env("/usr/bin:/bin"), root);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /rex-pack install-cli \[--dir DIR\] \[--force\] \[--dry-run\] \[--json\]/);
  for (const existing of ["rex-pack workers", "rex-pack update", "rex-pack mcp"]) {
    assert.ok(help.stdout.includes(existing), existing);
  }
  const sub = run(NODE, [DIST_CLI, "install-cli", "--help"], env("/usr/bin:/bin"), root);
  assert.equal(sub.code, 0, sub.stderr);
  assert.match(sub.stdout, /^rex-pack install-cli: /);
  const firstLine = readFileSync(DIST_CLI, "utf8").split("\n")[0];
  assert.equal(firstLine, "#!/usr/bin/env node");
});
