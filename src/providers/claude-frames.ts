import { randomUUID, type UUID } from "node:crypto";
import type * as Sdk from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { HostSpec } from "../protocol/host.ts";
import { type ReaderReview, ReviewInput, toolReview, validAnswers } from "../protocol/rexling-review.ts";
import { METHOD_SCHEMAS, UnicodeString } from "../protocol/rexling-v1.ts";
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
  const unique = new Set(texts).size === texts.length && texts.every((text) => typeof text === "string" && text);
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

export type { ReaderReview };

type Result = Extract<Sdk.SDKMessage, { type: "result" }>;
export const userMessage = (id: string, content: string): Sdk.SDKUserMessage => ({
  type: "user",
  uuid: id as UUID,
  parent_tool_use_id: null,
  message: { role: "user", content },
});

export class ClaudeTurn {
  readonly id: string;
  readonly ids: Set<string>; // the command ID plus every steer ID
  readonly covered = new Set<string>(); // IDs a result listed in user_message_uuids
  readonly cancelled = new Set<string>(); // steers dropped before the SDK took them, or cancelled by it
  readonly tried = new Set<string>(); // steers cancelAsyncMessage was already tried on
  readonly usageSpeeds = new Set<string>();
  held?: { status: "failed" | "interrupted"; failure?: Failure | undefined };
  drain?: NodeJS.Timeout; // bounds how long a terminal status waits for steers; expiry closes the session
  deferred?: Result; // a success result that waited on outstanding steers
  downgrade?: { state: string | undefined; reason: string | undefined };
  // INVARIANT: once any SDK interrupt for the turn succeeds, `interrupted` stays set until the turn
  // ends. A rejected attempt clears it only when none succeeded and none is still pending.
  interrupted = false;
  interruptSucceeded = false;
  interruptsPending = 0;
  interrupting?: Promise<void>;
  settling = false;
  error?: string;
  errorText?: string;
  rejectedResetAt?: number;
  model?: string;
  confirmed = false;
  constructor(id: string) {
    [this.id, this.ids] = [id, new Set([id])];
  }
}

export function claudeLaunchConfig(
  spec: HostSpec,
  env: Record<string, string | undefined>,
  reader: boolean,
  fast: boolean,
  sdkEffort: string | undefined,
  sessionId: string,
  hooks: Sdk.Options["hooks"] | undefined,
  abortController: AbortController,
  canUseTool: Sdk.CanUseTool,
  spawnClaudeCodeProcess: NonNullable<Sdk.Options["spawnClaudeCodeProcess"]>,
) {
  const { workdir: cwd, jobDir, command: pathToClaudeCodeExecutable, model, resume } = spec;
  // SAFETY: Reader disables filesystem setting sources and skills so local/project allow rules,
  // skills, commands, agents and mid-turn local file edits cannot bypass pre-execution approval.
  const shared = {
    permissionMode: (spec.approvals === "ask" ? "default" : "auto") as Sdk.PermissionMode,
    settingSources: (reader ? [] : ["user", "project", "local"]) as NonNullable<Sdk.Options["settingSources"]>,
    ...(reader ? { skills: [] as string[] } : {}),
    additionalDirectories: reader ? [] : [jobDir],
  };
  const effort = sdkEffort ? { effort: sdkEffort as NonNullable<Sdk.Options["effort"]> } : {};
  const fastMode = fast ? { fastMode: true } : {};
  const effective: Record<string, unknown> = {
    ...shared,
    ...(model !== null ? { model } : {}),
    ...effort,
    ...fastMode,
  };
  const runModel = resume?.expectedEffectiveModel ?? model;
  const options: Sdk.Options = {
    ...shared,
    cwd,
    pathToClaudeCodeExecutable,
    env,
    ...effort,
    ...(hooks ? { hooks } : {}),
    ...(resume ? { resume: resume.nativeSessionId } : { sessionId }),
    ...(runModel !== null ? { model: runModel } : {}),
    ...(fast ? { settings: fastMode } : {}),
    abortController,
    includePartialMessages: true,
    canUseTool,
    spawnClaudeCodeProcess,
  };
  return { effective, options };
}

