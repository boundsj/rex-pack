import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Config } from "../src/config.ts";
import {
  type FrontMap, type FrontValue, listPlaybooks, parseFrontMatter, type PlaybookEntry, playbooksDir, removePlaybook,
} from "../src/playbooks.ts";

const git = (dir: string, ...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" }).trim();

/** A scratch folder under the real temp dir, with a `playbooks` folder inside. */
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-playbooks-")));
  const dir = join(root, "playbooks");
  mkdirSync(dir);
  return { root, dir };
}

function makeRepo(root: string, name: string): string {
  const repo = join(root, name);
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  return repo;
}

/** Set (or with undefined, delete) env variables until the test ends. */
function withEnv(t: TestContext, vars: Record<string, string | undefined>) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

const doc = (front: string, body = "Do the thing.\n") => `---\n${front}\n---\n${body}`;
const write = (dir: string, file: string, front: string) => writeFileSync(join(dir, file), doc(front));
const list = (dir: string, cwd: string, config: Config = {}) => listPlaybooks({ dir, cwd, config });
const byPath = (l: { playbooks: PlaybookEntry[] }, path: string) => {
  const found = l.playbooks.find((p) => p.path === path);
  assert.ok(found, `expected ${path} in the listing`);
  return found;
};
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

// 7
test("playbooksDir follows REX_PACK_CONFIG and XDG_CONFIG_HOME", (t) => {
  withEnv(t, { REX_PACK_CONFIG: "/x/config.json", XDG_CONFIG_HOME: undefined });
  assert.equal(playbooksDir(), "/x/playbooks");
  process.env.REX_PACK_CONFIG = "rel/config.json";
  assert.equal(playbooksDir(), resolve("rel/playbooks"));
  delete process.env.REX_PACK_CONFIG;
  process.env.XDG_CONFIG_HOME = "/xdg";
  assert.equal(playbooksDir(), "/xdg/rex-pack/playbooks");
});

// 8
test("a missing or empty folder lists nothing; odd files are skipped", () => {
  const { root, dir } = setup();
  const plain = join(root, "plain");
  mkdirSync(plain);
  assert.deepEqual(list(join(root, "nope"), plain), { dir: join(root, "nope"), repo: null, warnings: [], playbooks: [] });
  assert.deepEqual(list(dir, plain), { dir, repo: null, warnings: [], playbooks: [] });

  write(dir, "real.md", "description: real");
  writeFileSync(join(dir, "notes.txt"), "x");
  write(dir, ".hidden.md", "description: hidden");
  mkdirSync(join(dir, "sub.md"));
  mkdirSync(join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), join(dir, "folderlink.md"));
  execFileSync("mkfifo", [join(dir, "pipe.md")]);
  symlinkSync(join(root, "missing.md"), join(dir, "dangling.md"));
  const outside = join(root, "outside.md");
  writeFileSync(outside, doc("description: outside"));
  symlinkSync(outside, join(dir, "linked.md"));

  const l = list(dir, plain);
  assert.deepEqual(l.playbooks.map((p) => p.path), [join(dir, "linked.md"), join(dir, "real.md")]);
  assert.equal(l.playbooks[0]!.description, "outside");
  assert.equal(lstatSync(join(dir, "linked.md")).isSymbolicLink(), true);

  // A symlinked playbooks folder is read like any folder.
  const through = join(root, "through");
  symlinkSync(dir, through);
  const viaLink = list(through, plain);
  assert.deepEqual(viaLink.playbooks.map((p) => p.path), [join(through, "linked.md"), join(through, "real.md")]);
});

// 9
test("a valid global playbook", () => {
  const { root, dir } = setup();
  write(dir, "orchestrate.md", "description: Claude plans\nroles:\n  plan: { worker: claude, effort: high }");
  write(dir, "stem.md", "name: renamed\ndescription: Other");
  const l = list(dir, root);
  assert.deepEqual(l.playbooks.map((p) => p.name), ["orchestrate", "renamed"]);
  assert.deepEqual(l.playbooks[0], {
    name: "orchestrate",
    scope: "global",
    repo: null,
    here: true,
    description: "Claude plans",
    path: join(dir, "orchestrate.md"),
    roles: { plan: { worker: "claude", effort: "high" } },
    wins: true,
    shadowed_by: null,
    errors: [],
  });
  assert.equal(l.playbooks[1]!.path, join(dir, "stem.md"));
  assert.equal(l.playbooks[1]!.wins, true);
});

