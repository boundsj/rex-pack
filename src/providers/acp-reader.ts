import { randomUUID } from "node:crypto";
import { type ReaderReview, ReviewInput, toolReview, withheld } from "../protocol/rexling-review.ts";
import { asRecord } from "./shared.ts";

// Merge only Reader inputs. Job report policy must continue to see the original replacement semantics.
export function mergeInput(previous: unknown, patch: unknown): unknown {
  if (patch === null) return previous;
  const base = asRecord(previous);
  const fields = asRecord(patch);
  if (!base || !fields) return patch;
  return {
    ...base,
    ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, mergeInput(base[key], value)])),
  };
}

type Option = { optionId: string; kind: string };
type Review = {
  kind: "command" | "file_change" | "permission";
  method: string;
  title: string;
  paths: string[];
  input: Record<string, unknown>;
  command: string | undefined;
  outsideSandbox: unknown;
  inputComplete: unknown;
};

function complete({ input, kind, command, inputComplete }: Review) {
  if ((inputComplete !== undefined && inputComplete !== true) || !Object.keys(input).length) return false;
  if (kind === "command") return !!command?.trim();
  if (kind === "file_change")
    return (
      typeof input.Path === "string" &&
      !!input.Path.trim() &&
      (typeof input.Content === "string" || (typeof input.Target === "string" && typeof input.Replacement === "string"))
    );
  return true;
}

export async function reviewAcpTool(
  reader: ReaderReview,
  project: string,
  turnId: string,
  call: Review,
  options: Option[],
  signal: AbortSignal,
) {
  const { outsideSandbox, kind } = call;
  const ask = ReviewInput.safeParse({
    ...call,
    inputComplete: complete(call),
    cwd: call.input.Cwd ?? null,
    outsideSandbox: typeof outsideSandbox === "boolean" ? outsideSandbox : null,
    sandboxEvidence: typeof outsideSandbox === "boolean" ? "provider" : "unknown",
  });
  const detail = toolReview(
    randomUUID(),
    project,
    turnId,
    ask.data ?? ReviewInput.parse({ kind, inputComplete: false }),
  );
  const unique = new Set(options.map((o) => o.optionId)).size === options.length;
  const allow = options.filter((o) => o.kind === "allow_once");
  const deny = options.filter((o) => o.kind === "reject_once");
  const once = unique && allow.length === 1 && deny.length === 1;
  const review = once ? detail : withheld(detail, "unsupported_action");
  const decision = await reader(review, signal).catch(() => ({ kind: "cancel" as const }));
  if (signal.aborted || decision.kind === "cancel") return;
  if (!review.blockedReason && decision.kind === "approve" && !decision.persist) return allow[0];
  return unique && deny.length === 1 ? deny[0] : undefined;
}
