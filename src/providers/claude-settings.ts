import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, matchesGlob, relative, resolve } from "node:path";
import { z } from "zod";
import type { HostSpec } from "../protocol/host.ts";
import type { Failure } from "../protocol/session.ts";
import { inside } from "../sys/fs.ts";
import type { ClaudeSettingsFile } from "./claude-auth.ts";
import { ProviderFailure } from "./errors.ts";
import { asRecord } from "./shared.ts";

type SettingsFile = ClaudeSettingsFile & { base: string; editBase?: string };

const managedDir = process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code";
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export function claudeHome(env: NodeJS.ProcessEnv): string {
  return env.HOME || homedir();
}

export function claudeSettingsHome(cwd: string, env: NodeJS.ProcessEnv): string {
  return resolve(cwd, env.CLAUDE_CONFIG_DIR || join(claudeHome(env), ".claude"));
}

export function readClaudeSettings(cwd: string, env: NodeJS.ProcessEnv, managed = managedDir): SettingsFile[] {
  const config = claudeSettingsHome(cwd, env);
  const files: SettingsFile[] = [];
  const add = (path: string, base: string, editBase = base) => {
    try {
      files.push({ path, base, editBase, text: readFileSync(path, "utf8") });
    } catch (error) {
      if (!absent(error)) throw new Error(`Could not read Claude settings in ${path}.`, { cause: error });
    }
  };
  add(join(config, "settings.json"), config);
  add(join(config, "remote-settings.json"), cwd);
  const top = spawnSync("/usr/bin/git", ["rev-parse", "--show-toplevel"], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 5000,
  });
  const root = top.status === 0 ? top.stdout.trimEnd() : cwd;
  for (const base of new Set([cwd, root])) {
    add(join(base, ".claude", "settings.json"), base, cwd);
    add(join(base, ".claude", "settings.local.json"), base, cwd);
  }
  add(join(managed, "managed-settings.json"), cwd);
  const dropIns = join(managed, "managed-settings.d");
  let entries: string[];
  try {
    entries = readdirSync(dropIns);
  } catch (error) {
    if (!absent(error)) throw new Error(`Could not read Claude settings in ${dropIns}.`, { cause: error });
    entries = [];
  }
  for (const name of entries.sort()) {
    if (!name.startsWith(".") && name.endsWith(".json")) add(join(dropIns, name), cwd);
  }
  if (process.platform === "darwin" && managed === managedDir) {
    const profiles = "/Library/Managed Preferences";
    const name = "com.anthropic.claudecode.plist";
    for (const path of [join(profiles, userInfo().username, name), join(profiles, name)]) {
      if (!statSync(path, { throwIfNoEntry: false })) continue;
      const plist = spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", path], {
        env,
        encoding: "utf8",
        timeout: 5000,
      });
      if (plist.status !== 0) throw new Error(`Could not read Claude managed settings in ${path}.`);
      files.push({ path, base: cwd, text: plist.stdout });
    }
  }
  return files;
}

const record = (value: unknown): Record<string, unknown> => asRecord(value) ?? {};

// SAFETY: unlike sys/fs canonicalPath, an unreadable ancestor (EACCES, ELOOP) throws, so the check fails closed.
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if (!absent(error) && (error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    const parent = dirname(path);
    return parent === path ? path : resolve(canonical(parent), relative(parent, path));
  }
}

function matchesAncestor(pattern: string, path: string): boolean {
  for (let ancestor = path; ; ancestor = dirname(ancestor)) {
    if (matchesGlob(ancestor, pattern)) return true;
    if (ancestor === dirname(ancestor)) return false;
  }
}

function editWritePattern(rule: unknown, home: string, base: string, cwd: string): string | null {
  if (typeof rule !== "string") return null;
  const match = /^(Edit|Write|NotebookEdit|MultiEdit)(?:\(([\s\S]*)\))?$/.exec(rule.trim());
  if (!match) return null;
  const [, tool, path] = match;
  if (path === undefined || path === "*") return "/";
  // Only Edit rules match specific paths across the file-writing tools.
  if (tool !== "Edit" || !path || path.startsWith("!")) return null;
  if (path.startsWith("//")) return resolve("/", path.slice(2));
  if (path.startsWith("~/")) return resolve(home, path.slice(2));
  if (path.startsWith("/")) return resolve(base, path.slice(1));
  return resolve(cwd, path.includes("/") ? path : `**/${path}`);
}

