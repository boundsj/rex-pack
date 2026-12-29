import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Item, jsonByteLength } from "../../src/protocol/rexling-v1.ts";
import { WorkerHistory } from "../../src/rexling/history.ts";
import { isolatedHome } from "../../src/rexling/launcher.ts";
import { providerDirectory } from "../../src/rexling/providers.ts";
import { LiveChange, loadFixture, ScriptedFixture } from "../../src/rexling/scripted.ts";
import { startCoordinator } from "../../src/rexling/server.ts";
import { sandbox, setup } from "../helpers/rexling-reader.ts";

const model = { id: "demo model/1", label: "Model", isDefault: true, efforts: ["very high", "low"], speeds: ["fast"] };
const models = [model, { ...model, id: "second", isDefault: false }];
const item = (itemId: string, text: string, itemRevision = 1): Item => ({
  itemId,
  itemRevision,
  text,
  role: "assistant",
  truncated: false,
  partial: false,
  operationId: null,
  tool: null,
});
const tool = (itemRevision: number, status: string): Item => ({
  ...item("read", "Read README", itemRevision),
  role: "tool",
  tool: { toolId: "tool", name: "Read", title: "Read README", status, kind: "read", summary: null, paths: ["README"] },
});
const delta = (itemRevision: number, text: string) => ({
  type: "text.delta",
  data: { turnId: "turn", itemId: "answer", baseItemRevision: itemRevision - 1, itemRevision, text },
});
const upsert = (item: Item) => ({ type: "item.upsert", data: { turnId: "turn", item } });
const limits = { limit: 200, maxBytes: 262144 };
const timeout = { timeout: 20000 };

test("local and cached discovery never invoke a probe, separate SDK and sign-in evidence and fail closed offline", async () => {
  let calls = 0;
  const directory = providerDirectory(async (signal) => {
    assert.ok(!signal.aborted);
    calls++;
    if (calls === 1) return { installed: true, signIn: "signed_in", sdk: "incompatible", models };
    if (calls === 2) return { installed: true, signIn: "signed_out", sdk: "ready" };
    throw new Error("offline");
  }, "test");
  const list = async (refresh: boolean) => (await directory.list({ refresh })).result.providers[0]!;
  assert.equal((await list(false)).checkedAt, null);
  const query = { provider: "claude" as const, page: null, refresh: false, limit: 1 };
  assert.equal((await directory.models(query)).result?.catalog, "none");
  assert.equal(calls, 0);
  const broken = await list(true);
  assert.equal(broken.signIn, "signed_in");
  assert.equal(broken.sdk, "incompatible");
  assert.equal(broken.ready, false);
  assert.equal(broken.reason, "sdk_incompatible");
  assert.deepEqual(await list(false), broken);
  const first = (await directory.models(query)).result!;
  assert.deepEqual(first.models, [model]);
  assert.ok(first.next);
  assert.deepEqual((await directory.models({ ...query, refresh: true, page: first.next })).result?.models, [models[1]]);
  assert.equal(calls, 1);
  assert.equal((await list(true)).reason, "sign_in_required");
  const offline = await list(true);
  assert.equal(offline.signIn, "unverified");
  assert.equal(offline.sdk, "unverified");
  assert.equal(offline.ready, false);
  assert.ok(offline.reason && offline.recovery.length);
});

