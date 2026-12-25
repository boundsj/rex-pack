import { homedir } from "node:os";
import { createInterface, type Interface, type Key } from "node:readline";
import { Writable } from "node:stream";
import type { HostSpec, LogEvent, PendingRequest } from "../protocol/host.ts";
import type { Decision } from "../protocol/session.ts";
import { gitBranch } from "../sys/process.ts";
import { detectRenderOptions, type RenderOptions, stripUnsafeControls as safeText } from "../ui/format.ts";
import { PaneWriter } from "../ui/tty.ts";
import * as render from "./render.ts";

type PaneState = Parameters<typeof render.statusOsc>[0];
const LIVE = new Set(["starting", "working", "waiting"]);

/** What the pane needs from the host that owns it. */
interface TerminalHost {
  readonly stopping: boolean;
  readonly exited: boolean;
  readonly turnRunning: boolean;
  visibleRequests(): PendingRequest[];
  paneStatus(): { state: PaneState; waiting?: render.WaitingView | undefined };
  decide(id: string, seq: number, decision: Decision, by: "pane"): void;
  submit(text: string): void;
  exit(recordStop: boolean): void;
  ctrlC(): void;
  shutdown(): void;
}

/**
 * SAFETY: the worker pane. Provider output and live footers never interleave with a line being typed:
 * commits are deferred while input is owned, and a secret answer is never echoed or left in readline.
 */
export class Terminal {
  readonly opts: RenderOptions;
  private view: render.ViewState;
  private readonly pane: PaneWriter;
  private readonly host: TerminalHost;
  private readonly tty = process.stdin.isTTY ?? false;
  private rl: Interface | undefined;
  private rlClosed = false;
  private shown: PendingRequest | null = null;
  private answers: string[] = [];
  private input: { request: PendingRequest | null; secret: boolean } | undefined;
  private discarding = false;
  private secretDirty = false;
  private lineBroken = false;
  private frame = 0;
  private spinner: NodeJS.Timeout | undefined;
  private readonly deferred: string[] = [];

  constructor(spec: HostSpec, host: TerminalHost) {
    this.host = host;
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.opts = { ...detectRenderOptions(process.env, process.stdout, homedir()), workdir: spec.workdir, timeZone };
    this.view = render.createViewState({
      worker: spec.worker ?? spec.provider,
      ...(spec.label ? { label: spec.label } : {}),
      provider: spec.provider,
      model: spec.model,
      effort: spec.effort,
      ...(spec.speed ? { speed: spec.speed, speedPending: true } : {}),
      approvals: spec.approvals,
      workdir: spec.workdir,
      branch: spec.branch ?? gitBranch(spec.workdir),
    });
    this.pane = new PaneWriter(process.stdout, {
      isTTY: process.stdout.isTTY,
      columns: this.opts.width,
      utf8: this.opts.utf8,
    });
    if (process.stdout.isTTY) process.stdout.on("resize", this.onResize);
    this.rl = this.createReadline();
  }

  status(state: PaneState, message?: string): void {
    process.stdout.write(render.statusOsc(state, message));
  }

  private questions = () => (this.shown?.kind === "question" ? this.shown.questions : undefined);
  private secretInput = () => this.input?.secret ?? this.questions()?.[this.answers.length]?.secret ?? false;
  private editingInput = () => this.input !== undefined || (this.tty && (this.rl?.line.length ?? 0) > 0);
  private inputOwned = () => this.shown !== null || this.editingInput();

  private stopSpinner(): void {
    clearInterval(this.spinner);
    this.spinner = undefined;
  }

  private drawFooter(): boolean {
    const line = render.renderLiveFooter(this.view, this.frame, Date.now(), this.opts);
    if (line === null) {
      this.stopSpinner();
      this.pane.clearLive();
      return false;
    }
    this.pane.updateLive([line]);
    return true;
  }

