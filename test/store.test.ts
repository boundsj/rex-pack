import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Store } from "../src/store.ts";
import type { Failure } from "../src/protocol/session.ts";

function oldDatabase(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rex-pack-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "jobs.sqlite");
  using db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY, parent_block TEXT NOT NULL, block_id TEXT, provider TEXT NOT NULL,
      model TEXT NOT NULL, label TEXT NOT NULL, workdir TEXT NOT NULL, job_dir TEXT NOT NULL,
      status TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL, sent_at TEXT, finished_at TEXT,
      origin_dir TEXT, branch TEXT, base_commit TEXT
    );
    INSERT INTO jobs VALUES (
      'old', 'block:p', 'block:w', 'codex', 'cli-default', 'old', '/work', '/job',
      'running', 'kept', '2026-01-01T00:00:00Z', '2026-01-01T00:00:01Z', NULL,
      '/repo', 'rex-pack/old', 'base'
    );
  `);
  return path;
}

test("opens a pre-transport database in place and round-trips typed failures", (t) => {
  const path = oldDatabase(t);
  const store = new Store(path);
  t.after(() => store.close());
  const old = store.get("old");
  assert.deepEqual(
    [old.transport, old.turn, old.command_id, old.pending_command_id, old.event_seq, old.failure],
    ["pane", null, null, null, 0, null],
  );
  assert.deepEqual(
    [old.status, old.detail, old.block_id, old.origin_dir, old.branch, old.base_commit],
    ["running", "kept", "block:w", "/repo", "rex-pack/old", "base"],
  );

  const failure: Failure = { class: "usage_limit", message: "limit", code: null, retryable: true };
  store.insert({
    ...old,
    id: "new",
    transport: "host",
    status: "error",
    turn: 1,
    command_id: "command",
    event_seq: 2,
    failure,
  });
  const second = new Store(path);
  t.after(() => second.close());
  assert.deepEqual(second.list().find((row) => row.id === "new")?.failure, failure);
  assert.deepEqual(second.get("old"), old);
});

test("updateIf rejects mismatched turns, stale sequences, and cancelled rows across connections", (t) => {
  const path = oldDatabase(t);
  const store = new Store(path);
  const other = new Store(path);
  t.after(() => {
    store.close();
    other.close();
  });

  const accepted = store.updateIf("old", { turn: null, maxSeq: 0 }, {
    turn: 1,
    event_seq: 3,
    command_id: "first",
  });
  assert.equal(accepted.turn, 1);
  assert.deepEqual(other.updateIf("old", { turn: null, maxSeq: 4 }, { status: "done" }), accepted);
  assert.deepEqual(other.updateIf("old", { turn: 1, maxSeq: 2 }, { status: "done" }), accepted);

  const blocked = other.updateIf("old", { turn: 1, maxSeq: 3 }, { status: "blocked", event_seq: 4 });
  assert.equal(blocked.status, "blocked");
  const cancelled = store.updateIf("old", { turn: 1, maxSeq: 4 }, { status: "cancelled" });
  assert.equal(cancelled.status, "cancelled");
  assert.deepEqual(other.updateIf("old", { turn: 1, maxSeq: 10 }, { status: "running" }), cancelled);
});

test("pending host command IDs survive reopening and guard against stale writers", (t) => {
  const path = oldDatabase(t);
  const store = new Store(path);
  t.after(() => store.close());
  store.updateIf("old", { turn: null, maxSeq: 0, pendingCommandId: null }, { pending_command_id: "pending" });
  const other = new Store(path);
  t.after(() => other.close());
  assert.equal(other.get("old").pending_command_id, "pending");
  assert.equal(other.updateIf("old", { turn: null, maxSeq: 0, pendingCommandId: "stale" },
    { pending_command_id: null }).pending_command_id, "pending");
  assert.equal(other.updateIf("old", { turn: null, maxSeq: 0, pendingCommandId: "pending" },
    { pending_command_id: null }).pending_command_id, null);
});

test("migration adds effort and speed columns, round-trips them, and read-only opens an old file without them", (t) => {
  const path = oldDatabase(t);
  // Read-only skips migrations, so the decoder must default the missing columns.
  const ro = Store.readOnly(path);
  const before = ro.get("old");
  assert.deepEqual([before.effort, before.requested_speed, before.speed, before.speed_note], [null, null, null, null]);
  assert.deepEqual(ro.list().map((row) => row.id), ["old"]);
  ro.close();
  const columns = () => {
    using db = new DatabaseSync(path);
    return db.prepare("PRAGMA table_info(jobs)").all().map((col) => col.name);
  };
  for (const col of ["effort", "requested_speed", "speed", "speed_note"]) assert.ok(!columns().includes(col), col);

  const store = new Store(path);
  t.after(() => store.close());
  for (const col of ["effort", "requested_speed", "speed", "speed_note"]) assert.ok(columns().includes(col), col);
  const old = store.get("old");
  assert.deepEqual([old.effort, old.requested_speed, old.speed, old.speed_note], [null, null, null, null]);
  store.insert({ ...old, id: "new", effort: "high", requested_speed: "fast", speed: null, speed_note: null });
  assert.deepEqual(
    (({ effort, requested_speed, speed, speed_note }) => [effort, requested_speed, speed, speed_note])(store.get("new")),
    ["high", "fast", null, null],
  );
  const updated = store.update("new", { speed: "fast", speed_note: "note" });
  assert.deepEqual([updated.speed, updated.speed_note, updated.requested_speed, updated.effort], ["fast", "note", "fast", "high"]);
  assert.equal(store.update("new", { speed: null }).speed, null);
});

test("migration adds cancel_requested_at, round-trips it, and read-only opens an old file without it", (t) => {
  const path = oldDatabase(t);
  const columns = () => {
    using db = new DatabaseSync(path);
    return db.prepare("PRAGMA table_info(jobs)").all().map((col) => col.name);
  };
  const ro = Store.readOnly(path);
  assert.equal(ro.get("old").cancel_requested_at, null);
  ro.close();
  assert.ok(!columns().includes("cancel_requested_at"), "read-only does not migrate");

  const store = new Store(path);
  t.after(() => store.close());
  assert.ok(columns().includes("cancel_requested_at"));
  const old = store.get("old");
  assert.equal(old.cancel_requested_at, null);
  store.insert({ ...old, id: "new", cancel_requested_at: "2026-12-01T00:00:00.000Z" });
  assert.equal(store.get("new").cancel_requested_at, "2026-12-01T00:00:00.000Z");
  assert.equal(store.update("old", { cancel_requested_at: "2026-12-01T00:00:01.000Z" }).cancel_requested_at, "2026-12-01T00:00:01.000Z");
  const reread = Store.readOnly(path);
  t.after(() => reread.close());
  assert.equal(reread.get("old").cancel_requested_at, "2026-12-01T00:00:01.000Z");
  assert.equal(reread.get("new").status, "running");
});

test("migration adds the retry and resume columns, keeps NULL, 0 and 1 apart, and read-only opens an old file", (t) => {
  const path = oldDatabase(t);
  const added = ["worker_name", "native_session_id", "retry_usage_limits", "retry_after_interruption", "host_epoch"];
  const columns = () => {
    using db = new DatabaseSync(path);
    return db.prepare("PRAGMA table_info(jobs)").all().map((col) => col.name);
  };
  const durability = (job: ReturnType<Store["get"]>) =>
    [job.worker_name, job.native_session_id, job.retry_usage_limits, job.retry_after_interruption, job.host_epoch];

  // Read-only skips migrations, so the decoder defaults every missing column to null.
  const ro = Store.readOnly(path);
  assert.deepEqual(durability(ro.get("old")), [null, null, null, null, null]);
  ro.close();
  for (const col of added) assert.ok(!columns().includes(col), `read-only does not add ${col}`);

  const store = new Store(path);
  t.after(() => store.close());
  for (const col of added) assert.ok(columns().includes(col), col);
  const old = store.get("old");
  assert.deepEqual(durability(old), [null, null, null, null, null]);

  // Explicit INSERT keeps true, false and null distinct for the boolean columns.
  store.insert({ ...old, id: "on", worker_name: "opus", native_session_id: "session-1",
    retry_usage_limits: true, retry_after_interruption: true, host_epoch: 1 });
  store.insert({ ...old, id: "off", worker_name: "codex", native_session_id: null,
    retry_usage_limits: false, retry_after_interruption: false, host_epoch: null });
  store.insert({ ...old, id: "mixed", worker_name: null, native_session_id: null,
    retry_usage_limits: null, retry_after_interruption: true, host_epoch: 2 });
  // A row inserted without the new fields gets nulls, not a crash on a missing binding.
  const { worker_name: _w, native_session_id: _n, retry_usage_limits: _u, retry_after_interruption: _a, host_epoch: _h, ...legacy } = old;
  store.insert({ ...legacy, id: "legacy" } as typeof old);
  const raw = () => {
    using db = new DatabaseSync(path);
    return Object.fromEntries(db.prepare("SELECT id, retry_usage_limits AS u, retry_after_interruption AS a FROM jobs").all()
      .map((row) => [row.id, [row.u, row.a]]));
  };
  assert.deepEqual(raw(), { old: [null, null], on: [1, 1], off: [0, 0], mixed: [null, 1], legacy: [null, null] });
  assert.deepEqual(durability(store.get("on")), ["opus", "session-1", true, true, 1]);
  assert.deepEqual(durability(store.get("off")), ["codex", null, false, false, null]);
  assert.deepEqual(durability(store.get("mixed")), [null, null, null, true, 2]);
  assert.deepEqual(durability(store.get("legacy")), [null, null, null, null, null]);

  // Updates write booleans as 0/1, and null back as NULL.
  store.update("on", { retry_usage_limits: false, native_session_id: "session-2", host_epoch: 3 });
  store.update("off", { retry_after_interruption: null });
  assert.deepEqual(raw().on, [0, 1]);
  assert.deepEqual(raw().off, [0, null]);

  // A second connection and a read-only reader decode the same values.
  const reread = Store.readOnly(path);
  t.after(() => reread.close());
  assert.deepEqual(durability(reread.get("on")), ["opus", "session-2", false, true, 3]);
  assert.deepEqual(durability(reread.get("off")), ["codex", null, false, null, null]);
  assert.deepEqual(durability(reread.get("mixed")), [null, null, null, true, 2]);
});

test("updateIf's host epoch guard keeps a stale epoch's writer from overwriting a newer epoch's row", (t) => {
  const path = oldDatabase(t);
  const store = new Store(path);
  const other = new Store(path);
  t.after(() => {
    store.close();
    other.close();
  });
  const guard = { turn: null, maxSeq: 10 };

  // A row with no epoch yet takes the first epoch's write.
  const first = store.updateIf("old", { ...guard, hostEpoch: 1 }, { detail: "epoch 1", host_epoch: 1 });
  assert.deepEqual([first.detail, first.host_epoch], ["epoch 1", 1]);
  // The same epoch can keep writing.
  assert.equal(other.updateIf("old", { ...guard, hostEpoch: 1 }, { detail: "epoch 1 again" }).detail, "epoch 1 again");

  // Epoch 2 takes over from another connection.
  const second = other.updateIf("old", { ...guard, hostEpoch: 2 }, { detail: "epoch 2", host_epoch: 2, native_session_id: "s2" });
  assert.deepEqual([second.detail, second.host_epoch], ["epoch 2", 2]);

  // A waiter that observed epoch 1 now writes nothing, not even its own epoch number.
  const stale = store.updateIf("old", { ...guard, hostEpoch: 1 }, { status: "exited", detail: "epoch 1 died", host_epoch: 1 });
  assert.deepEqual(stale, second);
  assert.deepEqual([store.get("old").status, store.get("old").host_epoch], ["running", 2]);

  // A writer with a null epoch only matches rows without one.
  assert.deepEqual(store.updateIf("old", { ...guard, hostEpoch: null }, { detail: "no epoch" }), second);
  store.insert({ ...store.get("old"), id: "pane", host_epoch: null, detail: null });
  assert.equal(store.updateIf("pane", { ...guard, hostEpoch: null }, { detail: "pane write" }).detail, "pane write");
  // A guard without hostEpoch is unchanged from before epochs existed.
  assert.equal(store.updateIf("old", guard, { detail: "unguarded" }).detail, "unguarded");
  // A newer epoch still writes over an older one.
  assert.equal(store.updateIf("old", { ...guard, hostEpoch: 3 }, { host_epoch: 3 }).host_epoch, 3);
});
