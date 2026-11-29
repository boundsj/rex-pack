// Workers: which agent CLI to start, and how.
//
// rex-pack does not keep a list of models. A worker runs on its CLI's own default model unless the
// user picks one (per launch with -m, or as a saved default in the config file), and the model ID is
// passed through untouched. What rex-pack does need per CLI is small and stable: the driver kind
// (startup dialogs and Rex status), and how to pass a model and an extra writable folder.
//
// A worker must report its state to Rex (the Program Status Protocol), since that is how wait knows
// a pane turn finished. claude, codex, agy, and muse do natively, and the driver knows their
// startup dialogs. pi does through an extension rex-pack ships, and runs as a generic agent (no
// --kind). Any wrapper script or variant of these runs through the config file (`use`).

import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { workerConfig, type Approvals, type Config, type WorkerConfig } from "./config.ts";
import type { HostSpec } from "./host/protocol.ts";

export const CLAUDE_WORKER = fileURLToPath(new URL("../libexec/claude-worker", import.meta.url));
/** Pi extension that reports Pi's state to Rex (Pi has no built-in Rex status). */
export const PI_REX_STATUS = fileURLToPath(new URL("../extensions/pi-rex-status.ts", import.meta.url));
export const grokAcp = {
  args: ["agent", "stdio"],
  cachedAuthMethod: "cached_token",
  reportWriteTarget: (input: Record<string, unknown>) =>
    input.variant === "Write" || input.variant === "SearchReplace" ? input.file_path : undefined,
} as const;
export const museAcp = {
  modes: { auto: "onRequest", ask: "promptUnmatched" },
  addJobDirectory: true,
} as const;

/** The driver's --kind values. */
export type Kind = "claude" | "codex" | "grok" | "gemini" | "muse";

export interface Adapter {
  /** Built-in worker name (the CLI it starts). */
  name: string;
  label: string;
  /** Driver kind for known startup dialogs; omitted for a generic agent that reports Rex status itself. */
  kind?: Kind;
  command: string;
  structured?: HostSpec["provider"];
  /** Flag that selects a model, when this CLI has one rex-pack knows. */
  modelFlag?: string;
  /** Map the selected effort to pane arguments. */
  effortArgs?: (effort: string) => string[];
  /** Map the approval setting to pane arguments, honoring explicit native arguments. */
  approvalArgs?: (approvals: Approvals, args: string[]) => string[];
  /** Set when the agent cannot honor `approvals: ask`. */
  neverAsks?: boolean;
  /** Args that make the job folder writable, so the worker can write its report there. */
  jobDirArgs?: (jobDir: string) => string[];
  /** Fixed args for every launch. */
  args: string[];
  /** Whether wait may approve the worker's own writes inside the job folder (the driver knows claude and agy prompts). */
  approveWritesInJobDir: boolean;
  /** Has a live round trip been run with this CLI? */
  tested: boolean;
}

function hasFlag(args: string[], ...flags: string[]): boolean {
  return args.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
}

function codexApprovalArgs(approvals: Approvals, args: string[]): string[] {
  const policySet = hasFlag(args, "--ask-for-approval") || args.some((arg) => /^-a/.test(arg))
    || args.some((arg, i) => /^(?:-c|--config)\s*=?\s*approval_policy\s*=/.test(`${arg} ${args[i + 1] ?? ""}`));
  const reviewerSet = hasFlag(args, "--approve-for-me")
    || args.some((arg, i) => /^(?:-c|--config)\s*=?\s*approvals_reviewer\s*=/.test(`${arg} ${args[i + 1] ?? ""}`));
  return [
    ...(policySet ? [] : ["-a", "on-request"]),
    ...(approvals === "auto" && !policySet && !reviewerSet ? ["--approve-for-me"] : []),
  ];
}

