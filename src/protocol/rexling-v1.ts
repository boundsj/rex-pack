import { z } from "zod";
import { PROVIDER_IDS } from "./common.ts";
import {
  Base64Url32,
  Base64Url64,
  Bid,
  buildWireError,
  Choice,
  CursorToken,
  IdToken,
  jsonByteLength,
  KNOWN_CANCEL_STATUSES,
  KNOWN_CATALOG_KINDS,
  KNOWN_DECISION_OUTCOMES,
  KNOWN_DECISION_STATES,
  KNOWN_DELIVERY_MODES,
  KNOWN_FOLDER_STATES,
  KNOWN_GAP_REASONS,
  KNOWN_GAP_REFRESHES,
  KNOWN_HISTORY_COVERAGES,
  KNOWN_INDEX_CHANGES,
  KNOWN_ITEM_ROLES,
  KNOWN_PLAN_USAGE_FLAGS,
  KNOWN_PLAN_USAGE_STATUSES,
  KNOWN_RECEIPT_EVIDENCES,
  KNOWN_RECEIPT_STATUSES,
  KNOWN_REQUEST_KINDS,
  KNOWN_REQUEST_SCOPES,
  KNOWN_SANDBOX_EVIDENCES,
  KNOWN_SDK_STATES,
  KNOWN_SERVICE_STATES,
  KNOWN_SIGN_IN_STATES,
  KNOWN_START_STATUSES,
  KNOWN_THREAD_STATES,
  KNOWN_TOKENS_STATUSES,
  KNOWN_TOOL_KINDS,
  KNOWN_TOOL_STATUSES,
  KNOWN_TUNNEL_SUPPORTS,
  KNOWN_TURN_END_STATUSES,
  KNOWN_TURN_STATES,
  KNOWN_USAGE_WINDOW_KINDS,
  MAX_ANSWER_BYTES,
  MAX_DECISION_BYTES,
  MAX_HISTORY_MAX_BYTES,
  MIN_HISTORY_MAX_BYTES,
  NonEmptyUnicodeString,
  NonNegInt,
  nullableInput,
  openEnum,
  PageToken,
  Path,
  Pos,
  PromptText,
  Sid,
  Time,
  UnicodeString,
  Uuid,
  Wid,
  WireError,
} from "./rexling-v1-frames.ts";

export * from "./rexling-v1-frames.ts";

export const REXLING_GRANT_SCOPE_VERSION = 1;
export const REXLING_V1_PERMISSIONS = ["threads.read", "threads.act_with_project_trust"] as const;
export type GrantScopeVersion = typeof REXLING_GRANT_SCOPE_VERSION;
export type GrantPermission = (typeof REXLING_V1_PERMISSIONS)[number];

export const GrantScope = z.object({
  scopeVersion: z.literal(REXLING_GRANT_SCOPE_VERSION),
  permissions: z.tuple([z.literal(REXLING_V1_PERMISSIONS[0]), z.literal(REXLING_V1_PERMISSIONS[1])]),
});

export const ProviderRequest = z.enum(PROVIDER_IDS);
export type ProviderRequest = z.infer<typeof ProviderRequest>;
export const ProviderResponse = openEnum(PROVIDER_IDS);

const str = UnicodeString;
const optStr = str.nullable();
const optId = IdToken.nullable();
const optTime = Time.nullable();
const optUuid = Uuid.nullable();
const optChoice = Choice.nullable();
const optPos = Pos.nullable();
const optNonNeg = NonNegInt.nullable();
const optBool = z.boolean().nullable();
const idList = z.array(IdToken);
const strList = z.array(str);
const choiceList = z.array(Choice);
const obj = z.object;
const strict = z.strictObject;
const rec = z.record(z.string(), z.unknown());

export const Challenge = obj({
  version: Pos,
  hostId: IdToken,
  accountId: IdToken,
  deviceId: IdToken,
  connectionId: IdToken,
  algorithm: z.literal("Ed25519"),
  nonce: Base64Url32,
  expiresAt: Time,
});
export type Challenge = z.infer<typeof Challenge>;

