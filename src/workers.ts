// Workers: which agent CLI to start, and how. rex-pack keeps no model list: a worker runs its CLI's default
// model unless one is picked, and model IDs, effort, speed and saved args pass through untouched.
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Approvals, type Config, type WorkerConfig, workerConfig } from "./config.ts";
import type { HostSpec } from "./protocol/host.ts";
import { isExecutableFile, resolveCommand, searchPath } from "./sys/process.ts";

export const CLAUDE_WORKER = fileURLToPath(new URL("../libexec/claude-worker", import.meta.url));
/** Pi extension that reports Pi's state to Rex (Pi has no built-in Rex status). */
const PI_REX_STATUS = fileURLToPath(new URL("../extensions/pi-rex-status.ts", import.meta.url));
export type Kind = "claude" | "codex" | "grok" | "gemini" | "muse";

interface Adapter {
  name: string;
  label: string;
  /** Driver kind for known startup dialogs; omitted for a generic agent that reports Rex status itself. */
  kind?: Kind;
  command: string;
  structured?: HostSpec["provider"];
  modelFlag?: string;
  effortArgs?: (effort: string) => string[];
  validateSpeed?: (speed: string) => void;
  speedArgs?: (speed: string) => string[];
  approvalArgs?: (approvals: Approvals, args: string[]) => string[];
  /** Set when the agent cannot honor `approvals: ask` (true = never; "structured" = pane only). */
  neverAsks?: boolean | "structured";
  structuredOnly?: boolean;
  jobDirArgs?: (jobDir: string) => string[];
  args: string[];
  /** Whether wait may approve the worker's own writes inside the job folder. */
  approveWritesInJobDir: boolean;
  tested: boolean;
}

function hasFlag(args: string[], ...flags: string[]): boolean {
  return args.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
}

function optionValues(args: string[], flag: string, short?: string): string[] {
  return args.flatMap((arg, i) => {
    if (arg === flag || arg === short) return [args[i + 1] ?? ""];
    if (arg.startsWith(`${flag}=`)) return [arg.slice(flag.length + 1)];
    if (short && arg.startsWith(short)) return [arg.slice(short.length).replace(/^=/, "")];
    return [];
  });
}

function approvalConflict(agent: string): never {
  throw new Error(
    `${agent}: approvals ask conflicts with a native permission override. Remove it from args or modelFlag.`,
  );
}

