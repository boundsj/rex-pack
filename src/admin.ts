// Settings and housekeeping behind the CLI and MCP server. Nothing here writes to stdout or stderr.
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { type Config, configPath, loadConfig, saveConfig, setField } from "./config.ts";
import { type Ctx, stateRoot } from "./lifecycle.ts";
import {
  listPlaybooks,
  type PlaybookListing,
  type PlaybookRemoval,
  playbooksDir,
  removePlaybook,
} from "./playbooks.ts";
import { providerFor } from "./providers/registry.ts";
import { emptyReport, type PruneReport, prune } from "./prune.ts";
import { cliRex } from "./rex.ts";
import { Store } from "./store.ts";
import { listWorkers, onPath, pinCommand, resolveCommand, resolveWorker, type Worker } from "./workers.ts";

/** Whether the optional Claude Agent SDK can be imported. */
export function sdkInstalled(): boolean {
  try {
    import.meta.resolve("@anthropic-ai/claude-agent-sdk");
    return true;
  } catch {
    return false;
  }
}

export interface WorkerCheck {
  status: string;
  sdkInstalled?: boolean;
}

/** Probe whether a worker is signed in without a turn; a relative command resolves from `cwd`. */
export async function checkWorker(
  worker: Worker,
  opts: { installed?: boolean; cwd?: string; timeoutMs?: number } = {},
): Promise<WorkerCheck | null> {
  const provider = providerFor(worker.adapter.name);
  if (!provider) return null;
  const sdk = worker.adapter.name === "claude" ? { sdkInstalled: sdkInstalled() } : {};
  const installed = opts.installed ?? onPath(worker.command, opts.cwd);
  if (!installed) return { status: "not_installed", ...sdk };
  // The probe runs from a scratch folder: run the very file the lookup from `cwd` found.
  const command = resolveCommand(worker.command, opts.cwd) ?? pinCommand(worker.command, opts.cwd);
  return { status: await provider.checkAuth(command, opts.timeoutMs), ...sdk };
}

export type WorkerSummary = ReturnType<typeof listWorkers>[number];

/** Every worker, and with `check` whether each is signed in (probes run in parallel). */
export async function inspectWorkers(
  config: Config,
  opts: { check?: boolean; cwd?: string } = {},
): Promise<Array<WorkerSummary & { check?: WorkerCheck | null }>> {
  const workers = listWorkers(config, opts.cwd !== undefined ? { cwd: opts.cwd } : {});
  if (!opts.check) return workers;
  return await Promise.all(
    workers.map(async (worker) => ({
      ...worker,
      check: await checkWorker(resolveWorker(worker.name, config), {
        installed: worker.installed,
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      }),
    })),
  );
}

/** Show the config, or set or unset one field and save it. */
export function configOp(
  action: "get" | "set" | "unset",
  opts: { key?: string; value?: string } = {},
  deps: { loadConfig?: typeof loadConfig } = {},
): { path: string; config: Config } {
  const readConfig = deps.loadConfig ?? loadConfig;
  if (action === "get") return { path: configPath(), config: readConfig() };
  if (
    (action !== "set" && action !== "unset") ||
    !opts.key ||
    (action === "set" ? opts.value === undefined : opts.value !== undefined)
  ) {
    throw new Error("usage: rex-pack config [set WORKER.FIELD VALUE | unset WORKER[.FIELD]]");
  }
  const next = setField(readConfig(), opts.key, action === "set" ? opts.value : undefined);
  saveConfig(next);
  return { path: configPath(), config: next };
}

export interface PlaybooksOpOptions {
  /** The folder whose repo decides which playbooks apply (PlaybookOptions.cwd). */
  cwd: string;
  name?: string;
  global?: boolean;
  playbooksDir?: string;
  loadConfig?: typeof loadConfig;
}

export function playbooksOp(action: "list", opts: PlaybooksOpOptions): PlaybookListing;
export function playbooksOp(action: "remove", opts: PlaybooksOpOptions): PlaybookRemoval;
export function playbooksOp(action: "list" | "remove", opts: PlaybooksOpOptions): PlaybookListing | PlaybookRemoval;
/** List every saved playbook, or remove the one that wins here (or the global one). */
export function playbooksOp(action: "list" | "remove", opts: PlaybooksOpOptions): PlaybookListing | PlaybookRemoval {
  const base = { dir: opts.playbooksDir ?? playbooksDir(), cwd: opts.cwd, config: (opts.loadConfig ?? loadConfig)() };
  if (action === "list") return listPlaybooks(base);
  if (!opts.name) throw new Error("usage: rex-pack playbook remove NAME [--global]");
  return removePlaybook({ ...base, name: opts.name, global: opts.global === true });
}

const REX_BLOCK_MISSING = "REX_BLOCK is not set: run inside a Rex pane (or prefix with REX_BLOCK=…)";

/** SAFETY: prune's context never creates or migrates state, and its folder must not be a link. */
export function pruneCtx(
  dryRun: boolean,
  deps: { parentBlock?: string; loadConfig?: typeof loadConfig } = {},
): Ctx | null {
  const parentBlock = deps.parentBlock ?? process.env.REX_BLOCK;
  if (!parentBlock) throw new Error(REX_BLOCK_MISSING);
  const root = stateEntry(stateRoot());
  const entry = lstatSync(root, { throwIfNoEntry: false });
  if (!entry) return null;
  if (entry.isSymbolicLink() || !entry.isDirectory())
    throw new Error(`${root} is not a plain folder; nothing was pruned`);
  const stateDir = realpathSync(root);
  const db = join(stateDir, "jobs.sqlite");
  if (!existsSync(db)) return null;
  // Everything that can fail comes before the database is opened, so a failure leaves nothing open.
  const config = (deps.loadConfig ?? loadConfig)();
  const rex = cliRex(parentBlock);
  return { store: dryRun ? Store.readOnly(db) : new Store(db), rex, stateDir, parentBlock, config };
}

/** The folder's own entry, without trailing "/" or "/." so lstat looks at a link, not through it. */
export function stateEntry(path: string): string {
  let out = path;
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.replace(/(.)\/+$/, "$1").replace(/(.)\/\.$/, "$1");
  }
  return out;
}

/** Delete (or with `dryRun` list) finished jobs older than the cutoff; only a context it opened is closed. */
export async function pruneOp(
  opts: { olderThanMs: number; dryRun?: boolean },
  deps: { ctx?: () => Ctx; parentBlock?: string; loadConfig?: typeof loadConfig } = {},
): Promise<PruneReport> {
  const dryRun = opts.dryRun ?? false;
  const owned = !deps.ctx;
  const c = deps.ctx ? deps.ctx() : pruneCtx(dryRun, deps);
  try {
    return c
      ? await prune(c, { olderThanMs: opts.olderThanMs, dryRun })
      : emptyReport(Date.now() - opts.olderThanMs, dryRun);
  } finally {
    if (owned) c?.store.close();
  }
}