export const adapters: Record<string, Adapter> = {
  claude: {
    name: "claude",
    label: "Claude Code",
    kind: "claude",
    // The wrapper removes credential overrides before Claude starts.
    command: CLAUDE_WORKER,
    structured: "claude",
    modelFlag: "--model",
    effortArgs: (effort) => ["--effort", effort],
    approvalArgs: (approvals, args) => approvals === "auto" && !hasFlag(args, "--permission-mode")
      ? ["--permission-mode", "auto"] : [],
    jobDirArgs: (d) => ["--add-dir", d],
    args: [],
    approveWritesInJobDir: true,
    tested: true,
  },
  codex: {
    name: "codex",
    label: "Codex",
    kind: "codex",
    command: "codex",
    structured: "codex",
    modelFlag: "-m",
    effortArgs: (effort) => ["-c", `model_reasoning_effort=${effort}`],
    approvalArgs: codexApprovalArgs,
    jobDirArgs: (d) => ["--add-dir", d],
    // workspace-write lets codex write in its cwd and the job folder without asking; anything else
    // goes through on-request approval.
    args: ["-s", "workspace-write"],
    approveWritesInJobDir: false,
    tested: true,
  },
  agy: {
    name: "agy",
    label: "Antigravity (Google Neon and other Gemini models)",
    kind: "gemini",
    command: "agy",
    modelFlag: "--model",
    approvalArgs: (approvals, args) => approvals === "auto" && !hasFlag(args, "--mode") ? ["--mode", "auto"] : [],
    jobDirArgs: (d) => ["--add-dir", d],
    args: [],
    approveWritesInJobDir: true,
    tested: true,
  },
  grok: {
    name: "grok",
    label: "Grok Build",
    kind: "grok",
    command: "grok",
    structured: "grok",
    // Legacy pane flags. ACP selects model and effort through session config.
    modelFlag: "-m",
    effortArgs: (effort) => ["--reasoning-effort", effort],
    approvalArgs: (approvals, args) => approvals === "auto" && !hasFlag(args, "--permission-mode", "--always-approve")
      ? ["--permission-mode", "auto"] : [],
    // No jobDirArgs: grok 1.0.92 lists --add-dir, but its session refuses extra folders.
    args: [],
    // Grok 1.0.92's ACP mode runs commands and writes files without asking, even with
    // --permission-mode default or plan.
    neverAsks: true,
    approveWritesInJobDir: false,
    tested: true,
  },
  pi: {
    name: "pi",
    label: "Pi (any model Pi is set up for, local ones included)",
    command: "pi",
    modelFlag: "--model",
    effortArgs: (effort) => ["--thinking", effort],
    // Pi has no folder sandbox or approval prompts, so the job folder is writable as is. It also
    // acts with your full user permissions: give it only tasks you would run yourself.
    args: ["--extension", PI_REX_STATUS],
    // Pi has no approval prompts.
    neverAsks: true,
    approveWritesInJobDir: false,
    tested: true,
  },
  muse: {
    name: "muse",
    label: "Muse",
    kind: "muse",
    command: "muse",
    structured: "muse",
    modelFlag: "--model",
    // Muse 1.4.25 runs unmatched actions through its own reviewer in ACP ask mode.
    neverAsks: true,
    args: [],
    approveWritesInJobDir: false,
    tested: false,
  },
};

const aliases: Record<string, string> = {
  "claude-code": "claude",
  neon: "agy",
  gemini: "agy",
  antigravity: "agy",
};

/** The model a worker runs when none is picked: whatever its CLI is set up to use. */
export const CLI_DEFAULT = "cli-default";

export interface Worker {
  /** Name the user asked for (built-in or from the config file). */
  name: string;
  adapter: Adapter;
  command: string;
  /** Picked model, or null for the CLI's own default. */
  model: string | null;
  effort: string | null;
  approvals: Approvals;
  transport: "pane" | "structured";
  launchDetail: string | null;
  /** Args after `--` for the driver. */
  args: (jobDir: string) => string[];
}

function adapterFor(name: string): Adapter | undefined {
  return adapters[aliases[name] ?? name];
}

function configuredEffort(name: string, provider: string, config?: WorkerConfig) {
  const args = config?.args ?? [];
  const remaining: string[] = [];
  const pairs: string[][] = [];
  let effort = config?.effort;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    const value = args[i + 1];
    let legacy: string | undefined;
    if (provider === "claude" && flag === "--effort" && value && !value.startsWith("-")) legacy = value;
    if (provider === "codex" && flag === "-c") legacy = value?.match(/^model_reasoning_effort=(.+)$/)?.[1];
    if (provider === "grok" && (flag === "--reasoning-effort" || flag === "--effort") && value && !value.startsWith("-")) legacy = value;
    if (!legacy) {
      remaining.push(flag);
      continue;
    }
    if (config?.effort !== undefined && config.effort !== legacy) {
      throw new Error(`worker "${name}" sets effort ${config.effort} but its args set effort ${legacy}; make the values agree or remove the effort pair from args`);
    }
    effort = legacy;
    pairs.push([flag, value!]);
    i++;
  }
  return { effort, args: remaining, pairs };
}

