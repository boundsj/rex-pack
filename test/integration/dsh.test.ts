// DeepSeek Harness: what its one-process-per-turn headless mode needs beyond the shared provider contract.
import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { HostSpec } from "../../src/protocol/host.ts";
import type { SessionEvent } from "../../src/protocol/session.ts";
import { DshSession } from "../../src/providers/dsh.ts";
import { classifyDshError } from "../../src/providers/errors.ts";
import type { OpenPane, Rex } from "../../src/rex.ts";
import { Job } from "../../src/store.ts";
import { HostTransport } from "../../src/transports/host.ts";
import { resolveWorker } from "../../src/workers.ts";
import { until } from "../helpers/until.ts";

const FAKE_DSH = fileURLToPath(new URL("../helpers/fake-dsh.ts", import.meta.url));
const HOST = fileURLToPath(new URL("../../src/host/main.ts", import.meta.url));
const ARTIFACTS = fileURLToPath(new URL("../../.agent-artifacts", import.meta.url));
/** The host gives interrupt() and close() this long each, then stops waiting. */
const HOST_DEADLINE_MS = 5_000;
/** Every credential in the fake's leaky text, without the words around it. */
const LEAKED =
  /opaque-env-value-1|opaque-bearer-2|url-password-3|url-query-4|fake5abcdefgh|opaque6prose7value|fake8abcdefgh/;
const SESSION = "0199f0a0-0000-7000-8000-000000000001";
const opts = { timeout: 30_000 };

type Timings = ConstructorParameters<typeof DshSession>[2];
type Launch = {
  args: string[];
  task: string;
  resume?: string;
  overlay: { path: string; mode: number; body: unknown } | null;
  env: { home: string | null };
};
type Of<T extends SessionEvent["type"]> = Extract<SessionEvent, { type: T }>;

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A folder outside every temp folder, which dsh's sandbox can write and host state must therefore avoid. */
function outsideTemp(t: TestContext, prefix: string): string {
  const existed = existsSync(ARTIFACTS);
  mkdirSync(ARTIFACTS, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(ARTIFACTS, prefix)));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    if (!existed && readdirSync(ARTIFACTS).length === 0) rmdirSync(ARTIFACTS);
  });
  return dir;
}

/** `stop` ends whatever the test started; only then is a command that is still running a failure. */
function folders(t: TestContext, scenario: string, stop: () => Promise<unknown>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-dsh-")));
  const [workdir, jobDir, hostDir] = [join(root, "work"), join(root, "job"), join(root, "host")];
  for (const dir of [workdir, jobDir, hostDir]) mkdirSync(dir);
  const command = join(root, "dsh");
  const fake = (job: string) => [process.execPath, FAKE_DSH, scenario, root, job].map(quote).join(" ");
  const install = (job: string) => writeFileSync(command, `#!/bin/sh\nexec ${fake(job)} "$@"\n`, { mode: 0o755 });
  install(jobDir);
  const commandPid = () =>
    until(
      () => Number(attempt(() => readFileSync(join(root, "command.pid"), "utf8"))) || undefined,
      "the command",
      8_000,
    );
  const sigterms = () => attempt(() => readFileSync(join(root, "sigterms"), "utf8"))?.length ?? 0;
  t.after(async () => {
    await stop();
    const pid = Number(attempt(() => readFileSync(join(root, "command.pid"), "utf8")));
    const left = pid > 0 && alive(pid);
    if (left) process.kill(pid, "SIGKILL");
    rmSync(root, { recursive: true, force: true });
    assert.equal(left, false, "the command dsh started outlived the test");
  });
  const launches = (): Launch[] => {
    const log = join(root, "launches.jsonl");
    return existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  };
  return { root, workdir, jobDir, hostDir, command, install, launches, commandPid, sigterms };
}

