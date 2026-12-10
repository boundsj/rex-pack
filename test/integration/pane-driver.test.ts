// The pane driver against real processes: PaneTransport and cliRex drive the fake `rex` CLI, whose
// panes run a small interactive CLI written below; the claude preflight is the real one.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { cliRex } from "../../src/rex.ts";
import { Job } from "../../src/store.ts";
import { PaneTransport } from "../../src/transports/pane.ts";
import { probePaneActivity } from "../../src/transports/pane-activity.ts";
import { type Dispatch, PromptStopped, realClock } from "../../src/transports/pane-driver.ts";
import { resolveWorker } from "../../src/workers.ts";
import { fakeRexCli } from "../helpers/fake-rex-cli.ts";

// The fake agent CLI: argv[2] is its config, the rest are the worker args rex-pack passed.
const PANE_CLI = String.raw`
import { appendFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, join } from "node:path";
const cfg = JSON.parse(process.argv[2]);
const args = process.argv.slice(3);
if (args[0] === "auth") {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" }));
  process.exit(0);
}
const log = (ev) => appendFileSync(cfg.log, JSON.stringify({ at: Date.now(), ...ev }) + "\n");
log({ ev: "start", apiKey: "ANTHROPIC_API_KEY" in process.env });
const jobDir = args[args.indexOf("--add-dir") + 1];
const out = (s) => process.stdout.write(s);
const status = (rec) => spawnSync("rex", ["fake", "set-status", "-b", process.env.REX_BLOCK], {
  input: JSON.stringify([{ app: cfg.app, effective_app: cfg.app, updated_at: new Date().toISOString(), ...rec }]),
});
let mode = "boot";
let line = "";
let pending = null;
let hangAfterApproval = false;
let stuckAfterApproval = false;
const ready = () => { mode = "ready"; log({ ev: "footer" }); out("\n".repeat(41) + "> \n? for shortcuts\n"); };
out("Booting...\n");
if (cfg.trustDir) {
  mode = "trust";
  out("Do you trust the files in this folder?\n\n" + cfg.trustDir + "\n\n❯ 1. Yes, I trust this folder\n  2. No, exit\n");
} else setTimeout(ready, cfg.footerDelayMs ?? 0);
function submit(text) {
  log({ ev: "submit", text });
  out("\n");
  status({ state: "working" });
  if (text.startsWith("ask ") || text.startsWith("askhang ") || text.startsWith("askstuck ")) {
    hangAfterApproval = text.startsWith("askhang ");
    stuckAfterApproval = text.startsWith("askstuck ");
    const path = text.slice(text.indexOf(" ") + 1);
    return setTimeout(() => {
      mode = "approve";
      pending = path;
      out("\nDo you want to create " + basename(path) + "?\n❯ 1. Yes\n  2. No\n");
      status({ state: "blocked", kind: "permission", msg: "Approve WriteFile: Write: " + path });
    }, 200);
  }
  if (text === "crash") return setTimeout(() => process.exit(3), 200);
  if (text === "hang") return;
  setTimeout(() => {
    if (text === "report") writeFileSync(join(jobDir, "result.md"), "REPORT\n");
    status({ state: "idle" });
  }, 1200);
}
process.stdin.on("data", (d) => {
  // The fake rex types a key name it does not know, such as the driver's "enter", as text.
  for (const ch of String(d).replaceAll("enter", "\n")) {
    if (ch !== "\n") { line += ch; out(ch); continue; }
    log({ ev: "enter", mode });
    if (mode === "trust") { log({ ev: "trust" }); setTimeout(ready, cfg.footerDelayMs ?? 0); mode = "boot"; }
    else if (mode === "approve") {
      writeFileSync(pending, "APPROVED\n");
      mode = "ready";
      // askstuck: the Enter lands but the status record stays the same blocked prompt.
      if (hangAfterApproval) status({ state: "working" });
      else if (stuckAfterApproval) log({ ev: "stuck" });
      else {
        out("\nwrote " + pending + "\n");
        status({ state: "idle" });
      }
    } else if (mode === "ready") submit(line.trim());
    line = "";
  }
});
`;

interface PaneCfg {
  footerDelayMs?: number;
  /** The folder the trust dialog names; "workdir" means the job's own. */
  trustDir?: string;
}

/** A stop record shared with the driver: one lock around stop recording and each submitting keystroke. */
function stopGate() {
  let stopped = false;
  let active = 0;
  let checkedInside = false;
  let chain: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work);
    chain = run.catch(() => undefined);
    return run;
  };
  const dispatch: Dispatch = <T>(work: () => Promise<T>) =>
    enqueue(async () => {
      active++;
      try {
        return await work();
      } finally {
        active--;
      }
    });
  return {
    dispatch,
    isStopped: () => {
      if (active) checkedInside = true;
      return stopped;
    },
    recordStop: () =>
      dispatch(async () => {
        stopped = true;
      }),
    /** Holds the section from now until `wait` settles, then records the stop before releasing it. */
    recordStopAfter: (wait: () => Promise<void>) =>
      enqueue(async () => {
        await wait();
        stopped = true;
      }),
    checkedInside: () => checkedInside,
  };
}