export const Peer = obj({ version: str, apiRevision: NonNegInt });
export type Peer = z.infer<typeof Peer>;
export const Caps = obj({ features: idList, maxFrameBytes: Pos, maxPromptBytes: Pos, maxDecisionBytes: Pos });
export type Caps = z.infer<typeof Caps>;

export const Status = obj({
  state: openEnum(KNOWN_SERVICE_STATES),
  installedVersion: optStr,
  runningVersion: optStr,
  versions: z.array(Pos),
  capabilities: Caps,
  hostId: optId,
  accountId: optId,
  rexCli: Peer.nullable(),
  rexServer: Peer.nullable(),
  tunnel: openEnum(KNOWN_TUNNEL_SUPPORTS),
  login: z.boolean(),
  monitoring: z.boolean(),
  providers: z.boolean().optional(),
  missing: idList,
  recovery: strList,
});
export type Status = z.infer<typeof Status>;

export const Readiness = obj({
  provider: ProviderResponse,
  installed: optBool,
  signIn: openEnum(KNOWN_SIGN_IN_STATES),
  sdk: openEnum(KNOWN_SDK_STATES),
  ready: z.boolean(),
  reason: optId,
  actions: idList,
  catalog: openEnum(KNOWN_CATALOG_KINDS),
  checkedAt: optTime,
  recovery: strList,
});
export type Readiness = z.infer<typeof Readiness>;

export const Model = obj({ id: Choice, label: str, isDefault: z.boolean(), efforts: choiceList, speeds: choiceList });
export type Model = z.infer<typeof Model>;
export const Selection = obj({ model: optChoice, effort: optChoice, speed: optChoice });
export type Selection = z.infer<typeof Selection>;
const DEFAULT_SELECTION: Selection = { model: null, effort: null, speed: null };

export const SelectionRequest = strict({
  model: nullableInput(Choice),
  effort: nullableInput(Choice),
  speed: nullableInput(Choice),
})
  .nullable()
  .optional()
  .transform((value) => value ?? { ...DEFAULT_SELECTION });
export type SelectionRequest = z.output<typeof SelectionRequest>;

export const NewSessionPlacement = strict({ kind: z.literal("new_session"), label: nullableInput(Choice) });
export const NewPanePlacement = strict({
  kind: z.literal("new_pane"),
  sessionId: Sid,
  windowId: nullableInput(Wid),
  splitFrom: nullableInput(Bid),
});
export const Placement = z.discriminatedUnion("kind", [NewSessionPlacement, NewPanePlacement]);
export type Placement = z.output<typeof Placement>;
export const PlacementRequest = Placement.nullable()
  .optional()
  .transform((value): Placement => value ?? { kind: "new_session", label: null });

export const UsageWindow = obj({
  id: IdToken,
  label: str,
  kind: openEnum(KNOWN_USAGE_WINDOW_KINDS),
  durationMins: z.number().finite().nullable(),
  scope: optStr,
  usedPercent: z.number().finite(),
  leftPercent: z.number().finite(),
  resetsAt: optTime,
});
export type UsageWindow = z.infer<typeof UsageWindow>;

export const PlanUsage = obj({
  provider: ProviderResponse,
  status: openEnum(KNOWN_PLAN_USAGE_STATUSES),
  plan: optStr,
  source: optStr,
  readAt: optTime,
  asOf: optTime,
  flags: z.array(openEnum(KNOWN_PLAN_USAGE_FLAGS)),
  reason: optId,
  windows: z.array(UsageWindow),
});
export type PlanUsage = z.infer<typeof PlanUsage>;

export const Tokens = obj({
  status: openEnum(KNOWN_TOKENS_STATUSES),
  source: optStr,
  observedAt: optTime,
  input: optNonNeg,
  output: optNonNeg,
  cachedInput: optNonNeg,
  cacheWrite: optNonNeg,
  inputIncludesCached: optBool,
  reason: optId,
});
export type Tokens = z.infer<typeof Tokens>;

const TargetFields = { readerId: Uuid, binding: Pos };
const MutationFields = { operationId: Uuid };
const TargetMutation = { ...TargetFields, ...MutationFields };
const DecisionTarget = { ...TargetFields, requestId: Uuid, seq: Pos };
const DecisionMutation = { ...DecisionTarget, ...MutationFields };