function codexApprovalArgs(approvals: Approvals, args: string[]): string[] {
  const policies = optionValues(args, "--ask-for-approval", "-a");
  let policySet = policies.length > 0;
  let reviewerSet = hasFlag(args, "--approve-for-me");
  for (const entry of optionValues(args, "--config", "-c")) {
    const equals = entry.indexOf("=");
    if (equals < 0) continue;
    const key = entry.slice(0, equals).trim();
    const setting = entry
      .slice(equals + 1)
      .trim()
      .replace(/^(['"])(.*)\1$/, "$2");
    if (key === "approval_policy") {
      if (approvals === "ask" && setting !== "on-request" && setting !== "untrusted") approvalConflict("Codex");
      policySet = true;
    }
    if (key === "approvals_reviewer") {
      if (approvals === "ask" && setting !== "user") approvalConflict("Codex");
      reviewerSet = true;
    }
    if (approvals === "ask" && key === "sandbox_mode" && setting === "danger-full-access") approvalConflict("Codex");
  }
  if (approvals === "ask") {
    if (
      hasFlag(args, "--approve-for-me", "--full-auto", "--yolo", "--dangerously-bypass-approvals-and-sandbox") ||
      policies.some((v) => v !== "on-request" && v !== "untrusted") ||
      optionValues(args, "--sandbox", "-s").includes("danger-full-access")
    ) {
      approvalConflict("Codex");
    }
    return [...(policySet ? [] : ["-a", "on-request"]), ...(reviewerSet ? [] : ["-c", 'approvals_reviewer="user"'])];
  }
  if (policySet) return [];
  // Codex 0.174.0 rejects --approve-for-me with --sandbox.
  const reviewer = reviewerSet ? [] : ["-c", 'approvals_reviewer="auto_review"'];
  return ["-a", "on-request", ...reviewer];
}

const autoUnless = (args: string[], flag: string, ...set: string[]) =>
  hasFlag(args, flag, ...set) ? [] : [flag, "auto"];
const addDir = (d: string) => ["--add-dir", d];

type Spec = Omit<Adapter, "name" | "command" | "args" | "approveWritesInJobDir" | "tested"> & Partial<Adapter>;
const specs: Record<string, Spec> = {
  claude: {
    label: "Claude Code",
    kind: "claude",
    // SAFETY: the wrapper removes credential overrides before Claude starts.
    command: CLAUDE_WORKER,
    structured: "claude",
    modelFlag: "--model",
    effortArgs: (effort) => ["--effort", effort],
    // The pane launcher adds fast mode's --settings itself, after refusing any --settings the user passed.
    validateSpeed: (speed) => {
      if (speed !== "fast") throw new Error("Claude speed must be fast (Claude offers fast mode only)");
    },
    speedArgs: () => [],
    approvalArgs: (approvals, args) => {
      if (approvals === "auto") return autoUnless(args, "--permission-mode");
      const modes = optionValues(args, "--permission-mode");
      if (
        modes.some((mode) => mode !== "manual" && mode !== "default") ||
        hasFlag(
          args,
          "--dangerously-skip-permissions",
          "--allow-dangerously-skip-permissions",
          "--allowed-tools",
          "--allowedTools",
          "--settings",
          "--permission-prompts",
          "--permission-prompt-tool",
        )
      ) {
        approvalConflict("Claude");
      }
      return modes.length ? [] : ["--permission-mode", "manual"];
    },
    jobDirArgs: addDir,
    approveWritesInJobDir: true,
  },
  codex: {
    label: "Codex",
    kind: "codex",
    structured: "codex",
    modelFlag: "-m",
    effortArgs: (effort) => ["-c", `model_reasoning_effort=${effort}`],
    // A TOML string, so "true" or "1" are never read as a boolean or number.
    speedArgs: (speed) => ["-c", `service_tier=${JSON.stringify(speed)}`],
    approvalArgs: codexApprovalArgs,
    jobDirArgs: addDir,
    args: ["-s", "workspace-write"],
  },
  agy: {
    label: "Antigravity (Google Neon and other Gemini models)",
    kind: "gemini",
    structured: "agy",
    modelFlag: "--model",
    approvalArgs: (approvals, args) => {
      if (approvals === "auto") return autoUnless(args, "--mode");
      if (args.some((arg) => /^--?(mode|dangerously-skip-permissions|settings)(=|$)/.test(arg))) {
        approvalConflict("agy");
      }
      return [];
    },
    neverAsks: "structured",
    jobDirArgs: addDir,
    approveWritesInJobDir: true,
  },
  grok: {
    label: "Grok Build",
    kind: "grok",
    structured: "grok",
    modelFlag: "-m",
    effortArgs: (effort) => ["--reasoning-effort", effort],
    approvalArgs: (_, args) => autoUnless(args, "--permission-mode", "--always-approve"),
    // No jobDirArgs: grok lists --add-dir, but its session refuses extra folders. Its ACP mode never asks.
    neverAsks: true,
  },
  // OpenCode's pane path cannot select effort or report Rex status, and it cannot force ask-first.
  opencode: { label: "OpenCode", structured: "opencode", structuredOnly: true, modelFlag: "-m", neverAsks: true },
  pi: {
    label: "Pi (any model Pi is set up for, local ones included)",
    structured: "pi",
    modelFlag: "--model",
    effortArgs: (effort) => ["--thinking", effort],
    // SAFETY: Pi has no folder sandbox or approval prompts, and acts with the user's full permissions.
    args: ["--extension", PI_REX_STATUS],
    neverAsks: true,
  },
  muse: {
    label: "Muse",
    kind: "muse",
    structured: "muse",
    modelFlag: "--model",
    effortArgs: (e) => ["--reasoning-effort", e],
  },
  // dsh takes a model and effort through a config overlay, and its headless mode has no one to ask for approval.
  dsh: { label: "DeepSeek Harness", structured: "dsh", structuredOnly: true, neverAsks: true },
};

const defaults = () => ({ args: [], approveWritesInJobDir: false, tested: true });
export const adapters: Record<string, Adapter> = Object.fromEntries(
  Object.entries(specs).map(([name, spec]) => [name, { name, command: name, ...defaults(), ...spec }]),
);

const aliases: Record<string, string> = {
  "claude-code": "claude",
  neon: "agy",
  gemini: "agy",
  antigravity: "agy",
  deepseek: "dsh",
};

/** The model a worker runs when none is picked: whatever its CLI is set up to use. */
export const CLI_DEFAULT = "cli-default";

type RetryPolicy = { usageLimits: boolean; afterInterruption: boolean };
type RetryOverrides = Partial<RetryPolicy>;

export interface Worker {
  name: string;
  adapter: Adapter;
  command: string;
  model: string | null;
  effort: string | null;
  speed: string | null;
  approvals: Approvals;
  transport: "pane" | "structured";
  launchDetail: string | null;
  retry: RetryPolicy;
  archiveThreads: boolean;
  /** Args after `--` for the driver. */
  args: (jobDir: string) => string[];
}

function adapterFor(name: string): Adapter | undefined {
  return adapters[aliases[name] ?? name];
}

function unknownWorker(name: string, key: string, own: WorkerConfig, config: Config): Error {
  const kinds = Object.keys(adapters);
  const drive = `which is not a worker kind rex-pack can drive (${kinds.join(", ")})`;
  if (own.use) return new Error(`worker "${name}" uses "${own.use}", ${drive}`);
  const known = [...kinds, ...Object.keys(config.workers ?? {})].join(", ");
  const hint = `Add it with \`rex-pack config set ${key}.use <kind>\` if it is a wrapper for one of those.`;
  return new Error(`unknown worker "${name}" (known: ${known}). ${hint}`);
}

type Overrides = [model?: string, effort?: string, approvals?: Approvals, speed?: string, retry?: RetryOverrides];

function checkSettings(w: Worker, name: string, pinned?: Worker["transport"], modelFlag?: string): void {
  const { adapter: base, name: key } = w;
  const unknownHow = (what: string) =>
    new Error(
      `rex-pack doesn't know how ${base.label} selects ${what}; remove the ${what} setting or pass its native flag in args`,
    );
  if (w.approvals === "ask" && base.neverAsks === true) {
    throw new Error(`worker "${name}" does not provide ask-first approvals, so approvals ask is unavailable`);
  }
  if (w.approvals === "ask" && base.neverAsks === "structured" && pinned === "structured") {
    throw new Error(
      `worker "${name}" does not provide ask-first approvals over ACP; use \`rex-pack config set ${key}.transport pane\` for ask-first`,
    );
  }
  if (!base.structured && pinned === "structured") {
    throw new Error(`worker "${name}" has no structured transport; set ${key}.transport to pane`);
  }
  if (base.structuredOnly && w.transport === "pane") {
    const fix = `remove ${key}.transport and ${key}.args`;
    throw new Error(`worker "${name}" runs only through its structured transport; ${fix}`);
  }
  if (w.effort === "") throw new Error("effort must not be empty");
  // Structured providers take model and effort through their protocol; a pane launch needs native flags.
  if (w.effort && !base.effortArgs && w.transport === "pane") throw unknownHow("effort");
  if (w.speed === "") throw new Error("speed must not be empty");
  if (w.speed && !base.speedArgs) throw unknownHow("speed");
  if (w.speed) base.validateSpeed?.(w.speed);
  if (w.model && !modelFlag && !base.structuredOnly) {
    const how = `Set it once with \`rex-pack config set ${key}.modelFlag <flag>\`, or launch without a model to use its default.`;
    throw new Error(`rex-pack doesn't know how ${base.label} selects a model. ${how}`);
  }
}

/** Explicit model, effort, approvals, speed and retry take precedence over the saved defaults. */
export function resolveWorker(name: string, config: Config, ...[model, effort, approvals, speed, retry]: Overrides) {
  const key = name.toLowerCase();
  const own: WorkerConfig = workerConfig(config, key) ?? {};
  const base = own.use ? adapterFor(own.use) : adapterFor(key);
  if (!base) throw unknownWorker(name, key, own, config);
  // An alias inherits the built-in's defaults; a variant (`use`) inherits only its speed, retry and archiveThreads.
  const baseOwner = key !== base.name ? workerConfig(config, base.name) : undefined;
  const inherited = own.use ? undefined : baseOwner;
  const saved = own.args ?? [];
  const pinned = own.transport ?? inherited?.transport;
  const requested = pinned ?? (base.structured ? "structured" : "pane");
  const chosenApprovals = approvals ?? own.approvals ?? inherited?.approvals ?? "auto";
  // Ask-first is unavailable over this worker's structured transport; use the pane unless the transport is pinned.
  const askNeedsPane = base.neverAsks === "structured" && chosenApprovals === "ask" && pinned === undefined;
  const retryFor = (field: keyof RetryPolicy): boolean =>
    retry?.[field] ?? own.retry?.[field] ?? baseOwner?.retry?.[field] ?? config.retry?.[field] ?? true;
  const modelFlag = own.modelFlag ?? base.modelFlag;
  const argsNeedPane = base.structured && requested === "structured" && saved.length;
  const sep = saved.indexOf("--");
  const options = sep < 0 ? saved : saved.slice(0, sep);
  const w: Worker = {
    name: key,
    adapter: base,
    command: own.command ?? base.command,
    model: model ?? own.model ?? inherited?.model ?? null,
    effort: effort ?? own.effort ?? inherited?.effort ?? null,
    speed: speed ?? own.speed ?? baseOwner?.speed ?? null,
    approvals: chosenApprovals,
    transport: saved.length || askNeedsPane ? "pane" : requested,
    launchDetail: argsNeedPane
      ? `${key}: additional args require the pane transport`
      : askNeedsPane
        ? `${key}: approvals ask requires the pane transport`
        : null,
    retry: { usageLimits: retryFor("usageLimits"), afterInterruption: retryFor("afterInterruption") },
    archiveThreads: own.archiveThreads ?? baseOwner?.archiveThreads ?? true,
    args: (jobDir) => {
      // Options go before a `--` end-of-options separator in the saved args. Speed comes last so it wins.
      return [
        ...modelArgs,
        ...base.args,
        ...approvalArgs,
        ...(base.jobDirArgs?.(jobDir) ?? []),
        ...options,
        ...(w.effort && base.effortArgs ? base.effortArgs(w.effort) : []),
        ...(w.speed && base.speedArgs ? base.speedArgs(w.speed) : []),
        ...(sep < 0 ? [] : saved.slice(sep)),
      ];
    },
  };
  checkSettings(w, name, pinned, modelFlag);
  const modelArgs = w.model && modelFlag ? [modelFlag, w.model] : [];
  const askPane = base.approvalArgs && w.transport === "pane" && w.approvals === "ask";
  if (askPane && modelArgs.includes("--")) approvalConflict(base.label);
  const approvalArgs = base.approvalArgs?.(w.approvals, askPane ? [...modelArgs, ...options] : saved) ?? [];
  return w;
}

type Listed = { name: string; label: string; command: string; installed: boolean; model: string; tested: boolean };

/** Every launchable worker name: built-ins plus config entries. A relative command is looked up from `cwd`. */
export function listWorkers(config: Config, opts: { cwd?: string } = {}): Listed[] {
  const names = [...Object.keys(adapters), ...Object.keys(config.workers ?? {}).filter((n) => !adapters[n])];
  return names.flatMap((n) => {
    try {
      const w = resolveWorker(n, config);
      const { label, tested } = w.adapter;
      const installed = onPath(w.command, opts.cwd);
      return [{ name: n, label, command: w.command, installed, model: w.model ?? CLI_DEFAULT, tested }];
    } catch {
      return [];
    }
  });
}

/** Whether `cmd` runs, by the same lookup launch uses (resolveCommand), so every check agrees on the file. */
export function onPath(cmd: string, cwd?: string): boolean {
  return resolveCommand(cmd, cwd) !== undefined;
}

export { resolveCommand };

/** INVARIANT: a relative command, or one a relative PATH entry finds, is pinned to its absolute file. */
export function pinCommand(command: string, cwd?: string): string {
  const base = cwd ?? process.cwd();
  if (command.includes("/")) return resolve(base, command);
  for (const directory of searchPath()) {
    const candidate = resolve(base, directory, command);
    if (isExecutableFile(candidate)) return isAbsolute(directory) ? command : candidate;
  }
  return command;
}