// 10
test("front matter field validation", () => {
  const { root, dir } = setup();
  write(dir, "nodesc.md", "name: nodesc");
  write(dir, "extra.md", "description: d\nfoo: bar");
  write(dir, "badname.md", "description: d\nname: Bad Name");
  write(dir, "Bad Stem.md", "description: d");
  write(dir, "emptyroles.md", "description: d\nroles:");
  write(dir, "noroles.md", "description: d");
  write(dir, "roles.md", "description: d\nroles:\n  plan: { worker: claude, effrt: high }\n  review: { worker: codex }");
  const l = list(dir, root);
  const get = (file: string) => byPath(l, join(dir, file));
  assert.deepEqual(get("nodesc.md").errors, ["description: is required"]);
  assert.deepEqual(get("extra.md").errors, ['front matter: Unrecognized key: "foo"']);
  assert.deepEqual(get("badname.md").errors, ["name: use lowercase letters, digits, - and _"]);
  assert.equal(get("badname.md").name, "badname");
  assert.deepEqual(get("Bad Stem.md").errors, [
    `file name "Bad Stem" isn't a valid playbook name; rename the file or set name:`,
  ]);
  assert.deepEqual(get("emptyroles.md").errors, ["roles: Invalid input: expected record, received null"]);
  assert.deepEqual(get("noroles.md").errors, []);
  assert.deepEqual(get("roles.md").errors, ['roles.plan: Unrecognized key: "effrt"']);
  assert.deepEqual(get("roles.md").roles, { review: { worker: "codex" } });
});