test(
  "fixture requires isolated HOME, explicit private test socket, safe regular file and valid JSON schema",
  timeout,
  async (t) => {
    const { env, paths, file } = await sandbox(t, { models });
    assert.deepEqual(loadFixture(env.HOME, env).models, models);
    for (const overrides of [
      { REX_PACK_REXLING_TEST_SOCKET: "", REX_SOCKET: env.REX_PACK_REXLING_TEST_SOCKET },
      { REX_PACK_REXLING_SCRIPTED_CLAUDE: "0" },
      { REX_PACK_REXLING_SCRIPTED_FIXTURE: "relative" },
    ])
      assert.throws(() => loadFixture(env.HOME, { ...env, ...overrides }), /isolated scripted fixture/);
    assert.throws(() => loadFixture(userInfo().homedir, env), /isolated scripted fixture/);
    await assert.rejects(
      startCoordinator(
        paths,
        "test",
        async () => {
          throw new Error();
        },
        { ...env, REX_PACK_REXLING_TEST_SOCKET: "" },
        null,
      ),
      /isolated scripted fixture/,
    );
    symlinkSync(file, `${file}.link`);
    assert.throws(() => loadFixture(env.HOME, { ...env, REX_PACK_REXLING_SCRIPTED_FIXTURE: `${file}.link` }));
    for (const invalid of [
      { extra: true },
      { models: [{}] },
      { turns: [{}] },
      { liveEvents: [delta(2, "wrong base")] },
      { liveEvents: [{ type: "unknown" }] },
    ]) {
      writeFileSync(file, JSON.stringify(invalid));
      assert.throws(() => loadFixture(env.HOME, env), /isolated scripted fixture/);
    }
  },
);

test(
  "scripted defaults, exact pane, stream attachment, dead worker and production-independent discovery",
  timeout,
  async (t) => {
    const f = await setup(t);
    const { a, attach, target } = f;
    for (const feature of ["providers.list", "providers.models", "threads.attach", "threads.history"])
      assert.ok(a.capabilities.features.includes(feature));
    assert.deepEqual(a.capabilities, await a.call("capabilities"));
    for (const refresh of [false, true]) {
      const [claude] = (await a.call("providers.list", { refresh })).providers;
      assert.equal(claude?.ready, true);
      assert.deepEqual(claude.actions, ["start", "models", "attach", "history"]);
    }
    for (const wrong of [
      { sessionId: `session:${randomUUID()}` },
      { blockId: `block:${randomUUID()}` },
      { binding: 2 },
    ])
      assert.equal((await a.request("threads.attach", { ...attach, ...wrong })).error.code, "stale_binding");
    const { thread, pending, folder, cursor } = await a.call("threads.attach", attach);
    assert.equal(thread.state, "idle");
    assert.equal(thread.title, null);
    assert.deepEqual(pending, []);
    assert.deepEqual(folder, { state: "trusted", requestId: null, project: thread.project });
    const follow = { ...target, scope: "thread", cursor };
    const b = await f.phone();
    assert.equal((await b.request("threads.follow", follow)).error.code, "thread_unavailable");
    assert.deepEqual(await a.call("threads.history", { ...target, ...limits }), {
      turns: [],
      earlier: null,
      coverage: "complete",
      reason: null,
    });
    const { subscriptionId } = await a.call("threads.follow", follow);
    for (const closed of [true, false])
      assert.deepEqual(await a.call("threads.unfollow", { subscriptionId }), { closed });
    f.invalidate();
    assert.equal((await a.request("threads.attach", attach)).error.code, "thread_unavailable");
    await f.kill();
    await f.wait(a, "unavailable");
    assert.equal((await a.request("threads.attach", attach)).error.code, "thread_unavailable");
    assert.equal((await a.request("threads.history", { ...target, ...limits })).error.code, "history_unavailable");
  },
);