function session(t: TestContext, scenario = "default", fields: Partial<HostSpec> = {}, timings: Timings = {}) {
  const dirs = folders(t, scenario, () => dsh.close());
  const spec: HostSpec = {
    ...{ version: 1, jobId: "dsh", stateDir: dirs.root, hostDir: dirs.hostDir, jobDir: dirs.jobDir },
    ...{ workdir: dirs.workdir, provider: "dsh", command: dirs.command, model: null, effort: null },
    ...{ approvals: "auto", configHome: dirs.root, configDirEnv: null, cliDecisions: false },
    trust: { folder: true, hooks: false, reason: "fixture" },
    retry: { usageLimits: true, afterInterruption: true },
    archiveThreads: true,
    epoch: 1,
    ...fields,
  };
  const events: SessionEvent[] = [];
  const dsh = new DshSession(
    spec,
    {
      emit: (event) => events.push(event),
      request: () => assert.fail("dsh never asks"),
      policyDecision: () => assert.fail("dsh never asks"),
    },
    timings,
  );
  const of = <T extends SessionEvent["type"]>(type: T) => events.filter((e): e is Of<T> => e.type === type);
  let turns = 0;
  const start = async (task: string) => (await dsh.startTurn(++turns, task, randomUUID())).nativeTurnId;
  const ended = (id: string) =>
    until(() => of("turn.ended").find((e) => e.nativeTurnId === id), "the turn's end", 8_000);
  const turn = async (task: string) => ended(await start(task));
  return { ...dirs, dsh, events, of, start, ended, turn };
}

test("dsh: a follow-up runs in a new process that resumes the session, after the last one is gone", opts, async (t) => {
  // The fake holds a lock until it exits, so two processes at once would fail the second turn.
  const h = session(t, "slow-exit");
  await h.dsh.open();
  assert.equal((await h.turn("first 'quoted' task\nwith lines")).status, "completed");
  assert.equal((await h.turn("second")).status, "completed");
  const [first, second] = h.launches();
  assert.equal(first?.task, "first 'quoted' task\nwith lines");
  assert.equal(first?.resume, undefined);
  assert.equal(second?.resume, SESSION);
  assert.equal(h.of("session.identified").length, 1);
  assert.equal(h.of("spawned").length, 2);
  assert.deepEqual(h.of("exited"), [], "the host reads `exited` as the end of the session");
});

test("dsh: startTurn confirms the task and refuses a second live turn", opts, async (t) => {
  const h = session(t);
  await assert.rejects(h.dsh.startTurn(1, "too early", "c0"), { class: "transport" });
  await h.dsh.open();
  await assert.rejects(h.dsh.open(), { class: "transport" });
  const started = await h.dsh.startTurn(1, "block", "c1");
  assert.equal(started.nativeTurnId, "c1");
  assert.equal(started.confirmed, true);
  assert.equal(started.effective?.sessionId, SESSION);
  await assert.rejects(h.dsh.startTurn(2, "again", "c2"), /already active/);
});

for (const [model, effort, config] of [
  ["deepseek-pro", null, { provider: "deepseek-official", model: "deepseek-pro" }],
  ["router/vendor/model", "max", { provider: "router", model: "vendor/model", reasoningEffort: "max" }],
] as const) {
  test(`dsh: model ${model} reaches dsh in a private overlay`, opts, async (t) => {
    const h = session(t, "default", { model, effort });
    const ready = await h.dsh.open();
    assert.equal(ready.model, model);
    await h.turn("go");
    await h.turn("again");
    const overlays = h.launches().map((launch) => launch.overlay);
    assert.equal(overlays.length, 2);
    const body = [{ id: "agent-default-model", config }];
    for (const overlay of overlays) {
      assert.deepEqual([overlay?.mode, overlay?.body], [0o600, body]);
      assert.equal(dirname(overlay?.path ?? ""), h.hostDir);
    }
    assert.notEqual(overlays[0]?.path, overlays[1]?.path, "each turn creates its own file");
    await until(() => readdirSync(h.hostDir).length === 0 || undefined, "the overlays to be removed", 5_000);
  });
}

test("dsh: the model overlay is never written through a file or link that was already there", opts, async (t) => {
  const h = session(t, "default", { model: "deepseek-pro" });
  const victim = join(h.root, "victim");
  writeFileSync(victim, "untouched", { mode: 0o644 });
  symlinkSync(victim, join(h.hostDir, "dsh-model.yml"));
  await h.dsh.open();
  assert.equal((await h.turn("go")).status, "completed");
  assert.equal(h.launches()[0]?.overlay?.mode, 0o600);
  assert.equal(readFileSync(victim, "utf8"), "untouched");
});

