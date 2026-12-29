import {
  closeSync,
  constants,
  type FSWatcher,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  watch,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { inside } from "../sys/fs.ts";
import { gitRepoRoot } from "../sys/process.ts";

// Only settings with known ask-safe semantics are supported by the isolated Reader bridges.
const empty = z.array(z.never());
const rules = {
  allow: empty.optional(),
  allowedTools: empty.optional(),
  permissionRules: empty.optional(),
  autoApprove: z.literal(false).optional(),
  ask: z.array(z.string()).optional(),
  deny: z.array(z.string()).optional(),
};
const noHooks = z.strictObject({});
const common = {
  ...rules,
  $schema: z.string().optional(),
  theme: z.string().optional(),
  model: z.string().optional(),
  hooks: noHooks.optional(),
};
export const readerClaudeSettings = z.strictObject({
  ...common,
  fastMode: z.boolean().optional(),
  permissions: z.strictObject({ ...rules, defaultMode: z.literal("default").optional() }).optional(),
});
const agySettings = z.strictObject({
  ...common,
  toolPermission: z.literal("request-review").optional(),
  permissions: z.strictObject(rules).optional(),
  trustedWorkspaces: z.array(z.string()).optional(),
});

const entry = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function directory(base: string, name: string) {
  const path = join(base, name);
  const st = entry(path);
  if (!st) return;
  if (!st.isDirectory() || !(st.mode & 0o444) || !(st.mode & 0o111)) throw new Error("Invalid settings directory.");
  return path;
}

function readText(path: string, file = lstatSync(path)) {
  if (!file.isFile()) throw new Error("Invalid settings file.");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || !(st.mode & 0o444) || st.nlink !== 1 || st.size > 1_048_576)
      throw new Error("Invalid settings.");
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

function settings(base: string, file: string): unknown {
  const path = join(base, file);
  const st = entry(path);
  return st ? JSON.parse(readText(path, st)) : {};
}

function checkAgy(home: string) {
  const gemini = directory(home, ".gemini");
  if (!gemini) return null;
  for (const name of ["config", "antigravity-cli"]) {
    const dir = directory(gemini, name);
    if (!dir) continue;
    if (["hooks.json", "mcp_config.json", "plugins.json"].some((file) => entry(join(dir, file)))) return "settings";
    const plugins = directory(dir, "plugins");
    if (plugins && readdirSync(plugins).length) return "settings";
    if (name === "config") {
      const projects = directory(dir, "projects");
      if (projects && readdirSync(projects).length) return "settings";
    } else agySettings.parse(settings(dir, "settings.json"));
  }
  return null;
}

function checkResources(dir: string): void {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.isDirectory()) {
      const child = directory(dir, item.name);
      if (!child) throw new Error("Missing settings directory.");
      checkResources(child);
    } else if (/allowed-tools|permissionMode|hooks/i.test(readText(join(dir, item.name)))) {
      throw new Error("Unsupported Claude permissions.");
    }
  }
}

function checkClaude(layer: string, ...files: string[]) {
  const dir = directory(layer, ".claude");
  if (!dir) return null;
  for (const file of ["settings.json", ...files]) {
    const value = settings(dir, file);
    if (value && typeof value === "object" && "hooks" in value && !noHooks.safeParse(value.hooks).success)
      return "hooks";
    readerClaudeSettings.parse(value);
  }
  for (const name of ["skills", "commands", "agents"]) {
    const resources = directory(dir, name);
    if (resources) checkResources(resources);
  }
  return null;
}

export function readerSettingsBlock(
  provider: "claude" | "agy" | "pi",
  home: string,
  project: string,
  options: { skipUserHome?: boolean } = {},
) {
  if (provider === "pi") return null;
  try {
    const root = gitRepoRoot(project)?.checkout ?? project;
    if (!inside(root, project) || realpathSync(root) !== root || realpathSync(project) !== project) return "settings";
    if (provider === "agy") return checkAgy(home);
    if (!options.skipUserHome) {
      const userFiles = ["remote-settings.json"];
      if (home === root) userFiles.push("settings.local.json");
      if (checkClaude(home, ...userFiles)) return "hooks";
    }
    for (let layer = project; ; layer = dirname(layer)) {
      if (layer !== home && checkClaude(layer, "settings.local.json")) return "hooks";
      if (layer === root || layer === dirname(layer)) return null;
    }
  } catch {
    return "settings";
  }
}

