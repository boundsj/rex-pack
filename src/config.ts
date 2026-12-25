// User settings: one small JSON file that people and agents edit directly or through `rex-pack config set`.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { Approvals } from "./protocol/common.ts";
import { writeFileAtomic } from "./sys/fs.ts";

export { Approvals };

/** Retry after a usage limit resets, and resume after an interruption. Both default to true. */
const flag = z.boolean().optional();
const RetryConfig = z.strictObject({ usageLimits: flag, afterInterruption: flag });
type RetryConfig = z.infer<typeof RetryConfig>;

export const WorkerConfig = z.strictObject({
  /** Built-in worker this one is a variant of (for a wrapper script or a second account). */
  use: z.string().optional(),
  command: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().min(1).optional(),
  speed: z.string().min(1).optional(),
  approvals: Approvals.optional(),
  transport: z.enum(["pane", "structured"]).optional(),
  modelFlag: z.string().optional(),
  args: z.array(z.string()).optional(),
  usage: z.enum(["local"]).optional(), // A local model worker has no usage limits.
  retry: RetryConfig.optional(),
  /** Archive a finished structured Claude session or Codex thread on pane close. Defaults to true. */
  archiveThreads: z.boolean().optional(),
});
export type WorkerConfig = z.infer<typeof WorkerConfig>;

/** HTTP MCP server settings, edited by hand only. `defaultDir` anchors a remote caller's relative `dir`. */
const McpConfig = z.strictObject({ defaultDir: z.string().min(1).optional() });

/** `rex-pack stack` defaults: the restack/submit backend and the diff viewer (argv only, never a shell). */
const StackConfig = z.strictObject({
  backend: z.enum(["git", "graphite", "auto"]).optional(),
  diffCommand: z.string().min(1).optional(),
  diffArgs: z.array(z.string()).optional(),
});

const Layout = z.enum(["panes", "consolidated"]);
export const Config = z.strictObject({
  layout: Layout.optional(),
  workers: z.record(z.string(), WorkerConfig).optional(),
  retry: RetryConfig.optional(),
  mcp: McpConfig.optional(),
  stack: StackConfig.optional(),
});
export type Config = z.infer<typeof Config>;

const RETRY_FIELDS = Object.keys(RetryConfig.shape);
const STACK_FIELDS = Object.keys(StackConfig.shape);
const FIELDS = [
  ...Object.keys(WorkerConfig.shape).filter((f) => f !== "retry"),
  ...RETRY_FIELDS.map((f) => `retry.${f}`),
];

export function configPath(): string {
  const home = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return process.env.REX_PACK_CONFIG ?? join(home, "rex-pack", "config.json");
}

export function loadConfig(path = configPath()): Config {
  if (!existsSync(path)) return {};
  const parsed = Config.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) throw new Error(`${path}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export function saveConfig(config: Config, path = configPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, `${JSON.stringify(Config.parse(config), null, 2)}\n`);
}

export function workerConfig(config: Config, name: string): WorkerConfig | undefined {
  return config.workers?.[name];
}

/** Apply `NAME.FIELD VALUE`, or remove it when value is undefined. `retry.FIELD` sets the global default. */
export function setField(config: Config, key: string, value: string | undefined): Config {
  if (key === "layout") {
    const { layout: _, ...rest } = config;
    return value === undefined ? rest : { ...rest, layout: Layout.parse(value) };
  }
  const parts = key.split(".");
  if (parts[0] === "stack") return setStackField(config, parts.slice(1), value);
  // Only the global retry keys are reserved: any other `retry.FIELD` names a worker called "retry".
  if (parts.length === 2 && parts[0] === "retry" && RETRY_FIELDS.includes(parts[1]!)) {
    const { retry: _, ...next } = config;
    const retry = setRetryField(config.retry, parts[1]!, value);
    return retry ? { ...next, retry } : next;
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
    entry.retry = setRetryField(workers[name]?.retry, extra[0]!, value);
    if (!entry.retry) delete entry.retry;
  } else {
    if (!FIELDS.includes(field)) throw new Error(`unknown field "${field}" (fields: ${FIELDS.join(", ")})`);
    if (value === undefined) delete entry[field];
    else if (field === "archiveThreads") entry[field] = booleanValue(`${name}.${field}`, value);
    else if (field !== "args") entry[field] = value;
    else entry[field] = parseArgsValue(value, "args must be a valid JSON array of strings");
  }
  if (Object.keys(entry).length) workers[name] = WorkerConfig.parse(entry);
  else delete workers[name];
  return { ...config, workers };
}

function parseArgsValue(value: string, message: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(message);
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) throw new Error(message);
  return parsed;
}

function setStackField(config: Config, rest: string[], value: string | undefined): Config {
  const { stack: _, ...next } = config;
  const fields = `stack fields: ${STACK_FIELDS.join(", ")}`;
  if (!rest.length) {
    if (value !== undefined) throw new Error(`set needs stack.FIELD (${fields})`);
    return next;
  }
  const [field = ""] = rest;
  if (rest.length > 1 || !STACK_FIELDS.includes(field))
    throw new Error(`unknown stack field "${rest.join(".")}" (${fields})`);
  const entry: Record<string, unknown> = { ...config.stack };
  if (value === undefined) delete entry[field];
  else if (field !== "diffArgs") entry[field] = value;
  else entry[field] = parseArgsValue(value, "stack.diffArgs must be a JSON array of strings");
  if (!Object.keys(entry).length) return next;
  const parsed = StackConfig.safeParse(entry);
  if (!parsed.success) throw new Error(`stack.${field}: ${z.prettifyError(parsed.error)}`);
  return { ...next, stack: parsed.data };
}

function setRetryField(retry: RetryConfig | undefined, field: string, value: string | undefined) {
  if (!RETRY_FIELDS.includes(field))
    throw new Error(`unknown retry field "${field}" (retry fields: ${RETRY_FIELDS.join(", ")})`);
  const next: Record<string, unknown> = { ...retry };
  if (value === undefined) delete next[field];
  else next[field] = booleanValue(`retry.${field}`, value);
  return Object.keys(next).length ? RetryConfig.parse(next) : undefined;
}

function booleanValue(key: string, value: string): boolean {
  if (value === "true" || value === "false") return value === "true";
  throw new Error(`${key} must be true or false, got "${value}"`);
}
