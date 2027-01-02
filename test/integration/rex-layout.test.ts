import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setupBoard } from "../../src/console/install.ts";
import { doctor, formatDoctor } from "../../src/doctor.ts";
import {
  hideBlock,
  layoutSupported,
  nativeSupported,
  openDetached,
  placement,
  placements,
  probeMethodKeys,
  revealBlock,
} from "../../src/sys/rex-layout.ts";
import { fakeRexCli, type World } from "../helpers/fake-rex-cli.ts";

type Reply = World["force"][number];
const SESSION = "session:00000000-0000-4000-8000-000000000001";
const BLOCK = "block:00000000-0000-4000-8000-000000000002";
const ANCHOR = "block:00000000-0000-4000-8000-000000000003";
const PANE = { dir: "/work", label: "-job", command: "node", args: ["host", "--spec", "a b"] };

const reply = (prefix: string[], value: unknown, code = 0, stderr = ""): Reply => ({
  prefix,
  code,
  stdout: typeof value === "string" ? value : JSON.stringify(value),
  stderr,
});
const identity = (prefix: string[], revision: number) =>
  reply(prefix, { rex_version: "1.0.1", api_revision: revision });
const describe = (name: string, args: string[], required: string[] = ["session_id"]) =>
  reply(["api", "describe", `session.${name}`], {
    invoke: { method: `session.${name}` },
    input_schema: { properties: Object.fromEntries(args.map((arg) => [arg, {}])), required },
  });
const missing = (name: string) =>
  reply(
    ["api", "describe", `session.${name}`],
    "",
    3,
    `Error: API method "session.${name}" not found. Run rex api list`,
  );
const methods = [
  describe("new_block", ["session_id", "flavor", "label", "options", "idempotency_key"], ["session_id", "flavor"]),
  describe("move_block", ["session_id", "block_id", "anchor_block_id", "direction", "side"]),
  describe("detach_block", ["session_id", "block_id"]),
  describe("list_blocks", ["session_id"]),
];
const versions = [identity(["version"], 31), identity(["server", "status"], 31)];
const call = (name: string, value: unknown, code = 0, stderr = "") =>
  reply(["api", "call", `session.${name}`], value, code, stderr);
const listed = (state: string) =>
  call("list_blocks", { blocks: [{ block_id: BLOCK, label: "job", placement: state }] });

function rex(t: TestContext, force: Reply[]) {
  const fake = fakeRexCli(t, { force });
  const env = fake.env({ REX_SESSION: "session:other", REX_BLOCK: ANCHOR });
  const sent = (name: string) => fake.calls().filter(({ args }) => args[2] === `session.${name}`);
  return { fake, opts: { rexBin: fake.rexBin, env }, sent };
}

test("hidden panes need every method and API 31 on both ends, and doctor agrees", async (t) => {
  const { fake, opts } = rex(t, []);
  const without = (name: string, ...extra: Reply[]) => [
    ...versions,
    ...extra,
    ...methods.filter(({ prefix }) => prefix[2] !== `session.${name}`),
  ];
  const cases: [string, Reply[], boolean | null, boolean, RegExp][] = [
    ["supported", [...versions, ...methods], true, true, /Hidden panes {2}Supported/],
    ["missing method", without("move_block", missing("move_block")), false, false, /Not supported/],
    [
      "missing argument",
      without("move_block", describe("move_block", ["session_id", "block_id"])),
      false,
      false,
      /Not/,
    ],
    [
      "new required argument",
      without("detach_block", describe("detach_block", ["session_id", "block_id", "token"], ["token"])),
      false,
      false,
      /Not supported/,
    ],
    [
      "failed probe",
      without("new_block", reply(["api", "describe"], "", 1, "timeout")),
      null,
      false,
      /Could not check/,
    ],
    [
      "invalid probe",
      without("list_blocks", reply(["api", "describe", "session.list_blocks"], "{")),
      null,
      false,
      /Could/,
    ],
    ["old CLI", [identity(["version"], 30), versions[1]!, ...methods], true, false, /Need API 31/],
    ["old server", [versions[0]!, identity(["server", "status"], 30), ...methods], true, false, /Need API 31/],
  ];
  for (const [name, force, layout, supported, text] of cases) {
    // "failed probe" forces every describe call, so keep the specific replies ahead of it.
    fake.update((w) => {
      w.force = force.toSorted((a, b) => b.prefix.length - a.prefix.length);
    });
    fake.clearCalls();
    assert.equal(await layoutSupported(opts), supported, name);
    for (const { args } of fake.calls()) assert.ok(args.includes("--autostart=false"), name);
    const env = { ...opts.env, PATH: `${fake.bin}:${process.env.PATH}` };
    const report = await doctor(env, null as never, () => {
      throw new Error("no config");
    });
    assert.equal(report.capabilities.layout, layout, name);
    assert.equal(report.pane?.placement, supported ? "detached" : "split", name);
    assert.match(formatDoctor(report), text, name);
  }
});