test("dsh: without a model the user's own default stands", opts, async (t) => {
  const h = session(t, "default", { configDirEnv: "/custom/dsh-home" });
  await h.dsh.open();
  await h.turn("go");
  assert.equal(h.launches()[0]?.overlay, null);
  assert.equal(h.launches()[0]?.env.home, "/custom/dsh-home");
});

for (const [name, fields] of [
  ["an effort without a model", { effort: "high" }],
  ["a provider without a model", { model: "router/" }],
  ["a model without a provider", { model: "/model" }],
] as const) {
  test(`dsh: ${name} is refused before anything runs`, opts, async (t) => {
    const h = session(t, "default", fields);
    await assert.rejects(h.dsh.open(), { class: "model_unavailable" });
    assert.deepEqual(h.events, []);
  });
}

test("dsh: workers take a model without a flag, and can't ask first", () => {
  const worker = resolveWorker("dsh", { workers: { dsh: { model: "deepseek-pro", effort: "max" } } });
  assert.equal(worker.adapter.name, "dsh");
  assert.equal(worker.transport, "structured");
  assert.equal(resolveWorker("deepseek", {}).adapter.name, "dsh");
  assert.throws(() => resolveWorker("dsh", { workers: { dsh: { approvals: "ask" } } }), /ask/);
});

test("dsh: interrupt lets dsh stop its own command, and the session goes on", opts, async (t) => {
  const h = session(t);
  await h.dsh.open();
  const id = await h.start("block");
  const command = await h.commandPid();
  await h.dsh.interrupt();
  const end = await h.ended(id);
  assert.equal(end.status, "interrupted", "the error dsh reports about its own shutdown is not a failure");
  assert.equal(alive(command), false);
  assert.equal(h.sigterms(), 1);
  assert.equal((await h.turn("carry on")).status, "completed");
  assert.equal(h.launches().at(-1)?.resume, SESSION);
  assert.deepEqual([...h.of("notice"), ...h.of("spawn.unverified")], []);
});

test("dsh: a cleanup that takes too long gets a second SIGTERM, which dsh acts on at once", opts, async (t) => {
  const h = session(t, "slow-cleanup", {}, { stopMs: 300 });
  await h.dsh.open();
  const id = await h.start("block");
  const command = await h.commandPid();
  await h.dsh.interrupt();
  assert.equal(h.sigterms(), 2);
  assert.equal(alive(command), false);
  assert.equal((await h.ended(id)).status, "interrupted");
  assert.deepEqual(h.of("spawn.unverified"), []);
});

test(
  "dsh: interrupt kills a dsh that ignores SIGTERM, and its command, within the host's deadline",
  opts,
  async (t) => {
    // The default timings, because they are what has to fit.
    const h = session(t, "stubborn");
    await h.dsh.open();
    const id = await h.start("block");
    const command = await h.commandPid();
    const pid = h.of("spawned")[0]?.pid ?? 0;
    assert.ok(alive(pid) && alive(command));
    const from = performance.now();
    await h.dsh.interrupt();
    const took = performance.now() - from;
    assert.ok(took < HOST_DEADLINE_MS - 250, `took ${Math.round(took)}ms`);
    assert.deepEqual([alive(pid), alive(command)], [false, false], "both are gone once interrupt() returns");
    assert.equal((await h.ended(id)).status, "interrupted");
    assert.deepEqual([...h.of("notice"), ...h.of("spawn.unverified")], []);
  },
);

test("dsh: a stop that can't be confirmed says so", opts, async (t) => {
  // With no time to look again, the kill is sent but nothing shows that it worked.
  const h = session(t, "stubborn", {}, { stopMs: 200, killMs: 0 });
  await h.dsh.open();
  await h.start("block");
  const command = await h.commandPid();
  await h.dsh.interrupt();
  assert.equal(h.of("spawn.unverified").length, 1, "the host saves this as an unconfirmed exit");
  assert.match(h.of("notice")[0]?.text ?? "", /Could not confirm .* every command/);
  await until(() => !alive(command) || undefined, "the command to stop", 2_000);
});

