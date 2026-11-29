import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { briefPath, cancel, launch, result, resultPath, wait, type Ctx } from "../src/jobs.ts";
import { CLAUDE_WORKER, PI_REX_STATUS, resolveWorker } from "../src/workers.ts";
import type { Config } from "../src/config.ts";
import { Store } from "../src/store.ts";
import { FakeClock, FakeRex } from "./fake-rex.ts";

const configHome = mkdtempSync(join(tmpdir(), "rex-pack-jobs-config-"));
process.env.CLAUDE_CONFIG_DIR = configHome;
after(() => rmSync(configHome, { recursive: true, force: true }));

function setup(t: TestContext, config: Config = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-test-")));
  const stateDir = join(root, "state");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  const workdir = join(root, "work");
  mkdirSync(workdir);
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const claude = join(root, "claude");
  writeFileSync(claude, `#!/bin/sh
[ "$*" = "auth status --json" ] || exit 2
printf '%s\n' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}'
`, { mode: 0o700 });
  const paneConfig: Config = { workers: {
    codex: { transport: "pane" }, claude: { transport: "pane", command: claude }, ...config.workers,
  } };
  const store = new Store(join(stateDir, "jobs.sqlite"));
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const ctx: Ctx = { store, rex, clock, stateDir, parentBlock: "block:parent", config: paneConfig, skipInstallCheck: true, now: () => new Date(clock.t) };
  return { ctx, rex, clock, workdir, claude };
}

const argsAfter = (o: { args: string[] }) => o.args;

test("launch opens a pane beside the parent with the worker's args and sends the brief", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "neon", task: "Say hi.", workdir, model: "gemini-4-neon-medium" });

  assert.equal(job.status, "running");
  assert.equal(job.block_id, "block:w1");
  assert.equal(job.provider, "agy");
  const o = rex.opened[0]!;
  assert.deepEqual([o.command, o.dir, o.anchor], ["agy", workdir, "block:parent"]);
  assert.deepEqual(argsAfter(o), ["--model", "gemini-4-neon-medium", "--add-dir", job.job_dir]);
  assert.equal(rex.typed, `Read ${briefPath(job)} and do what it says.`);
  assert.deepEqual(rex.calls.at(-1), ["key", "block:w1", "enter"]);
  const brief = readFileSync(briefPath(job), "utf8");
  assert.match(brief, /Say hi\./);
  assert.ok(brief.includes(resultPath(job)));
  assert.ok(brief.includes("Start the report with\na line `Model: <your exact model ID>` (the model you are actually running on)."));
});

test("layout: first worker to the right of the parent, the rest stacked below in order", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  await Promise.all(["a", "b", "c"].map((t) => launch(ctx, { worker: "codex", task: t, workdir })));
  assert.deepEqual(
    rex.opened.map((o) => [o.anchor, o.split]),
    [["block:parent", "right"], ["block:w1", "below"], ["block:w2", "below"]],
  );
});

test("layout: a closed worker pane isn't used as an anchor", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  await launch(ctx, { worker: "codex", task: "a", workdir });
  rex.present = false; // the user closed it
  await launch(ctx, { worker: "codex", task: "b", workdir });
  assert.deepEqual([rex.opened[1]!.anchor, rex.opened[1]!.split], ["block:parent", "right"]);
});

test("Claude's default command strips the API key before running Claude", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rex-pack-wrapper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "claude"), '#!/bin/sh\n[ -z "${ANTHROPIC_API_KEY+x}" ] && printf "%s" "$*"\n', { mode: 0o700 });
  const command = resolveWorker("claude", {}).command;
  assert.equal(command, CLAUDE_WORKER);
  assert.equal(execFileSync(command, ["auth", "status", "--json"], {
    env: { PATH: dir, ANTHROPIC_API_KEY: "fixture-key" }, encoding: "utf8",
  }), "auth status --json");
});

test("wait: done needs a report written during this turn", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "claude", task: "x", workdir });
  let step = 0;
  rex.onChanged = () => {
    if (step++ === 0) rex.report("working");
    else {
      writeFileSync(resultPath(job), "Model: m\n\nall good\n");
      rex.report("done");
    }
  };
  const done = await wait(ctx, job.id);
  assert.equal(done.status, "done");
  assert.equal(result(ctx, job.id).text, "Model: m\n\nall good\n");
});

test("wait: a done from before the brief was sent doesn't count", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  rex.report("done"); // an earlier turn's
  const job = await launch(ctx, { worker: "claude", task: "x", workdir });
  rex.rec = { ...rex.rec!, state: "done" }; // same old record, same timestamp
  const after = await wait(ctx, job.id, "5s");
  assert.equal(after.status, "running");
});

