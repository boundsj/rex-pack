// The declarative registry of agent CLIs `rex-pack update` knows, plus target resolution and the
// pure classifiers that turn probe inventory into plans. Adding a CLI is one CLI_ADAPTERS entry.
import { basename } from "node:path";
import { type Config, workerConfig } from "../config.ts";
import { isShimPath } from "../sys/process.ts";
import { stripTerminalEscapes } from "../ui/format.ts";
import { CLAUDE_WORKER, resolveWorker, adapters as workerAdapters } from "../workers.ts";
import {
  type CliProbeInfo,
  type ExecAction,
  formatDisplayCommand,
  type InstallMethod,
  REX_SERVER_TARGET,
  type RexServerProbeInfo,
  redactSecrets,
  type SkipReason,
  type TargetPlan,
  type TargetSpec,
  UpdateError,
} from "./types.ts";

export interface CliTargetAdapter {
  command: string;
  aliases?: string[];
  nativeUpdateArgs?: string[];
  /** When npm updates an npm install: always, or only in a prefix other than npm's current global one. */
  npmUpdate?: "always" | "other-prefix";
  versionPrefix: string;
  versionSuffix?: string;
  versionBuild?: boolean;
  procBin: string;
  procPath?: string;
  probeExtraSh?: string;
  blockUpdate?: (probe: CliProbeInfo) => string | null;
  installUpdate?: (bin: string, probe: CliProbeInfo) => ExecAction | string;
}

const PI_EXTRA = `pi_set=""
  [ -n "\${PI_SELF_UPDATE_COMMAND:-}" ] && pi_set=PI_SELF_UPDATE_COMMAND
  pi_dir=\${PI_CODING_AGENT_DIR:-}; case "$pi_dir" in "~") pi_dir=$HOME ;; "~/"*) pi_dir="$HOME/\${pi_dir#"~/"}" ;; esac
  for pi_f in "$HOME/.pi/agent/settings.json" "\${pi_dir:+$pi_dir/settings.json}"; do
    [ -z "$pi_set" ] && [ -n "$pi_f" ] && [ -e "$pi_f" ] || continue
    if [ ! -r "$pi_f" ]; then pi_set="unreadable $pi_f"; continue; fi
    pi_k=$(tr '\\n\\r' '  ' <"$pi_f" | grep -Eo '"(selfUpdateCommand|npmCommand)"[[:space:]]*:[[:space:]]*[^[:space:],}]+' | grep -Ev ':[[:space:]]*(null|"")$' | sed -n '1s/^"\\([A-Za-z]*\\)".*/\\1/p')
    [ -n "$pi_k" ] && pi_set="$pi_k in $pi_f"
  done
  [ -n "$pi_set" ] && extra piOverride "$pi_set"`;

const MUSE_EXTRA = `[ -f "$c_real" ] && [ "$(head -c 2 "$c_real" 2>/dev/null)" = '#!' ] && grep -q muse-bin "$c_real" 2>/dev/null && extra museLauncher 1`;

