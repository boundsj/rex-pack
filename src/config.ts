// User settings: saved default models and extra worker names. One small JSON file that people and
// agents can edit directly or through `rex-pack config set`.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

export const Approvals = z.enum(["auto", "ask"]);
export type Approvals = z.infer<typeof Approvals>;

/** Whether to retry a job after a usage limit resets, and resume it after an interruption. Both default to true. */
export const RetryConfig = z.strictObject({
  usageLimits: z.boolean().optional(),
  afterInterruption: z.boolean().optional(),
});
export type RetryConfig = z.infer<typeof RetryConfig>;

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
  /** Retry settings for this worker; override the top-level `retry`. */
  retry: RetryConfig.optional(),
});
export type WorkerConfig = z.infer<typeof WorkerConfig>;

/** HTTP MCP server settings. Edited by hand only: `setField` (and so the MCP config tool) never touches them. */
export const McpConfig = z.strictObject({
  /** Folder a remote caller's relative `dir` resolves against. A leading `~/` means the home folder. */
  defaultDir: z.string().min(1).optional(),
});
export type McpConfig = z.infer<typeof McpConfig>;

export const Config = z.strictObject({
  workers: z.record(z.string(), WorkerConfig).optional(),
  /** Retry settings for every worker. */
  retry: RetryConfig.optional(),
  /** HTTP MCP server settings. */
  mcp: McpConfig.optional(),
});
export type Config = z.infer<typeof Config>;

const FIELDS = ["use", "command", "model", "effort", "speed", "approvals", "transport", "modelFlag", "args", "usage", "retry.usageLimits", "retry.afterInterruption"] as const;
const RETRY_FIELDS = ["usageLimits", "afterInterruption"] as const;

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

/**
 * Apply `NAME.FIELD VALUE` (or remove it with value undefined). `args` takes a JSON array.
 * `retry.FIELD` sets the top-level retry default and `NAME.retry.FIELD` a worker's; both take true or false.
 */
export function setField(config: Config, key: string, value: string | undefined): Config {
  const parts = key.split(".");
  // Only the two global retry keys are reserved: any other `retry.FIELD` still names a worker called "retry".
  if (parts.length === 2 && parts[0] === "retry" && (RETRY_FIELDS as readonly string[]).includes(parts[1]!)) {
    const retry = setRetryField(config.retry, parts[1]!, value);
    const next: Config = { ...config };
    if (retry) next.retry = retry;
    else delete next.retry;
    return next;
  }
  const [name, field, ...extra] = parts;
  const nested = field === "retry" && extra.length === 1;
  if (!name || (extra.length && !nested)) throw new Error(`expected WORKER or WORKER.FIELD, got "${key}"`);
  const workers = { ...config.workers };
  if (field === undefined) {
    if (value !== undefined) throw new Error(`set needs WORKER.FIELD (fields: ${FIELDS.join(", ")})`);
    delete workers[name];
    return { ...config, workers };
  }
  const entry: Record<string, unknown> = { ...workers[name] };
  if (nested) {
    const retry = setRetryField(workers[name]?.retry, extra[0]!, value);
    if (retry) entry.retry = retry;
    else delete entry.retry;
  } else {
    if (!(FIELDS as readonly string[]).includes(field)) throw new Error(`unknown field "${field}" (fields: ${FIELDS.join(", ")})`);
    if (value === undefined) delete entry[field];
    else entry[field] = field === "args" ? JSON.parse(value) : value;
  }
  if (Object.keys(entry).length) workers[name] = WorkerConfig.parse(entry);
  else delete workers[name];
  return { ...config, workers };
}

/**
 * Whether a value `config set WORKER.args` would save is a JSON array of strings. The MCP config
 * tool checks first, so it can refuse without quoting the value (the parser's message quotes it).
 */
export function validArgsValue(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string");
  } catch {
    return false;
  }
}

/** Set or remove one retry field. Returns undefined when nothing is left, so no empty `retry: {}` stays behind. */
function setRetryField(retry: RetryConfig | undefined, field: string, value: string | undefined): RetryConfig | undefined {
  if (!(RETRY_FIELDS as readonly string[]).includes(field)) {
    throw new Error(`unknown retry field "${field}" (retry fields: ${RETRY_FIELDS.join(", ")})`);
  }
  const next: Record<string, unknown> = { ...retry };
  if (value === undefined) delete next[field];
  else if (value === "true" || value === "false") next[field] = value === "true";
  else throw new Error(`retry.${field} must be true or false, got "${value}"`);
  return Object.keys(next).length ? RetryConfig.parse(next) : undefined;
}
