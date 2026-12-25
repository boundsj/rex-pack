// Codex app-server requests: what to ask a person and how to answer. Matching and policy logging stay in codex.ts.
import { z } from "zod";
import type { ApprovalPersist, Decision, RequestDraft } from "../protocol/session.ts";

export function threadConfig(boardQuestions = false) {
  return {
    "sandbox_workspace_write.network_access": false,
    ...(boardQuestions ? { "features.default_mode_request_user_input": true } : {}),
  };
}

const text = z.string();
const optionalText = text.nullish();
const object = z.record(text, z.unknown());
const id = text.min(1);
const label = z.object({ label: text });
const questionSchema = z.object({ id, question: text, isSecret: z.boolean(), options: z.array(label).nullish() });
const scopeFields = z.object({ network: object.nullish(), fileSystem: object.nullish() });
const formShape = { type: z.literal("object"), properties: z.strictObject({}) };
const emptyForm = z.strictObject({ ...formShape, required: z.tuple([]).nullish(), $schema: optionalText });
const persistField = z.union([text, z.array(text)]).nullish();
const appKind = { codex_approval_kind: z.literal("mcp_tool_call"), connector_id: z.literal("computer-use") };
const appMeta = z.object({
  ...appKind,
  tool_name: id,
  tool_params: z.object({ app: id }),
  subtitle: optionalText,
  persist: persistField,
  allowPersistentApproval: z.boolean().nullish(),
});
const appServer = z.enum(["cua_repl", "node_repl", "computer-use"]);
const computerUseApproval = z.object({
  serverName: appServer,
  mode: z.literal("form"),
  message: id,
  requestedSchema: emptyForm,
  _meta: appMeta,
});

export const mcpElicitation = "mcpServer/elicitation/request";
type ItemApproval = `item/${"commandExecution" | "fileChange" | "permissions"}/requestApproval`;
export type ApprovalMethod = ItemApproval | "item/tool/requestUserInput" | typeof mcpElicitation;
const APPROVAL = /^item\/((commandExecution|fileChange|permissions)\/requestApproval|tool\/requestUserInput)$/;
export const isApprovalMethod = (method: string): method is ApprovalMethod =>
  method === mcpElicitation || APPROVAL.test(method);

type RequestDetails = Omit<RequestDraft, "nativeId" | "method" | "nativeTurnId">;
/** "ask": ask a person, then answer with reply(decision). "policy": answer now; the caller logs it. */
type RequestPlan =
  | { type: "ask"; details: RequestDetails; reply(decision: Decision): unknown }
  | { type: "policy"; reply: unknown; notice: string };

const verdict = (decision: Decision) =>
  decision.kind === "approve" ? "accept" : decision.kind === "cancel" ? "cancel" : "decline";
const approvalReply = (decision: Decision) => ({ decision: verdict(decision) });
const declined = (notice: string, reply: unknown): RequestPlan => ({ type: "policy", reply, notice });
type Loose = { [K in keyof RequestDetails]?: RequestDetails[K] | null | undefined };
const ask = (details: Loose, reply: (decision: Decision) => unknown): RequestPlan => {
  const kept = Object.entries({ blocking: true, ...details }).filter(([, value]) => value != null);
  return { type: "ask", details: Object.fromEntries(kept) as RequestDetails, reply };
};

const PERSIST_ORDER: readonly ApprovalPersist[] = ["session", "always"];
function advertisedPersist(meta: z.infer<typeof appMeta>): ApprovalPersist[] {
  const raw = typeof meta.persist === "string" ? [meta.persist] : (meta.persist ?? []);
  const offered = new Set<ApprovalPersist>();
  for (const value of raw) {
    const lower = value.toLowerCase();
    if (lower === "session") offered.add("session");
    else if (lower === "always") offered.add("always");
  }
  if (meta.allowPersistentApproval) offered.add("always");
  return PERSIST_ORDER.filter((scope) => offered.has(scope));
}

/** Throws on a malformed payload, whether or not the request belongs to the active turn. */
export function planRequest(
  method: ApprovalMethod,
  params: Record<string, unknown>,
  filePathsFor: (itemId: string) => string[] | undefined,
): RequestPlan {
  if (method === mcpElicitation) {
    const app = computerUseApproval.safeParse(params);
    const reply = { action: "decline", content: null, _meta: null };
    if (!app.success) return declined("Codex MCP elicitation declined by policy", reply);
    const { tool_params, tool_name, subtitle } = app.data._meta;
    const persist = advertisedPersist(app.data._meta);
    const reason = [tool_params.app, tool_name, subtitle].filter(Boolean).join(" · ");
    const scope = persist.length ? { persist } : ({ scope: "call" } as const);
    const details = { kind: "permission", ...scope, title: app.data.message, reason } as const;
    return ask(details, (d) => ({
      action: verdict(d),
      content: d.kind === "approve" ? {} : null,
      _meta: d.kind === "approve" && d.persist ? { persist: d.persist } : null,
    }));
  }
  const given = optionalText.parse(params.reason);
  const reason = (...extra: unknown[]) => [given, ...extra].filter(Boolean).join("\n") || null;
  if (method === "item/commandExecution/requestApproval") {
    const available = z.array(z.unknown()).nullish().parse(params.availableDecisions);
    if (available && !available.includes("accept")) {
      return declined("Codex command declined because it offers no one-time approval.", { decision: "decline" });
    }
    const extra = [params.additionalPermissions, params.networkApprovalContext].filter((part) => part != null);
    const title = params.kind === "writeStdin" ? "Send terminal input" : "Run command";
    const [command, cwd] = [optionalText.parse(params.command), optionalText.parse(params.cwd)];
    const why = reason(...extra.map((part) => JSON.stringify(part)));
    return ask({ kind: "command", title, command, cwd, reason: why }, approvalReply);
  }
  if (method === "item/fileChange/requestApproval") {
    const paths = filePathsFor(id.parse(params.itemId));
    const grantRoot = optionalText.parse(params.grantRoot);
    const why = reason(grantRoot ? `Provider requested root: ${grantRoot}` : null);
    return ask({ kind: "file_change", title: "Change files", paths, reason: why }, approvalReply);
  }
  if (method === "item/permissions/requestApproval") {
    const profile = scopeFields.parse(params.permissions);
    const permissions = Object.fromEntries(Object.entries(profile).filter(([, value]) => value != null));
    const title = `Grant permissions for the rest of this turn: ${JSON.stringify(permissions)}`;
    const details = {
      kind: "permission",
      scope: "turn",
      title,
      cwd: text.parse(params.cwd),
      reason: reason(),
    } as const;
    return ask(details, (d) => ({ permissions: d.kind === "approve" ? permissions : {}, scope: "turn" }));
  }
  const toQuestion = ({ id, question, isSecret, options }: z.infer<typeof questionSchema>) =>
    Object.assign({ id, text: question, secret: isSecret }, options ? { options: options.map((o) => o.label) } : {});
  const questions = z.array(questionSchema).parse(params.questions).map(toQuestion);
  const blocking = z.boolean().optional().parse(params.isBlocking) ?? true;
  return ask({ kind: "question", blocking, title: "Codex needs input", questions }, (d) => {
    const answers = d.kind === "answer" ? d.answers : {};
    const answered = questions.filter((q) => Object.hasOwn(answers, q.id));
    return { answers: Object.fromEntries(answered.map((q) => [q.id, { answers: [answers[q.id]] }])) };
  });
}
