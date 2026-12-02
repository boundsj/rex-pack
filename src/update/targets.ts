// Which targets `rex-pack update` touches and how each install is updated. Everything here is pure:
// probes produce inventory elsewhere, and these functions turn inventory into plans.

import { basename } from "node:path";
import { workerConfig, type Config } from "../config.ts";
import { adapters, CLAUDE_WORKER } from "../workers.ts";
import {
  BUILTIN_CLI_TARGETS, formatDisplayCommand, isBuiltinCliTarget, parseVersion, redactSecrets,
  REX_SERVER_TARGET, UpdateError,
  type BuiltinCliTarget, type CliProbeInfo, type ExecAction, type InstallMethod, type RexServerProbeInfo,
  type SkipReason, type TargetPlan, type TargetSpec,
} from "./types.ts";

/** Names accepted by `--only` besides canonical IDs and configured worker names. */
export const TARGET_ALIASES: Readonly<Record<string, string>> = {
  "claude-code": "claude",
  neon: "agy",
  gemini: "agy",
  antigravity: "agy",
  rex: REX_SERVER_TARGET,
};

/** Command the probe resolves for each built-in CLI (the worker command can be a wrapper). */
const CLI_COMMANDS: Record<BuiltinCliTarget, string> = {
  claude: "claude", codex: "codex", agy: "agy", pi: "pi", grok: "grok", muse: "muse",
};

const NATIVE_UPDATE_ARGS: Partial<Record<BuiltinCliTarget, string[]>> = {
  claude: ["update"],
  codex: ["update"],
  agy: ["update"],
  pi: ["update", "--self", "--no-approve"],
  grok: ["update"],
};

function baseCli(name: string): BuiltinCliTarget | undefined {
  const key = name.toLowerCase();
  const resolved = TARGET_ALIASES[key] ?? key;
  return isBuiltinCliTarget(resolved) ? resolved : undefined;
}

/**
 * How a configured worker command relates to the built-in CLI:
 * - `builtin`: the bare CLI name, or rex-pack's own shipped `claude-worker` (exact path only), so the
 *   CLI found on each host's PATH;
 * - `explicit`: an explicit path whose file is named like the CLI (`/opt/team/bin/codex`), which must
 *   be probed and updated at that exact path, never folded into whatever `codex` is first on PATH;
 * - `wrapper`: anything else, including some other `claude-worker` script, which is never run.
 */
function commandKind(command: string, cli: BuiltinCliTarget): "builtin" | "explicit" | "wrapper" {
  if (command === CLI_COMMANDS[cli] || command === adapters[cli]?.command) return "builtin";
  if (cli === "claude" && command === CLAUDE_WORKER) return "builtin";
  if (command.includes("/") && basename(command) === CLI_COMMANDS[cli]) return "explicit";
  return "wrapper";
}

/**
 * Every target to consider: the six built-in CLIs, configured variants folded into the CLI they run
 * (as `aliases`), each configured wrapper script as its own custom-wrapper target, and the Rex server
 * last. Does not touch the filesystem or spawn anything.
 */