// 11
test("role worker validation reuses the launch resolver", () => {
  const { root, dir } = setup();
  const config: Config = { workers: { "opus-x": { use: "claude", model: "m" } } };
  write(dir, "roles.md", [
    "description: d",
    "roles:",
    "  unknown: { worker: nope }",
    "  agyeffort: { worker: agy, effort: high }",
    "  claudespeed: { worker: claude, speed: priority }",
    "  agyspeed: { worker: agy, speed: fast }",
    "  codexok: { worker: codex, model: gpt-x, effort: high, speed: priority }",
    "  saved: { worker: opus-x, effort: low }",
    "  mixed: { worker: Claude, effort: high }",
  ].join("\n"));
  const e = byPath(list(dir, root, config), join(dir, "roles.md"));
  const errorFor = (role: string) => e.errors.filter((x) => x.startsWith(`roles.${role}:`));
  assert.match(errorFor("unknown")[0] ?? "", /^roles\.unknown: unknown worker "nope"/);
  assert.match(errorFor("agyeffort")[0] ?? "", /^roles\.agyeffort: .*doesn't know how .* selects effort/);
  assert.match(errorFor("claudespeed")[0] ?? "", /^roles\.claudespeed: .*Claude speed must be fast/);
  assert.match(errorFor("agyspeed")[0] ?? "", /^roles\.agyspeed: .*doesn't know how .* selects speed/);
  assert.deepEqual(errorFor("codexok"), []);
  assert.deepEqual(errorFor("saved"), []);
  assert.deepEqual(errorFor("mixed"), []);
  assert.equal(e.errors.length, 4);
  // Every role stays listed, errors or not.
  assert.deepEqual(Object.keys(e.roles).sort(), ["agyeffort", "agyspeed", "claudespeed", "codexok", "mixed", "saved", "unknown"]);
  assert.deepEqual(e.roles.codexok, { worker: "codex", model: "gpt-x", effort: "high", speed: "priority" });
});

test("field-level role errors keep the role with its raw values; unreadable roles are left out", () => {
  const { root, dir } = setup();
  write(dir, "roles.md", [
    "description: d",
    "roles:",
    '  plan: { worker: claude, speed: "" }',
    "  build:",
    "    worker: claude",
    "    effort:",
    "  notmap: claude",
    "  noworker: { model: m }",
    "  extra: { worker: claude, nope: x }",
    "  swapped: { worker: nope, speed: \"\" }",
    "  emptyworker: { worker: \"\", model: old }",
  ].join("\n"));
  const e = byPath(list(dir, root), join(dir, "roles.md"));
  assert.deepEqual(e.roles.plan, { worker: "claude", speed: "" });
  assert.deepEqual(e.roles.build, { worker: "claude", effort: null });
  assert.deepEqual(Object.keys(e.roles).sort(), ["build", "emptyworker", "plan", "swapped"]);
  // A present but empty worker stays listed with its error, so a request can replace it.
  assert.deepEqual(e.roles.emptyworker, { worker: "", model: "old" });
  assert.equal(e.errors.filter((x) => x.startsWith("roles.emptyworker")).length, 1);
  assert.match(e.errors.find((x) => x.startsWith("roles.emptyworker.worker: ")) ?? "", /^roles\.emptyworker\.worker: /);
  const has = (prefix: string) => e.errors.filter((x) => x.startsWith(prefix));
  assert.equal(has("roles.plan.speed: ").length, 1);
  assert.equal(has("roles.plan:").length, 0, "the invalid field is not also reported by the worker check");
  assert.equal(has("roles.build.effort: ").length, 1);
  assert.equal(has("roles.notmap: ").length, 1);
  assert.equal(has("roles.noworker.worker: ").length, 1);
  assert.deepEqual(has("roles.extra: "), ['roles.extra: Unrecognized key: "nope"']);
  // A bad worker is still reported beside a bad field.
  assert.equal(has("roles.swapped.speed: ").length, 1);
  assert.match(has("roles.swapped:")[0] ?? "", /unknown worker "nope"/);
  assert.equal(e.wins, true, "field errors don't stop the playbook claiming its name");
});

// 12
test("an unparseable file is unscoped and listed everywhere", () => {
  const { root, dir } = setup();
  const repo = makeRepo(root, "repo");
  writeFileSync(join(dir, "broken.md"), "no front matter here\n");
  writeFileSync(join(dir, "bad-line.md"), "---\ndescription: d\nkey:value\n---\n");
  for (const cwd of [repo, root]) {
    const l = list(dir, cwd);
    const broken = byPath(l, join(dir, "broken.md"));
    assert.equal(broken.scope, null);
    assert.equal(broken.name, "broken");
    assert.equal(broken.wins, false);
    assert.deepEqual(broken.errors, ["missing front matter: start the file with a line of three dashes (---)"]);
    const bad = byPath(l, join(dir, "bad-line.md"));
    assert.equal(bad.scope, null);
    assert.deepEqual(bad.errors, ['line 3: expected "key: value"']);
  }
});

// 13
test("repo: matches the main checkout from its folders and linked worktrees only", (t) => {
  const { root, dir } = setup();
  const repo = makeRepo(root, "repo");
  mkdirSync(join(repo, "sub"));
  const wtOutside = join(root, "wt-outside");
  git(repo, "worktree", "add", "-q", wtOutside, "-b", "wt1");
  const wtInside = join(repo, ".worktrees", "wt2");
  git(repo, "worktree", "add", "-q", wtInside, "-b", "wt2");
  const clone = join(root, "clone");
  execFileSync("git", ["clone", "-q", repo, clone]);
  const plain = join(root, "plain");
  mkdirSync(plain);
  write(dir, "proj.md", `name: x\ndescription: d\nrepo: ${repo}`);
  const file = join(dir, "proj.md");

  for (const cwd of [repo, join(repo, "sub"), wtOutside, wtInside, join(wtInside)]) {
    const l = list(dir, cwd);
    assert.equal(l.repo, repo, `repo from ${cwd}`);
    const e = byPath(l, file);
    assert.equal(e.scope, "project");
    assert.equal(e.repo, repo);
    assert.equal(e.here, true);
    assert.equal(e.wins, true);
    assert.deepEqual(e.errors, []);
  }
  for (const cwd of [clone, plain]) {
    const l = list(dir, cwd);
    const e = byPath(l, file);
    assert.equal(e.scope, "project", `listed from ${cwd}`);
    assert.equal(e.repo, repo);
    assert.equal(e.here, false);
    assert.equal(e.wins, false);
    assert.equal(e.shadowed_by, null);
    assert.deepEqual(e.errors, []);
    assert.deepEqual(l.warnings, []);
  }
  assert.equal(list(dir, clone).repo, join(clone));

  // ~ expands with HOME.
  withEnv(t, { HOME: root });
  write(dir, "home.md", "name: home\ndescription: d\nrepo: ~/repo");
  write(dir, "homebare.md", "name: homebare\ndescription: d\nrepo: ~");
  const home = list(dir, join(repo, "sub"));
  assert.equal(byPath(home, join(dir, "home.md")).scope, "project");
  const homebare = byPath(home, join(dir, "homebare.md"));
  assert.equal(homebare.here, false, "HOME is not this repository");
  assert.equal(homebare.repo, root);
  assert.equal(homebare.wins, false);

  // Symlinks on either side.
  const repoLink = join(root, "repolink");
  symlinkSync(repo, repoLink);
  const cwdLink = join(root, "cwdlink");
  symlinkSync(join(repo, "sub"), cwdLink);
  write(dir, "linkrepo.md", `name: linkrepo\ndescription: d\nrepo: ${repoLink}`);
  const viaLink = list(dir, cwdLink);
  assert.equal(viaLink.repo, repo);
  assert.equal(byPath(viaLink, join(dir, "linkrepo.md")).wins, true);
  assert.deepEqual(byPath(viaLink, join(dir, "linkrepo.md")).errors, []);

  // Wrong-case path matches on a case-insensitive disk.
  if (existsSync(join(root, "REPO"))) {
    write(dir, "case.md", `name: casey\ndescription: d\nrepo: ${join(root, "REPO")}`);
    assert.deepEqual(byPath(list(dir, repo), join(dir, "case.md")).errors, []);
  } else t.diagnostic("case-sensitive temp disk: wrong-case check skipped");

  // Git location variables don't change the answer.
  const other = makeRepo(root, "other");
  const expected = list(dir, join(repo, "sub"));
  withEnv(t, { GIT_DIR: join(other, ".git"), GIT_CEILING_DIRECTORIES: repo });
  assert.deepEqual(list(dir, join(repo, "sub")), expected);
});

// 14
test("near misses are listed with an error and claim nothing", () => {
  const { root, dir } = setup();
  const repo = makeRepo(root, "repo");
  mkdirSync(join(repo, "sub"));
  const wt = join(root, "wt");
  git(repo, "worktree", "add", "-q", wt, "-b", "wt1");
  write(dir, "x.md", "description: global x");
  write(dir, "wt.md", `name: x\ndescription: d\nrepo: ${wt}`);
  write(dir, "subfolder.md", `name: x\ndescription: d\nrepo: ${join(repo, "sub")}`);
  write(dir, "gitdir.md", `name: x\ndescription: d\nrepo: ${join(repo, ".git")}`);
  write(dir, "rel.md", "name: x\ndescription: d\nrepo: rel/path");

  for (const cwd of [repo, root]) {
    const l = list(dir, cwd);
    const rel = byPath(l, join(dir, "rel.md"));
    assert.equal(rel.scope, null, "a relative repo: is listed everywhere");
    assert.deepEqual(rel.errors, ['repo: must be an absolute path or start with ~/ (got "rel/path")']);
  }
  const l = list(dir, repo);
  for (const file of ["wt.md", "subfolder.md", "gitdir.md"]) {
    const e = byPath(l, join(dir, file));
    assert.equal(e.scope, "project");
    assert.equal(e.wins, false);
    assert.equal(e.shadowed_by, null);
    assert.equal(e.errors.length, 1);
    assert.match(e.errors[0]!, /^repo: .* is inside this repository; set it to its main checkout, /);
    assert.ok(e.errors[0]!.endsWith(`, ${repo}`));
  }
  const global = byPath(l, join(dir, "x.md"));
  assert.equal(global.wins, true, "a near miss doesn't shadow the global");
  assert.equal(global.shadowed_by, null);
  assert.deepEqual(global.errors, []);
  // Near misses aren't a name for remove to find.
  assert.throws(() => removePlaybook({ dir, cwd: repo, config: {}, name: "wt", global: false }), /no playbook named "wt" here/);
});

// 15
test("lookup failures and cost", (t) => {
  const { root, dir } = setup();
  const repo = makeRepo(root, "repo");
  const repoB = makeRepo(root, "repoB");
  mkdirSync(join(repo, "sub"));
  const plain = join(root, "plain");
  mkdirSync(plain);

  // Missing repo path: listed but not here, no warning. Non-repo cwd: repo null, no warning.
  write(dir, "gone.md", `name: gone\ndescription: d\nrepo: ${join(root, "nope")}`);
  write(dir, "g.md", "description: d");
  let l = list(dir, repo);
  assert.deepEqual(l.playbooks.map((p) => [p.name, p.here]), [["g", true], ["gone", false]]);
  assert.equal(byPath(l, join(dir, "gone.md")).repo, join(root, "nope"));
  assert.deepEqual(l.warnings, []);
  l = list(dir, plain);
  assert.equal(l.repo, null);
  assert.deepEqual(l.warnings, []);

  // A git that always fails.
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  write(dir, "proj.md", `name: proj\ndescription: d\nrepo: ${repo}`);
  const realPath = process.env.PATH;
  withEnv(t, { PATH: bin });
  l = list(dir, join(repo, "sub"));
  assert.equal(l.repo, null);
  assert.equal(l.warnings.length, 1);
  assert.match(l.warnings[0]!, /couldn't tell which repository .* is in \(.*\), so no project playbook applies here/);
  assert.deepEqual(l.playbooks.map((p) => [p.name, p.here]), [["g", true], ["gone", false], ["proj", false]]);
  assert.throws(
    () => removePlaybook({ dir, cwd: join(repo, "sub"), config: {}, name: "g", global: false }),
    /can't tell which playbook wins here/,
  );
  assert.ok(existsSync(join(dir, "g.md")));
  const removed = removePlaybook({ dir, cwd: join(repo, "sub"), config: {}, name: "g", global: true });
  assert.deepEqual(removed, { removed: { name: "g", scope: "global", path: join(dir, "g.md") } });
  assert.equal(existsSync(join(dir, "g.md")), false);

  // Counting git calls: cwd, plus one per distinct repo: path.
  const log = join(root, "git.log");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8", env: { ...process.env, PATH: realPath } }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho call >> '${log}'\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  write(dir, "second.md", `name: second\ndescription: d\nrepo: ${repo}`);
  write(dir, "other.md", `name: other\ndescription: d\nrepo: ${repoB}`);
  l = list(dir, join(repo, "sub"));
  assert.deepEqual(l.warnings, []);
  assert.deepEqual(l.playbooks.map((p) => [p.name, p.here]), [["gone", false], ["other", false], ["proj", true], ["second", true]]);
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 3);
});

test("a git failure that isn't 'not a repository' is a warning and blocks unqualified removal", () => {
  const { root, dir } = setup();
  const repo = makeRepo(root, "repo");
  write(dir, "default.md", "description: global");
  write(dir, "proj.md", `name: default\ndescription: project\nrepo: ${repo}`);
  assert.equal(list(dir, repo).playbooks.find((p) => p.scope === "project")?.wins, true);
  // Real git exits 128 with "bad config line" here, not "not a git repository".
  writeFileSync(join(repo, ".git", "config"), "[core\n");
  const l = list(dir, repo);
  assert.equal(l.repo, null);
  assert.equal(l.warnings.length, 1);
  assert.match(l.warnings[0]!, /couldn't tell which repository .* is in \(.*bad config/);
  assert.throws(
    () => removePlaybook({ dir, cwd: repo, config: {}, name: "default", global: false }),
    /can't tell which playbook wins here/,
  );
  assert.ok(existsSync(join(dir, "default.md")));
});

test("only git's exact 'not a repository' diagnostic counts as no repository", () => {
  const { root, dir } = setup();
  write(dir, "default.md", "description: global");
  // A broken include whose file name contains the phrase: still a failed lookup.
  const repo = makeRepo(root, "repo");
  const bad = join(root, "not a git repository.conf");
  writeFileSync(bad, "[core\n");
  writeFileSync(join(repo, ".git", "config"), `[include]\n\tpath = ${bad}\n`, { flag: "a" });
  // A .git file that points nowhere: git says "not a git repository: (null)".
  const dangling = join(root, "dangling");
  mkdirSync(dangling);
  writeFileSync(join(dangling, ".git"), "gitdir: /nonexistent-rex-pack-test\n");
  for (const cwd of [repo, dangling]) {
    const l = list(dir, cwd);
    assert.equal(l.warnings.length, 1, cwd);
    assert.throws(
      () => removePlaybook({ dir, cwd, config: {}, name: "default", global: false }),
      /can't tell which playbook wins here/,
    );
  }
  assert.ok(existsSync(join(dir, "default.md")));
  // A plain folder outside any repository is still just "no repository".
  const plain = join(root, "plain");
  mkdirSync(plain);
  assert.deepEqual(list(dir, plain).warnings, []);
});

test("a cwd or repo: path that can't be resolved is a warning, not a throw", (t) => {
  const { root, dir } = setup();
  const repo = makeRepo(root, "repo");
  write(dir, "g.md", "description: d");
  const l = list(dir, join(root, "missing-cwd"));
  assert.equal(l.repo, null);
  assert.equal(l.warnings.length, 1);
  assert.match(l.warnings[0]!, /couldn't tell which repository .*missing-cwd is in/);
  assert.deepEqual(l.playbooks.map((p) => p.name), ["g"]);

  if (isRoot) return t.diagnostic("running as root: permission check skipped");
  const locked = join(root, "locked");
  mkdirSync(join(locked, "inner"), { recursive: true });
  chmodSync(locked, 0o000);
  t.after(() => chmodSync(locked, 0o755));
  write(dir, "blocked.md", `name: blocked\ndescription: d\nrepo: ${join(locked, "inner")}`);
  const r = list(dir, repo);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0]!, /^couldn't check repo: .*inner in .*blocked\.md \(.*\), so it doesn't apply here$/);
  assert.deepEqual(r.playbooks.map((p) => [p.name, p.here, p.wins]), [["blocked", false, false], ["g", true, true]]);
  assert.throws(() => removePlaybook({ dir, cwd: repo, config: {}, name: "g", global: false }), /can't tell which playbook wins here/);
});

// 16
test("precedence and duplicates", () => {
  const { root, dir } = setup();
  const repo = makeRepo(root, "repo");
  const plain = join(root, "plain");
  mkdirSync(plain);

  // Project beats global of the same name, in the repo only.
  write(dir, "orchestrate.md", "description: global");
  write(dir, "proj--orchestrate.md", `name: orchestrate\ndescription: project\nrepo: ${repo}`);
  let l = list(dir, repo);
  assert.equal(l.playbooks.length, 2);
  const project = byPath(l, join(dir, "proj--orchestrate.md"));
  const global = byPath(l, join(dir, "orchestrate.md"));
  assert.equal(project.wins, true);
  assert.equal(project.shadowed_by, null);
  assert.equal(global.wins, false);
  assert.equal(global.shadowed_by, project.path);
  l = list(dir, plain);
  assert.deepEqual(l.playbooks.map((p) => [p.path, p.here, p.wins, p.shadowed_by]), [
    [join(dir, "proj--orchestrate.md"), false, false, null],
    [join(dir, "orchestrate.md"), true, true, null],
  ]);
  // Another repository's playbook is listed, but remove can't reach it from here.
  write(dir, "proj--only.md", `name: only\ndescription: project\nrepo: ${repo}`);
  assert.throws(
    () => removePlaybook({ dir, cwd: plain, config: {}, name: "only", global: false }),
    (e: Error) => e.message === 'no playbook named "only" here (see rex-pack playbooks)',
  );
  assert.ok(existsSync(join(dir, "proj--only.md")));
  rmSync(join(dir, "proj--only.md"));

  // Two globals named x: both get the error, none wins.
  const dup = (name: string, ...paths: string[]) =>
    `another ${name} playbook here is also named "x": ${paths.join(", ")}`;
  const a = setup();
  write(a.dir, "x.md", "description: a");
  write(a.dir, "x2.md", "name: x\ndescription: b");
  l = list(a.dir, plain);
  assert.deepEqual(l.playbooks.map((p) => [p.wins, p.shadowed_by]), [[false, null], [false, null]]);
  assert.deepEqual(byPath(l, join(a.dir, "x.md")).errors, [dup("global", join(a.dir, "x2.md"))]);
  assert.deepEqual(byPath(l, join(a.dir, "x2.md")).errors, [dup("global", join(a.dir, "x.md"))]);

  // Project x plus two globals x: the project wins; both globals have the error and are shadowed.
  const b = setup();
  write(b.dir, "x.md", "description: a");
  write(b.dir, "x2.md", "name: x\ndescription: b");
  write(b.dir, "p.md", `name: x\ndescription: p\nrepo: ${repo}`);
  l = list(b.dir, repo);
  const p = byPath(l, join(b.dir, "p.md"));
  assert.equal(p.wins, true);
  assert.deepEqual(p.errors, []);
  for (const f of ["x.md", "x2.md"]) {
    const g = byPath(l, join(b.dir, f));
    assert.equal(g.wins, false);
    assert.equal(g.shadowed_by, p.path);
    assert.equal(g.errors.length, 1);
    assert.match(g.errors[0]!, /^another global playbook here is also named "x": /);
  }

  // Two projects x plus a global x: none wins, nobody is shadowed.
  const c = setup();
  write(c.dir, "g.md", "name: x\ndescription: g");
  write(c.dir, "p1.md", `name: x\ndescription: p1\nrepo: ${repo}`);
  write(c.dir, "p2.md", `name: x\ndescription: p2\nrepo: ${repo}`);
  l = list(c.dir, repo);
  assert.deepEqual(l.playbooks.map((e) => [e.wins, e.shadowed_by]), [[false, null], [false, null], [false, null]]);
  assert.deepEqual(byPath(l, join(c.dir, "p1.md")).errors, [dup("project", join(c.dir, "p2.md"))]);
  assert.deepEqual(byPath(l, join(c.dir, "g.md")).errors, []);

  // Two global default files: none wins.
  const d = setup();
  write(d.dir, "default.md", "description: a");
  write(d.dir, "default-2.md", "name: default\ndescription: b");
  l = list(d.dir, plain);
  assert.equal(l.playbooks.some((e) => e.wins), false);
});

test("an entry without a valid name never claims one", () => {
  const { root, dir } = setup();
  write(dir, "orchestrate.md", "description: good");
  write(dir, "Plan B.md", "description: invalid stem");
  write(dir, "odd.md", "name: Orchestrate\ndescription: capital name");
  write(dir, "nullname.md", "name:\ndescription: no name value");
  const l = list(dir, root);
  const good = byPath(l, join(dir, "orchestrate.md"));
  assert.equal(good.wins, true);
  assert.deepEqual(good.errors, []);
  for (const f of ["Plan B.md", "odd.md", "nullname.md"]) {
    const e = byPath(l, join(dir, f));
    assert.equal(e.wins, false);
    assert.equal(e.shadowed_by, null);
    assert.ok(e.errors.length > 0, f);
  }
  assert.throws(
    () => removePlaybook({ dir, cwd: root, config: {}, name: "Orchestrate", global: false }),
    /no playbook named "Orchestrate" here/,
  );
});

// 17
test("a project playbook with an unknown worker still wins over a global", () => {
  const { root, dir } = setup();
  const repo = makeRepo(root, "repo");
  write(dir, "x.md", "description: global");
  write(dir, "p.md", `name: x\ndescription: p\nrepo: ${repo}\nroles:\n  plan: { worker: nope }`);
  const l = list(dir, repo);
  const p = byPath(l, join(dir, "p.md"));
  assert.equal(p.wins, true);
  assert.equal(p.errors.length, 1);
  assert.match(p.errors[0]!, /^roles\.plan: unknown worker "nope"/);
  const g = byPath(l, join(dir, "x.md"));
  assert.equal(g.wins, false);
  assert.equal(g.shadowed_by, p.path);
});

// 18
test("output is sorted by name, scope, then path", () => {
  const { root, dir } = setup();
  const repo = makeRepo(root, "repo");
  write(dir, "b.md", "description: d");
  write(dir, "a-global.md", "name: a\ndescription: d");
  write(dir, "a-project.md", `name: a\ndescription: d\nrepo: ${repo}`);
  write(dir, "a-broken.md", "name: a\ndescription: d\nrepo: relative");
  writeFileSync(join(dir, "a-unreadable.md"), "nothing\n");
  write(dir, "c1.md", "name: c\ndescription: d");
  write(dir, "c0.md", "name: c\ndescription: d");
  const l = list(dir, repo);
  assert.deepEqual(l.playbooks.map((p) => `${p.name}:${p.scope}:${p.path.slice(dir.length + 1)}`), [
    "a:project:a-project.md",
    "a:global:a-global.md",
    "a:null:a-broken.md",
    "a-unreadable:null:a-unreadable.md",
    "b:global:b.md",
    "c:global:c0.md",
    "c:global:c1.md",
  ]);
});

// 19
test("removePlaybook", (t) => {
  const { root, dir } = setup();
  const repo = makeRepo(root, "repo");
  write(dir, "x.md", "description: global");
  write(dir, "p.md", `name: x\ndescription: p\nrepo: ${repo}`);
  write(dir, "y.md", "description: y");
  const base = { dir, cwd: repo, config: {} };

  // The winner goes; the result has only name, scope, and path.
  assert.deepEqual(removePlaybook({ ...base, name: "x", global: false }), {
    removed: { name: "x", scope: "project", path: join(dir, "p.md") },
  });
  assert.equal(existsSync(join(dir, "p.md")), false);
  assert.equal(existsSync(join(dir, "x.md")), true);

  // --global removes the shadowed global and leaves the project file.
  write(dir, "p.md", `name: x\ndescription: p\nrepo: ${repo}`);
  assert.deepEqual(removePlaybook({ ...base, name: "x", global: true }), {
    removed: { name: "x", scope: "global", path: join(dir, "x.md") },
  });
  assert.equal(existsSync(join(dir, "p.md")), true);

  // Not found, and --global with no global.
  assert.throws(() => removePlaybook({ ...base, name: "zzz", global: false }), /^Error: no playbook named "zzz" here \(see rex-pack playbooks\)$/);
  assert.throws(() => removePlaybook({ ...base, name: "x", global: true }), /^Error: no global playbook named "x"$/);

  // Ambiguous pools.
  write(dir, "p2.md", `name: x\ndescription: p2\nrepo: ${repo}`);
  assert.throws(
    () => removePlaybook({ ...base, name: "x", global: false }),
    new RegExp(`more than one project playbook is named "x": ${join(dir, "p.md")}, ${join(dir, "p2.md")}; delete the file you mean`),
  );
  write(dir, "g1.md", "name: g\ndescription: 1");
  write(dir, "g2.md", "name: g\ndescription: 2");
  assert.throws(() => removePlaybook({ ...base, name: "g", global: true }), /more than one global playbook is named "g": .*g1\.md, .*g2\.md; delete the file you mean/);
  assert.throws(() => removePlaybook({ ...base, name: "g", global: false }), /more than one global playbook is named "g"/);

  // A name only an unparseable file has.
  writeFileSync(join(dir, "broken.md"), "nope\n");
  assert.throws(
    () => removePlaybook({ ...base, name: "broken", global: false }),
    new RegExp(`no playbook named "broken" here \\(see rex-pack playbooks\\); ${join(dir, "broken.md")} has front matter errors, so fix or delete that file`),
  );

  // A symlinked playbook removes only the link.
  const target = join(root, "target.md");
  writeFileSync(target, doc("description: linked"));
  symlinkSync(target, join(dir, "link.md"));
  const out = removePlaybook({ ...base, name: "link", global: false });
  assert.equal(out.removed.path, join(dir, "link.md"));
  assert.equal(existsSync(join(dir, "link.md")), false);
  assert.equal(existsSync(target), true);

  // A folder that can't be changed: the error surfaces and the file stays.
  if (isRoot) return t.diagnostic("running as root: read-only folder check skipped");
  chmodSync(dir, 0o555);
  t.after(() => chmodSync(dir, 0o755));
  assert.throws(() => removePlaybook({ ...base, name: "y", global: false }), /EACCES|EPERM/);
  assert.equal(existsSync(join(dir, "y.md")), true);
});

/** Expected values as null-prototype maps, since deepStrictEqual compares prototypes. */
function m(value: { [key: string]: unknown }): FrontMap {
  const out = Object.create(null) as FrontMap;
  for (const [k, v] of Object.entries(value)) {
    out[k] = v !== null && typeof v === "object" ? m(v as { [key: string]: unknown }) : (v as FrontValue);
  }
  return out;
}

/** Parse the front matter of `---\n${lines}\n---\n`. */
const fm = (lines: string) => parseFrontMatter(`---\n${lines}\n---\n`);

function everyMapHasNullPrototype(value: FrontValue): boolean {
  if (value === null || typeof value === "string") return true;
  return Object.getPrototypeOf(value) === null && Object.values(value).every(everyMapHasNullPrototype);
}

const PLAYBOOK = `---
description: Claude plans and builds, Codex reviews
roles:
  plan:      { worker: claude, effort: xhigh }
  implement: { worker: claude, effort: high }
  review:    { worker: codex, effort: xhigh }
---
- Plan the change.
- Implement bounded tasks from the plan.
`;

test("front matter: parses the skill example with aligned inline maps", () => {
  assert.deepEqual(
    parseFrontMatter(PLAYBOOK),
    m({
      description: "Claude plans and builds, Codex reviews",
      roles: {
        plan: { worker: "claude", effort: "xhigh" },
        implement: { worker: "claude", effort: "high" },
        review: { worker: "codex", effort: "xhigh" },
      },
    }),
  );
});

test("front matter: block form equals inline form", () => {
  const block = fm("roles:\n  plan:\n    worker: claude\n    effort: xhigh\n  review:\n    worker: codex");
  const inline = fm("roles:\n  plan: { worker: claude, effort: xhigh }\n  review: { worker: codex }");
  assert.deepEqual(block, inline);
  assert.deepEqual(block, m({ roles: { plan: { worker: "claude", effort: "xhigh" }, review: { worker: "codex" } } }));
});

test("front matter values: quotes, comments, empty maps, null, and quoted inline content", () => {
  const data = fm(
    [
      `a: "say \\"hi\\" \\\\ and: more"`,
      `b: 'it''s: fine'`,
      `c: "has # inside"`,
      `d: 'also # inside'`,
      `e: a#b`,
      `f: a #b`,
      `g: "q" # comment`,
      `h: 'q' # comment`,
      `i: { x: y } # comment`,
      `j: {}`,
      `k:`,
      `l: # just a comment`,
      `m: { a: "x, y", b: "{z}", c: 'p: q' }`,
      `n: -1`,
      `o: "tab\\there"`,
    ].join("\n"),
  );
  assert.deepEqual(
    data,
    m({
      a: 'say "hi" \\ and: more',
      b: "it's: fine",
      c: "has # inside",
      d: "also # inside",
      e: "a#b",
      f: "a",
      g: "q",
      h: "q",
      i: { x: "y" },
      j: {},
      k: null,
      l: null,
      m: { a: "x, y", b: "{z}", c: "p: q" },
      n: "-1",
      o: "tab\there",
    }),
  );
});

test("front matter: plain scalars stay strings, keys and values", () => {
  const data = fm("true: 3\n3: true\nnull: ~\nx: null\ny: ~\nz: false\nw: { true: 1, 2: null }");
  assert.deepEqual(
    data,
    m({ true: "3", 3: "true", null: "~", x: "null", y: "~", z: "false", w: { true: "1", 2: "null" } }),
  );
});

test("front matter: CRLF and a leading BOM parse like LF, and every map has a null prototype", () => {
  const lf = parseFrontMatter(PLAYBOOK);
  const crlf = parseFrontMatter(PLAYBOOK.replace(/\n/g, "\r\n"));
  const bom = parseFrontMatter(`\uFEFF${PLAYBOOK}`);
  const both = parseFrontMatter(`\uFEFF${PLAYBOOK.replace(/\n/g, "\r\n")}`);
  for (const other of [crlf, bom, both]) assert.deepEqual(other, lf);
  assert.ok(everyMapHasNullPrototype(lf));
  assert.equal(Object.getPrototypeOf(parseFrontMatter("---\n---\n")), null);
  assert.ok(everyMapHasNullPrototype(fm("a:\n  b: {}\n  c:\n    d: x\ne: {}")));
});

const quote = (v: string) => `line 2: quote this value, or fix its quotes: ${v}`;
const INLINE = 'line 2: expected "{ key: value, ... }" on one line';
const frontErrors: Array<[name: string, text: string, message: string]> = [
  ["missing ---", "description: x\n", "missing front matter: start the file with a line of three dashes (---)"],
  ["empty file", "", "missing front matter: start the file with a line of three dashes (---)"],
  ["no closing ---", "---\na: b\n", "front matter has no closing --- line"],
  ["no colon", "---\nkey\n---\n", 'line 2: expected "key: value"'],
  ["key:value", "---\nkey:value\n---\n", 'line 2: expected "key: value"'],
  ["list item", "---\n- item\n---\n", 'line 2: expected "key: value"'],
  ["duplicate key", "---\na: b\nc: d\na: e\n---\n", 'line 4: "a" is set twice'],
  ["duplicate nested key", "---\nr:\n  a: b\n  a: c\n---\n", 'line 4: "a" is set twice'],
  ["misaligned indent", "---\nr:\n    a: b\n  c: d\n---\n", "line 4: indentation doesn't line up with the lines above"],
  ["unexpected indent", "---\na: b\n  c: d\n---\n", "line 3: indentation doesn't line up with the lines above"],
  ["symbol first", "---\na: &x\n---\n", quote("&x")],
  ["unquoted a: b", "---\nk: a: b\n---\n", quote("a: b")],
  ["value ends with colon", "---\nk: abc:\n---\n", quote("abc:")],
  ["unclosed quote", '---\nk: "abc\n---\n', quote('"abc')],
  ["bad escape", '---\nk: "\\q"\n---\n', "line 2: bad escape in double-quoted text"],
  ["text after quote", '---\nk: "a" b\n---\n', quote('"a" b')],
  ["text after }", "---\nk: { a: b } c\n---\n", "line 2: unexpected text after the closing }"],
  ["inline map without }", "---\nk: { a: b\n---\n", INLINE],
  ["nested inline map", "---\nk: { a: { b: c } }\n---\n", INLINE],
  ["inline { a: }", "---\nk: { a: }\n---\n", "line 2: a in the inline map needs a value"],
  ["inline { a: b, }", "---\nk: { a: b, }\n---\n", INLINE],
  ["inline duplicate key", "---\nk: { a: b, a: c }\n---\n", 'line 2: "a" is set twice'],
  ["inline unquoted colon", "---\nk: { a: b: c }\n---\n", quote("b: c")],
  ["__proto__ at the top", "---\n__proto__: x\n---\n", 'line 2: "__proto__" can\'t be used as a key'],
  ["constructor as a role", "---\nroles:\n  constructor:\n---\n", 'line 3: "constructor" can\'t be used as a key'],
  ["prototype in an inline map", "---\nk: { prototype: x }\n---\n", 'line 2: "prototype" can\'t be used as a key'],
];

test("front matter: every error message, with its line number", () => {
  for (const [name, text, message] of frontErrors) {
    assert.throws(() => parseFrontMatter(text), { message }, name);
  }
});

test("front matter: line numbers count from the first line of the file, BOM, blanks, and comments included", () => {
  assert.throws(() => parseFrontMatter("\uFEFF---\r\n# note\r\n\r\na: b\r\nbad\r\n---\r\n"), {
    message: 'line 5: expected "key: value"',
  });
});

test("front matter: lines after the closing --- are never parsed", () => {
  assert.deepEqual(parseFrontMatter("---\na: b\n---\nnot: [valid\n---\n\tmore"), m({ a: "b" }));
});
