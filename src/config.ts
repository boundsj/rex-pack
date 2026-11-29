// User settings: saved default models and extra worker names. One small JSON file that people and
// agents can edit directly or through `rex-pack config set`.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

export const Approvals = z.enum(["auto", "ask"]);
export type Approvals = z.infer<typeof Approvals>;

export const WorkerConfig = z.strictObject({
  /** Built-in worker this one is a variant of (for a wrapper script or a second account). */
  use: z.string().optional(),
  /** Command to run instead of the built-in's. */
  command: z.string().optional(),
  /** Default model for this worker. Omit to use the CLI's own default. */
  model: z.string().optional(),
  /** Default reasoning effort for this worker. */
  effort: z.string().min(1).optional(),
  /** Default speed (service tier) for this worker. */
  speed: z.string().min(1).optional(),
  /** Use the agent's automatic reviewer or ask a person first. */
  approvals: Approvals.optional(),
  /** Select the pane or structured transport. */
  transport: z.enum(["pane", "structured"]).optional(),
  /** Flag that selects a model, for a CLI rex-pack doesn't know one for. */
  modelFlag: z.string().optional(),
  /** Extra args for every launch. */
  args: z.array(z.string()).optional(),
  /** Mark a local model worker as having no usage limits. */
  usage: z.enum(["local"]).optional(),
});
export type WorkerConfig = z.infer<typeof WorkerConfig>;

export const Config = z.strictObject({
  workers: z.record(z.string(), WorkerConfig).optional(),
});
export type Config = z.infer<typeof Config>;

const FIELDS = ["use", "command", "model", "effort", "speed", "approvals", "transport", "modelFlag", "args", "usage"] as const;

export function configPath(): string {
  return process.env.REX_PACK_CONFIG ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "rex-pack", "config.json");
}

export function loadConfig(path = configPath()): Config {
  if (!existsSync(path)) return {};
  const parsed = Config.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) throw new Error(`${path}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export function saveConfig(config: Config, path = configPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp${process.pid}`;
  writeFileSync(tmp, JSON.stringify(Config.parse(config), null, 2) + "\n");
  renameSync(tmp, path);
}

export function workerConfig(config: Config, name: string): WorkerConfig | undefined {
  return config.workers?.[name];
}

/** Apply `NAME.FIELD VALUE` (or remove it with value undefined). `args` takes a JSON array. */
export function setField(config: Config, key: string, value: string | undefined): Config {
  const [name, field, ...extra] = key.split(".");
  if (!name || extra.length) throw new Error(`expected WORKER or WORKER.FIELD, got "${key}"`);
  const workers = { ...config.workers };
  if (field === undefined) {
    if (value !== undefined) throw new Error(`set needs WORKER.FIELD (fields: ${FIELDS.join(", ")})`);
    delete workers[name];
    return { ...config, workers };
  }
  if (!(FIELDS as readonly string[]).includes(field)) throw new Error(`unknown field "${field}" (fields: ${FIELDS.join(", ")})`);
  const entry: Record<string, unknown> = { ...workers[name] };
  if (value === undefined) delete entry[field];
  else entry[field] = field === "args" ? JSON.parse(value) : value;
  if (Object.keys(entry).length) workers[name] = WorkerConfig.parse(entry);
  else delete workers[name];
  return { ...config, workers };
}
