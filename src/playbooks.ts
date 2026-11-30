// Saved playbooks: Markdown files in the rex-pack config folder that tell the parent agent how to run
// the pack. rex-pack only lists and removes them; it never runs a playbook's steps.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { configPath, type Config } from "./config.ts";
import { parseFrontMatter, type FrontValue } from "./frontmatter.ts";
import { resolveWorker } from "./workers.ts";

export const PLAYBOOK_NAME = /^[a-z0-9][a-z0-9_-]*$/;

export const PlaybookRole = z.strictObject({
  worker: z.string().min(1),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  speed: z.string().min(1).optional(),
});

export const PlaybookFront = z.strictObject({
  description: z
    .string({ error: (i) => (i.input === undefined ? "is required" : "must be text") })
    .min(1, "must not be empty"),
  name: z.string().regex(PLAYBOOK_NAME, "use lowercase letters, digits, - and _").optional(),
  repo: z.string().min(1).optional(),
  roles: z.record(z.string(), z.unknown()).optional(), // each role is checked once, on its own
});

/**
 * A role as written. `worker` is always text. A field-level error (an empty or non-text model,
 * effort, or speed) leaves the role listed with the raw value, so a request that overrides that
 * field can still use the rest of the role.
 */
export interface PlaybookRole {
  worker: string;
  model?: FrontValue;
  effort?: FrontValue;
  speed?: FrontValue;
}
export type PlaybookScope = "global" | "project";

export interface PlaybookEntry {
  /** `name:` if it is a valid name, else the file name without .md. */
  name: string;
  /** null: front matter unreadable, or `repo:` not absolute or not text. */
  scope: PlaybookScope | null;
  /** The repository a project playbook names (`repo:`, with ~ expanded); null for global or unscoped. */
  repo: string | null;
  /** Can apply in this folder: global, or a project playbook for this repository. */
  here: boolean;
  description: string | null;
  /** join(dir, file): absolute, not realpath'd, so remove deletes what is listed. */
  path: string;
  /** Every role whose worker is readable, even when a model, effort, or speed field has an error. */
  roles: Record<string, PlaybookRole>;
  wins: boolean;
  /** Path of this name's unique winner here; null if none or ambiguous. */
  shadowed_by: string | null;
  errors: string[];
}
export interface PlaybookListing {
  dir: string;
  repo: string | null;
  warnings: string[];
  playbooks: PlaybookEntry[];
}
export interface PlaybookRemoval {
  removed: { name: string; scope: PlaybookScope; path: string };
}
export interface PlaybookOptions {
  dir: string;
  cwd: string;
  config: Config;
}

export function playbooksDir(): string {
  return join(dirname(resolve(configPath())), "playbooks");
}

/** `~` and `~/x` only; `~user` is left as is. */
export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

// ---------------------------------------------------------------------------------------------
// Repo identity

// Variables that point git at a repository other than the one holding `dir`: git's own
// `rev-parse --local-env-vars` list (git 2.54) plus the two discovery limits.
const GIT_LOCATION_ENV = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
];

type RepoLookup = { id: string | null } | { error: string };

/** Git's whole stderr (LC_ALL=C) when discovery finds no repository, and nothing else. */
const NOT_A_REPO =
  /^fatal: not a git repository \(or any (?:of the parent directories\): \.git|parent up to mount point [^\n]*\)\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.)$/;

/**
 * A repository's identity: the realpath of its common git dir, shared by the main checkout and
 * its linked worktrees. Separate-git-dir checkouts and submodules aren't supported. `dir` is
 * already realpath'd; one git call per distinct dir per listing.
 */
