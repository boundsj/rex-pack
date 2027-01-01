// Contract tests: every provider in the registry, driven through PROVIDERS[id].createSession() against its
// real fake as a child process. Also direct tests for the JsonRpc framing and the RpcProcess lifecycle.
import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { reader } from "../../src/console/read.ts";
import { type Approvals, PROVIDER_IDS, type ProviderId } from "../../src/protocol/common.ts";
import type { HostSpec } from "../../src/protocol/host.ts";
import {
  type Decision,
  type PolicyDecision,
  type ProviderSession,
  type RequestDraft,
  type SessionEvent,
  SteerRefused,
} from "../../src/protocol/session.ts";
import { ClaudeSession } from "../../src/providers/claude.ts";
import { JsonlProcess } from "../../src/providers/jsonl-process.ts";
import { JsonRpc, RpcError, RpcTimeoutError, RpcTransportError } from "../../src/providers/jsonrpc.ts";
import { PiSession } from "../../src/providers/pi.ts";
import {
  type AuthStatus,
  agyAcp,
  grokAcp,
  opencodeAcp,
  PROVIDERS,
  type ProviderDescriptor,
  providerFor,
} from "../../src/providers/registry.ts";
import { RpcProcess } from "../../src/providers/rpc-process.ts";
import type { OpenPane, Rex } from "../../src/rex.ts";
import { Job } from "../../src/store.ts";
import { processInfo } from "../../src/sys/process.ts";
import { HostTransport } from "../../src/transports/host.ts";
import { workerSettings } from "../../src/trust.ts";
import { listWorkers, resolveWorker } from "../../src/workers.ts";
import { type FakeClaudeScript, fakeClaudeCli, PLAN_AUTH_STATUS } from "../helpers/fake-claude-cli.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const CLAUDE_WORKER = here("../../libexec/claude-worker");
const FAKE_CODEX = here("../helpers/fake-codex.ts");
const FAKE_MUSE = here("../helpers/fake-muse.ts");
const FAKE_ACP = here("../helpers/fake-acp.ts");
const FAKE_PI = here("../helpers/fake-pi.ts");
const FAKE_DSH = here("../helpers/fake-dsh.ts");

type TurnEnd = Extract<SessionEvent, { type: "turn.ended" }>;
type Spawned = Extract<SessionEvent, { type: "spawned" }>;
type Verdict = "approve" | "deny";
type Decide = (draft: RequestDraft, signal: AbortSignal) => Promise<Decision>;

/** Approves commands and denies everything else, which is what each fake's approval script expects. */
const byKind: Decide = async (draft) => ({ kind: draft.kind === "command" ? "approve" : "deny" });
/** Keeps a request pending until the provider withdraws it. */
const hold: Decide = (_draft, signal) =>
  new Promise((resolve) => signal.addEventListener("abort", () => resolve({ kind: "cancel" }), { once: true }));
const answerQuestion =
  (value: string): Decide =>
  async (draft) => {
    const question = draft.questions?.[0];
    assert.ok(question, "the draft contains a question");
    return { kind: "answer", answers: { [question.id]: value } };
  };

async function until<T>(read: () => T | undefined | null | false, what: string, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function script(path: string, lines: string[]): string {
  writeFileSync(path, ["#!/bin/sh", ...lines, ""].join("\n"), { mode: 0o755 });
  return path;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
    return false;
  }
}

interface Dirs {
  root: string;
  workdir: string;
  jobDir: string;
  report: string;
}

function dirs(t: TestContext, id: string): Dirs {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `rex-pack-contract-${id}-`)));
  const workdir = join(root, "work");
  const jobDir = join(root, "job");
  mkdirSync(workdir);
  mkdirSync(jobDir);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, workdir, jobDir, report: join(jobDir, "result.md") };
}

/** One scripted run of a fake. `prompts` are sent in order; each waits for its turn to end unless `settle` is false. */
interface Scenario {
  name: string;
  prompts: string[];
  settle?: boolean;
  approvals?: Approvals;
  effort?: string | null;
  decide?: Decide;
  /** Wait for a request to reach hooks.request before acting on a live turn. */
  waitForRequest?: boolean;
  claude?: FakeClaudeScript;
  codex?: Record<string, unknown>;
  /** HostSpec fields that override the fake's own. */
  spec?: Partial<HostSpec>;
}

interface Installed {
  spec: Partial<HostSpec> & { command: string };
  /** The fake Claude CLI's handles, for Claude only. */
  claude?: ReturnType<typeof fakeClaudeCli>;
  /** The decisions the fake itself received, in order. */
  verdicts(h: Harness): Verdict[];
}

interface ProviderFake {
  install(t: TestContext, d: Dirs, scenario: Scenario): Installed;
  /** A turn that streams text and completes. */
  turn: Scenario;
  /** A turn that raises approval requests. */
  approval: Scenario;
  denySkip?: string;
  /** Set when the provider never raises approval requests at all. */
  approvalSkip?: string;
  /** Set when each turn runs in a process of its own, so a dead process ends its turn but not the session. */
  perTurn?: boolean;
  /** A turn that stays live until interrupted or closed. */
  blocking: Scenario;
  interruptSkip?: string;
  /** A turn whose process exits mid-turn, or "kill" to SIGKILL the group during `blocking`. */
  crash: Scenario | "kill";
  /** A harmless command for the descriptor's checkAuth, and the status it must report. */
  auth: { scenario: Scenario; expect: AuthStatus };
}

interface Harness {
  session: ProviderSession;
  events: SessionEvent[];
  drafts: RequestDraft[];
  policy: PolicyDecision[];
  dirs: Dirs;
  installed: Installed;
  start(text: string): Promise<string>;
  ended(nativeTurnId: string): TurnEnd | undefined;
  spawned(): Promise<Spawned>;
}

const dialogReport = (h: Harness) => until(() => existsSync(h.dirs.report), "Pi fake to validate its response");

function harness(
  t: TestContext,
  id: ProviderId,
  scenario: Scenario,
  createSession: ProviderDescriptor["createSession"] = PROVIDERS[id].createSession,
): Harness {
  const d = dirs(t, id);
  const installed = FAKES[id].install(t, d, scenario);
  const spec: HostSpec = {
    ...{ version: 1, jobId: `contract-${id}`, stateDir: d.root, hostDir: d.root, jobDir: d.jobDir },
    ...{ workdir: d.workdir, provider: id, model: null, effort: scenario.effort ?? null },
    ...{ approvals: scenario.approvals ?? "auto", configHome: d.root, configDirEnv: null, cliDecisions: false },
    trust: { folder: true, hooks: false, reason: "contract fixture" },
    retry: { usageLimits: true, afterInterruption: true },
    archiveThreads: true,
    epoch: 1,
    ...installed.spec,
    ...scenario.spec,
  };
  const events: SessionEvent[] = [];
  const drafts: RequestDraft[] = [];
  const policy: PolicyDecision[] = [];
  const decide = scenario.decide ?? byKind;
  const session = createSession(spec, {
    emit: (event) => events.push(event),
    request: (draft, signal) => {
      drafts.push(draft);
      return decide(draft, signal);
    },
    policyDecision: (event) => policy.push(event),
  });
  t.after(() => session.close().catch(() => undefined));
  let turn = 0;
  const ended = (nativeTurnId: string) =>
    events.find((e): e is TurnEnd => e.type === "turn.ended" && e.nativeTurnId === nativeTurnId);
  return {
    session,
    events,
    drafts,
    policy,
    dirs: d,
    installed,
    ended,
    start: async (text) => (await session.startTurn(++turn, text, randomUUID())).nativeTurnId,
    spawned: () => until(() => events.find((e): e is Spawned => e.type === "spawned"), `${id} spawned event`),
  };
}

/** Runs every prompt of a scenario, waiting for each turn to end when the scenario settles. */
async function run(h: Harness, scenario: Scenario): Promise<{ ids: string[]; ends: TurnEnd[] }> {
  const ids: string[] = [];
  const ends: TurnEnd[] = [];
  for (const prompt of scenario.prompts) {
    const id = await h.start(prompt);
    ids.push(id);
    if (scenario.settle === false) continue;
    ends.push(await until(() => h.ended(id), `turn.ended for ${prompt}`));
  }
  return { ids, ends };
}

/** Starts the blocking turn and waits until it is observably live. */
async function startLive(h: Harness, scenario: Scenario): Promise<string> {
  const id = await h.start(scenario.prompts[0] ?? "");
  if (scenario.waitForRequest) await until(() => h.drafts.length > 0, "a pending request");
  else await sleep(150);
  return id;
}

/** For fakes that only proceed when the reply matches their script, a completed turn is the proof. */
const scriptedVerdicts = (h: Harness): Verdict[] =>
  h.events.some((e) => e.type === "turn.ended" && e.status === "completed")
    ? h.drafts.map((draft) => (draft.kind === "command" ? "approve" : "deny"))
    : [];

function claudeInstall(t: TestContext, d: Dirs, scenario: Scenario): Installed {
  const fake = fakeClaudeCli(t, scenario.claude ?? {});
  // SAFETY: libexec/claude-worker execs `claude` from PATH, so the fake must come first for this test.
  const path = process.env.PATH;
  process.env.PATH = [fake.bin, path].filter(Boolean).join(delimiter);
  t.after(() => {
    process.env.PATH = path;
  });
  const config = join(d.root, "claude-config");
  mkdirSync(config);
  return {
    spec: { command: CLAUDE_WORKER, configDirEnv: config },
    claude: fake,
    verdicts: () =>
      fake.decisions().map((entry) => {
        const response = (entry.decision as { response?: { behavior?: string } }).response;
        return response?.behavior === "allow" ? "approve" : "deny";
      }),
  };
}

