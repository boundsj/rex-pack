// A stateful, executable fake `rex` CLI. Run directly, this file is the CLI (and, with `__pane`, the
// supervisor of one pane's real process); imported, fakeRexCli() installs a `rex` wrapper on disk.
// State lives in world.json under a lock, every call is logged to calls.jsonl, and session events
// are appended to events.jsonl for `rex events`. Panes run their command as a real detached
// process group: output goes to the pane's screen, `send` text goes to its stdin.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

export interface StatusRecord {
  id?: string;
  state?: string;
  kind?: string;
  app?: string;
  effective_app?: string;
  msg?: string;
  updated_at?: string;
}

export interface Block {
  session: string;
  window: string;
  label: string | null;
  cwd: string | null;
  command: string[];
  closed: boolean;
  status: StatusRecord[];
}

export interface World {
  up: boolean;
  n: number;
  sessions: Record<
    string,
    { label: string; active: string | null; windows: Array<{ id: string; focused: string | null }> }
  >;
  blocks: Record<string, Block>;
  /** Replies forced by argument prefix, checked before the model. */
  force: Array<{ prefix: string[]; code: number; stdout: string; stderr?: string }>;
}

export interface Call {
  args: string[];
  stdin: string | null;
  env: { REX_SESSION: string | null; REX_BLOCK: string | null };
}

export interface RexEvent {
  type: string;
  session_id: string;
  block_id: string;
  [key: string]: unknown;
}

const HELPER = fileURLToPath(import.meta.url);
const NODE_ARGS = ["--experimental-strip-types", "--no-warnings", HELPER];
// Key names match case-insensitively, as Rex reads them (the driver sends "enter").
const KEYS: Record<string, string> = { enter: "\n", tab: "\t", escape: "\x1b", bspace: "\x7f", space: " " };

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function jsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

/** Run `fn` on the world under a directory lock; a lock older than 5s is from a dead writer. */
function withWorld<T>(dir: string, fn: (world: World) => T): T {
  const lock = join(dir, "world.lock");
  for (let tries = 0; ; tries++) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > 5_000 || tries > 2_000) rmSync(lock, { recursive: true, force: true });
      sleepSync(5);
    }
  }
  try {
    const world = readJson<World>(join(dir, "world.json"), {} as World);
    const out = fn(world);
    // Readers do not hold the writer lock. Publish only a complete snapshot.
    const next = join(dir, `world-${process.pid}.tmp`);
    writeFileSync(next, JSON.stringify(world));
    renameSync(next, join(dir, "world.json"));
    return out;
  } finally {
    rmdirSync(lock);
  }
}

const paneDir = (dir: string, block: string) => join(dir, "panes", block.replaceAll(":", "_"));