function repoLookup(dir: string, cache: Map<string, RepoLookup>): RepoLookup {
  const hit = cache.get(dir);
  if (hit) return hit;
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" }; // fixed locale: the "not a git repository" check reads stderr
  for (const name of GIT_LOCATION_ENV) delete env[name];
  const r = spawnSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"], timeout: 5_000,
  });
  let found: RepoLookup;
  if (r.status === 0) {
    try {
      found = { id: realpathSync.native(r.stdout.trim()) };
    } catch (e) {
      found = { error: (e as Error).message };
    }
  } else if (r.status === 128 && NOT_A_REPO.test(r.stderr.trim())) {
    // Not a repository. Any other exit 128 (bad config, a dangling .git file, ...) is a failed lookup.
    found = { id: null };
  } else {
    found = {
      error: r.error?.message ?? (r.signal ? `git stopped by ${r.signal}` : r.stderr.trim() || `git exited ${r.status}`),
    };
  }
  cache.set(dir, found);
  return found;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const absent = (e: unknown): boolean => {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

// ---------------------------------------------------------------------------------------------
// Roles

type Issue = { path: PropertyKey[]; message: string };

const issueText = (prefix: string, issue: Issue): string =>
  `${[prefix, ...issue.path.map(String)].filter(Boolean).join(".") || "front matter"}: ${issue.message}`;

/** Read one role. `role` is null only when the role can't be read at all. */
function readRole(raw: unknown): { role: PlaybookRole | null; issues: Issue[] } {
  const parsed = PlaybookRole.safeParse(raw);
  if (parsed.success) return { role: pickRole(parsed.data as Record<string, unknown>), issues: [] };
  const issues = parsed.error.issues as Issue[];
  // Unreadable: not a map, unknown keys, or no worker text at all. A present but bad worker (an empty
  // string) or any other field error is about one field, so the role stays listed for a request to fix.
  const worker = (raw as Record<string, unknown> | null)?.worker;
  const unreadable = issues.some((i) => i.path.length === 0 || (i.path[0] === "worker" && typeof worker !== "string"));
  return { role: unreadable ? null : pickRole(raw as Record<string, unknown>), issues };
}

function pickRole(raw: Record<string, unknown>): PlaybookRole {
  const role: PlaybookRole = { worker: raw.worker as string };
  for (const field of ["model", "effort", "speed"] as const) {
    if (Object.hasOwn(raw, field)) role[field] = raw[field] as FrontValue;
  }
  return role;
}

const usable = (value: FrontValue | undefined): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

// ---------------------------------------------------------------------------------------------
// Scan

interface Scanned extends PlaybookEntry {
  /** Applies here and has a valid name: takes part in precedence and removal. */
  participates: boolean;
}

function scan(opts: PlaybookOptions): { listing: PlaybookListing; scanned: Scanned[] } {
  const cache = new Map<string, RepoLookup>();
  const warnings: string[] = [];

  let here: string | null = null;
  try {
    const found = repoLookup(realpathSync.native(opts.cwd), cache);
    if ("error" in found) {
      warnings.push(`couldn't tell which repository ${opts.cwd} is in (${found.error}), so no project playbook applies here`);
    } else here = found.id;
  } catch (e) {
    warnings.push(`couldn't tell which repository ${opts.cwd} is in (${message(e)}), so no project playbook applies here`);
  }
  const repo = here !== null && basename(here) === ".git" ? dirname(here) : null;

  let files: string[] = [];
  try {
    files = readdirSync(opts.dir, { withFileTypes: true })
      .map((d) => d.name)
      .filter((n) => n.endsWith(".md") && !n.startsWith("."));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }

  const scanned: Scanned[] = [];
  for (const file of files) {
    const path = join(opts.dir, file);
    try {
      if (!statSync(path).isFile()) continue; // folders, FIFOs, sockets, dangling links
    } catch {
      continue;
    }
    scanned.push(scanFile(path, file.slice(0, -3), opts.config, here, repo, cache, warnings));
  }

  // Precedence: duplicates per scope first, then scope.
  const byName = new Map<string, Scanned[]>();
  for (const e of scanned) {
    if (e.participates) byName.set(e.name, [...(byName.get(e.name) ?? []), e]);
  }
  for (const [name, group] of byName) {
    for (const scope of ["project", "global"] as const) {
      const same = group.filter((e) => e.scope === scope);
      if (same.length < 2) continue;
      for (const e of same) {
        const others = same.filter((o) => o !== e).map((o) => o.path).join(", ");
        e.errors.push(`another ${scope} playbook here is also named "${name}": ${others}`);
      }
    }
    const projects = group.filter((e) => e.scope === "project");
    const top = projects.length ? projects : group.filter((e) => e.scope === "global");
    if (top.length !== 1) continue; // ambiguous: no winner
    const winner = top[0] as Scanned;
    winner.wins = true;
    for (const e of group) if (e !== winner) e.shadowed_by = winner.path;
  }

  const rank = (s: PlaybookScope | null) => (s === "project" ? 0 : s === "global" ? 1 : 2);
  scanned.sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1
    : rank(a.scope) - rank(b.scope)
    || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const playbooks = scanned.map(({ participates: _participates, ...entry }) => entry);
  return { listing: { dir: opts.dir, repo, warnings, playbooks }, scanned };
}

/** Read one file into an entry. Every file is listed; `here` says whether it can apply in this folder. */
function scanFile(
  path: string, stem: string, config: Config, here: string | null, repo: string | null,
  cache: Map<string, RepoLookup>, warnings: string[],
): Scanned {
  const entry: Scanned = {
    name: stem, scope: null, repo: null, here: false, description: null, path, roles: {}, wins: false,
    shadowed_by: null, errors: [], participates: false,
  };

  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    entry.errors.push(`can't read: ${message(e)}`);
    return entry;
  }
  let data;
  try {
    data = parseFrontMatter(text).data;
  } catch (e) {
    entry.errors.push(message(e));
    return entry;
  }

  // A name is valid when `name:` is a valid string, or is absent and the file name is valid.
  let validName: boolean;
  if (typeof data.name === "string") {
    if (PLAYBOOK_NAME.test(data.name)) entry.name = data.name;
    validName = PLAYBOOK_NAME.test(data.name);
  } else {
    validName = data.name === undefined && PLAYBOOK_NAME.test(stem);
    if (data.name === undefined && !validName) {
      entry.errors.push(`file name "${stem}" isn't a valid playbook name; rename the file or set name:`);
    }
  }

  const front = PlaybookFront.safeParse(data);
  if (!front.success) for (const issue of front.error.issues) entry.errors.push(issueText("", issue as Issue));
  if (typeof data.description === "string") entry.description = data.description;

  if (data.roles !== null && typeof data.roles === "object") {
    for (const [role, raw] of Object.entries(data.roles)) {
      const { role: read, issues } = readRole(raw);
      for (const issue of issues) entry.errors.push(issueText(`roles.${role}`, issue));
      if (!read) continue;
      entry.roles[role] = read;
      // Same local checks as launch; fields with their own error are left out so this reports the worker.
      if (read.worker === "") continue; // already reported as a field error; nothing to resolve yet
      try {
        resolveWorker(read.worker, config, usable(read.model), usable(read.effort), undefined, usable(read.speed));
      } catch (e) {
        entry.errors.push(`roles.${role}: ${message(e)}`);
      }
    }
  }

  // Scope and visibility.
  const given = data.repo;
  if (given === undefined) {
    entry.scope = "global";
    entry.here = true;
  } else if (typeof given !== "string") {
    return entry; // unscoped: zod already reported it
  } else {
    const expanded = expandHome(given);
    if (!isAbsolute(expanded)) {
      entry.errors.push(`repo: must be an absolute path or start with ~/ (got "${given}")`);
      return entry;
    }
    entry.scope = "project";
    entry.repo = resolve(expanded);
    if (here === null) return entry; // not in a repository here: lists, but can't apply
    let canonical: string;
    try {
      canonical = realpathSync.native(resolve(expanded));
    } catch (e) {
      if (!absent(e)) warnings.push(`couldn't check repo: ${given} in ${path} (${message(e)}), so it doesn't apply here`);
      return entry;
    }
    const found = repoLookup(canonical, cache);
    if ("error" in found) {
      warnings.push(`couldn't check repo: ${given} in ${path} (${found.error}), so it doesn't apply here`);
      return entry;
    }
    if (found.id !== here) return entry; // another repo, a second clone, or not a repo
    entry.here = true;
    if (repo !== null && canonical !== repo) {
      // A worktree, subfolder, or .git path of this repository: listed, but it doesn't claim the name.
      entry.errors.push(`repo: ${given} is inside this repository; set it to its main checkout, ${repo}`);
      return entry;
    }
  }
  entry.participates = validName;
  return entry;
}

