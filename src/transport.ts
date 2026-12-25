// The contract every transport implements, and the registry jobs.ts picks one from.
import type {
  Ctx,
  JobLiveStatus,
  LaunchOutcome,
  LaunchSpec,
  ObservedJob,
  ResumeResult,
  ResumeRun,
  SentJob,
  TurnOutcome,
} from "./lifecycle.ts";
import type { PendingRequest } from "./protocol/host.ts";
import type { Decision } from "./protocol/session.ts";
import type { Job, JobStatus } from "./store.ts";
import { HostTransport } from "./transports/host.ts";
import { PaneTransport } from "./transports/pane.ts";
import type { Worker } from "./workers.ts";

export type PruneInspection =
  | { keep: string; status: JobStatus }
  | {
      keep?: undefined;
      status: JobStatus;
      at: number;
      recheck?: () => string | null;
      /** Runs the final checks and the removal inside the transport's own lock. */
      locked?: <T>(work: () => T) => T;
      folders?: () => { remove: string[]; error?: string };
    };

export interface Transport {
  readonly name: Job["transport"];
  /** A newer host epoch can take the job over, so a crashed turn may be resumed by itself. */
  readonly takeovers: boolean;
  /** Every turn writes the same report file, so a follow-up's report replaces a run's. */
  readonly sharedReport: boolean;
  readonly closedPane: string;
  preflight(ctx: Ctx, worker: Worker, located: string | null): void;
  launch(job: Job, spec: LaunchSpec): Promise<LaunchOutcome>;
  prompt(job: Job): string;
  /** Bring the row up to date with what the worker logged; `pinned` follows only the row's own turn chain. */
  reconcile(ctx: Ctx, job: Job, how?: { pinned?: boolean; latest?: boolean; launch?: boolean; session?: boolean }): Job;
  submit(ctx: Ctx, job: Job, text: string, detail: string | null, followUp: boolean): Promise<SentJob>;
  launchFailed(ctx: Ctx, job: Job, error: unknown, stopped: boolean, baseDetail: string | null): Job | null;
  sendFailure(ctx: Ctx, job: Job, error: unknown): Promise<unknown>;
  unsentGone(ctx: Ctx, job: Job): Promise<string | null>;
  wait(job: Job, o: { timeoutMs: number; stallAfterMs?: number; signal?: AbortSignal }): Promise<TurnOutcome>;
  settle(ctx: Ctx, job: Job, outcome: TurnOutcome, pinned: boolean): Promise<ObservedJob>;
  listed?(ctx: Ctx, job: Job): Promise<Job>;
  status(ctx: Ctx, job: Job): Promise<JobLiveStatus>;
  request(job: Job, requestId: string): PendingRequest;
  respond(job: Job, requestId: string, d: Decision, seq: number): Promise<PendingRequest>;
  stop(job: Job, epoch?: number): Promise<"closed" | "unconfirmed">;
  stopNote(job: Job): string;
  canClose(ctx: Ctx, job: Job, observed: ObservedJob, open: boolean): Promise<boolean>;
  /** Settle a turn that ended without a `wait`; `latest` (default true) may adopt a newer turn typed in the pane. */
  catchUp(ctx: Ctx, job: Job, latest?: boolean): Promise<Job>;
  report(job: Job): string | null;
  resume(ctx: Ctx, job: Job, run: ResumeRun): Promise<ResumeResult>;
  transcript?(job: Job): string;
  inspectForPrune(ctx: Ctx, job: Job, at: number): PruneInspection;
}

export const consolidatedMode = (ctx: Ctx) =>
  ctx.config.layout === "consolidated" && ctx.cwd !== null && !ctx.rex.workerTab;

const TRANSPORTS = {
  pane: (ctx: Ctx) => PaneTransport.for(ctx),
  host: (ctx: Ctx) =>
    new HostTransport(ctx.rex, ctx.stateDir, {
      ...ctx.hostOptions,
      consolidated: consolidatedMode(ctx),
    }),
} satisfies Record<Job["transport"], (ctx: Ctx) => Transport>;

const JOB_TRANSPORT = { structured: "host", pane: "pane" } as const satisfies Record<
  Worker["transport"],
  Job["transport"]
>;

export const transportForWorker = (worker: Pick<Worker, "transport">, ctx: Ctx): Transport =>
  TRANSPORTS[JOB_TRANSPORT[worker.transport]](ctx);

export const transportFor = (job: Pick<Job, "transport">, ctx: Ctx): Transport => TRANSPORTS[job.transport](ctx);
