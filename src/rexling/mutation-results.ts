import { Receipt, type Target } from "../protocol/rexling-v1.ts";
import type { MutationStore } from "./mutation-store.ts";

export const refusal = [
  "busy",
  "trust_required",
  "hooks_blocked",
  "settings_changed",
  "project_changed",
  "turn_changed",
  "thread_unavailable",
  "unsupported_action",
  "details_unavailable",
  "request_expired",
  "invalid_answer",
  "stale_request",
] as const;

function refused(reply: unknown) {
  return reply === "not_sent" || reply === "withdrawn" || refusal.some((code) => code === reply);
}
export function sendStatus(id: string, reply: unknown) {
  if (reply && typeof reply === "object" && "echo" in reply && reply.echo === id) return "confirmed";
  return refused(reply) ? "not_sent" : "unknown";
}
export function sendEvidence(reply: unknown) {
  if (reply && typeof reply === "object" && "evidence" in reply) {
    const { evidence } = reply;
    if (evidence === "assistant_echo" || evidence === "result_echo" || evidence === "stream_echo") return evidence;
  }
  return;
}
export function decisionState(reply: unknown) {
  if (reply === "ok") return "delivered";
  if (reply === "fenced_open") return "superseded";
  if (reply === "request_expired") return "expired";
  return refused(reply) ? "withdrawn" : "unknown";
}
export function cancelStatus(reply: unknown, ended: boolean) {
  if (reply === "ok") return "requested";
  if (ended || reply === "turn_changed") return "already_ended";
  return refused(reply) ? "not_sent" : "unknown";
}

export function recoverOperation(
  store: MutationStore,
  target: Target,
  op: ReturnType<MutationStore["unresolved"]>[number],
  reply: unknown,
  activeTurnId: string | null,
) {
  const { operationId, turnId, requestId, seq, method } = op;
  if (method === "threads.send") {
    const status = sendStatus(operationId, reply);
    if (status !== "unknown")
      return {
        type: "delivery.changed",
        data: store.settleSend(
          Receipt.parse(op),
          status,
          typeof reply === "object" && reply !== null && "history" in reply && reply.history === true,
          sendEvidence(reply),
        ),
        owner: null,
      };
  } else if (method === "threads.cancel" && turnId) {
    const status = cancelStatus(reply, turnId !== activeTurnId);
    if (status !== "unknown") store.settleCancel({ ...target, turnId, operationId }, status);
  } else if (requestId && seq) {
    const state = decisionState(reply);
    if (state !== "unknown") {
      const { result, owner } = store.settleDecision({ ...target, requestId, seq, operationId }, state);
      return { type: "request.changed", data: result, owner };
    }
  }
  return null;
}
