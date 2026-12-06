import type * as proto from "../protocol/host.ts";
import { type ProviderSession, SteerRefused } from "../protocol/session.ts";
import { UnknownOutcome } from "./control.ts";
import type { EventLog } from "./eventlog.ts";
import { STOPPED } from "./retry.ts";

export type Reply = { turn: number; sentAt: number; steered?: true };
type Outcome = { value: Reply } | { error: string; unknown?: true };
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Each CLI command's one outcome, and the steers still waiting for the provider to answer. */
export class Commands {
  private readonly outcomes = new Map<string, Outcome>();
  private readonly inFlight = new Map<string, { promise: Promise<Reply>; stop: (reason: string) => void }>();

  get busy(): boolean {
    return this.inFlight.size > 0;
  }

  /** The settled or pending answer for a command already seen, or undefined for a new one. */
  known(commandId: string): Reply | Promise<Reply> | undefined {
    const known = this.outcomes.get(commandId);
    if (known && "error" in known) throw known.unknown ? new UnknownOutcome(known.error) : new Error(known.error);
    return known ? known.value : this.inFlight.get(commandId)?.promise;
  }

  accepted(commandId: string, reply: Reply) {
    this.outcomes.set(commandId, { value: reply });
  }

  refuse(commandId: string, error: string): never {
    this.outcomes.set(commandId, { error });
    throw new Error(error);
  }

  stopAll(reason: string) {
    for (const flying of [...this.inFlight.values()]) flying.stop(reason);
  }

  /** Steer a running turn. Settles once: confirmed, refused, or unknown; later provider answers are ignored. */
  steer(
    turn: { turn: number; sentAt: number; nativeId: string },
    provider: ProviderSession,
    o: { commandId: string; text: string; deadlineMs: number; log: EventLog; stopped: () => boolean },
    show: (event: proto.LogEvent) => void,
  ): Promise<Reply> {
    const { commandId, deadlineMs, log } = o;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let stop: (reason: string) => void = () => undefined;
    const promise = new Promise<Reply>((resolve, reject) => {
      const done = (outcome: Outcome) => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        this.inFlight.delete(commandId);
        this.outcomes.set(commandId, outcome);
        return true;
      };
      stop = (reason: string) => {
        const error = `rex-pack can't tell whether turn ${turn.turn} got this input (${reason}). Don't send it again; wait for the turn and read its report.`;
        if (done({ error, unknown: true })) reject(new UnknownOutcome(error));
      };
      timer = setTimeout(() => stop(`no confirmation within ${deadlineMs / 1000} s`), deadlineMs);
      let delivery: Promise<void>;
      try {
        if (o.stopped()) throw new SteerRefused(STOPPED);
        delivery = provider.steer!(turn.nativeId, o.text, commandId);
      } catch (error) {
        delivery = Promise.reject(error);
      }
      const confirmed = () => {
        if (settled) return;
        let logged: proto.LogEvent;
        try {
          logged = log.append({ type: "turn.steered", turn: turn.turn, commandId, nativeTurnId: turn.nativeId });
        } catch (error) {
          return stop(`the host could not record it: ${message(error)}`);
        }
        const reply: Reply = { turn: turn.turn, sentAt: turn.sentAt, steered: true };
        done({ value: reply });
        resolve(reply);
        try {
          show(logged);
        } catch {
          return;
        }
      };
      delivery.then(confirmed, (error: unknown) => {
        if (!(error instanceof SteerRefused)) stop(message(error));
        else if (done({ error: error.message })) reject(new Error(error.message));
      });
    });
    promise.catch(() => undefined);
    this.inFlight.set(commandId, { promise, stop });
    return promise;
  }
}
