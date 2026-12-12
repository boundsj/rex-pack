// The MCP `stack` tool end to end: the built server over stdio (inside a fake Rex pane) and over loopback HTTP
// (no REX_BLOCK, `dir` resolved against --default-dir), with a stateful fake `gh` and a recording fake `rexdiff`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { fakeRexCli } from "../helpers/fake-rex-cli.ts";
import { startHttpMcp, startStdioMcp } from "../helpers/mcp-harness.ts";

// biome-ignore lint/suspicious/noExplicitAny: tool replies are asserted field by field.
type Json = any;
type Reply = { isError?: boolean; content: Array<{ type: string; text?: string }>; structuredContent?: Json };

const GIT_ID = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
const SCRUBBED =
  /^(WT_HOME$|WT_PREV_DIR$|WT_NO_CD$|REX_BLOCK$|REX_SESSION|REX_PACK_|GIT_|GH_REPO$|XDG_|ANTHROPIC_|CLAUDE)/;
const SECRET = "sk-ant-api03-SECRETSECRETSECRETSECRET0123456789";
const TOKEN = "stack-mcp-token-0123456789abcdef";

// A GitHub stand-in: pull requests live in prs.json; create records the pushed head, edit moves the base.
const FAKE_GH = `
const { readFileSync, writeFileSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const { join } = require("node:path");
const args = process.argv.slice(2);
const db = join(__dirname, "prs.json");
const prs = JSON.parse(readFileSync(db, "utf8"));
const save = () => writeFileSync(db, JSON.stringify(prs, null, 2));
const flag = (name) => { const a = args.find((x) => x.startsWith("--" + name + "=")); return a && a.slice(name.length + 3); };
const fail = (msg, code = 1) => { process.stderr.write(msg + "\\n"); process.exit(code); };
const [cmd, sub, target] = args;
if (cmd === "auth" && sub === "status") process.exit(0);
if (cmd !== "pr") fail("unsupported", 2);
if (sub === "view") {
  const pr = prs.filter((p) => p.headRefName === target).pop();
  if (!pr) fail("no pull requests found for branch \\"" + target + "\\"");
  process.stdout.write(JSON.stringify(pr));
} else if (sub === "create") {
  const [head, base, title] = [flag("head"), flag("base"), flag("title")];
  const headRefOid = execFileSync("git", ["rev-parse", "refs/remotes/origin/" + head], { encoding: "utf8" }).trim();
  const number = prs.length + 1;
  const url = "https://example.com/pull/" + number;
  prs.push({ number, url, headRefName: head, baseRefName: base, title, isDraft: args.includes("--draft"), state: "OPEN", headRefOid });
  save();
  process.stdout.write(url + "\\n");
} else if (sub === "edit") {
  const pr = prs.find((p) => p.number === Number(target));
  if (!pr || !flag("base")) fail("no such pull request");
  pr.baseRefName = flag("base");
  save();
} else fail("unsupported", 2);
`;

// An executable that appends {argv, cwd} as one JSON line to `log`, then exits.
const recorder = (log: string) =>
  `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + "\\n");\n`;

const textOf = (r: Reply) => r.content.map((c) => c.text ?? "").join("\n");
const flagOf = (args: string[], name: string) => args[args.indexOf(name) + 1];
const afterDash = (args: string[]) => args.slice(args.indexOf("--") + 1);