const CLAUDE_ROOT_NAMES = new Set([".claude", ".git"]);
const AGY_ROOT_NAMES = new Set([".gemini", ".agents", ".agent", "_agents", "_agent", ".git"]);
const AGY_PROJECT_DOTS = [".agents", ".agent", "_agents", "_agent"] as const;
const CLAUDE_RESOURCE_DIRS = ["skills", "commands", "agents"] as const;

type WatchTarget = { base: string; dir: string; recursive: boolean; names?: ReadonlySet<string> };

function watchTargets(provider: "claude" | "agy", home: string, project: string, skipUserHome = false): WatchTarget[] {
  const root = gitRepoRoot(project)?.checkout ?? project;
  const layers: string[] = [];
  if (inside(root, project)) {
    for (let layer = project; ; layer = dirname(layer)) {
      layers.push(layer);
      if (layer === root || layer === dirname(layer)) break;
    }
  }
  const baseFor = (dir: string) => (inside(home, dir) ? home : root);
  const roots = [
    ...new Set([
      ...(skipUserHome && provider === "claude" ? [] : [home]),
      ...layers.filter((l) => !skipUserHome || l !== home),
    ]),
  ];
  const targets: WatchTarget[] = [];
  const names = provider === "agy" ? AGY_ROOT_NAMES : CLAUDE_ROOT_NAMES;
  for (const dir of roots) targets.push({ base: baseFor(dir), dir, recursive: false, names });
  if (provider === "agy") {
    const gemini = join(home, ".gemini");
    targets.push(
      { base: home, dir: gemini, recursive: false },
      { base: home, dir: join(gemini, "config"), recursive: false },
      { base: home, dir: join(gemini, "config", "projects"), recursive: false },
      { base: home, dir: join(gemini, "config", "plugins"), recursive: false },
      { base: home, dir: join(gemini, "antigravity-cli"), recursive: false },
      { base: home, dir: join(gemini, "antigravity-cli", "plugins"), recursive: false },
    );
    for (const layer of layers) {
      const base = baseFor(layer);
      if (layer !== home) targets.push({ base, dir: join(layer, ".gemini"), recursive: false });
      for (const dot of AGY_PROJECT_DOTS) {
        const dotDir = join(layer, dot);
        targets.push(
          { base, dir: dotDir, recursive: false },
          { base, dir: join(dotDir, "plugins"), recursive: false },
          { base, dir: join(dotDir, "agents"), recursive: false },
        );
      }
    }
  } else {
    for (const dir of roots) {
      const base = baseFor(dir);
      const claude = join(dir, ".claude");
      targets.push({ base, dir: claude, recursive: false });
      for (const sub of CLAUDE_RESOURCE_DIRS) targets.push({ base, dir: join(claude, sub), recursive: true });
    }
  }
  return targets;
}

function attachWatch(dir: string, recursive: boolean, onEvent: (filename: string | Buffer | null) => void): FSWatcher {
  return watch(dir, { persistent: false, recursive }, (_event, filename) => onEvent(filename));
}

function noParentSymlinks(base: string, target: string): "ok" | "missing" | "unsafe" {
  if (!inside(base, target)) return "unsafe";
  const baseStat = entry(base);
  if (!baseStat?.isDirectory()) return "unsafe";
  if (target === base) return "ok";
  const parts = target.slice(base.length).split("/").filter(Boolean);
  let cur = base;
  for (const part of parts) {
    cur = join(cur, part);
    const st = entry(cur);
    if (!st) return "missing";
    if (!st.isDirectory()) return "unsafe";
  }
  return "ok";
}

