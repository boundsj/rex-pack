import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitTrustRoots, hasProjectHooks, recordsFolderTrust } from "../src/trust.ts";

/** A repository with one commit, a worktree inside it (.worktrees/a), and one beside it. */
function repo(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-trust-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = join(root, "proj");
  const git = (...args: string[]) => execFileSync("git", ["-C", main, ...args], { stdio: "ignore" });
  mkdirSync(join(main, "src"), { recursive: true });
  git("init", "-q", "-b", "main");
  writeFileSync(join(main, "src", "a.ts"), "");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  const inside = join(main, ".worktrees", "a");
  const beside = join(root, "proj-b");
  git("worktree", "add", "-q", inside, "-b", "a");
  git("worktree", "add", "-q", beside, "-b", "b");
  const home = join(root, "home");
  mkdirSync(home);
  return { root, main, inside, beside, home };
}

const codexTrust = (home: string, entries: Record<string, string>) =>
  writeFileSync(join(home, "config.toml"), Object.entries(entries)
    .map(([path, level]) => `[projects.${JSON.stringify(path)}]\ntrust_level = "${level}"\n`).join("\n"));

test("gitTrustRoots: a linked worktree maps to its main checkout, a subfolder to its checkout", (t) => {
  const { main, inside, beside } = repo(t);
  assert.deepEqual(gitTrustRoots(main), { checkout: main, main });
  assert.deepEqual(gitTrustRoots(join(main, "src")), { checkout: main, main });
  assert.deepEqual(gitTrustRoots(inside), { checkout: inside, main });
  assert.deepEqual(gitTrustRoots(join(beside, "src")), { checkout: beside, main });
});

test("gitTrustRoots: a .git pointer the main repository didn't register gives no main root", (t) => {
  const { root, main, inside } = repo(t);
  const forged = join(root, "forged");
  mkdirSync(forged);
  // Points at a real worktree entry, but that entry's back-pointer names another checkout.
  writeFileSync(join(forged, ".git"), `gitdir: ${join(main, ".git", "worktrees", "a")}\n`);
  assert.deepEqual(gitTrustRoots(forged), { checkout: forged, main: null });
  assert.equal(gitTrustRoots(inside)?.main, main);
});

test("codex: a worktree or subfolder of a trusted repository is trusted, as Codex itself decides", (t) => {
  const { root, main, inside, beside, home } = repo(t);
  codexTrust(home, { [main]: "trusted" });
  for (const dir of [main, join(main, "src"), inside, beside, join(beside, "src")]) {
    assert.equal(recordsFolderTrust("codex", home, dir), true, dir);
  }
  assert.equal(recordsFolderTrust("codex", home, root), false);
});

test("codex: the most specific saved decision wins, so an untrusted worktree stays untrusted", (t) => {
  const { main, inside, beside, home } = repo(t);
  codexTrust(home, { [inside]: "untrusted", [main]: "trusted" });
  assert.equal(recordsFolderTrust("codex", home, inside), false);
  assert.equal(recordsFolderTrust("codex", home, beside), true);
  codexTrust(home, { [main]: "untrusted", [beside]: "trusted" });
  assert.equal(recordsFolderTrust("codex", home, beside), true);
  assert.equal(recordsFolderTrust("codex", home, inside), false);
});

test("claude: a worktree of a trusted repository is trusted; grok and muse still need the exact folder", (t) => {
  const { main, inside, beside, home } = repo(t);
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [main]: { hasTrustDialogAccepted: true } } }));
  assert.equal(recordsFolderTrust("claude", home, inside), true);
  assert.equal(recordsFolderTrust("claude", home, beside), true);
  writeFileSync(join(home, "trusted_folders.toml"), `[folders.${JSON.stringify(main)}]\ntrusted = true\n`);
  assert.equal(recordsFolderTrust("grok", home, main), true);
  assert.equal(recordsFolderTrust("grok", home, beside), false);
  writeFileSync(join(home, "trust.json"), JSON.stringify({ projects: { [main]: { decision: "trusted" } } }));
  const xdg = process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_CONFIG_HOME;
  t.after(() => { if (xdg !== undefined) process.env.XDG_CONFIG_HOME = xdg; });
  assert.equal(recordsFolderTrust("muse", home, main), true);
  assert.equal(recordsFolderTrust("muse", home, beside), false);
});

test("codex hooks: a worktree sees the main checkout's hooks, which Codex loads for it", (t) => {
  const { main, beside, home } = repo(t);
  assert.equal(hasProjectHooks("codex", join(beside, "src"), home), false);
  mkdirSync(join(main, "src", ".codex"), { recursive: true });
  writeFileSync(join(main, "src", ".codex", "hooks.json"), "{}");
  assert.equal(hasProjectHooks("codex", join(beside, "src"), home), true);
  assert.equal(hasProjectHooks("codex", beside, home), false);
});
