import * as fs from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import { LogEvent } from "../protocol/host.ts";
import { syncDirectory } from "../sys/fs.ts";
import { epochLeasePath, isCurrentEpoch, readHostLease, StaleEpochError } from "./state.ts";

export { StaleEpochError } from "./state.ts";

type LogEventInput = z.input<typeof LogEvent>;
type WithoutEnvelope<T> = T extends LogEventInput ? Omit<T, "at" | "seq"> : never;
type EventData = WithoutEnvelope<LogEventInput>;
/** `sync`: fsync before returning, for events a later epoch relies on to decide a replay. */
type AppendOptions = { sync?: boolean };
const asError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));

/** Append-only, lease-fenced `events.jsonl`. Epoch 1 creates it exclusively; later epochs repair and reopen it. */
export class EventLog {
  readonly epoch: number;
  private readonly path: string;
  private readonly hostDir: string;
  private seq = 0;
  private turns = 0;
  private requests = 0;
  private readonly commandIds = new Set<string>();
  private readonly continuationIds = new Set<string>();
  // SAFETY: writer poisoning. After a failed write or fsync the tail may be partial or unsynced, so
  // nothing more is appended; a later epoch repairs the tail and continues the sequence.
  private broken: Error | undefined;

  constructor(hostDir: string, opts: { epoch?: number } = {}) {
    this.hostDir = hostDir;
    this.path = join(hostDir, "events.jsonl");
    this.epoch = opts.epoch ?? 1;
    if (!Number.isInteger(this.epoch) || this.epoch < 1) throw new Error("invalid host epoch");
    if (this.epoch === 1) {
      fs.closeSync(fs.openSync(this.path, "wx", 0o600));
      return;
    }
    if (!fs.existsSync(epochLeasePath(hostDir, this.epoch))) throw new Error(`host epoch ${this.epoch} is not claimed`);
    const current = readHostLease(hostDir)?.epoch ?? null;
    if (current !== null && current > this.epoch) throw new StaleEpochError(this.epoch, current);
    this.resume();
  }

  static open(hostDir: string, opts: { epoch?: number } = {}): EventLog {
    return new EventLog(hostDir, opts);
  }

  get nextSeq(): number {
    return this.seq + 1;
  }
  get lastTurn(): number {
    return this.turns;
  }
  get lastRequest(): number {
    return this.requests;
  }
  get seenCommandIds(): ReadonlySet<string> {
    return this.commandIds;
  }
  get seenContinuationIds(): ReadonlySet<string> {
    return this.continuationIds;
  }

  /** fsync what is written so far; false when the writer is poisoned, superseded, or the sync fails. */
  sync(): boolean {
    if (this.broken) return false;
    try {
      // An unreadable lease can't prove this epoch current; it doesn't poison the writer either.
      if (!isCurrentEpoch(this.hostDir, this.epoch)) return false;
    } catch {
      return false;
    }
    try {
      // O_WRONLY without O_CREAT: a log that went missing fails with ENOENT, not as a new empty file.
      const fd = fs.openSync(this.path, fs.constants.O_WRONLY);
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (error) {
      this.broken = asError(error);
      return false;
    }
  }

  append(event: EventData, at?: string, opts?: AppendOptions): LogEvent;
  append(event: EventData, opts?: AppendOptions): LogEvent;
  append(event: EventData, atOrOpts?: string | AppendOptions, maybeOpts?: AppendOptions): LogEvent {
    const at = typeof atOrOpts === "string" ? atOrOpts : new Date().toISOString();
    const opts = (typeof atOrOpts === "object" ? atOrOpts : maybeOpts) ?? {};
    const { broken } = this;
    if (broken)
      throw new Error(`host event log is unwritable after an I/O error: ${broken.message}`, { cause: broken });
    if (!isCurrentEpoch(this.hostDir, this.epoch)) {
      throw new StaleEpochError(this.epoch, readHostLease(this.hostDir)?.epoch ?? null);
    }
    const record = LogEvent.parse({ ...event, seq: this.nextSeq, at });
    const frame = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
    const fd = fs.openSync(this.path, "a", 0o600);
    try {
      for (let written = 0; written < frame.length; ) {
        const n = fs.writeSync(fd, frame, written, frame.length - written);
        if (n <= 0) throw new Error("short write to the host event log");
        written += n;
      }
      if (opts.sync) fs.fsyncSync(fd);
    } catch (error) {
      this.broken = asError(error);
      throw error;
    } finally {
      try {
        fs.closeSync(fd);
      } catch (error) {
        this.broken ??= asError(error);
      }
    }
    if (this.broken) throw this.broken;
    this.track(record);
    return record;
  }

  private resume() {
    let fd: number;
    try {
      fd = fs.openSync(this.path, "r+");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      fs.closeSync(fs.openSync(this.path, "wx", 0o600));
      syncDirectory(this.hostDir);
      return;
    }
    try {
      const size = fs.fstatSync(fd).size;
      const data = Buffer.alloc(size);
      let read = 0;
      for (let n = 1; read < size && n > 0; read += n) n = fs.readSync(fd, data, read, size - read, read);
      const { events, validBytes } = scan(data.subarray(0, read));
      // PROTOCOL: a tail without its LF never finished its append, so nothing acted on it; cut it.
      if (validBytes < read) {
        fs.ftruncateSync(fd, validBytes);
        fs.fsyncSync(fd);
      }
      for (const event of events) this.track(event);
    } finally {
      fs.closeSync(fd);
    }
  }

  private track(event: LogEvent): void {
    this.seq = event.seq;
    if (event.type === "turn.accepted") {
      this.turns = Math.max(this.turns, event.turn);
      this.commandIds.add(event.commandId);
      if (event.continuationId) this.continuationIds.add(event.continuationId);
    } else if (event.type === "turn.steered") this.commandIds.add(event.commandId);
    else if (event.type === "request.opened")
      this.requests = Math.max(this.requests, Number(event.request.id.slice(1)));
    else if (event.type === "request.resolved") this.requests = Math.max(this.requests, Number(event.id.slice(1)));
  }
}

const parseFrame = (text: string): LogEvent | null => {
  try {
    return LogEvent.parse(JSON.parse(text));
  } catch {
    return null;
  }
};

/** Whole frames and the bytes they span. Only the final frame may be bad; earlier damage throws. */
function scan(data: Buffer): { events: LogEvent[]; validBytes: number } {
  const events: LogEvent[] = [];
  let [offset, validBytes, broken] = [0, 0, false];
  for (let lf = data.indexOf(10); lf >= 0; lf = data.indexOf(10, offset)) {
    const event = parseFrame(data.subarray(offset, lf).toString("utf8"));
    if (!event) broken = true;
    else if (broken || event.seq !== events.length + 1)
      throw new Error("host event log is corrupt before its final frame");
    else {
      events.push(event);
      validBytes = lf + 1;
    }
    offset = lf + 1;
  }
  return { events, validBytes };
}

/** The log's committed frames. `tolerateTornTail` skips one malformed final frame a crashed writer left. */
export function readEvents(hostDir: string, opts: { tolerateTornTail?: boolean } = {}): LogEvent[] {
  let text: string;
  try {
    text = fs.readFileSync(join(hostDir, "events.jsonl"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const lines = text.split("\n");
  lines.pop();
  return lines.flatMap((line, index) => {
    const event = parseFrame(line);
    if (!event && opts.tolerateTornTail && index === lines.length - 1) return [];
    if (!event) return [LogEvent.parse(JSON.parse(line))];
    if (event.seq !== index + 1) throw new Error("host event sequence is discontinuous");
    return [event];
  });
}
