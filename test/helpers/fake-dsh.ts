// A fake `dsh --profile headless --json`, modelled on DeepSeek Harness 0.3.0-rc.4: one process per turn.
// Usage: fake-dsh.ts <scenario> <state folder> <job folder> [dsh args]. The task text picks what a turn does.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [scenario = "", state = "", jobDir = "", ...args] = process.argv.slice(2);
const SESSION = "0199f0a0-0000-7000-8000-000000000001";
// The launcher owns --patch, so only its own help lists it: `dsh --profile headless --help` never does.
const LAUNCHER_FLAGS = ["--profile <name>", "--patch <path>", "--dump-config"];
const FLAGS = ["--json", "--session-id <id>", "--permission-mode <mode>", "--approval-policy <p>", "--add-dir <dir>"];
const lock = join(state, "dsh.lock");
const env = { home: process.env.DSH_HOME ?? null, tmp: process.env.TMPDIR ?? null };

const emit = (type: string, fields: object = {}) => process.stdout.write(`${JSON.stringify({ type, ...fields })}\n`);

/** dsh's own exit path: everything on stdout is flushed first. */
async function exit(code: number): Promise<never> {
  await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
  rmSync(lock, { force: true });
  process.exit(code);
}

async function fail(stderr: string): Promise<never> {
  await new Promise<void>((resolve) => process.stderr.write(stderr, () => resolve()));
  return exit(1);
}

/** Made-up values in the shapes real credentials take. Tests search what was saved for each of them. */
const LEAK =
  "DEEPSEEK_API_KEY=opaque-env-value-1 Authorization: Bearer opaque-bearer-2\n" +
  "dsh: request to https://u:url-password-3@api.example/v1?key=url-query-4 with sk-fake5abcdefgh refused " +
  "(Invalid API key: opaque6prose7value) for model deepseek-pro";

async function help(): Promise<never> {
  appendFileSync(join(state, "probes.jsonl"), `${JSON.stringify({ args, env })}\n`);
  if (scenario === "bad-env")
    await fail(
      '/opt/dsh/lib/bin.js:10\n    throw error;\n    ^\n\nError: dsh: /work/.env sets "PATH", which is not allowed\n' +
        "    at load (/opt/dsh/lib/bin.js:10:5)\n\nNode.js v26.0.0\n",
    );
  if (scenario === "hung-help") await sleep(60_000);
  if (scenario === "leaky-help") await fail(`${LEAK}\n`);
  const lacks = { old: "--approval-policy", "no-patch": "--patch" }[scenario] ?? "nothing";
  const flags = (args[0] === "--profile" ? FLAGS : LAUNCHER_FLAGS).filter((flag) => !flag.startsWith(lacks));
  process.stdout.write(`Usage: dsh [options] [task]\n${flags.map((flag) => `  ${flag}\n`).join("")}`);
  return exit(0);
}

/** Checks the exact launch, and returns the session to resume and the model overlay. */
function launch() {
  const rest = [...args];
  assert.deepEqual(rest.splice(0, 2), ["--profile", "headless"]);
  const patch = rest[0] === "--patch" ? rest.splice(0, 2)[1] : undefined;
  const fixed = ["--json", "--permission-mode", "workspace-write", "--approval-policy", "never", "--add-dir", jobDir];
  assert.deepEqual(rest.splice(0, fixed.length), fixed);
  const resume = rest[0] === "--session-id" ? rest.splice(0, 2)[1] : undefined;
  assert.deepEqual(rest, ["-"], "the task comes on stdin, never as an argument");
  const overlay =
    patch === undefined
      ? null
      : { path: patch, mode: statSync(patch).mode & 0o777, body: JSON.parse(readFileSync(patch, "utf8")) };
  return { resume, overlay };
}

function call(callId: string, tool: string, input: object, result: string, status = "completed") {
  emit("tool_call", { callId, tool, input });
  emit("tool_result", { callId, status, result });
}

async function finish(text: string, reason: object = { kind: "completed" }): Promise<never> {
  emit("status", { status: "turn_end" });
  emit("final", { sessionId: SESSION, text, reason });
  if (scenario === "slow-exit") await sleep(400);
  if (scenario === "never-exits") await sleep(60_000);
  return exit(0);
}

async function block(): Promise<never> {
  // The real dsh gives each command its own process group, and stops it only when it is told to stop itself.
  const command = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  let terms = 0;
  process.on("SIGTERM", () => {
    terms++;
    appendFileSync(join(state, "sigterms"), ".");
    if (scenario === "stubborn") return;
    // The real dsh takes a second SIGTERM during its cleanup as an order to kill its commands and exit at once.
    if (scenario === "slow-cleanup" && terms === 1) return;
    command.kill("SIGKILL");
    emit("error", { message: "flush on a closed handle" });
    void exit(0);
  });
  // Written last, so a test that waits for it knows that SIGTERM is handled.
  writeFileSync(join(state, "command.pid"), String(command.pid));
  emit("tool_call", { callId: "c1", tool: "bash", input: { command: "sleep 60" } });
  await sleep(60_000);
  return exit(0);
}

