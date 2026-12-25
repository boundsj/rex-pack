import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { hostDirectory } from "../host/state.ts";
import { defaultStateDir, layoutLock } from "../lifecycle.ts";
import { inspectBlock, type OpenPane, type Rex, workerPlacement } from "../rex.ts";
import { type Job, Store } from "../store.ts";
import { writeFileAtomic } from "../sys/fs.ts";
import { boardCall, HiddenLaunchRejected, nativeSupported, openBoard, openDetached } from "../sys/rex-layout.ts";

export function viewerPath(state: string, parent: string) {
  if (!/^block:[a-f0-9-]+$/i.test(parent)) throw new Error("Invalid console parent");
  return join(state, `console-${parent.slice(6)}.json`);
}

export function managedPath(state: string, id: string) {
  return join(hostDirectory(state, id), "consolidated");
}

function registered(path: string): string | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return typeof value === "string" && /^block:[a-f0-9-]+$/i.test(value) ? value : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function homeOf(parent: string, session?: string | null) {
  const home = await inspectBlock(parent);
  if (home.status !== "open" || !home.windowId || !home.sessionId || (session && session !== home.sessionId))
    throw new Error("The console needs a placed parent in the selected Rex session");
  return { session: home.sessionId, window: home.windowId };
}

// The caller holds layout.lock through the viewer handshake and the worker's create receipt.
async function ensureViewer(state: string, parent: string, session: string, window: string) {
  if (!(await nativeSupported())) throw new Error("Native rex-pack block unavailable. Check rex-pack doctor.");
  const path = viewerPath(state, parent);
  const existing = registered(path);
  if (existing) {
    const current = await inspectBlock(existing);
    if (current.status === "unknown") throw new Error("Cannot verify the existing console");
    if (current.status === "open") {
      if (current.sessionId !== session || current.windowId !== window)
        throw new Error("The worker console moved. Return it to the parent window or quit it first.");
      const health = await boardCall(session, existing);
      if (!health || typeof health !== "object" || !("parent" in health) || health.parent !== parent)
        throw new Error("Board is not responding");
      return existing;
    }
  }
  const file = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./main.ts" : "./main.js", import.meta.url));
  const block = await openBoard(session, parent);
  await openDetached(session, {
    command: process.execPath,
    args: [file, state, parent, session, block],
    dir: state,
    label: "rex-pack · Board service",
  });
  for (let n = 0; n < 100; n++) {
    if (registered(path) === block) return block;
    await sleep(50);
  }
  throw new Error("Console startup unconfirmed. Check the new pane before launching workers.");
}

export async function consoleCommand(session?: string, block?: string) {
  const parent = block ?? process.env.REX_BLOCK;
  if (!parent || !!session !== !!block) throw new Error("Run in Rex or specify both --session and --block");
  if (session) await workerPlacement(session, parent, false);
  const state = defaultStateDir();
  new Store(join(state, "jobs.sqlite")).close();
  const release = await layoutLock({ stateDir: state });
  try {
    const home = await homeOf(parent);
    const viewer = await ensureViewer(state, parent, home.session, home.window);
    return { block_id: viewer, session: home.session };
  } finally {
    release();
  }
}

export async function openConsolidated(
  rex: Rex,
  state: string,
  job: Job,
  pane: OpenPane,
  epoch: number,
  enabled: boolean,
) {
  const parent = job.worker_parent ?? job.parent_block;
  if (!parent.startsWith("block:") || rex.workerTab) return rex.open(pane);
  const marker = managedPath(state, job.id);
  if (!(epoch === 1 ? enabled : existsSync(marker))) return rex.open(pane);
  let session: string;
  try {
    const home = await homeOf(parent, job.worker_session);
    await ensureViewer(state, parent, home.session, home.window);
    session = home.session;
    writeFileAtomic(marker, session);
  } catch (error) {
    process.stderr.write(
      `rex-pack: using a visible worker pane. ${error instanceof Error ? error.message : "Board unavailable"}\n`,
    );
    return rex.open(pane);
  }
  // A lost worker receipt is not permission to start the job twice.
  try {
    return await openDetached(session, pane);
  } catch (error) {
    if (!(error instanceof HiddenLaunchRejected)) throw error;
    rmSync(marker, { force: true });
    process.stderr.write("rex-pack: hidden worker rejected, opening a visible pane.\n");
    return rex.open(pane);
  }
}