function rig(t: TestContext) {
  const fake = fakeRexCli(t);
  const parent = fake.addSession("parent");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-pane-driver-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, "pane-cli.mjs");
  writeFileSync(script, PANE_CLI);
  const gate = stopGate();
  const rexFor = (env: NodeJS.ProcessEnv = {}) =>
    cliRex(parent.blockId, { rexBin: fake.rexBin, env: fake.env({ REX_BLOCK: parent.blockId, ...env }) });
  const transportFor = (env: NodeJS.ProcessEnv = {}) =>
    new PaneTransport(rexFor(env), realClock, gate.isStopped, () => gate.dispatch);
  const transport = transportFor();
  let n = 0;
  const newJob = (provider: "agy" | "claude", cfg: PaneCfg = {}) => {
    const id = `job${++n}`;
    const [workdir, jobDir] = [join(root, `${id}-work`), join(root, "jobs", id)];
    mkdirSync(workdir, { recursive: true });
    mkdirSync(jobDir, { recursive: true });
    const log = join(root, `${id}.log`);
    const trustDir = cfg.trustDir === "workdir" ? workdir : cfg.trustDir;
    const config = JSON.stringify({ ...cfg, trustDir, log, app: provider === "agy" ? "antigravity" : "claude-code" });
    const bin = join(root, `${id}-cli`);
    const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    writeFileSync(bin, `#!/bin/sh\nexec ${q(process.execPath)} ${q(script)} ${q(config)} "$@"\n`, { mode: 0o755 });
    const job = Job.parse({
      id,
      parent_block: parent.blockId,
      block_id: null,
      provider,
      model: "cli-default",
      label: id,
      workdir,
      job_dir: jobDir,
      status: "launching",
      detail: null,
      created_at: new Date().toISOString(),
      sent_at: null,
      finished_at: null,
    });
    const lines = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
    const events = (): Array<{ ev: string; at: number; [k: string]: unknown }> => lines().map((l) => JSON.parse(l));
    return { job, bin, events };
  };
  const launch = async (j: ReturnType<typeof newJob>, opts: { trust?: boolean; via?: PaneTransport } = {}) => {
    const config = { workers: { [j.job.provider]: { transport: "pane" as const } } };
    const outcome = await (opts.via ?? transport).launch(j.job, {
      worker: resolveWorker(j.job.provider, config),
      anchor: parent.blockId,
      split: "right",
      opened: () => undefined,
      trust: opts.trust ?? false,
      trustHooks: false,
      located: j.bin,
      timeoutMs: 15_000,
    });
    if (outcome.block) j.job.block_id = outcome.block;
    return outcome;
  };
  const send = async (j: ReturnType<typeof newJob>, text: string) => {
    const { sentAt } = await transport.send(j.job, text, "cmd");
    Object.assign(j.job, { sent_at: new Date(sentAt).toISOString(), status: "running" });
  };
  const keysTo = (block: string) => fake.calls().filter((c) => c.args[0] === "send-key" && c.args.includes(block));
  const probe = (j: ReturnType<typeof newJob>) => probePaneActivity(rexFor(), j.job, () => Date.now());
  return { fake, root, gate, transport, transportFor, newJob, launch, send, keysTo, rexFor, probe };
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}