export function resolveConfiguredTargets(config: Config): TargetSpec[] {
  const builtins = new Map<BuiltinCliTarget, TargetSpec>();
  for (const cli of BUILTIN_CLI_TARGETS) {
    builtins.set(cli, {
      id: cli,
      kind: "cli",
      cli,
      label: adapters[cli]?.label ?? cli,
      command: CLI_COMMANDS[cli],
      aliases: [],
      customWrapper: false,
    });
  }
  const custom: TargetSpec[] = [];
  const takenIds = new Set<string>([...BUILTIN_CLI_TARGETS, REX_SERVER_TARGET]);
  for (const name of Object.keys(config.workers ?? {})) takenIds.add(name.toLowerCase());
  for (const rawName of Object.keys(config.workers ?? {})) {
    const name = rawName.toLowerCase();
    if (name === REX_SERVER_TARGET) continue;
    const own = workerConfig(config, rawName) ?? {};
    const builtinKey = isBuiltinCliTarget(name);
    // A built-in key (`workers.claude`) always runs that CLI; `use` cannot retarget it.
    const cli = builtinKey ? name : baseCli(own.use ?? name);
    if (!cli) continue; // Not something rex-pack can drive, so not something to update either.
    const command = own.command ?? CLI_COMMANDS[cli];
    const kind = commandKind(command, cli);
    if (kind === "builtin") {
      if (builtinKey) continue;
      const spec = builtins.get(cli)!;
      if (!spec.aliases.includes(name)) spec.aliases.push(name);
      continue;
    }
    if (builtinKey && kind === "explicit") {
      // `workers.codex.command = /opt/team/bin/codex`: the built-in target is that exact binary.
      builtins.get(cli)!.command = command;
      continue;
    }
    // Its own target. A built-in key needs a distinct ID so it never shadows the CLI on PATH.
    let id = name;
    if (builtinKey) {
      id = `${name}-command`;
      for (let n = 2; takenIds.has(id); n++) id = `${name}-command-${n}`;
      takenIds.add(id);
    }
    custom.push(kind === "explicit"
      ? { id, kind: "cli", cli, label: `${name} (${cli} at ${command})`, command, aliases: [], customWrapper: false }
      : { id, kind: "cli", cli, label: `${name} (custom wrapper for ${cli})`, command, aliases: [], customWrapper: true });
  }
  custom.sort((a, b) => a.id.localeCompare(b.id));
  return [
    ...builtins.values(),
    ...custom,
    {
      id: REX_SERVER_TARGET,
      kind: "rex-server",
      cli: null,
      label: "Rex Server",
      command: "rex",
      aliases: [],
      customWrapper: false,
    },
  ];
}

/**
 * Parse repeatable, comma-separated `--only` values into target IDs (in target order). An empty
 * flag list means every target. Canonical IDs match first, then configured worker names, then the
 * built-in aliases, all case-insensitively.
 */
export function parseOnlyFilter(rawFlags: string[], configuredTargets: TargetSpec[]): string[] {
  if (rawFlags.length === 0) return configuredTargets.map((t) => t.id);
  const byId = new Map(configuredTargets.map((t) => [t.id.toLowerCase(), t.id]));
  const byWorker = new Map<string, string>();
  for (const t of configuredTargets) for (const a of t.aliases) byWorker.set(a.toLowerCase(), t.id);
  const wanted = new Set<string>();
  for (const flag of rawFlags) {
    const parts = flag.split(",").map((p) => p.trim());
    if (parts.some((p) => p === "")) throw new UpdateError("--only needs a comma-separated list of target names with no empty entries", 2);
    for (const part of parts) {
      const key = part.toLowerCase();
      const alias = TARGET_ALIASES[key];
      const id = byId.get(key) ?? byWorker.get(key) ?? (alias === undefined ? undefined : byId.get(alias));
      if (id === undefined) {
        const known = [...configuredTargets.map((t) => t.id), ...Object.keys(TARGET_ALIASES)].join(", ");
        throw new UpdateError(`unknown update target "${part}" (known: ${known})`, 2);
      }
      wanted.add(id);
    }
  }
  return configuredTargets.map((t) => t.id).filter((id) => wanted.has(id));
}

// ---------------------------------------------------------------------------------------------------
// Classifiers

function basePlan(spec: Pick<TargetSpec, "id" | "kind" | "label" | "aliases" | "customWrapper">): TargetPlan {
  return {
    targetId: spec.id,
    kind: spec.kind,
    label: spec.label,
    aliases: [...spec.aliases],
    customWrapper: spec.customWrapper,
    status: "skipped",
    method: "unknown",
    reason: null,
    note: null,
    action: null,
    displayCommand: null,
    currentVersion: null,
    diskVersion: null,
    needsRestartConfirm: false,
  };
}

function skip(plan: TargetPlan, reason: SkipReason, note: string, method: InstallMethod = plan.method): TargetPlan {
  return { ...plan, status: "skipped", reason, note: redactSecrets(note), method, action: null, displayCommand: null };
}

