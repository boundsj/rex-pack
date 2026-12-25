import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readEvents } from "../host/eventlog.ts";
import { renderEvents } from "../host/render.ts";
import { eventsForEpoch, hostDirectory, readHostLease, snapshotPath } from "../host/state.ts";
import type { LogEvent } from "../protocol/host.ts";
import { sanitizeText } from "../secrets.ts";
import type { Job } from "../store.ts";
import { endedStatus, requestsFrom } from "../transports/host-channel.ts";
import { encodeGrantText, formatDuration, singleLine } from "../ui/format.ts";

type Content = Pick<
  ConsoleRow,
  "suggestions" | "possibleQuestion" | "request" | "activity" | "detail" | "status" | "attention" | "age"
>;
const age = (start: string, end?: string | null) =>
  formatDuration(Math.max(0, (end ? Date.parse(end) : Date.now()) - Date.parse(start)));
function row(job: Job, status: string, activity: string, detail: string[], duration: string): Content {
  return {
    status,
    activity,
    detail,
    age: duration,
    attention:
      job.held_for_inspection ||
      ["Review", "Question", "blocked", "error", "no_result", "exited", "Stale"].includes(status),
  };
}

// A message can suggest a reply, but never creates a request or an approval.
export function likelyQuestion(text: string): boolean {
  const s = text.trim();
  return (
    s.length <= 500 &&
    (/^question:\s*\S/i.test(s) ||
      (/^(?:which|what|where|when|how|would|could|can|do|are|should|will|is)\b[^?\n]{1,240}\?(?:\s*(?:[-*•]|\d+[.)])\s+.+)*$/im.test(
        s,
      ) &&
        /\b(?:you|your|we|should I|shall I)\b/i.test(s)))
  );
}

// Only offer short, intact bullet lists. These are ordinary messages, never decisions.
export function suggestedReplies(text: string): string[] | undefined {
  const [title, ...lines] = text
    .trim()
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!title?.endsWith("?") || lines.length < 2 || lines.length > 6) return;
  const choices = lines.map((line) => /^(?:[-*•]|\d+[.)])\s+(.{1,60})$/u.exec(line)?.[1] ?? "");
  if (
    new Set(choices).size !== choices.length ||
    choices.some((s) => !s || singleLine(sanitizeText(s)) !== s || encodeGrantText(s) !== s)
  )
    return;
  return choices;
}

export function boardLabel(job: Job): string {
  const worker = job.worker_name || job.provider;
  return job.label === job.id ? `${worker} · ${job.id.slice(-6)}` : job.label;
}