export const CLI_ADAPTERS = {
  claude: {
    command: "claude",
    aliases: ["claude-code"],
    nativeUpdateArgs: ["update"],
    versionPrefix: String.raw`(?:claude(?:[- ]code)?\s+)?`,
    versionSuffix: String.raw`(?:\s+\(Claude Code\))?`,
    procBin: "^claude$",
    procPath: "/claude/versions/|@anthropic-ai/claude-code/",
  },
  codex: {
    command: "codex",
    nativeUpdateArgs: ["update"],
    npmUpdate: "other-prefix",
    versionPrefix: String.raw`(?:codex(?:-cli)?\s+)?`,
    procBin: String.raw`^(codex|codex-(x86_64|aarch64).*|codex\.js)$`,
    procPath: "@openai/codex/",
  },
  agy: {
    command: "agy",
    aliases: ["neon", "gemini", "antigravity"],
    nativeUpdateArgs: ["update"],
    versionPrefix: String.raw`(?:(?:agy|antigravity(?:-cli)?)\s+)?`,
    procBin: "^(agy|antigravity(-cli)?)$",
  },
  pi: {
    command: "pi",
    nativeUpdateArgs: ["update", "--self", "--no-approve"],
    versionPrefix: String.raw`(?:pi(?:-coding-agent)?\s+)?`,
    procBin: "^pi$",
    procPath: String.raw`/dist/bundle/cli\.js$|pi-coding-agent/`,
    probeExtraSh: PI_EXTRA,
    blockUpdate: (probe) =>
      probe.extras.piOverride === undefined
        ? null
        : "Pi has a custom update command (PI_SELF_UPDATE_COMMAND or selfUpdateCommand); rex-pack does not run it",
  },
  grok: {
    command: "grok",
    nativeUpdateArgs: ["update"],
    versionPrefix: String.raw`(?:grok(?:-cli)?\s+)?`,
    versionSuffix: String.raw`(?:\s+\([0-9A-Za-z._-]+\))?(?:\s+\[[0-9A-Za-z._-]+\])?`,
    procBin: "^(grok|grok-[0-9].*)$",
  },
  muse: {
    command: "muse",
    versionPrefix: String.raw`(?:muse(?:\s+code)?\s+)?`,
    versionBuild: true,
    procBin: "^(muse|muse-bin.*)$",
    probeExtraSh: MUSE_EXTRA,
    installUpdate: (bin, probe) =>
      probe.extras.museLauncher === "1"
        ? {
            kind: "argv",
            file: bin,
            args: ["--version"],
            env: { MUSE_SYNC_UPDATE: "1", MUSE_LOGIN: "0", MUSE_LAUNCHER_INSTALL: null, MUSE_NO_AUTO_UPDATE: null },
          }
        : "not Muse's launcher; no known update path",
  },
  dsh: {
    command: "dsh",
    aliases: ["deepseek"],
    npmUpdate: "always",
    versionPrefix: String.raw`(?:dsh\s+)?`,
    procBin: "^dsh$",
    procPath: "@deepseek-ai/dsh/",
  },
} as const satisfies Record<string, CliTargetAdapter>;

type BuiltinCliTarget = keyof typeof CLI_ADAPTERS;
const BUILTIN_CLI_TARGETS = Object.keys(CLI_ADAPTERS) as BuiltinCliTarget[];
const adapterOf = (cli: string): CliTargetAdapter | undefined =>
  (CLI_ADAPTERS as Record<string, CliTargetAdapter>)[cli];
const isBuiltinCliTarget = (v: string): v is BuiltinCliTarget => adapterOf(v) !== undefined;
const TARGET_ALIASES: Readonly<Record<string, string>> = Object.fromEntries([
  ...BUILTIN_CLI_TARGETS.flatMap((id) => (adapterOf(id)?.aliases ?? []).map((a) => [a, id])),
  ["rex", REX_SERVER_TARGET],
]);

const REX_VERSION: Pick<CliTargetAdapter, "versionPrefix" | "versionSuffix" | "versionBuild"> = {
  versionPrefix: String.raw`(?:rex(?:\s+version)?\s+)?`,
};
const VERSION_CORE = String.raw`v?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z.-]+)?)`;

export function parseVersion(target: string, raw: string | null | undefined): string | null {
  const spec = target === REX_SERVER_TARGET ? REX_VERSION : adapterOf(target);
  if (!raw || !spec) return null;
  const lines = stripTerminalEscapes(raw)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const build = new RegExp(`^${spec.versionPrefix}v?(\\d+\\.\\d+\\.\\d+)\\s*\\(\\s*(\\1-[0-9A-Za-z.-]+)\\s*\\)$`, "i");
  const pattern = new RegExp(`^${spec.versionPrefix}${VERSION_CORE}${spec.versionSuffix ?? ""}$`, "i");
  for (const line of lines) {
    const match = (spec.versionBuild ? build.exec(line) : null) ?? pattern.exec(line);
    if (match) return (match[2] ?? match[1])!;
  }
  return null;
}

function baseCli(name: string): BuiltinCliTarget | undefined {
  const key = name.toLowerCase();
  const id = TARGET_ALIASES[key] ?? key;
  return isBuiltinCliTarget(id) ? id : undefined;
}

function commandKind(command: string, cli: BuiltinCliTarget): "builtin" | "explicit" | "wrapper" {
  if (command === cli || command === workerAdapters[cli]?.command) return "builtin";
  if (cli === "claude" && command === CLAUDE_WORKER) return "builtin";
  return command.includes("/") && basename(command) === cli ? "explicit" : "wrapper";
}

function effectiveWorker(name: string, config: Config): { cli: BuiltinCliTarget; command: string } | undefined {
  try {
    const worker = resolveWorker(name, config);
    const cli = baseCli(worker.adapter.name);
    return cli ? { cli, command: worker.command } : undefined;
  } catch {
    const own = workerConfig(config, name) ?? {};
    const cli = baseCli(own.use ?? name);
    return cli ? { cli, command: own.command ?? workerAdapters[cli]?.command ?? cli } : undefined;
  }
}

