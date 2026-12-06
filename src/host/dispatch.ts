import type { HostSpec } from "../protocol/host.ts";
import { type ProviderSession, transportFailure } from "../protocol/session.ts";
import { takeLock } from "../sys/locks.ts";
import type { EventLog } from "./eventlog.ts";
import { type ActiveTurn, type Check, type Continuation, type Ended, STOPPED } from "./retry.ts";
import { dispatchLockDirectory } from "./state.ts";

export interface DispatchHost {
  readonly spec: HostSpec;
  readonly log: EventLog;
  readonly active: ActiveTurn | null;
  readonly stopping: boolean;
  readonly retry: { check(c: Continuation): Check | null };
  stopRequested(): boolean;
  parentStopRequested(): boolean;
  hasRequests(filter: { blocking: true }): boolean;
  endTurn(turn: ActiveTurn, ended: Ended, by: "stop", since?: number): void;
  shutdown(): Promise<void>;
}

// A continuation accepted but not sent after all; false to look again shortly.
function settleUnsent(host: DispatchHost, turn: ActiveTurn, c: Continuation, check: Check): boolean {
  if (check === "defer") return false;
  if (check === "superseded") queueMicrotask(() => void host.shutdown());
  else if (check === "stopped")
    host.endTurn(turn, { status: "interrupted", failure: transportFailure(STOPPED) }, "stop");
  else if (check === "report") host.endTurn(turn, { status: "completed" }, "stop", c.sourceSentAt);
  else {
    const failure = { ...c.failure, message: `${c.failure.message}; not continued: ${check.refuse}` };
    host.endTurn(turn, { status: "failed", failure }, "stop");
  }
  return true;
}

/**
 * INVARIANT: dispatch stop-fence. The final stop check, the fsynced turn.dispatching, and the provider
 * submission all happen inside the job's dispatch lock (and a continuation's parent's), the section a
 * CLI stop is recorded in, so a stop is wholly before them (and wins) or wholly after.
 */
export async function dispatch(host: DispatchHost, turn: ActiveTurn, provider: ProviderSession, text: string) {
  const { spec } = host;
  const c = turn.continuation;
  const stopped = () => host.stopRequested() || (c !== undefined && host.parentStopRequested());
  const interrupt = (why: string) =>
    host.endTurn(turn, { status: "interrupted", failure: transportFailure(why) }, "stop");
  for (;;) {
    if (host.active !== turn || host.stopping) return undefined;
    if (c && host.hasRequests({ blocking: true }) && Date.now() <= c.deadlineMs) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      continue;
    }
    const release = await takeLock(dispatchLockDirectory(spec.stateDir, spec.jobId));
    let parent: Awaited<ReturnType<typeof takeLock>> | undefined;
    try {
      if (c && spec.parentJobId !== undefined)
        parent = await takeLock(dispatchLockDirectory(spec.stateDir, spec.parentJobId));
      if (host.active !== turn || host.stopping) return undefined;
      if (stopped()) return interrupt(STOPPED);
      const check = c && host.retry.check(c);
      if (c && check && !settleUnsent(host, turn, c, check)) continue;
      if (check) return undefined;
      const { commandId } = turn;
      host.log.append({ type: "turn.dispatching", turn: turn.turn, commandId, epoch: spec.epoch }, { sync: true });
      turn.dispatched = true;
      if (stopped()) return interrupt(STOPPED);
      if (!release.held() || (parent && !parent.held())) {
        return interrupt("lost the dispatch lock before submitting the turn; it was not sent");
      }
      return provider.startTurn(turn.turn, text, commandId);
    } finally {
      try {
        parent?.();
      } finally {
        release();
      }
    }
  }
}
