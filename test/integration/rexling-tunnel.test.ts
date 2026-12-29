import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { CLI } from "../../src/install.ts";
import { DIAL, evaluateTunnel, TUNNEL_METHODS } from "../../src/protocol/rexling-tunnel.ts";
import { probeTunnel, verifyEcho } from "../../src/rexling/tunnel-probe.ts";

const str = { type: "string" },
  int = { type: "integer" },
  bool = { type: "boolean" };
const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
});
const array = (items: unknown) => ({ type: ["null", "array"], items });
const ids = { session_id: str, block_id: str };
const processSchema = { ...object({ pid: int }), type: ["null", "object"] };
function fixture() {
  const version = { version: "1.0.1", apiRevision: 69 };
  const control = (method: string, input: Record<string, unknown>, output: Record<string, unknown>) => ({
    invoke: { method },
    input_schema: object(input),
    output_schema: object(output),
  });
  const block = (method: string, output: Record<string, unknown>) => ({
    invoke: { method },
    args_schema: { type: "object" },
    output_schema: object(output),
  });
  const info = "com.superlogical.tunnel.info",
    proc = "com.superlogical.terminal.process";
  return {
    cli: version,
    server: version,
    creators: {
      creators: [
        { name: "com.superlogical.tunnel", flavors: [{ flavor: DIAL, options_schema: object({ path: str }) }] },
      ],
    },
    methods: {
      [info]: block(info, { flavor: str, requested_path: str }),
      [proc]: block(proc, { foreground: processSchema, child: processSchema }),
      "session.create": control(
        "session.create",
        { label: str, initial_windows: array(object({ layout: object({}) })), idempotency_key: str },
        { session_id: str },
      ),
      "session.new_block": control(
        "session.new_block",
        { session_id: str, flavor: str, options: { description: "Creator settings" }, idempotency_key: str },
        { block_id: { type: ["string", "null"] } },
      ),
      "session.own_block": control(
        "session.own_block",
        { session_id: str, block_ids: array(str), mode: str },
        { blocks: array(object({ block_id: str, owner: str })) },
      ),
      "data.connect": control(
        "data.connect",
        { ...ids, data_ref_id: str, subprotocol: str },
        { ticket: str, expires_in_ms: int },
      ),
      "block.close": control("block.close", { ...ids, keep_last: bool, undoable_for_secs: int }, { block_id: str }),
    },
  };
}

test("revision floor applies to both host endpoints and negotiated connection, independently of version", () => {
  const e = fixture();
  for (const negotiatedApiRevision of [31, 35, 47]) {
    assert.equal(evaluateTunnel({ ...e, negotiatedApiRevision }).tunnel, "unknown");
    const server = { ...e.server, apiRevision: negotiatedApiRevision };
    assert.equal(evaluateTunnel({ ...e, server, negotiatedApiRevision }).tunnel, "supported");
  }
  assert.equal(evaluateTunnel({ ...e, negotiatedApiRevision: 69 }).tunnel, "supported");
  assert.equal(evaluateTunnel({ ...e, negotiatedApiRevision: 30 }).tunnel, "partial");
  assert.equal(evaluateTunnel({ ...e, negotiatedApiRevision: 70 }).tunnel, "unknown");
  for (const endpoint of ["cli", "server"]) {
    assert.equal(evaluateTunnel({ ...e, [endpoint]: { version: "9.0.0", apiRevision: 30 } }).tunnel, "partial");
    assert.equal(evaluateTunnel({ ...e, [endpoint]: null }).tunnel, "unknown");
  }
});

test("absent dial, malformed listing and incompatible path are distinct", () => {
  const e = fixture();
  assert.equal(evaluateTunnel({ ...e, creators: { creators: [] } }).tunnel, "missing");
  assert.equal(evaluateTunnel({ ...e, creators: {} }).tunnel, "unknown");
  for (const options_schema of [object({}), object({ path: int }), object({ path: str }, ["host"])]) {
    e.creators.creators[0].flavors[0].options_schema = options_schema;
    assert.equal(evaluateTunnel(e).tunnel, "partial");
    assert.match(evaluateTunnel(e).reason, /path/);
  }
});

type Methods = ReturnType<typeof fixture>["methods"];

test("validate block outputs, required args, exact invocation, ownership and bytes protocol", () => {
  for (const mutate of [
    (m: Methods) => delete m["com.superlogical.tunnel.info"].output_schema.properties.requested_path,
    (m: Methods) => {
      m["com.superlogical.terminal.process"].output_schema.properties.child = object({ pid: str });
    },
    (m: Methods) => {
      m["com.superlogical.terminal.process"].output_schema.properties.foreground = object({});
    },
    (m: Methods) => m["session.new_block"].input_schema.required.push("window_id"),
    (m: Methods) => delete m["session.new_block"].input_schema.properties.idempotency_key,
    (m: Methods) => {
      m["session.own_block"].input_schema.properties.mode = { ...str, enum: ["take"] };
    },
    (m: Methods) => {
      m["data.connect"].input_schema.properties.subprotocol = { ...str, enum: ["rex.data.terminal.v1"] };
    },
  ]) {
    const e = fixture();
    mutate(e.methods);
    assert.equal(evaluateTunnel(e).tunnel, "partial");
  }
  const e = fixture();
  e.methods["com.superlogical.terminal.process"].invoke.method += "es";
  assert.equal(evaluateTunnel(e).tunnel, "unknown");
});

