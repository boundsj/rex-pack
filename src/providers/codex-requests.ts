// Codex app-server request table (plan §2.4): per method, what to ask a person and how to answer on the wire.
// Pure functions. Thread and turn matching, policy notices and the call to hooks.request stay in codex.ts.
import { z } from "zod";
import type { Decision, RequestDraft } from "../protocol/session.ts";

const text = z.string();
const optionalText = text.nullish();
const object = z.record(text, z.unknown());
const id = text.min(1);
const questionSchema = z.object({
  id,
  question: text,
  isSecret: z.boolean(),
  options: z.array(z.object({ label: text })).nullish(),
});
const scopeFields = z.object({
  network: object.nullish(),
  fileSystem: object.nullish(),
});
export const mcpElicitation = "mcpServer/elicitation/request";
const computerUseApproval = z.object({
  serverName: z.enum(["cua_repl", "node_repl", "computer-use"]),
  mode: z.literal("form"),
  message: id,
  requestedSchema: z.strictObject({
    type: z.literal("object"), properties: z.strictObject({}), required: z.tuple([]).nullish(), $schema: optionalText,
  }),
  _meta: z.object({
    codex_approval_kind: z.literal("mcp_tool_call"), connector_id: z.literal("computer-use"),
    tool_name: id, tool_params: z.object({ app: id }), subtitle: optionalText,
  }),
});

export const approvalMethods = [
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
  mcpElicitation,
  "execCommandApproval",
  "applyPatchApproval",
] as const;
export type ApprovalMethod = typeof approvalMethods[number];

export function isApprovalMethod(method: string): method is ApprovalMethod {
  return (approvalMethods as readonly string[]).includes(method);
}

// Legacy requests name the thread conversationId and carry no turn ID.
export function isLegacyRequest(method: ApprovalMethod): boolean {
  return method === "execCommandApproval" || method === "applyPatchApproval";
}

export type RequestDetails = Omit<RequestDraft, "nativeId" | "method" | "nativeTurnId">;

export type RequestPlan =
  // Ask a person, then answer the provider with reply(decision).
  | { type: "ask"; details: RequestDetails; reply(decision: Decision): unknown }
  // Answer the provider now. The caller records the policy decision and the notice.
  | { type: "policy"; reply: unknown; notice: string };

function approvalReply(method: ApprovalMethod, decision: Decision): unknown {
  if (isLegacyRequest(method)) {
    if (decision.kind === "approve") return { decision: "approved" };
    if (decision.kind === "cancel") return { decision: "abort" };
    return { decision: { denied: { rejection: decision.kind === "deny" ? decision.message ?? "" : "" } } };
  }
  if (decision.kind === "cancel") return { decision: "cancel" };
  return { decision: decision.kind === "approve" ? "accept" : "decline" };
}

// Throws on a malformed payload, whether or not the request belongs to the active turn.
export function planRequest(
  method: ApprovalMethod,
  params: Record<string, unknown>,
  filePathsFor: (itemId: string) => string[] | undefined,
): RequestPlan {
  if (method === mcpElicitation) {
    const app = computerUseApproval.safeParse(params);
    if (!app.success) return {
      type: "policy", reply: { action: "decline", content: null, _meta: null },
      notice: "Codex MCP elicitation declined by policy",
    };
    const meta = app.data._meta;
    return {
      type: "ask",
      details: {
        kind: "permission", blocking: true, scope: "call", title: app.data.message,
        reason: [meta.tool_params.app, meta.tool_name, meta.subtitle].filter(Boolean).join(" · "),
      },
      reply: (decision) => ({
        action: decision.kind === "approve" ? "accept" : decision.kind === "cancel" ? "cancel" : "decline",
        content: decision.kind === "approve" ? {} : null, _meta: null,
      }),
    };
  }
  const legacy = isLegacyRequest(method);
  const reason = optionalText.parse(params.reason);
  const why = reason == null ? {} : { reason };
  const ask = (details: RequestDetails, reply: (decision: Decision) => unknown): RequestPlan =>
    ({ type: "ask", details, reply });
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "execCommandApproval": {
      const available = legacy ? null : z.array(z.unknown()).nullish().parse(params.availableDecisions);
      if (available && !available.includes("accept")) {
        return {
          type: "policy", reply: { decision: "decline" },
          notice: "Codex command declined because it offers no one-time approval.",
        };
      }
      const command = legacy
        ? z.array(text).parse(params.command).map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'").join(" ")
        : optionalText.parse(params.command);
      const cwd = optionalText.parse(params.cwd);
      const extra = [params.additionalPermissions, params.networkApprovalContext].filter((part) => part != null);
      const title = params.kind === "writeStdin" ? "Send terminal input" : "Run command";
      return ask({
        kind: "command", blocking: true, title, ...why,
        ...(command == null ? {} : { command }),
        ...(cwd == null ? {} : { cwd }),
        ...(extra.length ? { reason: [reason, ...extra.map((part) => JSON.stringify(part))].filter(Boolean).join("\n") } : {}),
      }, (decision) => approvalReply(method, decision));
    }
    case "item/fileChange/requestApproval":
    case "applyPatchApproval": {
      const paths = legacy ? Object.keys(object.parse(params.fileChanges))
        : filePathsFor(id.parse(params.itemId));
      const grantRoot = optionalText.parse(params.grantRoot);
      return ask({
        kind: "file_change", blocking: true, title: "Change files", ...why,
        ...(paths ? { paths } : {}),
        ...(grantRoot ? { reason: [reason, `Provider requested root: ${grantRoot}`].filter(Boolean).join("\n") } : {}),
      }, (decision) => approvalReply(method, decision));
    }
    case "item/permissions/requestApproval": {
      const profile = scopeFields.parse(params.permissions);
      const permissions = {
        ...(profile.network == null ? {} : { network: profile.network }),
        ...(profile.fileSystem == null ? {} : { fileSystem: profile.fileSystem }),
      };
      return ask({
        kind: "permission", blocking: true, scope: "turn",
        title: `Grant permissions for the rest of this turn: ${JSON.stringify(permissions)}`,
        cwd: text.parse(params.cwd), ...why,
      }, (decision) => ({ permissions: decision.kind === "approve" ? permissions : {}, scope: "turn" }));
    }
    case "item/tool/requestUserInput": {
      const questions = z.array(questionSchema).parse(params.questions).map((question) => ({
        id: question.id, text: question.question, secret: question.isSecret,
        ...(question.options ? { options: question.options.map(({ label }) => label) } : {}),
      }));
      return ask({
        kind: "question", blocking: z.boolean().optional().parse(params.isBlocking) ?? true,
        title: "Codex needs input", questions,
      }, (decision) => ({
        answers: decision.kind === "answer"
          ? Object.fromEntries(questions
            .filter(({ id }) => Object.hasOwn(decision.answers, id))
            .map(({ id }) => [id, { answers: [decision.answers[id]] }]))
          : {},
      }));
    }
  }
}
