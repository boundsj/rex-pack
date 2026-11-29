// Scripted provider used by source-level integration tests and opt-in Rex smoke checks.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { processInfo } from "./hoststate.ts";
import type { HostSpec } from "./protocol.ts";
import { Failure, RequestDraft, type Decision, type ProviderSession, type SessionHooks } from "./session.ts";

const Script = z.strictObject({
  model: z.string().nullable().default("fake-model"),
  openDelayMs: z.int().nonnegative().default(0),
  openFailure: Failure.optional(),
  child: z.enum(["normal", "ignore-term"]).optional(),
  turns: z.array(z.strictObject({
    model: z.string().optional(),
    delayMs: z.int().nonnegative().default(0),
    report: z.string().optional(),
    echo: z.boolean().optional(),
    startFailure: Failure.optional(),
    requests: z.array(RequestDraft.omit({ nativeTurnId: true }).extend({
      withdrawMs: z.int().nonnegative().optional(),
    })).default([]),
    waitForRequests: z.boolean().default(true),
    ending: z.enum(["completed", "hold", "exited"]).default("completed"),
  })).default([]),
});

export function fakeProvider(path: string, spec: HostSpec, hooks: SessionHooks): ProviderSession {
  const script = Script.parse(JSON.parse(readFileSync(path, "utf8")));
  let child: ChildProcess | undefined;
  let childExit: Promise<void> | undefined;
  let active: string | null = null;
  let closed = false;
  const completion = (nativeTurnId: string, status: "completed" | "interrupted") => {
    if (active !== nativeTurnId) return;
    active = null;
    hooks.emit({ type: "turn.ended", nativeTurnId, status });
  };
  return {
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
      if (script.openFailure) throw script.openFailure;
      return { model: script.model, account: null, effective: { fake: true } };
    },
    async startTurn(turn, text) {
      const step = script.turns[turn - 1];
      if (step?.startFailure) throw step.startFailure;
      const nativeTurnId = `fake-${turn}`;
      active = nativeTurnId;
      const requests = (step?.requests ?? []).map(({ withdrawMs, ...draft }) => {
        const withdrawn = new AbortController();
        const timeout = withdrawMs === undefined ? undefined : setTimeout(() => {
          withdrawn.abort();
          hooks.emit({ type: "request.withdrawn", nativeId: draft.nativeId });
        }, withdrawMs).unref();
        return hooks.request({ ...draft, nativeTurnId }, withdrawn.signal).finally(() => clearTimeout(timeout));
      });

      void (async () => {
        if (step?.delayMs) await sleep(step.delayMs, undefined, { ref: false });
        const decisions: Decision[] = step?.waitForRequests === false ? [] : await Promise.all(requests);
        if (closed || active !== nativeTurnId) return;
        if (step?.model) hooks.emit({ type: "model", nativeTurnId, model: step.model });
        if (step?.echo) {
          hooks.emit({ type: "text.delta", nativeTurnId, text });
          hooks.emit({ type: "message", nativeTurnId, text });
        }
        if (step?.report !== undefined) {
          // Distinguish the acceptance timestamp from even an immediate fake report.
          await sleep(2);
          if (closed || active !== nativeTurnId) return;
          const summary = decisions.map((decision) => decision.kind).join(",");
          writeFileSync(join(spec.jobDir, "result.md"), step.report.replaceAll("{text}", () => text).replaceAll("{decisions}", summary));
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
      return { nativeTurnId, effective: { fake: true } };
    },
    async interrupt() {
      if (active) completion(active, "interrupted");
    },
    async close() {
      closed = true;
      if (child && script.child !== "ignore-term") {
        child.kill();
        await childExit;
      }
    },
  };
}