// Each test has its own fake Rex and panes, so they run side by side.
suite("pane driver", { concurrency: true }, () => {
  test("startup waits for the ready footer before anything is typed", async (t) => {
    const r = rig(t);
    const j = r.newJob("agy", { footerDelayMs: 1200 });
    const launched = await r.launch(j);
    const returnedAt = Date.now();
    assert.equal(launched.ok, true);
    const footer = j.events().find((e) => e.ev === "footer");
    assert.ok(footer && footer.at <= returnedAt, "launch returned only after the footer was drawn");
    assert.ok(existsSync(join(j.job.job_dir, "launch.log")));
    await r.send(j, "report");
    await until(() => j.events().some((e) => e.ev === "submit"), "submitted prompt");
    const submit = j.events().find((e) => e.ev === "submit");
    assert.equal(submit?.text, "report");
    assert.ok(submit.at >= footer.at);
  });

  test("--trust confirms only a trust dialog that names the job's folder", async (t) => {
    const r = rig(t);
    const mine = r.newJob("agy", { trustDir: "workdir" });
    const other = r.newJob("agy", { trustDir: join(r.root, "elsewhere") });
    const [ok, refused] = await Promise.all([r.launch(mine, { trust: true }), r.launch(other, { trust: true })]);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(mine.events().filter((e) => e.ev === "trust").length, 1);
    assert.equal(refused.ok, false);
    assert.equal(!refused.ok && refused.status, "blocked");
    assert.match(refused.detail ?? "", /doesn't name/);
    assert.equal(other.events().filter((e) => e.ev === "enter").length, 0);
    assert.equal(r.keysTo(refused.block ?? "").length, 0);
  });

  test("a stop recorded while the prompt is typed wins over the submitting Enter", async (t) => {
    const r = rig(t);
    const j = r.newJob("agy");
    assert.equal((await r.launch(j)).ok, true);
    const block = j.job.block_id ?? "";
    const sending = r.transport.send(j.job, "report", "cmd");
    const stopping = r.gate.recordStopAfter(() => until(() => r.fake.screen(block).endsWith("report"), "typed prompt"));
    await Promise.all([stopping, assert.rejects(sending, PromptStopped)]);
    assert.ok(r.gate.checkedInside(), "the final stop check ran inside the dispatch section");
    await sleep(200);
    assert.equal(r.keysTo(block).length, 0);
    assert.equal(j.events().filter((e) => e.ev === "enter" || e.ev === "submit").length, 0);
  });

  test("a working -> idle status ends the turn: done with result.md, no_result without", async (t) => {
    const r = rig(t);
    const [withReport, without] = [r.newJob("agy"), r.newJob("agy")];
    const launched = await Promise.all([r.launch(withReport), r.launch(without)]);
    assert.ok(launched.every((l) => l.ok));
    await Promise.all([r.send(withReport, "report"), r.send(without, "noreport")]);
    const [done, empty] = await Promise.all([
      r.transport.wait(withReport.job, { timeoutMs: 10_000 }),
      r.transport.wait(without.job, { timeoutMs: 10_000 }),
    ]);
    assert.equal(done.status, "done", done.detail);
    assert.equal(r.transport.report(withReport.job), "REPORT\n");
    assert.equal(empty.status, "no_result", empty.detail);
    assert.match(empty.detail, /without writing .*result\.md/);
  });

  test("a write prompt inside the job folder is approved once; one outside is left to the user", async (t) => {
    const r = rig(t);
    const j = r.newJob("agy");
    assert.equal((await r.launch(j)).ok, true);
    const inside = join(j.job.job_dir, "result.md");
    await r.send(j, `ask ${inside}`);
    const first = await r.transport.wait(j.job, { timeoutMs: 10_000 });
    assert.equal(first.status, "done", first.detail);
    assert.equal(readFileSync(inside, "utf8"), "APPROVED\n");
    const approvals = readFileSync(join(j.job.job_dir, "approvals.log"), "utf8").trim().split("\n");
    assert.equal(approvals.length, 1);
    assert.match(approvals[0] ?? "", new RegExp(`approved write ${inside}$`));
    const handled = readFileSync(join(j.job.job_dir, "approved-prompts.log"), "utf8");
    assert.equal(handled.match(/^sent /gm)?.length, 1);

    const outside = join(r.root, "outside.md");
    await r.send(j, `ask ${outside}`);
    const second = await r.transport.wait(j.job, { timeoutMs: 10_000 });
    assert.equal(second.status, "blocked");
    assert.match(second.detail, new RegExp(`permission: Approve WriteFile: Write: ${outside}`));
    assert.equal(existsSync(outside), false);
    assert.equal(j.events().filter((e) => e.ev === "enter" && e.mode === "approve").length, 1);
  });

  test("time a write prompt waited for approval is not charged as quiet time", async (t) => {
    const r = rig(t);
    const j = r.newJob("agy");
    assert.equal((await r.launch(j)).ok, true);
    const inside = join(j.job.job_dir, "result.md");
    await r.send(j, `askhang ${inside}`);
    const rex = r.rexFor();
    for (let seen = false; !seen; await sleep(25)) {
      seen = (await rex.screen(j.job.block_id ?? "").catch(() => "")).includes("Do you want to create");
    }
    const baseline = await r.probe(j);
    assert.equal(baseline.ok, true);
    await sleep(1200);
    const started = Date.now();
    const outcome = await r.transport.wait(j.job, { timeoutMs: 10_000, stallAfterMs: 800 });
    assert.equal(readFileSync(inside, "utf8"), "APPROVED\n");
    assert.equal(outcome.stalled, true, outcome.detail);
    assert.ok(Date.now() - started >= 800, "the wait stalled on time spent before the approval");
  });

  test("a prompt still blocked after its approval does not hold off the stall forever", async (t) => {
    const r = rig(t);
    const j = r.newJob("agy");
    assert.equal((await r.launch(j)).ok, true);
    const inside = join(j.job.job_dir, "result.md");
    await r.send(j, `askstuck ${inside}`);
    const outcome = await r.transport.wait(j.job, { timeoutMs: 6000, stallAfterMs: 800 });
    assert.equal(readFileSync(inside, "utf8"), "APPROVED\n");
    assert.equal(j.events().filter((e) => e.ev === "enter" && e.mode === "approve").length, 1);
    assert.equal(outcome.stalled, true, outcome.detail);
  });

  test("a Rex outage mid-wait reports stale running, keeps state, and recovers", async (t) => {
    const r = rig(t);
    const j = r.newJob("agy");
    assert.equal((await r.launch(j)).ok, true);
    const block = j.job.block_id ?? "";
    await r.send(j, "hang");
    await until(() => r.fake.read().blocks[block]?.status[0]?.state === "working", "working status");
    r.fake.update((w) => {
      w.up = false;
    });
    const down = await r.transport.wait(j.job, { timeoutMs: 1500 });
    assert.equal(down.status, "running");
    assert.equal(down.stale, true);
    assert.match(down.detail, /unreachable/);
    const blocked = await r.transport.wait(
      { ...j.job, status: "blocked", detail: "permission: q" },
      { timeoutMs: 500 },
    );
    assert.deepEqual([blocked.status, blocked.detail, blocked.stale], ["blocked", "permission: q", true]);
    assert.deepEqual(await r.transport.live(j.job), { alive: null, unreachable: true });

    r.fake.update((w) => {
      w.up = true;
    });
    assert.equal(r.fake.exit(block), null, "the worker kept running through the outage");
    assert.equal((await r.transport.live(j.job))?.state, "working");
    writeFileSync(join(j.job.job_dir, "result.md"), "late\n");
    r.fake.setStatus(block, [{ app: "antigravity", state: "idle", updated_at: new Date().toISOString() }]);
    const back = await r.transport.wait(j.job, { timeoutMs: 10_000 });
    assert.equal(back.status, "done", back.detail);
  });

  test("an agy pane that exits mid-turn is held for inspection with its screen saved", async (t) => {
    const r = rig(t);
    const j = r.newJob("agy");
    assert.equal((await r.launch(j)).ok, true);
    await r.send(j, "crash");
    const out = await r.transport.wait(j.job, { timeoutMs: 10_000 });
    assert.equal(out.status, "exited");
    assert.equal(out.heldForInspection, true);
    assert.equal(out.interruptionReason, "pane_closed");
    assert.match(out.detail, /agy --resume/);
    const screen = join(j.job.job_dir, "screen.txt");
    assert.match(out.detail, new RegExp(`last screen saved to ${screen}`));
    assert.match(readFileSync(screen, "utf8"), /crash/);
  });

  test("the claude pane preflight refuses credential overrides and an unreadable HOME", async (t) => {
    const saved = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    t.after(() => {
      if (saved !== undefined) process.env.CLAUDE_CONFIG_DIR = saved;
    });
    const r = rig(t);
    const home = (name: string, settings?: object | "dir") => {
      const dir = join(r.root, `home-${name}`);
      mkdirSync(join(dir, ".claude"), { recursive: true });
      if (settings === "dir") mkdirSync(join(dir, ".claude", "settings.json"));
      else if (settings) writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify(settings));
      return dir;
    };
    const cases = [
      { name: "clean", env: { HOME: home("clean"), ANTHROPIC_API_KEY: "sk-test" }, code: null },
      { name: "env", env: { HOME: home("env", { env: { ANTHROPIC_API_KEY: "sk" } }) }, code: "auth_settings_env" },
      { name: "helper", env: { HOME: home("helper", { apiKeyHelper: "echo k" }) }, code: "auth_settings_key_helper" },
      { name: "home", env: { HOME: home("home", "dir") }, code: "auth_settings_unreadable" },
    ];
    const runs = cases.map((c) => ({ ...c, j: r.newJob("claude") }));
    const outcomes = await Promise.all(runs.map((c) => r.launch(c.j, { via: r.transportFor(c.env) })));
    for (const [i, c] of runs.entries()) {
      const outcome = outcomes[i]!;
      if (c.code === null) {
        assert.equal(outcome.ok, true, JSON.stringify(outcome));
        const [started] = c.j.events();
        assert.deepEqual([started?.ev, started?.apiKey], ["start", false], "the env API key never reaches claude");
        continue;
      }
      assert.equal(outcome.ok, false, c.name);
      assert.equal(!outcome.ok && outcome.status, "error", c.name);
      assert.equal(!outcome.ok && outcome.failure?.code, c.code, c.name);
      assert.equal(c.j.events().length, 0, `${c.name}: claude was never started`);
    }
  });
});
