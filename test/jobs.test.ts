import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DriverResult, RunDriver } from "../src/driver.ts";
import { briefPath, cancel, launch, result, resultPath, wait, type Ctx } from "../src/jobs.ts";
import { CLAUDE_WORKER, resolveProvider } from "../src/providers.ts";
import { Store } from "../src/store.ts";

type Script = (args: string[]) => Partial<DriverResult> & { effect?: () => void };

function setup(script: Script) {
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
  const ctx: Ctx = { store: new Store(join(stateDir, "jobs.sqlite")), driver, stateDir, parentBlock: "block:parent" };
  return { ctx, calls, workdir };
}

test("launch opens the pane with provider args and sends the brief", async () => {
  const { ctx, calls, workdir } = setup((a) => (a[0] === "launch" ? { stdout: "block:w1\n" } : {}));
  const job = await launch(ctx, { provider: "neon", task: "Say hi.", workdir, trust: true });

  assert.equal(job.status, "running");
  assert.equal(job.block_id, "block:w1");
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
  await launch(ctx, { provider: "codex", task: "x", workdir });
  assert.ok(!calls[0]!.includes("--trust"));
});

test("claude runs through the wrapper that drops ANTHROPIC_API_KEY", () => {
  const spec = resolveProvider("claude").launch({ model: "m", jobDir: "/j" });
  assert.equal(spec.agent, CLAUDE_WORKER);
  assert.match(readFileSync(CLAUDE_WORKER, "utf8"), /unset ANTHROPIC_API_KEY/);
});

test("wait: done needs the result file; approve-in scoped to the job folder", async () => {
  let write = () => {};
  const { ctx, calls, workdir } = setup((a) =>
    a[0] === "launch" ? { stdout: "block:w1\n" } : a[0] === "wait" ? { stdout: "done\n", effect: write } : {},
  );
  const job = await launch(ctx, { provider: "claude", task: "x", workdir });
  write = () => writeFileSync(resultPath(job), "Model: m\n\nall good\n");
  const done = await wait(ctx, job.id);

  assert.equal(done.status, "done");
  const w = calls.find((c) => c[0] === "wait")!;
  assert.deepEqual(w.slice(-2), ["--approve-in", job.job_dir]);
  assert.equal(result(ctx, job.id).text, "Model: m\n\nall good\n");
});

test("wait: turn over without a report is no_result, not done", async () => {
  const { ctx, workdir } = setup((a) => (a[0] === "launch" ? { stdout: "block:w1\n" } : a[0] === "wait" ? { stdout: "done\n" } : {}));
  const job = await launch(ctx, { provider: "codex", task: "x", workdir });
  assert.equal((await wait(ctx, job.id)).status, "no_result");
});

test("wait: blocked, timeout, and error map to job states", async () => {
  for (const [code, out, status] of [
    [10, "blocked permission approve Bash: rm -rf x", "blocked"],
    [124, "timeout (state=working)", "running"],
    [11, "error boom", "error"],
  ] as const) {
    const { ctx, workdir } = setup((a) => (a[0] === "launch" ? { stdout: "block:w1\n" } : a[0] === "wait" ? { code, stdout: out } : {}));
    const job = await launch(ctx, { provider: "codex", task: "x", workdir });
    const after = await wait(ctx, job.id);
    assert.equal(after.status, status, out);
    assert.ok(after.detail?.includes(out), after.detail ?? "");
  }
});

test("launch: a dialog left for the user is blocked and keeps the pane", async () => {
  const { ctx, calls, workdir } = setup((a) => (a[0] === "launch" ? { code: 3, stdout: "block:w1\n", stderr: "trust dialog\n" } : {}));
  const job = await launch(ctx, { provider: "claude", task: "x", workdir });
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
  const a = await launch(ctx, { provider: "claude", task: "x", workdir });
  const b = await launch(ctx, { provider: "neon", task: "y", workdir });
  const c2: Ctx = { ...ctx, driver: slow };
  await Promise.all([wait(c2, a.id), wait(c2, b.id)]);
  assert.equal(peak, 2);
});

test("cancel closes the pane and keeps files", async () => {
  const { ctx, calls, workdir } = setup((a) => (a[0] === "launch" ? { stdout: "block:w1\n" } : {}));
  const job = await launch(ctx, { provider: "codex", task: "x", workdir });
  const after = await cancel(ctx, job.id);
  assert.equal(after.status, "cancelled");
  assert.deepEqual(calls.at(-1), ["close", "block:w1"]);
  assert.ok(readFileSync(briefPath(job), "utf8").length > 0);
});