export const TargetRequest = strict(TargetFields);
export type Target = z.output<typeof TargetRequest>;
export const TargetResponse = obj(TargetFields);
export const Folder = obj({ state: openEnum(KNOWN_FOLDER_STATES), project: Path, requestId: optUuid });
export type Folder = z.infer<typeof Folder>;

export const Thread = obj({
  readerId: Uuid,
  startId: Uuid,
  binding: Pos,
  metaRevision: NonNegInt,
  provider: ProviderResponse,
  title: optStr,
  project: Path,
  sessionId: Sid.nullable(),
  blockId: Bid.nullable(),
  conversationId: optId,
  state: openEnum(KNOWN_THREAD_STATES),
  reason: optId,
  requested: Selection,
  effective: Selection,
  activeTurnId: optId,
  lastActivityAt: Time,
  actions: idList,
  tokens: Tokens.exactOptional(),
});
export type Thread = z.infer<typeof Thread>;

export const Ref = obj({
  requestId: Uuid,
  seq: Pos,
  kind: openEnum(KNOWN_REQUEST_KINDS),
  turnId: optId,
  expiresAt: optTime,
});
export type Ref = z.infer<typeof Ref>;

export const Start = obj({
  startId: Uuid,
  status: openEnum(KNOWN_START_STATUSES),
  readerId: optUuid,
  binding: optPos,
  state: openEnum(KNOWN_THREAD_STATES).nullable(),
});
export type Start = z.infer<typeof Start>;

export const Receipt = obj({
  ...TargetMutation,
  turnId: optId,
  mode: openEnum(KNOWN_DELIVERY_MODES).nullable(),
  status: openEnum(KNOWN_RECEIPT_STATUSES),
  evidence: openEnum(KNOWN_RECEIPT_EVIDENCES).nullable(),
  reason: optId,
  updatedAt: Time,
});
export type Receipt = z.infer<typeof Receipt>;

export const Cancel = obj({ ...TargetMutation, turnId: IdToken, status: openEnum(KNOWN_CANCEL_STATUSES) });
export type Cancel = z.infer<typeof Cancel>;

export const Tool = obj({
  toolId: IdToken,
  name: str,
  title: str,
  kind: openEnum(KNOWN_TOOL_KINDS),
  status: openEnum(KNOWN_TOOL_STATUSES),
  summary: optStr,
  paths: strList,
  exitCode: z.int().exactOptional(),
  durationMs: NonNegInt.exactOptional(),
  progress: obj({ current: NonNegInt, total: optPos, label: optStr }).exactOptional(),
  lines: obj({ added: NonNegInt, removed: NonNegInt }).exactOptional(),
  tests: obj({
    passed: NonNegInt.exactOptional(),
    failed: NonNegInt.exactOptional(),
    skipped: NonNegInt.exactOptional(),
    total: NonNegInt.exactOptional(),
  }).exactOptional(),
  noMatches: z.boolean().exactOptional(),
});
export type Tool = z.infer<typeof Tool>;

export const Item = obj({
  itemId: IdToken,
  itemRevision: Pos,
  role: openEnum(KNOWN_ITEM_ROLES),
  text: str,
  partial: z.boolean(),
  truncated: z.boolean(),
  tool: Tool.nullable(),
  operationId: optUuid,
});
export type Item = z.infer<typeof Item>;

export const Turn = obj({ turnId: IdToken, state: openEnum(KNOWN_TURN_STATES), items: z.array(Item) });
export type Turn = z.infer<typeof Turn>;
export const Question = obj({ id: IdToken, text: str, options: strList, freeText: z.boolean(), secret: z.boolean() });
export type Question = z.infer<typeof Question>;

export const Detail = Ref.extend({
  title: str,
  reason: optStr,
  project: Path,
  cwd: Path.nullable(),
  method: str,
  command: optStr,
  paths: strList,
  input: rec.nullable(),
  inputComplete: z.boolean(),
  outsideSandbox: optBool,
  sandboxEvidence: openEnum(KNOWN_SANDBOX_EVIDENCES),
  scope: openEnum(KNOWN_REQUEST_SCOPES),
  questions: z.array(Question),
  allowed: idList,
  blockedReason: optId,
});
export type Detail = z.infer<typeof Detail>;
export const isWithinDecisionBudget = (detail: Detail): boolean => jsonByteLength(detail) <= MAX_DECISION_BYTES;

