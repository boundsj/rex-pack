// A lock contender in its own process, driven by the test over IPC. It reports each step it reaches,
// stamped with the system-wide monotonic clock (process.hrtime), so the test can order events from
// different contenders whatever order their messages arrive in. When asked, it stops right before
// a takeover's transaction until the test says "resume", or freezes inside that transaction (after
// its delete, before COMMIT) so the test can kill it there.
import { writeFileSync } from "node:fs";
import {
  hostLockKey, lockHooks, pendingReleaseCount, takeLock, takeLockSync, tryTakeLockSync, type LockRelease, type LockTarget,
} from "../src/host/locks.ts";

export type ChildCommand =
  | {
    op: "take"; target: LockTarget; mode: "async" | "sync" | "try"; pauseBeforeHandoff?: boolean; freezeBeforeCommit?: string; timeoutMs?: number;
    /** Take the host lock `hostLock` of the host folder `target` (a path), keyed in this process. */
    hostLock?: string;
    /** Simulate a slow first read of this process's start time: write this marker file, then block `coldDelayMs`. */
    coldStart?: { marker: string; delayMs: number };
  }
  | { op: "resume" }
  | { op: "release" }
  | { op: "pending" }
  | { op: "exit-holding" };

export type ChildEvent =
  | { ev: "ready"; pid: number }
  | { ev: "handoff-pending"; claimId: string }
  | { ev: "handoff"; claimId: string; won: boolean }
  | { ev: "entered"; claimId: string; at: string }
  | { ev: "busy" }
  | { ev: "released"; confirmed: boolean; start: string; done: string }
  | { ev: "pending"; count: number }
  | { ev: "error"; message: string };

const send = (event: ChildEvent) => process.send!(event);
const now = () => String(process.hrtime.bigint());
let held: LockRelease | null = null;
let resume: (() => void) | null = null;

lockHooks.afterHandoff = (claim, won) => send({ ev: "handoff", claimId: String(claim.claimId), won });

process.on("message", async (command: ChildCommand) => {
  try {
    switch (command.op) {
      case "take": {
        if (command.pauseBeforeHandoff) {
          // Only the first takeover pauses; a retry after a lost handoff runs straight through.
          lockHooks.beforeHandoff = (claim) => {
            lockHooks.beforeHandoff = undefined;
            send({ ev: "handoff-pending", claimId: String(claim.claimId) });
            return new Promise<void>((done) => { resume = done; });
          };
        }
        if (command.freezeBeforeCommit) {
          const marker = command.freezeBeforeCommit;
          lockHooks.beforeCommit = (kind) => {
            if (kind !== "handoff") return;
            // IPC can't flush from a blocked process: a file says we are here. Then wait to be killed.
            writeFileSync(marker, String(process.pid));
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
          };
        }
        if (command.coldStart) {
          const { marker, delayMs } = command.coldStart;
          lockHooks.coldStart = () => {
            writeFileSync(marker, String(process.pid));
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
          };
        }
        const options = command.timeoutMs === undefined ? {} : { timeoutMs: command.timeoutMs };
        const target = command.hostLock === undefined ? command.target : hostLockKey(command.target as string, command.hostLock);
        held = command.mode === "async" ? await takeLock(target, options)
          : command.mode === "sync" ? takeLockSync(target, options)
          : tryTakeLockSync(target);
        if (held) send({ ev: "entered", claimId: String(held.claimId), at: now() });
        else send({ ev: "busy" });
        break;
      }
      case "resume":
        resume?.();
        resume = null;
        break;
      case "release": {
        const start = now();
        const confirmed = held?.() ?? true;
        const done = now();
        if (confirmed) held = null;
        send({ ev: "released", confirmed, start, done });
        break;
      }
      case "pending":
        send({ ev: "pending", count: pendingReleaseCount() });
        break;
      case "exit-holding":
        // Dies holding the claim, as a crashed command does.
        process.exit(0);
    }
  } catch (error) {
    send({ ev: "error", message: error instanceof Error ? error.message : String(error) });
  }
});

send({ ev: "ready", pid: process.pid });
