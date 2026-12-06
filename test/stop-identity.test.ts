// PR 1 review regressions for process identity (R2), stop persistence (R7), and stop record keys (R9).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs, { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { hostLiveness, readStopIntent, stopKey, stopRecordPath, writeStopIntent } from "../src/host/state.ts";
import { processInfo, reapGroup, UTC_TAG, verifyIdentity } from "../src/sys/process.ts";

function stateDir(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-stop-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** The PID's start time as `ps` prints it in zone tz, untagged, as a pre-upgrade record in that zone would be. */
function startIn(pid: number, tz: string): string {
  return execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", env: { LC_ALL: "C", TZ: tz } }).trim();
}

test("new start times are tagged UTC; tagged mismatches are dead, legacy mismatches unknown (R2)", () => {
  const pid = process.pid;
  const utc = processInfo(pid)!.startedAt;
  assert.ok(utc.endsWith(UTC_TAG), utc);
  assert.equal(hostLiveness({ pid, startedAt: utc }), "alive");
  // A legacy record in UTC, or in the current system zone, is the same process.
  assert.equal(hostLiveness({ pid, startedAt: utc.slice(0, -UTC_TAG.length) }), "alive");
  assert.equal(hostLiveness({ pid, startedAt: processInfo(pid, false)!.startedAt }), "alive");
  // A legacy record from a zone the machine has since left can't prove anything: unknown, not dead.
  const local = processInfo(pid, false)!.startedAt;
  const former = ["Asia/Tokyo", "America/Los_Angeles", "Pacific/Auckland"]
    .map((tz) => startIn(pid, tz)).find((s) => s.replace(/\s+/g, " ") !== utc.slice(0, -UTC_TAG.length).replace(/\s+/g, " ")
      && s.replace(/\s+/g, " ") !== local.replace(/\s+/g, " "))!;
  assert.equal(hostLiveness({ pid, startedAt: former }), "unknown");
  // A tagged record that differs is proof of another process.
  assert.equal(hostLiveness({ pid, startedAt: "Mon Jan  1 00:00:00 2001 UTC" }), "dead");
  assert.equal(verifyIdentity({ pid, startedAt: utc }).pgid, processInfo(pid)!.pgid);
});

test("reapGroup reaps a provider whose identity was recorded in local time by an earlier version (R2)", async () => {
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  try {
    const local = processInfo(child.pid!, false)!;
    assert.equal(await reapGroup({ pid: child.pid!, pgid: local.pgid, startedAt: local.startedAt }, 2000), true);
    if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
    assert.equal(processInfo(child.pid!), null);
  } finally {
    try { process.kill(-child.pid!, "SIGKILL"); } catch {}
  }
});

test("reapGroup leaves a group alone when a legacy start time can't be matched (R2)", async () => {
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  try {
    const info = processInfo(child.pid!)!;
    assert.equal(await reapGroup({ pid: child.pid!, pgid: info.pgid, startedAt: "Mon Jan  1 00:00:00 2001" }, 200), false);
    assert(processInfo(child.pid!), "an unmatched identity is never signalled");
  } finally {
    try { process.kill(-child.pid!, "SIGKILL"); } catch {}
  }
});

test("a repeated stop completes a directory sync an earlier stop could not (R7)", (t) => {
  const state = stateDir(t);
  const real = { fsyncSync: fs.fsyncSync };
  let dirSyncs = 0;
  let fail = true;
  const mock = t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (fs.fstatSync(fd).isDirectory()) {
      dirSyncs += 1;
      if (fail) {
        fail = false;
        throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
      }
    }
    return real.fsyncSync(fd);
  });
  syncBuiltinESMExports();
  try {
    const info = { requestedAt: "2026-12-01T00:00:00.000Z", by: "cli_cancel" as const };
    assert.throws(() => writeStopIntent(state, "job-1", info), /EIO/);
    assert.equal(readStopIntent(state, "job-1")?.requestedAt, info.requestedAt, "the record was linked");
    writeStopIntent(state, "job-1", { ...info, requestedAt: "2026-12-02T00:00:00.000Z" });
    assert.equal(dirSyncs, 2, "the retry synced the stops folder");
    assert.equal(readStopIntent(state, "job-1")?.requestedAt, info.requestedAt, "the first stop still wins");
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("stop records use a safe key for alias job IDs and plain IDs keep their name (R9)", (t) => {
  const state = stateDir(t);
  const plain = "codex-20261201T000000-abc123";
  assert.equal(basename(stopRecordPath(state, plain)), `${plain}.json`);
  const ids = ["night shift-20261201T000000-abc123", "../escape", "a/b", "a\\b", ".."];
  const keys = new Set<string>();
  for (const id of ids) {
    const path = stopRecordPath(state, id);
    assert.equal(dirname(path), join(state, "stops"), id);
    assert.match(basename(path), /^_[0-9a-f]{64}\.json$/, id);
    keys.add(stopKey(id));
    writeStopIntent(state, id, { requestedAt: "2026-12-01T00:00:00.000Z", by: "cli_cancel" });
    assert.equal(readStopIntent(state, id)?.by, "cli_cancel", id);
  }
  assert.equal(keys.size, ids.length, "distinct IDs get distinct keys");
  assert.equal(readStopIntent(state, "night shift-other"), null);
  assert.deepEqual(readdirSync(join(state, "stops")).filter((name) => name.endsWith(".tmp")), []);
  assert.throws(() => stopRecordPath(state, ""), /invalid job ID/);
});

test("a stop fails loudly when the stops folder can't be opened for sync: EACCES or EIO (R7)", (t) => {
  const state = stateDir(t);
  const info = { requestedAt: "2026-12-01T00:00:00.000Z", by: "cli_cancel" as const };
  const stops = join(state, "stops");
  fs.mkdirSync(stops, { mode: 0o700 });
  fs.chmodSync(stops, 0o300); // write and search only: the record links, but the folder can't be opened
  try {
    assert.throws(() => writeStopIntent(state, "job-acces", info), /EACCES/);
  } finally {
    fs.chmodSync(stops, 0o700);
  }

  const real = { openSync: fs.openSync };
  let code = "EIO";
  const mock = t.mock.method(fs, "openSync", (path: fs.PathLike, ...rest: unknown[]) => {
    if (String(path) === stops) throw Object.assign(new Error(`${code}: open ${String(path)}`), { code });
    return (real.openSync as (...a: unknown[]) => number)(path, ...rest);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => writeStopIntent(state, "job-eio", info), /EIO/);
    // A platform that can't open a folder for sync at all is not a failed sync.
    code = "EISDIR";
    writeStopIntent(state, "job-unsupported", info);
    assert.equal(readStopIntent(state, "job-unsupported")?.by, "cli_cancel");
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});