function overlapsHost(pattern: string, state: string, host: string): boolean {
  const glob = /[*?[\\]/;
  if (!glob.test(pattern)) {
    const root = canonical(pattern);
    return inside(root, state) || inside(root, host) || inside(host, root);
  }
  const firstGlob = pattern.search(glob);
  const root = dirname(`${pattern.slice(0, firstGlob)}*`);
  const realRoot = canonical(root);
  let prefix = resolve(realRoot, relative(root, pattern));
  if (inside(host, realRoot) || matchesAncestor(prefix, host)) return true;
  // A pattern can also match a file that the host has not created yet.
  while (prefix !== realRoot) {
    if (matchesGlob(host, prefix)) return true;
    prefix = dirname(prefix);
  }
  return false;
}

export function checkClaudeWritableSettings(
  spec: Pick<HostSpec, "stateDir" | "hostDir" | "workdir">,
  home: string,
  files: readonly SettingsFile[],
): Failure | null {
  const state = realpathSync(spec.stateDir);
  const host = realpathSync(spec.hostDir);
  for (const file of files) {
    let settings: Record<string, unknown>;
    try {
      // An empty managed settings document is an empty configuration.
      settings = record(JSON.parse(file.text.trim() || "{}"));
    } catch {
      return {
        class: "provider",
        code: "claude_settings_invalid",
        retryable: false,
        message: `Could not inspect Claude writable roots in ${file.path}.`,
      };
    }
    const permissions = record(settings.permissions);
    const filesystem = record(record(settings.sandbox).filesystem);
    const writable = (key: string, path: string): Failure => ({
      class: "provider",
      code: "claude_host_state_writable",
      retryable: false,
      message: `Claude ${key} in ${file.path} grants write access to host state via ${path}.`,
    });
    if (Array.isArray(permissions.allow)) {
      for (const rule of permissions.allow) {
        const pattern = editWritePattern(rule, home, file.editBase ?? file.base, spec.workdir);
        if (pattern && overlapsHost(pattern, state, host)) return writable("permissions.allow", pattern);
      }
    }
    for (const [key, entries, base] of [
      ["permissions.additionalDirectories", permissions.additionalDirectories, spec.workdir],
      ["sandbox.filesystem.allowWrite", filesystem.allowWrite, file.base],
    ] as const) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (typeof entry !== "string" || !entry.trim()) continue;
        const absolute =
          entry === "~" ? home : entry.startsWith("~/") ? resolve(home, entry.slice(2)) : resolve(base, entry);
        const root = canonical(
          key === "sandbox.filesystem.allowWrite" ? absolute.replace(/\/\*\*$/, "") || "/" : absolute,
        );
        const glob = key === "sandbox.filesystem.allowWrite" && process.platform === "darwin" && /[*?]/.test(root);
        if (inside(root, state) || inside(root, host) || inside(host, root) || (glob && matchesAncestor(root, host))) {
          return writable(key, root);
        }
      }
    }
  }
  return null;
}

export function assertClaudeWritableSettings(spec: HostSpec, cwd: string, env: NodeJS.ProcessEnv): void {
  let failure: Failure | null;
  try {
    failure = checkClaudeWritableSettings({ ...spec, workdir: cwd }, claudeHome(env), readClaudeSettings(cwd, env));
  } catch (error) {
    throw new ProviderFailure({
      class: "provider",
      code: "claude_settings_unreadable",
      retryable: false,
      message: error instanceof Error ? error.message : "Could not inspect Claude writable roots.",
    });
  }
  if (failure) throw new ProviderFailure(failure);
}

const settingsObject = z.record(z.string(), z.unknown());
const sources = z.array(z.object({ source: z.string(), settings: settingsObject }));
const loadedSettings = z.object({ effective: settingsObject, sources });

/**
 * SAFETY: checks the settings a running Claude reports it loaded (the get_settings control reply), which
 * can include remote managed policy that was not on disk before spawn. Undefined when the reply is malformed.
 */
export function checkLoadedClaudeSettings(
  spec: HostSpec,
  env: NodeJS.ProcessEnv,
  reply: unknown,
): Failure | null | undefined {
  const loaded = loadedSettings.safeParse(reply);
  if (!loaded.success) return undefined;
  const { effective, sources: list } = loaded.data;
  const files = (list.length ? list : [{ source: "effective settings", settings: effective }]).map((entry) => {
    const base = entry.source === "userSettings" ? claudeSettingsHome(spec.workdir, env) : spec.workdir;
    return { path: entry.source, base, text: JSON.stringify(entry.settings) };
  });
  return checkClaudeWritableSettings(spec, claudeHome(env), files);
}