test("wait: idle right after typing is not the end of the turn (agy, codex)", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  rex.report("idle", { app: "codex" });
  assert.equal((await wait(ctx, job.id, "3s")).status, "running");
  rex.onChanged = () => {
    rex.report("working", { app: "codex" });
    rex.onChanged = () => rex.report("idle", { app: "codex" });
  };
  assert.equal((await wait(ctx, job.id, "10s")).status, "no_result");
});

test("wait: blocked, error, and exit map to job states", async (t) => {
  for (const [act, status] of [
    [(r: FakeRex) => r.report("blocked", { kind: "permission", msg: "approve Bash: rm -rf x" }), "blocked"],
    [(r: FakeRex) => r.report("error", { msg: "boom" }), "error"],
    [(r: FakeRex) => (r.isAlive = false), "exited"],
  ] as const) {
    const { ctx, rex, workdir } = setup(t);
    const job = await launch(ctx, { worker: "codex", task: "x", workdir });
    rex.onChanged = () => act(rex);
    assert.equal((await wait(ctx, job.id)).status, status);
  }
});

test("cancel keeps the status and files when Rex still lists the pane", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  rex.closeWorks = false;
  const after = await cancel(ctx, job.id);
  assert.equal(after.status, "running");
  assert.equal(after.block_id, job.block_id);
  assert.match(after.detail!, /may still be running/);
  assert.ok(rex.calls.some((c) => c[0] === "close" && c[1] === "block:w1"));
  assert.ok(readFileSync(briefPath(job), "utf8").length > 0);
});

test("no model picked: the CLI's own default, no model flag", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  assert.equal(job.model, "cli-default");
  assert.deepEqual(rex.opened[0]!.args, ["-s", "workspace-write", "-a", "on-request", "--add-dir", job.job_dir]);
});

test("model precedence: -m, then the saved default, then the CLI default", () => {
  const config: Config = { workers: { claude: { model: "claude-opus-5-5" } } };
  assert.equal(resolveWorker("claude", config).model, "claude-opus-5-5");
  assert.equal(resolveWorker("claude-code", config).model, "claude-opus-5-5");
  assert.equal(resolveWorker("claude", config, "claude-haiku-5-5").model, "claude-haiku-5-5");
  assert.equal(resolveWorker("codex", config).model, null);
});

test("config worker: a named variant of a built-in with its own command, model, and args", async (t) => {
  const config: Config = { workers: { opus: { use: "claude", transport: "pane", model: "claude-opus-5-5" }, work: { use: "codex", command: "codex-work", args: ["--search"] } } };
  const { ctx, rex, workdir, claude } = setup(t, config);
  ctx.config = { workers: { ...ctx.config.workers, opus: { ...config.workers?.opus, command: claude } } };
  const opus = await launch(ctx, { worker: "opus", task: "x", workdir });
  assert.equal(opus.provider, "claude");
  assert.ok(opus.id.startsWith("opus-"));
  assert.deepEqual(rex.opened[0]!.args.slice(-4), ["--model", "claude-opus-5-5", "--add-dir", opus.job_dir]);
  const w = resolveWorker("work", config);
  assert.equal(w.command, "codex-work");
  assert.equal(w.adapter.kind, "codex");
  assert.deepEqual(w.args("/j").at(-1), "--search");
});

test("unknown worker and unknown model flag fail with a fix", () => {
  assert.throws(() => resolveWorker("aider", {}), /unknown worker "aider".*config set aider\.use/);
  assert.throws(() => resolveWorker("grok", {}, "grok-5"), /config set grok\.modelFlag/);
  assert.deepEqual(resolveWorker("grok", { workers: { grok: { modelFlag: "--model" } } }, "grok-5").args("/j"), ["--model", "grok-5"]);
});

test("pi: a generic agent with the Rex status extension", async (t) => {
  const { ctx, rex, workdir } = setup(t, { workers: { inkling: { use: "pi", command: "/opt/bin/pi-inkling" } } });
  const job = await launch(ctx, { worker: "inkling", task: "x", workdir });
  assert.equal(job.provider, "pi");
  assert.equal(rex.opened[0]!.command, "/opt/bin/pi-inkling");
  assert.deepEqual(rex.opened[0]!.args, ["--extension", PI_REX_STATUS]);
  assert.match(readFileSync(PI_REX_STATUS, "utf8"), /7501;state=\$\{state\}:app=pi/);
});

test("brief tells workers they may share the folder and to leave git alone", async (t) => {
  const { ctx, workdir } = setup(t);
  const job = await launch(ctx, { worker: "claude", task: "x", workdir });
  const brief = readFileSync(briefPath(job), "utf8");
  assert.match(brief, /Other agents may be working in this directory/);
  assert.match(brief, /no commit, stash, reset/);
});
