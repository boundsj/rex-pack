import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DriverResult, RunDriver } from "../src/driver.ts";
import { briefPath, cancel, launch, result, resultPath, wait, type Ctx } from "../src/jobs.ts";
import { CLAUDE_WORKER, resolveWorker } from "../src/workers.ts";
import type { Config } from "../src/config.ts";
import { Store } from "../src/store.ts";

type Script = (args: string[]) => Partial<DriverResult> & { effect?: () => void };

function setup(script: Script, config: Config = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-test-")));
  const stateDir = join(root, "state");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  const workdir = join(root, "work");
  mkdirSync(workdir);
  const calls: string[][] = [];
  const driver: RunDriver = async (args) => {
    calls.push(args);
    const r = script(args);
    r.effect?.();
    return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  const ctx: Ctx = { store: new Store(join(stateDir, "jobs.sqlite")), driver, stateDir, parentBlock: "block:parent", config };
  return { ctx, calls, workdir };
}

test("launch opens the pane with worker args and sends the brief", async () => {
  const { ctx, calls, workdir } = setup((a) => (a[0] === "launch" ? { stdout: "block:w1\n" } : {}));
  const job = await launch(ctx, { worker: "neon", task: "Say hi.", workdir, trust: true, model: "gemini-4-neon-medium" });

  assert.equal(job.status, "running");
  assert.equal(job.block_id, "block:w1");
  assert.equal(job.provider, "agy");
  assert.equal(job.model, "gemini-4-neon-medium");
  const [l, s] = calls;
  assert.deepEqual(l!.slice(0, 9), ["launch", "-d", workdir, "-l", job.id, "--agent", "agy", "--kind", "gemini"]);
  assert.ok(l!.includes("--trust") && l!.includes("--no-cage"));
  assert.deepEqual(l!.slice(l!.indexOf("--") + 1), ["--model", "gemini-4-neon-medium", "--add-dir", job.job_dir]);
  assert.deepEqual(s, ["send", "block:w1", `Read ${briefPath(job)} and do what it says.`]);
  const brief = readFileSync(briefPath(job), "utf8");
  assert.match(brief, /Say hi\./);
  assert.ok(brief.includes(resultPath(job)));
});

test("trust is opt-in", async () => {
  const { ctx, calls, workdir } = setup((a) => (a[0] === "launch" ? { stdout: "block:w1\n" } : {}));
  await launch(ctx, { worker: "codex", task: "x", workdir });
  assert.ok(!calls[0]!.includes("--trust"));
});

test("claude runs through the wrapper that drops ANTHROPIC_API_KEY", () => {
  assert.equal(resolveWorker("claude", {}).command, CLAUDE_WORKER);
  assert.match(readFileSync(CLAUDE_WORKER, "utf8"), /unset ANTHROPIC_API_KEY/);
});

test("wait: done needs the result file; approve-in scoped to the job folder", async () => {
  let write = () => {};
  const { ctx, calls, workdir } = setup((a) =>
    a[0] === "launch" ? { stdout: "block:w1\n" } : a[0] === "wait" ? { stdout: "done\n", effect: write } : {},
  );
  const job = await launch(ctx, { worker: "claude", task: "x", workdir });
  write = () => writeFileSync(resultPath(job), "Model: m\n\nall good\n");
  const done = await wait(ctx, job.id);

  assert.equal(done.status, "done");
  const w = calls.find((c) => c[0] === "wait")!;
  assert.deepEqual(w.slice(-2), ["--approve-in", job.job_dir]);
  assert.equal(result(ctx, job.id).text, "Model: m\n\nall good\n");
});

test("wait: turn over without a report is no_result, not done", async () => {
  const { ctx, workdir } = setup((a) => (a[0] === "launch" ? { stdout: "block:w1\n" } : a[0] === "wait" ? { stdout: "done\n" } : {}));
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  assert.equal((await wait(ctx, job.id)).status, "no_result");
});

test("wait: blocked, timeout, and error map to job states", async () => {
  for (const [code, out, status] of [
    [10, "blocked permission approve Bash: rm -rf x", "blocked"],
    [124, "timeout (state=working)", "running"],
    [11, "error boom", "error"],
  ] as const) {
    const { ctx, workdir } = setup((a) => (a[0] === "launch" ? { stdout: "block:w1\n" } : a[0] === "wait" ? { code, stdout: out } : {}));
    const job = await launch(ctx, { worker: "codex", task: "x", workdir });
    const after = await wait(ctx, job.id);
    assert.equal(after.status, status, out);
    assert.ok(after.detail?.includes(out), after.detail ?? "");
  }
});

test("launch: a dialog left for the user is blocked and keeps the pane", async () => {
  const { ctx, calls, workdir } = setup((a) => (a[0] === "launch" ? { code: 3, stdout: "block:w1\n", stderr: "trust dialog\n" } : {}));
  const job = await launch(ctx, { worker: "claude", task: "x", workdir });
  assert.equal(job.status, "blocked");
  assert.equal(job.block_id, "block:w1");
  assert.equal(calls.filter((c) => c[0] === "send").length, 0);
});

test("parallel waits run concurrently", async () => {
  let inFlight = 0;
  let peak = 0;
  const { ctx, workdir } = setup((a) => (a[0] === "launch" ? { stdout: `block:${Math.random()}\n` } : {}));
  const slow: RunDriver = async (args) => {
    if (args[0] !== "wait") return { code: 0, stdout: args[0] === "launch" ? "block:x\n" : "", stderr: "" };
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 50));
    inFlight--;
    return { code: 124, stdout: "timeout", stderr: "" };
  };
  const a = await launch(ctx, { worker: "claude", task: "x", workdir });
  const b = await launch(ctx, { worker: "neon", task: "y", workdir });
  const c2: Ctx = { ...ctx, driver: slow };
  await Promise.all([wait(c2, a.id), wait(c2, b.id)]);
  assert.equal(peak, 2);
});