test(
  "advisory choices, transient title and stable bounded history across turns and reading delays",
  timeout,
  async (t) => {
    const title = randomUUID(),
      canary = randomUUID();
    const text = `${"x".repeat(159999)}🦖${canary}`;
    const escaped = "\u0001".repeat(80000);
    const f = await setup(t, {
      models,
      title,
      coverage: "partial",
      coverageReason: "older_unavailable",
      turns: [
        {
          turnId: "a",
          state: "completed",
          items: [item("first", `${canary}\x1b]0;OSC-CANARY\x07`), tool(1, "completed")],
        },
        { turnId: "b", state: "completed", items: [item("long", text), item("escaped", escaped), item("last", "end")] },
      ],
    });
    const { a, target } = f;
    const query = { provider: "claude", refresh: true, limit: 1 };
    const catalog = await a.call("providers.models", query);
    assert.equal(catalog.catalog, "advisory");
    assert.deepEqual(catalog.models, [model]);
    const last = await a.call("providers.models", { ...query, page: catalog.next, refresh: false });
    assert.deepEqual(last.models, [models[1]]);
    assert.equal(last.next, null);
    for (const limit of [0, 101])
      assert.equal((await a.request("providers.models", { ...query, limit })).error.code, "invalid_request");
    assert.equal(f.thread.title, null);
    assert.equal((await a.call("threads.attach", f.attach)).thread.title, title);
    const history = { ...target, ...limits };
    const page = await a.call("threads.history", history);
    assert.equal(page.coverage, "partial");
    assert.equal(page.reason, "older_unavailable");
    assert.equal(page.earlier, "escaped");
    assert.ok(jsonByteLength(page) <= limits.maxBytes);
    assert.deepEqual(
      page.turns[0]!.items.map((v) => v.itemId),
      ["escaped", "last"],
    );
    const clipped = page.turns[0]!.items[0]!;
    assert.equal(clipped.truncated, true);
    assert.equal(clipped.partial, false);
    assert.equal(jsonByteLength(clipped.text), 229376);
    const now = Date.now();
    t.mock.method(Date, "now", () => now + 120000);
    const older = await a.call("threads.history", { ...history, before: page.earlier, limit: 2 });
    assert.equal(older.earlier, "read");
    assert.deepEqual(
      older.turns.map((v) => v.turnId),
      ["a", "b"],
    );
    assert.deepEqual(older.turns[0]!.items, [tool(1, "completed")]);
    const long = older.turns[1]!.items[0]!;
    assert.equal(long.text.length, 159999);
    assert.equal(long.truncated, true);
    const first = await a.call("threads.history", { ...history, before: older.earlier });
    assert.equal(first.earlier, null);
    assert.equal(first.turns[0]?.items[0]?.itemId, "first");
    assert.equal(
      (await a.request("threads.history", { ...history, before: "unknown" })).error.code,
      "history_anchor_missing",
    );
    for (const invalid of [{ limit: 0 }, { limit: 201 }, { maxBytes: 262143 }, { maxBytes: 786433 }])
      assert.equal((await a.request("threads.history", { ...history, ...invalid })).error.code, "invalid_request");
    for (const suffix of ["", "-wal", "-shm"]) {
      const bytes = readFileSync(f.db + suffix);
      for (const token of [title, canary]) assert.equal(bytes.includes(token), false);
    }
    assert.ok(f.pane().includes(canary));
    for (const control of [title, "OSC-CANARY", "\x01", "\x07", "\x1b"]) assert.ok(!f.pane().includes(control));
  },
);