/** A scratch repo at `<root>/work/proj` with a bare origin, fake `rex`, `gh`, and `rexdiff`, and isolated state. */
function world(t: TestContext) {
  const root = realpathSync(mkdtempSync(join("/tmp", "rpstackmcp-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [bin, viewerBin, home, work, origin, wts, state] = [
    ...["bin", "viewer-bin", "home", "work", "origin.git", "wts", "state"].map((n) => join(root, n)),
  ] as [string, string, string, string, string, string, string];
  const repo = join(work, "proj");
  for (const dir of [bin, viewerBin, home, work, repo]) mkdirSync(dir);
  writeFileSync(join(bin, "gh"), `#!${process.execPath}\n${FAKE_GH}`, { mode: 0o755 });
  writeFileSync(join(bin, "prs.json"), "[]");
  writeFileSync(join(viewerBin, "rexdiff"), recorder(join(root, "rexdiff.jsonl")), { mode: 0o755 });
  const rex = fakeRexCli(t);
  const parent = rex.addSession("orchestrator");
  const env: NodeJS.ProcessEnv = rex.env({});
  for (const key of Object.keys(env)) if (SCRUBBED.test(key)) delete env[key];
  Object.assign(env, {
    ...{ PATH: `${rex.bin}:${viewerBin}:${bin}:${process.env.PATH ?? ""}`, HOME: home, GIT_EDITOR: "true" },
    ...{ REX_PACK_CONFIG: join(root, "config.json"), REX_PACK_WORKTREES_DIR: wts, REX_PACK_STATE_DIR: state },
  });
  const git = (dir: string, ...args: string[]) =>
    execFileSync("git", ["-C", dir, ...GIT_ID, ...args], { encoding: "utf8", env }).trim();
  const commit = (dir: string, file: string, body = `${file}\n`) => {
    writeFileSync(join(dir, file), body);
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", file);
    return git(dir, "rev-parse", "HEAD");
  };
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env });
  git(repo, "init", "-q", "-b", "main");
  commit(repo, "a.txt");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "-u", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  const prs = (): Json[] => JSON.parse(readFileSync(join(bin, "prs.json"), "utf8"));
  const splits = () => rex.calls().filter((call) => call.args[0] === "split");
  return { root, work, repo, state, env, rex, parent, git, commit, prs, splits };
}

function tools(client: Client) {
  const call = async (args: Json = {}) => (await client.callTool({ name: "stack", arguments: args })) as Reply;
  const ok = async (args: Json = {}) => {
    const r = await call(args);
    assert.notEqual(r.isError, true, `stack ${JSON.stringify(args)}: ${textOf(r)}`);
    return r.structuredContent;
  };
  const refused = async (args: Json, pattern: RegExp) => {
    const r = await call(args);
    assert.equal(r.isError, true, `stack ${JSON.stringify(args)} should be refused: ${textOf(r)}`);
    assert.match(textOf(r), pattern);
  };
  return { call, ok, refused };
}

/** Init a two-step stack through `s`, committing one file per step; step 2 holds a secret. */
async function twoSteps(w: ReturnType<typeof world>, s: ReturnType<typeof tools>, dir?: string) {
  const at = dir === undefined ? {} : { dir };
  const made = await s.ok({ action: "init", name: "demo", ...at });
  assert.equal(made.stack.name, "demo");
  const one = await s.ok({ action: "add", branch: "feat/a", title: "Step A", ...at });
  w.commit(one.worktree, "one.txt");
  const two = await s.ok({ action: "add", branch: "feat/b", ...at });
  w.commit(two.worktree, "two.txt", `export API_KEY=${SECRET}\n`);
  return { wt1: one.worktree as string, wt2: two.worktree as string };
}

