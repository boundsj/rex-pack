// Drive an agent's interactive app in a Rex pane. Ideas borrowed from rex-orchestrator (MIT).
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative } from "node:path";
import type { Clock } from "../lifecycle.ts";
import { type OpenPane, paneState, type Rex, type StatusRecord, safeReplyText } from "../rex.ts";
import type { Kind } from "../workers.ts";
import type { PaneActivityProbe } from "./pane-activity.ts";

export const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** `diagnostic` is the raw error for CLI display only, when `detail` is its safe form; never saved. */
type StartResult =
  | { ok: true; block: string }
  | { ok: false; block: string | null; status: "blocked" | "exited" | "error"; detail: string; diagnostic?: string }
  | { ok: false; block: string; status: "launching"; detail: string };
type TurnResult =
  | { status: "done" | "blocked" | "error" | "exited"; detail: string }
  | { status: "running"; detail: string; unreachable?: true; stopped?: true }
  | { status: "running"; detail: string; stalled: true; lastActivityAt: string; quietMs: number };
/** The critical section shared with stop recording, around the final stop check and each submitting key. */
export type Dispatch = <T>(work: () => Promise<T>) => Promise<T>;
const direct: Dispatch = (work) => work();
type Guard = { isStopped?: (() => boolean) | undefined; dispatch?: Dispatch };
type PaneSpec = Pick<OpenPane, "dir" | "label" | "command" | "args" | "anchor" | "split">;
type StartOptions = PaneSpec & Guard & { kind?: Kind; trust: boolean; timeoutMs?: number; opened?(b: string): void };
const STOPPED_WAITING = "stopped waiting: another job needs attention";
const UNREACHABLE = "Rex is unreachable; worker status could not be confirmed";
const NO_FRESH_STATUS = "the worker reported no status for this turn, so its state could not be confirmed";
const STOPPED_NOT_SENT = "the job was stopped, so the prompt was not sent";
const UNCONFIRMED =
  " (rex-pack pressed Enter to approve this write but could not confirm Rex delivered it; check the pane and answer the prompt there if it is still asking)";
const READY_RE = /for shortcuts|mode on|accept edits on|bypass permissions on|⏵⏵|⏸|^ *\? for( |$)/m;
const TRUST_QUESTION =
  /trust this (folder|workspace|directory)|do you trust|trust the (files|contents)|1\.? trust and continue/i;
const TRUST_OPTION = /Yes, I trust this folder|Trust and continue|Yes, continue|Yes, proceed/;
const TRUST_SELECTED = new RegExp(`(❯|>|›|⟩) ?(1\\. ?)?(${TRUST_OPTION.source})`);
const HOOKS_REVIEW = /hooks? needs? review|review hooks|trust all and continue|continue without trusting/i;
const DIALOG = /Do you want to |Do you trust|\(y\/n\)|Esc to cancel/i;
const squeeze = (s: string) => s.replace(/\s+/g, " ");
const after = (rec: StatusRecord | null, t: number) => !!rec?.updated_at && Date.parse(rec.updated_at) > t;
type Failed = "blocked" | "exited";
const fail = (block: string, status: Failed, detail: string): StartResult => ({ ok: false, block, status, detail });
// SAFETY: the final stop check and the keystroke run in the section a stop is recorded in, so a stop wins.
const guarded = <T>(g: Guard, stopped: T, press: () => Promise<T>) =>
  (g.dispatch ?? direct)(async () => (g.isStopped?.() ? stopped : press()));

function abortable(promise: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal || signal.aborted) return signal ? Promise.resolve() : promise;
  const { promise: aborted, resolve } = Promise.withResolvers<void>();
  const onAbort = resolve as () => void;
  signal.addEventListener("abort", onAbort, { once: true });
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

function namesDir(screen: string, dir: string): boolean {
  const home = homedir();
  const forms = dir.startsWith(`${home}/`) ? [dir, `~${dir.slice(home.length)}`] : [dir];
  const lines = screen.split("\n").map((l) => l.trim());
  const ends = (s: string) => forms.some((f) => s === f || s.endsWith(` ${f}`) || s.endsWith(`:${f}`));
  const runs = lines.map((_, i) => lines.slice(i, i + 10)).map((w) => (w.includes("") ? w.slice(0, w.indexOf("")) : w));
  if (runs.some((w) => w.some((_, k) => ends(w.slice(0, k + 1).join(""))))) return true;
  const flat = `${squeeze(screen)} `;
  return forms.some((f) => flat.includes(` ${f} `) || flat.startsWith(`${f} `));
}