test("openDetached sends one request and never retries an unclear reply", async (t) => {
  const { fake, opts, sent } = rex(t, [call("new_block", { block_id: BLOCK, revision: 1 })]);
  assert.equal(await openDetached(SESSION, PANE, opts), BLOCK);
  const [request] = sent("new_block");
  assert.deepEqual(request?.env, { REX_SESSION: null, REX_BLOCK: null });
  assert.deepEqual(JSON.parse(request?.stdin ?? ""), {
    session_id: SESSION,
    flavor: "com.superlogical.terminal.shell",
    label: "-job",
    options: { cwd: "/work", command: ["node", "host", "--spec", "a b"], env: { PATH: opts.env.PATH } },
  });
  const failures: [Reply, RegExp][] = [
    [call("new_block", "", 3, "session not found"), /nothing started: session not found/],
    [call("new_block", "", 1, "timed out"), /may be running.*timed out/],
    [call("new_block", "not json"), /may be running.*no valid block ID/],
    [call("new_block", { block_id: null, revision: 1 }), /may be running/],
  ];
  for (const [forced, message] of failures) {
    fake.update((w) => {
      w.force = [forced];
    });
    fake.clearCalls();
    await assert.rejects(openDetached(SESSION, PANE, opts), message);
    assert.equal(fake.calls().length, 1);
  }
});

test("openDetached passes on the caller's PATH and nothing else from its environment", async (t) => {
  const { fake, opts, sent } = rex(t, [call("new_block", { block_id: BLOCK, revision: 1 })]);
  const envSent = async (env: NodeJS.ProcessEnv) => {
    fake.clearCalls();
    await openDetached(SESSION, PANE, { ...opts, env });
    return JSON.parse(sent("new_block")[0]?.stdin ?? "").options.env;
  };
  const PATH = `/opt/agent bin:${opts.env.PATH}`;
  assert.deepEqual(await envSent({ ...opts.env, PATH, SECRET_TOKEN: "hidden" }), { PATH });
  // An empty PATH leaves the server's in place.
  assert.equal(await envSent({ ...opts.env, PATH: "" }), undefined);
});

test("placement reports only what Rex confirms", async (t) => {
  const { fake, opts } = rex(t, []);
  const other = call("list_blocks", { blocks: [{ block_id: ANCHOR, label: "", placement: "placed" }] });
  const cases: [Reply, string][] = [
    [listed("placed"), "placed"],
    [listed("detached"), "detached"],
    [listed("docked"), "unknown"],
    [other, "unknown"],
    [call("list_blocks", { blocks: null }), "unknown"],
    [call("list_blocks", "", 1), "unknown"],
  ];
  for (const [forced, expected] of cases) {
    fake.update((w) => {
      w.force = [forced];
    });
    assert.equal(await placement(SESSION, BLOCK, opts), expected);
  }
});

test("placements reads a session once and throws instead of returning a partial list", async (t) => {
  const { fake, opts } = rex(t, []);
  const read = async (forced: Reply) => {
    fake.update((w) => {
      w.force = [forced];
    });
    fake.clearCalls();
    try {
      return await placements(SESSION, opts);
    } finally {
      assert.equal(fake.calls().length, 1);
    }
  };
  const blocks = ["placed", "detached", "docked"].map((state, i) => ({ block_id: `block:${i}`, placement: state }));
  const expected = [
    ["block:0", "placed"],
    ["block:1", "detached"],
    ["block:2", "unknown"],
  ];
  assert.deepEqual([...(await read(call("list_blocks", { blocks })))], expected);
  assert.equal((await read(call("list_blocks", { blocks: null }))).size, 0);
  await assert.rejects(read(call("list_blocks", "", 1, "timed out")), /list_blocks failed: timed out/);
  for (const bad of ["not json", {}, { blocks: [...blocks, { block_id: null, placement: "placed" }] }])
    await assert.rejects(read(call("list_blocks", bad)), /invalid block list/);
});