test("dsh: a crash fails its turn with dsh's reason, and the next turn resumes", opts, async (t) => {
  const h = session(t);
  await h.dsh.open();
  const end = await h.turn("crash");
  assert.equal(end.status, "failed");
  assert.equal(end.failure?.class, "transport");
  assert.match(end.failure?.message ?? "", /exit code 19: out of memory/);
  rmSync(join(h.root, "dsh.lock"), { force: true });
  assert.equal((await h.turn("carry on")).status, "completed");
  assert.equal(h.launches().at(-1)?.resume, SESSION);
});

test("dsh: a malformed record fails the turn and stops the process", opts, async (t) => {
  const h = session(t, "default", {}, { stopMs: 200 });
  await h.dsh.open();
  const end = await h.turn("garbage");
  assert.equal(end.status, "failed");
  assert.equal(end.failure?.class, "transport");
  const pid = h.of("spawned")[0]?.pid ?? 0;
  await until(() => !alive(pid) || undefined, "dsh to be gone", 5_000);
});

test("dsh: a process that lingers after its turn is stopped before the next one", opts, async (t) => {
  const h = session(t, "never-exits", {}, { exitMs: 100, stopMs: 500 });
  await h.dsh.open();
  assert.equal((await h.turn("one")).status, "completed");
  const pid = h.of("spawned")[0]?.pid ?? 0;
  await until(() => !alive(pid) || undefined, "dsh to be gone", 5_000);
  rmSync(join(h.root, "dsh.lock"), { force: true });
  assert.equal((await h.turn("two")).status, "completed");
});

test("dsh: a turn whose session never starts fails in time", opts, async (t) => {
  const h = session(t, "no-session", {}, { startMs: 1_500, stopMs: 200 });
  await h.dsh.open();
  await assert.rejects(h.start("hello"), { class: "transport" });
  const pid = h.of("spawned")[0]?.pid ?? 0;
  await until(() => !alive(pid) || undefined, "dsh to be gone", 5_000);
});

test("dsh: a session dsh no longer has rejects the turn with its reason", opts, async (t) => {
  const h = session(t);
  await h.dsh.open();
  await h.turn("one");
  await assert.rejects(h.start("lost"), /does not exist/);
  assert.equal(h.of("turn.ended").length, 1);
});

test("dsh: close() while a turn is live ends it, and no turn follows", opts, async (t) => {
  const h = session(t);
  await h.dsh.open();
  const id = await h.start("block");
  await h.commandPid();
  await h.dsh.close();
  assert.equal((await h.ended(id)).status, "interrupted");
  assert.equal(h.dsh.isUsable(), false);
  await assert.rejects(h.start("more"), { class: "transport" });
});

for (const [name, task, expected] of [
  ["whole from final when dsh cut it", "long", [`${"x".repeat(9_000)} the end`]],
  ["marked when dsh cut it and moved on", "cut", [/^x{8192}\n\[dsh cut this message short\]$/, "a later message"]],
  ["taken from final when nothing else carried it", "silent", ["only in final"]],
  ["sent once when final repeats it", "hello", ["reply to: hello"]],
] as const) {
  test(`dsh: a message is ${name}`, opts, async (t) => {
    const h = session(t);
    await h.dsh.open();
    assert.equal((await h.turn(task)).status, "completed");
    const texts = h.of("message").map((e) => e.text);
    assert.equal(texts.length, expected.length);
    expected.forEach((want, i) => {
      if (typeof want === "string") assert.equal(texts[i], want);
      else assert.match(texts[i] ?? "", want);
    });
    assert.ok(!JSON.stringify(h.events).includes("private reasoning"), "thinking stays out of the log");
  });
}

