import {
  buildWireError,
  Cancel,
  Detail,
  isWithinDecisionBudget,
  type KnownErrorCode,
  type MethodParams,
  Receipt,
  type Target,
} from "../protocol/rexling-v1.ts";
import { type LiveWorker, threadUnavailable } from "./live-worker.ts";
import { cancelStatus, decisionState, refusal, sendEvidence, sendStatus } from "./mutation-results.ts";
import type { MutationStore } from "./mutation-store.ts";
import { Action, answerTag, textTag } from "./worker-actions.ts";

type Check = MethodParams<"requests.check">;
type Delivery = MethodParams<"threads.check_delivery">;
type Answer = Extract<Action, { method: "requests.approve" | "requests.deny" | "requests.answer" }>;
type Result = { result: object } | { error: ReturnType<typeof buildWireError> };
type Checked = NonNullable<ReturnType<MutationStore["read"]>>;
function error(code: KnownErrorCode, operationId?: string, currentSeq?: number) {
  return {
    error: buildWireError(code, code === "trust_required" ? "Review the folder first." : "Reader action refused.", {
      ...(operationId ? { operationId } : {}),
      ...(currentSeq ? { currentSeq } : {}),
    }),
  };
}
const conflict = (id: string) => error("operation_scope_conflict", id);
function notify(worker: LiveWorker | undefined, checked: Pick<Checked, "result" | "owner">) {
  worker?.publish("request.changed", checked.result, checked.owner);
  return { result: checked.result };
}