function codexInstall(_t: TestContext, d: Dirs, scenario: Scenario): Installed {
  writeFileSync(join(d.root, "fake.json"), JSON.stringify({ scenario: scenario.name, ...scenario.codex }));
  const wire = () =>
    readFileSync(join(d.root, "wire.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; result?: { decision?: string } });
  return {
    spec: { command: FAKE_CODEX, configDirEnv: d.root },
    verdicts: () =>
      wire().flatMap((frame) => {
        const decision = frame.method ? undefined : frame.result?.decision;
        return decision === "accept" ? ["approve"] : decision === "decline" ? ["deny"] : [];
      }),
  };
}

function museInstall(_t: TestContext, d: Dirs, scenario: Scenario): Installed {
  const args = [process.execPath, FAKE_MUSE, scenario.name, d.report].map(quote).join(" ");
  return {
    spec: {
      command: script(join(d.root, "muse"), [`exec ${args} "$@"`]),
      trust: { folder: true, hooks: true, reason: "contract" },
    },
    // fake-muse streams the turn's message only after approval/decide carried allow_once.
    verdicts: (h) => (h.drafts.length && h.events.some((e) => e.type === "message") ? ["approve"] : []),
  };
}

function acpInstall(provider: "agy" | "grok" | "opencode") {
  const expected = (provider === "agy" ? agyAcp : provider === "grok" ? grokAcp : opencodeAcp).args.join(" ");
  return (_t: TestContext, d: Dirs, scenario: Scenario): Installed => {
    const args = [process.execPath, FAKE_ACP, scenario.name, d.report, provider, d.jobDir].map(quote).join(" ");
    const lines = [`[ "$*" = ${quote(expected)} ] || exit 64`, `exec ${args}`];
    return { spec: { command: script(join(d.root, provider), lines) }, verdicts: scriptedVerdicts };
  };
}

function piInstall(_t: TestContext, d: Dirs, scenario: Scenario): Installed {
  const args = [process.execPath, FAKE_PI, scenario.name, d.report].map(quote).join(" ");
  return {
    spec: { command: script(join(d.root, "pi"), [`exec ${args} "$@"`]) },
    verdicts: () => [],
  };
}

function dshInstall(_t: TestContext, d: Dirs, scenario: Scenario): Installed {
  const args = [process.execPath, FAKE_DSH, scenario.name, d.root, d.jobDir].map(quote).join(" ");
  return { spec: { command: script(join(d.root, "dsh"), [`exec ${args} "$@"`]) }, verdicts: () => [] };
}

/** Pi session with a short prompt budget, so timeout behaviour is observable in tests. */
const piSlowSession: ProviderDescriptor["createSession"] = (spec, hooks) =>
  new PiSession(spec, hooks, { promptMs: 60 });

const codexCommand = {
  id: 21,
  method: "item/commandExecution/requestApproval",
  params: {
    ...{ threadId: "fixture-thread", turnId: "native-1", itemId: "cmd", command: "printf demo" },
    ...{ cwd: "/fixture/work", reason: "fixture", availableDecisions: ["accept", "decline", "cancel"] },
  },
};
const codexPatch = {
  id: 22,
  method: "item/fileChange/requestApproval",
  params: { threadId: "fixture-thread", turnId: "native-1", itemId: "patch", grantRoot: null },
};

const FAKES: Record<ProviderId, ProviderFake> = {
  claude: {
    install: claudeInstall,
    turn: { name: "text", prompts: ["hello"], claude: { turns: [{ text: "hello back" }] } },
    approval: {
      name: "tools",
      prompts: ["run date", "write a file"],
      claude: {
        turns: [
          { tool: { name: "Bash", input: { command: "date" } } },
          { tool: { name: "Write", input: { file_path: "/nonexistent/contract/other.md", content: "no\n" } } },
        ],
      },
    },
    blocking: { name: "slow", prompts: ["slow"], decide: hold, claude: { turns: [{ delayMs: 20_000 }] } },
    crash: { name: "exit", prompts: ["exit"], claude: { turns: [{ exitCode: 19 }] } },
    auth: { scenario: { name: "auth", prompts: [] }, expect: "signed_in" },
  },
  codex: {
    install: codexInstall,
    turn: { name: "immediate", prompts: ["fixture"] },
    approval: {
      name: "requests",
      prompts: ["fixture"],
      settle: false,
      codex: { requests: [codexCommand, codexPatch] },
    },
    blocking: { name: "default", prompts: ["fixture"] },
    crash: { name: "exit", prompts: ["fixture"] },
    auth: { scenario: { name: "auth", prompts: [] }, expect: "unverified" },
  },
  agy: {
    install: acpInstall("agy"),
    turn: { name: "agy-permissions", prompts: ["permissions"] },
    approval: { name: "agy-permissions", prompts: ["permissions"] },
    blocking: { name: "agy-permissions", prompts: ["cancel"], decide: hold, waitForRequest: true },
    crash: { name: "agy-exit", prompts: ["ok"] },
    auth: { scenario: { name: "agy-auth", prompts: [] }, expect: "signed_in" },
  },
  grok: {
    install: acpInstall("grok"),
    turn: { name: "plain", prompts: ["permissions"] },
    approval: { name: "plain", prompts: ["permissions"] },
    blocking: { name: "plain", prompts: ["cancel"], decide: hold, waitForRequest: true },
    crash: { name: "exit", prompts: ["exit"] },
    auth: { scenario: { name: "passive", prompts: [] }, expect: "signed_in" },
  },
  opencode: {
    install: acpInstall("opencode"),
    turn: { name: "opencode-permissions", prompts: ["permissions"] },
    approval: { name: "opencode-permissions", prompts: ["permissions"] },
    blocking: { name: "opencode-permissions", prompts: ["permissions"], decide: hold, waitForRequest: true },
    interruptSkip:
      "fake-acp's OpenCode modes never answer session/cancel, and a cancelled reply to its held request " +
      "fails the fake's scripted assertion",
    crash: "kill",
    auth: { scenario: { name: "passive", prompts: [] }, expect: "unverified" },
  },
  pi: {
    install: piInstall,
    turn: { name: "turn", prompts: ["hello"] },
    approval: { name: "turn", prompts: ["hello"] },
    approvalSkip: "Pi RPC mode has no approval requests; extensions cannot deadlock the headless worker",
    blocking: { name: "blocking", prompts: ["slow"] },
    crash: { name: "exit", prompts: ["exit"] },
    auth: { scenario: { name: "passive", prompts: [] }, expect: "unverified" },
  },
  muse: {
    install: museInstall,
    turn: { name: "report", prompts: ["report"] },
    approval: { name: "one-shot", prompts: ["one-shot"], approvals: "ask", effort: "low", decide: byKind },
    denySkip: "fake-muse asserts approval/decide always carries allow_once, so a deny would crash the fake",
    blocking: {
      name: "cancel",
      prompts: ["cancel"],
      approvals: "ask",
      effort: "low",
      decide: hold,
      waitForRequest: true,
    },
    crash: { name: "exit", prompts: ["exit"] },
    auth: { scenario: { name: "usage", prompts: [] }, expect: "unverified" },
  },
  dsh: {
    install: dshInstall,
    perTurn: true,
    turn: { name: "default", prompts: ["hello"] },
    approval: { name: "default", prompts: ["hello"] },
    approvalSkip: "dsh's headless mode rejects whatever needs approval; it has no way to ask",
    blocking: { name: "default", prompts: ["block"] },
    crash: { name: "default", prompts: ["crash"] },
    auth: { scenario: { name: "default", prompts: [] }, expect: "unverified" },
  },
};

const opts = { timeout: 30_000 };

for (const id of PROVIDER_IDS) {
  const fake = FAKES[id];

  test(`${id}: open returns model, nativeSessionId and effective settings`, opts, async (t) => {
    const h = harness(t, id, fake.turn);
    const ready = await h.session.open();
    assert.ok(ready.model === null || typeof ready.model === "string", "model is a string or null");
    assert.equal(typeof ready.effective, "object");
    assert.ok(ready.effective !== null && !Array.isArray(ready.effective));
    if (fake.perTurn) {
      assert.equal(ready.nativeSessionId, undefined, "the first turn names the session");
      await run(h, fake.turn);
      const named = h.events.find((e) => e.type === "session.identified");
      assert.ok(named?.nativeSessionId, "nativeSessionId is non-empty");
    } else {
      assert.equal(typeof ready.nativeSessionId, "string");
      assert.ok(ready.nativeSessionId, "nativeSessionId is non-empty");
    }
    const spawned = await h.spawned();
    assert.equal(spawned.pgid, spawned.pid, "the provider runs in its own process group");
  });

  test(`${id}: a turn streams text and ends completed`, opts, async (t) => {
    const h = harness(t, id, fake.turn);
    await h.session.open();
    const {
      ends: [end],
    } = await run(h, fake.turn);
    assert.ok(end);
    assert.equal(end.status, "completed", JSON.stringify(end));
    const at = h.events.indexOf(end);
    const text = h.events
      .slice(0, at)
      .filter((e) => (e.type === "text.delta" || e.type === "message") && e.nativeTurnId === end.nativeTurnId);
    assert.ok(text.length > 0, "text arrives before turn.ended");
    assert.ok(
      text.some((e) => "text" in e && e.text.length > 0),
      "some streamed text is non-empty",
    );
    assert.equal(h.events.filter((e) => e.type === "turn.ended").at(-1), end, "turn.ended comes last");
  });

  for (const verdict of ["approve", "deny"] as const) {
    test(
      `${id}: an approval request is routed through hooks.request and its ${verdict} reaches the fake`,
      opts,
      async (t) => {
        if (fake.approvalSkip) return t.skip(fake.approvalSkip);
        if (verdict === "deny" && fake.denySkip) return t.skip(fake.denySkip);
        const h = harness(t, id, fake.approval);
        await h.session.open();
        const { ids } = await run(h, fake.approval);
        await until(() => h.installed.verdicts(h).includes(verdict), `the fake to receive ${verdict}`);
        const sent = h.drafts.map((draft) => (draft.kind === "command" ? "approve" : "deny"));
        assert.ok(sent.includes(verdict), `hooks.request saw a request answered with ${verdict}`);
        const nativeIds = h.drafts.map((draft) => draft.nativeId);
        assert.equal(new Set(nativeIds).size, nativeIds.length, "each request has its own nativeId");
        for (const draft of h.drafts) {
          assert.equal(typeof draft.title, "string");
          assert.equal(typeof draft.blocking, "boolean");
          assert.ok(draft.nativeTurnId !== null && ids.includes(draft.nativeTurnId), "the request names its turn");
        }
      },
    );
  }

  test(`${id}: interrupt ends the live turn as interrupted`, opts, async (t) => {
    if (fake.interruptSkip) return t.skip(fake.interruptSkip);
    const h = harness(t, id, fake.blocking);
    await h.session.open();
    const turn = await startLive(h, fake.blocking);
    assert.equal(h.ended(turn), undefined, "the turn is still running before interrupt");
    await h.session.interrupt();
    const end = await until(() => h.ended(turn), "turn.ended after interrupt");
    assert.equal(end.status, "interrupted", JSON.stringify(end));
  });

  test(`${id}: a process exit mid-turn is a typed transport failure`, opts, async (t) => {
    const scenario = fake.crash === "kill" ? fake.blocking : fake.crash;
    const h = harness(t, id, scenario);
    await h.session.open();
    if (!fake.perTurn) await h.spawned();
    const turn = await (fake.crash === "kill" ? startLive(h, scenario) : h.start(scenario.prompts[0] ?? ""));
    if (fake.crash === "kill") process.kill(-(await h.spawned()).pgid, "SIGKILL");
    await until(
      () => h.events.some((e) => e.type === "exited") || h.ended(turn)?.status === "failed",
      "an exit or failed turn",
    );
    const end = h.ended(turn);
    if (end) {
      assert.notEqual(end.status, "completed");
      if (end.status === "failed") assert.equal(end.failure?.class, "transport", JSON.stringify(end));
    }
    if (fake.perTurn) {
      assert.ok(end, "the turn ended");
      assert.ok(!h.events.some((e) => e.type === "exited"), "the host would read an exit as the session's end");
      assert.equal(h.session.isUsable?.(), true, "the next turn starts a new process");
      return;
    }
    assert.equal(h.session.isUsable?.() ?? false, false, "the session is no longer usable");
    await assert.rejects(h.session.startTurn(99, "after crash", randomUUID()), { class: "transport" });
  });

  test(`${id}: close() reaps the provider's process group`, opts, async (t) => {
    const h = harness(t, id, fake.blocking);
    await h.session.open();
    await startLive(h, fake.blocking);
    const spawned = await h.spawned();
    assert.ok(alive(spawned.pid), "the provider is alive before close");
    await h.session.close();
    // A leader that just exited can linger briefly as a zombie until Node reaps it.
    await until(() => !alive(-spawned.pgid), "the process group to be gone", 2000);
    assert.equal(processInfo(spawned.pid), null);
    assert.throws(() => process.kill(spawned.pid, 0), { code: "ESRCH" });
  });

  test(`${id}: descriptor surface`, opts, async (t) => {
    const descriptor: ProviderDescriptor = PROVIDERS[id];
    assert.equal(providerFor(id), descriptor);
    assert.equal(typeof descriptor.label, "string");
    assert.ok(descriptor.label.length > 0);
    assert.equal(typeof descriptor.configDirectory, "string");
    assert.ok(descriptor.configDirectory.length > 0 && !descriptor.configDirectory.startsWith("/"));
    assert.ok(descriptor.configDirEnv === undefined || /^[A-Z_]+$/.test(descriptor.configDirEnv));
    assert.ok(["saved", "none"].includes(descriptor.folderTrust));
    assert.equal(typeof descriptor.cliDecisions, "boolean");
    const roots = descriptor.extraForbiddenStateRoots();
    assert.ok(Array.isArray(roots));
    assert.ok(roots.every((root) => typeof root === "string" && root.startsWith("/")));
    assert.equal(typeof descriptor.scrubHostEnv, "function");
    assert.equal(typeof descriptor.scrubHostEnv("PATH"), "boolean");
    assert.equal(descriptor.scrubHostEnv("PATH"), false, "PATH is never scrubbed");
    assert.ok(descriptor.panePreflight === undefined || typeof descriptor.panePreflight === "function");
    assert.equal(typeof descriptor.checkAuth, "function");
    assert.equal(typeof descriptor.createSession, "function");
    const { spec } = fake.install(t, dirs(t, id), fake.auth.scenario);
    assert.equal(await descriptor.checkAuth(spec.command, 10_000), fake.auth.expect);
  });
}

test("PROVIDERS is exhaustive over PROVIDER_IDS", () => {
  const exhaustive: Record<ProviderId, ProviderDescriptor> = PROVIDERS;
  assert.deepEqual(Object.keys(exhaustive).sort(), [...PROVIDER_IDS].sort());
  assert.deepEqual(Object.keys(FAKES).sort(), [...PROVIDER_IDS].sort());
  assert.equal(providerFor("not-a-provider"), undefined);
  assert.equal(providerFor("toString"), undefined);
  const labels = PROVIDER_IDS.map((id) => PROVIDERS[id].label);
  assert.equal(new Set(labels).size, labels.length, "labels are unique");
  const dirsSeen = PROVIDER_IDS.map((id) => PROVIDERS[id].configDirectory);
  assert.equal(new Set(dirsSeen).size, dirsSeen.length, "config folders are unique");
});

function rpcPair(timeoutLabel = "Fixture") {
  const input = new PassThrough();
  const output = new PassThrough();
  const faults: RpcTransportError[] = [];
  const notes: [string, unknown][] = [];
  const rpc = new JsonRpc(
    input,
    output,
    {
      notification: (method, params) => notes.push([method, params]),
      request: (method, params) => ({ method, params }),
      fault: (error) => faults.push(error),
    },
    { versioned: true, label: timeoutLabel },
  );
  const sent: Record<string, unknown>[] = [];
  output.setEncoding("utf8");
  let buffer = "";
  output.on("data", (chunk: string) => {
    buffer += chunk;
    for (let lf = buffer.indexOf("\n"); lf !== -1; lf = buffer.indexOf("\n")) {
      sent.push(JSON.parse(buffer.slice(0, lf)) as Record<string, unknown>);
      buffer = buffer.slice(lf + 1);
    }
  });
  const feed = (frame: unknown) => input.write(`${typeof frame === "string" ? frame : JSON.stringify(frame)}\n`);
  return { rpc, input, sent, faults, notes, feed };
}

test("JsonRpc correlates a request with its response and serves peer frames", async () => {
  const { rpc, sent, notes, feed } = rpcPair();
  const reply = rpc.call("ping", { n: 1 });
  const frame = await until(() => sent.find((f) => f.method === "ping"), "ping frame");
  assert.deepEqual(frame, { jsonrpc: "2.0", id: 1, method: "ping", params: { n: 1 } });
  feed({ jsonrpc: "2.0", id: 1, result: { pong: true } });
  assert.deepEqual(await reply, { pong: true });
  feed({ jsonrpc: "2.0", method: "note", params: { a: 1 } });
  feed({ jsonrpc: "2.0", id: "peer-1", method: "ask", params: { q: 2 } });
  const answer = await until(() => sent.find((f) => f.id === "peer-1"), "peer reply");
  assert.deepEqual(answer, { jsonrpc: "2.0", id: "peer-1", result: { method: "ask", params: { q: 2 } } });
  assert.deepEqual(notes, [["note", { a: 1 }]]);
  assert.equal(rpc.stopped, false);
});

test("JsonRpc rejects an error reply with RpcError and keeps the connection", async () => {
  const { rpc, faults, feed } = rpcPair();
  const reply = rpc.call("fail");
  feed({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "nope", data: { why: "fixture" } } });
  await assert.rejects(reply, (error: unknown) => {
    assert.ok(error instanceof RpcError);
    assert.equal(error.code, -32000);
    assert.equal(error.message, "nope");
    assert.deepEqual(error.data, { why: "fixture" });
    return true;
  });
  assert.deepEqual(faults, []);
  assert.equal(rpc.stopped, false);
});

test("JsonRpc faults on a truncated frame at end of stream and rejects pending calls", async () => {
  const { rpc, input, faults } = rpcPair();
  const pending = rpc.call("waiting", undefined, null);
  input.write('{"jsonrpc":"2.0","id":1,"res');
  input.end();
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof RpcTransportError && /Truncated/.test(error.message),
  );
  assert.equal(faults.length, 1);
  assert.match(faults[0]?.message ?? "", /Truncated Fixture frame/);
  assert.equal(rpc.stopped, true);
  await assert.rejects(rpc.call("later"), RpcTransportError);
});

test("JsonRpc faults on a frame over the size limit", async () => {
  const { rpc, input, faults } = rpcPair();
  const pending = rpc.call("waiting", undefined, null);
  const chunk = "x".repeat(4 * 1024 * 1024);
  for (let i = 0; i < 9; i++) input.write(chunk);
  await until(() => faults.length > 0, "size fault");
  assert.match(faults[0]?.message ?? "", /exceeds the size limit/);
  await assert.rejects(pending, /exceeds the size limit/);
  assert.equal(rpc.stopped, true);
});

test("JsonRpc faults on a malformed frame", async () => {
  const { rpc, faults, feed } = rpcPair();
  feed("not-json");
  await until(() => faults.length > 0, "invalid frame fault");
  assert.match(faults[0]?.message ?? "", /Invalid Fixture frame/);
  assert.equal(rpc.stopped, true);
});

test("JsonRpc times out a missing reply with RpcTimeoutError, and ignores the late reply", async () => {
  const { rpc, faults, feed } = rpcPair();
  await assert.rejects(rpc.call("slow", {}, 20), (error: unknown) => {
    assert.ok(error instanceof RpcTimeoutError);
    assert.ok(error instanceof RpcTransportError, "a timeout is still a transport error");
    assert.match(error.message, /request timed out \(slow\)/);
    return true;
  });
  feed({ jsonrpc: "2.0", id: 1, result: "late" });
  await sleep(20);
  assert.deepEqual(faults, []);
  assert.equal(rpc.stopped, false);
});

// A JSON-RPC child: echoes each request's method, spawns a grandchild in its group, floods stderr, or exits.
const CHILD = `
const { spawn } = require("node:child_process");
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
rl.on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "grandchild") {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    send({ id, result: child.pid });
  } else if (method === "noise") {
    process.stderr.write("x".repeat(10000) + "END", () => send({ id, result: "ok" }));
  } else if (method === "exit") {
    process.exit(7);
  } else send({ id, result: method });
});
rl.on("close", () => setTimeout(() => process.exit(0), 5000));
`;