export function project(job: Job, events: LogEvent[], dir: string): Content {
  const start = events.findLastIndex((e) => e.type === "turn.accepted");
  const turn = events.slice(Math.max(0, start));
  const accepted = turn[0];
  const ended = turn.findLast((e) => e.type === "turn.ended");
  const waiting = turn.findLast((e) => e.type === "turn.waiting");
  const prompts = requestsFrom(turn).filter((r) => r.kind !== "elicitation");
  const next = prompts[0];
  const info = [job.id, job.workdir, job.model + (job.effort ? ` · ${job.effort}` : "")];
  const history = turn
    .slice(-60)
    .reverse()
    .flatMap((e) =>
      renderEvents([e])
        .replace(/^\d+ \S+ /, `${e.at.slice(11, 19)}  `)
        .split("\n"),
    );
  const detail = [...info, "", "Recent activity · newest first", ...history];
  const elapsed = age(accepted?.at ?? job.sent_at ?? job.created_at, ended?.at ?? job.finished_at);
  if (job.status === "cancelled") return row(job, "cancelled", "Stopped", detail, elapsed);
  const latest = turn.findLast((e) =>
    ["message", "tool", "request.opened", "request.resolved", "turn.steered"].includes(e.type),
  );
  const question = latest?.type === "message" && likelyQuestion(latest.text) ? singleLine(latest.text) : undefined;
  const suggestions = question && latest?.type === "message" ? suggestedReplies(latest.text) : undefined;
  const hint = { possibleQuestion: true, ...(suggestions ? { suggestions } : {}) };
  if (ended) {
    const report = ended.report ? readFileSync(snapshotPath(dir, ended.turn), "utf8").slice(0, 64000) : "";
    const summary = report ? "Report ready" : (ended.failure?.message ?? "No report saved");
    const status = endedStatus(ended);
    if (question && !report && status === "no_result")
      return { ...row(job, status, question, detail, elapsed), ...hint };
    return row(
      job,
      status,
      summary,
      report ? [`Report · turn ${ended.turn}`, ...report.split("\n"), "", ...detail] : detail,
      elapsed,
    );
  }
  if (next) {
    const title = next.kind === "question" ? "Question" : "Review";
    const extra = prompts.length > 1 ? ` (+${prompts.length - 1} more)` : "";
    const questions = next.questions ?? [];
    const prompt = [
      next.title + extra,
      next.command,
      next.cwd,
      ...(next.paths ?? []),
      next.reason,
      ...(next.scope === "turn" ? ["For the rest of this turn."] : []),
      ...questions.flatMap((q) => [q.text, ...(q.options ?? [])]),
    ]
      .filter((v): v is string => !!v)
      .map((v) => encodeGrantText(v));
    // An incomplete prompt must be reviewed in its original terminal.
    const inline =
      prompt.length <= 30 &&
      prompt.every((v) => v.length <= 500 && singleLine(sanitizeText(v)) === v) &&
      (next.kind !== "question" || (questions.length === 1 && !questions[0]?.secret));
    const options = questions[0]?.options ?? [];
    const selectable =
      inline &&
      next.kind === "question" &&
      options.length > 0 &&
      new Set(options).size === options.length &&
      options.every((s) => s.trim() && encodeGrantText(s) === s);
    return {
      request: {
        id: next.id,
        seq: next.seq,
        inline,
        lines: prompt.length,
        ...(selectable ? { choices: options.length } : {}),
      },
      ...row(job, title, next.command ?? next.title, [...prompt, "", ...detail], elapsed),
    };
  }
  if (waiting) return row(job, "waiting", `Retry at ${waiting.resetAt}`, detail, elapsed);
  const last = turn.findLast((e) => e.type === "tool" || e.type === "message");
  const activity =
    last?.type === "tool"
      ? last.title
      : last?.type === "message"
        ? singleLine(last.text)
        : (job.detail ?? "Waiting for activity");
  const status = turn.some((e) => e.type === "session.exited")
    ? "exited"
    : accepted?.type === "turn.accepted"
      ? "running"
      : job.status;
  if (question && status === "running" && !job.held_for_inspection)
    return { ...row(job, status, question, detail, elapsed), ...hint };
  return row(job, status, activity, detail, elapsed);
}

export function reader(state: string) {
  const cache = new Map<string, { stamp: string; events: LogEvent[] }>();
  return (job: Job): Content & { model?: string } => {
    try {
      if (job.transport === "pane")
        return row(
          job,
          job.status,
          "Screen only · use worker pane",
          [job.id, job.workdir, job.detail ?? ""],
          age(job.created_at, job.finished_at),
        );
      const dir = hostDirectory(state, job.id);
      const stats = statSync(join(dir, "events.jsonl"), { throwIfNoEntry: false });
      const stamp = `${stats?.ino}:${stats?.size}:${stats?.mtimeMs}`;
      const old = cache.get(job.id);
      const events = old?.stamp === stamp ? old.events : readEvents(dir, { tolerateTornTail: true });
      if (cache.size > 64) cache.clear();
      cache.set(job.id, { stamp, events });
      const scoped = eventsForEpoch(events, readHostLease(dir)?.epoch);
      const served = scoped.findLast((e) => e.type === "model" || e.type === "session.ready");
      const model = (served?.type === "model" || served?.type === "session.ready" ? served.model : null) ?? job.model;
      return { ...project({ ...job, model }, scoped, dir), model };
    } catch {
      return row(job, "Stale", "Unable to read the worker log or report", [job.id, job.workdir], "—");
    }
  };
}

export interface ConsoleRow {
  epoch?: number | null;
  possibleQuestion?: boolean;
  suggestions?: string[];
  request?: { id: string; seq: number; inline: boolean; lines: number; choices?: number };
  id: string;
  label: string;
  model: string;
  status: string;
  age: string;
  activity: string;
  attention: boolean;
  detail: string[];
  placement: "placed" | "detached" | "unknown";
  revealed: boolean;
}
