// Scripted provider for host tests: test/helpers/fake-host.ts runs the real host loop with it.
import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { HostSpec } from "../../src/protocol/host.ts";
import {
  type Decision,
  Failure,
  PolicyDecision,
  type ProviderSession,
  RequestDraft,
  type SessionHooks,
  SteerRefused,
  ToolOptionalFields,
  type TurnInspection,
  type TurnProbeResult,
} from "../../src/protocol/session.ts";
import { processInfo } from "../../src/sys/process.ts";

const FakeTool = z.strictObject({
  id: z.string(),
  status: z.enum(["started", "completed", "failed"]),
  title: z.string(),
  delayMs: z.int().nonnegative().exactOptional(),
  ...ToolOptionalFields,
});

const Confirm = z.enum(["immediate", "stream", "never"]);

const ProbeResult = z.strictObject({
  state: z.enum(["active", "blocked", "failed", "unknown"]),
  detail: z.string().default(""),
  failure: Failure.optional(),
});

const InspectResult = z.strictObject({
  state: z.enum(["running", "completed", "interrupted", "failed", "not_found", "unknown"]),
  nativeTurnId: z.string().min(1).optional(),
  detail: z.string().optional(),
  failure: Failure.optional(),
});

const Step = z.strictObject({
  model: z.string().optional(),
  speed: z.string().nullable().optional(),
  speedNote: z.string().nullable().optional(),
  delayMs: z.int().nonnegative().default(0),
  report: z.string().optional(),
  echo: z.boolean().optional(),
  deltas: z.array(z.string()).default([]),
  messages: z.array(z.string()).default([]),
  tools: z.array(FakeTool).default([]),
  policyDecisions: z.array(PolicyDecision.omit({ nativeTurnId: true })).default([]),
  ignoreInterrupt: z.boolean().default(false),
  startFailure: Failure.optional(),
  requests: z
    .array(
      RequestDraft.omit({ nativeTurnId: true }).extend({
        withdrawMs: z.int().nonnegative().optional(),
      }),
    )
    .default([]),
  waitForRequests: z.boolean().default(true),
  // "steer" holds the turn until a steer arrives, then writes the report and completes.
  ending: z.enum(["completed", "hold", "exited", "steer"]).default("completed"),
  // startTurn waits until this file exists beside the script.
  startGate: z.string().optional(),
  // Tools run, then messages, report, and ending wait until this file exists beside the script.
  outputGate: z.string().optional(),
  // Overrides the script's confirmTurn for this turn.
  confirmTurn: Confirm.optional(),
  // Once the receipt is confirmed, end the turn failed with this failure instead of running it.
  failAfterConfirm: Failure.optional(),
  // Sets failAfterConfirm's resetAt this many milliseconds after the failure, for a short usage-limit wait.
  resetInMs: z.int().optional(),
  // How long after the turn starts failAfterConfirm fires.
  failAfterMs: z.int().nonnegative().default(0),
  // What probeTurn() answers while this turn runs.
  probe: ProbeResult.optional(),
});
type Step = z.infer<typeof Step>;

const Script = z.strictObject({
  model: z.string().nullable().default("fake-model"),
  // Identity open() reports. Left out of session.ready when unset.
  nativeSessionId: z.string().min(1).nullable().optional(),
  accountFingerprint: z.string().min(1).nullable().optional(),
  effectiveModel: z.string().min(1).nullable().optional(),
  // Emitted as session.identified once open() returns, as Claude's late system/init would be.
  identifyAfterOpen: z.string().min(1).optional(),
  // The account and model that late session.identified reports, and how long after open it comes.
  identifyAccountFingerprint: z.string().min(1).nullable().optional(),
  identifyEffectiveModel: z.string().min(1).nullable().optional(),
  identifyDelayMs: z.int().nonnegative().default(0),
  // How a turn's receipt is confirmed: by startTurn's reply, by a stream event, or not at all.
  confirmTurn: Confirm.default("never"),
  // isUsable(): false makes the runtime unusable from the start; unusableAfterTurn, once that turn starts.
  usable: z.boolean().default(true),
  archive: z.enum(["ok", "throw", "hang"]).default("ok"),
  unusableAfterTurn: z.int().positive().optional(),
  // probeTurn() answers this (a turn's own `probe` wins). Without either, the fake has no probeTurn.
  probeResult: ProbeResult.optional(),
  // verifyIdentity() answers this. Without it, the fake has no verifyIdentity.
  verifyIdentityResult: z
    .strictObject({
      accountFingerprint: z.string().min(1).nullable(),
      effectiveModel: z.string().min(1).nullable(),
    })
    .optional(),
  readySpeed: z.string().nullable().optional(),
  openDelayMs: z.int().nonnegative().default(0),
  openFailure: Failure.optional(),
  child: z.enum(["normal", "ignore-term"]).optional(),
  // How steer() answers. "none" leaves the method out, as for a provider that cannot steer.
  // Every call appends its text to `<script>.steers`, which tests count as a barrier.
  steer: z.enum(["none", "accept", "refuse", "hold", "accept-after-end"]).default("none"),
  // "accept-after-end" ends the turn at once but answers only once this file exists beside the script.
  steerGate: z.string().optional(),
  // open() waits until this file exists beside the script.
  openGate: z.string().optional(),
  // Resume: what inspectTurn() answers. Without it, the fake has no inspectTurn.
  inspectResult: InspectResult.optional(),
  // Resume: the identity open() reports when the spec resumes a session. A resumed open() refuses,
  // as the real providers do, when an expected value is set and this one is missing or differs.
  resumeAccountFingerprint: z.string().min(1).nullable().optional(),
  resumeEffectiveModel: z.string().min(1).nullable().optional(),
  // Resume: turns a resumed session runs, in startTurn() call order, instead of `turns`.
  resumeTurns: z.array(Step).default([]),
  // Resume: what the turn inspectTurn() reports "running" does once it is attached. Holds without it.
  attachTurn: Step.optional(),
  turns: z.array(Step).default([]),
});