const cliSpec = (id: string, cli: string, label: string, command: string, customWrapper = false): TargetSpec => ({
  id,
  kind: "cli",
  cli,
  label,
  command,
  aliases: [],
  customWrapper,
});

export function resolveConfiguredTargets(config: Config): TargetSpec[] {
  const builtins = new Map(
    BUILTIN_CLI_TARGETS.map((cli) => [cli, cliSpec(cli, cli, workerAdapters[cli]?.label ?? cli, cli)] as const),
  );
  const custom: TargetSpec[] = [];
  const configured = [...new Set(Object.keys(config.workers ?? {}).map((n) => n.toLowerCase()))].filter(
    (n) => n !== REX_SERVER_TARGET,
  );
  const taken = new Set<string>([...BUILTIN_CLI_TARGETS, REX_SERVER_TARGET, ...configured]);
  const pending: Array<[string, BuiltinCliTarget, string]> = [];
  for (const name of [...BUILTIN_CLI_TARGETS, ...configured.filter((n) => !isBuiltinCliTarget(n))]) {
    const eff = effectiveWorker(name, config);
    if (!eff) continue;
    const kind = commandKind(eff.command, eff.cli);
    if (name === eff.cli && kind === "explicit") builtins.get(eff.cli)!.command = eff.command;
    else if (name !== eff.cli || kind === "wrapper") pending.push([name, eff.cli, eff.command]);
  }
  for (const [name, cli, command] of pending) {
    const kind = commandKind(command, cli);
    const effective = kind === "builtin" ? cli : command;
    const twin = [builtins.get(cli)!, ...custom].find(
      (t) => t.cli === cli && !t.customWrapper && t.command === effective,
    );
    if (kind !== "wrapper" && twin) {
      if (twin.id !== name && !twin.aliases.includes(name)) twin.aliases.push(name);
      continue;
    }
    let id = name;
    if (isBuiltinCliTarget(name)) {
      id = `${name}-command`;
      for (let n = 2; taken.has(id); n++) id = `${name}-command-${n}`;
      taken.add(id);
    }
    const label =
      kind === "wrapper"
        ? `${name} (custom wrapper for ${cli})`
        : kind === "explicit"
          ? `${name} (${cli} at ${command})`
          : `${name} (${cli} on PATH)`;
    custom.push(cliSpec(id, cli, label, effective, kind === "wrapper"));
  }
  custom.sort((a, b) => a.id.localeCompare(b.id));
  const rex: TargetSpec = { ...cliSpec(REX_SERVER_TARGET, "", "Rex Server", "rex"), kind: "rex-server", cli: null };
  return [...builtins.values(), ...custom, rex];
}

export function parseOnlyFilter(rawFlags: string[], targets: TargetSpec[]): string[] {
  if (rawFlags.length === 0) return targets.map((t) => t.id);
  const byName = new Map(targets.flatMap((t) => [t.id, ...t.aliases].map((n) => [n.toLowerCase(), t.id] as const)));
  for (const t of targets) byName.set(t.id.toLowerCase(), t.id);
  const wanted = new Set<string>();
  for (const part of rawFlags.flatMap((f) => f.split(",").map((p) => p.trim()))) {
    if (part === "")
      throw new UpdateError("--only needs a comma-separated list of target names with no empty entries", 2);
    const key = part.toLowerCase();
    const alias = TARGET_ALIASES[key];
    const id = byName.get(key) ?? (alias === undefined ? undefined : byName.get(alias));
    if (id === undefined) {
      const known = [...targets.map((t) => t.id), ...Object.keys(TARGET_ALIASES)].join(", ");
      throw new UpdateError(`unknown update target "${part}" (known: ${known})`, 2);
    }
    wanted.add(id);
  }
  return targets.map((t) => t.id).filter((id) => wanted.has(id));
}

function basePlan(spec: Pick<TargetSpec, "id" | "kind" | "label" | "aliases" | "customWrapper">): TargetPlan {
  const { id: targetId, kind, label, aliases, customWrapper } = spec;
  return {
    ...{ targetId, kind, label, aliases: [...aliases], customWrapper, status: "skipped", method: "unknown" },
    ...{ reason: null, note: null, action: null, displayCommand: null, currentVersion: null, diskVersion: null },
    needsRestartConfirm: false,
  };
}

