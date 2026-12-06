// Live progress for `rex-pack update`: a redrawn frame in an interactive color terminal (appended lines
// once it outgrows the screen); plain mode only appends one settled line per finished target.
import { PaneWriter } from "../ui/tty.ts";
import {
  applyUpdateEvent,
  clampWidth,
  createLiveState,
  glyphs,
  header,
  LIVE_TICK_MS,
  type RenderOptions,
  renderLiveFrame,
  renderSettledLine,
  renderSummary,
} from "./render.ts";
import type { ExecutedUpdateReport, UpdateEvent } from "./runner.ts";

export interface LiveDisplayStream {
  write(chunk: string): unknown;
  isTTY?: boolean | undefined;
  columns?: number | undefined;
  rows?: number | undefined;
  on?: ((event: "resize", listener: () => void) => unknown) | undefined;
  off?: ((event: "resize", listener: () => void) => unknown) | undefined;
}
export interface LiveDisplayHooks {
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}
export interface LiveDisplay {
  readonly mode: "live" | "append";
  onEvent(event: UpdateEvent): void;
  print(text: string): void;
  pause(): void;
  resume(): void;
  finish(report: ExecutedUpdateReport): void;
  stop(): void;
}

function defaultSetInterval(fn: () => void, ms: number): unknown {
  const handle = setInterval(fn, ms);
  handle.unref?.();
  return handle;
}

class Display implements LiveDisplay {
  private readonly opts: RenderOptions;
  private readonly now: () => number;
  private readonly state: ReturnType<typeof createLiveState>;
  private readonly announced = new Set<string>();
  private readonly live: boolean;
  private readonly writer: PaneWriter | null;
  private appendOnly: boolean;
  private paused = false;
  private closed = false;
  private timer: unknown = null;
  private readonly onResize = (): void => this.resize();

  private readonly stream: LiveDisplayStream;
  private readonly hooks: LiveDisplayHooks;

  constructor(stream: LiveDisplayStream, renderOpts: RenderOptions, hooks: LiveDisplayHooks) {
    this.stream = stream;
    this.hooks = hooks;
    this.now = hooks.now ?? Date.now;
    this.opts = { ...renderOpts };
    this.state = createLiveState(this.now());
    this.live = this.opts.tty && this.opts.color && this.opts.utf8;
    this.appendOnly = !this.live;
    const columns = stream.columns ?? this.opts.width;
    this.writer = this.live ? new PaneWriter(stream, { isTTY: true, columns, utf8: true }) : null;
    if (this.writer) stream.on?.("resize", this.onResize);
  }

  get mode(): "live" | "append" {
    return this.appendOnly ? "append" : "live";
  }

  private write(text: string): void {
    if (this.writer) this.writer.commit(text);
    else this.stream.write(text);
  }

  private stopTimer(): void {
    if (this.timer !== null) (this.hooks.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout)))(this.timer);
    this.timer = null;
  }

  private flushSettled(): void {
    for (const host of this.state.hosts) {
      for (const t of host.targets) {
        const key = `${host.key}\u0000${t.targetId}`;
        if (!t.result || this.announced.has(key)) continue;
        this.announced.add(key);
        this.write(`${renderSettledLine(host.label, t.result, this.opts)}\n`);
      }
    }
  }

  private render(): void {
    if (!this.writer || this.appendOnly || this.paused || this.closed) return;
    this.state.now = this.now();
    const cols = this.stream.columns;
    const width =
      typeof cols === "number" && cols > 0
        ? Math.max(20, Math.min(this.opts.width, Math.floor(cols) - 1))
        : this.opts.width;
    const lines = renderLiveFrame(this.state, { ...this.opts, width }).split("\n");
    if (this.opts.height === undefined || lines.length <= this.opts.height - 1) {
      this.writer.updateLive(lines);
      return;
    }
    this.appendOnly = true;
    this.stopTimer();
    this.writer.clearLive();
    this.flushSettled();
  }

  private resize(): void {
    if (this.closed) return;
    const { columns, rows } = this.stream;
    if (typeof columns === "number" && columns > 0) this.opts.width = clampWidth(columns);
    if (typeof rows === "number" && rows > 0) this.opts.height = Math.floor(rows);
    if (!this.writer || this.appendOnly) return;
    this.writer.resize(columns);
    this.render();
  }

  onEvent(event: UpdateEvent): void {
    if (this.closed) return;
    applyUpdateEvent(this.state, event, this.now());
    if (!this.live && event.type === "discovery_start") {
      const g = glyphs(this.opts);
      this.stream.write(`${header("", this.opts)}${g.sep}checking hosts${g.ellipsis}\n`);
    }
    if (this.appendOnly) {
      if (event.type === "target_done" || event.type === "host_done") this.flushSettled();
      return;
    }
    if (this.writer && this.timer === null) {
      const tick = () => {
        this.state.tick++;
        this.render();
      };
      this.timer = (this.hooks.setInterval ?? defaultSetInterval)(tick, LIVE_TICK_MS);
    }
    this.render();
  }

  print(text: string): void {
    if (this.closed) this.stream.write(text);
    else this.write(text);
  }

  pause(): void {
    this.paused = true;
    this.writer?.pauseLive();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (!this.writer || this.appendOnly || this.closed) return;
    this.writer.resumeLive();
    this.render();
  }

  finish(report: ExecutedUpdateReport): void {
    this.stop();
    this.stream.write(`${renderSummary(report, this.opts)}\n`);
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopTimer();
    if (this.writer) this.stream.off?.("resize", this.onResize);
    this.writer?.stop();
  }
}

export function createLiveDisplay(
  stream: LiveDisplayStream,
  opts: RenderOptions,
  hooks: LiveDisplayHooks = {},
): LiveDisplay {
  return new Display(stream, opts, hooks);
}
