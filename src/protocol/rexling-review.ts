import { z } from "zod";
import {
  assertValidJsonTree,
  type Detail,
  isWithinDecisionBudget,
  KNOWN_SANDBOX_EVIDENCES,
  type MethodParams,
  Path,
  Question,
  type Ref,
  UnicodeString,
} from "./rexling-v1.ts";
import type { Decision } from "./session.ts";
export type ReaderReview = (detail: Detail, signal: AbortSignal) => Promise<Decision>;

export const ReviewInput = z.strictObject({
  kind: z.enum(["command", "file_change", "permission", "question", "elicitation"]),
  title: UnicodeString.optional(),
  reason: UnicodeString.nullish(),
  method: UnicodeString.optional(),
  cwd: Path.nullish(),
  command: UnicodeString.nullish(),
  paths: z.array(UnicodeString).default([]),
  input: z.record(z.string(), z.unknown()).nullish(),
  inputComplete: z.boolean().default(true),
  outsideSandbox: z.boolean().nullish(),
  sandboxEvidence: z.enum(KNOWN_SANDBOX_EVIDENCES).optional(),
  questions: z.array(Question).default([]),
});
export type ReviewInput = z.infer<typeof ReviewInput>;

export function reference({ requestId, seq, kind, turnId, expiresAt }: Ref): Ref {
  return { requestId, seq, kind, turnId, expiresAt };
}

export function folderReview(requestId: string, project: string, lifetime: number): Detail {
  return {
    requestId,
    seq: 1,
    kind: "folder",
    turnId: null,
    expiresAt: new Date(Date.now() + lifetime).toISOString(),
    title: "Trust this folder for this Reader on this device?",
    reason: "Declining stops the running agent for every device.",
    project,
    cwd: null,
    method: "folder.trust",
    command: null,
    paths: [],
    input: null,
    inputComplete: true,
    outsideSandbox: null,
    sandboxEvidence: "not_applicable",
    scope: "folder_session",
    questions: [],
    allowed: ["approve", "deny"],
    blockedReason: null,
  };
}

function explanation(detail: Detail, code: string) {
  if (code === "trust_required") return "Review the folder before viewing this request.";
  if (code === "details_too_large") return "This input exceeds the Reader review size limit. Deny to continue.";
  if (code === "details_unavailable") return "Reader cannot show the complete input. Deny to continue.";
  if (detail.kind === "question") {
    const raw = detail.input?.questions;
    if (
      detail.input?.secret ||
      detail.questions.some((q) => q.secret) ||
      (Array.isArray(raw) && raw.some((q) => q?.secret))
    )
      return "Reader cannot collect secret answers. Deny to continue.";
    if (Array.isArray(raw) && raw.some((q) => q?.multiSelect))
      return "Reader does not support multi-select questions. Deny to continue.";
    return "Reader cannot safely answer these questions. Deny to continue.";
  }
  return "Reader cannot approve this request. Deny to continue.";
}

export function withheld(detail: Detail, blockedReason: string): Detail {
  const trust = blockedReason === "trust_required";
  return {
    ...reference(detail),
    project: detail.project,
    scope: "call",
    title: trust ? "Folder review required" : "Details unavailable",
    method: trust && detail.method.length <= 128 ? detail.method : "unavailable",
    reason: explanation(detail, blockedReason),
    cwd: null,
    command: null,
    paths: [],
    input: null,
    inputComplete: false,
    outsideSandbox: null,
    sandboxEvidence: "unknown",
    questions: [],
    allowed: ["deny"],
    blockedReason,
  };
}

export function toolReview(requestId: string, project: string, turnId: string, ask: ReviewInput): Detail {
  const { kind, questions, paths } = ask;
  const question = kind === "question";
  const command = kind === "command";
  const input = ask.input === undefined && question ? { questions } : (ask.input ?? null);
  const bypass = input?.dangerouslyDisableSandbox === true;
  const evidence = bypass ? "requested_bypass" : (ask.sandboxEvidence ?? (command ? "unknown" : "not_applicable"));
  const detail: Detail = {
    requestId,
    seq: 1,
    kind,
    turnId,
    expiresAt: null,
    title: ask.title ?? ask.method ?? kind,
    method: ask.method ?? (command ? "Bash" : question ? "AskUserQuestion" : kind),
    reason: ask.reason ?? null,
    project,
    cwd: ask.cwd ?? null,
    command: ask.command ?? (command && typeof input?.command === "string" ? input.command : null),
    paths,
    input,
    inputComplete: ask.inputComplete && input !== null,
    scope: "call",
    outsideSandbox:
      evidence === "requested_bypass" ? true : evidence === "provider" ? (ask.outsideSandbox ?? null) : null,
    sandboxEvidence: evidence,
    questions,
    allowed: [question ? "answer" : "approve", "deny"],
    blockedReason: null,
  };
  try {
    if (!isWithinDecisionBudget(detail)) return withheld(detail, "details_too_large");
    assertValidJsonTree(detail);
  } catch {
    return withheld(detail, "details_unavailable");
  }
  if (
    kind === "elicitation" ||
    questions.some((q) => q.secret) ||
    (question &&
      (input?.secret ||
        !questions.length ||
        new Set(questions.map((q) => q.id)).size !== questions.length ||
        questions.some((q) => !q.text.trim() || (!q.freeText && !q.options.length)) ||
        (Array.isArray(input?.questions) && input.questions.some((q) => q?.secret || q?.multiSelect))))
  )
    return withheld(detail, "unsupported_action");
  if (!detail.inputComplete) return withheld(detail, "details_unavailable");
  return detail;
}

export function validAnswers(detail: Detail, answers: MethodParams<"requests.answer">["answers"]) {
  return (
    detail.kind === "question" &&
    detail.allowed.includes("answer") &&
    detail.questions.length === answers.length &&
    detail.questions.every((q) => {
      const value = answers.find((a) => a.id === q.id)?.value;
      return !q.secret && value?.trim() && (q.freeText || q.options.includes(value));
    })
  );
}