test("dsh: tool events carry kind, paths and the exit code from dsh's trailer", opts, async (t) => {
  const h = session(t);
  await h.dsh.open();
  await h.turn("tools");
  const done = (id: string) => h.of("tool").find((e) => e.id === id && e.status !== "started");
  const begun = (id: string) => h.of("tool").find((e) => e.id === id && e.status === "started");
  assert.equal(begun("t1")?.kind, "test");
  assert.deepEqual([done("t1")?.status, done("t1")?.exitCode], ["completed", 0]);
  assert.deepEqual([done("t2")?.status, done("t2")?.exitCode], ["failed", 3]);
  assert.deepEqual([done("t3")?.status, done("t3")?.noMatches], ["completed", true]);
  assert.deepEqual([done("t4")?.status, done("t4")?.exitCode], ["completed", undefined]);
  assert.deepEqual(begun("t4")?.paths, ["/work/a.ts"]);
  assert.equal(done("t5")?.status, "failed");
  assert.equal(h.of("tool").length, 10, "a result without a call is dropped");
});

for (const [kind, expected, retryable] of [
  ["auth", "sign_in", false],
  ["credential", "sign_in", false],
  ["quota", "usage_limit", false],
  ["rate", "usage_limit", true],
  ["model", "model_unavailable", false],
  ["effort", "model_unavailable", false],
  ["busy", "overloaded", true],
  ["network", "transport", true],
  ["context", "provider", false],
  ["http401", "sign_in", false],
  ["http404", "model_unavailable", false],
  ["http429", "usage_limit", true],
  ["http503", "overloaded", true],
] as const) {
  test(`dsh: a ${kind} failure is ${expected}`, opts, async (t) => {
    const h = session(t);
    await h.dsh.open();
    const end = await h.turn(`fail ${kind}`);
    assert.equal(end.status, "failed");
    assert.deepEqual([end.failure?.class, end.failure?.retryable], [expected, retryable], JSON.stringify(end));
  });
}

test("dsh: an error event, an early stop and an abort each end the turn", opts, async (t) => {
  const h = session(t);
  await h.dsh.open();
  const error = await h.turn("error");
  assert.deepEqual([error.status, error.failure?.message], ["failed", "the session store is read-only"]);
  const typed = (await h.turn("typed-error")).failure;
  assert.deepEqual([typed?.class, typed?.code, typed?.retryable], ["usage_limit", "RATE_LIMIT", true]);
  const coded = (await h.turn("coded-error")).failure;
  assert.deepEqual([coded?.class, coded?.code, coded?.retryable], ["overloaded", "HTTP_503", true]);
  const stop = await h.turn("stop max_steps");
  assert.equal(stop.status, "failed");
  assert.match(stop.failure?.message ?? "", /max_steps/);
  assert.equal((await h.turn("stop aborted")).status, "interrupted");
});

test("dsh: open explains a dsh that can't run headless turns", opts, async (t) => {
  const code = "dsh_headless_unavailable";
  await assert.rejects(session(t, "old").dsh.open(), { class: "provider", code, message: /lacks --approval-policy/ });
  // Real dsh lists --patch only in the launcher's help, and it matters only when a model is set.
  const model = { model: "deepseek-pro" };
  await assert.rejects(session(t, "no-patch", model).dsh.open(), { class: "provider", code, message: /lacks --patch/ });
  await session(t, "no-patch").dsh.open();
  await session(t, "default", model).dsh.open();
  await assert.rejects(session(t, "bad-env").dsh.open(), { code, message: /\.env sets "PATH"/ });
  await assert.rejects(session(t, "hung-help", {}, { probeMs: 1_000 }).dsh.open(), { code, message: /timed out/ });
  const missing = session(t, "default", { command: "/nonexistent/dsh" });
  await assert.rejects(missing.dsh.open(), { class: "not_installed" });
});

for (const task of ["fail leak", "leaky-error", "leaky-crash"]) {
  test(`dsh: a turn that ends in "${task}" reports no credential`, opts, async (t) => {
    const h = session(t);
    await h.dsh.open();
    const { failure } = await h.turn(task);
    assert.doesNotMatch(JSON.stringify(h.events), LEAKED);
    assert.match(failure?.message ?? "", /request to https:\/\/api\.example\/v1 .*refused.* for model deepseek-pro/);
    assert.equal(failure?.code, null, "a code that looks like a key is dropped");
  });
}

