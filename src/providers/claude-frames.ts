import type * as Sdk from "@anthropic-ai/claude-agent-sdk";
import type { HostSpec } from "../protocol/host.ts";
import type * as P from "../protocol/session.ts";
import { type Failure, sanitizeToolOptionalFields } from "../protocol/session.ts";
import { stripUnsafeControls } from "../ui/format.ts";
import { classifyClaudeFailure } from "./errors.ts";
import { parseResetTime } from "./reset-time.ts";
import { asRecord, safeInt } from "./shared.ts";
import { namedToolMeta, redactedUrlOrigin, safePath, summarizeSafeCommand } from "./tool-summary.ts";

// Pure readers of Claude SDK frames, tool calls and session transcripts, used by ClaudeSession.

export type ToolMeta = { title: string; fields: P.ToolOptionalData };
type Block = { type?: unknown; text?: unknown };
type Questions = NonNullable<P.RequestDraft["questions"]>;

export const sentIds = (frame: { user_message_uuids?: string[]; user_message_uuid?: string }): string[] =>
  frame.user_message_uuids ?? (frame.user_message_uuid ? [frame.user_message_uuid] : []);

function transcriptContent(message: Sdk.SessionMessage): { blocks: Block[]; text: string | null } {
  const content = asRecord(message.message)?.content;
  if (typeof content === "string") return { blocks: [{ type: "text", text: content }], text: content };
  const blocks: Block[] = (Array.isArray(content) ? content : []).filter((block) => asRecord(block) !== undefined);
  const texts = blocks.map((block) => (block.type === "text" ? block.text : undefined));
  const text = texts.filter((part) => typeof part === "string").join("\n");
  return { blocks, text: texts.some((part) => typeof part === "string") ? text : null };
}

