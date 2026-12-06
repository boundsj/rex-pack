// Saved playbooks: Markdown files in the rex-pack config folder that tell the parent agent how to run
// the pack. rex-pack only lists and removes them; it never runs a playbook's steps.
import { readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { type Config, configPath } from "./config.ts";
import { expandHome } from "./sys/fs.ts";
import { gitRevParse } from "./sys/process.ts";
import { resolveWorker } from "./workers.ts";

export const PLAYBOOK_NAME = /^[a-z0-9][a-z0-9_-]*$/;
const field = z.string().min(1).optional();
export const PlaybookRole = z.strictObject({ worker: z.string().min(1), model: field, effort: field, speed: field });
export const PlaybookFront = z.strictObject({
  description: z
    .string({ error: (i) => (i.input === undefined ? "is required" : "must be text") })
    .min(1, "must not be empty"),
  name: z.string().regex(PLAYBOOK_NAME, "use lowercase letters, digits, - and _").optional(),
  repo: z.string().min(1).optional(),
  roles: z.record(z.string(), z.unknown()).optional(),
});

export type FrontMap = { [key: string]: FrontValue };
export type FrontValue = string | null | FrontMap;
/** A role as written: a field-level error keeps the role listed with its raw value. */
export type PlaybookRole = { worker: string; model?: FrontValue; effort?: FrontValue; speed?: FrontValue };
export type PlaybookScope = "global" | "project";
export type PlaybookEntry = {
  name: string;
  scope: PlaybookScope | null;
  repo: string | null;
  here: boolean;
  description: string | null;
  path: string;
  roles: Record<string, PlaybookRole>;
  wins: boolean;
  shadowed_by: string | null;
  errors: string[];
};
export type PlaybookListing = { dir: string; repo: string | null; warnings: string[]; playbooks: PlaybookEntry[] };
export type PlaybookRemoval = { removed: { name: string; scope: PlaybookScope; path: string } };
export type PlaybookOptions = { dir: string; cwd: string; config: Config };

export const playbooksDir = (): string => join(dirname(resolve(configPath())), "playbooks");

const FENCE = /^---[ \t]*$/;
const PAIR = /^([A-Za-z0-9_][A-Za-z0-9_-]*):(?:[ \t]+(.*))?$/;
const VALUE = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|\{.*?\}|.*?)(?:[ \t]+#.*)?$/;
const ITEM = /\s*([A-Za-z0-9_][A-Za-z0-9_-]*):\s+("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,{}[\]"'#]*?)\s*([,}])/y;
const UNSAFE = /^(?:[[\]{}|>&*!%@`?,"']|-(?:\s|$))|:(?:\s|$)/;
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);

function fail(line: number, message: string): never {
  throw new Error(`line ${line}: ${message}`);
}

function setKey(map: FrontMap, key: string, value: FrontValue, n: number): void {
  if (RESERVED.has(key)) fail(n, `"${key}" can't be used as a key`);
  if (key in map) fail(n, `"${key}" is set twice`);
  map[key] = value;
}

/**
 * SAFETY: front matter is a strict YAML subset: `key: value` lines, space indents, and one-line
 * `{ k: v }` maps. Every value is text or null, and maps have a null prototype.
 */
export function parseFrontMatter(text: string): FrontMap {
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r?\n/);
  if (!FENCE.test(lines[0] ?? ""))
    throw new Error("missing front matter: start the file with a line of three dashes (---)");
  const close = lines.findIndex((line, i) => i > 0 && FENCE.test(line));
  if (close < 0) throw new Error("front matter has no closing --- line");
  const root: FrontMap = Object.create(null);
  const stack = [{ indent: 0, map: root }];
  let open: { key: string; map: FrontMap; indent: number } | null = null;
  for (let i = 1; i < close; i++) {
    const line = lines[i] ?? "";
    if (/^\s*(#.*)?$/.test(line)) continue;
    const indent = line.search(/[^ ]/);
    const pair = PAIR.exec(line.slice(indent).trimEnd());
    if (!pair) return fail(i + 1, 'expected "key: value"');
    if (open && indent > open.indent) {
      const child: FrontMap = Object.create(null);
      open.map[open.key] = child;
      stack.push({ indent, map: child });
    }
    open = null;
    while (stack.length > 1 && indent < (stack.at(-1)?.indent ?? 0)) stack.pop();
    const top = stack.at(-1) ?? stack[0];
    if (!top || indent !== top.indent) return fail(i + 1, "indentation doesn't line up with the lines above");
    const [, key = "", rest = ""] = pair;
    const value = VALUE.exec(rest)?.[1] ?? "";
    if (rest === "" || rest.startsWith("#")) open = { key, map: top.map, indent };
    setKey(top.map, key, open ? null : value.startsWith("{") ? inlineMap(value, i + 1) : scalar(value, i + 1), i + 1);
  }
  return root;
}

function scalar(raw: string, n: number): string {
  if (/^'(?:[^']|'')*'$/.test(raw)) return raw.slice(1, -1).replaceAll("''", "'");
  if (/^"(?:[^"\\]|\\.)*"$/.test(raw)) {
    try {
      return JSON.parse(raw.replace(/\t/g, "\\t")) as string;
    } catch {
      return fail(n, "bad escape in double-quoted text");
    }
  }
  if (UNSAFE.test(raw)) fail(n, `quote this value, or fix its quotes: ${raw}`);
  return raw;
}

function inlineMap(raw: string, n: number): FrontMap {
  const map: FrontMap = Object.create(null);
  if (/^\{\s*\}$/.test(raw)) return map;
  ITEM.lastIndex = 1;
  for (let end = ""; end !== "}"; ) {
    const item = ITEM.exec(raw);
    if (!item) return fail(n, 'expected "{ key: value, ... }" on one line');
    const [, key = "", value = "", sep = ""] = item;
    if (value === "") fail(n, `${key} in the inline map needs a value`);
    setKey(map, key, scalar(value, n), n);
    end = sep;
  }
  if (ITEM.lastIndex !== raw.length) fail(n, "unexpected text after the closing }");
  return map;
}

type Lookup = { id: string | null; dir: string } | { error: string; code?: string | undefined };

/** Git's whole stderr (LC_ALL=C) when discovery finds no repository, and nothing else. */
const NOT_A_REPO =
  /^fatal: not a git repository \(or any (?:of the parent directories\): \.git|parent up to mount point [^\n]*\)\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.)$/;

