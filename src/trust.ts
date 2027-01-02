import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { z } from "zod";
import type { ProviderId } from "./protocol/common.ts";
import type { HostSpec } from "./protocol/host.ts";
import { PROVIDERS, type ProviderDescriptor } from "./providers/registry.ts";
import { hasAgyProjectConfig } from "./providers/shared.ts";
import { expandHome, inside } from "./sys/fs.ts";
import { type GitRoots, gitRepoRoot } from "./sys/process.ts";
import { isWorktreeDir } from "./worktrees.ts";

/** keys: the folders whose saved trust applies, most specific first, as the CLI looks them up. */
interface TrustPolicy {
  keys(workdir: string, roots: GitRoots | null, inParentFolder: boolean): string[];
  saved(keys: string[], configHome: string, configDirEnv: string | null): boolean;
  hooks(workdir: string, configHome: string): boolean;
}

const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false });
function optionalFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

const parse = (data?: string) =>
  data === undefined ? undefined : z.record(z.string(), z.unknown()).parse(JSON.parse(data));
const jsonFile = (path: string) => parse(optionalFile(path));
/** dir and each folder above it, up to and including root. */
const upTo = (dir: string, top: string): string[] =>
  dir === top || !inside(top, dir) ? [dir] : [dir, ...upTo(dirname(dir), top)];