const skip = (plan: TargetPlan, reason: SkipReason, note: string, method = plan.method): TargetPlan => ({
  ...plan,
  status: "skipped",
  reason,
  note: redactSecrets(note),
  method,
  action: null,
  displayCommand: null,
});

const planned = (
  plan: TargetPlan,
  method: InstallMethod,
  action: ExecAction,
  note: string | null = null,
): TargetPlan => ({
  ...plan,
  status: "planned",
  reason: null,
  method,
  action,
  displayCommand: formatDisplayCommand(action),
  note: note === null ? null : redactSecrets(note),
});

function failProbe(plan: TargetPlan, error: string): TargetPlan {
  const note = `probe failed: ${redactSecrets(error)}`;
  return { ...plan, status: "failed", reason: "probe_error", note, action: null, displayCommand: null };
}

export function hostSkippedPlan(spec: TargetSpec, reason: SkipReason, note: string): TargetPlan {
  return { ...basePlan(spec), reason, note, method: spec.customWrapper ? "custom_wrapper" : "unknown" };
}

const underMiseNode = (path: string | null): boolean => path !== null && /\/mise\/installs\/node\//.test(path);

export function classifyCliInstall(spec: TargetSpec, probe: CliProbeInfo, opts: { force?: boolean } = {}): TargetPlan {
  let plan = basePlan(spec);
  if (spec.customWrapper || probe.customWrapper) {
    const note = `custom wrapper ${spec.command}; not run or updated (update the CLI it wraps instead)`;
    return skip(plan, "custom_wrapper", note, "custom_wrapper");
  }
  if (probe.probeError !== undefined) return failProbe(plan, probe.probeError);
  const adapter = spec.cli === null ? undefined : adapterOf(spec.cli);
  if (!adapter || spec.cli === null) return skip(plan, "unknown_install_method", "not a CLI target");
  if (!probe.installed) return skip(plan, "not_installed", "not installed");
  plan = { ...plan, currentVersion: parseVersion(spec.cli, probe.versionRaw) };
  const busy = probe.inUse
    ? `in use (${probe.inUseReason ?? "running"})`
    : probe.inUseUnknown
      ? "in-use check unavailable"
      : null;
  if (busy && !opts.force) {
    return skip(plan, "in_use", probe.inUse ? busy : "could not check whether it is in use, so leaving it alone");
  }
  const blocked = adapter.blockUpdate?.(probe);
  if (blocked) return skip(plan, "custom_update_override", blocked);
  const result = classifyInstalled(plan, adapter, probe);
  if (!busy || result.status !== "planned") return result;
  return { ...result, note: redactSecrets(result.note ? `${result.note}; ${busy}; forced` : `${busy}; forced`) };
}

function classifyInstalled(plan: TargetPlan, adapter: CliTargetAdapter, probe: CliProbeInfo): TargetPlan {
  const path = probe.realPath ?? probe.resolvedPath;
  if (probe.miseTool !== null && probe.miseTool !== "node" && !underMiseNode(path)) {
    const cwd = probe.miseCwd ? { cwd: probe.miseCwd } : {};
    return planned(plan, "mise", {
      kind: "argv",
      file: "mise",
      args: ["upgrade", probe.miseTool],
      env: { MISE_YES: "1" },
      ...cwd,
    });
  }
  if (probe.isMiseShim && !underMiseNode(path))
    return skip(plan, "unknown_install_method", "mise shim without a known mise tool");
  if (probe.npmPackage !== null && probe.npmPrefix !== null) {
    const prefix = probe.npmPrefix;
    if (!probe.npmPrefixWritable)
      return skip(plan, "requires_sudo", `npm prefix ${prefix} is not writable without sudo`, "npm");
    const elsewhere = prefix !== probe.currentNpmGlobalPrefix;
    if (adapter.npmUpdate === "always" || (adapter.npmUpdate && elsewhere)) {
      const npm = probe.npmBinaryPath;
      if (npm === null || !npm.startsWith("/") || isShimPath(npm)) {
        return skip(plan, "unknown_install_method", "no verified non-shim npm executable found", "npm");
      }
      const args = ["--prefix", prefix, "install", "-g", `${probe.npmPackage}@latest`];
      const action: ExecAction = { kind: "argv", file: npm, args, env: { NPM_CONFIG_PREFIX: prefix } };
      const note = elsewhere ? `installed under npm prefix ${prefix}, not the current global prefix` : null;
      return planned(plan, "npm", action, note);
    }
  }
  if (probe.brewFormula !== null) {
    return planned(plan, "homebrew", { kind: "argv", file: "brew", args: ["upgrade", probe.brewFormula] });
  }
  const bin = probe.resolvedExecutable ?? (probe.isMiseShim ? probe.realPath : (probe.resolvedPath ?? path));
  if (bin === null) return skip(plan, "unknown_install_method", "installed, but its path is unknown");
  if (isShimPath(bin)) {
    return skip(
      plan,
      "unknown_install_method",
      "only a version-manager shim was found; its backing executable is not verified",
    );
  }
  if (adapter.installUpdate) {
    const own = adapter.installUpdate(bin, probe);
    return typeof own === "string" ? skip(plan, "unknown_install_method", own) : planned(plan, "muse_launcher", own);
  }
  if (!adapter.nativeUpdateArgs) return skip(plan, "unknown_install_method", "no known update command");
  const action: ExecAction = { kind: "argv", file: bin, args: [...adapter.nativeUpdateArgs] };
  return planned(plan, probe.npmPackage !== null ? "npm" : "native", action);
}