export function claudeAssistantBlocks(
  nativeTurnId: string,
  content: readonly unknown[],
  tools: Map<string, ToolMeta>,
): P.SessionEvent[] {
  const events: P.SessionEvent[] = [];
  for (const item of content) {
    const block = asRecord(item);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string")
      events.push({ type: "message", nativeTurnId, text: block.text });
    if (block.type !== "tool_use" || typeof block.id !== "string" || typeof block.name !== "string") continue;
    const meta = claudeToolMeta(block.name, block.input);
    tools.set(block.id, meta);
    events.push({ type: "tool", nativeTurnId, id: block.id, title: meta.title, status: "started", ...meta.fields });
  }
  return events;
}

export function claudeDecisionResult(
  decision: P.Decision | undefined,
  aborted: boolean,
  question: boolean,
  questions: Questions | null,
  input: Record<string, unknown>,
): Sdk.PermissionResult {
  if (!decision || aborted || decision.kind === "cancel")
    return { behavior: "deny", message: "cancelled", interrupt: true };
  if (decision.kind === "deny") return { behavior: "deny", message: decision.message ?? "Denied." };
  if (decision.kind === "approve" && !question) return { behavior: "allow", updatedInput: input };
  const texts = new Map(questions?.map(({ id, text }) => [id, text]));
  const answers = decision.kind === "answer" ? Object.entries(decision.answers) : [];
  if (!answers.length || !answers.every(([id, text]) => texts.has(id) && typeof text === "string"))
    return { behavior: "deny", message: "Decision does not match the Claude request." };
  const nativeAnswers = Object.fromEntries(answers.map(([id, text]) => [texts.get(id), text]));
  return { behavior: "allow", updatedInput: { questions: input.questions, answers: nativeAnswers } };
}

export function permissionModeFailure(mode: unknown, required: boolean): Failure | null {
  if ((!required && mode === undefined) || mode === "default") return null;
  return {
    class: "provider",
    code: "claude_permission_mode_override",
    message: "Claude did not confirm default permission mode.",
    retryable: false,
  };
}

export function claudeToolResultEvents(
  nativeTurnId: string,
  frame: Extract<Sdk.SDKMessage, { type: "user" }>,
  tools: Map<string, ToolMeta>,
): P.SessionEvent[] {
  const content = Array.isArray(frame.message.content) ? frame.message.content : [];
  const results = content.flatMap((block) => (block.type === "tool_result" ? [block] : []));
  // A frame-level tool_use_result describes a block only when the frame carries exactly one result.
  const raw = results.length === 1 ? asRecord(frame.tool_use_result) : undefined;
  const result = raw?.detachedToolCall === true ? undefined : raw;
  const events: P.SessionEvent[] = [];
  for (const block of results) {
    const meta = tools.get(block.tool_use_id);
    if (!meta) continue;
    tools.delete(block.tool_use_id);
    const done = claudeToolCompletion(meta.title, block, result);
    const fields = sanitizeToolOptionalFields({ ...meta.fields, ...done });
    const event = { nativeTurnId, id: block.tool_use_id, title: meta.title, ...fields };
    events.push({ type: "tool", ...event, status: block.is_error ? "failed" : "completed" });
  }
  return events;
}

export function claudeReaderSpec(spec: HostSpec): HostSpec {
  if (spec.resume) throw new Error("Reader requires a fresh session.");
  return {
    ...spec,
    approvals: "ask",
    cliDecisions: false,
    retry: { usageLimits: false, afterInterruption: false },
    archiveThreads: false,
  };
}