export async function start(rex: Rex, o: StartOptions, clock = realClock): Promise<StartResult> {
  let block: string;
  try {
    const { dir, label, command, args, anchor, split } = o;
    block = await rex.open({ dir, label, command, args, anchor, ...(split ? { split } : {}) });
  } catch (e) {
    o.opened?.("");
    const [detail, diagnostic] = [safeReplyText(e), e instanceof Error ? e.message : String(e)];
    return { ok: false, block: null, status: "error", detail, ...(diagnostic !== detail ? { diagnostic } : {}) };
  }
  o.opened?.(block);
  const timeoutMs = o.timeoutMs ?? 120_000;
  const deadline = clock.now() + timeoutMs;
  let [readyCount, answeredAt, movedAt, seenAt, unreachable] = [0, 0, 0, 0, false];
  while (clock.now() < deadline) {
    const alive = await rex.alive(block).catch(() => null);
    const state = alive === null ? await paneState(rex, block) : "open";
    if (alive === false || state === "gone") return fail(block, "exited", `${o.command} exited during startup`);
    const screen = await rex.screen(block).catch(() => null);
    unreachable = screen === null || state === "unknown";
    if (screen === null) {
      readyCount = 0;
      await clock.sleep(Math.min(Math.max(deadline - clock.now(), 0), 1000));
      continue;
    }
    const rec = await rex.status(block);
    const tail = screen.split("\n").slice(-40).join("\n");
    const askUser = (what: string, more = "") => fail(block, "blocked", `${what}; answer it in the pane${more}`);
    if (HOOKS_REVIEW.test(squeeze(tail))) return askUser("the agent is asking you to review its hooks");
    if (TRUST_QUESTION.test(squeeze(tail)) && clock.now() - answeredAt > 3000) {
      readyCount = 0;
      if (!o.trust) return askUser(`the agent asks whether to trust ${o.dir}`, ", or launch with --trust");
      seenAt ||= clock.now();
      const selected = TRUST_SELECTED.test(squeeze(tail));
      if (!namesDir(tail, o.dir)) {
        if (clock.now() - seenAt > 5000) return askUser(`a trust prompt that doesn't name ${o.dir}`);
      } else if (selected || (TRUST_OPTION.test(tail) && clock.now() - movedAt > 2000)) {
        const pressed = await guarded(o, false, () => rex.key(block, selected ? "enter" : "up").then(() => true));
        if (!pressed) return { ok: false, block, status: "launching", detail: STOPPED_NOT_SENT };
        if (selected) answeredAt = clock.now();
        else movedAt = clock.now();
      }
      await clock.sleep(500);
      continue;
    }
    const st = rec?.state ?? "";
    // codex reports working until its first turn, so only its footer counts; ready twice rules out a dialog.
    const statusReady = o.kind !== "codex" && (st === "idle" || st === "done");
    const ready = st !== "blocked" && !DIALOG.test(tail) && (statusReady || READY_RE.test(tail));
    readyCount = ready ? readyCount + 1 : 0;
    if (readyCount >= 2) return { ok: true, block };
    await clock.sleep(500);
  }
  const waited = `not ready after ${Math.round(timeoutMs / 1000)}s`;
  const why = unreachable ? `: ${UNREACHABLE}; the prompt was not sent` : "; the prompt was not sent; look at the pane";
  return { ok: false, block, status: "launching", detail: `${waited}${why}` };
}

/** Provably unsent: Rex could not be asked, or a stop was recorded, before the first keystroke. */
export class PromptNotSent extends Error {
  /** For MCP results and saved details: a malformed Rex reply is named, never quoted. */
  safeMessage = this.message;
}
export class PromptStopped extends Error {}
const unsent = (e: unknown): never => {
  const why = (s: string) => `${UNREACHABLE}; the prompt was not sent (${s})`;
  throw Object.assign(new PromptNotSent(why(e instanceof Error ? e.message : String(e))), {
    safeMessage: why(safeReplyText(e)),
  });
};
const enterUncertain = new WeakSet<object>();
/** Whether `error` came from the submitting Enter itself, so the prompt may have been delivered. */
export const enterMayHaveLanded = (error: unknown) => typeof error === "object" && !!error && enterUncertain.has(error);

