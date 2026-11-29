import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LogEvent } from "./protocol.ts";

type WithoutEnvelope<T> = T extends LogEvent ? Omit<T, "at" | "seq"> : never;
type EventData = WithoutEnvelope<LogEvent>;

export class EventLog {
  private readonly path: string;
  private seq = 0;

  constructor(hostDir: string) {
    this.path = join(hostDir, "events.jsonl");
    writeFileSync(this.path, "", { flag: "wx", mode: 0o600 });
  }

  get nextSeq(): number {
    return this.seq + 1;
  }

  append(event: EventData, at = new Date().toISOString()): LogEvent {
    const record = LogEvent.parse({ ...event, seq: this.nextSeq, at });
    appendFileSync(this.path, JSON.stringify(record) + "\n");
    this.seq = record.seq;
    return record;
  }
}

export function readEvents(hostDir: string): LogEvent[] {
  let text: string;
  try {
    text = readFileSync(join(hostDir, "events.jsonl"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const lines = text.split("\n");
  lines.pop(); // A reader may see the writer's uncommitted last frame.
  return lines.map((line, index) => {
    const event = LogEvent.parse(JSON.parse(line));
    if (event.seq !== index + 1) throw new Error("host event sequence is discontinuous");
    return event;
  });
}
