// Only the mixed run puts this recorder in front of Rex. Never persist pane text or prompt contents.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { activeArea, pasteAndEnter, screenContent } from "../src/protocol/terminal.ts";

const args = process.argv.slice(2);
const [verb, , , target, method, payload] = args;
const block = verb === "block" ? target : args[2];
const dir = process.env.MATRIX_DIR!;
const trace = join(dir, "delivery");
const typed = existsSync(trace);
const atomic = verb === "block" && method === "input";
const enter = verb === "send-key" && target === "enter" && typed;
const capture =
  process.env.MATRIX_SUBMIT !== "atomic" && verb === "block" && method === "format" && payload === activeArea && typed;
const input = verb === "send" || atomic ? readFileSync(0, "utf8") : undefined;
const record = (event: string) => appendFileSync(trace, `${block} ${event}\n`);

if (input !== undefined) {
  // Reserve the sole prompt before forwarding a possibly ambiguous write.
  writeFileSync(trace, `${block} ${atomic ? "atomic" : "type"}\n`, { flag: "wx" });
  if (atomic !== (process.env.MATRIX_SUBMIT === "atomic")) throw new Error("unexpected submission path");
  const prompt = atomic ? JSON.parse(input).parts[0].paste : input;
  if (!/^Read [^\r\n]+\/brief\.md and do what it says\.$/.test(prompt)) throw new Error("unexpected prompt");
  if (atomic && pasteAndEnter(prompt) !== input) throw new Error("unexpected atomic input");
}
if (enter) {
  const before = readFileSync(trace, "utf8");
  const echo = process.env.MATRIX_CAPTURE === "active" ? `${block} active-echo\n` : "";
  if (before !== `${block} type\n${echo}`) throw new Error("unexpected Enter or missing prompt echo");
  writeFileSync(join(dir, "submitted"), "", { flag: "wx" });
  record("enter");
}

const result = spawnSync(process.env.MATRIX_REX!, args, {
  input,
  stdio: ["pipe", "pipe", "inherit"],
  maxBuffer: 64 << 20,
  timeout: 10000,
  killSignal: "SIGKILL",
});
if (result.status === 0 && capture && !existsSync(join(dir, "submitted"))) {
  const text = screenContent(JSON.parse(result.stdout.toString())).replace(/\s+/g, " ");
  if (text.includes("and do what it says.") || /\[Pasted (Content|text)/.test(text)) record("active-echo");
}
if (result.stdout) process.stdout.write(result.stdout);
process.exitCode = result.status ?? 1;