function rpcChild(t: TestContext, extra: Partial<ConstructorParameters<typeof RpcProcess>[0]> = {}) {
  const events: SessionEvent[] = [];
  const faults: RpcTransportError[] = [];
  let exitedCalls = 0;
  const proc = new RpcProcess({
    label: "Fixture child",
    command: process.execPath,
    args: ["-e", CHILD],
    cwd: tmpdir(),
    env: { PATH: process.env.PATH ?? "" },
    versioned: true,
    emit: (event) => events.push(event),
    notification: () => undefined,
    request: () => null,
    onFault: (error) => faults.push(error),
    onExited: () => exitedCalls++,
    ...extra,
  });
  t.after(() => proc.close().catch(() => undefined));
  const spawned = () => until(() => events.find((e): e is Spawned => e.type === "spawned"), "spawned");
  const exited = () =>
    until(() => events.find((e): e is Extract<SessionEvent, { type: "exited" }> => e.type === "exited"), "exited");
  return { proc, events, faults, spawned, exited, exitedCalls: () => exitedCalls };
}

test("RpcProcess emits spawned with a verified process group and answers calls", opts, async (t) => {
  const c = rpcChild(t);
  const spawned = await c.spawned();
  assert.equal(spawned.pid, c.proc.child.pid);
  assert.equal(spawned.pgid, spawned.pid, "the child leads its own group");
  assert.notEqual(spawned.pgid, processInfo(process.pid)?.pgid);
  const info = processInfo(spawned.pid);
  assert.equal(info?.pgid, spawned.pid);
  assert.equal(info?.startedAt, spawned.startedAt);
  assert.equal(await c.proc.rpc.call("hello"), "hello");
  assert.equal(c.proc.usable, true);
  assert.equal(
    c.events.some((e) => e.type === "spawn.unverified"),
    false,
  );
});

test("RpcProcess close() reaps a grandchild in the group", opts, async (t) => {
  const c = rpcChild(t, { graceMs: 50 });
  const spawned = await c.spawned();
  const grandchild = (await c.proc.rpc.call("grandchild")) as number;
  assert.equal(processInfo(grandchild)?.pgid, spawned.pgid, "the grandchild shares the group");
  await c.proc.close();
  await until(() => !alive(grandchild) && !alive(-spawned.pgid), "the group to be gone", 3000);
  assert.equal(c.proc.usable, false);
  assert.equal(c.exitedCalls(), 1);
  await assert.rejects(c.proc.rpc.call("after"), RpcTransportError);
});

test("RpcProcess keeps only the last 4 KiB of stderr", opts, async (t) => {
  const c = rpcChild(t);
  await c.spawned();
  assert.equal(await c.proc.rpc.call("noise"), "ok");
  void c.proc.rpc.call("exit").catch(() => undefined);
  const exited = await c.exited();
  assert.equal(exited.code, 7);
  assert.equal(exited.stderrTail.length, 4096);
  assert.ok(exited.stderrTail.endsWith("xEND"));
});

test("RpcProcess runs onExited and fails pending calls on an unexpected exit", opts, async (t) => {
  const c = rpcChild(t);
  const spawned = await c.spawned();
  const pending = c.proc.rpc.call("exit", undefined, null);
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof RpcTransportError && /closed stdout|exited/.test(error.message),
  );
  const exited = await c.exited();
  assert.deepEqual([exited.code, exited.signal], [7, null]);
  assert.equal(c.exitedCalls(), 1);
  assert.equal(c.proc.exited, true);
  assert.equal(c.proc.usable, false);
  await c.proc.close();
  assert.equal(c.exitedCalls(), 1, "onExited runs once");
  assert.equal(alive(-spawned.pgid), false);
});

// A JSONL child that emits one raw stdout chunk per scenario and reads nothing.
const JSONL_CHILD = `
const { spawn } = require("node:child_process");
const [mode] = process.argv.slice(1);
if (mode === "exit") {
  // A descendant holds stdout open while the leader exits, the case that used to hang pending callers.
  // The timer must stay ref'd so the descendant truly holds stdout until the group teardown kills it.
  spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "inherit" });
  process.exit(7);
}
if (mode === "splitUtf8") {
  const full = Buffer.from(JSON.stringify({ type: "response", id: "3", text: "\\u00e9\\u4e2d" }) + "\\n", "utf8");
  // Split inside the multibyte character so the second chunk starts mid-codepoint.
  process.stdout.write(full.subarray(0, full.length - 5));
  setTimeout(() => process.stdout.write(full.subarray(full.length - 5)), 30);
} else if (mode === "crlf") {
  process.stdout.write('{"type":"response","id":"1","data":{}}\\r\\n');
} else {
  process.stdout.write(JSON.stringify({ type: "response", id: "2", text: "a\\u2028b" }) + "\\n");
}
process.stdin.resume();
`;

function jsonlChild(t: TestContext, mode: string) {
  const records: unknown[] = [];
  const faults: Error[] = [];
  const proc = new JsonlProcess({
    label: "Fixture jsonl",
    command: process.execPath,
    args: ["-e", JSONL_CHILD, mode],
    cwd: tmpdir(),
    env: { PATH: process.env.PATH ?? "" },
    emit: () => undefined,
    record: (value) => records.push(value),
    onFault: (error) => faults.push(error),
  });
  t.after(() => proc.close().catch(() => undefined));
  return { proc, records, faults };
}

test("JsonlProcess splits records on LF only: CRLF and U+2028 inside strings survive", opts, async (t) => {
  const crlf = jsonlChild(t, "crlf");
  await until(() => crlf.records.length === 1, "the CRLF-terminated record");
  assert.deepEqual(crlf.records[0], { type: "response", id: "1", data: {} });
  assert.deepEqual(crlf.faults, []);

  const sep = jsonlChild(t, "lineSeparator");
  await until(() => sep.records.length === 1, "the U+2028 record");
  assert.deepEqual(sep.records[0], { type: "response", id: "2", text: "a\u2028b" });
  assert.deepEqual(sep.faults, [], "U+2028 must not split a record");
});

test("JsonlProcess reassembles records split across chunks mid-codepoint", opts, async (t) => {
  const c = jsonlChild(t, "splitUtf8");
  await until(() => c.records.length === 1, "the reassembled record");
  assert.deepEqual(c.records[0], { type: "response", id: "3", text: "\u00e9\u4e2d" });
  assert.deepEqual(c.faults, []);
});

test("JsonlProcess rejects pending callers when the child exits, even with descendants on stdout", opts, async (t) => {
  const c = jsonlChild(t, "exit");
  await sleep(100);
  // The child wrote nothing and exited; onFault must have run exactly once so pending callers never hang.
  await until(() => c.faults.length > 0, "the exit fault");
  // The descendant still holds stdout for seconds: give a spurious second fault (e.g. stdout closing
  // later through the old path) a window to land, then require exactly one notification.
  await sleep(200);
  assert.equal(c.faults.length, 1, `onFault ran ${c.faults.length} times`);
  assert.equal(c.proc.exited, true);
  assert.equal(c.proc.usable, false);
});

// Provider-specific security perimeter and protocol edges, each against its real fake as a child process.

/** Sets or removes an environment variable for one test and restores it afterwards. */
function setEnv(t: TestContext, key: string, value: string | undefined): void {
  const saved = process.env[key];
  t.after(() => {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  });
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

const approveAll: Decide = async () => ({ kind: "approve" });
const userFrames = (h: Harness) => h.installed.claude?.received().filter((frame) => frame.type === "user") ?? [];
const claudeScenario = (name: string, claude: FakeClaudeScript, extra: Partial<Scenario> = {}): Scenario => ({
  name,
  prompts: [name],
  claude,
  ...extra,
});

function archiveQuery(identified?: string) {
  return ({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }) => ({
    accountInfo: async () => ({ apiProvider: "firstParty", subscriptionType: "max" }) as const,
    getSettings: async () => ({ effective: {}, sources: [] }),
    supportedModels: async () => [],
    interrupt: async () => undefined,
    close: () => undefined,
    async *[Symbol.asyncIterator]() {
      for await (const message of prompt) {
        if (identified) yield { type: "system", subtype: "init", session_id: identified } as SDKMessage;
        yield { type: "result", subtype: "success", user_message_uuid: message.uuid } as SDKMessage;
      }
    },
  });
}

for (const source of ["init", "launch", "resume"] as const) {
  test(`claude: archive uses the ${source} session ID and the worker directory`, opts, async (t) => {
    const id = randomUUID();
    const spec = source === "resume" ? { resume: { nativeSessionId: id, sourceTurn: 1 } } : {};
    const scenario = claudeScenario("archive", {}, { spec });
    const query = archiveQuery(source === "init" ? id : undefined);
    const calls: unknown[] = [];
    const h = harness(
      t,
      "claude",
      scenario,
      (spec, hooks) =>
        new ClaudeSession(spec, hooks, {
          query,
          archiveSession: async (...args) => {
            calls.push(args);
          },
        }),
    );
    const ready = await h.session.open();
    assert.equal((await run(h, scenario)).ends[0]?.status, "completed");
    assert.deepEqual(calls, []);
    await h.session.archive!();
    assert.deepEqual(calls, [[source === "launch" ? ready.nativeSessionId : id, { dir: h.dirs.workdir }]]);
  });
}

for (const source of ["query", "loadQuery"] as const) {
  test(`claude: injected ${source} without archiveSession skips archiving`, opts, async (t) => {
    const query = archiveQuery();
    const deps = source === "query" ? { query } : { loadQuery: async () => query };
    const h = harness(t, "claude", FAKES.claude.turn, (spec, hooks) => new ClaudeSession(spec, hooks, deps));
    await h.session.open();
    await h.session.archive!();
  });
}

test("claude: SDK failure gives a checkout repair and quotes the actual worker's pane command", opts, async (t) => {
  const scenario = claudeScenario("missing-sdk", {}, { spec: { worker: "opus $(false)" } });
  const h = harness(
    t,
    "claude",
    scenario,
    (spec, hooks) =>
      new ClaudeSession(spec, hooks, {
        loadQuery: async () => {
          throw new Error("sensitive-output");
        },
      }),
  );
  await assert.rejects(h.session.open(), {
    class: "not_installed",
    code: "claude_sdk_import",
    retryable: false,
    message: /^(?!.*sensitive-output).*npm ci && npm run build.*rex-pack config set 'opus \$\(false\)\.transport' pane/,
  });
  assert.deepEqual(h.installed.claude?.launches(), []);
});

test("claude: ANTHROPIC_* and CLAUDE_CODE_* credentials in the parent env never reach the CLI", opts, async (t) => {
  setEnv(t, "ANTHROPIC_API_KEY", "sk-ant-contract-fixture");
  setEnv(t, "ANTHROPIC_AUTH_TOKEN", "contract-fixture");
  setEnv(t, "CLAUDE_CODE_OAUTH_TOKEN", "contract-fixture");
  const scenario = claudeScenario("scrub", { turns: [{ text: "clean" }] });
  const h = harness(t, "claude", scenario);
  await h.session.open();
  const {
    ends: [end],
  } = await run(h, scenario);
  assert.equal(end?.status, "completed", JSON.stringify(end));
  const [launch] = h.installed.claude?.launches() ?? [];
  assert.ok(launch, "the fake CLI was launched");
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    assert.ok(!launch.env.includes(name), `${name} is scrubbed (saw ${launch.env.join(", ")})`);
  }
  assert.ok(launch.env.includes("CLAUDE_CONFIG_DIR"), "the worker's config folder is set");
});

for (const [reason, explanation] of [
  ["no_check_in_session", /does not run in this session/],
  ["no_verdict", /gave no verdict/],
  ["nobody_to_ask", /nobody was available to approve/],
] as const) {
  test(`claude: an unchecked tool refusal (${reason}) fails clearly`, opts, async (t) => {
    const turns = [{ text: "tried", autoModeUnchecked: reason }, { text: "still here" }];
    const scenario = claudeScenario("unchecked", { turns }, { prompts: ["unchecked", "next"] });
    const h = harness(t, "claude", scenario);
    await h.session.open();
    const {
      ends: [refused, next],
    } = await run(h, scenario);
    assert.equal(refused?.status, "failed", JSON.stringify(refused));
    assert.equal(refused?.failure?.class, "provider");
    assert.equal(refused?.failure?.code, "auto_mode_unchecked");
    assert.equal(refused?.failure?.retryable, false);
    assert.match(refused?.failure?.message ?? "", /did not run/);
    assert.match(refused?.failure?.message ?? "", /--approvals ask/);
    assert.match(refused?.failure?.message ?? "", explanation);
    // The session survives: the refusal ends one turn, not the worker.
    assert.equal(next?.status, "completed", JSON.stringify(next));
  });
}

