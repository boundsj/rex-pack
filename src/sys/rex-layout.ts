import * as layout from "../protocol/layout.ts";
import { probeMethod, type RunOptions, type RunResult, rexVersions, run } from "./rex-command.ts";

export type Placement = layout.Placement;

const READ_TIMEOUT_MS = 5000;

export async function probeLayout(opts: RunOptions = {}): Promise<boolean | undefined> {
  const found = await Promise.all(
    layout.LAYOUT_METHODS.map((method) =>
      probeMethod(layout.layoutMethodName(method), (reply) => layout.supportsLayout(method, reply), opts),
    ),
  );
  if (found.includes(false)) return false;
  return found.includes(undefined) ? undefined : true;
}

export async function layoutSupported(opts: RunOptions = {}): Promise<boolean> {
  const [methods, versions] = await Promise.all([probeLayout(opts), rexVersions(opts)]);
  return layout.canPlace(methods, versions);
}

function call(method: layout.LayoutMethod, args: object, opts: RunOptions): Promise<RunResult> {
  // An inherited session could conflict with the one named in the request.
  const { REX_SESSION: _session, REX_BLOCK: _block, ...env } = opts.env ?? process.env;
  const command = ["api", "call", layout.layoutMethodName(method), "--autostart=false", "-"];
  return run(command, JSON.stringify(args), { ...opts, env });
}

