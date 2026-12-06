// A scripted stand-in for Rex: tests set the screen and status record, and react to keys and typing.
import type { Clock } from "../src/lifecycle.ts";
import type { OpenPane, Rex, StatusRecord } from "../src/rex.ts";

export class FakeClock implements Clock {
  t = Date.parse("2026-01-01T00:00:00Z");
  now() {
    return this.t;
  }
  async sleep(ms: number) {
    this.t += ms;
  }
}

export class FakeRex implements Rex {
  screenText = "> \n? for shortcuts";
  rec: StatusRecord | null = { state: "idle", app: "claude-code", updated_at: "2026-01-01T00:00:00Z" };
  isAlive = true;
  present = true;
  calls: unknown[][] = [];
  opened: OpenPane[] = [];
  typed = "";
  closeWorks = true;
  /** Rex is down: lookup says "unknown", exists is false, alive is null, status is null, and screen and close throw. */
  unreachable = false;
  /** A partial outage: inspect still answers, but the process and status queries fail (null). */
  queriesFail = false;
  private n = 0;
  /** Called on each wait for a change: advance the scenario here. */
  onChanged: (() => void) | undefined;
  onKey: ((k: string) => void) | undefined;

  clock: FakeClock;
  constructor(clock: FakeClock) {
    this.clock = clock;
  }

  /** Report a status now (after the clock moves on). */
  report(state: string, extra: Partial<StatusRecord> = {}) {
    this.clock.t += 10;
    this.rec = { app: "claude-code", ...extra, state, updated_at: new Date(this.clock.t).toISOString() };
  }

  async open(o: OpenPane) {
    this.calls.push(["open", o]);
    this.opened.push(o);
    return `block:w${++this.n}`;
  }
  async status() {
    if (this.unreachable || this.queriesFail) return null;
    return this.rec;
  }
  async alive(): Promise<boolean | null> {
    if (this.unreachable || this.queriesFail) return null;
    return this.isAlive;
  }
  async screen() {
    if (this.unreachable) throw new Error("rex capture failed: no server");
    return this.screenText;
  }
  async type(block: string, text: string) {
    this.calls.push(["type", block, text]);
    this.typed = text;
    this.screenText = `> ${text}\n? for shortcuts`;
  }
  async key(block: string, key: string) {
    this.calls.push(["key", block, key]);
    this.onKey?.(key);
  }
  async close(block: string) {
    this.calls.push(["close", block]);
    if (this.unreachable) throw new Error("rex block close failed: no server");
    if (this.closeWorks) this.present = false;
  }
  /** Like `rex block inspect` exiting non-zero: a disconnected Rex says false, as the real CLI does. */
  async exists(_block?: string) {
    if (this.unreachable) return false;
    return this.present;
  }
  async lookup(block: string): Promise<"open" | "gone" | "unknown"> {
    if (this.unreachable) return "unknown";
    return (await this.exists(block)) ? "open" : "gone";
  }
  async changed(_block: string, ms: number) {
    this.clock.t += Math.min(ms, 1000);
    this.onChanged?.();
  }
}