test(
  "two enrolled phones replay independently with stable items, tool progress and zero writes during deltas",
  timeout,
  async (t) => {
    const final = item("answer", "Final replacement", 3);
    const f = await setup(t, {
      liveEvents: [
        delta(1, "Par"),
        delta(2, "tial"),
        upsert(final),
        upsert(tool(1, "started")),
        upsert(tool(2, "completed")),
        { type: "warning", data: { code: "notice", message: "Done" } },
      ],
    });
    const { a, attach, target } = f;
    const b = await f.phone(1);
    const [aa, bb] = await Promise.all([a.call("threads.attach", attach), b.call("threads.attach", attach)]);
    const follow = { ...target, scope: "thread", cursor: aa.cursor };
    assert.notEqual(aa.cursor, bb.cursor);
    assert.equal((await b.request("threads.follow", follow)).error.code, "cursor_gap");
    const db = new DatabaseSync(f.db);
    const wal = () => readFileSync(`${f.db}-wal`);
    const version = () => db.prepare("PRAGMA data_version").get()!.data_version;
    const before = wal(),
      previous = version();
    db.exec("BEGIN IMMEDIATE");
    try {
      const [left, right] = await Promise.all([
        a.call("threads.follow", follow),
        b.call("threads.follow", { ...follow, cursor: bb.cursor }),
      ]);
      const events = [];
      for (const type of ["text.delta", "text.delta", "item.upsert", "item.upsert", "item.upsert", "warning"]) {
        const [x, y] = await Promise.all([a.event(), b.event()]);
        assert.equal(x.subscriptionId, left.subscriptionId);
        assert.equal(y.subscriptionId, right.subscriptionId);
        assert.equal(x.metaRevision, aa.thread.metaRevision);
        assert.equal(y.metaRevision, x.metaRevision);
        assert.equal(x.type, type);
        assert.equal(y.type, type);
        assert.deepEqual(x.data, y.data);
        events.push(x);
      }
      assert.deepEqual(events[0]!.data, delta(1, "Par").data);
      assert.deepEqual(events[1]!.data, delta(2, "tial").data);
      assert.deepEqual(events[2]!.data.item, final);
      assert.deepEqual(events[4]!.data.item, tool(2, "completed"));
      const page = await b.call("threads.history", { ...target, ...limits });
      assert.deepEqual(page.turns[0]?.items, [final, tool(2, "completed")]);
      assert.deepEqual(wal(), before);
      assert.equal(version(), previous);
      assert.deepEqual(await a.call("threads.unfollow", { subscriptionId: left.subscriptionId }), { closed: true });
      const replay = await a.call("threads.follow", { ...follow, cursor: events[3]!.cursor });
      assert.equal(replay.cursor, events[3]!.cursor);
      for (const old of events.slice(4)) {
        const ev = await a.event();
        assert.equal(ev.cursor, old.cursor);
        assert.equal(ev.subscriptionId, replay.subscriptionId);
      }
    } finally {
      db.exec("ROLLBACK");
      db.close();
    }
  },
);

test(
  "committed lifecycle, terminal gap, fresh attachment and coordinator restart preserve history only",
  timeout,
  async (t) => {
    const f = await setup(t, {
      liveEvents: [
        { type: "turn.started", data: { turnId: "turn", operationId: null }, delayMs: 20 },
        delta(1, "visible"),
        { type: "turn.ended", data: { turnId: "turn", status: "completed", reason: null, speed: null } },
        { type: "gap", data: { reason: "overflow", refresh: "attach_history" } },
        { type: "warning", data: { code: "recovered", message: "Recovered" } },
      ],
    });
    const { a, target, attach } = f;
    const { cursor, thread } = await a.call("threads.attach", attach);
    const follow = { ...target, scope: "thread", cursor };
    const { subscriptionId } = await a.call("threads.follow", follow);
    let last = cursor;
    for (const [type, revision] of [
      ["turn.started", 1],
      ["thread.changed", 1],
      ["text.delta", 1],
      ["turn.ended", 2],
      ["thread.changed", 2],
      ["gap", 2],
    ] as const) {
      const event = await a.event();
      assert.equal(event.type, type);
      assert.equal(event.metaRevision, thread.metaRevision + revision);
      if (type === "thread.changed") assert.equal(event.data.state, revision === 1 ? "working" : "idle");
      if (type === "gap") assert.equal(event.cursor, last);
      else assert.notEqual(event.cursor, last);
      last = event.cursor;
    }
    assert.deepEqual(await a.call("threads.unfollow", { subscriptionId }), { closed: false });
    assert.equal((await a.request("threads.follow", { ...follow, cursor: last })).error.code, "cursor_gap");
    const fresh = await a.call("threads.attach", attach);
    assert.equal(fresh.thread.state, "idle");
    assert.equal(fresh.thread.metaRevision, thread.metaRevision + 2);
    await a.call("threads.follow", { ...follow, cursor: fresh.cursor });
    assert.equal((await a.event()).data.code, "recovered");
    await f.restart();
    const b = await f.phone();
    await f.wait(b, "idle");
    await b.call("threads.attach", attach);
    assert.equal((await b.request("threads.follow", { ...follow, cursor: fresh.cursor })).error.code, "cursor_gap");
    const { turns } = await b.call("threads.history", { ...target, ...limits });
    assert.equal(turns[0]?.state, "completed");
    assert.deepEqual(turns[0]?.items, [item("answer", "visible", 2)]);
  },
);