  syncLiveFooter() {
    if (!LIVE.has(this.view.phase) || this.host.stopping || this.host.exited || this.inputOwned()) {
      this.stopSpinner();
      if (this.inputOwned()) this.pane.pauseLive();
      else this.pane.clearLive();
      return;
    }
    if (!this.pane.isTTY || !this.drawFooter()) return;
    this.pane.resumeLive();
    if (this.view.phase === "waiting") return this.stopSpinner();
    this.spinner ??= setInterval(() => {
      if (this.host.stopping || this.host.exited || this.inputOwned()) {
        this.stopSpinner();
        this.pane.pauseLive();
      } else if (this.view.phase === "waiting") this.stopSpinner();
      else {
        this.frame += 1;
        this.drawFooter();
      }
    }, 100).unref();
  }

  commit(text: string): void {
    if (text.length === 0) return;
    if (this.inputOwned()) this.deferred.push(text);
    else if (this.deferred.length > 0) this.pane.commitAll([...this.deferred.splice(0), text]);
    else this.pane.commit(text);
  }

  clearLive(): void {
    this.stopSpinner();
    this.pane.clearLive();
  }

  note(text: string): void {
    this.pane.commit(text);
  }

  private flushDeferred(force = false): void {
    if (this.deferred.length === 0 || (!force && this.inputOwned())) return;
    if (force) this.breakLine((text) => this.pane.commitRaw(text));
    this.pane.commitAll(this.deferred.splice(0));
  }

  private breakLine(write: (text: string) => void): void {
    if (this.lineBroken || !this.tty || !(this.editingInput() || this.secretInput())) return;
    this.lineBroken = true;
    write("\n");
  }

  show(event: LogEvent): void {
    const { state, commit } = render.reduceEvent(this.view, event);
    this.view = state;
    if (!LIVE.has(state.phase)) {
      this.stopSpinner();
      this.pane.clearLive();
    }
    for (const item of commit) this.commit(render.renderCommit(item, this.opts));
  }

  notice(text: string): void {
    const { state, commit } = render.reduceNotice(this.view, text);
    this.view = state;
    for (const item of commit) this.commit(render.renderCommit(item, this.opts));
  }

  responding(): void {
    if (this.view.responding) return;
    this.view = { ...this.view, responding: true };
    this.syncLiveFooter();
  }

  /** Forget a request that was answered elsewhere, so its pending answers can't land on another. */
  forget(id: string): void {
    if (this.shown?.id !== id) return;
    this.shown = null;
    this.answers = [];
  }

  refresh(): void {
    this.updatePane();
    this.syncLiveFooter();
  }

  updatePane(): void {
    if (!this.host.stopping && !this.host.exited) {
      const { state, waiting } = this.host.paneStatus();
      this.status(state, waiting && render.waitingLine(waiting, Date.now(), this.opts));
    }
    if (this.editingInput()) return;
    if (this.secretDirty) this.resetReadline();
    if (this.shown === null) this.flushDeferred();
    const next = this.host.visibleRequests()[0] ?? null;
    if (this.shown?.id === next?.id) return;
    this.shown = next;
    this.answers = [];
    if (!next) return;
    this.stopSpinner();
    this.pane.pauseLive();
    const follows = Boolean(this.questions()?.length);
    this.pane.commit(render.renderRequestCard(next, follows ? { ...this.opts, questionFollows: true } : this.opts));
    if (follows) this.promptQuestion();
  }

  private promptQuestion(): void {
    const list = this.questions();
    const question = list?.[this.answers.length];
    if (list && question) this.pane.commit(render.renderQuestionPrompt(question, this.answers.length, list.length));
  }

  private readonly captureRequest = (_text: string | undefined, key: Key | undefined): void => {
    if (this.rlClosed) return;
    this.stopSpinner();
    this.pane.pauseLive();
    if (this.secretInput()) this.secretDirty = true;
    if (!this.input && key?.name !== "return" && key?.name !== "enter") {
      this.input = { request: this.shown, secret: this.secretInput() };
    }
  };

