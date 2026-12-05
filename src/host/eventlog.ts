import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import { epochLeasePath, isCurrentEpoch, readHostLease, StaleEpochError, syncDirectory } from "./hoststate.ts";
import { LogEvent } from "../protocol/host.ts";

export { StaleEpochError } from "./hoststate.ts";

type LogEventInput = z.input<typeof LogEvent>;
type WithoutEnvelope<T> = T extends LogEventInput ? Omit<T, "at" | "seq"> : never;
type EventData = WithoutEnvelope<LogEventInput>;

export interface AppendOptions {
  /** fsync the log before returning. For events a later epoch relies on to decide a replay. */
  sync?: boolean;
}

export interface OpenOptions {
  epoch?: number;
}

/**
 * The host's append-only event log. Epoch 1 creates `events.jsonl` exclusively, which also claims a
 * fresh job folder. A later epoch reopens the log its predecessor left, repairs a torn final frame,
 * and restores the counters it needs to continue the sequence. Every append is fenced on the
 * job's lease: an epoch that a newer host superseded can't write.
 */
export class EventLog {
  private readonly path: string;
  private readonly hostDir: string;
  readonly epoch: number;
  private seq = 0;
  private turns = 0;
  private requests = 0;
  private readonly commandIds = new Set<string>();
  private readonly continuationIds = new Set<string>();
  // Set once a write or fsync failed. The log may then end in a partial or unsynced frame, so
  // nothing more may be appended: a later epoch repairs the tail and continues from there.
  private broken: Error | undefined;

  /** `new EventLog(hostDir)` is `EventLog.open(hostDir, { epoch: 1 })`. */
  constructor(hostDir: string, opts: OpenOptions = {}) {
    this.hostDir = hostDir;
    this.path = join(hostDir, "events.jsonl");
    this.epoch = opts.epoch ?? 1;
    if (!Number.isInteger(this.epoch) || this.epoch < 1) throw new Error("invalid host epoch");
    if (this.epoch === 1) {
      closeSync(openSync(this.path, "wx", 0o600));
      return;
    }
    this.assertOwner();
    this.resume();
  }

  static open(hostDir: string, opts: OpenOptions = {}): EventLog {
    return new EventLog(hostDir, opts);
  }

  static create(hostDir: string): EventLog {
    return new EventLog(hostDir, { epoch: 1 });
  }

  get nextSeq(): number {
    return this.seq + 1;
  }

  /** The highest turn number in the log. */
  get lastTurn(): number {
    return this.turns;
  }

  /** The highest request number (`r<N>`) in the log. */
  get lastRequest(): number {
    return this.requests;
  }

  /** Command IDs already accepted or steered. */
  get seenCommandIds(): ReadonlySet<string> {
    return this.commandIds;
  }

  /** Continuation IDs already used by accepted turns. */
  get seenContinuationIds(): ReadonlySet<string> {
    return this.continuationIds;
  }

  append(event: EventData, at?: string, opts?: AppendOptions): LogEvent;
  append(event: EventData, opts?: AppendOptions): LogEvent;
  append(event: EventData, atOrOpts?: string | AppendOptions, maybeOpts?: AppendOptions): LogEvent {
    const at = typeof atOrOpts === "string" ? atOrOpts : new Date().toISOString();
    const opts = (typeof atOrOpts === "object" ? atOrOpts : maybeOpts) ?? {};
    if (this.broken) throw new Error(`host event log is unwritable after an I/O error: ${this.broken.message}`, { cause: this.broken });
    if (!isCurrentEpoch(this.hostDir, this.epoch)) throw new StaleEpochError(this.epoch, readHostLease(this.hostDir)?.epoch ?? null);
    const record = LogEvent.parse({ ...event, seq: this.nextSeq, at });
    const frame = Buffer.from(JSON.stringify(record) + "\n", "utf8");
    const fd = openSync(this.path, "a", 0o600);
    try {
      // writeSync may write fewer bytes than asked; the frame only counts once all of it is written.
      let written = 0;
      while (written < frame.length) {
        const n = writeSync(fd, frame, written, frame.length - written);
        if (n <= 0) throw new Error("short write to the host event log");
        written += n;
      }
      if (opts.sync) fsyncSync(fd);
    } catch (error) {
      this.broken = error instanceof Error ? error : new Error(String(error));
      throw error;
    } finally {
      try {
        closeSync(fd);
      } catch (error) {
        this.broken ??= error instanceof Error ? error : new Error(String(error));
      }
    }
    if (this.broken) throw this.broken;
    this.seq = record.seq;
    this.track(record);
    return record;
  }