function emit(dir: string, event: RexEvent): void {
  appendFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ ...event, at: new Date().toISOString() })}\n`);
}

/** Run a write that may race the test's teardown removing the fake's folder. */
function quietly(write: () => void): void {
  try {
    write();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function signal(pid: number | null | undefined, sig: NodeJS.Signals, group: boolean): void {
  if (!pid) return;
  try {
    process.kill(group ? -pid : pid, sig);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function signalGroup(pid: number | null | undefined, sig: NodeJS.Signals): void {
  signal(pid, sig, true);
}

function killPane(dir: string, block: string, signal: NodeJS.Signals): void {
  signalGroup(readJson<{ child?: number }>(join(paneDir(dir, block), "pane.json"), {}).child, signal);
}

export function fakeRexCli(t: TestContext, seed: Partial<World> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-fake-rex-")));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  mkdirSync(join(dir, "panes"));
  const rexBin = join(bin, "rex");
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  writeFileSync(
    rexBin,
    `#!/bin/sh\nFAKE_REX_DIR=${quote(dir)} exec ${[process.execPath, ...NODE_ARGS].map(quote).join(" ")} "$@"\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "calls.jsonl"), "");
  writeFileSync(join(dir, "events.jsonl"), "");
  writeFileSync(
    join(dir, "world.json"),
    JSON.stringify({ up: true, n: 0, sessions: {}, blocks: {}, force: [], ...seed }),
  );
  const update = <T>(fn: (world: World) => T): T => withWorld(dir, fn);
  const read = (): World => readJson<World>(join(dir, "world.json"), {} as World);
  const closeAll = () => {
    for (const block of Object.keys(read().blocks ?? {})) {
      const pane = readJson<{ supervisor?: number; child?: number }>(join(paneDir(dir, block), "pane.json"), {});
      signal(pane.supervisor, "SIGKILL", false);
      signalGroup(pane.child, "SIGKILL");
      if (existsSync(paneDir(dir, block))) quietly(() => writeFileSync(join(paneDir(dir, block), "closed"), ""));
    }
  };
  t.after(() => {
    closeAll();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  });

  return {
    dir,
    bin,
    rexBin,
    /** Environment for anything that should find this fake as `rex` on PATH. */
    env: (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
      const { WT_HOME: _wt, REX_PACK_WORKTREES_DIR: _dir, ...base } = process.env;
      return { ...base, PATH: `${bin}:${process.env.PATH ?? ""}`, ...extra };
    },
    read,
    update,
    calls: (): Call[] => jsonLines<Call>(join(dir, "calls.jsonl")),
    clearCalls: () => writeFileSync(join(dir, "calls.jsonl"), ""),
    events: (): RexEvent[] => jsonLines<RexEvent>(join(dir, "events.jsonl")),
    /** A session with one idle pane (no process), e.g. the parent pane that runs rex-pack. */
    addSession: (label = "test"): { sessionId: string; windowId: string; blockId: string } =>
      update((world) => {
        const [sessionId, windowId, blockId] = [
          nextId(world, "session"),
          nextId(world, "window"),
          nextId(world, "block"),
        ];
        world.sessions[sessionId] = { label, active: windowId, windows: [{ id: windowId, focused: blockId }] };
        world.blocks[blockId] = {
          session: sessionId,
          window: windowId,
          label,
          cwd: null,
          command: [],
          closed: false,
          status: [],
        };
        return { sessionId, windowId, blockId };
      }),
    /** Replace a pane's program status, as the pane's program would report it. */
    setStatus: (block: string, records: StatusRecord[]) => setStatus(dir, block, records),
    screen: (block: string): string => readScreen(dir, block),
    exit: (block: string): { code: number | null; signal: string | null } | null =>
      readJson(join(paneDir(dir, block), "exit.json"), null),
    closeAll,
  };
}

function nextId(world: World, kind: string): string {
  world.n++;
  return `${kind}:00000000-0000-4000-8000-${String(world.n).padStart(12, "0")}`;
}

function setStatus(dir: string, block: string, records: StatusRecord[]): void {
  const session = withWorld(dir, (world) => {
    const b = world.blocks[block];
    if (!b) throw new Error(`no block ${block}`);
    b.status = records;
    return b.session;
  });
  emit(dir, { type: "program_status_changed", session_id: session, block_id: block });
}

