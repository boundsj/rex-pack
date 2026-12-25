import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { loadConfig } from "../config.ts";
import { layoutLock } from "../lifecycle.ts";
import { safeErrorMessage, sendJob } from "../ops.ts";
import type { Placement } from "../protocol/layout.ts";
import { cliRex, inspectBlock } from "../rex.ts";
import { sanitizeText } from "../secrets.ts";
import { type Job, Store } from "../store.ts";
import { writeFileAtomic } from "../sys/fs.ts";
import { boardCall, hideBlock, layoutSupported, placement, placements, revealBlock } from "../sys/rex-layout.ts";
import { singleLine } from "../ui/format.ts";
import { managedPath, viewerPath } from "./open.ts";
import { boardLabel, type ConsoleRow, reader } from "./read.ts";

function source(store: Store, state: string, parent: string, session: string, viewer: string) {
  const readJob = reader(state);
  const reveals = new Set<string>();
  const inScope = (job: Job) =>
    (job.worker_parent ?? job.parent_block) === parent && (!job.worker_session || job.worker_session === session);
  const seen = new Map<string, { block: string; where: Placement; epoch: number | null }>();
  async function read(): Promise<ConsoleRow[]> {
    const inventory = await placements(session);
    const rows = store
      .list()
      .filter((j) => inScope(j) && j.transport === "host" && existsSync(managedPath(state, j.id)));
    const live = rows.filter((j) => j.block_id || j.status === "launching");
    const recent = rows.filter((j) => !j.block_id && j.status !== "launching").slice(-5);
    seen.clear();
    return [...live, ...recent].map((job) => {
      const block = job.block_id;
      const where = block ? (inventory.get(block) ?? "unknown") : "unknown";
      const content = readJob(job);
      if (block && content.status !== "Stale") seen.set(job.id, { block, where, epoch: job.host_epoch });
      return {
        id: job.id,
        epoch: job.host_epoch,
        label: boardLabel(job),
        model: job.model,
        ...content,
        placement: where,
        revealed: !!block && reveals.has(block),
      };
    });
  }
  async function toggle(id: string) {
    const before = seen.get(id);
    if (!before || before.where === "unknown") throw new Error("Refresh the selected worker first");
    const release = await layoutLock({ stateDir: state });
    try {
      const { block, where } = before;
      const job = store.get(id);
      if (
        !inScope(job) ||
        job.block_id !== block ||
        job.host_epoch !== before.epoch ||
        [viewer, parent].includes(block)
      )
        throw new Error("Worker changed. Refresh first.");
      if (!(await layoutSupported()) || (await placement(session, block)) !== where)
        throw new Error("Placement changed or unavailable");
      const consolePane = await inspectBlock(viewer);
      if (consolePane.status !== "open" || consolePane.sessionId !== session || !consolePane.windowId)
        throw new Error("Cannot verify console");
      if (where === "detached") {
        await revealBlock(session, block, viewer);
        const placed = await inspectBlock(block);
        if (placed.status !== "open" || placed.windowId !== consolePane.windowId) throw new Error("Reveal unconfirmed");
        reveals.add(block);
        return "Use the worker terminal. Enter here hides it.";
      }
      const current = await inspectBlock(block);
      if (!reveals.has(block) || current.status !== "open" || current.windowId !== consolePane.windowId)
        throw new Error("Worker moved. Leaving it visible.");
      await hideBlock(session, block);
      if ((await placement(session, block)) !== "detached") throw new Error("Hide unconfirmed");
      reveals.delete(block);
      return "Worker hidden";
    } finally {
      release();
    }
  }
  return { read, toggle };
}

const intent = z.object({
  id: z.string(),
  epoch: z.number(),
  action: z.enum(["show", "hide", "reply", "answer"]),
  text: z.string().max(8000).optional(),
  seq: z.number().optional(),
});
const response = z.object({ ok: z.literal(true), intent: intent.optional() });
const clean = (s: string) => singleLine(sanitizeText(s));
function snapshot(rows: ConsoleRow[]) {
  return rows.map((r) => ({
    ...r,
    label: clean(r.label),
    model: clean(r.model),
    activity: clean(r.activity).slice(0, 500),
    detail: r.detail.slice(0, 180).map((line) => clean(line).slice(0, 600)),
  }));
}

async function main() {
  const [state, parent, session, viewer] = process.argv.slice(2);
  if (!state || !parent || !session || !viewer) throw new Error("Missing console context");
  const store = new Store(join(state, "jobs.sqlite"));
  const data = source(store, state, parent, session, viewer);
  const ctx = {
    store,
    stateDir: state,
    parentBlock: parent,
    config: loadConfig(),
    rex: cliRex(parent),
    owns: (j: Job) => j.worker_parent === parent && j.worker_session === session,
  };
  async function act(input: z.infer<typeof intent>, rows: ConsoleRow[]) {
    const { id, epoch, action, text, seq } = input;
    const row = rows.find((r) => r.id === id && r.epoch === epoch);
    if (!row || store.get(id).host_epoch !== epoch || row.status === "Stale")
      throw new Error("Worker changed. Refresh first.");
    if (action === "show" || action === "hide") {
      if (row.placement !== (action === "show" ? "detached" : "placed")) throw new Error("Placement changed");
      return data.toggle(id);
    }
    if (action === "answer") {
      const request = row.request;
      const block = store.get(id).block_id;
      if (!request?.inline || request.seq !== seq || !block || row.placement !== "detached" || !text?.trim())
        throw new Error("Request changed. Reopen the worker.");
      if (row.status !== "Question" && text !== "allow" && text !== "deny") throw new Error("Type allow or deny");
      const send = await ctx.rex.prepareSubmit?.(block, `/pack-answer ${request.id} ${seq} ${JSON.stringify(text)}`);
      if (!send) throw new Error("Use the worker terminal for this request.");
      if (!session || store.get(id).block_id !== block || (await placement(session, block)) !== "detached")
        throw new Error("Worker changed. Reopen it.");
      await send();
      return "Response submitted";
    }
    if (!row.request && !seq && text) await sendJob(ctx, id, text);
    else throw new Error("Open the worker to respond.");
    return `Sent · ${row.label}`;
  }
  let registered = false;
  let notice = "";
  try {
    for (;;) {
      const rows = await data.read().catch(async (error: unknown) => {
        if (!registered) throw error;
        notice = "Could not refresh · retrying";
        await sleep(1000);
        return null;
      });
      if (!rows) {
        if ((await inspectBlock(viewer)).status === "gone") return;
        continue;
      }
      const reply = response.parse(await boardCall(session, viewer, { parent, rows: snapshot(rows), notice }));
      if (!registered) {
        writeFileAtomic(viewerPath(state, parent), JSON.stringify(viewer));
        registered = true;
      }
      notice = "";
      if (reply.intent) {
        try {
          notice = await act(reply.intent, rows);
        } catch (error) {
          notice = clean(safeErrorMessage(error));
        }
      } else await sleep(1000);
    }
  } finally {
    store.close();
  }
}
if (import.meta.main) await main();
