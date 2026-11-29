import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { z } from "zod";
import type { HostSpec } from "./host/protocol.ts";

function optionalFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function jsonFile(path: string): Record<string, unknown> | undefined {
  const data = optionalFile(path);
  return data === undefined ? undefined : z.record(z.string(), z.unknown()).parse(JSON.parse(data));
}

/** A small git metadata file (.git, gitdir, commondir), never one behind a symlink. */
function gitFile(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 64 * 1024) return undefined;
  return readFileSync(path, "utf8").trim();
}

function gitdirPointer(dotGit: string): string | undefined {
  const target = gitFile(dotGit)?.match(/^gitdir:\s*(.+)$/)?.[1]?.trim();
  return target ? resolve(dirname(dotGit), target) : undefined;
}

/**
 * The checkout holding dir, and the main repository's root when that checkout is a linked
 * worktree, found the way Codex and Claude find them for trust. Every link between the worktree
 * and its main repository must point back the other way; anything off gives no main root.
 */
export function gitTrustRoots(dir: string): { checkout: string; main: string | null } | null {
  try {
    let checkout = dir;
    for (;;) {
      const dotGit = lstatSync(join(checkout, ".git"), { throwIfNoEntry: false });
      // A .git folder without HEAD isn't a repository; keep looking above it.
      if (dotGit && (!dotGit.isDirectory() || lstatSync(join(checkout, ".git", "HEAD"), { throwIfNoEntry: false }))) break;
      if (checkout === dirname(checkout)) return null;
      checkout = dirname(checkout);
    }
    const dotGit = join(checkout, ".git");
    if (lstatSync(dotGit).isDirectory()) return { checkout, main: checkout };
    const gitDir = gitdirPointer(dotGit);
    if (!gitDir || !lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory()) return { checkout, main: null };
    const realGitDir = realpathSync(gitDir);
    if (basename(dirname(realGitDir)) !== "worktrees") return { checkout, main: null };
    const commonDir = dirname(dirname(realGitDir));
    const registered = gitFile(join(realGitDir, "gitdir"));
    const common = gitFile(join(realGitDir, "commondir"));
    if (!registered || !common) return { checkout, main: null };
    const registeredDotGit = resolve(realGitDir, registered);
    if (basename(registeredDotGit) !== ".git" || realpathSync(dirname(registeredDotGit)) !== realpathSync(checkout)
      || realpathSync(resolve(realGitDir, common)) !== commonDir) return { checkout, main: null };
    // The main checkout must own that common folder, through its .git folder or a gitdir pointer.
    const main = dirname(dirname(dirname(gitDir)));
    const mainDotGit = join(main, ".git");
    const mainGitDir = lstatSync(mainDotGit, { throwIfNoEntry: false })?.isDirectory() ? mainDotGit : gitdirPointer(mainDotGit);
    return { checkout, main: mainGitDir && realpathSync(mainGitDir) === commonDir ? main : null };
  } catch {
    return null;
  }
}

/**
 * The folders whose saved trust applies to workdir, most specific first. Codex and Claude both
 * count a linked worktree of a trusted repository as trusted, so their lists end at its main root.
 */
function trustKeys(provider: HostSpec["provider"], workdir: string): string[] {
  if (provider !== "codex" && provider !== "claude") return [workdir];
  const roots = gitTrustRoots(workdir);
  const keys = [workdir, ...(provider === "codex" && roots ? [roots.checkout] : []), ...(roots?.main ? [roots.main] : [])];
  return [...new Set(keys)];
}

