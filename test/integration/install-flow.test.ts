import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { renderLauncher, shellSingleQuote } from "../../src/install-cli.ts";
import { refreshService } from "../../src/mcp/refresh.ts";
import { installService } from "../../src/mcp/service.ts";
import { REPO, tempDir } from "../helpers/mcp-harness.ts";

const update = ["update", "--only", "rex-pack"];
const yes = [...update, "--yes"];

function fixture(t: TestContext, method: "git" | "npm" | "nested" = "git") {
  const home = mkdtempSync(join(realpathSync("/tmp"), "rxp-if-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const prefix = join(home, ".local");
  const bin = join(prefix, "bin");
  const root = join(
    home,
    method === "npm"
      ? ".local/lib/node_modules/rex-pack"
      : method === "nested"
        ? "project/node_modules/rex-pack"
        : "clean checkout",
  );
  const cli = join(root, "dist/cli.js");
  const launcher = join(bin, "rex-pack");
  const calls = join(home, "calls");
  const old = join(home, "deleted 'node", "node");
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: bin,
    GIT_DIR: "wrong",
    GIT_WORK_TREE: "wrong",
    npm_config_prefix: "wrong",
    REX_PACK_MCP_TOKEN: "secret",
  };
  mkdirSync(bin, { recursive: true });
  mkdirSync(root, { recursive: true });
  symlinkSync(process.execPath, join(bin, "node"));
  symlinkSync(join(REPO, "node_modules"), join(home, "node_modules"), "dir");
  for (const f of ["package.json", "tsconfig.json", "dist", "skills"])
    cpSync(join(REPO, f), join(root, f), { recursive: true });
  mkdirSync(join(root, "src"));
  if (method === "npm") symlinkSync(cli, launcher);
  else {
    const git = join(method === "git" ? root : join(home, "project"), ".git");
    mkdirSync(git);
    writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(launcher, renderLauncher(old, cli), { mode: 0o755 });
  }
  const mock = (name: string, script: string) =>
    writeFileSync(
      join(bin, name),
      `#!/bin/sh
echo "${name} $*" >> "$HOME/calls"
[ -z "$GIT_DIR$GIT_WORK_TREE$npm_config_prefix$REX_PACK_MCP_TOKEN" ] || exit 42
${script}
`,
      { mode: 0o755 },
    );
  mock(
    "npm",
    `case "$*" in
--version) echo 12 ;;
*"$FAIL"*) [ -z "$FAIL" ] || { echo secret >&2; exit 1; } ;;
esac
if [ "$*" = "--prefix $PWD run build" ]; then
  if [ -f "$HOME/new-template" ]; then /bin/cp "$HOME/new-template" dist/install-cli.js; fi
  if [ -f "$HOME/new-launcher" ]; then /bin/cp "$HOME/new-launcher" "$HOME/.local/bin/rex-pack"; fi
fi`,
  );
  mock(
    "git",
    `case "$*" in
"rev-parse --show-toplevel") pwd ;;
"symbolic-ref HEAD") echo refs/heads/main ;;
"rev-parse --symbolic-full-name @{upstream}") echo refs/remotes/origin/main ;;
"remote get-url --all origin") echo "\${ORIGIN:-https://github.com/boundsj/rex-pack.git}" ;;
status*) echo "$DIRTY" ;;
rev-list*) echo 0 ;;
fetch*|merge*) exit 0 ;;
*) exit 2 ;;
esac`,
  );
  const run = (args: string[], command = process.execPath) => {
    const result = spawnSync(command, command === process.execPath ? [cli, ...args] : args, {
      cwd: home,
      env,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stdout + result.stderr, /secret/);
    return result;
  };
  const log = () => (existsSync(calls) ? readFileSync(calls, "utf8") : "");
  return { home, root, bin, prefix, launcher, cli, old, env, log, run };
}

test("install-skill links both defaults once and leaves existing and dangling targets intact", (t) => {
  const { home, run, root } = fixture(t);
  const links = [".agents", ".claude"].map((dir) => join(home, dir, "skills/rex-pack"));
  assert.equal(run(["install-skill", "--dry-run"]).status, 0);
  assert.ok(!existsSync(dirname(links[0]!)));
  assert.equal(run(["install-skill"]).status, 0);
  for (const p of links) assert.equal(realpathSync(p), join(root, "skills/rex-pack"));
  assert.deepEqual(
    JSON.parse(run(["install-skill", "--json"]).stdout).links.map((v: { status: string }) => v.status),
    ["linked", "linked"],
  );
  for (const p of links) unlinkSync(p);
  symlinkSync("dangling", links[0]!);
  writeFileSync(links[1]!, "mine");
  assert.equal(run(["install-skill"]).status, 1);
  assert.equal(readlinkSync(links[0]!), "dangling");
  assert.equal(readFileSync(links[1]!, "utf8"), "mine");
});

test("only explicit standalone local updates may change the verified global npm prefix", (t) => {
  const { run, log, prefix, launcher, home } = fixture(t, "npm");
  for (const args of [
    update,
    [...yes, "--hosts", "remote"],
    [...yes, "--force"],
    [...yes, "--only", "codex"],
    ["update", "--only=codex,rex-pack", "--yes"],
  ])
    assert.equal(run(args).status, 2, args.join(" "));
  assert.equal(log(), "");
  const dry = run([...update, "--dry-run", "--json"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).method, "npm-global");
  assert.match(JSON.parse(dry.stdout).warning, /in place.*Let active workers finish/);
  assert.match(dry.stderr, /Let active workers finish/);
  assert.doesNotMatch(log(), /install/);
  const result = run([...yes, "--local"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Restart long-lived workers and MCP servers/);
  assert.ok(log().includes(`npm install -g --prefix ${prefix} --ignore-scripts rex-pack@latest`));
  const calls = log();
  unlinkSync(launcher);
  symlinkSync(join(home, "other"), launcher);
  assert.equal(run(yes).status, 1);
  assert.equal(log(), calls);
});

test("update through a missing pin rebuilds the clean checkout and repairs only its launcher and service", async (t) => {
  const { run, launcher, root, env, home, old, cli, log } = fixture(t);
  const service = await serviceFile(home, cli, old, process.platform);
  writeFileSync(join(root, "src/new.ts"), "");
  const report = JSON.parse(run(["doctor", "--json"]).stdout).install;
  assert.equal(report.method, "git");
  assert.equal(report.checks.filter((v: { status: string }) => v.status === "stale").length, 3);
  const dry = run([...update, "--dry-run"], launcher);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(readFileSync(launcher, "utf8"), renderLauncher(old, cli));
  assert.equal(readFileSync(service.servicePath, "utf8"), service.serviceFile);
  assert.doesNotMatch(log(), /fetch|merge|npm --prefix/);
  env.FAIL = "run build";
  const failed = run(yes, launcher);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Let active workers finish[\s\S]*npm run build failed/);
  assert.match(failed.stderr, /npm run build failed.*npm ci && npm run install-cli/);
  assert.equal(readFileSync(service.servicePath, "utf8"), service.serviceFile);
  delete env.FAIL;
  const result = run(yes, launcher);
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    log(),
    /git fetch.*\ngit merge-base --is-ancestor HEAD FETCH_HEAD\ngit merge --ff-only FETCH_HEAD\nnpm .* ci .*\nnpm .* run build/,
  );
  assert.equal(readFileSync(launcher, "utf8"), renderLauncher(process.execPath, cli));
  assert.ok(readFileSync(service.servicePath, "utf8").includes(process.execPath));
  assert.ok(!existsSync(service.tokenFile));
  assert.match(result.stdout, /rex-pack mcp service status/);
});

test("no mutation on nested, linked, dirty, wrong origin, replaced launcher or missing npm", (t) => {
  const nested = fixture(t, "nested");
  assert.equal(nested.run(yes).status, 1);
  assert.equal(nested.log(), "");
  const { env, bin, cli, launcher, run, log } = fixture(t);
  env.DIRTY = " M src/cli.ts";
  assert.match(run(yes).stderr, /local changes/);
  delete env.DIRTY;
  env.ORIGIN = "https://github.com/other/rex-pack";
  assert.match(run(yes).stderr, /Expected origin/);
  delete env.ORIGIN;
  unlinkSync(join(bin, "npm"));
  assert.match(run(yes).stderr, /npm is unavailable/);
  writeFileSync(launcher, renderLauncher(process.execPath, `${cli}.other`));
  assert.match(run(yes).stderr, /matching launcher/);
  unlinkSync(launcher);
  symlinkSync(cli, launcher);
  assert.match(run(yes).stderr, /development only/);
  assert.doesNotMatch(log(), /fetch|merge|npm --prefix/);
});

async function serviceFile(homeDir: string, cliPath: string, nodePath: string, platform: NodeJS.Platform) {
  const result = await installService(
    { dryRun: true, defaultDir: homeDir, path: "/custom", port: 8091 },
    {
      platform,
      homeDir,
      nodePath,
      cliPath,
      env: { PATH: "/tools & 100%/$keep", REX_PACK_CONFIG: join(homeDir, 'a "file"') },
      run: async () => ({ code: 1, stdout: "", stderr: "" }),
    },
  );
  mkdirSync(dirname(result.servicePath), { recursive: true });
  writeFileSync(result.servicePath, result.serviceFile);
  return result;
}

for (const platform of ["darwin", "linux"] as const)
  test(`${platform} service refresh preserves options and refuses customized, foreign, or symlinked files`, async (t) => {
    const homeDir = tempDir(t);
    const cliPath = join(homeDir, "dist/cli.js");
    const old = join(homeDir, "old", "node");
    const current = join(homeDir, "new", "node");
    const { serviceFile: text, servicePath: path } = await serviceFile(homeDir, cliPath, old, platform);
    const refresh = (cli = cliPath) => refreshService({}, current, true, { platform, homeDir, cliPath: cli });
    assert.equal(refresh("other").status, "conflict");
    assert.equal(readFileSync(path, "utf8"), text);
    const refreshed = refresh();
    assert.equal(refreshed.status, "refreshed");
    assert.match(
      refreshed.fix!,
      platform === "darwin"
        ? /launchctl bootout .* && launchctl bootstrap .*dev\.bounds\.rex-pack\.mcp\.plist/
        : /systemctl --user daemon-reload && systemctl --user restart rex-pack-mcp.service/,
    );
    assert.equal(readFileSync(path, "utf8"), text.replaceAll(dirname(old), dirname(current)));
    assert.equal(refresh().status, "current");
    writeFileSync(path, `${text}extra`);
    assert.equal(refresh().status, "conflict");
    assert.equal(readFileSync(path, "utf8"), `${text}extra`);
    unlinkSync(path);
    writeFileSync(join(homeDir, "other"), text);
    symlinkSync(join(homeDir, "other"), path);
    assert.equal(refresh().status, "conflict");
    assert.equal(readFileSync(path, "utf8"), text);
  });

test("Git updates use the rebuilt install-cli even with a current pin and a custom directory", (t) => {
  const { home, root, cli, launcher, env, run } = fixture(t);
  const custom = join(home, "custom bin");
  mkdirSync(custom);
  renameSync(launcher, join(custom, "rex-pack"));
  const original = renderLauncher(process.execPath, cli);
  writeFileSync(join(custom, "rex-pack"), original);
  env.PATH = `${custom}:${env.PATH}`;
  const next = readFileSync(join(root, "dist/install-cli.js"), "utf8").replace(
    "Safe to overwrite",
    "New template, safe to overwrite",
  );
  writeFileSync(join(home, "new-template"), next);
  const result = run([...yes, "--json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).launcher.status, "refreshed");
  assert.match(result.stderr, /Let active workers finish/);
  assert.equal(
    readFileSync(join(custom, "rex-pack"), "utf8"),
    original.replace("Safe to overwrite", "New template, safe to overwrite"),
  );
  assert.ok(!existsSync(launcher));
});

test("a launcher replaced during the build is preserved even if generated for this checkout", (t) => {
  const { home, cli, launcher, run } = fixture(t);
  const replacement = renderLauncher(join(home, "another", "node"), cli);
  writeFileSync(join(home, "new-launcher"), replacement);
  const result = run(yes);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Launcher changed/);
  assert.equal(readFileSync(launcher, "utf8"), replacement);
});

test("only the exact earlier major-version launcher is migrated", (t) => {
  const { cli, old, launcher, run, log } = fixture(t);
  const prior = readFileSync(join(REPO, "test/fixtures/launcher-node-major.sh"), "utf8")
    .replace("@NODE@", () => shellSingleQuote(old))
    .replace("@CLI@", () => shellSingleQuote(cli));
  writeFileSync(launcher, `${prior}# customized\n`);
  assert.equal(run(yes).status, 1);
  assert.equal(log(), "");
  writeFileSync(launcher, prior);
  const result = run(yes, launcher);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(launcher, "utf8"), renderLauncher(process.execPath, cli));
});

test("doctor treats a linked worktree as development without proposing global replacements", async (t) => {
  const { root, home, launcher, old, run } = fixture(t);
  const gitdir = join(home, "main/.git/worktrees/dev");
  mkdirSync(dirname(gitdir), { recursive: true });
  renameSync(join(root, ".git"), gitdir);
  writeFileSync(join(gitdir, "commondir"), "../..\n");
  writeFileSync(join(gitdir, "gitdir"), join(root, ".git"));
  writeFileSync(join(root, ".git"), `gitdir: ${gitdir}\n`);
  writeFileSync(launcher, renderLauncher(old, join(home, "main/dist/cli.js")));
  await serviceFile(home, join(home, "main/dist/cli.js"), old, process.platform);
  const result = run(["doctor", "--json"]);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).install.method, "git-worktree");
  assert.match(result.stdout, /development only/);
  assert.doesNotMatch(result.stdout, /install-cli|install-skill|service install|update --only/);
  assert.equal(run(yes).status, 1);
});
