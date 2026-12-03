// Drive a worker's interactive app in a Rex pane: start it, get past its folder-trust prompt when
// allowed, type a prompt, and wait for the turn that prompt started. Ideas borrowed from
// rex-orchestrator (MIT) and T3 Code's provider rules; no code of theirs is used.
import { homedir } from "node:os";
import { isAbsolute, normalize, relative } from "node:path";
import type { Kind } from "./workers.ts";
import { paneState, safeReplyText, type Rex, type StatusRecord } from "./rex.ts";

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
export const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

export type StartResult =
  | { ok: true; block: string }
  /** `diagnostic`: the original error text for CLI display only, when `detail` is its safe form. Never saved. */
  | { ok: false; block: string | null; status: "blocked" | "exited" | "error"; detail: string; diagnostic?: string }
  /** Startup timed out with the pane still open, or Rex unreachable, and no prompt sent: the launch stays observable. */
  | { ok: false; block: string; status: "launching"; detail: string };

export type TurnResult =
  | { status: "done"; detail: string }
  | { status: "blocked"; detail: string }
  | { status: "error"; detail: string }
  | { status: "exited"; detail: string }
  | { status: "running"; detail: string; unreachable?: true; stopped?: true };

/** Why a wait returned early because its caller aborted it. */
export const STOPPED_WAITING = "stopped waiting: another job needs attention";

