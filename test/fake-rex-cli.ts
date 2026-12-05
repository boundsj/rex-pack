// A stateful fake `rex` CLI for sessionRex: a node script that models sessions, windows, and
// blocks in world.json and logs each call to calls.log.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export interface World {
  sessions: Record<string, { label: string; active: string | null; windows: Array<{ id: string; focused: string | null }> }>;
  blocks: Record<string, string>;
  up: boolean;
  n: number;
  /** Replies forced by args prefix, checked before the model. */
  force: Array<{ prefix: string[]; code: number; stdout: string }>;
}

export interface Call {
  args: string[];
  stdin: string | null;
  env: { REX_SESSION: string | null; REX_BLOCK: string | null };
}

// A fake `rex`: state in world.json, one JSON line per call in calls.log.
export const SHIM = (dir: string) => `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = ${JSON.stringify(dir)};
const statePath = path.join(dir, "world.json");
const world = JSON.parse(fs.readFileSync(statePath, "utf8"));
const args = process.argv.slice(2);
const stdin = args.at(-1) === "-" ? fs.readFileSync(0, "utf8") : null;
fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify({
  args, stdin, env: { REX_SESSION: process.env.REX_SESSION ?? null, REX_BLOCK: process.env.REX_BLOCK ?? null },
}) + "\\n");
const save = () => fs.writeFileSync(statePath, JSON.stringify(world));
const out = (v) => { process.stdout.write(typeof v === "string" ? v : JSON.stringify(v)); process.exit(0); };
const fail = (code, msg) => { process.stderr.write(msg + "\\n"); process.exit(code); };
const id = (kind) => kind + ":00000000-0000-4000-8000-" + String(++world.n).padStart(12, "0");
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
for (const f of world.force) {
  if (f.prefix.every((p, i) => args[i] === p)) {
    if (f.code !== 0) fail(f.code, "forced");
    out(f.stdout);
  }
}
const findSession = (t) => world.sessions[t] ? t
  : Object.keys(world.sessions).find((s) => world.sessions[s].label === t) ?? world.blocks[t];
const newBlock = (sid) => { const b = id("block"); world.blocks[b] = sid; return b; };
const cmd = args.slice(0, 2).join(" ");
if (cmd === "api call" && args[2] === "server.status") {
  if (!world.up) fail(1, "no server");
  out({ pid: 1 });
}
if (!world.up) fail(1, "no server");
if (cmd === "block inspect") {
  const b = args.at(-1);
  if (!world.blocks[b]) fail(3, "not found");
  out({ session_id: world.blocks[b], block: { block_id: b } });
}
if (cmd === "session inspect") {
  const s = findSession(args.at(-1));
  if (!s) fail(3, "not found");
  const rec = world.sessions[s];
  out({ session_id: s, label: rec.label, active_window_id: rec.active,
    windows: rec.windows.map((w) => ({ window_id: w.id, focused_block_id: w.focused })) });
}
if (cmd === "api call" && args[2] === "session.create") {
  const req = JSON.parse(stdin);
  const s = id("session");
  const w = id("window");
  const b = newBlock(s);
  world.sessions[s] = { label: req.label, active: w, windows: [{ id: w, focused: b }] };
  save();
  out({ session_id: s, initial_windows: [{ window_id: w, block_ids: [b] }] });
}
if (args[0] === "split") {
  const b = flag("-b");
  const s = flag("-s");
  if (!world.blocks[b] || (s && world.blocks[b] !== s)) fail(3, "not found");
  const nb = newBlock(world.blocks[b]);
  save();
  out({ block_ids: [nb] });
}
if (args[0] === "run") {
  const s = flag("-s");
  if (!world.sessions[s]) fail(3, "session_not_found");
  const w = id("window");
  const b = newBlock(s);
  world.sessions[s].windows.push({ id: w, focused: b });
  world.sessions[s].active = w;
  save();
  out({ block_ids: [b] });
}
fail(4, "unhandled: " + args.join(" "));
`;

export function fakeRex(t: TestContext, world: Partial<World> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-rexsession-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rexBin = join(dir, "rex");
  writeFileSync(rexBin, SHIM(dir), { mode: 0o755 });
  writeFileSync(join(dir, "calls.log"), "");
  const write = (w: World) => writeFileSync(join(dir, "world.json"), JSON.stringify(w));
  write({ sessions: {}, blocks: {}, up: true, n: 0, force: [], ...world });
  const read = (): World => JSON.parse(readFileSync(join(dir, "world.json"), "utf8"));
  const calls = (): Call[] => readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const update = (fn: (w: World) => void) => {
    const w = read();
    fn(w);
    write(w);
  };
  // Everything spawned sees a parent shell's Rex variables; sessionRex must strip them.
  const env = { ...process.env, REX_SESSION: "session:inherited", REX_BLOCK: "block:inherited" };
  return { rexBin, env, read, calls, update, clearCalls: () => writeFileSync(join(dir, "calls.log"), "") };
}