  private readonly releaseEmptyInput = (): void => {
    const { rl, input } = this;
    if (this.host.stopping || this.discarding || this.rlClosed || !this.tty || !input || !rl) return;
    if (rl.line.length > 0 || rl.cursor > 0) return;
    this.input = undefined;
    if (input.secret || this.secretDirty) this.resetReadline();
    if (this.shown === null) this.flushDeferred();
    this.refresh();
  };

  /** Drop whatever is being typed, without submitting it. */
  discardInput(): void {
    if (!this.rlClosed && this.tty && (this.secretInput() || this.secretDirty)) this.resetReadline();
    else if (!this.rlClosed && this.tty && this.rl?.line) {
      this.discarding = true;
      try {
        this.rl.write(undefined, { name: "return" });
      } finally {
        this.discarding = false;
      }
    }
    this.input = undefined;
  }

  /** Ctrl-C: drop the typed line and redraw. */
  interrupted(): void {
    this.discardInput();
    if (this.shown === null) this.flushDeferred();
    this.refresh();
  }

  private resetReadline(): void {
    this.secretDirty = false;
    if (!this.tty || this.rlClosed || this.host.stopping || !this.rl) return;
    const prev = this.rl;
    this.rl = undefined;
    prev.close();
    this.rl = this.createReadline();
  }

  private readonly onResize = (): void => {
    const cols = process.stdout.columns;
    this.opts.width = typeof cols === "number" && Number.isFinite(cols) && cols > 0 ? Math.floor(cols) : undefined;
    this.pane.resize(this.opts.width);
    this.syncLiveFooter();
  };