test("reveal and hide send one change, then read the placement if Rex reports a failure", async (t) => {
  const { fake, opts, sent } = rex(t, [listed("detached"), call("move_block", { revision: 2 })]);
  await revealBlock(SESSION, BLOCK, ANCHOR, opts);
  assert.deepEqual(
    sent("move_block").map(({ stdin }) => JSON.parse(stdin ?? "")),
    [{ session_id: SESSION, block_id: BLOCK, anchor_block_id: ANCHOR, direction: "horizontal" }],
  );
  const set = (...force: Reply[]) => {
    fake.update((w) => {
      w.force = force;
    });
    fake.clearCalls();
  };
  set(listed("placed"));
  await revealBlock(SESSION, BLOCK, ANCHOR, opts);
  assert.equal(sent("move_block").length, 0, "a visible block is not rearranged");

  for (const unclear of [listed("docked"), call("list_blocks", "", 1), call("list_blocks", { blocks: [] })]) {
    set(unclear, call("move_block", { revision: 2 }));
    await assert.rejects(revealBlock(SESSION, BLOCK, ANCHOR, opts), /was not moved/);
    assert.equal(sent("move_block").length, 0, "an unknown placement is never moved");
  }

  set(listed("detached"), call("move_block", "", 3, "anchor not found"));
  await assert.rejects(revealBlock(SESSION, BLOCK, ANCHOR, opts), /move_block failed: anchor not found/);
  assert.equal(sent("move_block").length, 1);

  set(listed("detached"), call("detach_block", "", 1, "connection lost"));
  await hideBlock(SESSION, BLOCK, opts);
  assert.equal(sent("detach_block").length, 1, "a lost reply is settled by a read");

  set(listed("placed"), call("detach_block", "", 1, "connection lost"));
  await assert.rejects(hideBlock(SESSION, BLOCK, opts), /detach_block failed: connection lost/);
  assert.equal(sent("detach_block").length, 1);
});

test("native board needs compatible layout, flavor and exchange schema on the selected server", async (t) => {
  const board = (required: string[], type = "string") => ({
    creators: [
      {
        name: "dev.rexpack",
        flavors: [{ flavor: "dev.rexpack.board", ui: ["terminal"] }],
        api: { methods: { health: {}, exchange: { input_schema: { properties: { data: { type } }, required } } } },
      },
    ],
  });
  const { fake, opts } = rex(t, []);
  for (const [value, available] of [
    [board(["data"]), true],
    [board(["data", "token"]), false],
    [board(["data"], "number"), false],
    [{ creators: [] }, false],
    ["bad json", false],
  ] as const) {
    fake.update((w) => {
      w.force = [...versions, ...methods, reply(["block", "types"], value)];
    });
    assert.equal(await nativeSupported(opts), available);
    const env = { ...opts.env, PATH: `${fake.bin}:${process.env.PATH}` };
    assert.equal((await doctor(env, null as never, () => ({}))).nativeBoard, available);
  }
  fake.update((w) => {
    w.force = [identity(["version"], 30), versions[1]!, ...methods, reply(["block", "types"], board(["data"]))];
  });
  assert.equal(await nativeSupported(opts), false);
});

const describeBlock = (api: object) =>
  reply(["api", "describe", "session.describe_block"], {
    invoke: { method: "session.describe_block" },
    output_schema: { properties: { api: { properties: api } } },
  });
const methodKeyItems = {
  items: { properties: { key: { type: "string" }, action: { type: "string" } } },
};

test("method keys follow the describe_block schema and stay unknown when discovery fails", async (t) => {
  const { fake, opts } = rex(t, []);
  const missingDescribe = reply(
    ["api", "describe", "session.describe_block"],
    "",
    3,
    'Error: API method "session.describe_block" not found. Run rex api list',
  );
  const cases: [string, Reply, boolean | undefined][] = [
    ["supported", describeBlock({ events: {}, methods: {}, keys: methodKeyItems }), true],
    ["missing keys member", describeBlock({ events: {}, methods: {} }), false],
    ["missing method", missingDescribe, false],
    [
      "partial keys",
      describeBlock({ events: {}, methods: {}, keys: { items: { properties: { key: { type: "string" } } } } }),
      undefined,
    ],
    ["unknown reply", reply(["api", "describe", "session.describe_block"], "{"), undefined],
    ["failed probe", reply(["api", "describe", "session.describe_block"], "", 1, "timeout"), undefined],
  ];
  for (const [name, forced, expected] of cases) {
    fake.update((w) => {
      w.force = [forced];
    });
    fake.clearCalls();
    assert.equal(await probeMethodKeys(opts), expected, name);
    for (const { args } of fake.calls()) assert.ok(args.includes("--autostart=false"), name);
  }
});