const failures: Record<string, object> = {
  auth: { message: "Invalid API key", code: "AUTH", status: 401 },
  credential: { message: "no credential for deepseek-official", code: "MISSING_CREDENTIAL" },
  quota: { message: "Insufficient Balance", code: "QUOTA", status: 402 },
  rate: { message: "Too many requests", code: "RATE_LIMIT", status: 429 },
  model: { message: "Model Not Exist", code: "HTTP_404", status: 404 },
  effort: { message: 'effort "max" is not supported', code: "UNSUPPORTED_REASONING_EFFORT" },
  busy: { message: "Service overloaded", code: "SERVER", status: 503 },
  network: { message: "fetch failed", code: "TRANSPORT" },
  context: { message: "The context is too long", code: "CONTEXT_WINDOW_EXCEEDED" },
  http401: { message: "refused", code: "HTTP_401" },
  http404: { message: "refused", code: "HTTP_404" },
  http429: { message: "refused", code: "HTTP_429" },
  http503: { message: "refused", code: "HTTP_503" },
  leak: { message: LEAK, code: "sk-fake8abcdefgh" },
};

async function turn(task: string): Promise<never> {
  const long = `${"x".repeat(9_000)} the end`;
  const [verb, detail = ""] = task.split(" ");
  switch (verb) {
    case "block":
      return block();
    case "crash":
      process.stderr.write("dsh: out of memory\n");
      return exit(19);
    case "fail":
      return finish("", { kind: "error", error: failures[detail] });
    case "stop":
      return finish("", { kind: detail });
    case "error":
      emit("error", { message: "the session store is read-only" });
      return exit(1);
    case "typed-error":
      emit("error", { message: "slow down", code: "RATE_LIMIT", status: 429 });
      return exit(1);
    case "coded-error":
      emit("error", { message: "unavailable", code: "HTTP_503" });
      return exit(1);
    case "leaky-error":
      emit("error", { message: LEAK });
      return exit(1);
    case "leaky-crash":
      process.stderr.write(`${LEAK}\n`);
      return exit(19);
    case "long-crash":
      // The kept tail of stderr starts in the middle of this value.
      process.stderr.write(`Authorization: Bearer ${"tail-cut-9 ".repeat(1_000)}`);
      return exit(19);
    case "garbage":
      process.stdout.write("not json\n");
      await sleep(60_000);
      return exit(0);
    case "long":
      emit("text", { text: long.slice(0, 8_192), truncated: true });
      return finish(long);
    case "cut":
      emit("text", { text: long.slice(0, 8_192), truncated: true });
      emit("text", { text: "a later message" });
      return finish("a later message");
    case "silent":
      return finish("only in final");
    case "tools":
      call("t1", "bash", { command: "npm test" }, "ok\n[exit code: 0]");
      call("t2", "bash", { command: "npm test" }, "boom\n[exit code: 3]");
      call("t3", "bash", { command: "rg needle src" }, "[exit code: 1]");
      call("t4", "read_file", { file_path: "/work/a.ts" }, "contents mention [exit code: 3]");
      call("t5", "write_file", { file_path: "/work/b.ts" }, "denied", "error");
      emit("tool_result", { callId: "unknown", status: "completed", result: "" });
      return finish("done");
    default:
      emit("thinking", { text: "private reasoning" });
      emit("text", { text: `reply to: ${task}` });
      writeFileSync(join(jobDir, "result.md"), `DeepSeek report: ${task}\n`);
      return finish(`reply to: ${task}`);
  }
}

if (args.includes("--help")) await help();
const { resume, overlay } = launch();
assert.ok(!existsSync(lock), "another dsh process still holds the session");
writeFileSync(lock, String(process.pid));
let task = "";
for await (const chunk of process.stdin.setEncoding("utf8")) task += chunk;
appendFileSync(join(state, "launches.jsonl"), `${JSON.stringify({ args, task, resume, overlay, env })}\n`);
if (scenario === "no-session") await sleep(60_000);
if (task === "lost") {
  emit("error", { message: `session "${resume}" does not exist; omit --session-id to start a new one` });
  await exit(1);
}
emit("session", { sessionId: SESSION, resumed: resume !== undefined });
emit("status", { status: "turn_start" });
await turn(task);