test("dsh: a stderr tail that starts inside a credential is not quoted", opts, async (t) => {
  const h = session(t);
  await h.dsh.open();
  const end = await h.turn("long-crash");
  assert.match(end.failure?.message ?? "", /exit code 19/);
  assert.doesNotMatch(JSON.stringify(h.events), /tail-cut-9/);
});

/** A job in the real host process, with its state where production keeps it: outside the temp folders. */
function hostJob(t: TestContext, scenario = "default") {
  const panes = new Map<string, { child: ChildProcessWithoutNullStreams; listed: boolean }>();
  const running = (child?: ChildProcessWithoutNullStreams) => child?.exitCode === null && child.signalCode === null;
  const state = outsideTemp(t, "dsh-host-");
  const h = folders(t, scenario, async () => {
    await transport.stop(job).catch(() => undefined);
    for (const { child } of panes.values()) if (running(child)) child.kill("SIGKILL");
  });
  const id = `dsh-${randomUUID().slice(0, 8)}`;
  const jobDir = join(state, "jobs", id);
  mkdirSync(jobDir, { recursive: true });
  h.install(jobDir);
  const rex: Rex = {
    async open(o: OpenPane) {
      const block = `pane-${panes.size + 1}`;
      panes.set(block, {
        child: spawn(o.command, o.args, { cwd: o.dir, env: { PATH: process.env.PATH ?? "" } }),
        listed: true,
      });
      return block;
    },
    status: async () => null,
    alive: async (block) => running(panes.get(block)?.child),
    screen: async () => "",
    type: async () => undefined,
    key: async () => undefined,
    close: async (block) => {
      const pane = panes.get(block);
      if (!pane) return;
      pane.listed = false;
      if (running(pane.child)) pane.child.kill("SIGHUP");
    },
    exists: async (block) => panes.get(block)?.listed ?? false,
    lookup: async (block) => (panes.get(block)?.listed ? "open" : "gone"),
    changed: async () => undefined,
  };
  const transport = new HostTransport(rex, state);
  const at = { created_at: new Date().toISOString(), sent_at: null, finished_at: null };
  const job = Job.parse({
    ...{ id, job_dir: jobDir, workdir: h.workdir, label: id, provider: "dsh", parent_block: "parent" },
    ...{ block_id: null, model: "cli-default", status: "launching", detail: null, transport: "host", ...at },
  });
  const launch = () =>
    transport.launch(job, {
      worker: resolveWorker("dsh", { workers: { dsh: { command: h.command } } }),
      ...{ trust: true, trustHooks: false, timeoutMs: 20_000, anchor: "parent", split: "right" },
      opened: (block) => {
        job.block_id = block;
      },
    });
  const send = async (text: string) => {
    const commandId = randomUUID();
    const { turn } = await transport.send(job, text, commandId);
    return { ...job, turn, status: "running", command_id: commandId } as const;
  };
  const turn = async (text: string) => transport.wait(await send(text), { timeoutMs: 20_000 });
  const log = () => readFileSync(join(state, "hosts", id, "events.jsonl"), "utf8");
  const pids = () => transport.events(job).flatMap((e) => (e.type === "provider.spawned" ? [e.pid] : []));
  return { ...h, state, jobDir, transport, job, launch, send, turn, log, pids };
}

test("dsh: a host job runs a turn and a follow-up, and stops cleanly", { timeout: 60_000 }, async (t) => {
  const h = hostJob(t);
  const launched = await h.launch();
  assert.equal(launched.ok, true, JSON.stringify(launched));
  for (const text of ["first", "second"]) {
    const outcome = await h.turn(text);
    assert.equal(outcome.status, "done", JSON.stringify(outcome));
    assert.match(readFileSync(join(h.jobDir, "result.md"), "utf8"), new RegExp(text));
  }
  assert.deepEqual(
    h.launches().map(({ resume }) => resume),
    [undefined, SESSION],
  );
  assert.equal(h.pids().length, 2, "each turn logged its own process");
  assert.equal(await h.transport.stop(h.job), "closed");
  assert.ok(h.pids().every((pid) => !alive(pid)));
});