function realpath(path: string): { real: string } | { error: string; code?: string | undefined } {
  try {
    return { real: realpathSync.native(path) };
  } catch (e) {
    return { error: message(e), code: (e as NodeJS.ErrnoException).code };
  }
}

/** A repository's identity: the realpath of its common git dir, shared by its linked worktrees. */
function repoOf(path: string, cache: Map<string, Lookup>): Lookup {
  const at = realpath(path);
  if ("error" in at) return at;
  const dir = at.real;
  const hit = cache.get(dir);
  if (hit) return hit;
  const r = gitRevParse(dir, ["--path-format=absolute", "--git-common-dir"]);
  const git = r.status === 0 ? realpath(r.stdout.trim()) : undefined;
  const failed =
    r.error?.message ?? (r.signal ? `git stopped by ${r.signal}` : r.stderr.trim() || `git exited ${r.status}`);
  let found: Lookup = { error: git && "error" in git ? git.error : failed };
  if (git && "real" in git) found = { id: git.real, dir };
  else if (r.status === 128 && NOT_A_REPO.test(r.stderr.trim())) found = { id: null, dir };
  cache.set(dir, found);
  return found;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const absent = (code?: string) => code === "ENOENT" || code === "ENOTDIR";
const usable = (v: FrontValue | undefined) => (typeof v === "string" && v !== "" ? v : undefined);
const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

type Issue = { path: PropertyKey[]; message: string };
const issueText = (prefix: string, issue: Issue): string =>
  `${[prefix, ...issue.path.map(String)].filter(Boolean).join(".") || "front matter"}: ${issue.message}`;

/** `role` is null only when the role can't be read at all: not a map, unknown keys, or no worker text. */
function readRole(raw: unknown): { role: PlaybookRole | null; issues: Issue[] } {
  const parsed = PlaybookRole.safeParse(raw);
  const fields = (parsed.success ? parsed.data : raw) as Record<string, FrontValue>;
  const issues = (parsed.error?.issues ?? []) as Issue[];
  const worker = (raw as Record<string, unknown> | null)?.worker;
  if (issues.some((i) => i.path.length === 0 || (i.path[0] === "worker" && typeof worker !== "string"))) {
    return { role: null, issues };
  }
  const role: PlaybookRole = { worker: fields.worker as string };
  for (const f of ["model", "effort", "speed"] as const)
    if (Object.hasOwn(fields, f)) role[f] = fields[f] as FrontValue;
  return { role, issues };
}

type Scanned = PlaybookEntry & { participates: boolean };
type Ctx = { config: Config; here: string | null; repo: string | null; cache: Map<string, Lookup>; warnings: string[] };

function scan(opts: PlaybookOptions): { listing: PlaybookListing; scanned: Scanned[] } {
  const ctx: Ctx = { config: opts.config, here: null, repo: null, cache: new Map(), warnings: [] };
  const found = repoOf(opts.cwd, ctx.cache);
  if ("id" in found) ctx.here = found.id;
  else
    ctx.warnings.push(
      `couldn't tell which repository ${opts.cwd} is in (${found.error}), so no project playbook applies here`,
    );
  ctx.repo = ctx.here !== null && basename(ctx.here) === ".git" ? dirname(ctx.here) : null;
  let files: string[] = [];
  try {
    files = readdirSync(opts.dir).filter((n) => n.endsWith(".md") && !n.startsWith("."));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const scanned = files
    .filter((file) => isFile(join(opts.dir, file)))
    .map((file) => scanFile(join(opts.dir, file), file.slice(0, -3), ctx));
  const byName = new Map<string, Scanned[]>();
  for (const e of scanned) if (e.participates) byName.set(e.name, [...(byName.get(e.name) ?? []), e]);
  for (const [name, group] of byName) {
    const [projects, globals] = [group.filter((e) => e.scope === "project"), group.filter((e) => e.scope === "global")];
    for (const same of [projects, globals]) {
      for (const e of same.length > 1 ? same : []) {
        const others = same.filter((o) => o !== e).map((o) => o.path);
        e.errors.push(`another ${e.scope} playbook here is also named "${name}": ${others.join(", ")}`);
      }
    }
    const top = projects.length ? projects : globals;
    const winner = top.length === 1 ? top[0] : undefined;
    if (!winner) continue;
    for (const e of group) e.shadowed_by = e === winner ? null : winner.path;
    winner.wins = true;
  }
  const rank = (s: PlaybookScope | null) => (s === "project" ? 0 : s === "global" ? 1 : 2);
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  scanned.sort((a, b) => cmp(a.name, b.name) || rank(a.scope) - rank(b.scope) || cmp(a.path, b.path));
  const playbooks = scanned.map(({ participates: _, ...entry }) => entry);
  return { listing: { dir: opts.dir, repo: ctx.repo, warnings: ctx.warnings, playbooks }, scanned };
}

function scanFile(path: string, stem: string, ctx: Ctx): Scanned {
  const entry: Scanned = {
    ...{ name: stem, scope: null, repo: null, here: false, description: null, path, roles: {}, wins: false },
    ...{ shadowed_by: null, errors: [], participates: false },
  };
  let data: FrontMap;
  try {
    data = parseFrontMatter(readFileSync(path, "utf8"));
  } catch (e) {
    entry.errors.push((e as NodeJS.ErrnoException).code ? `can't read: ${message(e)}` : message(e));
    return entry;
  }
  const { name, description, roles, repo } = data;
  const validName =
    typeof name === "string" ? PLAYBOOK_NAME.test(name) : name === undefined && PLAYBOOK_NAME.test(stem);
  if (validName && typeof name === "string") entry.name = name;
  if (name === undefined && !validName) {
    entry.errors.push(`file name "${stem}" isn't a valid playbook name; rename the file or set name:`);
  }
  for (const issue of PlaybookFront.safeParse(data).error?.issues ?? []) entry.errors.push(issueText("", issue));
  if (typeof description === "string") entry.description = description;
  for (const [role, raw] of Object.entries(roles !== null && typeof roles === "object" ? roles : {})) {
    const { role: read, issues } = readRole(raw);
    for (const issue of issues) entry.errors.push(issueText(`roles.${role}`, issue));
    if (!read) continue;
    entry.roles[role] = read;
    if (read.worker === "") continue;
    try {
      resolveWorker(read.worker, ctx.config, usable(read.model), usable(read.effort), undefined, usable(read.speed));
    } catch (e) {
      entry.errors.push(`roles.${role}: ${message(e)}`);
    }
  }
  if (repo === undefined) Object.assign(entry, { scope: "global", here: true });
  else if (typeof repo !== "string" || !placeProject(entry, repo, ctx)) return entry;
  entry.participates = validName;
  return entry;
}

/** Scope a project playbook; true when it applies here and may claim its name. */
function placeProject(entry: Scanned, given: string, ctx: Ctx): boolean {
  const expanded = expandHome(given);
  if (!isAbsolute(expanded)) {
    entry.errors.push(`repo: must be an absolute path or start with ~/ (got "${given}")`);
    return false;
  }
  Object.assign(entry, { scope: "project", repo: resolve(expanded) });
  if (ctx.here === null) return false;
  const found = repoOf(resolve(expanded), ctx.cache);
  if ("error" in found) {
    if (!absent(found.code)) {
      ctx.warnings.push(`couldn't check repo: ${given} in ${entry.path} (${found.error}), so it doesn't apply here`);
    }
    return false;
  }
  if (found.id !== ctx.here) return false;
  entry.here = true;
  if (ctx.repo === null || found.dir === ctx.repo) return true;
  entry.errors.push(`repo: ${given} is inside this repository; set it to its main checkout, ${ctx.repo}`);
  return false;
}

export const listPlaybooks = (opts: PlaybookOptions): PlaybookListing => scan(opts).listing;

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
  if (pool.length > 1) {
    throw new Error(
      `more than one ${scope} playbook is named "${name}": ${pool.map((e) => e.path).join(", ")}; delete the file you mean`,
    );
  }
  const target = pool[0];
  if (!target) {
    let text = opts.global
      ? `no global playbook named "${name}"`
      : `no playbook named "${name}" here (see rex-pack playbooks)`;
    for (const e of scanned) {
      if (e.participates || e.name !== name || (e.scope === "project" && !e.here)) continue;
      text += `; ${e.path} has ${e.scope === null ? "front matter " : ""}errors, so fix or delete that file`;
    }
    throw new Error(text);
  }
  unlinkSync(target.path);
  return { removed: { name, scope, path: target.path } };
}
