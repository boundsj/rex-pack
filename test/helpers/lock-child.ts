// A lock contender in its own process, driven by the test over IPC. It reports each step it reaches,
// stamped with the system-wide monotonic clock (process.hrtime), so the test can order events from
// different contenders whatever order their messages arrive in. When asked, it stops right before
// a takeover's transaction until the test says "resume", or freezes inside that transaction (after
// its delete, before COMMIT) so the test can kill it there.
import { writeFileSync } from "node:fs";
import {
  hostLockKey,
  type LockHooks,
  type LockRelease,
  type LockTarget,
  pendingReleaseCount,
  takeLock,
  takeLockSync,
  tryTakeLockSync,
} from "../../src/sys/locks.ts";

export type ChildCommand =
  | {
      op: "take";
      target: LockTarget;
      mode: "async" | "sync" | "try";
      pauseBeforeHandoff?: boolean;
      freezeBeforeCommit?: string;
      timeoutMs?: number;
      /** Take the host lock `hostLock` of the host folder `target` (a path), keyed in this process. */
      hostLock?: string;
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

process.on("message", async (command: ChildCommand) => {
  try {
    switch (command.op) {
      case "take": {
        const hooks: LockHooks = {
          afterHandoff: (claim, won) => send({ ev: "handoff", claimId: String(claim.claimId), won }),
        };
        if (command.pauseBeforeHandoff) {
          // Only the first takeover pauses; a retry after a lost handoff runs straight through.
          hooks.beforeHandoff = (claim) => {
            hooks.beforeHandoff = undefined;
            send({ ev: "handoff-pending", claimId: String(claim.claimId) });
            return new Promise<void>((done) => {
              resume = done;
            });
          };
        }
        if (command.freezeBeforeCommit) {
          const marker = command.freezeBeforeCommit;
          hooks.beforeCommit = (kind) => {
            if (kind !== "handoff") return;
            // IPC can't flush from a blocked process: a file says we are here. Then wait to be killed.
            writeFileSync(marker, String(process.pid));
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
          };
        }
        const options = command.timeoutMs === undefined ? { hooks } : { hooks, timeoutMs: command.timeoutMs };
        const target =
          command.hostLock === undefined ? command.target : hostLockKey(command.target as string, command.hostLock);
        held =
          command.mode === "async"
            ? await takeLock(target, options)
            : command.mode === "sync"
              ? takeLockSync(target, options)
              : tryTakeLockSync(target, { hooks });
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
        break;
      default:
        break;
    }
  } catch (error) {
    send({ ev: "error", message: error instanceof Error ? error.message : String(error) });
  }
});

send({ ev: "ready", pid: process.pid });
