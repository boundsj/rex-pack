// CLI contract shared by the pane and host transports.
import type { PendingRequest } from "./protocol/host.ts";
import type { Decision, Failure } from "./protocol/session.ts";
import type { Job, JobStatus } from "./store.ts";
import type { Worker } from "./workers.ts";

export interface LaunchSpec {
  worker: Worker;
  anchor: string;
  split: "right" | "below";
  opened: (block: string) => void;
  trust: boolean;
  trustHooks: boolean;
  /** The worker runs in the folder the parent agent ran rex-pack from. */
  inParentFolder?: boolean;
  timeoutMs?: number;
  /**
   * The executable launch already located for `worker.command` from the caller's folder, or null
   * when it found none. When set, the transport uses it as is and never looks the command up again.
   */
  located?: string | null;
}

export type LaunchOutcome =
  | { ok: true; block: string; detail?: string }
  | {
    ok: false; block: string | null; status: "blocked" | "exited" | "error" | "launching"; detail: string; failure?: Failure;
    /** The original error text when `detail` is its safe form, for CLI display only. Never saved. */
    diagnostic?: string;
  };

export interface Transport {
  readonly name: "pane" | "host";
  launch(job: Job, spec: LaunchSpec): Promise<LaunchOutcome>;
  /** `steer` asks a busy structured worker to add the text to its running turn. The pane transport ignores it. */
  send(job: Job, text: string, commandId: string, opts?: { steer?: boolean }): Promise<{ turn: number | null; sentAt: number; steered?: true }>;
  /** `signal` aborts the wait early: it then returns the job's current state. */
  wait(job: Job, o: { timeoutMs: number; signal?: AbortSignal }): Promise<TurnOutcome>;
  respond(job: Job, requestId: string, d: Decision, seq: number): Promise<PendingRequest>;
  stop(job: Job): Promise<"closed" | "unconfirmed">;
  live(job: Job): Promise<unknown>;
  /** The report text for the job's current turn, or null if there is none. */
  report(job: Job): string | null;
}

export interface TurnOutcome {
  status: JobStatus;
  turn: number | null;
  seq: number;
  detail: string;
  failure?: Failure;
  requests?: PendingRequest[];
  model?: string;
  /** Provider-observed speed for the turn. null clears it; omitted leaves it unchanged. */
  speed?: string | null;
  speedNote?: string | null;
  /** The wait saw no fresh turn status, so the job's stored status and detail stand. */
  stale?: true;
  /** While waiting: when the usage limit resets. null clears it; omitted leaves it unchanged. */
  resetAt?: string | null;
  waitReason?: string | null;
  /** The turn in the pinned turn's continuation chain this outcome describes, when it moved on. */
  continuationTurn?: number;
}
