import { randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface, type Key } from "node:readline";
import { Writable } from "node:stream";
import { z } from "zod";
import { EventLog } from "./eventlog.ts";
import { processInfo, reapGroup, snapshot, socketFor, within, type GroupIdentity } from "./hoststate.ts";
import { renderQuestionPrompt, renderRequest, safeText, statusOsc } from "./render.ts";
import { SocketRequest, type HostSpec, type PendingRequest } from "./protocol.ts";
import { Failure, type Decision, type ProviderSession, type RequestDraft, type SessionEvent, type SessionHooks } from "./session.ts";

export const SHUTDOWN_CODE = "host_shutdown"; // CLI shutdown, also used by older hosts for any origin.
export const PANE_SHUTDOWN_CODE = "host_pane_shutdown";
export const socketIdentityPath = (hostDir: string): string => join(hostDir, "socket-identity");
export function socketIdentity(path: string): string | null {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return entry?.isSocket() ? `${entry.dev}:${entry.ino}:${entry.birthtimeNs}` : null;
}
export const MAX_SOCKET_FRAME = 4 * 1024 * 1024;
export const transportFailure = (message: string): Failure => ({ class: "transport", message, code: null, retryable: true });
export const paneLockDirectory = (stateDir: string, jobId: string): string => join(stateDir, `${jobId}.pane.lock`);
type Source = "cli" | "pane" | "policy" | "provider" | "turn_end" | "stop" | "death";
type Terminal = Extract<SessionEvent, { type: "turn.ended" }>;
type NativeEvent = Extract<SessionEvent, { nativeTurnId: string }>;
type Factory = (spec: HostSpec, hooks: SessionHooks) => ProviderSession;

interface Acceptance {
  turn: number;
  sentAt: number;
}
interface ActiveTurn extends Acceptance {
  nativeId?: string;
  model: string | null;
  early: NativeEvent[];
  streamed: boolean;
  interruptPending: boolean;
}
interface RequestEntry {
  draft: RequestDraft;
  visible: PendingRequest | null;
  turn: number | null;
  dispose: () => void;
  resolve: (decision: Decision) => void;
}

function failureOf(error: unknown, fallback: Failure["class"]): Failure {
  const parsed = Failure.safeParse(error);
  if (parsed.success) return parsed.data;
  return {
    class: fallback,
    message: error instanceof Error ? error.message : String(error),
    code: null,
    retryable: fallback === "transport",
  };
}

function answerMatches(request: PendingRequest, decision: Decision): boolean {
  if (decision.kind === "cancel" || decision.kind === "deny") return true;
  if (request.kind === "elicitation") return false;
  if (decision.kind === "approve") return request.kind !== "question";
  const ids = new Set((request.questions ?? []).map((question) => question.id));
  const keys = Object.keys(decision.answers);
  return request.kind === "question" && keys.length > 0 && keys.every((id) => ids.has(id));
}