export const Decision = obj({
  ...DecisionTarget,
  operationId: optUuid,
  state: openEnum(KNOWN_DECISION_STATES),
  outcome: openEnum(KNOWN_DECISION_OUTCOMES).nullable(),
  current: Ref.nullable(),
});
export type Decision = z.infer<typeof Decision>;

const AnswerList = z
  .array(strict({ id: IdToken, value: NonEmptyUnicodeString }))
  .min(1)
  .superRefine((entries, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < entries.length; i++) {
      const id = entries[i]!.id;
      if (seen.has(id)) ctx.addIssue({ code: "custom", path: [i, "id"], message: `duplicate answer id: ${id}` });
      seen.add(id);
    }
    if (jsonByteLength(entries) > MAX_ANSWER_BYTES) {
      ctx.addIssue({ code: "custom", message: `answers exceed ${MAX_ANSWER_BYTES} bytes` });
    }
  });

const EmptyParams = strict({});
const Versions = z.array(Pos).min(1).max(32);

export const METHOD_SCHEMAS = {
  hello: {
    params: obj({
      versions: Versions,
      anchor: z.never().optional(),
      deviceId: IdToken,
      hostId: IdToken,
      accountId: IdToken,
      clientVersion: Choice,
    }),
    result: obj({ challenge: Challenge }),
  },
  auth: {
    params: strict({ signature: Base64Url64 }),
    result: obj({ version: Pos, connectionId: IdToken, hostId: IdToken, accountId: IdToken, capabilities: Caps }),
  },
  status: { params: EmptyParams, result: Status },
  capabilities: { params: EmptyParams, result: Caps },
  ping: { params: EmptyParams, result: obj({ at: Time }) },
  "providers.list": {
    params: strict({ refresh: z.boolean(), provider: nullableInput(ProviderRequest) }),
    result: obj({ providers: z.array(Readiness) }),
  },
  "providers.models": {
    params: strict({
      provider: ProviderRequest,
      refresh: z.boolean(),
      page: nullableInput(PageToken),
      limit: Pos.max(100),
    }),
    result: obj({
      provider: ProviderResponse,
      catalog: openEnum(KNOWN_CATALOG_KINDS),
      models: z.array(Model),
      source: optStr,
      asOf: optTime,
      stale: z.boolean(),
      reason: optId,
      next: PageToken.nullable(),
    }),
  },
  "threads.start": {
    params: strict({
      ...MutationFields,
      provider: ProviderRequest,
      project: nullableInput(Path),
      placement: PlacementRequest,
      selection: SelectionRequest,
    }),
    result: Start,
  },
  "threads.check_start": {
    params: strict({ ...MutationFields, fenceIfMissing: z.boolean() }),
    result: obj({ start: Start.nullable() }),
  },
  "threads.list": {
    params: strict({ page: nullableInput(PageToken), limit: Pos.max(100), startId: nullableInput(Uuid) }),
    result: obj({ threads: z.array(Thread), next: PageToken.nullable(), cursor: CursorToken }),
  },
  "threads.attach": {
    params: strict({ ...TargetFields, sessionId: Sid, blockId: Bid }),
    result: obj({ thread: Thread, folder: Folder, pending: z.array(Ref), cursor: CursorToken }),
  },
  "threads.history": {
    params: strict({
      ...TargetFields,
      before: nullableInput(IdToken),
      limit: Pos.max(200),
      maxBytes: z.int().min(MIN_HISTORY_MAX_BYTES).max(MAX_HISTORY_MAX_BYTES),
    }),
    result: obj({
      turns: z.array(Turn),
      earlier: optId,
      coverage: openEnum(KNOWN_HISTORY_COVERAGES),
      reason: optId,
    }),
  },
  "threads.follow": {
    params: z.discriminatedUnion("scope", [
      strict({ scope: z.literal("index"), cursor: CursorToken }),
      strict({ scope: z.literal("thread"), ...TargetFields, cursor: CursorToken }),
    ]),
    result: obj({ subscriptionId: IdToken, cursor: CursorToken }),
  },
  "threads.unfollow": { params: strict({ subscriptionId: IdToken }), result: obj({ closed: z.boolean() }) },
  "threads.send": {
    params: strict({ ...TargetMutation, text: PromptText, activeTurnId: nullableInput(IdToken) }),
    result: Receipt,
  },
  "threads.check_delivery": {
    params: strict({ ...TargetMutation, fenceIfMissing: z.boolean() }),
    result: obj({ receipt: Receipt.nullable() }),
  },
  "threads.cancel": { params: strict({ ...TargetMutation, turnId: IdToken }), result: Cancel },
  "requests.get": { params: strict(DecisionTarget), result: Detail },
  "requests.approve": { params: strict(DecisionMutation), result: Decision },
  "requests.deny": { params: strict(DecisionMutation), result: Decision },
  "requests.answer": { params: strict({ ...DecisionMutation, answers: AnswerList }), result: Decision },
  "requests.check": { params: strict({ ...DecisionMutation, fenceIfOpen: z.boolean() }), result: Decision },
  "usage.get": {
    params: strict({ provider: ProviderRequest, refresh: z.boolean(), thread: nullableInput(TargetRequest) }),
    result: obj({ generatedAt: Time, plan: PlanUsage, thread: TargetResponse.nullable(), tokens: Tokens.nullable() }),
  },
} as const;