/** Saved trust in a CLI's TOML: folder to trusted or not, for entries written by the CLI. */
function tomlTrust(config: string, grok: boolean): Map<string, boolean> {
  const saved = new Map<string, boolean>();
  if (/"{3}|'{3}/.test(config)) return saved;
  let project: string | undefined;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      const section = /^\[\s*(projects|folders)\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*\]\s*(?:#.*)?$/.exec(line);
      const key = section?.[1] === (grok ? "folders" : "projects") ? section?.[2] : undefined;
      project = key && (key.startsWith("'") ? key.slice(1, -1) : JSON.parse(key));
      continue;
    }
    if (!project) continue;
    const value = grok
      ? /^trusted\s*=\s*(true|false)\s*(?:#.*)?$/.exec(line)?.[1]
      : /^trust_level\s*=\s*(?:"(\w+)"|'(\w+)')\s*(?:#.*)?$/.exec(line)?.slice(1).find(Boolean);
    if (value !== undefined && !saved.has(project)) saved.set(project, value === "true" || value === "trusted");
  }
  return saved;
}

export function recordsFolderTrust(provider: HostSpec["provider"], configHome: string, workdir: string): boolean {
  try {
    const keys = trustKeys(provider, workdir);
    if (provider === "claude") {
      const state = jsonFile(join(configHome, ".claude.json"))
        ?? (configHome === join(homedir(), ".claude") ? jsonFile(join(homedir(), ".claude.json")) : undefined);
      const projects = state?.projects as Record<string, { hasTrustDialogAccepted?: boolean }> | undefined;
      return keys.some((key) => projects?.[key]?.hasTrustDialogAccepted === true);
    }
    if (provider === "muse") {
      const directory = process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "muse") : configHome;
      const state = jsonFile(join(directory, "trust.json"));
      const projects = state?.projects as Record<string, { decision?: string }> | undefined;
      return projects?.[workdir]?.decision === "trusted";
    }

    // Recognize trust entries written by the CLI. Other spellings require explicit trust.
    const grok = provider === "grok";
    const config = optionalFile(join(configHome, grok ? "trusted_folders.toml" : "config.toml"));
    if (!config) return false;
    const saved = tomlTrust(config, grok);
    // Like Codex, the most specific saved decision wins, so an untrusted worktree stays untrusted.
    const decision = keys.find((key) => saved.has(key));
    return decision !== undefined && saved.get(decision) === true;
  } catch {
    // Missing or unreadable trust evidence requires explicit consent.
  }
  return false;
}

function hasClaudeHooks(directory: string): boolean {
  return ["settings.json", "settings.local.json"].some((name) => {
    const hooks = jsonFile(join(directory, name))?.hooks;
    return hooks !== undefined && (typeof hooks !== "object" || hooks === null || Object.keys(hooks).length > 0);
  });
}

export function hasProjectHooks(provider: HostSpec["provider"], workdir: string, configHome: string): boolean {
  try {
    if (provider === "claude") return hasClaudeHooks(join(workdir, ".claude"));
    const roots = provider === "codex" ? gitTrustRoots(workdir) : null;
    // Codex can discover a project root above the nearest .git through custom markers.
    // Check every possible project layer before starting the provider.
    for (let layer = workdir; ; layer = dirname(layer)) {
      if (provider === "grok" || provider === "muse") {
        const directory = join(layer, provider === "grok" ? ".grok" : ".muse");
        const entries = provider === "grok" ? ["hooks", "plugins"] : ["hooks.json", "hooks", "plugins"];
        if (directory !== configHome && entries.some((name) =>
          lstatSync(join(directory, name), { throwIfNoEntry: false }))) return true;
        if (join(layer, ".claude") !== join(homedir(), ".claude") && hasClaudeHooks(join(layer, ".claude"))) return true;
        if (layer === dirname(layer) || lstatSync(join(layer, ".git"), { throwIfNoEntry: false })) return false;
        continue;
      }
      // In a linked worktree, Codex reads hooks from the main checkout's matching folder.
      const inCheckout = roots?.main && roots.main !== roots.checkout ? relative(roots.checkout, layer) : undefined;
      const mirror = inCheckout !== undefined && !inCheckout.startsWith("..") ? [join(roots!.main!, inCheckout, ".codex")] : [];
      for (const directory of [join(layer, ".codex"), ...mirror]) {
        if (directory === configHome) continue;
        if (lstatSync(join(directory, "hooks.json"), { throwIfNoEntry: false })) return true;
        const config = optionalFile(join(directory, "config.toml")) ?? "";
        if (/^\s*(?:\[\[?\s*(?:hooks|["']hooks["'])(?:\s*\.|\s*\])|(?:hooks|["']hooks["'])\s*[.=])/m
          .test(config)) return true;
      }
      if (layer === dirname(layer)) return false;
    }
  } catch {
    // Unreadable settings cannot establish that the directory has no hooks.
    return true;
  }
}