function readScreen(dir: string, block: string): string {
  const path = join(paneDir(dir, block), "screen.txt");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function parse(args: string[]) {
  const dash = args.indexOf("--");
  const head = dash >= 0 ? args.slice(0, dash) : args;
  const command = dash >= 0 ? args.slice(dash + 1) : [];
  const flags: Record<string, string> = {};
  const words: string[] = [];
  for (let i = 0; i < head.length; i++) {
    const arg = head[i]!;
    if (/^(-s|-b|--split|--label|--cwd)$/.test(arg)) flags[arg] = head[++i] ?? "";
    else if (!arg.startsWith("-")) words.push(arg);
  }
  return { words, flags, command };
}

function cli(dir: string) {
  const args = process.argv.slice(2);
  // Fixed before the call is logged: a test that sees the `events` call knows later events reach it.
  const eventsOffset = statSync(join(dir, "events.jsonl")).size;
  const stdin = args.at(-1) === "-" || /^(send|fake)$/.test(args[0] ?? "") ? readFileSync(0, "utf8") : null;
  appendFileSync(
    join(dir, "calls.jsonl"),
    `${JSON.stringify({
      args,
      stdin,
      env: { REX_SESSION: process.env.REX_SESSION ?? null, REX_BLOCK: process.env.REX_BLOCK ?? null },
    })}\n`,
  );
  const out = (value: unknown): never => {
    process.stdout.write(typeof value === "string" ? value : `${JSON.stringify(value)}\n`);
    process.exit(0);
  };
  const fail = (code: number, message: string): never => {
    process.stderr.write(`${message}\n`);
    process.exit(code);
  };
  const world = readJson<World>(join(dir, "world.json"), {} as World);
  for (const f of world.force ?? []) {
    if (f.prefix.every((p, i) => args[i] === p)) {
      if (f.stderr) process.stderr.write(f.stderr);
      if (f.code !== 0) process.exit(f.code);
      out(f.stdout);
    }
  }
  const { words, flags, command } = parse(args);
  const verb = words.slice(0, 2).join(" ");
  if (verb === "api call" && words[2] === "server.status")
    return world.up ? out({ pid: process.pid }) : fail(1, "no server");
  if (!world.up) return fail(1, "Rex Server is not running");
  if (words[0] === "version" || verb === "server status")
    return out({ rex_version: "1.0.2-preview.3", api_revision: 41 });
  if (verb === "api describe" && words[2] === "com.superlogical.terminal.format")
    return out({ invoke: { method: words[2] }, args_schema: { properties: { format: { type: "string" } } } });
  if (verb === "api describe" && words[2] === "com.superlogical.terminal.input")
    return fail(3, 'API method "com.superlogical.terminal.input" not found');
  const target = command[0] ?? words.at(-1) ?? "";
  const live = (b: string | undefined) => (b && world.blocks[b] && !world.blocks[b].closed ? world.blocks[b] : null);
  const findSession = (t: string) =>
    world.sessions[t]
      ? t
      : (Object.keys(world.sessions).find((s) => world.sessions[s]?.label === t) ?? live(t)?.session);

  if (words[0] === "whoami") {
    const block = process.env.REX_BLOCK ?? "";
    const b = live(block);
    return b ? out({ block_id: block, session_id: b.session, window_id: b.window }) : fail(3, "not in a Rex pane");
  }
  if (verb === "block ls") {
    return out(
      Object.keys(world.blocks)
        .filter((id) => live(id)?.session === flags["-s"])
        .join("\n"),
    );
  }
  if (verb === "block inspect") {
    const b = live(target);
    return b
      ? out({ session_id: b.session, block: { block_id: target, window_id: b.window, label: b.label } })
      : fail(3, "block not found");
  }
  if (verb === "session inspect") {
    const s = findSession(target);
    const rec = s ? world.sessions[s] : undefined;
    if (!s || !rec) return fail(3, "session not found");
    return out({
      session_id: s,
      label: rec.label,
      active_window_id: rec.active,
      windows: rec.windows.map((w) => ({ window_id: w.id, focused_block_id: w.focused })),
    });
  }
  if (verb === "api call" && words[2] === "session.create") {
    const req = JSON.parse(stdin ?? "{}") as {
      label?: string;
      initial_windows?: Array<{
        layout?: { block?: { label?: string; options?: { cwd?: string; command?: string[] } } };
      }>;
    };
    const spec = req.initial_windows?.[0]?.layout?.block;
    const opened = openPane(
      dir,
      { label: spec?.label ?? null, cwd: spec?.options?.cwd ?? null, command: spec?.options?.command ?? [] },
      null,
      req.label ?? "session",
    );
    return out({
      session_id: opened.session,
      label: req.label,
      initial_windows: [{ window_id: opened.window, block_ids: [opened.block] }],
    });
  }
  if (words[0] === "split" || words[0] === "run" || verb === "window new") {
    const anchor = flags["-b"];
    const session = words[0] === "split" ? live(anchor)?.session : findSession(flags["-s"] ?? "");
    if (!session || (flags["-s"] && findSession(flags["-s"]) !== session)) return fail(3, "target not found");
    const opened = openPane(
      dir,
      { label: flags["--label"] ?? words[2] ?? null, cwd: flags["--cwd"] ?? null, command },
      { session, window: words[0] === "split" ? (live(anchor)?.window ?? null) : null },
      "",
      !args.includes("--focus=false"),
    );
    return out({ block_ids: [opened.block] });
  }
  if (verb === "block call") {
    const block = flags["-b"] ?? "";
    const b = live(block);
    if (!b) return fail(3, "block not found");
    if (words[2] === "format") return out({ content: readScreen(dir, block).split("\n").slice(-24).join("\n") });
    if (words[2] === "input") {
      const { parts } = JSON.parse(stdin ?? "{}");
      if (parts?.length !== 2 || typeof parts[0].paste !== "string" || parts[1].key !== "enter")
        return fail(4, "expected paste and Enter");
      const input = `${parts[0].paste}\n`;
      appendFileSync(join(paneDir(dir, block), "input"), input);
      return out({ bytes_written: Buffer.byteLength(input) });
    }
    if (words[2] === "program_status") return out({ records: b.status });
    if (words[2] === "process") {
      const pane = readJson<{ child?: number }>(join(paneDir(dir, block), "pane.json"), {});
      const exit = readJson<unknown>(join(paneDir(dir, block), "exit.json"), null);
      return out({ child: exit ? null : (pane.child ?? null), last_exit: exit });
    }
    return fail(4, `unknown block call ${words[2]}`);
  }
  if (words[0] === "capture")
    return live(flags["-b"]) ? out(readScreen(dir, flags["-b"]!)) : fail(3, "block not found");
  if (words[0] === "send" || words[0] === "send-key") {
    const block = flags["-b"] ?? "";
    if (!live(block)) return fail(3, "block not found");
    if (words[0] === "send-key" && words[1] === "C-c") killPane(dir, block, "SIGINT");
    else
      appendFileSync(
        join(paneDir(dir, block), "input"),
        words[0] === "send" ? (stdin ?? "") : (KEYS[(words[1] ?? "").toLowerCase()] ?? words[1] ?? ""),
      );
    return out("");
  }
  if (verb === "block close") return closeBlock(dir, target) ? out("") : fail(3, "block not found");
  if (verb === "fake set-status") {
    setStatus(dir, flags["-b"] ?? "", JSON.parse(stdin ?? "[]"));
    return out("");
  }
  if (words[0] === "events") {
    tailEvents(dir, findSession(flags["-s"] ?? "") ?? flags["-s"] ?? "", eventsOffset);
    return;
  }
  return fail(4, `fake rex: unhandled: ${args.join(" ")}`);
}

function openPane(
  dir: string,
  spec: { label: string | null; cwd: string | null; command: string[] },
  where: { session: string; window: string | null } | null,
  sessionLabel: string,
  focus = true,
): { session: string; window: string; block: string } {
  const opened = withWorld(dir, (world) => {
    const session = where?.session ?? nextId(world, "session");
    const window = where?.window ?? nextId(world, "window");
    const block = nextId(world, "block");
    const rec = world.sessions[session] ?? { label: sessionLabel, active: window, windows: [] };
    world.sessions[session] = rec;
    const win = rec.windows.find((w) => w.id === window);
    if (win) win.focused = win.focused ?? block;
    else rec.windows.push({ id: window, focused: block });
    if (!where?.window && (focus || !rec.active)) rec.active = window;
    world.blocks[block] = { session, window, ...spec, closed: false, status: [] };
    return { session, window, block };
  });
  mkdirSync(paneDir(dir, opened.block), { recursive: true });
  writeFileSync(join(paneDir(dir, opened.block), "screen.txt"), "");
  writeFileSync(join(paneDir(dir, opened.block), "input"), "");
  if (spec.command.length) {
    const supervisor = spawn(process.execPath, [...NODE_ARGS, "__pane", opened.block], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, FAKE_REX_DIR: dir },
    });
    supervisor.unref();
    for (let i = 0; i < 400 && !existsSync(join(paneDir(dir, opened.block), "pane.json")); i++) sleepSync(5);
  }
  emit(dir, { type: "block_opened", session_id: opened.session, block_id: opened.block });
  return opened;
}