test("a lagging reader cannot replay beyond the 2 MiB live feed", timeout, async (t) => {
  const f = await setup(t, {
    liveEvents: Array.from({ length: 14 }, (_, i) => upsert(item("large", "x".repeat(160000), i + 1))),
  });
  const { a, target, attach } = f;
  const { cursor } = await a.call("threads.attach", attach);
  const follow = { ...target, scope: "thread", cursor };
  await a.call("threads.follow", follow);
  for (let i = 0; i < 14; i++) assert.equal((await a.event()).type, "item.upsert");
  assert.equal((await a.request("threads.follow", follow)).error.code, "cursor_gap");
  const page = await a.call("threads.history", { ...target, ...limits });
  assert.equal(page.turns[0]?.items.length, 1);
  assert.equal(page.turns[0]?.items[0]?.itemRevision, 14);
});

test("worker history keeps item anchors across reading delays and reports eviction", (t) => {
  const rows = Array.from({ length: 55 }, (_, i) => item(String(i), "x".repeat(160000)));
  const history = new WorkerHistory({
    turns: [{ turnId: "a", state: "completed", items: rows }],
    coverage: "complete",
    liveEvents: [],
  });
  const params = { ...limits, readerId: randomUUID(), binding: 1 };
  const latest = history.page({ ...params, before: null })!;
  assert.equal(latest.coverage, "partial");
  assert.equal(latest.earlier, "54");
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 120000);
  assert.equal(history.page({ ...params, before: latest.earlier })?.earlier, "53");
  assert.equal(history.page({ ...params, before: "0" }), null);
});

test("disposable HOME cannot contain the personal home, including through aliases", async (t) => {
  const { env } = await sandbox(t);
  const alias = join(env.HOME, "alias");
  symlinkSync(join(env.HOME, ".."), alias);
  assert.equal(isolatedHome(alias, env.HOME), false);
  assert.equal(isolatedHome(join(userInfo().homedir, "..")), false);
  assert.equal(isolatedHome("/", env.HOME), false);
});

test("16 parallel maximum history reads leave a second phone following the shared worker", timeout, async (t) => {
  const items = Array.from({ length: 6 }, (_, i) => item(String(i), "x".repeat(160000)));
  const { a, phone, target, attach } = await setup(t, { turns: [{ turnId: "turn", state: "completed", items }] });
  const b = await phone(1);
  await a.call("threads.attach", attach);
  const { cursor } = await b.call("threads.attach", attach);
  const { subscriptionId } = await b.call("threads.follow", { ...target, scope: "thread", cursor });
  const params = { ...target, ...limits, maxBytes: 786432 };
  const ids = new Set(Array.from({ length: 16 }, () => randomUUID()));
  a.socket.write([...ids].map((id) => `${JSON.stringify({ id, method: "threads.history", params })}\n`).join(""));
  let pages = 0;
  while (ids.size) {
    const reply = await a.next();
    assert.ok(ids.delete(reply.id));
    if (reply.error) assert.equal(reply.error.code, "rate_limited");
    else {
      assert.equal(reply.result.turns[0].items.length, 4);
      pages++;
    }
  }
  assert.ok(pages > 0);
  assert.equal((await a.call("threads.history", params)).turns[0]?.items.length, 4);
  assert.deepEqual(await b.call("threads.unfollow", { subscriptionId }), { closed: true });
});

