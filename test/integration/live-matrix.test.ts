import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { release, runPair } from "../../scripts/verify-live-matrix.ts";
import { activeArea } from "../../src/protocol/terminal.ts";

function scratch(t: TestContext) {
  mkdirSync(".agent-artifacts", { recursive: true });
  const dir = mkdtempSync(resolve(".agent-artifacts/m-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("matrix opt-in precedes build, downloads and worker access", () => {
  const output = execFileSync(process.execPath, ["scripts/verify-live-matrix.ts"], { env: {}, encoding: "utf8" });
  assert.match(output, /Skipped.*nine turns/);
});

test("only a matching channel, official artifact and verified archive can supply Rex", (t) => {
  const dir = scratch(t);
  const commit = "a".repeat(40);
  const filename = "rex-darwin-arm64.zip";
  const downloadUrl = `https://blob.superlogical.com/download/rex/stable/${commit}/${filename}`;
  const artifact = { os: "darwin", arch: "arm64", filename, downloadUrl, sha256: "0".repeat(64) };
  const manifest = { product: "rex", channel: "preview", version: "1.0.1", commit, artifacts: [artifact] };
  const bytes = Buffer.from("fake zip");
  const get = (url: string) => (url === downloadUrl ? bytes : Buffer.from(JSON.stringify(manifest)));
  assert.throws(() => release(dir, "stable", get), /channel/);
  manifest.channel = "stable";
  artifact.downloadUrl = "https://example.org/rex.zip";
  assert.throws(() => release(dir, "stable", get), /example.org/);
  artifact.downloadUrl = downloadUrl;
  assert.throws(() => release(dir, "stable", get), /checksum/);
  assert(!existsSync(join(dir, "stable")));
  if (process.platform === "darwin") {
    writeFileSync(join(dir, "rex"), "test binary");
    const zip = execFileSync("/usr/bin/zip", ["-q", "-", "rex"], { cwd: dir, env: {} });
    artifact.sha256 = createHash("sha256").update(zip).digest("hex");
    const result = release(dir, "stable", (url) => (url === downloadUrl ? zip : get(url)));
    assert.equal(readFileSync(result.bin, "utf8"), "test binary");
  }
});

const fakeRex = `#!${process.execPath}
import fs from "node:fs";
import net from "node:net";
const {REX_BLOCK,REX_SESSION,REX_RUNTIME_DIR:runtime,REX_AUTOSTART}=process.env;
const root=import.meta.dirname+"/";
const socket=runtime+"/server.sock";
const session_id="session:"+ "a".repeat(36);
const block_id="block:"+ "b".repeat(36);
const [verb,action,,,method]=process.argv.slice(2);
const out=o=>console.log(JSON.stringify(o));
const log=s=>fs.appendFileSync(root+"log",s+"\\n");
if(REX_AUTOSTART!=="false" || process.env.REX_SERVER || process.env.REX_PACK_MCP_TOKEN) process.exit(9);
if(verb==="server" && action==="run"){
  if(REX_BLOCK || REX_SESSION || !process.argv.includes("--restore=false"))process.exit(8);
  fs.writeFileSync(runtime+"/pid",String(process.pid));
  process.chdir(runtime);
  net.createServer().listen("server.sock");
  process.on("SIGTERM",()=>{log("stopped");process.exit(0)});
}else if(verb==="server")out({pid:Number(fs.readFileSync(runtime+"/pid")),endpoint:fs.existsSync(root+"wrong")?"unix:///other":"unix://"+socket,rex_version:"1.0.2-preview.3",session_count:0});
else if(verb==="new"){log("new");out({session_id,initial_windows:[{block_ids:[block_id]}]})}
else if(verb==="whoami")out({session_id,block_id});
else if(verb==="block" && action==="inspect"){
 if(process.argv.at(-1)!==block_id)process.exit(3);
 out({session_id,block:{block_id}});
}else if(method==="format")out({content:"private text and do what it says."});
else if(verb==="kill" && action===session_id)log("killed");
else if(verb==="send" || verb==="send-key")log(verb);
else process.exit(7);
`;

const fakeCli = `
import {execFileSync} from "node:child_process";
import {existsSync} from "node:fs";
const out=o=>console.log(JSON.stringify(o));
const rex=(args,input)=>execFileSync("rex",args,{input});
const blocked=existsSync(import.meta.dirname+"/../blocked");
switch(process.argv[2]){
 case "doctor":out({cli:{version:"1.0.1",apiRevision:31},server:{version:"1.0.2-preview.3",apiRevision:41},capabilities:{activeArea:true,input:true},pane:{capture:"active",submit:"type-echo-enter"}});break;
 case "workers":out([{name:"codex",installed:true,check:{status:blocked?"unverified":"signed_in"}}]);break;
 case "usage":out({version:1,generatedAt:"now",groups:[]});break;
 case "run":{
   const block_id="block:worker";
   rex(["send","-b",block_id],"Read /private/task/brief.md and do what it says.");
   rex(["block","call","-b",block_id,"format",${JSON.stringify(activeArea)}]);
   rex(["send-key","-b",block_id,"enter"]);
   console.log(JSON.stringify({id:"job",transport:"pane",block_id},null,2)+"\\nModel: fake\\nLIVE_OK");
   break;
 }
 case "result":case "cleanup":break;
 default:process.exit(7);
}
`;

test("mixed pair uses the real verifier with isolated fakes, stops before turns on failure and keeps receipts", async (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, "dist"));
  mkdirSync(join(dir, "scripts"));
  symlinkSync(resolve("src"), join(dir, "src"));
  const script = join(dir, "scripts/verify-live.ts");
  copyFileSync("scripts/verify-live.ts", script);
  writeFileSync(join(dir, "dist/cli.js"), fakeCli);
  writeFileSync(join(dir, "git"), '#!/bin/sh\nif [ "$3" = rev-parse ]; then echo fake; fi\n', { mode: 0o700 });
  const bin = join(dir, "rex");
  writeFileSync(bin, fakeRex, { mode: 0o700 });
  const cli = { version: "1.0.1", bin, sha256: "fake" };
  const run = (name: string) => {
    const folder = join(dir, name);
    mkdirSync(folder);
    return runPair(
      "stable-preview",
      folder,
      cli,
      { ...cli, version: "1.0.2-preview.3" },
      AbortSignal.timeout(60000),
      script,
      dir,
    );
  };
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  writeFileSync(join(dir, "wrong"), "");
  await assert.rejects(run("unsafe"), /wrong Rex server/);
  assert.equal(read("log"), "stopped\n");
  rmSync(join(dir, "wrong"));
  writeFileSync(join(dir, "blocked"), "");
  await assert.rejects(run("failed"), /live verifier failed/);
  assert.equal(read("log"), "stopped\nnew\nkilled\nstopped\n");
  rmSync(join(dir, "blocked"));
  await run("passed");
  assert.equal(JSON.parse(read("passed/live.json")).delivery, "type active-echo enter");
  assert.equal(JSON.parse(read("failed/live.json")).failed, 1);
  assert.equal(JSON.parse(read("unsafe/matrix.json")).status, "failed");
  assert.equal(JSON.parse(read("passed/matrix.json")).status, "passed");
  assert.match(read("log"), /new\nsend\nsend-key\nkilled\nstopped\n$/);
  assert.deepEqual(readdirSync(join(dir, "failed")).sort(), ["live.json", "matrix.json"]);
  assert(!readdirSync(dir).some((name) => name.startsWith("rpm-")));
});