const SECTION = /^\[\s*(projects|folders)\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*\]\s*(?:#.*)?$/;
const GROK_VALUE = /^trusted\s*=\s*(true|false)\s*(?:#.*)?$/;
const CODEX_VALUE = /^trust_level\s*=\s*(?:"(\w+)"|'(\w+)')\s*(?:#.*)?$/;

/** Saved trust in a CLI's TOML, for entries written by the CLI: whether the first matching key is trusted. */
const tomlSaved = (file: string, grok: boolean) => (keys: string[], configHome: string) => {
  const config = optionalFile(join(configHome, file));
  if (!config || /"{3}|'{3}/.test(config)) return false;
  const saved = new Map<string, boolean>();
  let project: string | undefined;
  for (const line of config.split(/\r?\n/).map((raw) => raw.trim())) {
    if (line.startsWith("[")) {
      const section = SECTION.exec(line);
      const key = section?.[1] === (grok ? "folders" : "projects") ? section[2] : undefined;
      project = key && (key.startsWith("'") ? key.slice(1, -1) : JSON.parse(key));
      continue;
    }
    const value = grok ? GROK_VALUE.exec(line)?.[1] : CODEX_VALUE.exec(line)?.slice(1).find(Boolean);
    if (project && value && !saved.has(project)) saved.set(project, value === "true" || value === "trusted");
  }
  return firstDecision(keys, saved);
};

const firstDecision = (keys: string[], saved: Map<string, boolean>) =>
  saved.get(keys.find((k) => saved.has(k)) ?? "") === true;
const hasClaudeHooks = (directory: string) =>
  ["settings.json", "settings.local.json"].some((name) => {
    const hooks = jsonFile(join(directory, name))?.hooks;
    return hooks !== undefined && (typeof hooks !== "object" || hooks === null || Object.keys(hooks).length > 0);
  });

/** Grok and Muse load hooks and plugins from every project layer up to the repository root. */
const layeredHooks = (dotDir: string, entries: string[]) => (workdir: string, configHome: string) => {
  for (let layer = workdir; ; layer = dirname(layer)) {
    const directory = join(layer, dotDir);
    if (directory !== configHome && entries.some((name) => exists(join(directory, name)))) return true;
    if (join(layer, ".claude") !== join(homedir(), ".claude") && hasClaudeHooks(join(layer, ".claude"))) return true;
    if (layer === dirname(layer) || exists(join(layer, ".git"))) return false;
  }
};

const CODEX_HOOKS = /^\s*(?:\[\[?\s*(?:hooks|["']hooks["'])(?:\s*\.|\s*\])|(?:hooks|["']hooks["'])\s*[.=])/m;
const codexDirHooks = (dir: string) =>
  !!exists(join(dir, "hooks.json")) || CODEX_HOOKS.test(optionalFile(join(dir, "config.toml")) ?? "");

/** Codex can find a project root above the nearest .git, and in a linked worktree it reads the main checkout's. */
function codexHooks(workdir: string, configHome: string): boolean {
  const roots = gitRepoRoot(workdir);
  for (let layer = workdir; ; layer = dirname(layer)) {
    const rel = roots?.main && roots.main !== roots.checkout ? relative(roots.checkout, layer) : "..";
    const dirs = [join(layer, ".codex"), ...(rel.startsWith("..") ? [] : [join(roots!.main!, rel, ".codex")])];
    if (dirs.some((dir) => dir !== configHome && codexDirHooks(dir))) return true;
    if (layer === dirname(layer)) return false;
  }
}

const repo = (r: GitRoots | null, main = true) => (r ? [r.checkout, ...(main && r.main ? [r.main] : [])] : []);
const projects = (file: string) =>
  (jsonFile(file)?.projects ?? {}) as Record<string, Record<string, unknown> | undefined>;

const POLICIES: Record<ProviderId, TrustPolicy> = {
  codex: { keys: (w, roots) => [w, ...repo(roots)], saved: tomlSaved("config.toml", false), hooks: codexHooks },
  // Claude keeps state in $CLAUDE_CONFIG_DIR/.claude.json, else ~/.claude.json, and has no saved "untrusted".
  claude: {
    keys: (workdir, roots) => [...(roots ? upTo(workdir, roots.checkout) : [workdir]), ...repo(roots).slice(1)],
    saved: (keys, _home, configDir) => {
      const saved = projects(join(configDir || homedir(), ".claude.json"));
      return keys.some((key) => saved[key]?.hasTrustDialogAccepted === true);
    },
    hooks: (workdir) => {
      const root = gitRepoRoot(workdir)?.checkout ?? workdir;
      return upTo(workdir, root).some((dir) => hasClaudeHooks(join(dir, ".claude")));
    },
  },
  // Antigravity stores trusted folders in ~/.gemini/antigravity-cli/settings.json (trustedWorkspaces).
  agy: {
    keys: (workdir, roots, inParent) => [
      ...(roots ? upTo(workdir, roots.checkout) : [workdir]),
      ...(inParent && roots?.main ? [roots.main] : []),
    ],
    saved: (keys, configHome) => {
      const list = jsonFile(join(configHome, "settings.json"))?.trustedWorkspaces;
      if (!Array.isArray(list)) return false;
      const clean = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);
      const trusted = new Set(list.filter((entry): entry is string => typeof entry === "string").map(clean));
      return keys.some((key) => trusted.has(key));
    },
    hooks: (workdir) => hasAgyProjectConfig(workdir),
  },
  // Grok reads only the main repository's root (the folder itself outside a repository).
  grok: {
    keys: (workdir, roots) => [roots ? (roots.main ?? roots.checkout) : workdir],
    saved: tomlSaved("trusted_folders.toml", true),
    hooks: layeredHooks(".grok", ["hooks", "plugins"]),
  },
  // SAFETY: OpenCode saves no folder trust; project config is suppressed at launch unless hooks were trusted.
  opencode: { keys: (workdir) => [workdir], saved: () => false, hooks: () => false },
  // SAFETY: Pi saves no folder trust and has no hooks file; --no-approve suppresses project resources.
  pi: { keys: (workdir) => [workdir], saved: () => false, hooks: () => false },
  // Muse doesn't extend a repository's trust to its worktrees; rex-pack does for the parent agent's own.
  muse: {
    keys: (workdir, roots, inParent) => [workdir, ...repo(roots, inParent)],
    saved: (keys, configHome) => {
      const xdg = process.env.XDG_CONFIG_HOME;
      const saved = Object.entries(projects(join(xdg ? join(xdg, "muse") : configHome, "trust.json")));
      const decided = saved.filter(([, p]) => typeof p?.decision === "string");
      return firstDecision(keys, new Map(decided.map(([path, p]) => [path, p?.decision === "trusted"])));
    },
    hooks: layeredHooks(".muse", ["hooks.json", "hooks", "plugins"]),
  },
  // SAFETY: dsh saves no folder trust and runs no code from a folder: its overlays and plugins load only from
  // DSH_HOME, and it refuses a folder's .env that sets DSH_*, PATH, NODE_OPTIONS or an endpoint.
  dsh: { keys: (workdir) => [workdir], saved: () => false, hooks: () => false },
};

type TrustOptions = { inParentFolder?: boolean };

/** Whether the worker's CLI saved trust for workdir. configDirEnv is its config variable as the worker sees it. */
export function recordsFolderTrust(
  provider: ProviderId,
  configHome: string,
  workdir: string,
  configDirEnv: string | null = null,
  opts: TrustOptions = {},
) {
  try {
    const policy = POLICIES[provider];
    const keys = [...new Set(policy.keys(workdir, gitRepoRoot(workdir), !!opts.inParentFolder))];
    return policy.saved(keys, configHome, configDirEnv);
  } catch {
    return false;
  }
}

/** Unreadable settings can't establish that the folder has no hooks, so they count as hooks. */
export function hasProjectHooks(provider: ProviderId, workdir: string, configHome: string): boolean {
  try {
    return POLICIES[provider].hooks(workdir, configHome);
  } catch {
    return true;
  }
}

type WorkerSettings = Pick<HostSpec, "provider" | "workdir" | "configDirEnv" | "configHome">;

const resolveConfigDir = (provider: ProviderId, value: string) => {
  const { expandConfigDirHome }: ProviderDescriptor = PROVIDERS[provider];
  return resolve(expandConfigDirHome ? expandHome(value) : value);
};

const configHomeFor = (provider: ProviderId, configDirEnv: string | null) =>
  configDirEnv
    ? resolveConfigDir(provider, configDirEnv)
    : resolve(join(homedir(), PROVIDERS[provider].configDirectory));

export function workerSettings(provider: ProviderId, workdir: string): WorkerSettings {
  const { configDirEnv: variable }: ProviderDescriptor = PROVIDERS[provider];
  const configDir = variable ? process.env[variable] : undefined;
  const configDirEnv = configDir ? resolveConfigDir(provider, configDir) : (configDir ?? null);
  const configHome = configHomeFor(provider, configDirEnv);
  return { provider, workdir, configDirEnv, configHome };
}

/** Recheck the files the worker will use. A previous absence of hooks grants no permission. */
export function trustProblem(
  { provider, workdir, configDirEnv, configHome }: WorkerSettings,
  opts: TrustOptions & { trust: boolean; trustHooks: boolean; worktreeRoot?: string | null },
): string | null {
  const { folderTrust, label } = PROVIDERS[provider];
  if (!isWorktreeDir(opts.worktreeRoot ?? workdir, workdir)) return "worker folder changed";
  if (configHome !== configHomeFor(provider, configDirEnv)) return "the worker's configuration folder changed";
  if (folderTrust !== "none" && !opts.trust && !recordsFolderTrust(provider, configHome, workdir, configDirEnv, opts)) {
    return `folder is untrusted: ${label} has no saved trust for ${workdir} or its repository. If you made this folder for the task or it is the user's project, launch again with --trust`;
  }
  if (!opts.trustHooks && hasProjectHooks(provider, workdir, configHome))
    return "project hooks need approval; launch with --trust-hooks";
  return null;
}