test("stdio stack drives every action, opens rexdiff beside the pane, and redacts diff patches", async (t) => {
  const w = world(t);
  const env = { ...w.env, REX_BLOCK: w.parent.blockId };
  const mcp = await startStdioMcp(t, { env, cwd: w.repo });
  const listed = (await mcp.client.listTools()).tools.find((tool) => tool.name === "stack");
  assert.ok(listed, "stack is registered");
  assert.equal(Object.hasOwn(listed.inputSchema.properties ?? {}, "session"), false, "no session over stdio");
  const s = tools(mcp.client);

  await s.refused({ action: "init" }, /init needs a name/);
  await s.refused({ action: "list", name: "x" }, /list takes no name/);
  await s.refused({ action: "status", step: "1" }, /status takes no step/);
  await s.refused({ action: "restack", ready: true }, /restack takes no ready/);
  await s.refused({ action: "status", all: true, stack: "demo" }, /either stack or all/);
  await s.refused({ action: "diff", session: "orchestrator" }, /session/);
  await s.refused({ action: "bogus" }, /action/);
  assert.equal(existsSync(join(w.state, "stacks")), false, "refused calls create nothing");

  const { wt1, wt2 } = await twoSteps(w, s);
  const status = await s.ok();
  assert.deepEqual(
    status.stacks[0].steps.map((x: Json) => x.branch),
    ["feat/a", "feat/b"],
  );
  assert.deepEqual(
    (await s.ok({ action: "list" })).stacks.map((x: Json) => [x.name, x.steps, x.active]),
    [["demo", 2, true]],
  );

  const opened = await s.ok({ action: "diff", step: "2" });
  assert.equal(opened.mode, "pane", JSON.stringify(opened));
  const expected = ["-scope", "branch", "-base", "feat/a", "-agent", w.parent.blockId, wt2];
  assert.deepEqual(opened.viewer.args, expected);
  const [split] = w.splits();
  assert.ok(split);
  assert.deepEqual([flagOf(split.args, "-b"), flagOf(split.args, "--cwd")], [w.parent.blockId, wt2]);
  assert.deepEqual(afterDash(split.args), [opened.viewer.command, ...expected]);

  const patch = await s.call({ action: "diff", step: "feat/b", patch: true });
  assert.notEqual(patch.isError, true, textOf(patch));
  assert.equal(patch.structuredContent.mode, "fallback");
  assert.match(patch.structuredContent.patch, /two\.txt/);
  assert.doesNotMatch(JSON.stringify(patch), /SECRETSECRET/, "content and structuredContent are redacted");
  assert.match(readFileSync(join(wt2, "two.txt"), "utf8"), /SECRETSECRET/, "the file on disk is untouched");
  const stat = await s.ok({ action: "diff", dir: wt2, stat: true });
  assert.equal(stat.step_id, "s2", "dir inside a step's worktree picks that step");
  assert.match(stat.stat, /two\.txt/);

  assert.equal((await s.ok({ action: "open", step: "1", no_pane: true })).mode, "path");
  const shell = await s.ok({ action: "open", step: "1", split: "below" });
  assert.equal(shell.mode, "pane");
  assert.equal(flagOf(w.splits().at(-1)?.args ?? [], "--split"), "below");
  assert.equal(shell.worktree, wt1);

  w.commit(w.repo, "upstream.txt");
  w.git(w.repo, "push", "-q", "origin", "main");
  const dry = await s.ok({ action: "restack", dry_run: true });
  assert.equal(dry.dry_run, true);
  const restacked = await s.ok({ action: "restack" });
  assert.equal(restacked.status, "ok");
  assert.equal(restacked.fetched, true);
  assert.ok(existsSync(join(wt2, "upstream.txt")), "the stack now sits on the updated origin/main");

  const previewed = await s.ok({ action: "submit", dry_run: true });
  assert.deepEqual(
    previewed.steps.map((x: Json) => x.pr_action),
    ["would_create", "would_create"],
  );
  assert.deepEqual(w.prs(), []);
  const sent = await s.ok({ action: "submit", no_restack: true });
  assert.deepEqual(
    sent.steps.map((x: Json) => [x.push, x.pr_action, x.pr.base]),
    [
      ["pushed", "created", "main"],
      ["pushed", "created", "feat/a"],
    ],
  );
  assert.deepEqual(
    w.prs().map((pr) => [pr.title, pr.isDraft]),
    [
      ["Step A", true],
      ["two.txt", true],
    ],
  );

  const swept = await s.ok({ action: "cleanup", dry_run: true });
  assert.deepEqual([swept.dry_run, swept.removed], [true, []]);
  assert.deepEqual((await s.ok({ action: "cleanup" })).removed, []);
});

test("config takes stack keys through MCP and validates stack.diffArgs", async (t) => {
  const w = world(t);
  const mcp = await startStdioMcp(t, { env: { ...w.env, REX_BLOCK: w.parent.blockId }, cwd: w.repo });
  const config = async (args: Json) => (await mcp.client.callTool({ name: "config", arguments: args })) as Reply;
  const bad = await config({ action: "set", key: "stack.diffArgs", value: "not json" });
  assert.equal(bad.isError, true);
  assert.match(textOf(bad), /stack\.diffArgs must be a JSON array of strings/);
  assert.equal((await config({ action: "set", key: "stack.backend", value: "auto" })).isError, undefined);
  const args = JSON.stringify(["-base", "{base}", `--token=${SECRET}`, "{worktree}"]);
  const set = await config({ action: "set", key: "stack.diffArgs", value: args });
  assert.notEqual(set.isError, true, textOf(set));
  assert.equal(set.structuredContent.config.stack.backend, "auto");
  assert.equal(set.structuredContent.config.stack.diffArgs[0], "-base");
  assert.doesNotMatch(JSON.stringify(set), /SECRETSECRET/, "diffArgs are masked");
  const unset = await config({ action: "unset", key: "stack" });
  assert.equal(unset.structuredContent.config.stack, undefined);
});