test("claude: a non-plan account is refused as sign_in before any prompt", opts, async (t) => {
  const accounts = [
    { subscriptionType: "max", apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY" },
    { subscriptionType: "max", apiProvider: "bedrock" },
    { apiProvider: "firstParty" },
  ];
  for (const account of accounts) {
    const h = harness(t, "claude", claudeScenario("api-key", { account }));
    await assert.rejects(h.session.open(), { class: "sign_in", code: "subscription_unverified" });
    assert.equal(h.installed.claude?.launches().length, 1, JSON.stringify(account));
    assert.deepEqual(userFrames(h), [], `no prompt was sent for ${JSON.stringify(account)}`);
    await assert.rejects(h.session.startTurn(1, "after refusal", randomUUID()), { class: "transport" });
  }
});

test("claude: checkAuth reports a non-plan auth status as unverified", opts, async (t) => {
  const statuses = [
    { loggedIn: true, authMethod: "api_key", apiProvider: "firstParty", subscriptionType: "max" },
    { ...PLAN_AUTH_STATUS, apiProvider: "vertex" },
    { ...PLAN_AUTH_STATUS, loggedIn: false },
    { ...PLAN_AUTH_STATUS, subscriptionType: "" },
  ];
  for (const authStatus of statuses) {
    const { spec } = FAKES.claude.install(t, dirs(t, "claude"), claudeScenario("auth", { authStatus }));
    assert.equal(await PROVIDERS.claude.checkAuth(spec.command, 10_000), "unverified", JSON.stringify(authStatus));
  }
  const { spec } = FAKES.claude.install(t, dirs(t, "claude"), claudeScenario("auth", {}));
  assert.equal(await PROVIDERS.claude.checkAuth(spec.command, 10_000), "signed_in");
});

test("claude: on-disk settings that make host state writable are refused before spawn", opts, async (t) => {
  const h = harness(t, "claude", claudeScenario("writable-disk", {}));
  const settings = { permissions: { additionalDirectories: [h.dirs.root] } };
  writeFileSync(join(h.dirs.root, "claude-config", "settings.json"), JSON.stringify(settings));
  await assert.rejects(h.session.open(), { class: "provider", code: "claude_host_state_writable" });
  assert.deepEqual(h.installed.claude?.launches(), [], "the CLI never started");
  assert.equal(
    h.events.some((e) => e.type === "spawned"),
    false,
  );
});

test("claude: loaded remote settings that make host state writable are refused after spawn", opts, async (t) => {
  const h = harness(t, "claude", claudeScenario("writable-remote", {}));
  const policy = { permissions: { additionalDirectories: [h.dirs.jobDir] } };
  h.installed.claude?.setScript({
    settings: { effective: policy, sources: [{ source: "policySettings", settings: policy }] },
  });
  await assert.rejects(h.session.open(), { class: "provider", code: "claude_host_state_writable" });
  assert.equal(h.installed.claude?.launches().length, 1, "the CLI started, so the refusal came from get_settings");
  const asked = h.installed.claude?.received().some((frame) => {
    const request = frame.request as { subtype?: string } | undefined;
    return frame.type === "control_request" && request?.subtype === "get_settings";
  });
  assert.ok(asked, "the host asked the running CLI for its loaded settings");
  assert.deepEqual(userFrames(h), []);
});

test("claude: a regular Write to the canonical report is approved by policy and logged", opts, async (t) => {
  const h = harness(t, "claude", { name: "report", prompts: ["write the report"] });
  const tool = { name: "Write", input: { file_path: h.dirs.report, content: "done\n" } };
  h.installed.claude?.setScript({ turns: [{ tool }] });
  await h.session.open();
  const {
    ends: [end],
  } = await run(h, { name: "report", prompts: ["write the report"] });
  assert.equal(end?.status, "completed", JSON.stringify(end));
  assert.deepEqual(h.drafts, [], "hooks.request was not asked");
  assert.deepEqual(
    h.policy.map(({ outcome, method }) => ({ outcome, method })),
    [{ outcome: "approve", method: "Write" }],
  );
  assert.equal(readFileSync(h.dirs.report, "utf8"), "done\n");
  const log = readFileSync(join(h.dirs.jobDir, "approvals.log"), "utf8");
  assert.match(log, /approved write .*result\.md" by:policy/);
  assert.deepEqual(h.installed.verdicts(h), ["approve"]);
});

for (const link of ["symlink", "hardlink"] as const) {
  test(`claude: a ${link} at the canonical report name is routed to hooks.request`, opts, async (t) => {
    const h = harness(t, "claude", { name: link, prompts: ["write the report"], decide: byKind });
    const target = join(h.dirs.root, "elsewhere.md");
    writeFileSync(target, "original\n");
    if (link === "symlink") symlinkSync(target, h.dirs.report);
    else linkSync(target, h.dirs.report);
    const tool = { name: "Write", input: { file_path: h.dirs.report, content: "redirected\n" } };
    h.installed.claude?.setScript({ turns: [{ tool }] });
    await h.session.open();
    const {
      ends: [end],
    } = await run(h, { name: link, prompts: ["write the report"] });
    assert.equal(end?.status, "completed", JSON.stringify(end));
    assert.deepEqual(
      h.drafts.map(({ kind, method, paths }) => ({ kind, method, paths })),
      [{ kind: "file_change", method: "Write", paths: [h.dirs.report] }],
    );
    assert.deepEqual(h.policy, [], "no policy approval");
    assert.deepEqual(h.installed.verdicts(h), ["deny"]);
    assert.equal(readFileSync(target, "utf8"), "original\n", "the link target is untouched");
    assert.throws(() => readFileSync(join(h.dirs.jobDir, "approvals.log")), { code: "ENOENT" });
  });
}

test("claude: ask explicitly selects the SDK's default permission mode", opts, async (t) => {
  const h = harness(t, "claude", { name: "manual", prompts: [], approvals: "ask" });
  await h.session.open();
  assert.ok(h.installed.claude?.launches()[0]?.args.includes("--permission-mode=default"));
});

test("claude: fast mode is confirmed on init and on the result when the CLI reports it on", opts, async (t) => {
  const scenario = claudeScenario(
    "fast-on",
    { fastModeState: "on", turns: [{ text: "quick" }] },
    { spec: { speed: "fast" } },
  );
  const h = harness(t, "claude", scenario);
  const ready = await h.session.open();
  assert.equal(ready.speed, "fast");
  assert.equal(ready.effective.fastMode, true);
  assert.ok(h.installed.claude?.launches()[0]?.args.includes("--settings"), "fast mode is passed as flag settings");
  const {
    ends: [end],
  } = await run(h, scenario);
  assert.equal(end?.status, "completed", JSON.stringify(end));
  assert.equal(end?.speed, "fast");
});

for (const fastModeState of ["off", "cooldown"] as const) {
  test(`claude: fast mode ${fastModeState} on init is refused before any prompt`, opts, async (t) => {
    const scenario = claudeScenario(`fast-${fastModeState}`, { fastModeState }, { spec: { speed: "fast" } });
    const h = harness(t, "claude", scenario);
    await assert.rejects(h.session.open(), (error: unknown) => {
      const failure = error as { class?: string; code?: string; retryable?: boolean };
      assert.equal(failure.class, "model_unavailable");
      assert.equal(failure.code, "speed_unavailable");
      assert.equal(failure.retryable, fastModeState === "cooldown");
      return true;
    });
    assert.deepEqual(userFrames(h), []);
  });
}

const OPENCODE_MODEL = "deepseek/deepseek-v4-pro";
const OPENCODE_EFFORT = "high";

/** Makes the installed ACP wrapper record the child's environment before it execs the fake. */
function recordEnv(h: Harness): () => string[] {
  const wrapper = h.installed.spec.command;
  const file = join(h.dirs.root, "child.env");
  const [shebang, ...rest] = readFileSync(wrapper, "utf8").split("\n");
  writeFileSync(wrapper, [shebang, `env > ${quote(file)}`, ...rest].join("\n"), { mode: 0o755 });
  return () => readFileSync(file, "utf8").split("\n");
}

const opencodeConfig = (trust: HostSpec["trust"]): Scenario => ({
  name: "opencode-config",
  prompts: [],
  spec: { model: OPENCODE_MODEL, effort: OPENCODE_EFFORT, trust },
});

test("opencode: config mode selects the model then the effort", opts, async (t) => {
  const h = harness(t, "opencode", opencodeConfig({ folder: true, hooks: false, reason: "contract" }));
  const ready = await h.session.open();
  assert.equal(ready.model, OPENCODE_MODEL);
  assert.equal(ready.effective.reasoningEffort, OPENCODE_EFFORT);
});

test(
  "opencode: project config is suppressed and in-workdir overrides scrubbed unless hooks are explicitly trusted",
  opts,
  async (t) => {
    const suppressed = ["OPENCODE_CONFIG_PROJECT_DISABLE=1", "OPENCODE_DISABLE_PROJECT_CONFIG=1"];
    setEnv(t, "OPENCODE_CONFIG_PROJECT_DISABLE", undefined);
    setEnv(t, "OPENCODE_DISABLE_PROJECT_CONFIG", undefined);
    setEnv(t, "OPENCODE_CONFIG", "./opencode.json");
    setEnv(t, "OPENCODE_CONFIG_DIR", undefined);
    const untrusted = [
      { folder: true, hooks: false, reason: "unset" },
      { folder: true, hooks: false, explicitHooks: false, reason: "explicitly false" },
    ];
    for (const trust of untrusted) {
      const h = harness(t, "opencode", opencodeConfig(trust));
      const project = trust.explicitHooks === false ? h.dirs.root : h.dirs.workdir;
      mkdirSync(join(project, ".git"));
      writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main");
      process.env.OPENCODE_CONFIG_DIR = join(project, ".opencode");
      const env = recordEnv(h);
      await h.session.open();
      await h.session.close();
      const lines = env();
      for (const entry of suppressed) assert.ok(lines.includes(entry), `${entry} (${trust.reason})`);
      assert.ok(
        !lines.some((line) => line.startsWith("OPENCODE_CONFIG=")),
        `relative OPENCODE_CONFIG (${trust.reason})`,
      );
      assert.ok(!lines.some((line) => line.startsWith("OPENCODE_CONFIG_DIR=")), `in-workdir dir (${trust.reason})`);
    }

    // An explicitly trusted child loads project config even when this process inherited suppression.
    process.env.OPENCODE_CONFIG_PROJECT_DISABLE = "1";
    process.env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
    const h = harness(
      t,
      "opencode",
      opencodeConfig({ folder: true, hooks: true, explicitHooks: true, reason: "trusted" }),
    );
    process.env.OPENCODE_CONFIG_DIR = join(h.dirs.workdir, ".opencode");
    const env = recordEnv(h);
    await h.session.open();
    await h.session.close();
    const lines = env();
    assert.ok(!lines.some((line) => line.startsWith("OPENCODE_CONFIG_PROJECT_DISABLE=")));
    assert.ok(!lines.some((line) => line.startsWith("OPENCODE_DISABLE_PROJECT_CONFIG=")));
    assert.ok(lines.includes("OPENCODE_CONFIG=./opencode.json"));
    assert.ok(lines.includes(`OPENCODE_CONFIG_DIR=${join(h.dirs.workdir, ".opencode")}`));
  },
);

for (const mode of ["opencode-report-symlink", "opencode-report-hardlink"] as const) {
  test(`opencode: ${mode} is not approved by policy and reaches hooks.request`, opts, async (t) => {
    const scenario: Scenario = { name: mode, prompts: ["negative"], decide: byKind };
    const h = harness(t, "opencode", scenario);
    await h.session.open();
    const {
      ends: [end],
    } = await run(h, scenario);
    assert.equal(end?.status, "completed", JSON.stringify(end));
    assert.deepEqual(
      h.drafts.map(({ nativeId, kind }) => ({ nativeId, kind })),
      [{ nativeId: "301", kind: "file_change" }],
    );
    assert.deepEqual(h.policy, []);
    if (mode === "opencode-report-symlink")
      assert.equal(readFileSync(join(h.dirs.jobDir, "decoy.md"), "utf8"), "decoy\n");
    else assert.equal(readFileSync(h.dirs.report, "utf8"), "already written\n");
    assert.throws(() => readFileSync(join(h.dirs.jobDir, "approvals.log")), { code: "ENOENT" });
  });
}

const elicitation = {
  method: "mcpServer/elicitation/request",
  params: {
    ...{ threadId: "fixture-thread", turnId: null, serverName: "computer-use", mode: "form" },
    ...{ message: "Allow Computer Use to use Calculator?", requestedSchema: { type: "object", properties: {} } },
    _meta: {
      ...{ connector_id: "computer-use", codex_approval_kind: "mcp_tool_call" },
      ...{ tool_name: "click", tool_params: { app: "com.apple.calculator" } },
    },
  },
};

test(
  "codex: computer-use elicitation asks hooks.request; any other elicitation is declined by policy",
  opts,
  async (t) => {
    const requests = [
      { id: 40, ...elicitation },
      { id: 41, ...elicitation, params: { ...elicitation.params, serverName: "another-server" } },
    ];
    const scenario: Scenario = {
      name: "requests",
      prompts: ["fixture"],
      settle: false,
      decide: approveAll,
      codex: { requests },
    };
    const h = harness(t, "codex", scenario);
    await h.session.open();
    const [turn] = (await run(h, scenario)).ids;
    const wire = () =>
      readFileSync(join(h.dirs.root, "wire.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { id?: unknown; method?: string; result?: { action?: string } });
    const replies = await until(() => {
      const frames = wire().filter((frame) => !frame.method && frame.result?.action);
      return frames.length === 2 ? new Map(frames.map((frame) => [frame.id, frame.result?.action])) : undefined;
    }, "both elicitation replies");
    assert.deepEqual([replies.get(40), replies.get(41)], ["accept", "decline"]);
    assert.deepEqual(
      h.drafts.map(({ nativeId, nativeTurnId, kind, method }) => ({ nativeId, nativeTurnId, kind, method })),
      [{ nativeId: "40", nativeTurnId: turn, kind: "permission", method: elicitation.method }],
    );
    assert.deepEqual(h.policy, [{ outcome: "deny", method: elicitation.method, nativeId: "41", nativeTurnId: null }]);
  },
);

test(
  "codex: computer-use elicitation forwards advertised persist scopes and replies with _meta.persist",
  opts,
  async (t) => {
    const withPersist = (id: number, persist: unknown, extra: Record<string, unknown> = {}) => ({
      id,
      ...elicitation,
      params: {
        ...elicitation.params,
        _meta: { ...elicitation.params._meta, ...(persist === undefined ? {} : { persist }), ...extra },
      },
    });
    const requests = [
      withPersist(50, ["session", "always"]),
      withPersist(51, ["session", "always"]),
      withPersist(52, ["session", "always"]),
      withPersist(53, undefined, { allowPersistentApproval: true }),
      withPersist(54, undefined),
    ];
    const decisions: Record<string, Decision> = {
      "50": { kind: "approve", persist: "session" },
      "51": { kind: "approve", persist: "always" },
      "52": { kind: "approve" },
      "53": { kind: "deny" },
      "54": { kind: "approve" },
    };
    const scenario: Scenario = {
      name: "requests",
      prompts: ["fixture"],
      settle: false,
      decide: (draft) => decisions[draft.nativeId] ?? { kind: "deny" },
      codex: { requests },
    };
    const h = harness(t, "codex", scenario);
    await h.session.open();
    await run(h, scenario);
    const wire = () =>
      readFileSync(join(h.dirs.root, "wire.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              id?: number;
              method?: string;
              result?: { action?: string; content?: unknown; _meta?: unknown };
            },
        );
    const replies = await until(() => {
      const frames = wire().filter((frame) => !frame.method && frame.result?.action);
      return frames.length === 5 ? new Map(frames.map((frame) => [frame.id, frame.result])) : undefined;
    }, "all five elicitation replies");
    assert.deepEqual(
      h.drafts.map(({ nativeId, scope, persist }) => ({ nativeId, scope, persist })),
      [
        { nativeId: "50", scope: undefined, persist: ["session", "always"] },
        { nativeId: "51", scope: undefined, persist: ["session", "always"] },
        { nativeId: "52", scope: undefined, persist: ["session", "always"] },
        { nativeId: "53", scope: undefined, persist: ["always"] },
        { nativeId: "54", scope: "call", persist: undefined },
      ],
    );
    assert.deepEqual(replies.get(50), { action: "accept", content: {}, _meta: { persist: "session" } });
    assert.deepEqual(replies.get(51), { action: "accept", content: {}, _meta: { persist: "always" } });
    assert.deepEqual(replies.get(52), { action: "accept", content: {}, _meta: null });
    assert.deepEqual(replies.get(53), { action: "decline", content: null, _meta: null });
    assert.deepEqual(replies.get(54), { action: "accept", content: {}, _meta: null });
  },
);

test("codex: a requested service tier is verified on open and reported on turn end", opts, async (t) => {
  const scenario: Scenario = {
    name: "immediate",
    prompts: ["fixture"],
    codex: { thread: { serviceTier: "priority" } },
    spec: { speed: "priority" },
  };
  const h = harness(t, "codex", scenario);
  const ready = await h.session.open();
  assert.equal(ready.speed, "priority");
  assert.equal(ready.effective.serviceTier, "priority");
  const {
    ends: [end],
  } = await run(h, scenario);
  assert.equal(end?.status, "completed", JSON.stringify(end));
  assert.equal(end?.speed, "priority");
});

test("codex: archive sends thread/archive for the session's own thread", opts, async (t) => {
  const scenario: Scenario = { name: "immediate", prompts: ["fixture"] };
  const h = harness(t, "codex", scenario);
  const ready = await h.session.open();
  await run(h, scenario);
  await h.session.archive?.();
  const archived = readFileSync(join(h.dirs.root, "wire.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> })
    .filter((frame) => frame.method === "thread/archive");
  assert.deepEqual(
    archived.map((frame) => frame.params),
    [{ threadId: ready.nativeSessionId }],
  );
});

test("codex: a service tier Codex did not apply is refused as speed_unavailable", opts, async (t) => {
  for (const thread of [{ serviceTier: null }, { serviceTier: "default" }]) {
    const scenario: Scenario = { name: "immediate", prompts: [], codex: { thread }, spec: { speed: "priority" } };
    const h = harness(t, "codex", scenario);
    await assert.rejects(h.session.open(), { class: "model_unavailable", code: "speed_unavailable" });
    const started = readFileSync(join(h.dirs.root, "wire.jsonl"), "utf8").includes('"method":"turn/start"');
    assert.equal(started, false, "no turn was sent");
  }
});

test("muse: the requested model and effort are confirmed and a one-shot approval completes", opts, async (t) => {
  const scenario: Scenario = {
    name: "one-shot",
    prompts: ["one-shot"],
    approvals: "ask",
    decide: approveAll,
    spec: { model: "muse-ember-1.0", effort: "low" },
  };
  const h = harness(t, "muse", scenario);
  const ready = await h.session.open();
  assert.equal(ready.model, "muse-ember-1.0");
  assert.equal(ready.effective.reasoningEffort, "low");
  assert.equal(ready.effective.approvalMode, "promptUnmatched");
  const {
    ends: [end],
  } = await run(h, scenario);
  assert.equal(end?.status, "completed", JSON.stringify(end));
  assert.deepEqual(
    h.drafts.map(({ kind, nativeTurnId }) => ({ kind, nativeTurnId })),
    [{ kind: "command", nativeTurnId: end?.nativeTurnId }],
  );
  assert.deepEqual(h.installed.verdicts(h), ["approve"]);
});

test("muse: a steer resolves only after both the ack and the steered item arrive", opts, async (t) => {
  const scenario: Scenario = { name: "steer", prompts: ["steer"], spec: { effort: "high" } };
  const h = harness(t, "muse", scenario);
  await h.session.open();
  const turn = await h.start("steer");
  await h.session.steer?.(turn, "more", randomUUID());
  const end = await until(() => h.ended(turn), "turn.ended after steer");
  assert.equal(end.status, "completed", JSON.stringify(end));
});

test("muse: a steer after the turn ended is refused with SteerRefused", opts, async (t) => {
  const scenario: Scenario = { name: "steer-late", prompts: ["steer-late"], spec: { effort: "high" } };
  const h = harness(t, "muse", scenario);
  await h.session.open();
  const turn = await h.start("steer-late");
  await assert.rejects(
    h.session.steer?.(turn, "more", randomUUID()) ?? Promise.resolve(),
    (error: unknown) => error instanceof SteerRefused && /already finished/.test(error.message),
  );
  await h.session.interrupt();
  assert.equal((await until(() => h.ended(turn), "turn.ended after interrupt")).status, "interrupted");
});

// Issue #37: a user config.toml with sandbox_workspace_write.network_access = true must not leak into the
// thread. The override names only that dotted key, and a reply that still reports network access fails closed.
const networkOff = { "sandbox_workspace_write.network_access": false };
const resumeSpec = { resume: { nativeSessionId: "fixture-thread", sourceTurn: 1 } };
const wireFrames = (h: Harness) =>
  readFileSync(join(h.dirs.root, "wire.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });

for (const [method, spec] of [
  ["thread/start", {}],
  ["thread/resume", resumeSpec],
] as const) {
  test(`codex: ${method} enables structured input only for board workers`, opts, async (t) => {
    const h = harness(t, "codex", { name: "immediate", prompts: [], spec: { ...spec, boardQuestions: true } });
    await h.session.open();
    const params = wireFrames(h).find((frame) => frame.method === method)?.params;
    assert.deepEqual(params?.config, { ...networkOff, "features.default_mode_request_user_input": true });
  });

  test(`codex: ${method} refuses automatic review when ask is requested`, opts, async (t) => {
    const codex = { thread: { approvalsReviewer: "auto_review" } };
    const h = harness(t, "codex", { name: "immediate", prompts: [], approvals: "ask", codex, spec });
    await assert.rejects(h.session.open(), { class: "provider", message: /reviewer user/ });
    const params = wireFrames(h).find((frame) => frame.method === method)?.params;
    assert.equal(params?.approvalPolicy, "on-request");
    assert.equal(params?.approvalsReviewer, "user");
  });

  test(`codex: ${method} turns off inherited network access with a dotted config override`, opts, async (t) => {
    const scenario: Scenario = { name: "immediate", prompts: ["fixture"], codex: { inheritNetworkAccess: true }, spec };
    const h = harness(t, "codex", scenario);
    const ready = await h.session.open();
    assert.deepEqual(ready.effective.sandbox, {
      type: "workspaceWrite",
      writableRoots: [],
      networkAccess: false,
      excludeSlashTmp: false,
      excludeTmpdirEnvVar: false,
    });
    const {
      ends: [end],
    } = await run(h, scenario);
    assert.equal(end?.status, "completed", JSON.stringify(end));
    const frames = wireFrames(h);
    const thread = frames.find((frame) => frame.method === method);
    assert.equal(thread?.params?.sandbox, "workspace-write");
    assert.deepEqual(thread?.params?.config, networkOff);
    const turn = frames.find((frame) => frame.method === "turn/start");
    assert.deepEqual(turn?.params?.sandboxPolicy, {
      type: "workspaceWrite",
      writableRoots: [h.dirs.jobDir],
      networkAccess: false,
      excludeSlashTmp: false,
      excludeTmpdirEnvVar: false,
    });
  });

  test(`codex: ${method} still fails closed when Codex ignores the network override`, opts, async (t) => {
    const sandbox = { type: "workspaceWrite", writableRoots: [], networkAccess: true };
    const codex = { inheritNetworkAccess: true, thread: { sandbox } };
    const h = harness(t, "codex", { name: "immediate", prompts: [], codex, spec });
    await assert.rejects(h.session.open(), { class: "provider", message: /workspace-write sandboxing/ });
    const frames = wireFrames(h);
    assert.deepEqual(frames.find((frame) => frame.method === method)?.params?.config, networkOff);
    const started = frames.some((frame) => frame.method === "turn/start");
    assert.equal(started, false, "no turn was sent");
  });
}

test(
  "agy: suffixed models split into base model and thought_level, and unsuffixed IDs pass through",
  opts,
  async (t) => {
    const cases = [
      {
        name: "agy-start-carbon",
        model: "gemini-4-neon-xhigh",
        effort: null,
        wantModel: "gemini-4-neon",
        wantEffort: "xhigh",
      },
      {
        name: "agy-config",
        model: "claude-opus-5-5-high",
        effort: null,
        wantModel: "claude-opus-5-5",
        wantEffort: "high",
      },
      {
        name: "agy-config",
        model: "gemini-4-neon-xhigh",
        effort: "xhigh",
        wantModel: "gemini-4-neon",
        wantEffort: "xhigh",
      },
      { name: "agy-config", model: "gemini-4-carbon", effort: null, wantModel: "gemini-4-carbon", wantEffort: "high" },
      { name: "agy-config", model: "gemini-4-carbon", effort: "low", wantModel: "gemini-4-carbon", wantEffort: "low" },
      { name: "agy-config", model: "claude-opus-5-5", effort: null, wantModel: "claude-opus-5-5", wantEffort: "high" },
      {
        name: "agy-config",
        model: "gemini-pro-orchestrator-neon",
        effort: null,
        wantModel: "gemini-pro-orchestrator-neon",
        wantEffort: null,
      },
    ] as const;
    for (const c of cases) {
      const h = harness(t, "agy", { name: c.name, prompts: ["ok"], spec: { model: c.model, effort: c.effort } });
      const ready = await h.session.open();
      assert.equal(ready.model, c.wantModel, `${c.model} model`);
      assert.equal(ready.effective.reasoningEffort, c.wantEffort, `${c.model} effort`);
      assert.equal(ready.effective.mode, "auto");
      await h.session.close();
    }
  },
);

test(
  "agy: conflicting model suffix and -e effort, unsupported effort, or unknown model fail as model_unavailable",
  opts,
  async (t) => {
    const cases = [
      { model: "gemini-4-neon-xhigh", effort: "low", match: /conflicts with requested effort low/ },
      { model: "gemini-4-carbon-xhigh", effort: null, match: /does not offer reasoning_effort xhigh/ },
      { model: "gemini-4-neon-bogus", effort: null, match: /does not offer model gemini-4-neon-bogus/ },
    ] as const;
    for (const c of cases) {
      const h = harness(t, "agy", { name: "agy-config", prompts: [], spec: { model: c.model, effort: c.effort } });
      await assert.rejects(h.session.open(), (error: unknown) => {
        const failure = error as { class?: string; message?: string };
        assert.equal(failure.class, "model_unavailable");
        assert.match(failure.message ?? "", c.match);
        return true;
      });
    }
  },
);

test(
  "agy: mode selects auto, refuses ask over ACP, and fails closed if mode is unapplied or resets effort",
  opts,
  async (t) => {
    const auto = harness(t, "agy", { name: "agy-config", prompts: ["ok"], approvals: "auto" });
    assert.equal((await auto.session.open()).effective.mode, "auto");

    const ask = harness(t, "agy", { name: "agy-config", prompts: [], approvals: "ask" });
    await assert.rejects(ask.session.open(), { class: "provider", message: /approvals ask.*pane/ });

    for (const name of ["agy-mode-refused", "agy-no-auto-mode"] as const) {
      const refused = harness(t, "agy", { name, prompts: [], approvals: "auto" });
      await assert.rejects(refused.session.open(), {
        class: "provider",
        message: /mode auto.*rex-pack config set agy\.transport pane/,
      });
    }

    const reset = harness(t, "agy", {
      name: "agy-mode-resets-effort",
      prompts: [],
      spec: { model: "gemini-4-neon", effort: "xhigh" },
    });
    await assert.rejects(reset.session.open(), {
      class: "model_unavailable",
      message: /did not keep reasoning_effort xhigh/,
    });
  },
);

test("agy: missing additionalDirectories capability fails session open with an update/pane hint", opts, async (t) => {
  const h = harness(t, "agy", { name: "agy-no-add-dir", prompts: [] });
  await assert.rejects(h.session.open(), {
    class: "provider",
    message: /additionalDirectories.*update agy.*agy\.transport pane/,
  });
});

test(
  "agy: canonical write_file and edit_file are auto-approved; non-canonical, mismatched, audit-failed, custom, and links ask",
  opts,
  async (t) => {
    const h = harness(t, "agy", { name: "agy-permissions", prompts: ["permissions"] });
    await h.session.open();
    const {
      ends: [end],
    } = await run(h, { name: "agy-permissions", prompts: ["permissions"] });
    assert.equal(end?.status, "completed", JSON.stringify(end));
    assert.equal(readFileSync(h.dirs.report, "utf8"), "report edited\n");
    assert.deepEqual(
      h.policy.map(({ outcome, nativeId }) => ({ outcome, nativeId })),
      [
        { outcome: "approve", nativeId: '"1"' },
        { outcome: "approve", nativeId: '"2"' },
      ],
    );
    assert.deepEqual(
      h.drafts.map(({ nativeId, kind, command, cwd }) => ({ nativeId, kind, command, cwd })),
      [
        { nativeId: '"3"', kind: "file_change", command: undefined, cwd: undefined },
        { nativeId: '"4"', kind: "command", command: "date", cwd: "/fixture/sub" },
        { nativeId: '"5"', kind: "file_change", command: undefined, cwd: undefined },
        { nativeId: '"6"', kind: "file_change", command: undefined, cwd: undefined },
      ],
    );
    const log = readFileSync(join(h.dirs.jobDir, "approvals.log"), "utf8").trim().split("\n");
    assert.equal(log.length, 2);

    for (const mode of [
      "agy-report-symlink",
      "agy-report-hardlink",
      "agy-report-noncanonical",
      "agy-report-input-mismatch",
      "agy-report-diff-mismatch",
      "agy-report-audit-failure",
    ] as const) {
      const neg = harness(t, "agy", { name: mode, prompts: ["negative"], decide: byKind });
      await neg.session.open();
      const {
        ends: [negEnd],
      } = await run(neg, { name: mode, prompts: ["negative"] });
      assert.equal(negEnd?.status, "completed", JSON.stringify(negEnd));
      assert.deepEqual(neg.policy, [], mode);
      assert.deepEqual(
        neg.drafts.map(({ nativeId, kind }) => ({ nativeId, kind })),
        [{ nativeId: '"301"', kind: "file_change" }],
        mode,
      );
    }
  },
);

test(
  "agy: workspace hooks, plugins, custom agents, MCP configs, and redirects fail closed before spawn unless explicitHooks is set",
  opts,
  async (t) => {
    const blockedFiles = [
      [".agents", "hooks.json"],
      [".agent", "mcp_config.json"],
      ["_agents", "plugins", "demo", "plugin.json"],
      ["_agent", "plugins.json"],
      [".agents", "agents", "auditor.md"],
      [".agents", "agents.json"],
      [".agents", "settings.json"],
      [".gemini", "config.json"],
    ];
    for (const parts of blockedFiles) {
      const h = harness(t, "agy", { name: "agy-config", prompts: [] });
      const dir = join(h.dirs.workdir, ...parts.slice(0, -1));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(h.dirs.workdir, ...parts), "{}\n");
      await assert.rejects(h.session.open(), { class: "provider", code: "project_hooks_untrusted" });
      assert.equal(
        h.events.some((e) => e.type === "spawned"),
        false,
        `${parts.join("/")} must refuse before spawning agy`,
      );
    }

    // Rules, skills, and workflows are prompt data, not auto-executed code.
    const allowed = harness(t, "agy", { name: "agy-config", prompts: ["ok"] });
    writeFileSync(join(allowed.dirs.workdir, "GEMINI.md"), "# rules\n");
    writeFileSync(join(allowed.dirs.workdir, "AGENTS.md"), "# rules\n");
    mkdirSync(join(allowed.dirs.workdir, ".agents", "skills", "demo"), { recursive: true });
    writeFileSync(join(allowed.dirs.workdir, ".agents", "skills", "demo", "SKILL.md"), "---\nname: demo\n---\n");
    mkdirSync(join(allowed.dirs.workdir, ".agents", "workflows"), { recursive: true });
    writeFileSync(join(allowed.dirs.workdir, ".agents", "workflows", "demo.md"), "# workflow\n");
    assert.equal((await allowed.session.open()).model, "gemini-4-neon");

    // With explicitHooks: true (--trust-hooks), project hooks are allowed to launch.
    const trusted = harness(t, "agy", {
      name: "agy-config",
      prompts: ["ok"],
      spec: { trust: { folder: true, hooks: true, explicitHooks: true, reason: "trusted" } },
    });
    mkdirSync(join(trusted.dirs.workdir, ".agents"), { recursive: true });
    writeFileSync(join(trusted.dirs.workdir, ".agents", "hooks.json"), "{}\n");
    assert.equal((await trusted.session.open()).model, "gemini-4-neon");
  },
);

test(
  "agy: checkAuth validates session/list shape in an empty private dir and open fails sign_in with hint",
  opts,
  async (t) => {
    const signedOut = FAKES.agy.install(t, dirs(t, "agy"), { name: "agy-signed-out", prompts: [] });
    assert.equal(await PROVIDERS.agy.checkAuth(signedOut.spec.command, 10_000), "signed_out");

    for (const mode of ["agy-auth-error", "agy-auth-invalid", "agy-auth-null"] as const) {
      const invalid = FAKES.agy.install(t, dirs(t, "agy"), { name: mode, prompts: [] });
      assert.equal(await PROVIDERS.agy.checkAuth(invalid.spec.command, 10_000), "unverified", mode);
    }

    const h = harness(t, "agy", { name: "agy-signed-out", prompts: [] });
    await assert.rejects(h.session.open(), (error: unknown) => {
      const failure = error as { class?: string; message?: string };
      assert.equal(failure.class, "sign_in");
      assert.match(failure.message ?? "", /Run `agy` to sign in\./);
      return true;
    });
  },
);

test("archiveThreads: on by default, codex's setting covers its use: variants, and a variant can override it", () => {
  assert.equal(resolveWorker("codex", {}).archiveThreads, true);
  const off = { workers: { codex: { archiveThreads: false }, work: { use: "codex" } } };
  assert.equal(resolveWorker("codex", off).archiveThreads, false);
  assert.equal(resolveWorker("work", off).archiveThreads, false);
  const override = { workers: { codex: { archiveThreads: false }, work: { use: "codex", archiveThreads: true } } };
  assert.equal(resolveWorker("work", override).archiveThreads, true);
  assert.equal(
    resolveWorker("codex", { workers: { work: { use: "codex", archiveThreads: false } } }).archiveThreads,
    true,
  );
});

test("agy: worker defaults to structured ACP, ask falls back to pane unless structured is pinned", () => {
  const acp = resolveWorker("agy", {}, "gemini-4-neon-xhigh", "xhigh");
  assert.equal(acp.transport, "structured");
  assert.equal(acp.model, "gemini-4-neon-xhigh");
  assert.equal(acp.effort, "xhigh");
  for (const config of [{}, { workers: { agy: { approvals: "ask" as const } } }]) {
    const ask = resolveWorker("agy", config, undefined, undefined, config.workers ? undefined : "ask");
    assert.equal(ask.transport, "pane");
    assert.equal(ask.approvals, "ask");
    assert.equal(ask.launchDetail, "agy: approvals ask requires the pane transport");
  }
  assert.ok(listWorkers({ workers: { agy: { approvals: "ask" } } }).some((w) => w.name === "agy"));
  assert.throws(
    () => resolveWorker("agy", { workers: { agy: { transport: "structured" } } }, undefined, undefined, "ask"),
    /does not provide ask-first approvals over ACP; use `rex-pack config set agy\.transport pane` for ask-first/,
  );

  const pane = resolveWorker("agy", { workers: { agy: { transport: "pane" } } }, "gemini-4-neon-xhigh");
  assert.equal(pane.transport, "pane");
  assert.deepEqual(pane.args("/tmp/job").slice(0, 4), ["--model", "gemini-4-neon-xhigh", "--mode", "auto"]);
  const paneAsk = resolveWorker("agy", { workers: { agy: { transport: "pane" } } }, undefined, undefined, "ask");
  assert.equal(paneAsk.transport, "pane");
  assert.equal(paneAsk.approvals, "ask");
  assert.deepEqual(paneAsk.args("/tmp/job"), ["--add-dir", "/tmp/job"]);
  assert.throws(
    () => resolveWorker("agy", { workers: { agy: { transport: "pane" } } }, undefined, "high"),
    /selects effort/,
  );
});

test(
  "agy: structured launch pins argv to `agy acp`, blocks .agents/hooks.json without --trust-hooks, and allows it with --trust-hooks",
  opts,
  async (t) => {
    const repoRoot = here("../..");
    const artifactsDir = join(repoRoot, ".agent-artifacts");
    const artifactsExisted = existsSync(artifactsDir);
    mkdirSync(artifactsDir, { recursive: true });
    const state = realpathSync(mkdtempSync(join(artifactsDir, "agy-launch-")));
    const workRoot = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-agy-launch-")));
    const workdir = join(workRoot, "work");
    const binDir = join(workRoot, "bin");
    const id = `agy-${randomUUID().slice(0, 8)}`;
    const jobDir = join(state, "jobs", id);
    const report = join(jobDir, "result.md");
    const argvLog = join(workRoot, "argv.txt");
    mkdirSync(join(workdir, ".agents"), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(join(workdir, ".agents", "hooks.json"), "{}\n");

    const agyBin = script(join(binDir, "agy"), [
      `printf '%s\\n' "$0" "$@" > ${quote(argvLog)}`,
      '[ "$#" -eq 1 ] && [ "$1" = "acp" ] || exit 64',
      `exec ${[process.execPath, FAKE_ACP, "agy-config", report, "agy", jobDir].map(quote).join(" ")}`,
    ]);

    const panes = new Map<string, { child: ChildProcessWithoutNullStreams; listed: boolean }>();
    let openedCount = 0;
    const rex: Rex = {
      async open(o: OpenPane) {
        openedCount++;
        const block = `pane-${openedCount}`;
        const child = spawn(o.command, o.args, { cwd: o.dir, env: { PATH: process.env.PATH ?? "" } });
        panes.set(block, { child, listed: true });
        return block;
      },
      status: async () => null,
      alive: async (block) => {
        const child = panes.get(block)?.child;
        return !!child && child.exitCode === null && child.signalCode === null;
      },
      screen: async () => "",
      type: async () => undefined,
      key: async () => undefined,
      close: async (block) => {
        const pane = panes.get(block);
        if (!pane) return;
        pane.listed = false;
        if (pane.child.exitCode === null && pane.child.signalCode === null) pane.child.kill("SIGHUP");
      },
      exists: async (block) => panes.get(block)?.listed ?? false,
      lookup: async (block) => (panes.get(block)?.listed ? "open" : "gone"),
      changed: async () => undefined,
    };
    const transport = new HostTransport(rex, state);
    const job = Job.parse({
      id,
      job_dir: jobDir,
      workdir,
      label: id,
      provider: "agy",
      parent_block: "parent",
      block_id: null,
      model: "cli-default",
      status: "launching",
      detail: null,
      created_at: new Date().toISOString(),
      sent_at: null,
      finished_at: null,
      transport: "host",
    });
    t.after(async () => {
      await transport.stop(job).catch(() => undefined);
      for (const { child } of panes.values()) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
      rmSync(state, { recursive: true, force: true });
      rmSync(workRoot, { recursive: true, force: true });
      if (!artifactsExisted) {
        try {
          rmdirSync(artifactsDir);
        } catch {
          // Another test or process may have created an entry concurrently.
        }
      }
    });

    const worker = resolveWorker("agy", { workers: { agy: { command: agyBin } } });
    assert.equal(worker.transport, "structured");

    const blocked = await transport.launch(job, {
      worker,
      trust: true,
      trustHooks: false,
      timeoutMs: 10_000,
      anchor: "parent",
      split: "right",
      opened: (block) => {
        job.block_id = block;
      },
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, "blocked");
    assert.match(blocked.detail, /--trust-hooks/);
    assert.equal(openedCount, 0, "blocked launch must not open a pane");

    const allowed = await transport.launch(job, {
      worker,
      trust: true,
      trustHooks: true,
      timeoutMs: 10_000,
      anchor: "parent",
      split: "right",
      opened: (block) => {
        job.block_id = block;
      },
    });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    const lines = readFileSync(argvLog, "utf8").trim().split("\n");
    assert.deepEqual([basename(lines[0] ?? ""), ...lines.slice(1)], ["agy", "acp"]);
    assert.equal(await transport.stop(job), "closed");
  },
);

test("pi: a handled prompt ends the turn at once instead of waiting for agent_settled", opts, async (t) => {
  const h = harness(t, "pi", { name: "handled", prompts: ["/slash"] });
  await h.session.open();
  const { ends } = await run(h, { name: "handled", prompts: ["/slash"] });
  assert.equal(ends.length, 1);
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  assert.ok(
    h.events.some((e) => e.type === "notice" && /handled the input/.test(e.text)),
    "a notice records the handled disposition",
  );
});

test("pi: select dialogs become question requests and return the chosen option", opts, async (t) => {
  const scenario: Scenario = { name: "dialog-select", prompts: ["ask"], decide: answerQuestion("b") };
  const h = harness(t, "pi", scenario);
  assert.deepEqual(h.session.capabilities, { approvals: false, questions: true, interrupt: true, modelList: "none" });
  await h.session.open();
  const { ids, ends } = await run(h, scenario);
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  const nativeTurnId = ids[0];
  assert.ok(nativeTurnId);
  assert.deepEqual(h.drafts, [
    {
      kind: "question",
      blocking: true,
      nativeId: "ui-1",
      method: "select",
      nativeTurnId,
      title: "Pick one",
      questions: [{ id: "ui-1", text: "Pick one", options: ["a", "b"], secret: false }],
    },
  ]);
  await dialogReport(h);
});

test("pi: a dialog before prompt acknowledgement uses a null native turn and completes", opts, async (t) => {
  const scenario: Scenario = { name: "dialog-pre-ack", prompts: ["ask"], decide: answerQuestion("answered first") };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  const { ends } = await run(h, scenario);
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  assert.equal(h.drafts.length, 1);
  assert.equal(h.drafts[0]?.nativeTurnId, null);
  await dialogReport(h);
});

test("pi: a pre-ack dialog suspends the prompt timeout watchdog", opts, async (t) => {
  const scenario: Scenario = {
    name: "dialog-pre-ack",
    prompts: ["ask"],
    decide: async (draft, signal) => {
      await sleep(180);
      return answerQuestion("answered first")(draft, signal);
    },
  };
  const h = harness(t, "pi", scenario, piSlowSession);
  await h.session.open();
  const running = run(h, scenario);
  await until(() => h.drafts.length === 1, "the delayed pre-ack dialog");
  assert.equal(h.drafts[0]?.nativeTurnId, null);
  const { ends } = await running;
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  assert.equal(ends[0]?.failure, undefined);
  assert.equal(h.session.isUsable?.(), true, "the prompt did not retire the session");
  assert.equal(
    h.events.some((e) => e.type === "exited"),
    false,
  );
  await dialogReport(h);
});

test("pi: an expired timed dialog withdraws without a late reply before the next live one", opts, async (t) => {
  const scenario: Scenario = {
    name: "dialog-expired-then-live",
    prompts: ["ask"],
    decide: async (draft, signal) => {
      // Reply to the expired dialog after Pi's 150ms timeout has already settled it locally.
      if (draft.nativeId === "ui-expired") {
        await sleep(250);
        return answerQuestion("late")(draft, signal);
      }
      return answerQuestion("live")(draft, signal);
    },
  };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  const running = run(h, scenario);
  await until(
    () => h.events.some((e) => e.type === "request.withdrawn" && e.nativeId === "ui-expired"),
    "the expired dialog to be withdrawn",
  );
  const { ends } = await running;
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  assert.deepEqual(
    h.drafts.map((draft) => draft.nativeId),
    ["ui-expired", "ui-live"],
    "the expired question is withdrawn before the live one is answered",
  );
  await dialogReport(h);
  await sleep(120);
  assert.equal(
    h.events.some((e) => e.type === "request.withdrawn" && e.nativeId === "ui-live"),
    false,
    "the live dialog stays open until answered",
  );
  assert.equal(
    h.events.some((e) => e.type === "exited"),
    false,
    "the fake received no late reply",
  );
  assert.equal(h.session.isUsable?.(), true, "the late reply did not retire the session");
});

test("pi: a dialog reusing the expired id opens a fresh question", opts, async (t) => {
  const scenario: Scenario = {
    name: "dialog-reused-id",
    prompts: ["ask"],
    decide: async (draft, signal) => {
      if (draft.title === "Expired") {
        await sleep(300);
        return answerQuestion("late")(draft, signal);
      }
      return answerQuestion("live")(draft, signal);
    },
  };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  const running = run(h, scenario);
  await until(
    () => h.events.some((e) => e.type === "request.withdrawn" && e.nativeId === "ui-reused"),
    "the expired dialog to be withdrawn",
  );
  const { ends } = await running;
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  assert.deepEqual(
    h.drafts.map((draft) => [draft.nativeId, draft.title]),
    [
      ["ui-reused", "Expired"],
      ["ui-reused", "Live"],
    ],
    "the reused id opens a second question after the first expired",
  );
  assert.equal(
    h.events.filter((e) => e.type === "request.withdrawn" && e.nativeId === "ui-reused").length,
    1,
    "only the expired dialog is withdrawn",
  );
  assert.equal(
    h.events.some((e) => e.type === "notice" && /Ignored a duplicate Pi extension dialog/.test(e.text)),
    false,
    "the reused id is not treated as a duplicate of the expired dialog",
  );
  await dialogReport(h);
  await sleep(120);
  assert.equal(
    h.events.some((e) => e.type === "exited"),
    false,
    "the fake received no late reply",
  );
  assert.equal(h.session.isUsable?.(), true, "the late reply did not retire the session");
});

test("pi: an expired pre-ack dialog resumes the prompt watchdog and times out", opts, async (t) => {
  const scenario: Scenario = { name: "dialog-expired-pre-ack", prompts: ["ask"], decide: hold, settle: false };
  const h = harness(t, "pi", scenario, piSlowSession);
  await h.session.open();
  const starting = h.start("ask");
  await until(() => h.drafts.length === 1, "the expired pre-ack dialog");
  assert.equal(h.drafts[0]?.nativeTurnId, null);
  await until(
    () => h.events.some((e) => e.type === "request.withdrawn" && e.nativeId === "ui-pre-expired"),
    "the expired pre-ack dialog to be withdrawn",
  );
  await assert.rejects(starting, { class: "transport", message: /Pi prompt timed out/ });
  await until(() => !h.session.isUsable?.(), "the session to be retired after timeout");
});

for (const [name, answer, label] of [
  ["dialog-confirm-yes", " yes ", "true"],
  ["dialog-confirm-no", "NO", "false"],
] as const) {
  test(`pi: confirm dialog maps its answer to ${label}`, opts, async (t) => {
    const scenario: Scenario = { name, prompts: ["ask"], decide: answerQuestion(answer) };
    const h = harness(t, "pi", scenario);
    await h.session.open();
    const { ends } = await run(h, scenario);
    assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
    assert.equal(h.drafts.length, 1, "the fire-and-forget notification creates no request");
    const draft = h.drafts[0];
    assert.ok(draft);
    assert.equal(draft.kind, "question");
    assert.equal(draft.blocking, true);
    assert.equal(draft.method, "confirm");
    assert.equal(draft.title, "Sure?");
    assert.deepEqual(draft.questions, [
      { id: draft.nativeId, text: "Sure?\n\nContinue?", options: ["Yes", "No"], secret: false },
    ]);
    await dialogReport(h);
  });
}

test("pi: confirm question text includes a distinct message", opts, async (t) => {
  const scenario: Scenario = { name: "dialog-confirm-message", prompts: ["ask"], decide: answerQuestion("yes") };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  const { ends } = await run(h, scenario);
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  const draft = h.drafts[0];
  assert.ok(draft);
  assert.equal(draft.title, "Confirm");
  assert.deepEqual(draft.questions, [
    {
      id: "ui-confirm-message",
      text: "Confirm\n\nApply the consequential change",
      options: ["Yes", "No"],
      secret: false,
    },
  ]);
  await dialogReport(h);
});

for (const [name, method, title, text, answer] of [
  ["dialog-input", "input", "Enter value", "Enter value\n\nPlaceholder: value", "typed value"],
  ["dialog-editor", "editor", "Edit text", "Edit text\n\nCurrent text (reply replaces it):\nbefore", "line 1\nline 2"],
] as const) {
  test(`pi: ${method} dialog returns its edited value`, opts, async (t) => {
    const scenario: Scenario = { name, prompts: ["ask"], decide: answerQuestion(answer) };
    const h = harness(t, "pi", scenario);
    await h.session.open();
    const { ends } = await run(h, scenario);
    assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
    const draft = h.drafts[0];
    assert.ok(draft);
    assert.equal(draft.kind, "question");
    assert.equal(draft.blocking, true);
    assert.equal(draft.method, method);
    assert.equal(draft.title, title);
    assert.deepEqual(draft.questions, [{ id: draft.nativeId, text, secret: false }]);
    await dialogReport(h);
  });
}

test("pi: an explicitly empty input answer is returned", opts, async (t) => {
  const scenario: Scenario = { name: "dialog-input-empty", prompts: ["ask"], decide: answerQuestion("") };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  const { ends } = await run(h, scenario);
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  assert.equal(h.drafts.length, 1);
  assert.deepEqual(h.drafts[0]?.questions, [{ id: "ui-input-empty", text: "Enter value", secret: false }]);
  await dialogReport(h);
});

test("pi: a missing dialog title falls back to the method", opts, async (t) => {
  const scenario: Scenario = { name: "dialog-fallback", prompts: ["ask"], decide: answerQuestion("fallback") };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  const { ends } = await run(h, scenario);
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  const draft = h.drafts[0];
  assert.ok(draft);
  assert.equal(draft.title, "input");
  assert.deepEqual(draft.questions, [{ id: "ui-fallback", text: "input", secret: false }]);
  await dialogReport(h);
});

for (const [name, decision] of [
  ["dialog-cancel", { kind: "cancel" }],
  ["dialog-deny", { kind: "deny" }],
  ["dialog-approve", { kind: "approve" }],
] as const) {
  test(`pi: ${name} maps a non-answer decision to cancellation`, opts, async (t) => {
    const scenario: Scenario = { name, prompts: ["ask"], decide: async () => decision };
    const h = harness(t, "pi", scenario);
    await h.session.open();
    const { ends } = await run(h, scenario);
    assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
    assert.equal(h.drafts.length, 1);
    await dialogReport(h);
  });
}

test("pi: a rejected question request cancels the dialog", opts, async (t) => {
  const scenario: Scenario = {
    name: "dialog-reject",
    prompts: ["ask"],
    decide: async () => {
      throw new Error("host request failed");
    },
  };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  const { ends } = await run(h, scenario);
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  await dialogReport(h);
});

test("pi: malformed dialog options are cancelled without a host question", opts, async (t) => {
  const scenario: Scenario = { name: "dialog-malformed", prompts: ["ask"] };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  const { ends } = await run(h, scenario);
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  assert.equal(h.drafts.length, 0);
  assert.ok(h.events.some((e) => e.type === "notice" && /Cancelled a Pi extension dialog \(select\)/.test(e.text)));
  await dialogReport(h);
});

test("pi: a malformed confirm message is cancelled without a host question", opts, async (t) => {
  const scenario: Scenario = { name: "dialog-confirm-bad-message", prompts: ["ask"] };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  const { ends } = await run(h, scenario);
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  assert.equal(h.drafts.length, 0);
  assert.ok(h.events.some((e) => e.type === "notice" && /Cancelled a Pi extension dialog \(confirm\)/.test(e.text)));
  await dialogReport(h);
});

test("pi: a dialog without an id cannot create a host question", opts, async (t) => {
  const scenario: Scenario = { name: "dialog-malformed-id", prompts: ["ask"] };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  const { ends } = await run(h, scenario);
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  assert.equal(h.drafts.length, 0);
  assert.ok(
    h.events.some((e) => e.type === "notice" && /Ignored a malformed Pi extension dialog without an id/.test(e.text)),
  );
  await dialogReport(h);
});

for (const [name, method] of [
  ["dialog-unknown", "not-a-dialog"],
  ["dialog-missing-method", "unknown"],
] as const) {
  test(`pi: ${name} is cancelled without a host question`, opts, async (t) => {
    const scenario: Scenario = { name, prompts: ["ask"] };
    const h = harness(t, "pi", scenario);
    await h.session.open();
    const { ends } = await run(h, scenario);
    assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
    assert.equal(h.drafts.length, 0);
    assert.ok(h.events.some((e) => e.type === "notice" && e.text.includes(`(${method})`)));
    await dialogReport(h);
  });
}

test("pi: fire-and-forget methods create no request or response", opts, async (t) => {
  const scenario: Scenario = { name: "dialog-fire-and-forget", prompts: ["ask"] };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  const { ends } = await run(h, scenario);
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  assert.equal(h.drafts.length, 0);
  assert.equal(
    h.events.some((e) => e.type === "notice" && /Cancelled a Pi extension dialog/.test(e.text)),
    false,
  );
  await dialogReport(h);
  const exited = await until(
    () => h.events.find((event): event is Extract<SessionEvent, { type: "exited" }> => event.type === "exited"),
    "Pi fake to exit cleanly",
  );
  assert.equal(exited.code, 0);
});

test("pi: tool events carry kind, duration and failure status", opts, async (t) => {
  const h = harness(t, "pi", { name: "tools", prompts: ["tools"] });
  await h.session.open();
  const { ends } = await run(h, { name: "tools", prompts: ["tools"] });
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  const toolEvents = h.events.filter((e) => e.type === "tool");
  assert.equal(toolEvents.length, 4);
  const [start, end, , failedEnd] = toolEvents as Extract<SessionEvent, { type: "tool" }>[];
  assert.equal(start.status, "started");
  assert.equal(start.kind, "run");
  assert.equal(end.status, "completed");
  assert.equal(end.durationMs, 12);
  assert.equal(failedEnd.status, "failed");
});

test("pi: a usage-limit failure ends the turn as failed, classified retryable", opts, async (t) => {
  const h = harness(t, "pi", { name: "retry-fail", prompts: ["limit"] });
  await h.session.open();
  const { ends } = await run(h, { name: "retry-fail", prompts: ["limit"] });
  assert.equal(ends[0]?.status, "failed", JSON.stringify(ends[0]));
  assert.equal(ends[0]?.failure?.class, "usage_limit", JSON.stringify(ends[0]?.failure));
  assert.equal(ends[0]?.failure?.retryable, true);
});

test("pi: a bogus model that makes Pi exit before replying fails as model_unavailable", opts, async (t) => {
  const h = harness(t, "pi", { name: "wrong-model", prompts: [], spec: { model: "bogus-model" } });
  await assert.rejects(h.session.open(), { class: "model_unavailable" });
});

for (const scenario of ["ambiguous-model", "no-models", "unknown-provider"] as const) {
  test(`pi: a real Pi startup failure (${scenario}) fails as model_unavailable`, opts, async (t) => {
    const h = harness(t, "pi", { name: scenario, prompts: [] });
    await assert.rejects(h.session.open(), { class: "model_unavailable" });
  });
}

test("pi: a fuzzy model pattern Pi resolves is accepted", opts, async (t) => {
  const h = harness(t, "pi", { name: "turn", prompts: [], spec: { model: "FAKE-model" } });
  const ready = await h.session.open();
  assert.equal(ready.model, "fake-model");
});

test("pi: a model pattern with a :thinking suffix is accepted", opts, async (t) => {
  const h = harness(t, "pi", { name: "turn", prompts: [], spec: { model: "fake/fake-model:low" } });
  const ready = await h.session.open();
  assert.equal(ready.model, "fake-model");
});

test("pi: every thinking level suffix (off..max) is stripped before validation", opts, async (t) => {
  for (const suffix of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    const h = harness(t, "pi", { name: "turn", prompts: [], spec: { model: `fake-model:${suffix}` } });
    const ready = await h.session.open();
    assert.equal(ready.model, "fake-model", `suffix ${suffix}`);
    await h.session.close();
  }
});

test("pi: a thinking level Pi clamps is reported as effective instead of failing open", opts, async (t) => {
  const h = harness(t, "pi", { name: "clamped-thinking", prompts: [], effort: "xhigh" });
  const ready = await h.session.open();
  assert.deepEqual(ready.effective, { thinkingLevel: "high", model: ready.effective?.model });
});

test("pi: a queued prompt runs normally and ends completed", opts, async (t) => {
  const h = harness(t, "pi", { name: "queued", prompts: ["later"] });
  await h.session.open();
  const { ends } = await run(h, { name: "queued", prompts: ["later"] });
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
});

test("pi: a failed prompt reply rejects the turn without killing the session", opts, async (t) => {
  const h = harness(t, "pi", { name: "prompt-failure", prompts: ["boom"] });
  await h.session.open();
  await assert.rejects(h.start("boom"), { message: /provider exploded/ });
  assert.equal(h.session.isUsable?.() ?? false, true, "a command failure leaves the session usable");
});

test("pi: sequential turns run on one session", opts, async (t) => {
  const h = harness(t, "pi", { name: "turn", prompts: ["one", "two"] });
  await h.session.open();
  const { ends } = await run(h, { name: "turn", prompts: ["one", "two"] });
  assert.equal(ends.length, 2);
  assert.deepEqual(
    ends.map((e) => e?.status),
    ["completed", "completed"],
  );
});

test("pi: an empty errorMessage still yields a non-empty failure", opts, async (t) => {
  const h = harness(t, "pi", { name: "empty-error", prompts: ["x"] });
  await h.session.open();
  const { ends } = await run(h, { name: "empty-error", prompts: ["x"] });
  assert.equal(ends[0]?.status, "failed");
  assert.ok(ends[0]?.failure?.message.trim(), "failure text is not empty");
});

test("pi: interrupt clears the queue before aborting (the fake aborts without a cleared queue)", opts, async (t) => {
  const h = harness(t, "pi", { name: "blocking", prompts: ["slow"] });
  await h.session.open();
  const turn = await startLive(h, { name: "blocking", prompts: ["slow"] });
  await h.session.interrupt();
  const end = await until(() => h.ended(turn), "turn.ended after interrupt");
  assert.equal(end.status, "interrupted", JSON.stringify(end));
});

for (const scenario of [
  "old-version",
  "pre-110-version",
  "prerelease-min-version",
  "multiline-version",
  "unknown-version",
] as const) {
  test(`pi: ${scenario} fails closed with pi_unsupported_version before spawning`, opts, async (t) => {
    const h = harness(t, "pi", { name: scenario, prompts: [] });
    await assert.rejects(h.session.open(), {
      code: "pi_unsupported_version",
      message: /Update Pi|rex-pack config set pi\.transport pane/,
    });
    assert.equal(
      h.events.some((e) => e.type === "spawned"),
      false,
    );
  });
}

test("pi: stable 1.1.0 minimum version is accepted", opts, async (t) => {
  const h = harness(t, "pi", { name: "min-version", prompts: [] });
  assert.equal((await h.session.open()).model, "fake-model");
});

test("pi: --version preflight probe runs in tmpdir rather than workdir", opts, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-contract-pi-probe-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwdLog = join(root, "probe-cwd.txt");
  const wrapper = script(join(root, "pi"), [
    `if [ "$1" = "--version" ]; then pwd > ${quote(cwdLog)}; fi`,
    `exec ${[process.execPath, FAKE_PI, "turn"].map(quote).join(" ")} "$@"`,
  ]);
  const h = harness(t, "pi", { name: "turn", prompts: [], spec: { command: wrapper } });
  await h.session.open();
  const probeCwd = realpathSync(readFileSync(cwdLog, "utf8").trim());
  assert.equal(probeCwd, realpathSync(tmpdir()));
  assert.notEqual(probeCwd, realpathSync(h.dirs.workdir));
});

for (const scenario of [
  "malformed-prompt-success",
  "malformed-prompt-command",
  "malformed-prompt-disposition",
] as const) {
  test(`pi: ${scenario} rejects as transport and retires the session`, opts, async (t) => {
    const h = harness(t, "pi", { name: scenario, prompts: ["x"] });
    await h.session.open();
    await assert.rejects(h.start("x"), { class: "transport" });
    assert.equal(h.session.isUsable?.() ?? false, false);
  });
}

test("pi: PI_CODING_AGENT_DIR handles home-relative, absolute, and unset values", opts, async (t) => {
  const base = dirs(t, "pi");
  const absPath = join(base.root, "abs-pi");
  const homeProfile = join(homedir(), "review-profile");
  const cases = [
    {
      label: "home-relative",
      env: "~/review-profile",
      expectConfigDirEnv: homeProfile,
      expectConfigHome: homeProfile,
    },
    {
      label: "absolute",
      env: absPath,
      expectConfigDirEnv: absPath,
      expectConfigHome: absPath,
    },
    {
      label: "unset",
      env: undefined,
      expectConfigDirEnv: null,
      expectConfigHome: join(homedir(), ".pi/agent"),
    },
  ] as const;

  for (const c of cases) {
    setEnv(t, "PI_CODING_AGENT_DIR", c.env);
    const d = dirs(t, "pi");
    const settings = workerSettings("pi", d.workdir);
    assert.equal(settings.configDirEnv, c.expectConfigDirEnv, `${c.label} configDirEnv`);
    assert.equal(settings.configHome, c.expectConfigHome, `${c.label} configHome`);
    const h = harness(t, "pi", {
      name: "turn",
      prompts: [],
      spec: { workdir: d.workdir, configDirEnv: settings.configDirEnv, configHome: settings.configHome },
    });
    const env = recordEnv(h);
    await h.session.open();
    await h.session.close();
    const lines = env();
    if (c.expectConfigDirEnv === null) {
      assert.ok(!lines.some((line) => line.startsWith("PI_CODING_AGENT_DIR=")), `${c.label} env omitted`);
    } else {
      assert.ok(lines.includes(`PI_CODING_AGENT_DIR=${c.expectConfigDirEnv}`), `${c.label} env set`);
    }
  }
});

test("claude: tilde CLAUDE_CONFIG_DIR agrees between workerSettings and claudePaneCommand", opts, (t) => {
  setEnv(t, "CLAUDE_CONFIG_DIR", "~/review-profile");
  const d = dirs(t, "claude");
  const settings = workerSettings("claude", d.workdir);
  const expected = resolve("~/review-profile");
  assert.equal(settings.configDirEnv, expected);
  assert.equal(settings.configHome, expected);
  const pane = PROVIDERS.claude.panePreflight!("claude", [], join(d.root, "report.json"));
  const entryIndex = pane.args.findIndex((arg) => arg.includes("claude-pane."));
  assert.ok(entryIndex >= 0, "pane preflight includes claude-pane entry");
  assert.equal(JSON.parse(pane.args[entryIndex + 1]!), settings.configDirEnv);
});

for (const [scenario, expectedText] of [
  ["retry-recover", "recovered after retry"],
  ["overflow-recover", "recovered after compaction"],
] as const) {
  test(`pi: ${scenario} clears transient error and completes with assistant message`, opts, async (t) => {
    const h = harness(t, "pi", { name: scenario, prompts: ["recover"] });
    await h.session.open();
    const { ends } = await run(h, { name: scenario, prompts: ["recover"] });
    assert.equal(ends.length, 1);
    assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
    assert.equal(ends[0]?.failure, undefined);
    assert.ok(
      h.events.some((e) => e.type === "message" && e.text.includes(expectedText)),
      `expected assistant message containing ${JSON.stringify(expectedText)}`,
    );
  });
}

test("pi: interrupt retires the session without aborting when clear_queue fails", opts, async (t) => {
  const h = harness(t, "pi", { name: "clear-queue-fail", prompts: ["slow"] });
  await h.session.open();
  await startLive(h, { name: "clear-queue-fail", prompts: ["slow"] });
  await assert.rejects(h.session.interrupt(), (error: unknown) => {
    assert.ok(error instanceof Error, "interrupt failure is an Error instance");
    assert.doesNotMatch(String(error), /\[object Object\]/);
    assert.match(error.message, /queue busy/);
    return true;
  });
  assert.equal(h.session.isUsable?.() ?? false, false);
  const exited = await until(() => h.events.find((e) => e.type === "exited"), "exited event");
  assert.notEqual(exited.code, 67);
});

test("pi: interrupt retires the session as transport without aborting when clear_queue times out", opts, async (t) => {
  const h = harness(
    t,
    "pi",
    { name: "clear-queue-timeout", prompts: ["slow"] },
    (spec, hooks) => new PiSession(spec, hooks, { clearQueueMs: 150 }),
  );
  await h.session.open();
  await startLive(h, { name: "clear-queue-timeout", prompts: ["slow"] });
  await assert.rejects(h.session.interrupt(), (error: unknown) => {
    assert.ok(error instanceof Error, "interrupt timeout is an Error instance");
    assert.equal((error as { class?: unknown }).class, "transport");
    assert.doesNotMatch(String(error), /\[object Object\]/);
    return true;
  });
  assert.equal(h.session.isUsable?.() ?? false, false);
  const exited = await until(() => h.events.find((e) => e.type === "exited"), "exited event");
  assert.notEqual(exited.code, 67);
});

test("pi: interrupt skips abort when the turn settles before clear_queue replies", opts, async (t) => {
  const h = harness(t, "pi", { name: "clear-queue-late", prompts: ["slow"] });
  await h.session.open();
  const turn = await startLive(h, { name: "clear-queue-late", prompts: ["slow"] });
  await h.session.interrupt();
  const end = await until(() => h.ended(turn), "turn.ended after late clear_queue");
  assert.equal(end.status, "completed", JSON.stringify(end));
  assert.equal(h.session.isUsable?.(), true);
});

test(
  "pi: fuzzy model matching accepts provider/substring:thinking and display name, and rejects no-model-selected",
  opts,
  async (t) => {
    const sub = harness(t, "pi", { name: "turn", prompts: [], spec: { model: "fake/model:high" } });
    assert.equal((await sub.session.open()).model, "fake-model");
    await sub.session.close();

    const display = harness(t, "pi", { name: "turn", prompts: [], spec: { model: "Fake Model" } });
    assert.equal((await display.session.open()).model, "fake-model");
    await display.session.close();

    const missing = harness(t, "pi", { name: "no-model-selected", prompts: [], spec: { model: "fake-model" } });
    await assert.rejects(missing.session.open(), { class: "model_unavailable" });
  },
);

test("pi: a slow prompt times out as transport and retires the session", { timeout: 20_000 }, async (t) => {
  const h = harness(t, "pi", { name: "silent", prompts: ["never"] }, piSlowSession);
  await h.session.open();
  await assert.rejects(h.start("never"), { class: "transport" });
  await until(() => !h.session.isUsable?.(), "the session to be retired");
  await assert.rejects(h.start("again"), { class: "transport" });
});

test("pi: leader exit with a descendant holding stdout still rejects pending calls", opts, async (t) => {
  const h = harness(t, "pi", { name: "descendant", prompts: ["hang"] });
  await h.session.open();
  await assert.rejects(h.start("hang"), { class: "transport" });
  await until(() => h.events.some((e) => e.type === "exited"), "the exited event");
});

test("pi: closing a session withdraws and cancels a pending dialog", opts, async (t) => {
  const scenario: Scenario = { name: "dialog-close", prompts: ["ask"], decide: hold, settle: false };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  await h.start("ask");
  await until(() => h.drafts.length === 1, "the pending dialog request");
  await h.session.close();
  await dialogReport(h);
  assert.ok(h.events.some((e) => e.type === "request.withdrawn" && e.nativeId === "ui-close"));
});

test("pi: settling a turn withdraws and cancels a pending dialog", opts, async (t) => {
  const scenario: Scenario = { name: "dialog-settle", prompts: ["ask"], decide: hold };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  const { ends } = await run(h, scenario);
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  await dialogReport(h);
  assert.ok(h.events.some((e) => e.type === "request.withdrawn" && e.nativeId === "ui-settle"));
});

test("pi: a duplicate dialog id creates one host question and one response", opts, async (t) => {
  const { promise: duplicateNotice, resolve: releaseDuplicate } = Promise.withResolvers<void>();
  const scenario: Scenario = {
    name: "dialog-duplicate",
    prompts: ["ask"],
    decide: async (draft, signal) => {
      await duplicateNotice;
      return answerQuestion("a")(draft, signal);
    },
  };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  const running = run(h, scenario);
  await until(
    () => h.events.some((e) => e.type === "notice" && /Ignored a duplicate Pi extension dialog/.test(e.text)),
    "duplicate dialog notice",
  );
  releaseDuplicate();
  const { ends } = await running;
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  assert.equal(h.drafts.length, 1);
  assert.ok(h.events.some((e) => e.type === "notice" && /Ignored a duplicate Pi extension dialog/.test(e.text)));
  await dialogReport(h);
});

test("pi: a malformed duplicate dialog id leaves the live question intact", opts, async (t) => {
  const { promise: duplicateNotice, resolve: releaseDuplicate } = Promise.withResolvers<void>();
  const scenario: Scenario = {
    name: "dialog-duplicate-malformed",
    prompts: ["ask"],
    decide: async (draft, signal) => {
      await duplicateNotice;
      return answerQuestion("a")(draft, signal);
    },
  };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  const running = run(h, scenario);
  await until(
    () => h.events.some((e) => e.type === "notice" && /Ignored a duplicate Pi extension dialog/.test(e.text)),
    "duplicate dialog notice",
  );
  releaseDuplicate();
  const { ends } = await running;
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  assert.equal(h.drafts.length, 1);
  assert.ok(h.events.some((e) => e.type === "notice" && /Ignored a duplicate Pi extension dialog/.test(e.text)));
  await dialogReport(h);
});

test("pi: a select answer outside the offered options cancels the dialog", opts, async (t) => {
  const scenario: Scenario = { name: "dialog-select-invalid", prompts: ["ask"], decide: answerQuestion("z") };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  const { ends } = await run(h, scenario);
  assert.equal(ends[0]?.status, "completed", JSON.stringify(ends[0]));
  await dialogReport(h);
});

test("pi: interrupting a turn withdraws and cancels a pending dialog", opts, async (t) => {
  const scenario: Scenario = { name: "dialog-interrupt", prompts: ["ask"], decide: hold, settle: false };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  await h.start("ask");
  await until(() => h.drafts.length === 1, "the pending dialog request");
  await h.session.interrupt();
  await dialogReport(h);
  assert.ok(h.events.some((e) => e.type === "request.withdrawn" && e.nativeId === "ui-interrupt"));
});

test("pi: watchdog resumes after sequential pre-ack dialogs and times out", opts, async (t) => {
  const { promise: releaseSecond, resolve: answerSecond } = Promise.withResolvers<void>();
  const scenario: Scenario = {
    name: "dialog-pre-ack-watchdog-resume",
    prompts: ["ask"],
    decide: async (draft, signal) => {
      if (draft.nativeId === "ui-pre-1") return answerQuestion("one")(draft, signal);
      await releaseSecond;
      return answerQuestion("two")(draft, signal);
    },
  };
  const h = harness(t, "pi", scenario, piSlowSession);
  await h.session.open();
  const starting = h.start("ask");
  await until(() => h.drafts.length === 2, "the second pre-ack dialog");
  await sleep(120);
  assert.equal(h.session.isUsable?.(), true, "the watchdog stays suspended while dialog #2 is open");
  answerSecond();
  await assert.rejects(starting, { class: "transport", message: /Pi prompt timed out/ });
  await until(() => !h.session.isUsable?.(), "the session to be retired after timeout");
});

test("pi: late abort response does not cancel the next turn's dialog", opts, async (t) => {
  const { promise: releaseTurn2, resolve: answerTurn2 } = Promise.withResolvers<void>();
  const scenario: Scenario = {
    name: "dialog-late-abort",
    prompts: ["turn-1", "turn-2"],
    decide: async (draft, signal) => {
      await releaseTurn2;
      return answerQuestion("kept alive")(draft, signal);
    },
  };
  const h = harness(t, "pi", scenario);
  await h.session.open();
  const turn1 = await startLive(h, { name: "dialog-late-abort", prompts: ["turn-1"] });
  const interrupting = h.session.interrupt();
  const end1 = await until(() => h.ended(turn1), "turn 1 interrupted");
  assert.equal(end1.status, "interrupted", JSON.stringify(end1));
  const turn2Starting = h.start("turn-2");
  await until(() => h.drafts.length === 1, "turn 2 pre-ack dialog");
  await interrupting;
  assert.equal(
    h.events.some((e) => e.type === "request.withdrawn" && e.nativeId === "ui-turn-2"),
    false,
    "late abort from turn 1 must not withdraw turn 2's dialog",
  );
  answerTurn2();
  const turn2 = await turn2Starting;
  const end2 = await until(() => h.ended(turn2), "turn 2 completed");
  assert.equal(end2.status, "completed", JSON.stringify(end2));
  await dialogReport(h);
});

test(
  "pi: interrupt cancels blocking dialog before abort and cancels dialogs arriving while interrupting",
  opts,
  async (t) => {
    const scenario: Scenario = {
      name: "dialog-interrupt-blocks-abort",
      prompts: ["ask"],
      decide: hold,
      settle: false,
    };
    const h = harness(t, "pi", scenario);
    await h.session.open();
    const turn = await startLive(h, scenario);
    await until(() => h.drafts.length === 1, "the blocking dialog");
    await h.session.interrupt();
    const end = await until(() => h.ended(turn), "turn ended as interrupted");
    assert.equal(end.status, "interrupted", JSON.stringify(end));
    assert.equal(h.session.isUsable?.(), true, "session stays usable after interrupt");
    assert.equal(h.drafts.length, 1, "dialog arriving while interrupting never opens a host question");
    await dialogReport(h);
    assert.ok(h.events.some((e) => e.type === "request.withdrawn" && e.nativeId === "ui-block-abort"));
  },
);

test(
  "pi: spawn pins --mode rpc, a session dir under hostDir, and --no-approve unless hooks are trusted",
  opts,
  async (t) => {
    for (const [trustHooks, expectNoApprove] of [
      [false, true],
      [true, false],
    ] as const) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), `rex-pack-contract-pi-`)));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const argvLog = join(root, "argv.txt");
      const wrapper = script(join(root, "pi"), [
        `printf '%s\\n' "$@" > ${quote(argvLog)}`,
        `exec ${[process.execPath, FAKE_PI, "turn"].map(quote).join(" ")} "$@"`,
      ]);
      const h = harness(t, "pi", {
        name: "turn",
        prompts: ["hello"],
        spec: {
          command: wrapper,
          hostDir: root,
          trust: { folder: true, hooks: trustHooks, explicitHooks: trustHooks, reason: "contract" },
        },
      });
      await h.session.open();
      const args = readFileSync(argvLog, "utf8").trim().split("\n");
      assert.equal(args[0], "--mode");
      assert.equal(args[1], "rpc");
      const dirIndex = args.indexOf("--session-dir");
      assert.ok(dirIndex > 0);
      assert.equal(args[dirIndex + 1], join(root, "pi-sessions"));
      assert.equal(args.includes("--no-approve"), expectNoApprove);
      await h.session.close();
    }
  },
);

test("pi: a structured host job runs through the real host loop and renders a board row", opts, async (t) => {
  const repoRoot = here("../..");
  const artifactsDir = join(repoRoot, ".agent-artifacts");
  const artifactsExisted = existsSync(artifactsDir);
  mkdirSync(artifactsDir, { recursive: true });
  const state = realpathSync(mkdtempSync(join(artifactsDir, "pi-host-")));
  const workRoot = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-pi-host-")));
  const workdir = join(workRoot, "work");
  const id = `pi-${randomUUID().slice(0, 8)}`;
  const jobDir = join(state, "jobs", id);
  const report = join(jobDir, "result.md");
  mkdirSync(workdir, { recursive: true });
  mkdirSync(jobDir, { recursive: true });

  const piBin = script(join(workRoot, "pi"), [
    `exec ${[process.execPath, FAKE_PI, "turn", report].map(quote).join(" ")} "$@"`,
  ]);

  const panes = new Map<string, { child: ChildProcessWithoutNullStreams; listed: boolean }>();
  let openedCount = 0;
  const rex: Rex = {
    async open(o: OpenPane) {
      openedCount++;
      const block = `pane-${openedCount}`;
      const child = spawn(o.command, o.args, { cwd: o.dir, env: { PATH: process.env.PATH ?? "" } });
      panes.set(block, { child, listed: true });
      return block;
    },
    status: async () => null,
    alive: async (block) => {
      const child = panes.get(block)?.child;
      return !!child && child.exitCode === null && child.signalCode === null;
    },
    screen: async () => "",
    type: async () => undefined,
    key: async () => undefined,
    close: async (block) => {
      const pane = panes.get(block);
      if (!pane) return;
      pane.listed = false;
      if (pane.child.exitCode === null && pane.child.signalCode === null) pane.child.kill("SIGHUP");
    },
    exists: async (block) => panes.get(block)?.listed ?? false,
    lookup: async (block) => (panes.get(block)?.listed ? "open" : "gone"),
    changed: async () => undefined,
  };
  const transport = new HostTransport(rex, state);
  const job = Job.parse({
    id,
    job_dir: jobDir,
    workdir,
    label: id,
    provider: "pi",
    parent_block: "parent",
    block_id: null,
    model: "cli-default",
    status: "launching",
    detail: null,
    created_at: new Date().toISOString(),
    sent_at: null,
    finished_at: null,
    transport: "host",
  });
  t.after(async () => {
    await transport.stop(job).catch(() => undefined);
    for (const { child } of panes.values()) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    rmSync(state, { recursive: true, force: true });
    rmSync(workRoot, { recursive: true, force: true });
    if (!artifactsExisted) {
      try {
        rmdirSync(artifactsDir);
      } catch {
        // Another test or process may have created an entry concurrently.
      }
    }
  });

  const worker = resolveWorker("pi", { workers: { pi: { command: piBin } } });
  assert.equal(worker.transport, "structured");
  const launched = await transport.launch(job, {
    worker,
    trust: true,
    trustHooks: false,
    timeoutMs: 20_000,
    anchor: "parent",
    split: "right",
    opened: (block) => {
      job.block_id = block;
    },
  });
  assert.equal(launched.ok, true, JSON.stringify(launched));
  assert.equal(openedCount, 1, "the host runs in one pane");

  const commandId = randomUUID();
  const { turn } = await transport.send(job, "do the thing", commandId);
  const outcome = await transport.wait(
    { ...job, turn, status: "running", command_id: commandId },
    { timeoutMs: 20_000 },
  );
  assert.equal(outcome.status, "done", JSON.stringify(outcome));
  assert.equal(readFileSync(report, "utf8"), "Pi report ok: do the thing\n");

  const read = reader(state);
  const row = read({ ...job, status: "done", turn });
  assert.equal(row.status, "done");
  assert.ok(row.detail.join("\n").includes("Pi report ok"), JSON.stringify(row.detail));
});