const KEG_PATH = /\/(?:Cellar|Caskroom)\/[^/]+\/[^/]+\//;
const REX_SPEC = {
  id: REX_SERVER_TARGET,
  kind: "rex-server",
  label: "Rex Server",
  aliases: [],
  customWrapper: false,
} as const;

export function classifyRexServerInstall(probe: RexServerProbeInfo): TargetPlan {
  const plan: TargetPlan = {
    ...basePlan({ ...REX_SPEC, aliases: [] }),
    currentVersion: parseVersion(REX_SERVER_TARGET, probe.runningVersion),
    diskVersion: parseVersion(REX_SERVER_TARGET, probe.diskVersion),
  };
  const unknown = (note: string, method?: InstallMethod) => skip(plan, "unknown_install_method", note, method);
  if (probe.isRexAppManaged) return skip(plan, "managed_by_rex_app", "managed by Rex.app", "rex_app");
  if (probe.probeError !== undefined) return failProbe(plan, probe.probeError);
  if (!probe.installed) return skip(plan, "not_installed", "not installed");
  if (probe.isSystemPackage) {
    return skip(plan, "requires_sudo", "installed by a system package manager; update it with sudo", "system_package");
  }
  if (!probe.binaryWritable) return skip(plan, "requires_sudo", "the server binary is not writable without sudo");
  const needsRestartConfirm = probe.activeSessions === null || probe.activeSessions > 0 || probe.sessionStateUnknown;
  const { brewFormula: formula, runningBinaryPath: running, os, arch, channel } = probe;
  if (formula !== null) {
    if (!probe.stableLinkPath) {
      const note = `Homebrew formula ${formula} is not linked (no prefix bin/rex); run \`brew link ${formula}\` or update it with Homebrew`;
      return unknown(note, "homebrew");
    }
    const action: ExecAction = { kind: "argv", file: "brew", args: ["upgrade", formula] };
    return { ...planned(plan, "homebrew", action), needsRestartConfirm };
  }
  if (running !== null && KEG_PATH.test(running)) {
    return unknown(
      `the running server binary (${running}) is inside a Homebrew keg whose formula could not be verified; update it with Homebrew`,
      "homebrew",
    );
  }
  if (!probe.binaryMatchesRunning) {
    const onPath = probe.pathBinaryPath ?? "none";
    return unknown(
      `the rex on PATH (${onPath}) is not the running server binary (${running ?? "unknown"}); not overwriting a different install`,
    );
  }
  const manager = probe.serviceManager;
  if (manager !== "systemd-user" && manager !== "launchd" && manager !== "none") {
    return unknown("conflicting or unknown Rex Server service ownership");
  }
  if ((os === "darwin" || os === "linux") && (arch === "arm64" || arch === "amd64") && channel && running) {
    const action: ExecAction = { kind: "rex-archive", channel, os, arch, destPath: running, serviceManager: manager };
    return { ...planned(plan, "release_archive", action), needsRestartConfirm };
  }
  return unknown(
    !channel
      ? "release channel unknown"
      : !running
        ? "running binary path unknown"
        : `no release archive for ${os}-${arch}`,
  );
}

export function orderTargets(targets: TargetPlan[]): TargetPlan[] {
  return [...targets.filter((t) => t.kind !== "rex-server"), ...targets.filter((t) => t.kind === "rex-server")];
}