test("opt-in checks plugin support, registers once, preserves edits and rolls back invalid configuration", async (t) => {
  const local = (name: string, properties = {}, required: string[] = []) =>
    reply(["api", "describe", name], {
      local: true,
      invoke: { method: name },
      input_schema: { type: "object", properties, required },
    });
  const reload = local("server.config_reload");
  const plugin = local("server.plugin_restart", { name: { type: "string" } }, ["name"]);
  const { fake, opts } = rex(t, []);
  const root = join(fake.dir, "config");
  const dir = join(root, "rex");
  const init = join(dir, "init.lua"),
    file = join(dir, "pack", "init.lua");
  const env = { ...opts.env, XDG_CONFIG_HOME: root, REX_SERVER: "" };
  const options = { ...opts, env };
  const empty = reply(["block", "types"], { creators: [] });
  const keys = describeBlock({ events: {}, methods: {}, keys: methodKeyItems });
  const support = [...versions, ...methods, plugin, reload, empty, keys];
  const board = reply(["block", "types"], {
    creators: [
      {
        name: "dev.rexpack",
        flavors: [{ flavor: "dev.rexpack.board", ui: ["terminal"] }],
        api: {
          methods: {
            health: {},
            exchange: { input_schema: { properties: { data: { type: "string" } }, required: ["data"] } },
          },
        },
      },
    ],
  });
  const check = (registered: boolean) =>
    reply(["config", "check"], {
      path: init,
      plugins_incomplete: false,
      plugins: registered ? [{ name: "pack", enabled: true, module: "pack", module_file: file }] : [],
    });
  const force = (...commands: Reply[]) =>
    fake.update((w) => {
      w.force = commands;
    });
  for (const partial of [
    missing("x"),
    local("server.config_reload", {}, ["token"]),
    reply(["api", "describe", "server.config_reload"], "{"),
  ]) {
    force(...versions, ...methods, plugin, partial, empty);
    assert.match(await setupBoard(options), /unavailable/);
    assert.equal(existsSync(dir), false);
  }
  force(...versions, ...methods, plugin, reload, reply(["block", "types"], "bad json"));
  assert.match(await setupBoard(options), /unavailable/);
  assert.equal(existsSync(dir), false);
  mkdirSync(dir, { recursive: true });
  const original = "-- my key bindings\n";
  writeFileSync(init, original);
  force(...support, check(false));
  await assert.rejects(setupBoard(options), /could not resolve/);
  assert.equal(readFileSync(init, "utf8"), original);
  assert.equal(existsSync(file), false);
  // Provide realistic changing config and block inventories across the reload.
  const wrapper = join(fake.dir, "wrapper");
  writeFileSync(
    wrapper,
    `#!/bin/sh
if [ "$1 $2" = "config check" ]; then
  if grep -q rex.plugin "${init}"; then echo '${check(true).stdout}'; else echo '${check(false).stdout}'; fi
elif [ "$1 $2" = "config reload" ]; then
  echo reload >> "${fake.dir}/reloads"
  if [ "$REJECT" = yes ]; then exit 1; fi
  touch "${fake.dir}/loaded"
elif [ "$1 $2" = "block types" ] && [ -f "${fake.dir}/loaded" ]; then
  echo '${board.stdout}'
else
  exec "${fake.rexBin}" "$@"
fi
`,
    { mode: 0o700 },
  );
  const real = { ...options, rexBin: wrapper };
  await assert.rejects(setupBoard({ ...real, env: { ...env, REJECT: "yes" } }), /reload unconfirmed/);
  assert.equal(readFileSync(init, "utf8"), original);
  assert.equal(existsSync(file), false);
  assert.equal(await setupBoard(real), "Available");
  assert.equal(await setupBoard(real), "Available");
  assert.equal(readFileSync(join(fake.dir, "reloads"), "utf8"), "reload\nreload\n");
  assert.ok(readFileSync(init, "utf8").startsWith(original));
  assert.equal(readFileSync(init, "utf8").match(/rex\.plugin/g)?.length, 1);
  assert.match(readFileSync(file, "utf8"), /Board\.methods\.down/);
  assert.doesNotMatch(readFileSync(file, "utf8"), /Board\.keys/);
  writeFileSync(file, "-- user changes");
  await assert.rejects(setupBoard(real), /Preserved/);
  assert.equal(readFileSync(file, "utf8"), "-- user changes");
});