  private createReadline(): Interface {
    this.removeKeyListeners();
    const echo = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        if (!this.secretInput()) {
          this.pane.noteExternalOutput(chunk.toString("utf8"));
          process.stdout.write(chunk);
        }
        callback();
      },
    });
    const rl = createInterface({ input: process.stdin, output: echo, terminal: this.tty, historySize: 0, prompt: "" });
    if (this.tty) {
      process.stdin.prependListener("keypress", this.captureRequest);
      process.stdin.on("keypress", this.releaseEmptyInput);
    }
    rl.on("SIGINT", () => this.host.ctrlC());
    rl.on("close", () => {
      if (rl !== this.rl || this.rlClosed) return;
      this.rlClosed = true;
      this.host.shutdown();
    });
    rl.on("line", (line) => this.handleLine(line));
    return rl;
  }

  private removeKeyListeners(): void {
    if (!this.tty) return;
    process.stdin.removeListener("keypress", this.captureRequest);
    process.stdin.removeListener("keypress", this.releaseEmptyInput);
  }

  private handleLine(line: string): void {
    const bound = this.input ? this.input.request : this.shown;
    const wasSecret = this.secretInput();
    if (this.tty && (wasSecret || this.secretDirty)) {
      this.resetReadline();
      if (wasSecret) this.pane.commitRaw("\n");
    }
    this.input = undefined;
    try {
      if (!this.host.stopping && !this.discarding) this.dispatchLine(line, bound);
    } catch (error) {
      this.pane.commit(`${safeText((error as Error).message)}\n`);
    } finally {
      if (!this.host.stopping && !this.discarding) {
        if (this.shown === null) this.flushDeferred();
        this.refresh();
      }
    }
  }

  private dispatchLine(line: string, bound: PendingRequest | null) {
    const { host } = this;
    // A human typed this in the board. Bind the line to the displayed request
    // even if the provider withdrew it while input was in flight.
    if (line.startsWith("/pack-answer ")) {
      const match = /^\/pack-answer (r[0-9]+) (\d+) (.+)$/.exec(line);
      if (!match || !bound || bound.id !== match[1] || bound.seq !== Number(match[2]) || this.shown !== bound)
        throw new Error("The selected request is no longer displayed.");
      const answer: unknown = JSON.parse(match[3]!);
      if (typeof answer !== "string" || !answer.trim()) throw new Error("Invalid board answer");
      if (bound.kind === "question") {
        const question = bound.questions?.[0];
        if (!question || question.secret || bound.questions?.length !== 1)
          throw new Error("Answer this question directly in the terminal.");
        return host.decide(bound.id, bound.seq, { kind: "answer", answers: { [question.id]: answer } }, "pane");
      }
      if (answer !== "allow" && answer !== "deny") throw new Error("Type allow or deny");
      return host.decide(bound.id, bound.seq, { kind: answer === "allow" ? "approve" : "deny" }, "pane");
    }
    const trimmed = line.trim();
    if (bound?.kind === "question" && bound.questions?.length) {
      const visible = host.visibleRequests().some((request) => request.id === bound.id);
      if (this.shown?.id !== bound.id || !visible) throw new Error(`${bound.id} is no longer displayed`);
      if (line === "/decline") return host.decide(bound.id, bound.seq, { kind: "deny" }, "pane");
      this.answers.push(/^\/{2,}decline$/.test(line) ? line.slice(1) : line);
      if (this.answers.length < bound.questions.length) return this.promptQuestion();
      const answers = Object.fromEntries(bound.questions.map(({ id }, index) => [id, this.answers[index]!]));
      return host.decide(bound.id, bound.seq, { kind: "answer", answers }, "pane");
    }
    if (trimmed === "/exit" || (host.exited && !trimmed)) return host.exit(trimmed === "/exit");
    if (bound) {
      const message = trimmed.slice(1).trim();
      if (/^y$/i.test(trimmed)) host.decide(bound.id, bound.seq, { kind: "approve" }, "pane");
      else if (/^s$/i.test(trimmed) && bound.persist?.includes("session")) {
        host.decide(bound.id, bound.seq, { kind: "approve", persist: "session" }, "pane");
      } else if (/^a$/i.test(trimmed) && bound.persist?.includes("always")) {
        host.decide(bound.id, bound.seq, { kind: "approve", persist: "always" }, "pane");
      } else if (/^n(?:\s|$)/i.test(trimmed)) {
        host.decide(bound.id, bound.seq, { kind: "deny", ...(message ? { message } : {}) }, "pane");
      } else {
        const keys = [
          "y",
          ...(bound.persist?.includes("session") ? ["s"] : []),
          ...(bound.persist?.includes("always") ? ["a"] : []),
          "n",
        ];
        const hint = `${keys.slice(0, -1).join(", ")} or ${keys.at(-1)}`;
        this.pane.commit(`Use ${hint} for the displayed request. Ctrl-C interrupts.\n`);
      }
    } else if (host.turnRunning) this.pane.commit("A turn is running. Ctrl-C interrupts.\n");
    else if (/^[yn]$/i.test(trimmed)) this.pane.commit("No request is displayed.\n");
    else if (trimmed) host.submit(line);
  }

  /** Stop drawing: footer and pane writer off, typed input dropped, deferred output flushed. */
  stop(): void {
    this.stopSpinner();
    this.pane.stop();
    this.flush();
    process.stdout.off("resize", this.onResize);
  }

  /** Drop typed input and force out deferred output. */
  flush(): void {
    this.discardInput();
    this.flushDeferred(true);
  }

  /** The provider exited under a live host: say so and wait for Enter. */
  showExit(code: number | null, signal: string | null): void {
    this.stop();
    this.status("error");
    const detail = signal ? ` (signal ${safeText(signal)})` : code === null ? "" : ` (exit ${code})`;
    let prefix = "";
    this.breakLine((text) => {
      prefix = text;
    });
    process.stdout.write(`${prefix}Provider exited${detail}. Press Enter to close.\n`);
  }

  /** Release the terminal for good. Idempotent. */
  close(): void {
    this.stopSpinner();
    this.pane.stop();
    process.stdout.off("resize", this.onResize);
    if (!this.rlClosed) {
      this.rlClosed = true;
      this.rl?.close();
    }
    this.removeKeyListeners();
  }
}