export function mutationStream(
  store: MutationStore,
  device: string,
  attached: Map<string, LiveWorker>,
  live: Map<string, LiveWorker>,
) {
  const presented = new Set<string>();
  const key = ({ readerId, binding, requestId, seq }: MethodParams<"requests.get">) =>
    [readerId, binding, requestId, seq].join(":");
  const { checkDelivery, check, prior } = recovery(store, device, live);
  const run = actions(store, device, live, prior, presented, key);
  return async (method: string, params: Target, current: () => boolean) => {
    if (method === "threads.check_delivery") return checkDelivery(params as Delivery);
    if (method === "requests.check") return check(params as Check);
    const action = Action.parse({ method, params });
    const worker = live.get(params.readerId);
    const attempt = prior(action);
    if (attempt) {
      if ("result" in attempt && action.method === "requests.answer" && !store.tags.has(action.params.operationId)) {
        const { operationId, answers } = action.params;
        const tag = await worker?.query({ method: "tag", operationId });
        // Without either in-memory copy only requests.check can recover the decision safely.
        if (typeof tag !== "string")
          return {
            error: buildWireError("operation_scope_conflict", "Use requests.check for this operation.", {
              operationId,
              recovery: "refresh_thread",
            }),
          };
        if (tag !== answerTag(answers)) return conflict(operationId);
        store.tags.set(operationId, tag);
      }
      if (
        "result" in attempt &&
        action.method === "threads.send" &&
        worker &&
        !store.tags.has(action.params.operationId)
      ) {
        const tag = await worker.query({ method: "tag", operationId: action.params.operationId });
        if (typeof tag === "string" && tag !== textTag(action.params.text)) return conflict(action.params.operationId);
      }
      return attempt;
    }
    if (!worker || worker !== attached.get(params.readerId) || worker.current.binding !== params.binding)
      return threadUnavailable;
    return worker.serialize(action, () => run(worker, action, current));
  };
}
function recovery(store: MutationStore, device: string, live: Map<string, LiveWorker>) {
  function checkDelivery(p: Delivery) {
    const prior = store.operation(p.operationId);
    if (prior)
      return prior.method === "threads.send" && prior.readerId === p.readerId
        ? { result: { receipt: Receipt.parse(prior) } }
        : conflict(p.operationId);
    if (!p.fenceIfMissing) return { result: { receipt: null } };
    if (!store.known(p)) return error("stale_binding", p.operationId);
    const receipt = store.reserveSend(p, device);
    live.get(p.readerId)?.publish("delivery.changed", receipt);
    return { result: { receipt } };
  }
  function check(p: Check) {
    const op = store.operation(p.operationId);
    if (
      op &&
      (op.readerId !== p.readerId || op.binding !== p.binding || op.requestId !== p.requestId || op.seq !== p.seq)
    )
      return conflict(p.operationId);
    const checked = store.read(p);
    if (!checked) return error("stale_request", p.operationId);
    if (!p.fenceIfOpen || checked.result.state !== "open") return { result: checked.result };
    const row = store.latest(p, p.requestId);
    if (row?.expiresAt && Date.parse(row.expiresAt) <= Date.now()) {
      const expired = store.close(p, p.requestId, "expired")!;
      return notify(live.get(p.readerId), expired);
    }
    return notify(live.get(p.readerId), store.commit(p, device, "requests.check", null));
  }
  function prior(action: Action): Result | null {
    const { method, params: p } = action;
    const id = "operationId" in p ? p.operationId : undefined;
    const op = id && store.operation(id);
    if (op) {
      if (op.readerId !== p.readerId || op.binding !== p.binding) return conflict(op.operationId);
      if ("requestId" in p) {
        if (op.requestId !== p.requestId || op.seq !== p.seq) return conflict(op.operationId);
        if (op.method === "requests.check") return error("stale_request", id, store.latest(p, p.requestId)?.seq);
      }
      if (op.method !== method) return conflict(op.operationId);
      if (
        method === "requests.answer" &&
        store.tags.has(p.operationId) &&
        store.tags.get(p.operationId) !== answerTag(p.answers)
      )
        return conflict(p.operationId);
      if (method === "threads.send") {
        if (
          op.reason !== "fenced_missing" &&
          ((op.mode === "steer" ? op.turnId : null) !== p.activeTurnId ||
            (store.tags.has(p.operationId) && store.tags.get(p.operationId) !== textTag(p.text)))
        )
          return conflict(op.operationId);
        return { result: Receipt.parse(op) };
      }
      if (method === "threads.cancel")
        return op.turnId === p.turnId
          ? { result: Cancel.parse({ ...op, status: op.status === "pending" ? "unknown" : op.status }) }
          : conflict(op.operationId);
    }
    if ("requestId" in p) {
      const checked = store.read(p);
      if (!checked || (checked.owner && checked.owner !== device)) return error("stale_request", id);
      const { state } = checked.result;
      if (state === "superseded") return error("stale_request", id, checked.currentSeq);
      if (op) return { result: checked.result };
      if (state === "expired") return error("request_expired", id);
      if (state !== "open") return error(checked.result.operationId ? "decision_conflict" : "stale_request", id);
    }
    return null;
  }
  return { checkDelivery, check, prior };
}
function actions(
  store: MutationStore,
  device: string,
  live: Map<string, LiveWorker>,
  prior: ReturnType<typeof recovery>["prior"],
  presented: Set<string>,
  key: (p: MethodParams<"requests.get">) => string,
) {
  async function apply(worker: LiveWorker, action: Exclude<Action, { method: "requests.get" }>) {
    const { method, params: p } = action;
    const dispatch = () => worker.query({ method: "action", action, deviceId: device, apply: true });
    if (method === "threads.send") {
      if (store.blocked(p) || worker.current.state === "cancelling") return error("busy", p.operationId);
      if (worker.current.activeTurnId !== p.activeTurnId)
        return error(p.activeTurnId ? "turn_changed" : "busy", p.operationId);
      const pending = store.reserveSend(p, device);
      store.tags.set(p.operationId, textTag(p.text));
      worker.publish("delivery.changed", pending);
      const reply = await dispatch();
      if (!store.pendingSend(p, p.operationId)) return { result: Receipt.parse(store.operation(p.operationId)) };
      const result = store.settleSend(pending, sendStatus(p.operationId, reply), false, sendEvidence(reply));
      worker.publish("delivery.changed", result);
      return { result };
    }
    if (method === "threads.cancel") {
      if (worker.current.activeTurnId !== p.turnId) return error("turn_changed", p.operationId);
      if (worker.current.state === "cancelling" || store.cancelling(p)) return error("busy", p.operationId);
      store.cancel(p, device);
      const reply = await dispatch();
      return {
        result: store.settleCancel(p, cancelStatus(reply, worker.current.activeTurnId !== p.turnId)),
      };
    }
    return decide(worker, action, dispatch);
  }
  async function decide(
    worker: LiveWorker,
    { method, params: p }: Answer,
    dispatch: () => Promise<unknown> | undefined,
  ) {
    if (method !== "requests.deny" && !presented.has(key(p))) return error("details_unavailable", p.operationId);
    const row = store.latest(p, p.requestId)!;
    if (row.expiresAt && Date.parse(row.expiresAt) <= Date.now()) return error("request_expired", p.operationId);
    const outcome = method === "requests.approve" ? "approve" : method === "requests.deny" ? "deny" : "answer";
    const committed = store.commit(p, device, method, outcome);
    if (method === "requests.answer") store.tags.set(p.operationId, answerTag(p.answers));
    const decline = row.kind === "folder" && outcome === "deny";
    if (decline) worker.fenceFolder();
    notify(worker, committed);
    let reply = await dispatch();
    if (decline && reply !== "ok") {
      worker.stop();
      if (decisionState(reply) === "unknown")
        reply = await worker.query({
          method: "reconcile",
          operationId: p.operationId,
          turnId: null,
          requestId: p.requestId,
        });
    }
    return notify(worker, store.settleDecision(p, decisionState(reply)));
  }
  async function run(worker: LiveWorker, action: Action, current: () => boolean): Promise<Result> {
    const { params: p } = action;
    const attempt = prior(action);
    if (attempt) return attempt;
    if (!current() || !(await worker.verified()) || !current()) return threadUnavailable;
    const fenced = prior(action);
    if (fenced) return fenced;
    if (store.declined(p)) return error("trust_required", "operationId" in p ? p.operationId : undefined);
    const reply = await worker.query({ method: "action", deviceId: device, action, apply: false });
    if (!current() || worker !== live.get(p.readerId)) return threadUnavailable;
    const raced = prior(action);
    if (raced) return raced;
    const refused = refusal.find((code) => code === reply);
    if (refused) return error(refused, "operationId" in p ? p.operationId : undefined);
    if (action.method === "requests.get") {
      const detail = Detail.safeParse(reply).data;
      if (
        !detail ||
        detail.requestId !== action.params.requestId ||
        detail.seq !== action.params.seq ||
        detail.project !== worker.current.project ||
        !isWithinDecisionBudget(detail)
      )
        return error("details_unavailable");
      if (detail.inputComplete && !detail.blockedReason) presented.add(key(action.params));
      return { result: detail };
    }
    if (reply !== "ok") return threadUnavailable;
    return apply(worker, action);
  }
  return run;
}