export async function runHost(spec: HostSpec, factory: Factory, options: { openTimeoutMs?: number } = {}): Promise<void> {
  const token = readFileSync(join(spec.hostDir, "token"), "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error("invalid host token");
  const startedAt = processInfo(process.pid)?.startedAt;
  if (!startedAt) throw new Error("cannot identify host process");
  const log = new EventLog(spec.hostDir);
  const socketPath = socketFor(spec.hostDir, spec.jobId);
  const commands = new Map<string, Acceptance>();
  const pending = new Set<RequestEntry>();
  const shownRequests = new Map<string, RequestEntry>();
  const resolved = new Map<string, Source>();
  const clients = new Set<Socket>();
  const output = (text: string) => process.stdout.write(text);
  const status = (state: Parameters<typeof statusOsc>[0]) => output(statusOsc(state));

  let open = false;
  let exited = false;
  let openingExit: Extract<SessionEvent, { type: "exited" }> | undefined;
  let providerExitLogged = false;
  let stopping = false;
  let shutdownOrigin: "cli" | "pane" = "pane";
  let shutdownWork: Promise<void> | undefined;
  let nextTurn = 0;
  let nextRequest = 0;
  let active: ActiveTurn | null = null;
  let idleStatus: "idle" | "done" | "error" = "idle";
  let sessionModel: string | null = null;
  let group: GroupIdentity | undefined;
  let shown: PendingRequest | null = null;
  let answers: string[] = [];
  let input: { request: PendingRequest | null; secret: boolean } | undefined;
  let discardInput = false;
  const questions = () => shown?.kind === "question" ? shown.questions : undefined;
  const secretInput = () => input?.secret ?? questions()?.[answers.length]?.secret ?? false;
  // Provider output bypasses this stream. Suppress readline echo and redraws for a secret line.
  const echo = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (!secretInput()) process.stdout.write(chunk);
      callback();
    },
  });
  Object.defineProperty(echo, "columns", { get: () => process.stdout.columns });
  const terminal = process.stdin.isTTY ?? false;
  const rl = createInterface({ input: process.stdin, output: echo, terminal, historySize: 0 });
  // Bind a line being typed to the request visible when typing began.
  process.stdin.prependListener("keypress", captureRequest);
  function captureRequest(_text: string, key: Key): void {
    if (!input && key?.name !== "return" && key?.name !== "enter") input = { request: shown, secret: secretInput() };
  }

  function promptQuestion(): void {
    const list = questions();
    const question = list?.[answers.length];
    if (list && question) output(renderQuestionPrompt(question, answers.length, list.length));
  }

  function updatePane(): void {
    const request = [...shownRequests.values()][0]?.visible ?? null;
    if (shown?.id !== request?.id) {
      shown = request;
      answers = [];
      if (request) {
        if (questions()?.length) {
          output(renderRequest({ ...request, questions: [] }));
          promptQuestion();
        } else {
          output(renderRequest(request));
          output(request.kind === "question" ? "n [reason] to decline\n" : "y to approve / n [reason] to decline\n");
        }
      }
    }
    if (!stopping && !exited) {
      const blocked = [...shownRequests.values()].some((entry) => entry.visible?.blocking);
      status(blocked ? "blocked" : active || !open ? "working" : idleStatus);
    }
  }

  function settle(entry: RequestEntry, decision: Decision, by: Source, withdrawn = false): void {
    if (!pending.delete(entry)) return;
    entry.dispose();
    const request = entry.visible;
    if (request) {
      shownRequests.delete(request.id);
      resolved.set(request.id, by);
      log.append({ type: "request.resolved", id: request.id, outcome: withdrawn ? "withdrawn" : decision.kind, by });
      output(`${request.id} ${withdrawn ? "withdrawn" : decision.kind} (${by})\n`);
    }
    entry.resolve(decision);
    updatePane();
  }

  function reveal(entry: RequestEntry): void {
    const { draft, turn } = entry;
    const request: PendingRequest = { ...draft, turn, id: `r${++nextRequest}`, seq: log.nextSeq };
    log.append({ type: "request.opened", request });
    entry.visible = request;
    if (request.kind === "elicitation") {
      output("Provider elicitation declined by policy.\n");
      settle(entry, { kind: "deny" }, "policy");
    } else {
      shownRequests.set(request.id, entry);
      updatePane();
    }
  }

  function request(draft: RequestDraft, withdrawn: AbortSignal): Promise<Decision> {
    const turn = active;
    if (stopping || exited || withdrawn.aborted || (!turn && draft.nativeTurnId !== null)
      || (turn?.nativeId && draft.nativeTurnId !== null && draft.nativeTurnId !== turn.nativeId)) {
      return Promise.resolve({ kind: "cancel" });
    }
    return new Promise((resolve) => {
      const withdraw = () => settle(entry, { kind: "cancel" }, "provider", true);
      const entry: RequestEntry = {
        draft, turn: turn?.turn ?? null, visible: null, resolve,
        dispose: () => withdrawn.removeEventListener("abort", withdraw),
      };
      pending.add(entry);
      withdrawn.addEventListener("abort", withdraw, { once: true });
      if (draft.nativeTurnId === null || turn?.nativeId || draft.kind === "elicitation") reveal(entry);
    });
  }

  function decide(id: string, seq: number, decision: Decision, by: "pane" | "cli"): PendingRequest {
    const entry = shownRequests.get(id);
    const request = entry?.visible;
    if (!entry || !request) {
      const source = resolved.get(id);
      throw new Error(source ? `${id} already resolved by ${source}` : `unknown request ${id}`);
    }
    if (request.seq !== seq) throw new Error(`sequence mismatch for ${id}`);
    if (!answerMatches(request, decision)) throw new Error(`invalid decision for ${id}`);
    settle(entry, decision, by);
    return request;
  }

  function endTurn(turn: ActiveTurn, ended: Pick<Terminal, "status" | "failure">, by: "turn_end" | "stop" | "death"): void {
    if (active !== turn) return;
    for (const entry of pending) if (entry.turn === turn.turn) settle(entry, { kind: "cancel" }, by);
    let report = null;
    try {
      report = snapshot(spec.hostDir, spec.jobDir, turn.turn, turn.sentAt);
    } catch {
      ended = { status: "failed", failure: transportFailure(`could not snapshot report for turn ${turn.turn}`) };
    }
    log.append({
      type: "turn.ended", turn: turn.turn, status: ended.status, report,
      ...(ended.failure ? { failure: ended.failure } : {}),
      ...(turn.model ? { model: turn.model } : {}),
    });
    output(safeText(`\nTurn ${turn.turn} ${ended.status}${turn.model ? ` · ${turn.model}` : ""}${ended.failure ? ` · ${ended.failure.message}` : ""}\n`));
    active = null;
    idleStatus = ended.status === "completed" ? "done" : "error";
    updatePane();
  }

  function shutdownFailure(): Failure {
    return shutdownOrigin === "cli"
      ? { ...transportFailure("interrupted by CLI shutdown"), code: SHUTDOWN_CODE }
      : { ...transportFailure("interrupted by pane shutdown"), code: PANE_SHUTDOWN_CODE };
  }

  function native(event: NativeEvent): void {
    const turn = active;
    if (!turn) return;
    if (turn.nativeId === undefined) {
      turn.early.push(event);
      return;
    }
    if (event.nativeTurnId !== turn.nativeId) return;
    switch (event.type) {
      case "turn.ended":
        endTurn(turn, stopping && event.status === "interrupted" ? {
          status: "interrupted",
          failure: shutdownFailure(),
        } : event, stopping ? "stop" : "turn_end");
        break;
      case "text.delta":
        turn.streamed = true;
        output(safeText(event.text));
        break;
      case "message":
        log.append(event);
        if (!turn.streamed) output(safeText(event.text) + "\n");
        turn.streamed = false;
        break;
      case "tool":
        log.append(event);
        output(safeText(`\n[${event.status}] ${event.title}\n`));
        break;
      case "model":
        turn.model = event.model;
        sessionModel = event.model;
        log.append(event);
        break;
    }
  }

  function showExit(code: number | null, signal: string | null): void {
    status("error");
    const detail = signal ? ` (signal ${safeText(signal)})` : code === null ? "" : ` (exit ${code})`;
    output(`Provider exited${detail}. Press Enter to close.\n`);
  }

  function logProviderExit(event: Extract<SessionEvent, { type: "exited" }>): void {
    if (providerExitLogged) return;
    log.append({ type: "session.exited", code: event.code, stderrTail: event.stderrTail });
    providerExitLogged = true;
  }

  function emit(event: SessionEvent): void {
    switch (event.type) {
      case "spawned":
        group = { pid: event.pid, pgid: event.pgid, startedAt: event.startedAt };
        log.append({ ...group, type: "provider.spawned" });
        break;
      case "spawn.unverified":
        log.append({ type: "provider.spawn_unverified" });
        break;
      case "exited": {
        if (!open && !stopping && !exited) {
          openingExit = event;
          break;
        }
        if (exited) {
          logProviderExit(event);
          break;
        }
        const normal = !active && event.code === 0 && event.signal === null;
        exited = true;
        const failure = transportFailure("provider process exited");
        if (active) {
          if (stopping) {
            endTurn(active, { status: "interrupted", failure: shutdownFailure() }, "stop");
          } else {
            endTurn(active, { status: "failed", failure }, "death");
          }
        }
        for (const entry of pending) settle(entry, { kind: "cancel" }, stopping ? "stop" : "death");
        logProviderExit(event);
        if (!stopping) {
          if (normal) void shutdown();
          else showExit(event.code, event.signal);
        }
        break;
      }
      case "request.withdrawn":
        for (const entry of pending) {
          if (entry.draft.nativeId === event.nativeId) settle(entry, { kind: "cancel" }, "provider", true);
        }
        break;
      case "notice":
        output(safeText(event.text) + "\n");
        break;
      default:
        native(event);
    }
  }

  let session: ProviderSession | undefined;
  function accept(text: string, commandId: string, by: "cli" | "pane"): Acceptance {
    const previous = commands.get(commandId);
    if (previous) return previous;
    if (stopping || exited || !open || !session) throw new Error("host session is not ready");
    if (active) throw new Error(`turn ${active.turn} is already running`);
    const provider = session;
    const sentAt = Date.now();
    const accepted = { turn: ++nextTurn, sentAt };
    log.append({ type: "turn.accepted", turn: accepted.turn, commandId, by }, new Date(sentAt).toISOString());
    commands.set(commandId, accepted);
    const turn: ActiveTurn = { ...accepted, early: [], model: sessionModel, streamed: false, interruptPending: false };
    active = turn;
    updatePane();
    void Promise.resolve().then(() => {
      if (active !== turn || stopping) return;
      return provider.startTurn(turn.turn, text, commandId);
    }).then((started) => {
      if (active !== turn || !started) return;
      turn.nativeId = started.nativeTurnId;
      log.append({ type: "turn.started", turn: turn.turn, ...started });
      for (const entry of pending) {
        if (entry.turn !== turn.turn || entry.visible) continue;
        if (entry.draft.nativeTurnId === turn.nativeId) reveal(entry);
        else settle(entry, { kind: "cancel" }, "turn_end");
      }
      for (const event of turn.early) native(event);
      turn.early.length = 0;
      if (active === turn && turn.interruptPending && !stopping) ctrlC();
    }).catch((error) => {
      endTurn(turn, { status: "failed", failure: failureOf(error, "provider") }, stopping ? "stop" : "turn_end");
    });
    return accepted;
  }

  function acceptFromPane(text: string): void {
    const lock = paneLockDirectory(spec.stateDir, spec.jobId);
    try {
      mkdirSync(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new Error("The worker pane is busy. Try again if it stays open.");
    }
    try {
      accept(text, randomUUID(), "pane");
    } finally {
      rmdirSync(lock);
    }
  }

  async function interrupt(): Promise<void> {
    if (!active || !session) return;
    const provider = session;
    await within(() => provider.interrupt(), 5000, "provider interrupt timed out");
  }

  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  function shutdown(origin: "cli" | "pane" = "pane"): Promise<void> {
    if (shutdownWork) return shutdownWork;
    stopping = true;
    shutdownOrigin = origin;
    status("working");
    shutdownWork = (async () => {
      await interrupt().catch(() => {});
      for (const entry of pending) settle(entry, { kind: "cancel" }, "stop");
      if (active) endTurn(active, {
        status: "interrupted",
        failure: shutdownFailure(),
      }, "stop");
      const provider = session;
      if (provider) await within(() => provider.close(), 5000, "provider close timed out").catch(() => {});
      if (group && !(await reapGroup(group, 2000, true))) process.exitCode = 1;
      rl.close();
      process.stdin.removeListener("keypress", captureRequest);
      process.stdin.pause();
      for (const client of clients) client.end();
      server.close(finish);
    })();
    return shutdownWork;
  }

  const server = createServer((client) => {
    clients.add(client);
    client.on("close", () => clients.delete(client));
    client.on("error", () => client.destroy());
    client.setTimeout(2000, () => client.destroy());
    let frame = Buffer.alloc(0);
    let handled = false;
    client.on("data", (chunk: Buffer) => {
      if (handled) return;
      frame = Buffer.concat([frame, chunk]);
      const lf = frame.indexOf(10);
      if (lf < 0 && frame.length <= MAX_SOCKET_FRAME) return;
      handled = true;
      const reply = (data: unknown) => client.end(JSON.stringify(data) + "\n");
      try {
        if (lf < 0 || lf > MAX_SOCKET_FRAME || lf + 1 !== frame.length) throw new Error("expected one JSONL frame");
        const op = SocketRequest.parse(JSON.parse(frame.subarray(0, lf).toString("utf8")));
        if (!timingSafeEqual(Buffer.from(op.token, "hex"), Buffer.from(token, "hex"))) throw new Error("invalid host token");
        switch (op.op) {
          case "hello": reply({ ok: true, value: { ready: open && !stopping && !exited } }); break;
          case "send": reply({ ok: true, value: accept(op.text, op.commandId, "cli") }); break;
          case "respond":
            if (!spec.cliDecisions) throw new Error("answer it in the worker pane");
            if (stopping) throw new Error("host is stopping");
            reply({ ok: true, value: decide(op.id, op.seq, op.decision, "cli") });
            break;
          case "interrupt":
            ctrlC();
            reply({ ok: true });
            break;
          case "shutdown":
            reply({ ok: true });
            void shutdown("cli");
            break;
        }
      } catch (error) {
        reply({ ok: false, error: error instanceof z.ZodError ? "invalid host request" : (error as Error).message });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  // The default path is under a private directory. The fallback needs its own mode.
  chmodSync(socketPath, 0o600);
  const identity = socketIdentity(socketPath);
  if (!identity) throw new Error("cannot identify host socket");
  writeFileSync(socketIdentityPath(spec.hostDir), identity, { mode: 0o600, flag: "wx" });
  log.append({
    type: "host.started", pid: process.pid, startedAt,
    ...(socketPath !== join(spec.hostDir, "host.sock") ? { socketPath } : {}),
  });
  const stopSignal = () => { void shutdown(); };
  const ctrlC = () => {
    if (terminal && rl.line) {
      discardInput = true;
      rl.write(undefined, { name: "return" });
      discardInput = false;
    }
    input = undefined;
    if (!active) return;
    if (active.nativeId === undefined) { active.interruptPending = true; return; }
    void interrupt().catch((error: unknown) => output(safeText(String(error)) + "\n"));
  };
  process.on("SIGHUP", stopSignal);
  process.on("SIGTERM", stopSignal);
  process.on("SIGINT", ctrlC);
  rl.on("SIGINT", ctrlC);
  rl.on("close", stopSignal);
  rl.on("line", (line) => {
    const bound = input ? input.request : shown;
    if (terminal && secretInput()) output("\n");
    input = undefined;
    const trimmed = line.trim();
    try {
      if (stopping || discardInput) return;
      if (bound?.kind === "question" && bound.questions?.length) {
        if (shown?.id !== bound.id) throw new Error(`${bound.id} is no longer displayed`);
        if (line === "/decline") {
          decide(bound.id, bound.seq, { kind: "deny" }, "pane");
          return;
        }
        answers.push(/^\/{2,}decline$/.test(line) ? line.slice(1) : line);
        if (answers.length < bound.questions.length) promptQuestion();
        else decide(bound.id, bound.seq, {
          kind: "answer",
          answers: Object.fromEntries(bound.questions.map(({ id }, index) => [id, answers[index]!])),
        }, "pane");
        return;
      }
      if (trimmed === "/exit" || (exited && !trimmed)) { void shutdown(); return; }
      if (bound) {
        if (/^y$/i.test(trimmed)) decide(bound.id, bound.seq, { kind: "approve" }, "pane");
        else if (/^n(?:\s|$)/i.test(trimmed)) {
          const message = trimmed.slice(1).trim();
          decide(bound.id, bound.seq, { kind: "deny", ...(message ? { message } : {}) }, "pane");
        } else output("Use y or n for the displayed request. Ctrl-C interrupts.\n");
        return;
      }
      if (active) { output("A turn is running. Ctrl-C interrupts.\n"); return; }
      if (/^[yn]$/i.test(trimmed)) { output("No request is displayed.\n"); return; }
      if (trimmed) acceptFromPane(line);
    } catch (error) {
      output(safeText((error as Error).message) + "\n");
    }
  });

  status("working");
  void (async () => {
    try {
      const provider = factory(spec, {
        emit,
        request,
        policyDecision: ({ outcome, ...native }) =>
          log.append({ type: "request.resolved", id: `r${++nextRequest}`, outcome, by: "policy", native }),
      });
      session = provider;
      const ready = await within(() => provider.open(), options.openTimeoutMs ?? 60_000, "provider open timed out");
      if (stopping || exited) return;
      if (openingExit) throw transportFailure("provider process exited before it was ready");
      open = true;
      sessionModel = ready.model;
      log.append({ type: "session.ready", ...ready });
      output(safeText(`Ready${ready.model ? ` · ${ready.model}` : ""}\n`));
      updatePane();
    } catch (error) {
      if (stopping || exited) return;
      exited = true;
      const failure = failureOf(error, "transport");
      for (const entry of pending) settle(entry, { kind: "cancel" }, "death");
      log.append({ type: "session.failed", failure });
      if (openingExit) logProviderExit(openingExit);
      output(safeText(failure.message) + "\n");
      if (openingExit) {
        showExit(openingExit.code, openingExit.signal);
        if (session) await within(() => session!.close(), 5000, "provider close timed out").catch(() => {});
        if (group) await reapGroup(group, 2000, true);
      } else {
        status("error");
        void shutdown();
      }
    }
  })();

  try {
    await finished;
  } finally {
    process.off("SIGHUP", stopSignal);
    process.off("SIGTERM", stopSignal);
    process.off("SIGINT", ctrlC);
  }
}
