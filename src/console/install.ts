import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { ROOT } from "../install.ts";
import { writeFileAtomic, writeFileExclusive } from "../sys/fs.ts";
import { type RunOptions, run } from "../sys/rex-command.ts";
import {
  type BoardPluginMode,
  boardAvailability,
  layoutSupported,
  probeBoard,
  probeBoardPlugin,
} from "../sys/rex-layout.ts";

const register = 'rex.plugin { name = "pack", module = "pack" }';
const check = z.object({
  path: z.string(),
  plugins_incomplete: z.literal(false),
  plugins: z.array(
    z.object({
      name: z.string(),
      module: z.string().optional(),
      enabled: z.boolean().optional(),
      module_file: z.string().optional(),
    }),
  ),
});
const unavailable = "Board unavailable. Using worker panes. Run rex-pack doctor on the Rex server host.";
const methodKeyBindings = [
  'Board.methods.down = { title = "Down", keys = { "down", "j" }, run = down }',
  'Board.methods.up = { title = "Up", keys = { "up", "k" }, run = up }',
  'Board.methods.back = { title = "Back", keys = "escape", run = back }',
  'Board.methods.terminal = { title = "Terminal", keys = "o", run = terminal }',
  'Board.methods.enter = { title = "Enter", keys = "enter", run = enter }',
].join("\n");
const tableKeyBindings = [
  "Board.keys.down, Board.keys.j = down, down",
  "Board.keys.up, Board.keys.k = up, up",
  "Board.keys.escape, Board.keys.o, Board.keys.enter = back, terminal, enter",
].join("\n");

export function boardPluginSource(
  mode: BoardPluginMode,
  template = readFileSync(join(ROOT, "extensions/pack/init.lua"), "utf8"),
) {
  if (!template.includes(methodKeyBindings))
    throw new Error("Bundled board plugin is missing the expected method-key bindings.");
  return mode === "method-keys" ? template : template.replace(methodKeyBindings, tableKeyBindings);
}
const entry = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const managed = (text: string) => `-- Managed by rex-pack ${hash(text)}\n${text}`;
function read(file: string) {
  const stat = entry(file);
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1)
    throw new Error(`Refusing to modify linked or irregular Rex configuration: ${file}`);
  return readFileSync(file, "utf8");
}

async function inspect(opts: RunOptions) {
  const r = await run(["config", "check", "--json", "--autostart=false"], undefined, opts);
  if (r.code !== 0) throw new Error("Rex config check failed. Run rex config check to inspect it.");
  let response: unknown;
  try {
    response = JSON.parse(r.stdout);
  } catch {
    throw new Error("Unreadable Rex config check response.");
  }
  const report = check.safeParse(response);
  if (!report.success) throw new Error("Cannot verify Rex plugin configuration. Check rex config check --json.");
  return report.data;
}

export async function setupBoard(opts: RunOptions = {}) {
  const args = { timeoutMs: 10000, ...opts };
  if (!(await layoutSupported(args))) return unavailable;
  const loaded = await boardAvailability(args);
  if (loaded === undefined) return unavailable;
  const pluginMode = await probeBoardPlugin(args);
  if (!pluginMode) return loaded ? "Available" : unavailable;
  const before = await inspect(args);
  const env = args.env ?? process.env;
  const dir = join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "rex");
  const init = join(dir, "init.lua");
  if (!isAbsolute(dir) || before.path !== init)
    throw new Error("Custom Rex config path. Install extensions/pack manually.");
  const folder = join(dir, "pack");
  const file = join(folder, "init.lua");
  const registered = before.plugins.find((p) => p.name === "pack");
  if (registered && (!registered.enabled || registered.module !== "pack" || registered.module_file !== file))
    throw new Error("A different or disabled Rex plugin already uses the name pack.");
  if (loaded && !registered) return "Available (externally managed)";
  const source = boardPluginSource(pluginMode);
  const next = managed(source);
  const original = read(init);
  const existing = entry(folder);
  if (existing && !existing.isDirectory()) throw new Error("Refusing linked Rex module directory");
  const previous = read(file);
  if (existing && previous === undefined)
    throw new Error(`Rex pack module directory already exists. Inspect ${folder}`);
  if (previous !== undefined && previous !== source && previous !== managed(previous.slice(previous.indexOf("\n") + 1)))
    throw new Error(`Preserved a different or edited Rex pack module. Inspect ${file}`);
  const update = previous !== next && previous !== source;
  if (!update && registered && loaded) return "Available";
  const mode = entry(init)?.mode;
  const appended = `${original ?? ""}\n-- rex-pack worker board\n${register}\n`;
  let wroteInit = false,
    wroteModule = false,
    created = false;
  try {
    if (!existing) {
      mkdirSync(dirname(folder), { recursive: true, mode: 0o700 });
      mkdirSync(folder, { mode: 0o700 });
      created = true;
    }
    if (update) {
      if (previous === undefined) writeFileExclusive(file, next);
      else writeFileAtomic(file, next);
      wroteModule = true;
    }
    if (!registered) {
      if (read(init) !== original) throw new Error("Rex configuration changed during setup.");
      if (original === undefined) writeFileExclusive(init, appended);
      else writeFileAtomic(init, appended, mode);
      wroteInit = true;
    }
    const after = await inspect(args);
    if (!after.plugins.some((p) => p.name === "pack" && p.enabled && p.module === "pack" && p.module_file === file))
      throw new Error("Rex could not resolve extensions/pack. Check your init.lua.");
    if (read(init) !== (wroteInit ? appended : original) || read(file) !== (wroteModule ? next : previous))
      throw new Error("Rex configuration changed during setup.");
    const reload = await run(["config", "reload", "--json", "--autostart=false"], undefined, args);
    if (reload.code !== 0 && (loaded || !(await probeBoard(args))))
      throw new Error("Rex reload unconfirmed. Check rex-pack doctor before retrying.");
    for (let i = 0; i < 12; i++) {
      if (await probeBoard(args)) return "Available";
      await sleep(125);
    }
    throw new Error("Rex did not advertise the worker board. Check rex-pack doctor.");
  } catch (error) {
    // Never undo a concurrent edit or repeat a reload after an ambiguous result.
    if (wroteInit && read(init) === appended) {
      if (original === undefined) unlinkSync(init);
      else writeFileAtomic(init, original, mode);
    }
    if (wroteModule && read(file) === next) {
      if (previous === undefined) unlinkSync(file);
      else writeFileAtomic(file, previous);
    }
    if (created) {
      try {
        rmdirSync(folder);
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw cleanupError;
      }
    }
    throw error;
  }
}
