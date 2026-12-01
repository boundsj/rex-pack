// Scripted provider used by source-level integration tests and opt-in Rex smoke checks.
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { processInfo } from "./hoststate.ts";
import type { HostSpec } from "./protocol.ts";
import {
  Failure, PolicyDecision, RequestDraft, SteerRefused, ToolOptionalFields,
  type Decision, type ProviderSession, type SessionHooks,
} from "./session.ts";

const FakeTool = z.strictObject({
  id: z.string(),
  status: z.enum(["started", "completed", "failed"]),
  title: z.string(),
  delayMs: z.int().nonnegative().exactOptional(),
  ...ToolOptionalFields,
});

const Confirm = z.enum(["immediate", "stream", "never"]);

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
  turns: z.array(z.strictObject({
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
    requests: z.array(RequestDraft.omit({ nativeTurnId: true }).extend({
      withdrawMs: z.int().nonnegative().optional(),
    })).default([]),
    waitForRequests: z.boolean().default(true),
    // "steer" holds the turn until a steer arrives, then writes the report and completes.
    ending: z.enum(["completed", "hold", "exited", "steer"]).default("completed"),
    // startTurn waits until this file exists beside the script.
    startGate: z.string().optional(),
    // Overrides the script's confirmTurn for this turn.
    confirmTurn: Confirm.optional(),
    // Once the receipt is confirmed, end the turn failed with this failure instead of running it.
    failAfterConfirm: Failure.optional(),
  })).default([]),
});

export function fakeProvider(path: string, spec: HostSpec, hooks: SessionHooks): ProviderSession {
  const script = Script.parse(JSON.parse(readFileSync(path, "utf8")));
  let child: ChildProcess | undefined;
  let childExit: Promise<void> | undefined;
  let active: string | null = null;
  let activeStep: z.infer<typeof Script>["turns"][number] | undefined;
  let closed = false;
  const steers: string[] = [];
  let steerArrived: (() => void) | undefined;
  const completion = (nativeTurnId: string, status: "completed" | "interrupted") => {
    if (active !== nativeTurnId) return;
    const step = activeStep;
    active = null;
    activeStep = undefined;
    hooks.emit({
      type: "turn.ended", nativeTurnId, status,
      ...(step?.speed !== undefined ? { speed: step.speed } : {}),
      ...(step?.speedNote !== undefined ? { speedNote: step.speedNote } : {}),
    });
  };
  const provider: ProviderSession = {
    capabilities: { approvals: true, questions: true, interrupt: true, modelList: "none" },
    async open() {
      if (script.child) {
        const detached = spawn(process.execPath, ["-e", `
          ${script.child === "ignore-term" ? 'process.on("SIGTERM", () => {});' : ""}
          setInterval(() => {}, 1000);
        `], { detached: true, stdio: "ignore", env: {} });
        child = detached;
        childExit = new Promise<void>((resolve) => detached.once("exit", (code, signal) => {
          hooks.emit({ type: "exited", code, signal, stderrTail: "" });
          resolve();
        }));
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
      if (script.identifyAfterOpen) {
        const nativeSessionId = script.identifyAfterOpen;
        setTimeout(() => {
          if (closed) return;
          hooks.emit({
            type: "session.identified", nativeSessionId,
            ...(script.identifyAccountFingerprint !== undefined ? { accountFingerprint: script.identifyAccountFingerprint } : {}),
            ...(script.identifyEffectiveModel !== undefined ? { effectiveModel: script.identifyEffectiveModel } : {}),
          });
        }, script.identifyDelayMs);
      }
      return {
        model: script.model, account: null, effective: { fake: true },
        ...(script.readySpeed !== undefined ? { speed: script.readySpeed } : {}),
        ...(script.nativeSessionId !== undefined ? { nativeSessionId: script.nativeSessionId } : {}),
        ...(script.accountFingerprint !== undefined ? { accountFingerprint: script.accountFingerprint } : {}),
        ...(script.effectiveModel !== undefined ? { effectiveModel: script.effectiveModel } : {}),
      };
    },
    async startTurn(turn, text) {
      const step = script.turns[turn - 1];
      if (step?.startFailure) throw step.startFailure;
      if (step?.startGate) {
        const gate = join(dirname(path), step.startGate);
        while (!existsSync(gate) && !closed) await sleep(10, undefined, { ref: false });
      }
      const nativeTurnId = `fake-${turn}`;
      active = nativeTurnId;
      activeStep = step;
      const confirm = step?.confirmTurn ?? script.confirmTurn;
      if (confirm === "stream") hooks.emit({ type: "turn.confirmed", nativeTurnId, evidence: "stream_echo" });
      if (step?.failAfterConfirm && confirm !== "never") {
        const failure = step.failAfterConfirm;
        setTimeout(() => {
          if (closed || active !== nativeTurnId) return;
          active = null;
          activeStep = undefined;
          hooks.emit({ type: "turn.ended", nativeTurnId, status: "failed", failure });
        }, 0);
        return { nativeTurnId, effective: { fake: true }, confirmed: confirm === "immediate" };
      }
      const requests = (step?.requests ?? []).map(({ withdrawMs, ...draft }) => {
        const withdrawn = new AbortController();
        const timeout = withdrawMs === undefined ? undefined : setTimeout(() => {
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
          const summary = decisions.map((decision) => decision.kind).join(",");
          const answersSummary = decisions
            .map((decision) => decision.kind === "answer" ? JSON.stringify(decision.answers) : decision.kind)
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
          await new Promise<void>((resolve) => { steerArrived = resolve; });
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
      return { nativeTurnId, effective: { fake: true }, ...(confirm === "immediate" ? { confirmed: true } : {}) };
    },
    async interrupt() {
      if (active && !activeStep?.ignoreInterrupt) completion(active, "interrupted");
    },
    async close() {
      closed = true;
      if (child && script.child !== "ignore-term") {
        child.kill();
        await childExit;
      }
    },
  };
  if (script.steer !== "none") {
    provider.steer = async (nativeTurnId, text) => {
      appendFileSync(`${path}.steers`, text + "\n");
      if (active !== nativeTurnId) throw new Error(`fake steer: ${nativeTurnId} is not the active turn`);
      if (script.steer === "refuse") throw new SteerRefused("fake refused");
      if (script.steer === "hold") return new Promise<void>(() => {});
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