export function claudeReaderHooks(
  isAuthorized: () => boolean | Promise<boolean>,
  onConfigChange: () => void,
): Sdk.Options["hooks"] {
  return {
    PreToolUse: [
      {
        hooks: [
          async () => {
            const ok = await isAuthorized();
            const reason = ok
              ? "Reader requires explicit pre-execution approval."
              : "Reader session is no longer authorized.";
            return {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: ok ? "ask" : "deny",
                permissionDecisionReason: reason,
              },
            };
          },
        ],
      },
    ],
    ConfigChange: [
      {
        hooks: [
          async () => {
            onConfigChange();
            return { continue: false, stopReason: "Reader policy changed mid-session." };
          },
        ],
      },
    ],
  };
}

const label = UnicodeString.refine((s) => !!s.trim());
const readerQuestions = z.array(
  z.object({
    question: label,
    secret: z.boolean().optional(),
    multiSelect: z.boolean().optional(),
    options: z
      .array(z.object({ label }))
      .refine((options) => new Set(options.map((o) => o.label)).size === options.length)
      .optional(),
  }),
);

export function claudeReaderDetail(
  tool: string,
  input: Record<string, unknown>,
  options: ToolOptions & { cwd?: string },
  project: string,
  turnId: string,
) {
  const question = tool === "AskUserQuestion";
  const file = ["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(tool);
  const command = tool === "Bash" || (["PowerShell", "Monitor"].includes(tool) && typeof input.command === "string");
  const nonCommand =
    file ||
    question ||
    [
      "Read",
      "Glob",
      "Grep",
      "WebFetch",
      "WebSearch",
      "TodoWrite",
      "ToolSearch",
      "ExitPlanMode",
      "EnterPlanMode",
    ].includes(tool);
  const kind = question ? "question" : command ? "command" : file ? "file_change" : "permission";
  const paths = [input.file_path, input.notebook_path, input.path, options.blockedPath].filter(
    (s): s is string => typeof s === "string",
  );
  const entries = question ? readerQuestions.safeParse(input.questions).data : undefined;
  const questions =
    entries &&
    claudeQuestions(input)?.map((q, i) => ({
      ...q,
      secret: entries[i]?.secret === true,
      freeText: true,
    }));
  const ask = ReviewInput.safeParse({
    kind,
    method: tool,
    title: options.title ?? options.displayName ?? tool,
    reason: [options.description, options.decisionReason].filter(Boolean).join("\n") || null,
    input,
    cwd: options.cwd ?? null,
    sandboxEvidence: nonCommand ? "not_applicable" : "unknown",
    paths: [...new Set(paths)],
    questions: questions ?? [],
  });
  return toolReview(randomUUID(), project, turnId, ask.data ?? ReviewInput.parse({ kind, inputComplete: false }));
}

export async function reviewClaudeTool(
  review: ReaderReview,
  turnId: string,
  project: string,
  ...[tool, input, options]: Parameters<Sdk.CanUseTool>
): Promise<Sdk.PermissionResult> {
  const denied = { behavior: "deny", message: "Denied." } as const;
  const detail = claudeReaderDetail(tool, input, options, project, turnId);
  const decision = await review(detail, options.signal);
  if (options.signal.aborted || decision.kind === "cancel") return { ...denied, interrupt: true };
  if (detail.blockedReason) return denied;
  if (decision.kind === "approve" && detail.allowed.includes("approve") && !decision.persist)
    return { behavior: "allow", updatedInput: input };
  if (decision.kind !== "answer") return denied;
  const answers = Object.entries(decision.answers).map(([id, value]) => ({ id, value }));
  const checked = METHOD_SCHEMAS["requests.answer"].params.shape.answers.safeParse(answers);
  if (!checked.success || !validAnswers(detail, checked.data)) return denied;
  const native = Object.fromEntries(detail.questions.map(({ id, text }) => [text, decision.answers[id]]));
  return { behavior: "allow", updatedInput: { questions: input.questions, answers: native } };
}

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