test("cancel closes the pane and keeps files", async () => {
  const { ctx, calls, workdir } = setup((a) => (a[0] === "launch" ? { stdout: "block:w1\n" } : {}));
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  const after = await cancel(ctx, job.id);
  assert.equal(after.status, "cancelled");
  assert.deepEqual(calls.at(-1), ["close", "block:w1"]);
  assert.ok(readFileSync(briefPath(job), "utf8").length > 0);
});

test("no model picked: the CLI's own default, no model flag", async () => {
  const { ctx, calls, workdir } = setup((a) => (a[0] === "launch" ? { stdout: "block:w1\n" } : {}));
  const job = await launch(ctx, { worker: "codex", task: "x", workdir });
  assert.equal(job.model, "cli-default");
  assert.deepEqual(calls[0]!.slice(calls[0]!.indexOf("--") + 1), ["-s", "workspace-write", "-a", "on-request", "--add-dir", job.job_dir]);
});

test("model precedence: -m, then the saved default, then the CLI default", () => {
  const config: Config = { workers: { claude: { model: "claude-opus-5-5" } } };
  assert.equal(resolveWorker("claude", config).model, "claude-opus-5-5");
  assert.equal(resolveWorker("claude-code", config).model, "claude-opus-5-5");
  assert.equal(resolveWorker("claude", config, "claude-haiku-5-5").model, "claude-haiku-5-5");
  assert.equal(resolveWorker("codex", config).model, null);
});

test("config worker: a named variant of a built-in with its own command, model, and args", async () => {
  const config: Config = { workers: { opus: { use: "claude", model: "claude-opus-5-5" }, work: { use: "codex", command: "codex-work", args: ["--search"] } } };
  const { ctx, calls, workdir } = setup((a) => (a[0] === "launch" ? { stdout: "block:w1\n" } : {}), config);
  const opus = await launch(ctx, { worker: "opus", task: "x", workdir });
  assert.equal(opus.provider, "claude");
  assert.ok(opus.id.startsWith("opus-"));
  assert.deepEqual(calls[0]!.slice(calls[0]!.indexOf("--") + 1), ["--model", "claude-opus-5-5", "--add-dir", opus.job_dir]);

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