// INVARIANT: what a transcript says became of the turn `commandId` started. "completed" needs a final
// top-level reply Claude marked finished; steers in `steerIds` belong to the turn; a user interrupt
// marker means a person stopped it, so it is "unknown", never a reason to nudge it on.
export function inspectClaudeTranscript(
  messages: Sdk.SessionMessage[],
  commandId: string,
  steerIds: ReadonlySet<string> = new Set(),
): P.TurnInspection {
  if (messages.length === 0) return { state: "unknown", detail: "no session transcript found" };
  const at = messages.findIndex((message) => message.type === "user" && message.uuid === commandId);
  if (at < 0) return { state: "not_found", detail: "the transcript has no user message with this command ID" };
  const said = (state: P.TurnInspection["state"], detail?: string): P.TurnInspection =>
    detail === undefined ? { state, nativeTurnId: commandId } : { state, nativeTurnId: commandId, detail };
  const segment: Sdk.SessionMessage[] = [];
  for (const message of messages.slice(at + 1)) {
    if (message.parent_tool_use_id !== null || message.type === "system") continue;
    if (message.type === "user") {
      const { blocks, text } = transcriptContent(message);
      if (text !== null && /^\[Request interrupted by user/.test(text.trim())) {
        return said("unknown", "Claude recorded a user interrupt, so a person stopped the turn");
      }
      const steer = typeof message.uuid === "string" && steerIds.has(message.uuid);
      // A later prompt starts another turn. This turn's evidence ends there.
      if (!blocks.some((block) => block.type === "tool_result") && !steer) break;
    }
    segment.push(message);
  }
  const last = segment.at(-1);
  if (!last) return said("interrupted", "Claude recorded the input but no reply");
  if (last.type === "user") return said("interrupted", "stopped after a tool result, before Claude replied");
  const body = asRecord(last.message);
  const stop = body?.stop_reason;
  const has = (type: string) => transcriptContent(last).blocks.some((block) => block.type === type);
  if (body?.model === "<synthetic>") return said("unknown", "Claude's last reply is a synthetic error");
  if (has("tool_use") || stop === "tool_use") return said("interrupted", "stopped mid-tool");
  const cut = stop === "max_tokens" || stop === "pause_turn" || stop === "refusal";
  if (cut) return said("interrupted", `Claude's last reply stopped with ${stop}`);
  if (stop === "end_turn" || stop === "stop_sequence") return said("completed");
  const noStop = "Claude's last reply has no stop reason, so it may have been cut off";
  if (stop == null && has("text")) return said("interrupted", noStop);
  return said("unknown", "Claude's last reply does not show whether the turn finished");
}

export function claudeQuestions(input: Record<string, unknown>): Questions | null {
  const entries: unknown[] = Array.isArray(input.questions) ? input.questions : [];
  const texts = entries.map((entry) => asRecord(entry)?.question);
  const unique = texts.every((text, at) => typeof text === "string" && text && texts.indexOf(text) === at);
  if (!entries.length || !unique) return null;
  return entries.map((entry, at) => {
    const listed = asRecord(entry)?.options;
    const options = (Array.isArray(listed) ? listed : []).map((option) => asRecord(option)?.label);
    const labels = options.filter((label) => typeof label === "string");
    return { id: `q${at + 1}`, text: texts[at] as string, options: labels, secret: false };
  });
}

function redactedUrl(value: string): string {
  const url = URL.parse(value);
  const web = url && (url.protocol === "http:" || url.protocol === "https:");
  return web ? `${url.origin}${url.pathname}` : "[URL omitted]";
}

const approvalText = (value: string): string => {
  const text = stripUnsafeControls(value.replace(/https?:\/\/[^\s"'<>]+/gi, redactedUrl));
  return text.replace(/\s+/g, " ").trim().slice(0, 500);
};

type ToolOptions = Parameters<Sdk.CanUseTool>[2];
type DraftIds = { nativeId: string; nativeTurnId: string };

/** The host request for a Claude permission prompt. Text is redacted and stripped of controls. */
export function claudeRequestDraft(tool: string, input: Record<string, unknown>, options: ToolOptions, cwd: string) {
  const question = tool === "AskUserQuestion";
  const str = (value: unknown) => (typeof value === "string" ? value : undefined);
  const command = tool === "Bash" ? str(input.command) : undefined;
  const searched = tool === "Glob" || tool === "Grep" ? str(input.path) : undefined;
  const path = str(input.file_path) ?? str(input.notebook_path) ?? searched ?? options.blockedPath;
  const label = approvalText(options.title ?? options.displayName ?? tool);
  const url = tool === "WebFetch" && typeof input.url === "string" ? redactedUrl(input.url) : undefined;
  const reasons = [options.description, options.decisionReason].map((value) => value && approvalText(value));
  const reason = [...new Set(reasons.filter(Boolean))].join("\n");
  const fileTool = ["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(tool);
  const kind = question ? "question" : tool === "Bash" ? "command" : fileTool ? "file_change" : "permission";
  const title = url && !label.includes(url) ? approvalText(`${label} — ${url}`) : label;
  const optional = {
    ...(command !== undefined ? { command, cwd } : {}),
    ...(path !== undefined ? { paths: [path] } : {}),
  };
  return (ids: DraftIds, questions: Questions | null): P.RequestDraft => {
    const draft: P.RequestDraft = { ...ids, method: tool, blocking: true, kind, title, ...optional };
    if (!question) draft.scope = "call";
    if (reason) draft.reason = reason;
    if (questions) draft.questions = questions;
    return draft;
  };
}

const speedFailure = (code: string, message: string, retryable: boolean): Failure => ({
  class: "model_unavailable",
  code,
  message,
  retryable,
});
const DISABLED = new Map<string, [string, boolean]>([
  ["extra_usage_disabled", ["Claude fast mode needs extra usage enabled on this plan.", false]],
  ["free", ["Claude fast mode is not available on this plan.", false]],
  ["pending", ["Claude fast mode: the organization or account check is still pending. Try again shortly.", true]],
  ["model_not_allowed", ["Claude fast mode is not offered for this model.", false]],
  ["network_error", ["Claude fast mode could not be checked (network_error).", true]],
]);
const speedRetryable = (state?: string, reason?: string) =>
  state === "cooldown" || reason === "pending" || reason === "network_error";

/** Why fast mode cannot start, from the SDK init frame and the advisory model entry, or null when it is on. */
export function fastInitRefusal(init: Init | null, model: string | null, match?: Sdk.ModelInfo): Failure | null {
  const refusal = (message: string, retryable = false) => speedFailure("speed_unavailable", message, retryable);
  if (!init) return refusal("Claude could not confirm fast mode: the SDK does not report initialization state.");
  const { fast_mode_state: state, fast_mode_disabled_reason: reason } = init;
  if (state === "on") return null;
  const shown = `fast_mode_state: ${state ?? "missing"}`;
  const [disabled, retry] =
    reason === undefined ? [] : (DISABLED.get(reason) ?? [`Claude fast mode is unavailable (${reason}).`, false]);
  if (disabled !== undefined) return refusal(disabled, retry);
  if (state === "cooldown")
    return refusal("Claude fast mode is cooling down after a rate limit. Try again later.", true);
  if (model === null) return refusal(`Claude fast mode is not on (${shown}) for the configured default model.`);
  if (!match)
    return refusal(`Claude model ${model} does not offer fast mode (not in the advisory model list; ${shown}).`);
  const name = match.resolvedModel ?? match.value;
  if (match.supportsFastMode !== true) return refusal(`Claude model ${name} does not offer fast mode.`);
  return refusal(`Claude fast mode is not on (${shown}).`);
}

export type Init = { fast_mode_state?: string; fast_mode_disabled_reason?: string };
export type SpeedReport = { speed: string | null; speedNote?: string };

/** A fast turn's verdict: only a structured "on" state with no slower response speed proves fast held. */
export function fastTurnVerdict(speeds: string[], state?: string, reason?: string) {
  const slow = speeds.filter((speed) => speed !== "fast");
  if (state === "on" && reason === undefined && slow.length === 0) return null;
  const missing = state === undefined && reason === undefined && slow.length === 0;
  const why = reason
    ? `fast mode ${state ?? "unavailable"}: ${reason}`
    : state && state !== "on"
      ? `fast mode ${state}`
      : "";
  const mixed = speeds.includes("fast") ? "mixed" : "slower";
  const spoke = slow.length ? `${mixed} response speeds (${speeds.join(", ")})` : "";
  const note = missing ? "fast_mode_state missing on result" : [spoke, why].filter(Boolean).join("; ");
  const message = `Claude fast mode was not held for the whole turn: ${note}.`;
  const failure = speedFailure(
    missing ? "speed_unavailable" : "speed_downgraded",
    message,
    speedRetryable(state, reason),
  );
  const speed = speeds.length === 1 && speeds[0] === "standard" ? "standard" : null;
  return { failure, report: { speed, speedNote: note } satisfies SpeedReport };
}

export const fastDowngrade = (state?: string, reason?: string): Failure => {
  const message = `Claude fast mode is not available: fast_mode_state ${state ?? "unknown"}${reason ? `: ${reason}` : ""}.`;
  return speedFailure("speed_downgraded", message, speedRetryable(state, reason));
};

const meta = (title: string, kind: P.ToolKind, summary?: string, path?: string): ToolMeta => {
  return {
    title,
    fields: sanitizeToolOptionalFields({ kind, summary, paths: path === undefined ? undefined : [path] }),
  };
};

function readSummary(path: string, input: Record<string, unknown>): string {
  const positive = (value: unknown) =>
    Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : undefined;
  const [offset, limit] = [positive(input.offset), positive(input.limit)];
  if (limit === undefined || (offset === undefined && input.offset !== undefined)) return path;
  const end = (offset ?? 1) + limit - 1;
  return Number.isSafeInteger(end) ? `${path} L${offset ?? 1}-${end}` : path;
}

/** Kind, safe summary and paths for a tool call. Never copies command arguments, patterns or contents. */
export function claudeToolMeta(name: string, raw: unknown): ToolMeta {
  const input = asRecord(raw) ?? {};
  const search = name === "Grep" || name === "Glob";
  const path = safePath(name === "NotebookEdit" ? input.notebook_path : search ? input.path : input.file_path);
  if (name === "Read") return meta(name, "read", path && readSummary(path, input), path);
  if (["Edit", "MultiEdit", "Write", "NotebookEdit"].includes(name)) return meta(name, "edit", path, path);
  if (search) return meta(name, "search", path && `in ${path}`, path);
  if (name === "WebFetch" || name === "WebSearch") return meta(name, "web", redactedUrlOrigin(input.url));
  if (name === "Agent" || name === "Task") return meta(name, "agent");
  if (name !== "Bash") return { title: name, fields: namedToolMeta(name.startsWith("mcp__") ? name : undefined) };
  const command = typeof input.command === "string" ? summarizeSafeCommand(input.command) : undefined;
  return meta(name, command?.kind ?? "run", command?.summary);
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  const parts = (Array.isArray(content) ? content : []).map((part) => asRecord(part));
  const texts = parts.map((part) => (part?.type === "text" ? part.text : undefined));
  return texts.filter((text) => typeof text === "string").join("\n");
}

type ResultBlock = { is_error?: boolean | undefined; content?: unknown };

/** Cheap completion details: a Bash exit code, a Glob duration, and confirmed zero-match searches. */
export function claudeToolCompletion(title: string, block: ResultBlock, result?: Record<string, unknown>) {
  const code = block.is_error ? /Exit code (\d+)/.exec(resultText(block.content))?.[1] : undefined;
  if (title === "Bash") return { exitCode: code === undefined ? undefined : Number(code) };
  const search = title === "Grep" || title === "Glob";
  if (!search || !result || result.filePath !== undefined || result.stdout !== undefined) return {};
  const none = (key: string) => result[key] === undefined || result[key] === 0 || result[key] === "";
  const files = result.numFiles === 0 && Array.isArray(result.filenames) && result.filenames.length === 0;
  const counts = "numMatches numLines totalFiles totalLines totalMatches content".split(" ").every(none);
  const empty = !block.is_error && files && counts && result.timedOut !== true && result.truncated !== true;
  return { durationMs: title === "Glob" ? safeInt(result.durationMs) : undefined, noMatches: empty || undefined };
}

/** Why a resumed session's system/init contradicts the session being resumed, or undefined. */
export function resumeMismatch(resume: HostSpec["resume"], sessionId: string, model?: string): Failure | undefined {
  const expected = resume?.expectedEffectiveModel ?? null;
  const otherSession = `Claude opened session ${sessionId}, not the session ${resume?.nativeSessionId} being resumed.`;
  const otherModel = `Claude now runs model ${model}, not ${expected} as the session being resumed did.`;
  const changed = expected !== null && model !== undefined && model !== expected;
  const message = !resume
    ? undefined
    : sessionId !== resume.nativeSessionId
      ? otherSession
      : changed
        ? otherModel
        : undefined;
  return message ? { class: "provider", code: "resume_identity_mismatch", message, retryable: false } : undefined;
}

type Result = Extract<Sdk.SDKMessage, { type: "result" }>;
type TurnError = { errorText?: string | undefined; rejectedResetAt?: number | undefined };

// PROTOCOL: an error result can include calls refused without a safety verdict or human approval.
// Retrying is not automatic: the turn may already have made other changes.
export function autoModeUncheckedFailure(frame: Result): Failure | undefined {
  if (frame.subtype !== "success" || !frame.is_error) return undefined;
  const denials = Array.isArray(frame.permission_denials) ? frame.permission_denials : [];
  const unchecked = denials.filter((denial) => denial.auto_mode_unchecked !== undefined);
  if (unchecked.length === 0) return undefined;
  const reasons = new Set(unchecked.map((denial) => denial.auto_mode_unchecked));
  let why = "the required checks or approvals were unavailable";
  if (reasons.size === 1) {
    if (reasons.has("nobody_to_ask")) why = "nobody was available to approve the request";
    if (reasons.has("no_verdict")) why = "the safety check gave no verdict";
    if (reasons.has("no_check_in_session")) why = "the safety check does not run in this session";
  }
  const calls = unchecked.length === 1 ? "1 tool call" : `${unchecked.length} tool calls`;
  const message =
    `Claude refused ${calls} because ${why}. ` +
    "The refused calls did not run. Retry the task later, or run the worker with --approvals ask so a person can approve them.";
  return { class: "provider", message, code: "auto_mode_unchecked", retryable: false };
}

/** Classifies a failed result. Without a structured reset, uses one Claude's message names; never guesses. */
export function resultFailure(
  frame: Result,
  turn: TurnError,
  native: { code?: string | undefined; status?: number | undefined },
): Failure {
  const unchecked = autoModeUncheckedFailure(frame);
  if (unchecked) return unchecked;
  const errors = "errors" in frame && Array.isArray(frame.errors) ? frame.errors : [];
  const parts: unknown[] = [turn.errorText, ...(frame.subtype === "success" ? [frame.result] : errors)];
  const text = parts.filter((part) => typeof part === "string" && part !== "").join("\n");
  const { code, status } = native;
  const reset = turn.rejectedResetAt;
  const classified = classifyClaudeFailure({
    text,
    ...(code === undefined ? {} : { code }),
    ...(status === undefined ? {} : { status }),
    ...(reset === undefined ? {} : { rejectedResetAt: reset }),
  });
  const needsReset = classified.class === "usage_limit" && classified.resetAt === undefined && text;
  const resetAt = needsReset ? parseResetTime(text) : null;
  return resetAt === null ? classified : { ...classified, resetAt };
}