export type RexlingMethod = keyof typeof METHOD_SCHEMAS;
export const REXLING_V1_METHODS = Object.keys(METHOD_SCHEMAS) as RexlingMethod[];
export type MethodParams<M extends RexlingMethod> = z.output<(typeof METHOD_SCHEMAS)[M]["params"]>;
export type MethodResult<M extends RexlingMethod> = z.output<(typeof METHOD_SCHEMAS)[M]["result"]>;

export const EVENT_DATA_SCHEMAS = {
  "index.changed": obj({ change: openEnum(KNOWN_INDEX_CHANGES) }),
  "thread.changed": obj({
    state: openEnum(KNOWN_THREAD_STATES),
    reason: optId,
    activeTurnId: optId,
    effective: Selection,
    actions: idList,
  }),
  "turn.started": obj({ turnId: IdToken, operationId: optUuid }),
  "item.upsert": obj({ turnId: IdToken, item: Item }),
  "text.delta": obj({
    turnId: IdToken,
    itemId: IdToken,
    baseItemRevision: NonNegInt,
    itemRevision: Pos,
    text: str,
  }).refine((d) => d.itemRevision > d.baseItemRevision, "itemRevision must exceed baseItemRevision"),
  "delivery.changed": Receipt,
  "request.opened": Ref,
  "request.changed": Decision,
  "folder.changed": Folder,
  "turn.ended": obj({ turnId: IdToken, status: openEnum(KNOWN_TURN_END_STATUSES), reason: optId, speed: optChoice }),
  warning: obj({ code: IdToken, message: str }),
  "usage.changed": Tokens,
  gap: obj({ reason: openEnum(KNOWN_GAP_REASONS), refresh: openEnum(KNOWN_GAP_REFRESHES) }),
} as const;

export type RexlingEventType = keyof typeof EVENT_DATA_SCHEMAS;
export const REXLING_V1_EVENT_TYPES = Object.keys(EVENT_DATA_SCHEMAS) as RexlingEventType[];
export type EventData<T extends RexlingEventType> = z.output<(typeof EVENT_DATA_SCHEMAS)[T]>;

export const RawRpcRequestFrame = strict({ id: IdToken, method: IdToken, params: rec });
export const HelloOffer = RawRpcRequestFrame.extend({
  method: z.literal("hello"),
  params: obj({ versions: Versions }),
});
export type RawRpcRequestFrame = z.infer<typeof RawRpcRequestFrame>;
export const RpcResultFrame = strict({ id: IdToken, result: rec });
export type RpcResultFrame = z.infer<typeof RpcResultFrame>;
export const RpcErrorFrame = strict({ id: IdToken, error: WireError });
export type RpcErrorFrame = z.infer<typeof RpcErrorFrame>;

