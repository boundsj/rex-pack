import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { main } from "../src/cli.ts";
import type { Config } from "../src/config.ts";

function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-pbcli-")));
  const dir = join(root, "playbooks");
  const cwd = join(root, "cwd");
  mkdirSync(cwd);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file: string, text: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), text);
    return join(dir, file);
  };
  const run = async (argv: string[], config: Config = {}, extra: { ctx?: () => never } = {}) => {
    let out = "";
    let err = "";
    const code = await main(argv, {
      playbooksDir: dir, cwd, loadConfig: () => config,
      ctx: extra.ctx ?? (() => { throw new Error("ctx must not be called"); }),
      stdout: { write: (c) => { out += String(c); return true; } },
      stderr: { write: (c) => { err += String(c); return true; } },
    });
    return { code, out, err };
  };
  return { root, dir, cwd, put, run };
}

const VALID = `---
description: Default orchestration
roles:
  plan: { worker: claude, effort: high }
---
Body.
`;

test("playbooks prints the listing as JSON and exits 0, also with errors; extra args exit 2", async (t) => {
  const s = setup(t);
  const empty = await s.run(["playbooks"]);
  assert.equal(empty.code, 0, empty.err);
  assert.deepEqual(JSON.parse(empty.out), { dir: s.dir, repo: null, warnings: [], playbooks: [] });

  const good = s.put("default.md", VALID);
  const bad = s.put("broken.md", "no front matter\n");
  const listed = await s.run(["playbooks"]);
  assert.equal(listed.code, 0, listed.err);
  assert.equal(listed.err, "");
  const json = JSON.parse(listed.out);
  assert.deepEqual(Object.keys(json), ["dir", "repo", "warnings", "playbooks"]);
  const byName = Object.fromEntries(json.playbooks.map((p: { name: string }) => [p.name, p]));
  assert.equal(byName.default.path, good);
  assert.equal(byName.default.wins, true);
  assert.deepEqual(byName.default.errors, []);
  assert.deepEqual(byName.default.roles, { plan: { worker: "claude", effort: "high" } });
  assert.equal(byName.broken.path, bad);
  assert.equal(byName.broken.scope, null);
  assert(byName.broken.errors.length > 0);

  for (const argv of [["playbooks", "extra"], ["playbooks", "--bogus"]]) {
    const r = await s.run(argv);
    assert.equal(r.code, 2);
    assert.equal(r.out, "");
    assert.match(r.err, /^rex-pack: /);
  }
  assert.equal((await s.run(["playbooks", "extra"])).err, "rex-pack: usage: rex-pack playbooks\n");
});

test("playbook remove deletes the winner, supports --global, and reports problems with exit 2", async (t) => {
  const s = setup(t);
  const path = s.put("default.md", VALID);
  const removed = await s.run(["playbook", "remove", "default"]);
  assert.equal(removed.code, 0, removed.err);
  assert.deepEqual(JSON.parse(removed.out), { removed: { name: "default", scope: "global", path } });
  assert.equal(existsSync(path), false);

  const other = s.put("other.md", VALID);
  const viaGlobal = await s.run(["playbook", "remove", "other", "--global"]);
  assert.equal(viaGlobal.code, 0, viaGlobal.err);
  assert.deepEqual(JSON.parse(viaGlobal.out), { removed: { name: "other", scope: "global", path: other } });
  assert.equal(existsSync(other), false);

  const missing = await s.run(["playbook", "remove", "nope"]);
  assert.equal(missing.code, 2);
  assert.equal(missing.out, "");
  assert.match(missing.err, /^rex-pack: no playbook named "nope"/);
  const missingGlobal = await s.run(["playbook", "remove", "nope", "--global"]);
  assert.equal(missingGlobal.code, 2);
  assert.match(missingGlobal.err, /^rex-pack: no global playbook named "nope"/);

  const usage = "rex-pack: usage: rex-pack playbook remove NAME [--global]\n";
  for (const argv of [["playbook"], ["playbook", "list"], ["playbook", "remove"], ["playbook", "remove", "a", "b"], ["playbook", "list", "a"]]) {
    const r = await s.run(argv);
    assert.equal(r.code, 2, argv.join(" "));
    assert.equal(r.out, "");
    assert.equal(r.err, usage, argv.join(" "));
  }
});

test("playbooks and playbook remove never need REX_BLOCK or a ctx", async (t) => {
  const s = setup(t);
  let calls = 0;
  const ctx = (() => { calls++; throw new Error("REX_BLOCK is not set"); }) as () => never;
  s.put("default.md", VALID);
  assert.equal((await s.run(["playbooks"], {}, { ctx })).code, 0);
  assert.equal((await s.run(["playbook", "remove", "default"], {}, { ctx })).code, 0);
  assert.equal(calls, 0);
});

test("config and workers output don't change when a playbooks folder exists", async (t) => {
  const s = setup(t);
  const configFile = join(s.root, "config.json");
  writeFileSync(configFile, JSON.stringify({ workers: { claude: { model: "m" } } }));
  const saved = process.env.REX_PACK_CONFIG;
  process.env.REX_PACK_CONFIG = configFile;
  t.after(() => { if (saved === undefined) delete process.env.REX_PACK_CONFIG; else process.env.REX_PACK_CONFIG = saved; });

  const capture = async (argv: string[]) => {
    let out = "";
    let err = "";
    const code = await main(argv, {
      ctx: () => { throw new Error("ctx must not be called"); },
      stdout: { write: (c) => { out += String(c); return true; } },
      stderr: { write: (c) => { err += String(c); return true; } },
    });
    return { code, out, err };
  };
  const before = [await capture(["config"]), await capture(["workers"])];
  assert.equal(before[0]!.code, 0, before[0]!.err);
  assert.equal(before[1]!.code, 0, before[1]!.err);

  s.put("broken.md", "nope\n");
  s.put("default.md", VALID);
  assert.equal(existsSync(join(s.root, "playbooks", "default.md")), true);
  const after = [await capture(["config"]), await capture(["workers"])];
  assert.deepEqual(after, before);
});

test("help and the unknown-command error list the playbook commands", async () => {
  let out = "";
  assert.equal(await main(["help"], { stdout: { write: (c) => { out += String(c); return true; } } }), 0);
  assert.match(out, /^  rex-pack playbooks {25}Saved playbooks visible from this folder/m);
  assert.match(out, /^  rex-pack playbook remove NAME \[--global\] {3}Delete the playbook file that wins here/m);

  let err = "";
  const code = await main(["bogus"], { stderr: { write: (c) => { err += String(c); return true; } } });
  assert.equal(code, 2);
  assert.match(err, /^rex-pack: unknown command bogus\n\n/);
  assert.match(err, /rex-pack playbooks /);
  assert.match(err, /rex-pack playbook remove NAME \[--global\]/);
  assert.equal(err.slice(err.indexOf("rex-pack: delegate")), out);
});