function parse(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

const reason = (r: RunResult) => r.stderr.trim() || `exit ${r.code}`;

export interface DetachedPane {
  dir: string;
  label: string;
  command: string;
  args: string[];
}

export class HiddenLaunchRejected extends Error {}

/** Start a pane in no window and return its block ID. After an error the pane may exist, so never open another. */
export async function openDetached(session: string, pane: DetachedPane, opts: RunOptions = {}): Promise<string> {
  // `rex split` passes on the caller's PATH. This call starts from the server's, which can lack the user's tools.
  const { PATH } = opts.env ?? process.env;
  const options = { cwd: pane.dir, command: [pane.command, ...pane.args], ...(PATH && { env: { PATH } }) };
  const request = { session_id: session, flavor: "com.superlogical.terminal.shell", label: pane.label, options };
  const r = await call("new_block", request, opts);
  if (r.code === 3)
    throw new HiddenLaunchRejected(`Rex could not open a hidden pane, and nothing started: ${reason(r)}`);
  const block = r.code === 0 ? layout.createdBlock(parse(r.stdout)) : null;
  if (block === null) {
    const detail = r.code === 0 ? "no valid block ID in the reply" : reason(r);
    throw new Error(`Rex did not confirm the hidden pane. It may be running, so check before retrying: ${detail}`);
  }
  return block;
}

/** Every block in the session, from one read. Throws if the read fails, so a missing key means "not in this session". */
export async function placements(session: string, opts: RunOptions = {}): Promise<Map<string, Placement>> {
  const r = await call("list_blocks", { session_id: session }, { timeoutMs: READ_TIMEOUT_MS, ...opts });
  if (r.code !== 0) throw new Error(`rex session.list_blocks failed: ${reason(r)}`);
  const found = layout.placementsIn(parse(r.stdout));
  if (!found) throw new Error("rex session.list_blocks returned an invalid block list");
  return found;
}

/** "unknown" covers a failed read, a block that is not in this session, and a placement Rex added later. */
export async function placement(session: string, block: string, opts: RunOptions = {}): Promise<Placement> {
  const found = await placements(session, opts).catch(() => null);
  return found?.get(block) ?? "unknown";
}

type Target = { session_id: string; block_id: string };

/** Send one change. If Rex reports a failure, read the placement instead of sending the change again. */
async function change(method: "move_block" | "detach_block", target: Target, extra: object, opts: RunOptions) {
  const r = await call(method, { ...target, ...extra }, opts);
  if (r.code === 0) return;
  const wanted = method === "move_block" ? "placed" : "detached";
  if ((await placement(target.session_id, target.block_id, opts)) === wanted) return;
  throw new Error(`rex ${layout.layoutMethodName(method)} failed: ${reason(r)}`);
}

/** Show a hidden block to the right of `anchor`, without focusing it. A block already in a window stays put. */
export async function revealBlock(session: string, block: string, anchor: string, opts: RunOptions = {}) {
  const at = await placement(session, block, opts);
  if (at === "placed") return;
  if (at === "unknown") throw new Error("Rex could not confirm where the pane is, so it was not moved. Try again");
  const beside = { anchor_block_id: anchor, direction: "horizontal" };
  await change("move_block", { session_id: session, block_id: block }, beside, opts);
}

/** Take a block out of its window; its program keeps running. Hiding a window's last block closes that window. */
export async function hideBlock(session: string, block: string, opts: RunOptions = {}): Promise<void> {
  await change("detach_block", { session_id: session, block_id: block }, {}, opts);
}

export async function boardAvailability(opts: RunOptions = {}) {
  const r = await run(["block", "types", "--json", "--autostart=false"], undefined, {
    timeoutMs: READ_TIMEOUT_MS,
    ...opts,
  });
  const data = parse(r.stdout);
  if (r.code !== 0 || !data || typeof data !== "object" || !("creators" in data) || !Array.isArray(data.creators))
    return undefined;
  return layout.supportsBoard(data);
}

export async function probeBoard(opts: RunOptions = {}) {
  return (await boardAvailability(opts)) === true;
}
export async function nativeSupported(opts: RunOptions = {}) {
  return (await layoutSupported(opts)) && probeBoard(opts);
}
export async function openBoard(session: string, parent: string) {
  const r = await run([
    "block",
    "new",
    "-s",
    session,
    "-b",
    parent,
    "--split",
    "right",
    "--focus=false",
    "--label",
    "rex-pack · Workers",
    layout.BOARD,
    "--autostart=false",
  ]);
  const id = r.stdout.trim();
  if (r.code !== 0 || !layout.createdBlock({ block_id: id })) throw new Error(reason(r));
  return id;
}
export async function boardCall(session: string, id: string, data?: object): Promise<unknown> {
  const args = ["block", "call", "--autostart=false", "-s", session, "-b", id];
  const r = await run(
    data ? [...args, "--timeout", "15m", "exchange", "-"] : [...args, "health"],
    data ? JSON.stringify({ data: JSON.stringify(data) }) : undefined,
    { timeoutMs: data ? 910000 : READ_TIMEOUT_MS },
  );
  if (r.code !== 0) throw new Error(reason(r));
  return parse(r.stdout);
}

export type BoardPluginMode = "method-keys" | "keys-table";

export async function probeMethodKeys(opts: RunOptions = {}): Promise<boolean | undefined> {
  return probeMethod(layout.DESCRIBE_BLOCK, layout.supportsMethodKeys, opts);
}

// A local plugin host, a zero-argument reload, and conclusive key-style discovery are needed for setup.
// The config checker still has to resolve our actual Lua module before any reload.
export async function probeBoardPlugin(opts: RunOptions = {}): Promise<BoardPluginMode | false> {
  const env = opts.env ?? process.env;
  if (env.REX_SERVER && !env.REX_SERVER.startsWith("unix:")) return false;
  const [plugin, reload] = await Promise.all([
    probeMethod("server.plugin_restart", layout.pluginHost, opts),
    probeMethod("server.config_reload", layout.configReload, opts),
  ]);
  if (plugin !== true || reload !== true) return false;
  const methodKeys = await probeMethodKeys(opts);
  return methodKeys === undefined ? false : methodKeys ? "method-keys" : "keys-table";
}

export async function probeBoardSetup(opts: RunOptions = {}) {
  return (await probeBoardPlugin(opts)) !== false;
}