test("dsh: the host stops a stubborn dsh and its command before its own deadline", { timeout: 60_000 }, async (t) => {
  const h = hostJob(t, "stubborn");
  assert.equal((await h.launch()).ok, true);
  await h.send("block");
  const command = await h.commandPid();
  const from = Date.now();
  assert.equal(await h.transport.stop(h.job), "closed");
  const ended = h.transport.events(h.job).find((e) => e.type === "turn.ended");
  assert.equal(ended?.type === "turn.ended" && ended.status, "interrupted");
  const took = Date.parse(ended?.at ?? "") - from;
  assert.ok(took < HOST_DEADLINE_MS, `the host gave up waiting: the turn ended after ${took}ms`);
  assert.deepEqual([...h.pids(), command].filter(alive), []);
});

test("dsh: the host saves no credential from a failed start", { timeout: 60_000 }, async (t) => {
  const h = hostJob(t, "leaky-help");
  const launched = await h.launch();
  assert.equal(launched.ok, false);
  assert.match(h.log(), /"type":"session\.failed".*Could not use dsh's headless mode: request to https:/);
  assert.doesNotMatch(h.log() + JSON.stringify(launched), LEAKED);
});

test("dsh: the host saves no credential from a failed turn", { timeout: 60_000 }, async (t) => {
  const h = hostJob(t);
  assert.equal((await h.launch()).ok, true);
  for (const task of ["fail leak", "leaky-error", "leaky-crash"]) {
    const outcome = await h.turn(task);
    assert.equal(outcome.status, "error", JSON.stringify(outcome));
    assert.doesNotMatch(JSON.stringify(outcome), LEAKED);
  }
  assert.equal(h.log().match(/"type":"turn\.ended"[^\n]*for model deepseek-pro/g)?.length, 3);
  assert.doesNotMatch(h.log(), LEAKED);
});

test("dsh: credential-shaped error codes are dropped before persisting", () => {
  const secretCode = `pk_${"live"}_${"a".repeat(24)}`;
  const failure = classifyDshError({ code: secretCode, message: "provider failed" });
  assert.equal(failure.code, null);
  assert.equal(classifyDshError({ code: "RATE_LIMIT", message: "slow down" }).code, "RATE_LIMIT");
});

test("dsh: the host refuses state in a temp folder, which dsh's sandbox can write", opts, (t) => {
  const outside = outsideTemp(t, "dsh-roots-");
  const shared = realpathSync(mkdtempSync(join("/tmp", "rex-pack-dsh-state-")));
  t.after(() => rmSync(shared, { recursive: true, force: true }));
  const start = (state: string, TMPDIR: string) => {
    const hostDir = join(state, "hosts", "job");
    const [workdir, jobDir] = [join(outside, "work"), join(state, "jobs", "job")];
    for (const dir of [hostDir, workdir, jobDir]) mkdirSync(dir, { recursive: true });
    const file = join(hostDir, "spec.json");
    const spec = {
      ...{ version: 1, jobId: "job", stateDir: state, hostDir, jobDir, workdir, provider: "dsh" },
      ...{ command: "/nonexistent/dsh", model: null, effort: null, configHome: outside, configDirEnv: null },
      ...{ trust: { folder: true, hooks: true, reason: "fixture" }, cliDecisions: false },
    };
    writeFileSync(file, JSON.stringify(spec));
    const env = { PATH: process.env.PATH ?? "", TMPDIR };
    const host = spawnSync(process.execPath, [HOST, "--spec", file], { encoding: "utf8", env, timeout: 20_000 });
    return { status: host.status, stderr: host.stderr, started: existsSync(join(hostDir, "events.jsonl")) };
  };
  const own = join(outside, "tmp");
  mkdirSync(own);
  for (const [state, tmp, root] of [
    [shared, own, realpathSync("/tmp")],
    [join(own, "state"), own, own],
  ] as const) {
    const { status, stderr, started } = start(state, tmp);
    assert.deepEqual([status, started], [1, false], stderr);
    assert.ok(stderr.includes(`host state is inside writable root ${root}`), stderr);
  }
});