export function fakeProvider(path: string, spec: HostSpec, hooks: SessionHooks): ProviderSession {
  const script = Script.parse(JSON.parse(readFileSync(path, "utf8")));
  let child: ChildProcess | undefined;
  let childExit: Promise<void> | undefined;
  let active: string | null = null;
  let activeStep: Step | undefined;
  // How many turns this (resumed) session has started, to index resumeTurns.
  let resumedStarts = 0;
  let closed = false;
  let startedTurn = 0;
  const steers: string[] = [];
  let steerArrived: (() => void) | undefined;
  const completion = (nativeTurnId: string, status: "completed" | "interrupted") => {
    if (active !== nativeTurnId) return;
    const step = activeStep;
    active = null;
    activeStep = undefined;
    hooks.emit({
      type: "turn.ended",
      nativeTurnId,
      status,
      ...(step?.speed !== undefined ? { speed: step.speed } : {}),
      ...(step?.speedNote !== undefined ? { speedNote: step.speedNote } : {}),
    });
  };
  // Plays a scripted turn: requests, tools, messages, report, and its ending.
  const run = (nativeTurnId: string, step: Step | undefined, text: string): void => {
    const requests = (step?.requests ?? []).map(({ withdrawMs, ...draft }) => {
      const withdrawn = new AbortController();
      const timeout =
        withdrawMs === undefined
          ? undefined
          : setTimeout(() => {
              withdrawn.abort();
              hooks.emit({ type: "request.withdrawn", nativeId: draft.nativeId });
            }, withdrawMs).unref();
      return hooks.request({ ...draft, nativeTurnId }, withdrawn.signal).finally(() => clearTimeout(timeout));
    });
    const toolsWork = (async () => {
      for (const { delayMs, ...tool } of step?.tools ?? []) {
        if (delayMs) await sleep(delayMs, undefined, { ref: false });
        if (closed || active !== nativeTurnId) return;
        hooks.emit({ type: "tool", nativeTurnId, ...tool });
      }
    })();

    void (async () => {
      if (step?.delayMs) await sleep(step.delayMs, undefined, { ref: false });
      const [decisions] = await Promise.all([
        step?.waitForRequests === false ? Promise.resolve<Decision[]>([]) : Promise.all(requests),
        toolsWork,
      ]);
      if (closed || active !== nativeTurnId) return;
      if (step?.outputGate) {
        const gate = join(dirname(path), step.outputGate);
        while (!existsSync(gate) && !closed && active === nativeTurnId) await sleep(10, undefined, { ref: false });
        if (closed || active !== nativeTurnId) return;
      }
      for (const decision of step?.policyDecisions ?? []) {
        hooks.policyDecision({ ...decision, nativeTurnId });
      }
      if (step?.model) hooks.emit({ type: "model", nativeTurnId, model: step.model });
      for (const delta of step?.deltas ?? []) {
        hooks.emit({ type: "text.delta", nativeTurnId, text: delta });
      }
      for (const message of step?.messages ?? []) {
        hooks.emit({ type: "message", nativeTurnId, text: message });
      }
      if (step?.echo) {
        hooks.emit({ type: "text.delta", nativeTurnId, text });
        hooks.emit({ type: "message", nativeTurnId, text });
      }
      let writeReport: (() => Promise<void>) | undefined;
      if (step?.report !== undefined) {
        const report = step.report;
        const describeDecision = (decision: Decision) =>
          decision.kind === "approve" && decision.persist ? `approve:${decision.persist}` : decision.kind;
        const summary = decisions.map(describeDecision).join(",");
        const answersSummary = decisions
          .map((decision) =>
            decision.kind === "answer" ? JSON.stringify(decision.answers) : describeDecision(decision),
          )
          .join(",");
        writeReport = async () => {
          // Distinguish the acceptance timestamp from even an immediate fake report.
          await sleep(2);
          writeFileSync(
            join(spec.jobDir, "result.md"),
            report
              .replaceAll("{text}", () => text)
              .replaceAll("{steers}", () => steers.join(","))
              .replaceAll("{decisions}", () => summary)
              .replaceAll("{answers}", () => answersSummary),
          );
        };
      }
      if (step?.ending === "steer" && steers.length === 0) {
        await new Promise<void>((resolve) => {
          steerArrived = resolve;
        });
      }
      if (writeReport) {
        await writeReport();
        if (closed || active !== nativeTurnId) return;
      }
      if (step?.ending === "exited") {
        if (child) child.kill("SIGKILL");
        else hooks.emit({ type: "exited", code: 1, signal: null, stderrTail: "scripted exit" });
      } else if (step?.ending !== "hold") {
        completion(nativeTurnId, "completed");
      }
    })().catch((error: unknown) => {
      hooks.emit({ type: "notice", text: String(error) });
      hooks.emit({ type: "exited", code: 1, signal: null, stderrTail: "fake turn failed" });
    });
  };
  const provider: ProviderSession = {
    capabilities: { approvals: true, questions: true, interrupt: true, modelList: "none" },
    async open() {
      if (script.child) {
        const detached = spawn(
          process.execPath,
          [
            "-e",
            `
          ${script.child === "ignore-term" ? 'process.on("SIGTERM", () => {});' : ""}
          setInterval(() => {}, 1000);
        `,
          ],
          { detached: true, stdio: "ignore", env: {} },
        );
        child = detached;
        childExit = new Promise<void>((resolve) =>
          detached.once("exit", (code, signal) => {
            hooks.emit({ type: "exited", code, signal, stderrTail: "" });
            resolve();
          }),
        );
        await new Promise<void>((resolve, reject) => {
          detached.once("spawn", resolve);
          detached.once("error", reject);
        });
        const pid = detached.pid;
        const identity = pid ? processInfo(pid) : null;
        if (!pid || !identity) throw new Error("fake provider process could not be identified");
        hooks.emit({ type: "spawned", pid, ...identity });
      }
      if (script.openDelayMs) await sleep(script.openDelayMs, undefined, { ref: false });
      if (script.openGate) {
        const gate = join(dirname(path), script.openGate);
        while (!existsSync(gate) && !closed) await sleep(10, undefined, { ref: false });
      }
      if (script.openFailure) throw script.openFailure;
      let accountFingerprint = script.accountFingerprint;
      let effectiveModel = script.effectiveModel;
      if (spec.resume) {
        if (script.resumeAccountFingerprint !== undefined) accountFingerprint = script.resumeAccountFingerprint;
        if (script.resumeEffectiveModel !== undefined) effectiveModel = script.resumeEffectiveModel;
        const mismatch = (message: string): z.infer<typeof Failure> => ({
          class: "provider",
          message,
          code: "resume_identity_mismatch",
          retryable: false,
        });
        const expectedAccount = spec.resume.expectedAccountFingerprint ?? null;
        if (expectedAccount !== null && accountFingerprint !== expectedAccount) {
          throw mismatch("fake account differs from the resumed session's account");
        }
        const expectedModel = spec.resume.expectedEffectiveModel ?? null;
        if (expectedModel !== null && effectiveModel !== expectedModel) {
          throw mismatch("fake model differs from the resumed session's model");
        }
      }
      if (script.identifyAfterOpen) {
        const nativeSessionId = script.identifyAfterOpen;
        setTimeout(() => {
          if (closed) return;
          hooks.emit({
            type: "session.identified",
            nativeSessionId,
            ...(script.identifyAccountFingerprint !== undefined
              ? { accountFingerprint: script.identifyAccountFingerprint }
              : {}),
            ...(script.identifyEffectiveModel !== undefined ? { effectiveModel: script.identifyEffectiveModel } : {}),
          });
        }, script.identifyDelayMs);
      }
      return {
        model: script.model,
        account: null,
        effective: { fake: true },
        ...(script.readySpeed !== undefined ? { speed: script.readySpeed } : {}),
        ...(script.nativeSessionId !== undefined ? { nativeSessionId: script.nativeSessionId } : {}),
        ...(accountFingerprint !== undefined ? { accountFingerprint } : {}),
        ...(effectiveModel !== undefined ? { effectiveModel } : {}),
      };
    },
    async startTurn(turn, text) {
      const step = spec.resume ? script.resumeTurns[resumedStarts++] : script.turns[turn - 1];
      if (step?.startFailure) throw step.startFailure;
      if (step?.startGate) {
        const gate = join(dirname(path), step.startGate);
        while (!existsSync(gate) && !closed) await sleep(10, undefined, { ref: false });
      }
      const nativeTurnId = `fake-${turn}`;
      active = nativeTurnId;
      activeStep = step;
      startedTurn = turn;
      const confirm = step?.confirmTurn ?? script.confirmTurn;
      if (confirm === "stream") hooks.emit({ type: "turn.confirmed", nativeTurnId, evidence: "stream_echo" });
      if (step?.failAfterConfirm && confirm !== "never") {
        const scripted = step.failAfterConfirm;
        const resetInMs = step.resetInMs;
        setTimeout(() => {
          const failure: z.infer<typeof Failure> =
            resetInMs === undefined
              ? scripted
              : { ...scripted, resetAt: new Date(Date.now() + resetInMs).toISOString() };
          if (closed || active !== nativeTurnId) return;
          // The turn's model, reported before it fails.
          if (step.model) hooks.emit({ type: "model", nativeTurnId, model: step.model });
          active = null;
          activeStep = undefined;
          hooks.emit({ type: "turn.ended", nativeTurnId, status: "failed", failure });
        }, step.failAfterMs);
        return { nativeTurnId, effective: { fake: true }, confirmed: confirm === "immediate" };
      }
      run(nativeTurnId, step, text);
      return { nativeTurnId, effective: { fake: true }, ...(confirm === "immediate" ? { confirmed: true } : {}) };
    },
    async interrupt() {
      if (active && !activeStep?.ignoreInterrupt) completion(active, "interrupted");
    },
    async archive() {
      if (script.archive === "throw") throw new Error("fake archive refused");
      if (script.archive === "hang") return new Promise<void>(() => undefined);
      appendFileSync(`${path}.archives`, closed ? "after close\n" : "archived\n");
    },
    async close() {
      closed = true;
      if (child && script.child !== "ignore-term") {
        child.kill();
        await childExit;
      }
    },
  };
  provider.isUsable = () =>
    !closed && script.usable && (script.unusableAfterTurn === undefined || startedTurn < script.unusableAfterTurn);
  if (script.probeResult || script.turns.some((step) => step.probe)) {
    provider.probeTurn = async (nativeTurnId): Promise<TurnProbeResult> => {
      const result = (active === nativeTurnId ? activeStep?.probe : undefined) ??
        script.probeResult ?? { state: "unknown" as const, detail: "fake has no probe answer for this turn" };
      if (result.state === "failed" && active === nativeTurnId) {
        // The scripted provider gave up on the turn: it says nothing more about it.
        active = null;
        activeStep = undefined;
      }
      return { state: result.state, detail: result.detail, ...(result.failure ? { failure: result.failure } : {}) };
    };
  }
  if (script.inspectResult) {
    const answer = script.inspectResult;
    provider.inspectTurn = async (nativeTurnId): Promise<TurnInspection> => {
      const turnId = answer.nativeTurnId ?? nativeTurnId ?? undefined;
      // A running turn becomes the active one, as a real provider re-binds a live turn.
      if (answer.state === "running" && turnId && active === null && !closed) {
        active = turnId;
        activeStep = script.attachTurn;
        if (script.attachTurn) {
          const step = script.attachTurn;
          setImmediate(() => run(turnId, step, ""));
        }
      }
      return {
        state: answer.state,
        ...(turnId !== undefined ? { nativeTurnId: turnId } : {}),
        ...(answer.detail !== undefined ? { detail: answer.detail } : {}),
        ...(answer.failure ? { failure: answer.failure } : {}),
      };
    };
  }
  if (script.verifyIdentityResult) {
    const answer = script.verifyIdentityResult;
    provider.verifyIdentity = async () => ({ ...answer });
  }
  if (script.steer !== "none") {
    provider.steer = async (nativeTurnId, text) => {
      appendFileSync(`${path}.steers`, `${text}\n`);
      if (active !== nativeTurnId) throw new Error(`fake steer: ${nativeTurnId} is not the active turn`);
      if (script.steer === "refuse") throw new SteerRefused("fake refused");
      if (script.steer === "hold") return new Promise<void>(() => undefined);
      steers.push(text);
      steerArrived?.();
      // Ack and completion in one tick.
      if (script.steer === "accept-after-end") {
        completion(nativeTurnId, "completed");
        if (script.steerGate) {
          const gate = join(dirname(path), script.steerGate);
          while (!existsSync(gate) && !closed) await sleep(10, undefined, { ref: false });
        }
      }
    };
  }
  return provider;
}