test("empty bootstrap and initial layout are evaluated independently", () => {
  const e = fixture();
  const input = e.methods["session.create"].input_schema;
  input.required.push("initial_windows");
  assert.equal(evaluateTunnel(e).initialWindows.status, "supported");
  assert.equal(evaluateTunnel(e).tunnel, "partial");
  input.required.pop();
  delete input.properties.initial_windows;
  assert.equal(evaluateTunnel(e).initialWindows.status, "partial");
  assert.equal(evaluateTunnel(e).tunnel, "supported");
});

test("select only advertised immediate close variants", () => {
  const e = fixture(),
    p = e.methods["block.close"].input_schema.properties;
  assert.equal(evaluateTunnel(e).closeField, "undoable_for_secs");
  delete p.undoable_for_secs;
  assert.equal(evaluateTunnel(e).closeField, null);
  p.undoable = int;
  assert.equal(evaluateTunnel(e).tunnel, "partial");
  p.undoable = bool;
  assert.equal(evaluateTunnel(e).closeField, "undoable");
  assert.equal(evaluateTunnel(e).tunnel, "supported");
});

function home(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "t1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fake(t: TestContext) {
  const dir = home(t),
    rexBin = join(dir, "rex"),
    log = join(dir, "calls");
  const data = {
    "server status": { rex_version: "1.1.0", api_revision: 69 },
    version: { rex_version: "1.0.1", api_revision: 31 },
    "api call block_creator.list": fixture().creators,
    ...fixture().methods,
  };
  writeFileSync(
    rexBin,
    `#!${process.execPath}
const fs=require("node:fs");
const args=process.argv.slice(2);
fs.appendFileSync(process.env.HOME+"/calls",JSON.stringify(args)+"\\n");
const name=args[1]==="describe"?args[2]:args.filter(x=>!x.startsWith("--")).join(" ");
if(name==="data.connect"){
 switch(process.env.MODE){
 case "missing":console.error('API method "data.connect" not found');process.exit(3);
 case "denied":console.error("permission denied");process.exit(3);
 case "bad":console.log("{");process.exit(0);
 case "slow":setInterval(()=>{},10000);return;
 }
}
console.log(JSON.stringify((${JSON.stringify(data)})[name]));
`,
    { mode: 0o700 },
  );
  return {
    log,
    rexBin,
    probe: (MODE: string, timeoutMs = 5000) =>
      probeTunnel({ rexBin, env: { HOME: dir, PATH: process.env.PATH, MODE }, timeoutMs }),
  };
}

test("real subprocess discovery issues only the exact non-autostart read set", async (t) => {
  const { log, probe } = fake(t);
  const result = await probe("");
  assert.equal(result.tunnel, "supported", result.reason);
  assert.equal(result.cli?.apiRevision, 31);
  const expected = [
    "server status --json",
    "version --json",
    "api call block_creator.list",
    ...TUNNEL_METHODS.map((m) => `api describe ${m} --json`),
  ];
  assert.deepEqual(
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).join(" "))
      .sort(),
    expected.map((x) => `${x} --autostart=false`).sort(),
  );
});

test("distinguish method absence from malformed, denied and timed-out reads", { timeout: 15000 }, async (t) => {
  const { probe } = fake(t);
  const absent = await probe("missing");
  assert.equal(absent.capabilities["data.connect"].status, "missing");
  assert.equal(absent.tunnel, "partial");
  for (const mode of ["bad", "denied", "slow"]) {
    const result = await probe(mode, mode === "slow" ? 500 : 5000);
    assert.equal(result.capabilities["data.connect"].status, "unknown");
    assert.equal(result.tunnel, "unknown");
  }
});

test("private echo challenge handles fragmentation, corruption, silence and missing endpoint", async (t) => {
  const path = join(home(t), "e");
  let mode = "echo";
  const server = createServer((socket) =>
    socket.once("data", (chunk: Buffer) => {
      if (mode === "echo") {
        socket.write(chunk.subarray(0, 1));
        socket.end(chunk.subarray(1));
      }
      if (mode === "wrong") socket.end("wrong");
    }),
  );
  await new Promise<void>((resolve) => server.listen(path, resolve));
  t.after(() => server.close());
  assert.equal(await verifyEcho(path), true);
  mode = "wrong";
  assert.equal(await verifyEcho(path), false);
  mode = "silent";
  assert.equal(await verifyEcho(path, 50), false);
  assert.equal(await verifyEcho(`${path}x`), false);
});

test("built status uses the installed Rex, ignores PATH and agrees with doctor on tunnel evidence", (t) => {
  const { rexBin } = fake(t);
  const HOME = mkdtempSync(join(realpathSync("/tmp"), "rx-probe-"));
  t.after(() => rmSync(HOME, { recursive: true, force: true }));
  const bin = join(HOME, ".local/bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(rexBin, join(bin, "rex"));
  const run = (PATH: string, ...args: string[]) =>
    JSON.parse(execFileSync(process.execPath, [CLI, ...args, "--json"], { env: { HOME, PATH }, encoding: "utf8" }));
  const status = run("", "rexling", "status"),
    doctor = run(bin, "doctor");
  assert.equal(status.state, "off");
  assert.equal(status.tunnel, "supported");
  assert.equal(doctor.tunnel, status.tunnel);
  assert.deepEqual(doctor.cli, status.rexCli);
  assert.deepEqual(doctor.server, status.rexServer);
  const calls = readFileSync(join(HOME, "calls"), "utf8").trim().split("\n");
  for (const line of calls) assert.ok(JSON.parse(line).includes("--autostart=false"));
});