export const WireEvent = obj({
  subscriptionId: IdToken,
  cursor: CursorToken,
  at: Time,
  type: IdToken,
  readerId: optUuid,
  binding: optPos,
  metaRevision: optNonNeg,
  data: rec,
}).superRefine((ev, ctx) => {
  const nullCount = Number(ev.readerId === null) + Number(ev.binding === null) + Number(ev.metaRevision === null);
  if (nullCount !== 0 && nullCount !== 3) {
    ctx.addIssue({ code: "custom", message: "readerId, binding, and metaRevision must be all null or all present" });
  }
  if (nullCount === 3 && ev.type !== "gap" && Object.hasOwn(EVENT_DATA_SCHEMAS, ev.type)) {
    ctx.addIssue({ code: "custom", message: `event ${ev.type} requires readerId, binding, and metaRevision` });
  }
});
export type WireEvent = z.infer<typeof WireEvent>;
export const EventFrame = strict({ event: WireEvent });
export type EventFrame = z.infer<typeof EventFrame>;
export const HeartbeatFrame = strict({ heartbeat: strict({ at: Time }) });
export type HeartbeatFrame = z.infer<typeof HeartbeatFrame>;

export type ParsedRpcRequest =
  | { ok: true; id: string; method: RexlingMethod; params: MethodParams<RexlingMethod> }
  | { ok: false; id: string | null; error: WireError };

export const isRexlingMethod = (method: string): method is RexlingMethod => Object.hasOwn(METHOD_SCHEMAS, method);
export const isRexlingEventType = (type: string): type is RexlingEventType => Object.hasOwn(EVENT_DATA_SCHEMAS, type);

export function parseRpcRequest(raw: unknown): ParsedRpcRequest {
  const env = RawRpcRequestFrame.safeParse(raw);
  if (!env.success) {
    return { ok: false, id: null, error: buildWireError("invalid_request", "Malformed RPC request envelope.") };
  }
  const { id, method, params } = env.data;
  if (!isRexlingMethod(method)) {
    return { ok: false, id, error: buildWireError("unsupported_method", `Unsupported method: ${method}.`) };
  }
  const parsed = METHOD_SCHEMAS[method].params.safeParse(params);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const detail = issue ? `${issue.path.join(".") || "params"}: ${issue.message}` : "Invalid parameters";
    return { ok: false, id, error: buildWireError("invalid_request", `Invalid params for ${method}: ${detail}.`) };
  }
  return { ok: true, id, method, params: parsed.data };
}

export const parseMethodResult = <M extends RexlingMethod>(method: M, raw: unknown): MethodResult<M> =>
  METHOD_SCHEMAS[method].result.parse(raw) as MethodResult<M>;

export type ParsedEvent =
  | { known: true; type: RexlingEventType; event: WireEvent; data: EventData<RexlingEventType> }
  | { known: false; type: string; event: WireEvent; data: Record<string, unknown> };

export function parseEvent(raw: unknown): ParsedEvent {
  const event = WireEvent.parse(raw);
  if (!isRexlingEventType(event.type)) return { known: false, type: event.type, event, data: event.data };
  return { known: true, type: event.type, event, data: EVENT_DATA_SCHEMAS[event.type].parse(event.data) };
}

export type ParsedWireFrame =
  | { kind: "request"; frame: RawRpcRequestFrame }
  | { kind: "result"; frame: RpcResultFrame }
  | { kind: "error"; frame: RpcErrorFrame }
  | { kind: "event"; frame: EventFrame }
  | { kind: "heartbeat"; frame: HeartbeatFrame };

export function parseWireFrame(raw: unknown): ParsedWireFrame {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("Wire frame must be an object");
  if ("heartbeat" in raw) return { kind: "heartbeat", frame: HeartbeatFrame.parse(raw) };
  if ("event" in raw) return { kind: "event", frame: EventFrame.parse(raw) };
  if ("method" in raw) return { kind: "request", frame: RawRpcRequestFrame.parse(raw) };
  if ("error" in raw) return { kind: "error", frame: RpcErrorFrame.parse(raw) };
  if ("result" in raw) return { kind: "result", frame: RpcResultFrame.parse(raw) };
  throw new Error("Unrecognized wire frame envelope");
}