function closeBlock(dir: string, block: string): boolean {
  const session = withWorld(dir, (world) => {
    const b = world.blocks[block];
    if (!b || b.closed) return null;
    b.closed = true;
    for (const w of world.sessions[b.session]?.windows ?? []) if (w.focused === block) w.focused = null;
    return b.session;
  });
  if (!session) return false;
  killPane(dir, block, "SIGHUP");
  writeFileSync(join(paneDir(dir, block), "closed"), "");
  emit(dir, { type: "block_closed", session_id: session, block_id: block });
  return true;
}

function tailEvents(dir: string, session: string, from: number): void {
  const path = join(dir, "events.jsonl");
  let offset = from;
  const timer = setInterval(() => {
    if (!existsSync(path)) process.exit(0);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      process.exit(0);
    }
    if (Buffer.byteLength(text) <= offset) return;
    const fresh = Buffer.from(text).subarray(offset).toString("utf8");
    offset = Buffer.byteLength(text);
    for (const line of fresh.split("\n").filter(Boolean)) {
      const event = JSON.parse(line) as RexEvent;
      if (!session || event.session_id === session || event.block_id === session) process.stdout.write(`${line}\n`);
    }
  }, 20);
  process.on("SIGTERM", () => {
    clearInterval(timer);
    process.exit(0);
  });
}