function failProbe(plan: TargetPlan, error: string): TargetPlan {
  return {
    ...plan, status: "failed", reason: "probe_error", note: `probe failed: ${redactSecrets(error)}`,
    action: null, displayCommand: null,
  };
}

function planned(plan: TargetPlan, method: InstallMethod, action: ExecAction, note: string | null = null): TargetPlan {
  return {
    ...plan, status: "planned", reason: null, method, action, displayCommand: formatDisplayCommand(action),
    note: note === null ? null : redactSecrets(note),
  };
}

/** A version-manager shim (mise, asdf, rtx), which may install or switch versions when run. */
const isShimPath = (path: string): boolean => /\/(?:mise|rtx|asdf)\/shims\//.test(path) || /\/\.asdf\/shims\//.test(path);

const isUnderMiseNode = (path: string | null): boolean => path !== null && /\/mise\/installs\/node\//.test(path);

/** Decide how (or whether) to update one CLI on one host. */
export function classifyCliInstall(spec: TargetSpec, probe: CliProbeInfo): TargetPlan {
  let plan = basePlan(spec);
  if (spec.customWrapper || probe.customWrapper) {
    return skip(plan, "custom_wrapper", `custom wrapper ${spec.command}; not run or updated (update the CLI it wraps instead)`, "custom_wrapper");
  }
  if (probe.probeError !== undefined) return failProbe(plan, probe.probeError);
  const cli = spec.cli;
  if (cli === null) return skip(plan, "unknown_install_method", "not a CLI target");
  if (!probe.installed) return skip(plan, "not_installed", "not installed");
  plan = { ...plan, currentVersion: parseVersion(cli, probe.versionRaw) };
  if (probe.inUse) return skip(plan, "in_use", `in use (${probe.inUseReason ?? "running"})`);
  if (probe.inUseUnknown) return skip(plan, "in_use", "could not check whether it is in use, so leaving it alone");
  if (cli === "pi" && probe.piSelfUpdateOverride !== null) {
    return skip(plan, "custom_update_override",
      "Pi has a custom update command (PI_SELF_UPDATE_COMMAND or selfUpdateCommand); rex-pack does not run it");
  }
  const path = probe.realPath ?? probe.resolvedPath;

  // mise-managed tool (but not an npm global under mise's Node, which updates like any npm install).
  if (probe.miseTool !== null && probe.miseTool !== "node" && !isUnderMiseNode(path)) {
    const action: ExecAction = {
      kind: "argv", file: "mise", args: ["upgrade", probe.miseTool], env: { MISE_YES: "1" },
      ...(probe.miseCwd ? { cwd: probe.miseCwd } : {}),
    };
    return planned(plan, "mise", action);
  }
  if (probe.isMiseShim && !isUnderMiseNode(path)) {
    return skip(plan, "unknown_install_method", "mise shim without a known mise tool");
  }

  // npm global install.
  if (probe.npmPackage !== null && probe.npmPrefix !== null) {
    if (!probe.npmPrefixWritable) {
      return skip(plan, "requires_sudo", `npm prefix ${probe.npmPrefix} is not writable without sudo`, "npm");
    }
    if (cli === "codex" && probe.npmPrefix !== probe.currentNpmGlobalPrefix) {
      return planned(plan, "npm", {
        kind: "argv",
        file: probe.npmBinaryPath ?? "npm",
        args: ["--prefix", probe.npmPrefix, "install", "-g", `${probe.npmPackage}@latest`],
        env: { NPM_CONFIG_PREFIX: probe.npmPrefix },
      }, `installed under npm prefix ${probe.npmPrefix}, not the current global prefix`);
    }
  }

  if (probe.brewFormula !== null) {
    return planned(plan, "homebrew", { kind: "argv", file: "brew", args: ["upgrade", probe.brewFormula] });
  }

  // The verified executable, never a shim: for a mise shim, the path `mise which` returned.
  const bin = probe.resolvedExecutable ?? (probe.isMiseShim ? probe.realPath : probe.resolvedPath ?? path);
  if (bin === null) return skip(plan, "unknown_install_method", "installed, but its path is unknown");
  if (isShimPath(bin)) {
    return skip(plan, "unknown_install_method", "only a version-manager shim was found; its backing executable is not verified");
  }

  if (cli === "muse") {
    if (!probe.isMuseLauncher) return skip(plan, "unknown_install_method", "not Muse's launcher; no known update path");
    return planned(plan, "muse_launcher", {
      kind: "argv",
      file: bin,
      args: ["--version"],
      env: { MUSE_SYNC_UPDATE: "1", MUSE_LOGIN: "0", MUSE_LAUNCHER_INSTALL: null, MUSE_NO_AUTO_UPDATE: null },
    });
  }

  const args = NATIVE_UPDATE_ARGS[cli];
  if (!args) return skip(plan, "unknown_install_method", "no known update command");
  const method: InstallMethod = probe.npmPackage !== null ? "npm" : "native";
  return planned(plan, method, { kind: "argv", file: bin, args: [...args] });
}