const dialogLine = (line: string) => line.replace(/^[\s│|]+|[\s│|]+$/g, "");
const DIALOG_HINT =
  /^(?:Press )?(?:Enter to (?:confirm|continue|select)|(?:Enter to confirm or )?Esc to (?:cancel|go back|exit|quit|dismiss))$/i;

async function checkInput(rex: Rex, block: string, kind: Kind | undefined): Promise<void> {
  const screen = await rex.screen(block, { area: "active", timeoutMs: PROBE_MS }).catch(() => null);
  if (!screen?.trim()) throw new PromptNotSent("could not read the active screen, so the prompt was not sent");
  // A ready prompt separates transcript text from a live dialog. Wrapped choices and footers do not.
  for (const raw of screen.trimEnd().split("\n").slice(-12).reverse()) {
    const line = dialogLine(raw);
    if (!line || BORDER_LINE.test(line)) continue;
    const selected = /^[❯>›⟩]\s*\d+\./.test(line) || TRUST_SELECTED.test(line);
    const hint = line.split(/[·•|,]/).some((part) => DIALOG_HINT.test(part.trim()));
    if (selected || HOOKS_REVIEW.test(line) || /\(y\/n\)\s*[?:]?$/i.test(line) || hint) {
      throw new PromptNotSent("the worker is showing a dialog, so the prompt was not sent");
    }
    if (/^[❯>›⟩]$/.test(line) || READY_RE.test(line)) break;
    const continuation = /^(?:\s*[│|])?\s{2,}/.test(raw) || /^No, (exit|quit)$/i.test(line);
    if (!OPTION_LINE.test(line) && !continuation) break;
  }
  const rec = await rex.status(block, { strict: true, timeoutMs: PROBE_MS }).catch(unsent);
  const busy = rec?.state === "working" && (kind !== "codex" || /esc to interrupt/i.test(screen));
  if (busy || rec?.state === "blocked")
    throw new PromptNotSent("worker is no longer ready, so the prompt was not sent");
}

async function submit(
  guard: Guard,
  clock: Clock,
  press: () => Promise<void>,
  check?: () => Promise<void>,
): Promise<number | null> {
  return guarded(guard, null, async () => {
    if (check) await check();
    const at = clock.now();
    try {
      await press();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      enterUncertain.add(failure);
      throw failure;
    }
    return at;
  });
}