export function listPlaybooks(opts: PlaybookOptions): PlaybookListing {
  return scan(opts).listing;
}

export function removePlaybook(opts: PlaybookOptions & { name: string; global: boolean }): PlaybookRemoval {
  const { listing, scanned } = scan(opts);
  const { name } = opts;
  if (!opts.global && listing.warnings.length) {
    throw new Error(
      `can't tell which playbook wins here (${listing.warnings[0]}); fix that, or pass --global to remove a global playbook`,
    );
  }
  const named = scanned.filter((e) => e.participates && e.name === name);
  const scope: PlaybookScope = opts.global || !named.some((e) => e.scope === "project") ? "global" : "project";
  const pool = named.filter((e) => e.scope === scope);

  if (pool.length === 0) {
    let text = opts.global ? `no global playbook named "${name}"` : `no playbook named "${name}" here (see rex-pack playbooks)`;
    for (const e of scanned) {
      if (e.participates || e.name !== name || (e.scope === "project" && !e.here)) continue; // other repositories' files
      text += e.scope === null
        ? `; ${e.path} has front matter errors, so fix or delete that file`
        : `; ${e.path} has errors, so fix or delete that file`;
    }
    throw new Error(text);
  }
  if (pool.length > 1) {
    throw new Error(`more than one ${scope} playbook is named "${name}": ${pool.map((e) => e.path).join(", ")}; delete the file you mean`);
  }
  const target = pool[0] as Scanned;
  unlinkSync(target.path); // a link removes only the link
  return { removed: { name, scope, path: target.path } };
}