/** Resolve with `promise`, or as soon as `signal` aborts, whichever comes first. */
function abortable(promise: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve();
  let onAbort!: () => void;
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

const UNREACHABLE = "Rex is unreachable; worker status could not be confirmed";
const NO_FRESH_STATUS = "the worker reported no status for this turn, so its state could not be confirmed";
const STOPPED_NOT_SENT = "the job was stopped, so the prompt was not sent";

/** Footers that mean an agent's input box is up (claude, codex, agy, grok, muse, pi). */
const READY_RE = /for shortcuts|mode on|accept edits on|bypass permissions on|⏵⏵|⏸|^ *\? for( |$)/m;
const TRUST_QUESTION = /trust this (folder|workspace|directory)|do you trust|trust the (files|contents)|1\.? trust and continue/i;
const TRUST_SELECTED = /(❯|>|›|⟩) ?(1\. ?)?(Yes, I trust this folder|Trust and continue|Yes, continue|Yes, proceed)/;
const TRUST_OPTION = /Yes, I trust this folder|Trust and continue|Yes, continue|Yes, proceed/;
const HOOKS_REVIEW = /hooks? needs? review|review hooks|trust all and continue|continue without trusting/i;
const DIALOG = /Do you want to |Do you trust|\(y\/n\)|Esc to cancel/i;

const squeeze = (s: string) => s.replace(/\s+/g, " ");
const after = (rec: StatusRecord | null, t: number) => !!rec?.updated_at && Date.parse(rec.updated_at) > t;

/**
 * Whether the screen names exactly dir (or its ~ form), not a parent or a longer sibling. Agents in
 * a narrow pane wrap the path themselves, so consecutive lines are joined to rebuild it.
 */
export function namesDir(screen: string, dir: string): boolean {
  const home = homedir();
  const forms = [dir, ...(dir.startsWith(home + "/") ? ["~" + dir.slice(home.length)] : [])];
  const lines = screen.split("\n").map((l) => l.trim());
  const ends = (s: string, f: string) => s === f || s.endsWith(" " + f) || s.endsWith(":" + f);
  for (let i = 0; i < lines.length; i++) {
    let acc = "";
    for (let j = i; j < Math.min(lines.length, i + 10) && lines[j]; j++) {
      acc += lines[j];
      if (forms.some((f) => ends(acc, f))) return true;
    }
  }
  const flat = squeeze(screen) + " ";
  return forms.some((f) => flat.includes(` ${f} `) || flat.startsWith(`${f} `));
}

export interface StartOptions {
  dir: string;
  label: string;
  command: string;
  args: string[];
  kind?: Kind;
  anchor: string;
  split?: "right" | "below";
  trust: boolean;
  timeoutMs?: number;
  /** Called as soon as the pane exists (before startup finishes). */
  opened?: (block: string) => void;
  /** Whether a stop was recorded: a stopped job's trust prompt is never answered. */
  isStopped?: () => boolean;
  /** The critical section shared with stop recording, around the final stop check and each trust key. */
  dispatch?: Dispatch;
}

/** Open the pane and wait until the agent's input box is up. Trust prompts are answered only with trust, and only when they name dir. */
export async function start(rex: Rex, o: StartOptions, clock: Clock = realClock): Promise<StartResult> {
  const dispatch = o.dispatch ?? direct;
  let block: string;
  try {
    block = await rex.open({ dir: o.dir, label: o.label, command: o.command, args: o.args, anchor: o.anchor, ...(o.split ? { split: o.split } : {}) });
  } catch (e) {
    o.opened?.("");
    const detail = safeReplyText(e);
    const diagnostic = e instanceof Error ? e.message : String(e);
    return { ok: false, block: null, status: "error", detail, ...(diagnostic !== detail ? { diagnostic } : {}) };
  }
  o.opened?.(block);
  const deadline = clock.now() + (o.timeoutMs ?? 120_000);
  let readyCount = 0;
  let trustAnsweredAt = 0;
  let movedAt = 0;
  let trustSeenAt = 0;
  let unreachable = false;
  while (clock.now() < deadline) {
    const alive = await rex.alive(block).catch(() => null);
    const state = alive === null ? await paneState(rex, block) : "open";
    if (alive === false || state === "gone") {
      return { ok: false, block, status: "exited", detail: `${o.command} exited during startup` };
    }
    let screen: string;
    try {
      screen = await rex.screen(block);
    } catch {
      // Rex is down or restarting: an outage is not an exit, so keep looking until the deadline.
      unreachable = true;
      readyCount = 0;
      await clock.sleep(Math.min(Math.max(deadline - clock.now(), 0), 1000));
      continue;
    }
    unreachable = state === "unknown";
    const rec = await rex.status(block);
    const tail = screen.split("\n").slice(-40).join("\n");

    if (HOOKS_REVIEW.test(squeeze(tail))) {
      return { ok: false, block, status: "blocked", detail: "the agent is asking you to review its hooks; answer it in the pane" };
    }
    if (TRUST_QUESTION.test(squeeze(tail)) && clock.now() - trustAnsweredAt > 3000) {
      readyCount = 0;
      if (!o.trust) return { ok: false, block, status: "blocked", detail: `the agent asks whether to trust ${o.dir}; answer it in the pane, or launch with --trust` };
      trustSeenAt ||= clock.now();
      if (!namesDir(tail, o.dir)) {
        if (clock.now() - trustSeenAt > 5000) return { ok: false, block, status: "blocked", detail: `a trust prompt that doesn't name ${o.dir}; answer it in the pane` };
      } else if (TRUST_SELECTED.test(squeeze(tail)) || (TRUST_OPTION.test(tail) && clock.now() - movedAt > 2000)) {
        const selected = TRUST_SELECTED.test(squeeze(tail));
        // Checked right before each trust key, inside the section a stop is recorded in: a cancel
        // recorded while the prompt is up wins, and the folder is never trusted.
        const pressed = await dispatch(async () => {
          if (o.isStopped?.()) return false;
          await rex.key(block, selected ? "enter" : "up"); // the trusting option is the first one
          return true;
        });
        if (!pressed) return { ok: false, block, status: "launching", detail: STOPPED_NOT_SENT };
        if (selected) trustAnsweredAt = clock.now();
        else movedAt = clock.now();
      }
      await clock.sleep(500);
      continue;
    }
    const st = rec?.state ?? "";
    // codex reports working from its start until its first turn, so only its footer counts.
    const statusReady = o.kind !== "codex" && (st === "idle" || st === "done");
    const ready = st !== "blocked" && !DIALOG.test(tail) && (statusReady || READY_RE.test(tail));
    readyCount = ready ? readyCount + 1 : 0;
    // Twice in a row: an agent can draw its input box a moment before a dialog.
    if (readyCount >= 2) return { ok: true, block };
    await clock.sleep(500);
  }
  const waited = `not ready after ${Math.round((o.timeoutMs ?? 120_000) / 1000)}s`;
  return {
    ok: false, block, status: "launching",
    detail: unreachable ? `${waited}: ${UNREACHABLE}; the prompt was not sent` : `${waited}; the prompt was not sent; look at the pane`,
  };
}

/**
 * Nothing reached the pane: Rex could not be asked, or a stop was recorded, before the first
 * keystroke. Unlike other send failures, the prompt is provably unsent.
 */
export class PromptNotSent extends Error {
  /** The message for MCP results and saved details: a malformed Rex reply is named, never quoted. */
  readonly safeMessage: string;
  constructor(message: string, safeMessage: string = message) {
    super(message);
    this.safeMessage = safeMessage;
  }
}

/** Unsent because Rex could not be asked: the CLI keeps the original error, saved and MCP text the safe one. */
const unreachableNotSent = (error: unknown): PromptNotSent => {
  const prefix = `${UNREACHABLE}; the prompt was not sent`;
  return new PromptNotSent(`${prefix} (${error instanceof Error ? error.message : String(error)})`, `${prefix} (${safeReplyText(error)})`);
};

/** A stop was recorded while the prompt was being typed, so it was not submitted. */
export class PromptStopped extends Error {}

/** Errors thrown by the submitting Enter itself: Rex may have delivered the key before it failed. */
const enterUncertain = new WeakSet<object>();

/** Whether `error` came from the Enter that submits a prompt, so the prompt may have been delivered. */
export const enterMayHaveLanded = (error: unknown): boolean => typeof error === "object" && error !== null && enterUncertain.has(error);

/**
 * Runs the final stop check and the keystroke that submits or approves, as one critical section
 * shared with the code that records a stop. A stop is then recorded either before the check (and
 * wins) or after the keystroke (and closes the pane), never in between.
 */
export type Dispatch = <T>(work: () => Promise<T>) => Promise<T>;
const direct: Dispatch = (work) => work();

/**
 * Type a prompt and submit it once the input box shows it. Returns when it was submitted (ms).
 * `isStopped` is read right before typing and again right before Enter, so a recorded stop wins.
 */
export async function send(
  rex: Rex, block: string, text: string, kind: Kind | undefined, clock: Clock = realClock, isStopped?: () => boolean,
  dispatch: Dispatch = direct,
): Promise<number> {
  const flat = text.replace(/[\r\n\t]+/g, " ").trim();
  if (!flat) throw new Error("empty prompt");
  // Most agents run a prompt that starts with "!" as a shell command, without asking.
  if (flat.startsWith("!")) throw new Error("refusing a prompt that starts with '!': the agent would run it as a shell command; reword it");
  // Claude's session survey takes a leading digit as a rating.
  if (kind === "claude" && /^\d/.test(flat)) throw new Error("refusing a prompt that starts with a digit (claude would take it as a survey rating); reword it");
  const alive = await rex.alive(block).catch(() => null);
  if (alive === false) throw new Error("the worker has exited");
  if (alive === null) throw new PromptNotSent(`${UNREACHABLE}; could not confirm that the worker is running, so the prompt was not sent`);
  let rec: StatusRecord | null;
  try {
    rec = await rex.status(block);
  } catch (error) {
    throw unreachableNotSent(error);
  }
  // codex reports working from its start until its first turn ends: only its working line means busy.
  let busy = rec?.state === "blocked";
  if (!busy && rec?.state === "working") {
    if (kind !== "codex") busy = true;
    else {
      let screen: string;
      try {
        screen = await rex.screen(block);
      } catch (error) {
        // Nothing has been typed yet, so a failed look is an unsent prompt, not a failed one.
        throw unreachableNotSent(error);
      }
      busy = /esc to interrupt/i.test(screen);
    }
  }
  if (busy) throw new Error(`the worker is ${rec?.state}; pane workers can't take input during a turn. Wait for it to end, then send again`);

  if (isStopped?.()) throw new PromptNotSent(STOPPED_NOT_SENT);
  await rex.type(block, flat);
  const probe = squeeze(flat).slice(-20);
  for (let i = 0; i < 8; i++) {
    await clock.sleep(400);
    const screen = squeeze(await rex.screen(block));
    // codex shows a long paste as a placeholder.
    if (screen.includes(probe) || /\[Pasted (Content|text)/.test(screen)) {
      // Checked right before Enter, inside the section a stop is recorded in: a cancel recorded while typing wins.
      return await dispatch(async () => {
        if (isStopped?.()) throw new PromptStopped("the job was stopped while its prompt was typed, so it was not submitted");
        const at = clock.now();
        try {
          await rex.key(block, "enter");
        } catch (error) {
          // Rex may have delivered the key before the failure: the prompt's delivery is unknown.
          if (typeof error === "object" && error !== null) enterUncertain.add(error);
          throw error;
        }
        return at;
      });
    }
  }
  throw new Error("the prompt was typed but the input box doesn't show it, so it was not submitted; look at the pane");
}

export interface WaitOptions {
  /** When the prompt was submitted: only status reported after this counts (never an earlier turn's). */
  since: number;
  timeoutMs: number;
  /** Approve the agent's own file writes inside this folder (claude and agy ask per write). */
  approveIn?: string;
  /** Whether the turn's expected output exists, for agents that go idle without a done. */
  finished?: () => boolean;
  /** Told about each write rex-pack approved. */
  onApproved?: (path: string) => void;
  /** Whether a stop was recorded: a stopped job's prompts are never approved. */
  isStopped?: () => boolean;
  /** The critical section shared with stop recording, around the final stop check and the approving key. */
  dispatch?: Dispatch;
  /**
   * Write prompts already answered for this job, kept across waits (and processes): each prompt is
   * answered at most once, even when two waits see it or Rex shows it again after a reconnect.
   */
  handled?: HandledApprovals;
  /** Return at once, without a fresh verdict, when this aborts (a sibling job needs attention). */
  signal?: AbortSignal;
}

/**
 * A durable record of answered write prompts, keyed by the prompt's status time and text. A prompt is
 * reserved before its Enter and marked sent once Rex took the key; a reservation alone means delivery
 * is uncertain, so the prompt is neither answered again nor treated as answered.
 */
export interface HandledApprovals {
  state(key: string): "none" | "reserved" | "sent";
  reserve(key: string): void;
  markSent(key: string): void;
}

/** Wait for the turn started at `since` to end, follow Rex events, and wake on each change. */
export async function waitTurn(rex: Rex, block: string, o: WaitOptions, clock: Clock = realClock): Promise<TurnResult> {
  const deadline = clock.now() + o.timeoutMs;
  let sawWorking = false;
  let approved = "";
  const stopped = (): TurnResult | null =>
    o.signal?.aborted ? { status: "running", detail: STOPPED_WAITING, stopped: true } : null;
  const pauseFor = (ms: number) => abortable(clock.sleep(ms), o.signal);
  while (true) {
    const early = stopped();
    if (early) return early;
    const state = await paneState(rex, block);
    let alive: boolean | null = null;
    let rec: StatusRecord | null = null;
    // A transient Rex failure proves nothing about the worker, so each query fails on its own.
    try {
      alive = await rex.alive(block);
    } catch {}
    if (state === "open") {
      try {
        rec = await rex.status(block);
      } catch {}
    }
    if (state === "gone" || alive === false) return { status: "exited", detail: "the worker's process exited" };
    // Inspect answered but neither the process nor the status query did: a partial outage gives
    // no fresh turn evidence, so treat it like an unreachable Rex.
    if (state === "unknown" || (alive === null && rec === null)) {
      // Rex could not answer: retry with a bounded backoff, and never report an exit we didn't see.
      const left = deadline - clock.now();
      if (left <= 0) return { status: "running", detail: UNREACHABLE, unreachable: true };
      await pauseFor(Math.min(left, 1000));
      continue;
    }
    if (after(rec, o.since)) {
      const msg = rec?.msg ?? "";
      switch (rec?.state) {
        case "working":
          sawWorking = true;
          break;
        case "done":
          return { status: "done", detail: msg || "done" };
        case "idle":
          // agy and codex report idle while a prompt sits in the input box; count it only after work.
          if (sawWorking || o.finished?.()) return { status: "done", detail: "idle" };
          break;
        case "error":
          return { status: "error", detail: msg || "the worker reported an error" };
        case "blocked": {
          const question = `${rec.kind ?? "blocked"}: ${msg}`.trim();
          if (o.approveIn && rec.updated_at) {
            const seen = rec.updated_at === approved ? "sent" : approvalState(o.handled, rec);
            // A prompt this job already answered (here or in another wait) is not a question for the user.
            if (seen === "sent") {
              approved = rec.updated_at;
              break;
            }
            // An Enter was attempted: recheck under the dispatch lock so an in-flight send can finish
            // before we tell the user to check the pane.
            if (seen === "reserved") {
              const confirmed = await (o.dispatch ?? direct)(async () => approvalState(o.handled, rec));
              if (confirmed === "sent") {
                approved = rec.updated_at;
                break;
              }
              return { status: "blocked", detail: `${question}${UNCONFIRMED}` };
            }
          }
          const answer = o.approveIn && !o.isStopped?.()
            ? await approveWrite(rex, block, rec, o.approveIn, o.isStopped, o.dispatch, o.handled).catch(() => null) : null;
          if (answer === UNCERTAIN) return { status: "blocked", detail: `${question}${UNCONFIRMED}` };
          // The record changed or could not be read while answering: read it again, nothing was answered.
          if (answer === RECHECK) {
            if (clock.now() >= deadline) return { status: "running", detail: NO_FRESH_STATUS, unreachable: true };
            await pauseFor(250);
            continue;
          }
          if (answer) {
            approved = rec.updated_at ?? "";
            if (answer !== HANDLED) o.onApproved?.(answer);
            break;
          }
          return { status: "blocked", detail: question };
        }
      }
    }
    const left = deadline - clock.now();
    if (left <= 0) {
      // Without a fresh status for this turn (none, or the query failed), the wait learned nothing,
      // so it must not replace what the job already recorded, such as a pending approval.
      if (!after(rec, o.since)) return { status: "running", detail: NO_FRESH_STATUS, unreachable: true };
      return { status: "running", detail: `still ${rec?.state ?? "working"}` };
    }
    await abortable(rex.changed(block, Math.min(left, 3000)), o.signal);
  }
}

/** The file a write/edit approval prompt is about, for the agents whose prompts we know. */
export function writePath(app: string, msg: string): string | null {
  const m =
    app === "claude-code"
      ? /^approve (?:Write|Edit|Update|Create|MultiEdit): (\/.+)$/.exec(msg)
      : app === "antigravity"
        ? /^Approve (?:WriteFile|EditFile): Write: (\/.+)$/.exec(msg)
        : null;
  return m?.[1] && !m[1].endsWith("…") ? m[1] : null;
}

/** Identifies one write prompt: Rex gives each new prompt a new status time. */
export const approvalKey = (rec: StatusRecord): string => `${rec.updated_at ?? ""} ${rec.msg ?? ""}`;

/** An unreadable record answers nothing here; approveWrite checks it again and leaves the prompt alone. */
const approvalState = (handled: HandledApprovals | undefined, rec: StatusRecord) => {
  try {
    return handled?.state(approvalKey(rec)) ?? "none";
  } catch {
    return "none";
  }
};

const UNCONFIRMED =
  " (rex-pack pressed Enter to approve this write but could not confirm Rex delivered it; check the pane and answer the prompt there if it is still asking)";

/** Another wait already answered this prompt: it is not the user's question. */
const HANDLED = Symbol("handled");
/** The prompt changed, or its record could not be read, before Enter: nothing was answered, read it again. */
const RECHECK = Symbol("recheck");
/** An Enter for this prompt was reserved but its delivery is unconfirmed: leave it to the user. */
const UNCERTAIN = Symbol("uncertain");

const sameRecord = (a: StatusRecord | null, b: StatusRecord) =>
  !!a && a.state === "blocked" && a.kind === b.kind && a.updated_at === b.updated_at && a.msg === b.msg;

const SELECTED_OPTION = /(❯|>|›) ?\d+\./;
const SELECTED_YES = /(❯|>|›) ?1\. ?Yes\b/;
const WRITE_ASK = /\b(?:write|edit|create|overwrite|update|save)\b/i;
const NON_APPROVAL_ASK = /\b(?:cancel|abort|discard|undo|delete|remove|reject|skip|revert|keep)\b/i;
const BORDER_LINE = /^[─━═\-╭╮╰╯┌┐└┘├┤┬┴┼]+$/;
const OPTION_LINE = /^(?:[❯>›]\s*)?\d+\.\s/;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Complete filename match: rejects suffix matches like result.md.bak when expecting result.md. */
const namesExactFile = (text: string, name: string) =>
  new RegExp(`(?:^|[\\s/"'\`([:])(${escapeRe(name)})(?=$|[\\s"'\\x60)\\]?!,:;])`).test(text);

/**
 * The active dialog for path is on screen with its 1. Yes selected: the last selected option on
 * screen is 1. Yes (not a later selected No), and the question directly above it (joining wrapped
 * lines in the same dialog) asks to write/edit/create/overwrite that exact file.
 */
export const showsYes = (screen: string, path: string) => {
  const name = path.split("/").pop()!;
  const lines = screen.split("\n").slice(-30).map((l) => l.replace(/^[\s│|]+|[\s│|]+$/g, ""));
  let selected = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (SELECTED_OPTION.test(lines[i]!)) {
      selected = i;
      break;
    }
  }
  if (selected < 0 || !SELECTED_YES.test(lines[selected]!)) return false;
  let qEnd = -1;
  for (let i = selected - 1; i >= 0 && i >= selected - 8; i--) {
    const line = lines[i]!;
    if (line.endsWith("?")) {
      qEnd = i;
      break;
    }
  }
  if (qEnd < 0) return false;
  const parts: string[] = [lines[qEnd]!];
  for (let i = qEnd - 1; i >= 0 && i >= qEnd - 4; i--) {
    const line = lines[i]!;
    if (!line || BORDER_LINE.test(line) || OPTION_LINE.test(line) || line.endsWith("?")) break;
    parts.unshift(line);
  }
  const question = parts.join(" ");
  return namesExactFile(question, name) && WRITE_ASK.test(question) && !NON_APPROVAL_ASK.test(question);
};

/**
 * Answer Yes once to a prompt to write a plain file inside dir. Returns the path approved, HANDLED
 * when another wait already answered this prompt, RECHECK when its record changed or could not be read,
 * UNCERTAIN when an earlier Enter for it was never confirmed, and null for anything left to the user.
 */
async function approveWrite(
  rex: Rex, block: string, rec: StatusRecord, dir: string, isStopped?: () => boolean, dispatch: Dispatch = direct,
  handled?: HandledApprovals,
): Promise<string | typeof HANDLED | typeof RECHECK | typeof UNCERTAIN | null> {
  if (rec.kind !== "permission") return null;
  const path = writePath(rec.effective_app ?? rec.app ?? "", rec.msg ?? "");
  if (!path || !isAbsolute(path)) return null;
  const rel = relative(dir, normalize(path));
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.split("/").some((p) => p.startsWith("."))) return null;
  // The prompt can draw a moment after its record: look for its selected Yes for up to 2s.
  for (let i = 0; i < 8; i++) {
    if (showsYes(await rex.screen(block), path)) {
      // Everything is checked again right before Yes, inside the section a stop is recorded in and
      // other waits answer in: a cancel recorded meanwhile wins, a prompt another wait answered is
      // left alone, and so is whatever question replaced it.
      return await dispatch(async () => {
        if (isStopped?.()) return null;
        const key = approvalKey(rec);
        const seen = handled?.state(key) ?? "none";
        if (seen === "sent") return HANDLED;
        if (seen === "reserved") return UNCERTAIN;
        // Replaced (by another wait's answer, or the agent), or unreadable: the next pass reads it again.
        if (!sameRecord(await rex.status(block), rec)) return RECHECK;
        if (!showsYes(await rex.screen(block), path)) return null;
        // The dialog may have changed while the screen was captured: the record must still be this prompt.
        if (!sameRecord(await rex.status(block), rec)) return RECHECK;
        handled?.reserve(key);
        try {
          await rex.key(block, "enter");
        } catch {
          // The key may or may not have reached the pane: keep the reservation so no wait presses again.
          return UNCERTAIN;
        }
        try {
          handled?.markSent(key);
        } catch {}
        return path;
      });
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

/** Close the pane; "unconfirmed" unless Rex says it is gone afterwards (an unreachable Rex proves nothing). */
export async function closePane(rex: Rex, block: string, clock: Clock = realClock): Promise<"closed" | "unconfirmed"> {
  await rex.close(block).catch(() => {});
  for (let i = 0; i < 10; i++) {
    if ((await paneState(rex, block)) === "gone") return "closed";
    await clock.sleep(200);
  }
  return "unconfirmed";
}