function supervise(dir: string, block: string): void {
  const pane = paneDir(dir, block);
  const b = readJson<World>(join(dir, "world.json"), {} as World).blocks[block];
  if (!b) return;
  const [command, ...args] = b.command;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    REX_BLOCK: block,
    REX_SESSION: b.session,
    PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
  };
  delete env.FAKE_REX_DIR;
  const child = spawn(command!, args, { cwd: b.cwd ?? process.cwd(), detached: true, stdio: "pipe", env });
  const screen = (chunk: Buffer) => quietly(() => appendFileSync(join(pane, "screen.txt"), chunk));
  child.stdout.on("data", screen);
  child.stderr.on("data", screen);
  child.stdin.on("error", () => undefined);
  quietly(() =>
    writeFileSync(join(pane, "pane.json"), JSON.stringify({ supervisor: process.pid, child: child.pid ?? null })),
  );
  let offset = 0;
  const poll = setInterval(() => {
    if (!existsSync(pane)) {
      signalGroup(child.pid, "SIGKILL");
      process.exit(0);
    }
    quietly(() => {
      const input = readFileSync(join(pane, "input"));
      if (input.length > offset) {
        child.stdin.write(input.subarray(offset));
        offset = input.length;
      }
    });
    if (existsSync(join(pane, "closed")) && child.exitCode === null) child.kill("SIGHUP");
  }, 20);
  let exited = false;
  const finish = (code: number | null, sig: string | null) => {
    if (exited) return;
    exited = true;
    clearInterval(poll);
    quietly(() => writeFileSync(join(pane, "exit.json"), JSON.stringify({ code, signal: sig })));
    quietly(() => emit(dir, { type: "child_exited", session_id: b.session, block_id: block, code, signal: sig }));
    setTimeout(() => process.exit(0), 20);
  };
  child.on("error", (error) => {
    screen(Buffer.from(`fake rex: could not start ${command}: ${error.message}\n`));
    finish(127, null);
  });
  child.on("close", finish);
}

const fakeDir = process.env.FAKE_REX_DIR;
if (import.meta.main && fakeDir) {
  if (process.argv[2] === "__pane") supervise(fakeDir, process.argv[3] ?? "");
  else cli(fakeDir);
}