  // A later epoch may only touch the log once it holds this epoch's claim and nobody newer does.
  private assertOwner(): void {
    if (!existsSync(epochLeasePath(this.hostDir, this.epoch))) throw new Error(`host epoch ${this.epoch} is not claimed`);
    const current = readHostLease(this.hostDir)?.epoch ?? null;
    if (current !== null && current > this.epoch) throw new StaleEpochError(this.epoch, current);
  }

  private resume(): void {
    let fd: number;
    try {
      fd = openSync(this.path, "r+");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // The earlier epoch crashed before it created the log.
      closeSync(openSync(this.path, "wx", 0o600));
      syncDirectory(this.hostDir);
      return;
    }
    try {
      const size = fstatSync(fd).size;
      const data = Buffer.alloc(size);
      let read = 0;
      while (read < size) {
        const n = readSync(fd, data, read, size - read, read);
        if (n === 0) break;
        read += n;
      }
      const { events, validBytes } = scan(data.subarray(0, read));
      // Cut back to the last whole, LF-terminated frame. A tail without its LF was never fully
      // written, so its append never returned and nothing acted on it, even if it parses.
      if (validBytes < read) {
        ftruncateSync(fd, validBytes);
        fsyncSync(fd);
      }
      for (const event of events) {
        this.seq = event.seq;
        this.track(event);
      }
    } finally {
      closeSync(fd);
    }
  }

  private track(event: LogEvent): void {
    switch (event.type) {
      case "turn.accepted":
        this.turns = Math.max(this.turns, event.turn);
        this.commandIds.add(event.commandId);
        if (event.continuationId) this.continuationIds.add(event.continuationId);
        break;
      case "turn.steered":
        this.commandIds.add(event.commandId);
        break;
      case "request.opened":
        this.requests = Math.max(this.requests, requestNumber(event.request.id));
        break;
      case "request.resolved":
        this.requests = Math.max(this.requests, requestNumber(event.id));
        break;
    }
  }
}

const requestNumber = (id: string): number => Number(id.slice(1));

/**
 * Read the complete frames of a log. A bad frame is allowed only at the very end, where a crash
 * can leave a torn write; a bad frame followed by good ones means the log is corrupt. A final
 * frame without its LF is torn, whether or not it parses.
 */
function scan(data: Buffer): { events: LogEvent[]; validBytes: number } {
  const events: LogEvent[] = [];
  let offset = 0;
  let validBytes = 0;
  let broken = false;
  while (offset < data.length) {
    const lf = data.indexOf(10, offset);
    if (lf < 0) break;
    const event = parseFrame(data.subarray(offset, lf));
    if (!event) broken = true;
    else if (broken || event.seq !== events.length + 1) throw new Error("host event log is corrupt before its final frame");
    else {
      events.push(event);
      validBytes = lf + 1;
    }
    offset = lf + 1;
  }
  return { events, validBytes };
}

function parseFrame(frame: Buffer): LogEvent | null {
  try {
    return LogEvent.parse(JSON.parse(frame.toString("utf8")));
  } catch {
    return null;
  }
}

export interface ReadOptions {
  /**
   * Skip one malformed final frame, even one that ends in LF: the torn tail a crashed writer can
   * leave, which the next epoch repairs. A bad frame anywhere before the last still throws.
   */
  tolerateTornTail?: boolean;
}

export function readEvents(hostDir: string, opts: ReadOptions = {}): LogEvent[] {
  let text: string;
  try {
    text = readFileSync(join(hostDir, "events.jsonl"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const lines = text.split("\n");
  lines.pop(); // A reader may see the writer's uncommitted last frame.
  return lines.flatMap((line, index) => {
    let event: LogEvent;
    try {
      event = LogEvent.parse(JSON.parse(line));
    } catch (error) {
      if (opts.tolerateTornTail && index === lines.length - 1) return [];
      throw error;
    }
    if (event.seq !== index + 1) throw new Error("host event sequence is discontinuous");
    return [event];
  });
}