test("HTTP stack resolves dir against the default folder and opens panes in a Rex session", async (t) => {
  const w = world(t);
  const elsewhere = join(w.root, "elsewhere");
  mkdirSync(elsewhere);
  const server = await startHttpMcp(t, { env: w.env, cwd: elsewhere, defaultDir: w.work, token: TOKEN });
  const client = await server.connect();
  const listed = (await client.listTools()).tools.find((tool) => tool.name === "stack");
  assert.ok(Object.hasOwn(listed?.inputSchema.properties ?? {}, "session"), "session is offered over HTTP");
  const s = tools(client);

  const notRepo = await s.call();
  assert.equal(notRepo.isError, true, "the default folder is not a checkout, and the server's cwd is never used");
  assert.ok(textOf(notRepo).includes(w.work), textOf(notRepo));
  await s.refused({ action: "status", dir: "proj", session: "orchestrator" }, /status takes no session/);
  await s.refused({ action: "add", dir: "proj", branch: "x", split: "right" }, /add takes no split/);

  const { wt2 } = await twoSteps(w, s, "proj");
  assert.equal((await s.ok({ dir: "proj" })).stacks[0].steps.length, 2);
  assert.equal((await s.ok({ dir: w.repo, action: "list" })).stacks.length, 1, "an absolute dir works too");

  const onDemand = await s.ok({ action: "diff", dir: "proj", step: "2" });
  assert.equal(onDemand.mode, "pane", JSON.stringify(onDemand));
  assert.ok(onDemand.session_id, "the reply names the on-demand Rex session");
  assert.notEqual(onDemand.session_id, w.parent.sessionId);
  assert.deepEqual(onDemand.viewer.args, ["-scope", "branch", "-base", "feat/a", wt2], "no -agent without a block");
  assert.ok(!JSON.stringify(w.rex.calls()).includes("mcp:"), "a synthetic mcp: ID never reaches rex");

  const there = await s.ok({ action: "open", dir: "proj", step: "1", session: "orchestrator" });
  assert.equal(there.mode, "pane", JSON.stringify(there));
  assert.equal(there.session_id, w.parent.sessionId, "the pane opened in the named session");
  await s.refused({ action: "open", dir: "proj", step: "1", session: "no-such-session" }, /was not found/);

  const patch = await s.call({ action: "diff", dir: wt2, patch: true });
  assert.notEqual(patch.isError, true, textOf(patch));
  assert.equal(patch.structuredContent.step_id, "s2");
  assert.match(patch.structuredContent.patch, /API_KEY/);
  assert.doesNotMatch(JSON.stringify(patch), /SECRETSECRET/, "HTTP replies are redacted too");
});

test("read-only diff and open over MCP never create the job database or the stacks folder", async (t) => {
  const w = world(t);
  const jobsDb = join(w.state, "jobs.sqlite");
  const stdio = tools((await startStdioMcp(t, { env: { ...w.env, REX_BLOCK: w.parent.blockId }, cwd: w.repo })).client);
  await stdio.refused({ action: "diff" }, /no stacks in proj/);
  await stdio.refused({ action: "open" }, /no stacks in proj/);
  assert.equal(existsSync(join(w.state, "stacks")), false, "a missing stack is reported without creating state");
  assert.equal(existsSync(jobsDb), false);

  await twoSteps(w, stdio);
  assert.equal((await stdio.ok({ action: "diff", step: "2" })).mode, "pane");
  assert.equal((await stdio.ok({ action: "open", step: "1" })).mode, "pane");
  const server = await startHttpMcp(t, { env: w.env, cwd: w.work, defaultDir: w.work, token: TOKEN });
  const http = tools(await server.connect());
  assert.equal((await http.ok({ action: "diff", dir: "proj", step: "2" })).mode, "pane");
  const named = await http.ok({ action: "open", dir: "proj", step: "1", session: "orchestrator" });
  assert.equal(named.session_id, w.parent.sessionId);
  assert.equal(existsSync(jobsDb), false, "opening a pane never opens the job database");
});

test("worktree subfolder: HTTP stack add and no_pane use the request dir", async (t) => {
  const w = world(t);
  mkdirSync(join(w.repo, "app"));
  w.commit(w.repo, "app/file");
  const server = await startHttpMcp(t, { env: w.env, cwd: w.root, defaultDir: w.work, token: TOKEN });
  const s = tools(await server.connect());
  const dir = "proj/app";
  await s.ok({ action: "init", name: "demo", dir });
  const added = await s.ok({ action: "add", branch: "feat/app", dir, from: "HEAD" });
  assert.equal(added.target_dir, join(added.worktree, "app"));
  const opened = await s.ok({ action: "open", dir, step: "1", no_pane: true });
  assert.equal(opened.target_dir, added.target_dir);
  assert.equal(opened.worktree, added.worktree);
});