const REX_SERVER_SPEC = {
  id: REX_SERVER_TARGET, kind: "rex-server", label: "Rex Server", aliases: [], customWrapper: false,
} as const satisfies Pick<TargetSpec, "id" | "kind" | "label" | "aliases" | "customWrapper">;

/** Decide how (or whether) to update the Rex server on one host. Rex.app ownership always wins. */
export function classifyRexServerInstall(probe: RexServerProbeInfo): TargetPlan {
  let plan = basePlan({ ...REX_SERVER_SPEC, aliases: [] });
  plan = {
    ...plan,
    currentVersion: parseVersion(REX_SERVER_TARGET, probe.runningVersion),
    diskVersion: parseVersion(REX_SERVER_TARGET, probe.diskVersion),
  };
  if (probe.isRexAppManaged) return skip(plan, "managed_by_rex_app", "managed by Rex.app", "rex_app");
  if (probe.probeError !== undefined) return failProbe(plan, probe.probeError);
  if (!probe.installed) return skip(plan, "not_installed", "not installed");
  if (probe.isSystemPackage) {
    return skip(plan, "requires_sudo", "installed by a system package manager; update it with sudo", "system_package");
  }
  if (!probe.binaryWritable) return skip(plan, "requires_sudo", "the server binary is not writable without sudo");
  if (!probe.binaryMatchesRunning) {
    return skip(plan, "unknown_install_method",
      `the rex on PATH (${probe.pathBinaryPath ?? "none"}) is not the running server binary (${probe.runningBinaryPath ?? "unknown"}); not overwriting a different install`);
  }
  const needsRestartConfirm = probe.activeSessions === null || probe.activeSessions > 0 || probe.sessionStateUnknown;
  if (probe.brewFormula !== null) {
    return {
      ...planned(plan, "homebrew", { kind: "argv", file: "brew", args: ["upgrade", probe.brewFormula] }),
      needsRestartConfirm,
    };
  }
  const { os, arch, channel, runningBinaryPath } = probe;
  if ((os === "darwin" || os === "linux") && (arch === "arm64" || arch === "amd64") && channel && runningBinaryPath) {
    return {
      ...planned(plan, "release_archive", {
        kind: "rex-archive", channel, os, arch, destPath: runningBinaryPath, serviceManager: probe.serviceManager,
      }),
      needsRestartConfirm,
    };
  }
  const missing = !channel ? "release channel unknown"
    : !runningBinaryPath ? "running binary path unknown"
    : `no release archive for ${os}-${arch}`;
  return skip(plan, "unknown_install_method", missing);
}

/** Stable order with the Rex server strictly last, so CLIs update before any server restart. */
export function orderTargets(targets: TargetPlan[]): TargetPlan[] {
  return [
    ...targets.filter((t) => t.kind !== "rex-server"),
    ...targets.filter((t) => t.kind === "rex-server"),
  ];
}