test("capped deltas publish only the first truncation and final upsert", timeout, async (t) => {
  const text = "x".repeat(159990);
  const { a, target, attach } = await setup(t, {
    turns: [{ turnId: "turn", state: "completed", items: [item("answer", text)] }],
    liveEvents: [
      ...Array.from({ length: 14 }, (_, i) => delta(i + 2, "x".repeat(12))),
      upsert(item("answer", text + "x".repeat(168), 16)),
      { type: "warning", data: { code: "done", message: "Done" } },
    ],
  });
  const { cursor } = await a.call("threads.attach", attach);
  await a.call("threads.follow", { ...target, scope: "thread", cursor });
  const events = [];
  for (;;) {
    const event = await a.event();
    if (event.type === "warning") break;
    assert.equal(event.type, "item.upsert");
    assert.equal(event.data.item.truncated, true);
    events.push(event);
  }
  assert.deepEqual(
    events.map((e) => [e.data.item.itemRevision, e.data.item.partial]),
    [
      [2, true],
      [16, false],
    ],
  );
  assert.ok(jsonByteLength(events) < 322000);
  assert.deepEqual((await a.call("threads.history", { ...target, ...limits })).turns[0]?.items, [events[1]!.data.item]);
});

const ended = { type: "turn.ended", data: { turnId: "turn", status: "completed", reason: null, speed: null } } as const;

test("turn finalization consumes a revision in both scripted validation and playback", () => {
  const start = [delta(1, "partial"), ended];
  const history = new WorkerHistory(ScriptedFixture.parse({}));
  for (const event of ScriptedFixture.parse({ liveEvents: start }).liveEvents) history.apply(event);
  const read = () => history.page({ ...limits, before: null, readerId: randomUUID(), binding: 1 })!.turns[0]!.items[0];
  for (const stale of [upsert(item("answer", "FINAL", 2)), delta(2, "late")]) {
    assert.equal(ScriptedFixture.safeParse({ liveEvents: [...start, stale] }).success, false);
    assert.equal(history.apply(LiveChange.parse(stale))?.type, "gap");
    assert.deepEqual(read(), item("answer", "partial", 2));
  }
  const final = item("answer", "FINAL", 3);
  const valid = ScriptedFixture.parse({ liveEvents: [...start, upsert(final)] });
  history.apply(valid.liveEvents[2]!);
  assert.deepEqual(read(), final);
});

test("ending an older turn keeps the newer turn active and groups late items in history", timeout, async (t) => {
  const started = (turnId: string) => ({ type: "turn.started", data: { turnId, operationId: null } });
  const first = item("first", "First"),
    second = item("second", "Second"),
    late = item("late", "Late");
  const { a, attach, target } = await setup(t, {
    liveEvents: [
      started("turn"),
      upsert(first),
      started("new"),
      { type: "item.upsert", data: { turnId: "new", item: second } },
      ended,
      upsert(late),
    ],
  });
  const { cursor } = await a.call("threads.attach", attach);
  await a.call("threads.follow", { ...target, scope: "thread", cursor });
  for (const type of [
    "turn.started",
    "thread.changed",
    "item.upsert",
    "turn.started",
    "thread.changed",
    "item.upsert",
    "turn.ended",
  ])
    assert.equal((await a.event()).type, type);
  const changed = await a.event();
  assert.equal(changed.type, "thread.changed");
  assert.equal(changed.data.state, "working");
  assert.equal(changed.data.activeTurnId, "new");
  assert.equal((await a.event()).type, "item.upsert");
  const page = await a.call("threads.history", { ...target, ...limits });
  assert.deepEqual(page.turns, [
    { turnId: "turn", state: "completed", items: [first, late] },
    { turnId: "new", state: "working", items: [second] },
  ]);
  const { earlier } = await a.call("threads.history", { ...target, ...limits, limit: 2 });
  assert.equal(earlier, "second");
  assert.deepEqual((await a.call("threads.history", { ...target, ...limits, before: earlier })).turns[0]?.items, [
    first,
  ]);
});