type ActiveWatcher = { watcher: FSWatcher; dev: number; ino: number };

function rootSnapshot(dir: string, names: ReadonlySet<string>) {
  let out = "";
  for (const name of names) {
    const st = entry(join(dir, name));
    out += st ? `${name}:${st.dev}:${st.ino}:${st.mode}:${st.mtimeMs}:${st.size};` : `${name}:-;`;
  }
  return out;
}

function syncWatchers(
  targets: WatchTarget[],
  watchers: Map<string, ActiveWatcher>,
  fingerprints: Map<string, string>,
  onChange: () => void,
  onFail: () => void,
  isClosed: () => boolean,
): boolean {
  let added = false;
  const wanted = new Set(targets.map((t) => t.dir));
  for (const [dir, active] of watchers) {
    if (!wanted.has(dir)) {
      active.watcher.close();
      watchers.delete(dir);
      fingerprints.delete(dir);
    }
  }
  for (const { base, dir, recursive, names } of targets) {
    const pathState = noParentSymlinks(base, dir);
    const current = watchers.get(dir);
    if (pathState === "unsafe") {
      onFail();
      return false;
    }
    if (pathState === "missing") {
      if (current) {
        current.watcher.close();
        watchers.delete(dir);
        fingerprints.delete(dir);
      }
      continue;
    }
    const st = entry(dir);
    if (!st?.isDirectory()) {
      onFail();
      return false;
    }
    if (current && current.dev === st.dev && current.ino === st.ino) continue;
    if (current) {
      current.watcher.close();
      watchers.delete(dir);
    }
    if (names) fingerprints.set(dir, rootSnapshot(dir, names));
    try {
      const watcher = attachWatch(dir, recursive, (filename) => {
        if (isClosed()) return;
        try {
          if (names) {
            if (typeof filename === "string" && !names.has(filename)) return;
            const next = rootSnapshot(dir, names);
            if (next === fingerprints.get(dir)) return;
            fingerprints.set(dir, next);
          }
          onChange();
        } catch {
          onFail();
        }
      });
      watcher.on("error", () => onFail());
      watchers.set(dir, { watcher, dev: st.dev, ino: st.ino });
      added = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") onChange();
      else {
        onFail();
        return false;
      }
    }
  }
  return added;
}

// SAFETY: Bounded out-of-band observer for local Reader settings and workspace config directories.
// Watches only parent config directories (never traversing arbitrary project trees), refuses
// parent symlinks, fails closed on watcher/FS errors or unsupported recursive watching, handles
// atomic replacement and newly created config directories, and closes all handles on stop.
// Reduces the mid-turn detection window for local file changes; does not enforce provider/managed policy.
export function watchReaderSettings(
  provider: "claude" | "agy" | "pi",
  home: string,
  project: string,
  check: () => boolean,
  onBlocked: () => void,
  options: { skipUserHome?: boolean } = {},
): { close: () => void } {
  if (provider === "pi") return { close: () => undefined };
  const watchers = new Map<string, ActiveWatcher>();
  const fingerprints = new Map<string, string>();
  let timer: NodeJS.Timeout | undefined;
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    timer = undefined;
    for (const { watcher } of watchers.values()) watcher.close();
    watchers.clear();
  };

  const trigger = () => {
    if (closed) return;
    close();
    onBlocked();
  };

  const schedule = () => {
    if (closed || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      verify();
    }, 25);
    timer.unref?.();
  };

  const sync = () =>
    !closed &&
    syncWatchers(
      watchTargets(provider, home, project, !!options.skipUserHome),
      watchers,
      fingerprints,
      schedule,
      trigger,
      () => closed,
    );

  const verify = () => {
    if (closed) return;
    try {
      if (check()) return trigger();
      if (sync() && !closed && check()) trigger();
    } catch {
      trigger();
    }
  };

  try {
    sync();
    if (!closed && check()) queueMicrotask(() => trigger());
  } catch {
    queueMicrotask(() => trigger());
  }
  return { close };
}
