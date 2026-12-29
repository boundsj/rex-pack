import type { Socket } from "node:net";
import { z } from "zod";
import { IdToken, METHOD_SCHEMAS, truncateItemText, Uuid } from "../protocol/rexling-v1.ts";
import { send } from "../sys/rexling-sockets.ts";
import { sanitizeMultiline, singleLine, stripTerminalEscapes, truncateWidth } from "../ui/format.ts";
import { WorkerHistory } from "./history.ts";
import { type LiveChange, loadFixture, ScriptedFixture } from "./scripted.ts";
import { Action, type Control, WorkerActions } from "./worker-actions.ts";

import type { WorkerProfile } from "./worker-provider.ts";

const request = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("attach"), id: Uuid, deviceId: IdToken }),
  z.strictObject({
    method: z.literal("history"),
    id: Uuid,
    deviceId: IdToken,
    params: METHOD_SCHEMAS["threads.history"].params,
  }),
  z.strictObject({ method: z.literal("watch") }),
  z.strictObject({ method: z.literal("stop") }),
  z.strictObject({ method: z.literal("action"), id: Uuid, deviceId: IdToken, action: Action, apply: z.boolean() }),
  z.strictObject({
    method: z.literal("reconcile"),
    id: Uuid,
    operationId: Uuid,
    turnId: IdToken.nullable(),
    requestId: Uuid.nullable(),
  }),
  z.strictObject({ method: z.literal("tag"), id: Uuid, operationId: Uuid }),
]);

function display(role: string, text: string) {
  process.stdout.write(`${singleLine(role)} · ${sanitizeMultiline(stripTerminalEscapes(text))}\n`);
}
function render(event: LiveChange) {
  switch (event.type) {
    case "text.delta":
      return display("assistant", event.data.text);
    case "item.upsert":
      return display(event.data.item.role, event.data.item.text);
    case "warning":
      return display("warning", event.data.message);
    default:
      return;
  }
}

export function workerReader(profile: WorkerProfile, bridge: boolean, valid: () => boolean) {
  const { paths, provider } = profile;
  const fixture = bridge
    ? ScriptedFixture.parse({ folder: { initialState: "request" } })
    : loadFixture(paths.home, process.env);
  const label = provider === "agy" ? "Antigravity" : provider === "pi" ? "Pi" : "Claude";
  const history = new WorkerHistory(fixture);
  const title =
    truncateWidth(singleLine(stripTerminalEscapes(truncateItemText(fixture.title ?? "", 1024, 4096).text)), 96) || null;
  const { liveEvents } = fixture;
  let next = 0;
  function open() {
    process.stdout.write(
      `Rexling · ${bridge ? "isolated" : "scripted"} ${label} · ${history.activeTurnId ? "working" : "idle"}\n`,
    );
    for (const { items } of fixture.turns) for (const item of items) display(item.role, item.text);
    fixture.turns = [];
  }

  let push: ((data: object) => void) | undefined;
  const missed: Control[] = [];
  function emit(event: LiveChange | Control) {
    if (!("data" in event)) {
      if (push) push({ control: event });
      else if (event.type === "closed") missed.push(event);
      return;
    }
    render(event);
    const change = history.apply(event);
    if (!change) return;
    const { type, data } = change;
    push?.({ change: { type, data } });
    if (type === "turn.started" || type === "turn.ended") push?.({ metadata: true });
  }
  const actions = new WorkerActions(profile, bridge, fixture, history, valid, emit);
  function connect(socket: Socket) {
    let position = 0;
    let timer: NodeJS.Timeout | undefined;
    push = (data) => send(socket, { position: ++position, ...data });
    socket.once("close", () => {
      push = undefined;
      clearTimeout(timer);
    });
    for (const event of missed.splice(0)) emit(event);
    actions.reconnect();
    function schedule() {
      const event = liveEvents[next];
      if (!event || timer || !socket.writable || actions.stopped) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (!socket.writable || actions.stopped) return;
        try {
          next++;
          emit(event);
          if (event.type !== "gap") schedule();
        } catch {
          socket.destroy();
        }
      }, event.delayMs ?? 0);
    }
    return (frame: unknown) => {
      const input = request.parse(frame);
      if (input.method === "watch") return schedule();
      if (input.method === "stop") return actions.stop("declined");
      const { id } = input;
      if (input.method === "tag") return send(socket, { id, result: actions.tags.get(input.operationId) ?? null });
      if (input.method === "reconcile")
        return send(socket, { id, result: actions.reconcile(input.operationId, input.turnId, input.requestId) });
      const device = input.deviceId;
      if (input.method === "action")
        return void actions
          .handle(device, input.action, input.apply)
          .then((result) => send(socket, { id, result }))
          .catch(() => socket.destroy());
      if (input.method === "history")
        return send(socket, {
          id,
          result: actions.folder(device).state === "trusted" ? history.page(input.params) : "trust_required",
        });
      const snapshot = actions.attach(device);
      send(socket, {
        id,
        result: { ...snapshot, title: snapshot.folder.state === "trusted" ? title : null, position },
      });
    };
  }
  return { open, connect, close: () => actions.shutdown(), feed: () => actions.feed() };
}