test("mixed recorder blocks a second prompt, atomic input on fallback, and Enter without active echo", (t) => {
  const dir = scratch(t);
  const env = {
    MATRIX_DIR: dir,
    MATRIX_REX: "/usr/bin/true",
    MATRIX_SUBMIT: "type-echo-enter",
    MATRIX_CAPTURE: "active",
  };
  const call = (args: string[]) =>
    execFileSync(process.execPath, ["scripts/live-matrix-trace.ts", ...args], {
      env,
      input: "Read /private/task/brief.md and do what it says.",
      stdio: "pipe",
    });
  const type = ["send", "-b", "block:worker"];
  call(type);
  assert.throws(() => call(type), /EEXIST/);
  assert.throws(() => call(["send-key", "-b", "block:worker", "enter"]), /missing prompt echo/);
  assert.equal(readFileSync(join(dir, "delivery"), "utf8"), "block:worker type\n");
  env.MATRIX_DIR = scratch(t);
  assert.throws(() => call(["block", "call", "-b", "block:worker", "input", "-"]), /unexpected submission path/);
});

test("matching pair requests both optional checks, the four transports and no retries", async (t) => {
  const dir = scratch(t);
  const bin = join(dir, "rex");
  writeFileSync(bin, fakeRex, { mode: 0o700 });
  const preview = { version: "1.0.2-preview.3", bin, sha256: "fake" };
  const script = join(dir, "verify.mjs");
  writeFileSync(
    script,
    `
 import assert from "node:assert/strict";
 import fs from "node:fs";
 const names=["agy","codex","codex-host","opus"];
 assert.deepEqual(process.argv.slice(2),["--matrix","--http-mcp","--update-dry-run","--workers",names.join(",")]);
 const {retry,workers}=JSON.parse(fs.readFileSync(process.env.REX_PACK_CONFIG));
 assert.deepEqual(retry,{usageLimits:false,afterInterruption:false});
 assert.deepEqual(names.map(n=>workers[n].transport),["pane","pane","structured","structured"]);
 assert.equal(workers["codex-host"].use,"codex");
 assert.equal(workers.opus.use,"claude");
 const workerRuns=names.map((worker,i)=>({worker,transport:i<2?"pane":"host"}));
 fs.writeFileSync("live.json",JSON.stringify({passed:24,failed:0,gitDirty:false,workerRuns}));
 `,
  );
  await runPair("preview-preview", dir, preview, preview, AbortSignal.timeout(60000), script, dir);
  assert.equal(JSON.parse(readFileSync(join(dir, "matrix.json"), "utf8")).status, "passed");
});