/** Explicit model, effort and approvals take precedence over the saved defaults. */
export function resolveWorker(name: string, config: Config, model?: string, effort?: string, approvals?: Approvals): Worker {
  const key = name.toLowerCase();
  const own: WorkerConfig = workerConfig(config, key) ?? {};
  const base = own.use ? adapterFor(own.use) : adapterFor(key);
  if (!base) {
    const known = [...Object.keys(adapters), ...Object.keys(config.workers ?? {})].join(", ");
    throw new Error(
      own.use
        ? `worker "${name}" uses "${own.use}", which is not a worker kind rex-pack can drive (${Object.keys(adapters).join(", ")})`
        : `unknown worker "${name}" (known: ${known}). Add it with \`rex-pack config set ${key}.use <kind>\` if it is a wrapper for one of those.`,
    );
  }
  // The config default only applies to the worker it was set on, or a built-in's default to its aliases.
  const inherited = !own.use && key !== base.name ? workerConfig(config, base.name) : undefined;
  const picked = model ?? own.model ?? inherited?.model;
  const saved = configuredEffort(key, base.name, own);
  const inheritedEffort = configuredEffort(base.name, base.name, inherited);
  const pickedEffort = effort ?? saved.effort ?? inheritedEffort.effort;
  const pickedApprovals = approvals ?? own.approvals ?? inherited?.approvals ?? "auto";
  if (pickedApprovals === "ask" && base.neverAsks) {
    throw new Error(`worker "${name}" does not provide ask-first approvals, so approvals ask is unavailable`);
  }
  const supportsStructured = base.structured !== undefined;
  const requested = own.transport ?? inherited?.transport ?? (supportsStructured ? "structured" : "pane");
  if (!supportsStructured && requested === "structured") {
    throw new Error(`worker "${name}" has no structured transport; set ${key}.transport to pane`);
  }
  const transport = saved.args.length ? "pane" : requested;
  const migration = saved.pairs.length ? saved : inheritedEffort;
  const migrationKey = saved.pairs.length ? key : base.name;
  const detail: string[] = [];
  if (supportsStructured && requested === "structured" && saved.args.length) {
    detail.push(`${key}: additional args require the pane transport`);
  }
  if (migration.pairs.length && migration.effort) {
    const pairs = JSON.stringify(migration.pairs.flat());
    const effortKey = shellArgument(`${migrationKey}.effort`);
    const argsKey = shellArgument(`${migrationKey}.args`);
    const command = `rex-pack config set ${effortKey} ${shellArgument(migration.effort)}`;
    const argsCommand = migration.args.length
      ? `rex-pack config set ${argsKey} ${shellArgument(JSON.stringify(migration.args))}`
      : `rex-pack config unset ${argsKey}`;
    detail.push(`${migrationKey}: args ${pairs} were read as effort ${migration.effort}; run: ${command} && ${argsCommand}`);
  }
  const effortArgs = base.effortArgs;
  if (pickedEffort === "") throw new Error("effort must not be empty");
  if (pickedEffort && base.name === "muse") {
    throw new Error("Muse ACP does not support -e or a rex-pack effort setting; use the effort saved in Muse");
  }
  if (pickedEffort && !effortArgs) {
    throw new Error(`rex-pack doesn't know how ${base.label} selects effort; remove the effort setting or pass its native flag in args`);
  }
  const modelFlag = own.modelFlag ?? base.modelFlag;
  if (picked && !modelFlag) {
    throw new Error(
      `rex-pack doesn't know how ${base.label} selects a model. Set it once with \`rex-pack config set ${key}.modelFlag <flag>\`, or launch without a model to use its default.`,
    );
  }
  return {
    name: key,
    adapter: base,
    command: own.command ?? base.command,
    model: picked ?? null,
    effort: pickedEffort ?? null,
    approvals: pickedApprovals,
    transport,
    launchDetail: detail.join("; ") || null,
    args: (jobDir) => [
      ...(picked && modelFlag ? [modelFlag, picked] : []),
      ...base.args,
      ...(base.approvalArgs?.(pickedApprovals, saved.args) ?? []),
      ...(base.jobDirArgs?.(jobDir) ?? []),
      ...saved.args,
      ...(pickedEffort && effortArgs ? effortArgs(pickedEffort) : []),
    ],
  };
}

function shellArgument(value: string): string {
  return /^[A-Za-z0-9_.-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

/** Every worker name a launch can use: built-ins plus config entries. */
export function listWorkers(config: Config): Array<{
  name: string;
  label: string;
  command: string;
  installed: boolean;
  model: string;
  tested: boolean;
}> {
  const names = [...Object.keys(adapters), ...Object.keys(config.workers ?? {}).filter((n) => !adapters[n])];
  return names.flatMap((n) => {
    try {
      const w = resolveWorker(n, config);
      return [{ name: n, label: w.adapter.label, command: w.command, installed: onPath(w.command), model: w.model ?? CLI_DEFAULT, tested: w.adapter.tested }];
    } catch {
      return [];
    }
  });
}

export function onPath(cmd: string): boolean {
  return spawnSync("sh", ["-c", 'command -v "$1" >/dev/null', "sh", cmd]).status === 0;
}

export function resolveCommand(command: string): string | undefined {
  const candidates = command.includes("/") ? [resolve(command)] : (process.env.PATH ?? "").split(delimiter)
    .map((directory) => resolve(directory, command));
  return candidates.find((candidate) => {
    try {
      accessSync(candidate, constants.X_OK);
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}