export async function send(
  rex: Rex,
  block: string,
  text: string,
  kind: Kind | undefined,
  clock: Clock = realClock,
  isStopped?: () => boolean,
  dispatch: Dispatch = direct,
): Promise<number> {
  const flat = text.replace(/[\r\n\t]+/g, " ").trim();
  const refuse = (why: string) => new Error(`refusing a prompt that starts with ${why}; reword it`);
  if (!flat) throw new Error("empty prompt");
  if (flat.startsWith("!")) throw refuse("'!': the agent would run it as a shell command");
  if (kind === "claude" && /^\d/.test(flat)) throw refuse("a digit (claude would take it as a survey rating)");
  const atomic = await rex.prepareSubmit?.(block, flat);
  const alive = await rex.alive(block).catch(() => null);
  if (alive === false) throw new Error("the worker has exited");
  const unconfirmed = `${UNREACHABLE}; could not confirm that the worker is running, so the prompt was not sent`;
  if (alive === null) throw new PromptNotSent(unconfirmed);
  const rec = await rex.status(block).catch(unsent);
  // codex reports working from its start until its first turn ends: only its working line means busy.
  const busy =
    rec?.state === "working" && (kind !== "codex" || /esc to interrupt/i.test(await rex.screen(block).catch(unsent)));
  const during = "pane workers can't take input during a turn. Wait for it to end, then send again";
  if (busy || rec?.state === "blocked") throw new Error(`the worker is ${rec?.state}; ${during}`);
  if (isStopped?.()) throw new PromptNotSent(STOPPED_NOT_SENT);
  const guard = { isStopped, dispatch };
  if (atomic) {
    const at = await submit(guard, clock, atomic, () => checkInput(rex, block, kind));
    if (at === null) throw new PromptNotSent(STOPPED_NOT_SENT);
    return at;
  }
  await rex.type(block, flat);
  const probe = squeeze(flat).slice(-20);
  for (let i = 0; i < 8; i++) {
    await clock.sleep(400);
    const screen = squeeze(await rex.screen(block));
    if (!screen.includes(probe) && !/\[Pasted (Content|text)/.test(screen)) continue;
    const at = await submit(guard, clock, () => rex.key(block, "enter"));
    if (at === null) throw new PromptStopped("the job was stopped while its prompt was typed, so it was not submitted");
    return at;
  }
  throw new Error("the prompt was typed but the input box doesn't show it, so it was not submitted; look at the pane");
}

/** `since`: only status reported after it counts. `approveIn`: approve the agent's plain-file writes there. */
type WaitOptions = Guard &
  Hooks &
  Activity & { since: number; timeoutMs: number; approveIn?: string; signal?: AbortSignal };
/** `stallAfterMs`: return stalled once an open, live pane's screen has not meaningfully changed for that long. */
// `rebaseline`: the turn was blocked when this wait began, so its first running probe restarts the quiet clock.
type Activity = {
  stallAfterMs?: number;
  rebaseline?: boolean;
  probeActivity?: (o: Capture) => Promise<PaneActivityProbe>;
};
type Capture = { timeoutMs: number; signal?: AbortSignal; rebaseline?: boolean };
const PROBE_MS = 1500;
const quietFor = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`);
const stalledResult = (p: { lastActivityAt: string; quietMs: number }) => ({
  status: "running" as const,
  detail: `no meaningful screen activity for ${quietFor(p.quietMs)} (last activity at ${p.lastActivityAt}); the worker is still running and was not cancelled`,
  stalled: true as const,
  lastActivityAt: p.lastActivityAt,
  quietMs: p.quietMs,
});
type Hooks = { finished?: () => boolean; onApproved?: (path: string) => void; handled?: HandledApprovals };
// SAFETY: per-job log of answered write prompts, one fsynced "reserved <key>" line before the Enter and
// "sent <key>" once Rex took it. Any entry means never press again; "reserved" alone is reported.
type Seen = "none" | "reserved" | "sent";
type HandledApprovals = { state(key: string): Seen; reserve(key: string): void; markSent(key: string): void };

export function handledApprovals(jobDir: string): HandledApprovals {
  const file = join(jobDir, "approved-prompts.log");
  const line = (tag: string, key: string) => `${tag} ${key.replace(/[\r\n]+/g, " ")}`;
  const append = (tag: string, key: string) => appendFileSync(file, `${line(tag, key)}\n`, { flush: true });
  const read = () => (existsSync(file) ? readFileSync(file, "utf8").split("\n") : []);
  return {
    state: (key) => (["sent", "reserved"] as const).find((tag) => read().includes(line(tag, key))) ?? "none",
    reserve: (key) => append("reserved", key),
    markSent: (key) => append("sent", key),
  };
}

export async function waitTurn(rex: Rex, block: string, o: WaitOptions, clock: Clock = realClock): Promise<TurnResult> {
  const deadline = clock.now() + o.timeoutMs;
  const pause = (ms: number) => abortable(clock.sleep(ms), o.signal);
  const noFresh = { status: "running", detail: NO_FRESH_STATUS, unreachable: true } as const;
  let [sawWorking, approved] = [false, ""];
  const stallMs = o.stallAfterMs;
  const every = stallMs === undefined ? 2000 : Math.min(2000, Math.max(100, Math.floor(stallMs / 3)));
  let [nextProbe, stallDue] = [clock.now(), Number.POSITIVE_INFINITY];
  // Time spent waiting on a human answer is not worker quiet time.
  let rebaseline = o.rebaseline === true;
  while (true) {
    if (o.signal?.aborted) return { status: "running", detail: STOPPED_WAITING, stopped: true };
    const state = await paneState(rex, block);
    const alive = await rex.alive(block).catch(() => null);
    const rec = state === "open" ? await rex.status(block).catch(() => null) : null;
    if (state === "gone" || alive === false) return { status: "exited", detail: "the worker's process exited" };
    // Inspect answered but neither query did: a partial outage, so no fresh turn evidence (rec is null).
    const outage = state === "unknown" || (alive === null && rec === null);
    const fresh = rec !== null && after(rec, o.since);
    const [st, msg] = fresh ? [rec.state, rec.msg ?? ""] : [undefined, ""];
    sawWorking ||= st === "working";
    if (st === "done") return { status: "done", detail: msg || "done" };
    // agy and codex report idle while a prompt sits in the input box; count it only after work.
    if (st === "idle" && (sawWorking || o.finished?.())) return { status: "done", detail: "idle" };
    if (st === "error") return { status: "error", detail: msg || "the worker reported an error" };
    if (fresh && st === "blocked") {
      const question = `${rec.kind ?? "blocked"}: ${msg}`.trim();
      const answer = o.approveIn ? await approveWrite(rex, block, rec, o, approved, clock).catch(() => null) : null;
      if (answer === UNCERTAIN) return { status: "blocked", detail: `${question}${UNCONFIRMED}` };
      if (!answer) return { status: "blocked", detail: question };
      if (answer === RECHECK && clock.now() >= deadline) return noFresh;
      if (answer === RECHECK) {
        await pause(250);
        continue;
      }
      approved = rec.updated_at ?? "";
      // Rebaseline only on a fresh approval; a prompt that stays blocked after it is worker quiet time.
      if (answer !== HANDLED) {
        rebaseline = true;
        o.onApproved?.(answer);
      }
    }
    const now = clock.now();
    if (o.probeActivity && !outage && state === "open" && alive === true && (now >= nextProbe || now >= stallDue)) {
      nextProbe = now + every;
      const bound = {
        timeoutMs: Math.max(1, Math.min(PROBE_MS, deadline - now)),
        ...(o.signal ? { signal: o.signal } : {}),
        ...(rebaseline ? { rebaseline } : {}),
      };
      const probe = await o.probeActivity(bound).catch(() => null);
      if (probe?.ok) rebaseline = false;
      const ready = probe?.ok === true && probe.baselineReady;
      stallDue = ready && stallMs !== undefined ? clock.now() + stallMs - probe.quietMs : Number.POSITIVE_INFINITY;
      if (ready && stallMs !== undefined && probe.quietMs >= stallMs && !o.signal?.aborted) return stalledResult(probe);
    }
    const left = deadline - clock.now();
    if (left <= 0 && outage) return { status: "running", detail: UNREACHABLE, unreachable: true };
    if (left <= 0) return fresh ? { status: "running", detail: `still ${st ?? "working"}` } : noFresh;
    const wake = stallMs === undefined ? 3000 : Math.max(50, Math.min(nextProbe, stallDue) - clock.now());
    const nap = Math.min(left, 3000, wake);
    await (outage ? pause(Math.min(left, 1000)) : abortable(rex.changed(block, nap), o.signal));
  }
}

function writePath(app: string, msg: string): string | null {
  const claude = /^approve (?:Write|Edit|Update|Create|MultiEdit): (\/.+)$/;
  const m = (
    app === "claude-code" ? claude : app === "antigravity" ? /^Approve (?:WriteFile|EditFile): Write: (\/.+)$/ : null
  )?.exec(msg);
  return m?.[1] && !m[1].endsWith("…") ? m[1] : null;
}

const approvalKey = (rec: StatusRecord): string => `${rec.updated_at ?? ""} ${rec.msg ?? ""}`;
// HANDLED: answered already, not the user's question. RECHECK: the record changed or could not be
// read before Enter, so read it again. UNCERTAIN: an Enter was reserved but never confirmed.
const HANDLED = Symbol("handled");
const RECHECK = Symbol("recheck");
const UNCERTAIN = Symbol("uncertain");
type Answer = string | typeof HANDLED | typeof RECHECK | typeof UNCERTAIN | null;
const sameRecord = (a: StatusRecord | null, b: StatusRecord) =>
  a?.state === "blocked" && a.kind === b.kind && a.updated_at === b.updated_at && a.msg === b.msg;
const SELECTED_OPTION = /(❯|>|›) ?\d+\./;
const SELECTED_YES = /(❯|>|›) ?1\. ?Yes\b/;
const WRITE_ASK = /\b(?:write|edit|create|overwrite|update|save)\b/i;
const NON_APPROVAL_ASK = /\b(?:cancel|abort|discard|undo|delete|remove|reject|skip|revert|keep)\b/i;
const BORDER_LINE = /^[─━═\-╭╮╰╯┌┐└┘├┤┬┴┼]+$/;
const OPTION_LINE = /^(?:[❯>›]\s*)?\d+\.\s/;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const namesExactFile = (text: string, name: string) =>
  new RegExp(`(?:^|[\\s/"'\`([:])(${escapeRe(name)})(?=$|[\\s"'\\x60)\\]?!,:;])`).test(text);

/** Whether the last selected option is "1. Yes" under a question (wrapped lines joined) to write that exact file. */
const showsYes = (screen: string, path: string) => {
  const lines = screen.split("\n").slice(-30).map(dialogLine);
  const selected = lines.findLastIndex((l) => SELECTED_OPTION.test(l));
  if (selected < 0 || !SELECTED_YES.test(lines[selected] ?? "")) return false;
  const qEnd = lines.slice(0, selected).findLastIndex((l, i) => i >= selected - 8 && l.endsWith("?"));
  if (qEnd < 0) return false;
  let first = qEnd;
  const joins = (l = "") => !!l && !BORDER_LINE.test(l) && !OPTION_LINE.test(l) && !l.endsWith("?");
  while (first > Math.max(0, qEnd - 4) && joins(lines[first - 1])) first--;
  const question = lines.slice(first, qEnd + 1).join(" ");
  const named = namesExactFile(question, path.split("/").pop() ?? "");
  return named && WRITE_ASK.test(question) && !NON_APPROVAL_ASK.test(question);
};

/** Answer Yes once to a plain-file write inside approveIn (its dialog may lag up to 2s); null leaves it to the user. */
async function approveWrite(
  rex: Rex,
  block: string,
  rec: StatusRecord,
  o: WaitOptions,
  approved: string,
  clock: Clock,
) {
  if (rec.updated_at === approved) return HANDLED;
  const key = approvalKey(rec);
  const seen = () => o.handled?.state(key) ?? "none";
  // An in-flight Enter may yet be confirmed: recheck under the lock before reporting it unconfirmed.
  if (seen() !== "none") return (await (o.dispatch ?? direct)(async () => seen())) === "sent" ? HANDLED : UNCERTAIN;
  if (rec.kind !== "permission" || o.isStopped?.()) return null;
  const path = writePath(rec.effective_app ?? rec.app ?? "", rec.msg ?? "");
  const rel = path && isAbsolute(path) ? relative(o.approveIn ?? "", normalize(path)) : "";
  if (!path || !rel || isAbsolute(rel) || rel.split("/").some((p) => p.startsWith("."))) return null;
  // SAFETY: in the dispatch section, a prompt with any log entry is never pressed again, and a
  // dialog that changed while it was read is left alone.
  const pressYes = async (path: string): Promise<Answer> => {
    if (seen() !== "none") return seen() === "sent" ? HANDLED : UNCERTAIN;
    if (!sameRecord(await rex.status(block), rec)) return RECHECK;
    if (!showsYes(await rex.screen(block), path)) return null;
    if (!sameRecord(await rex.status(block), rec)) return RECHECK;
    o.handled?.reserve(key);
    try {
      await rex.key(block, "enter");
      o.handled?.markSent(key);
    } catch {
      return UNCERTAIN;
    }
    return path;
  };
  for (let i = 0; i < 8; i++) {
    if (showsYes(await rex.screen(block), path)) return guarded(o, null, () => pressYes(path));
    await clock.sleep(250);
  }
  return null;
}

export async function closePane(rex: Rex, block: string, clock: Clock = realClock): Promise<"closed" | "unconfirmed"> {
  await rex.close(block).catch(() => undefined);
  for (let i = 0; i < 10; i++) {
    if ((await paneState(rex, block)) === "gone") return "closed";
    await clock.sleep(200);
  }
  return "unconfirmed";
}
