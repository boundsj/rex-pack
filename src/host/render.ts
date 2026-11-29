import type { LogEvent, PendingRequest } from "./protocol.ts";

// Provider output is untrusted, including terminal control sequences.
export function safeText(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
}

export function renderRequest(request: PendingRequest): string {
  const lines = [`┌ ${request.id} ${request.title}`];
  if (request.command) lines.push(request.command);
  if (request.cwd) lines.push(`Directory: ${request.cwd}`);
  if (request.paths?.length) lines.push(...request.paths);
  if (request.reason) lines.push(request.reason);
  const scope = request.scope ?? (request.kind === "permission"
    ? request.method === "item/permissions/requestApproval" ? "turn" : "call"
    : undefined);
  if (scope === "call") lines.push("For this tool call only.");
  if (scope === "turn") lines.push("For the rest of this turn.");
  for (const question of request.questions ?? []) lines.push(...questionLines(question));
  lines.push(`└ ${request.id}`);
  return safeText(lines.join("\n")) + "\n";
}

type Question = NonNullable<PendingRequest["questions"]>[number];

function questionLines(question: Question): string[] {
  return [question.text, ...(question.options?.length ? [question.options.join(" | ")] : [])];
}

export function renderQuestionPrompt(question: Question, index: number, total: number): string {
  const [text, ...options] = questionLines(question);
  return safeText([
    total > 1 ? `Question ${index + 1} of ${total}: ${text}` : text,
    ...options,
    question.secret ? "Type your answer and press Enter. Input is hidden." : "Type your answer and press Enter.",
    "Type /decline to decline or //decline to answer with /decline.",
  ].join("\n")) + "\n";
}

export function renderEvent(event: LogEvent): string {
  switch (event.type) {
    case "host.started": return `Host started (pid ${event.pid})`;
    case "provider.spawned": return `Provider started (pid ${event.pid})`;
    case "provider.spawn_unverified": return "Provider process identity could not be verified";
    case "session.ready": return `Ready${event.model ? ` · ${event.model}` : ""}`;
    case "session.failed": return event.failure.message;
    case "session.exited": return `Provider exited${event.code === null ? "" : ` (${event.code})`}`;
    case "turn.accepted": return `Turn ${event.turn} accepted (${event.by})`;
    case "turn.started": return `Turn ${event.turn} started`;
    case "turn.ended": return `Turn ${event.turn} ${event.status}${event.model ? ` · ${event.model}` : ""}${event.failure ? ` · ${event.failure.message}` : ""}`;
    case "message": return event.text;
    case "tool": return `[${event.status}] ${event.title}`;
    case "model": return `Serving model: ${event.model}`;
    case "request.opened": return renderRequest(event.request).trimEnd();
    case "request.resolved": return `${event.id} ${event.outcome} (${event.by})`;
  }
}

export function renderEvents(events: LogEvent[]): string {
  return events.map((event) => `${event.seq} ${event.at} ${safeText(renderEvent(event))}`).join("\n");
}

export function statusOsc(state: "idle" | "working" | "blocked" | "done" | "error"): string {
  return `\x1b]7501;state=${state}:app=rex-pack\x1b\\`;
}