test("opt-in installs the keys table without method keys and upgrades a managed install when advertised", async (t) => {
  const local = (name: string, properties = {}, required: string[] = []) =>
    reply(["api", "describe", name], {
      local: true,
      invoke: { method: name },
      input_schema: { type: "object", properties, required },
    });
  const { fake, opts } = rex(t, []);
  const root = join(fake.dir, "config");
  const dir = join(root, "rex");
  const init = join(dir, "init.lua"),
    file = join(dir, "pack", "init.lua");
  const env = { ...opts.env, XDG_CONFIG_HOME: root, REX_SERVER: "" };
  const empty = reply(["block", "types"], { creators: [] });
  const board = reply(["block", "types"], {
    creators: [
      {
        name: "dev.rexpack",
        flavors: [{ flavor: "dev.rexpack.board", ui: ["terminal"] }],
        api: {
          methods: {
            health: {},
            exchange: { input_schema: { properties: { data: { type: "string" } }, required: ["data"] } },
          },
        },
      },
    ],
  });
  const check = (registered: boolean) =>
    reply(["config", "check"], {
      path: init,
      plugins_incomplete: false,
      plugins: registered ? [{ name: "pack", enabled: true, module: "pack", module_file: file }] : [],
    });
  mkdirSync(dir, { recursive: true });
  writeFileSync(init, "-- my key bindings\n");
  const wrapper = join(fake.dir, "wrapper");
  writeFileSync(
    wrapper,
    `#!/bin/sh
if [ "$1 $2" = "config check" ]; then
  if grep -q rex.plugin "${init}"; then echo '${check(true).stdout}'; else echo '${check(false).stdout}'; fi
elif [ "$1 $2" = "config reload" ]; then
  echo reload >> "${fake.dir}/reloads"
  if [ "$REJECT" = yes ]; then exit 1; fi
  touch "${fake.dir}/loaded"
elif [ "$1 $2" = "block types" ] && [ -f "${fake.dir}/loaded" ]; then
  echo '${board.stdout}'
else
  exec "${fake.rexBin}" "$@"
fi
`,
    { mode: 0o700 },
  );
  const setupBase = [
    ...versions,
    ...methods,
    local("server.plugin_restart", { name: { type: "string" } }, ["name"]),
    local("server.config_reload"),
    empty,
  ];
  fake.update((w) => {
    w.force = [...setupBase, describeBlock({ events: {}, methods: {} })];
  });
  assert.equal(await setupBoard({ ...opts, env, rexBin: wrapper }), "Available");
  const legacyInstalled = readFileSync(file, "utf8");
  assert.match(legacyInstalled, /Board\.keys\.down/);
  assert.doesNotMatch(legacyInstalled, /Board\.methods\.down/);

  // Simulate upgrading Rex to a server that requires method keys (the legacy plugin is no longer loaded).
  unlinkSync(join(fake.dir, "loaded"));
  fake.update((w) => {
    w.force = [...setupBase, describeBlock({ events: {}, methods: {}, keys: methodKeyItems })];
  });
  await assert.rejects(setupBoard({ ...opts, env: { ...env, REJECT: "yes" }, rexBin: wrapper }), /reload unconfirmed/);
  assert.equal(readFileSync(file, "utf8"), legacyInstalled);
  assert.equal(await setupBoard({ ...opts, env, rexBin: wrapper }), "Available");
  const upgraded = readFileSync(file, "utf8");
  assert.match(upgraded, /Board\.methods\.down/);
  assert.doesNotMatch(upgraded, /Board\.keys/);
  assert.equal(readFileSync(init, "utf8").match(/rex\.plugin/g)?.length, 1);
});

test("opt-in and doctor agree on board setup availability across describe_block outcomes", async (t) => {
  const local = (name: string, properties = {}, required: string[] = []) =>
    reply(["api", "describe", name], {
      local: true,
      invoke: { method: name },
      input_schema: { type: "object", properties, required },
    });
  const { fake, opts } = rex(t, []);
  const root = join(fake.dir, "config");
  const dir = join(root, "rex");
  const base = [
    ...versions,
    ...methods,
    local("server.plugin_restart", { name: { type: "string" } }, ["name"]),
    local("server.config_reload"),
    reply(["block", "types"], { creators: [] }),
  ];
  const env = { ...opts.env, XDG_CONFIG_HOME: root, REX_SERVER: "", PATH: `${fake.bin}:${process.env.PATH}` };
  for (const [name, describeReply, expected] of [
    ["supported", describeBlock({ events: {}, methods: {}, keys: methodKeyItems }), true],
    ["missing keys", describeBlock({ events: {}, methods: {} }), true],
    ["inconclusive", reply(["api", "describe", "session.describe_block"], "{"), false],
  ] as [string, Reply, boolean][]) {
    fake.update((w) => {
      w.force = [...base, describeReply];
    });
    const report = await doctor(env, null as never, () => ({}));
    assert.equal(report.boardSetup, expected, name);
    if (!expected) {
      assert.match(await setupBoard({ ...opts, env }), /unavailable/, name);
      assert.equal(existsSync(dir), false, name);
    }
  }
});
