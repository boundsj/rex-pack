import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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

export function recordsFolderTrust(provider: HostSpec["provider"], configHome: string, workdir: string): boolean {
  try {
    if (provider === "claude") {
      const state = jsonFile(join(configHome, ".claude.json"))
        ?? (configHome === join(homedir(), ".claude") ? jsonFile(join(homedir(), ".claude.json")) : undefined);
      const projects = state?.projects as Record<string, { hasTrustDialogAccepted?: boolean }> | undefined;
      return projects?.[workdir]?.hasTrustDialogAccepted === true;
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
    if (!config || /"{3}|'{3}/.test(config)) return false;
    const lines = config.split(/\r?\n/);
    let project = false;
    for (const raw of lines) {
      const line = raw.trim();
      if (line.startsWith("[")) {
        const section = /^\[\s*(projects|folders)\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*\]\s*(?:#.*)?$/.exec(line);
        const key = section?.[1] === (grok ? "folders" : "projects") ? section?.[2] : undefined;
        project = !!key && (key.startsWith("'") ? key.slice(1, -1) : JSON.parse(key)) === workdir;
      } else if (project && (grok ? /^trusted\s*=\s*true\s*(?:#.*)?$/ : /^trust_level\s*=\s*(?:"trusted"|'trusted')\s*(?:#.*)?$/).test(line)) return true;
    }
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
      const directory = join(layer, ".codex");
      if (directory !== configHome) {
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
