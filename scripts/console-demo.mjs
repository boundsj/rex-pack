// Offline demo. Real rex-pack jobs talk to a scripted local app-server in isolated folders.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const exec = promisify(execFile);
const jobs = [
  ["Package smoke", ["Waiting for permission to run the package check."]],
  [
    "Transport audit",
    [
      "Tracing the launch path",
      "Reviewing detached worker liveness",
      "Checking the restart path",
      "Comparing host epochs",
    ],
  ],
  ["Layout tests", ["Checking a narrow pane", "Testing keyboard navigation", "Checking the selection after resize"]],
  ["Docs pass", ["Reviewing the CLI examples"]],
  ["Task labels", ["Choosing a label for the empty task list"]],
];

async function provider() {
  const fixtures = JSON.parse(readFileSync(join(root, "test/fixtures/codex/session.json"), "utf8"));
  const write = (msg) => console.log(JSON.stringify(msg));
  const notify = (method, params) => write({ method, params });
  let finish;
  let number = 0;
  let index;
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id, params, result } = JSON.parse(line);
    const reply = (result) => write({ id, result });
    if (!method && id === 24) {
      finish?.(`Empty list label: ${result.answers?.label?.answers?.[0] ?? "declined"}`);
      continue;
    }
    if (!method && id === 21) {
      finish?.(`Demo response received: ${result.decision}`);
      continue;
    }
    if (method === "initialized") continue;
    if (method === "thread/start") {
      reply({
        ...fixtures[method],
        model: "demo-codex",
        cwd: process.cwd(),
        approvalsReviewer: params.approvalsReviewer,
      });
      continue;
    }
    if (method !== "turn/start") {
      if (id !== undefined) reply(fixtures[method] ?? {});
      continue;
    }
    const turnId = `demo-${++number}`;
    const context = { turnId, threadId: "fixture-thread" };
    const text = params.input[0].text;
    index ??= Math.max(
      0,
      jobs.findIndex(([label]) => text.includes(`Demo task ${label}`)),
    );
    const [name, steps] = jobs[index];
    const output = join(params.sandboxPolicy.writableRoots[0], "result.md");
    reply({ turn: { id: turnId, status: "inProgress", error: null } });
    finish = (summary) => {
      writeFileSync(output, `# ${name}\n\n${summary}\n\nOffline demonstration. No commands were executed.\n`);
      notify("turn/completed", { threadId: context.threadId, turn: { id: turnId, status: "completed", error: null } });
    };
    const message = (text, i) =>
      notify("item/completed", { ...context, item: { type: "agentMessage", id: `step-${i}`, text } });
    if (number > 1 && !text.includes("Demo task ")) {
      finish("Follow-up received. This offline worker only simulates replies.");
    } else if (index === 4) {
      message(steps[0], 0);
      write({
        id: 24,
        method: "item/tool/requestUserInput",
        params: {
          ...context,
          itemId: "question",
          isBlocking: true,
          questions: [
            {
              id: "label",
              header: "Empty list",
              question: "What should we show when all tasks are done?",
              isSecret: false,
              options: null,
            },
          ],
        },
      });
    } else if (!index) {
      message(steps[0], 0);
      write({
        id: 21,
        method: "item/commandExecution/requestApproval",
        params: {
          ...context,
          itemId: "preview",
          kind: "command",
          command: "npm run test:pack",
          cwd: process.cwd(),
          reason: "Demo only. No command will execute.",
          availableDecisions: ["accept", "decline", "cancel"],
        },
      });
    } else {
      for (const [i, step] of steps.entries()) {
        message(step, i);
        await sleep(index === 3 ? 2000 : 10000);
      }
      finish(`${steps.join(". ")}.`);
    }
  }
}

async function demo() {
  const parent = process.argv[2] ?? process.env.REX_BLOCK;
  if (!parent?.startsWith("block:")) throw Error("Run in a Rex terminal or pass a parent block ID.");
  const cli = join(root, "dist/cli.js");
  const { inspectBlock } = await import("../dist/rex.js");
  const home = await inspectBlock(parent);
  if (home.status !== "open" || !home.sessionId || !home.windowId) throw Error("A placed Rex parent is required.");
  const target = ["--session", home.sessionId, "--block", parent];
  const folder = join(root, ".agent-artifacts", "console-demo");
  mkdirSync(folder, { recursive: true });
  const run = mkdtempSync(join(folder, "run-"));
  const work = join(run, "work");
  mkdirSync(work);
  const executable = join(run, "offline-provider");
  const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
  writeFileSync(
    executable,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fileURLToPath(import.meta.url))} app-server\n`,
    { mode: 0o700 },
  );
  const env = {
    ...process.env,
    REX_PACK_STATE_DIR: join(run, "state"),
    REX_PACK_CONFIG: join(run, "config.json"),
  };
  writeFileSync(
    env.REX_PACK_CONFIG,
    JSON.stringify({
      layout: "consolidated",
      workers: { codex: { command: executable, approvals: "ask", archiveThreads: false } },
    }),
  );
  const call = async (...args) =>
    JSON.parse(
      (
        await exec(process.execPath, [cli, ...args], { env, cwd: work }).catch((error) => {
          if (error.stdout && args[0] === "launch") return error;
          throw error;
        })
      ).stdout,
    );
  const workers = [];
  let viewer;
  let stop;
  const stopped = new Promise((resolve) => {
    stop = resolve;
  });
  for (const sig of ["SIGINT", "SIGHUP", "SIGTERM"]) process.on(sig, stop);
  console.log(`Offline console demo · ${run}`);
  try {
    const launch = async ([name]) => {
      const job = await call("launch", ...target, "--trust", "-w", "codex", "-l", name, "-t", `Demo task ${name}`);
      workers.push(job);
      console.log(name, job.status, job.detail ?? "");
      if (!job.block_id || job.status === "error") throw Error(job.detail ?? job.status);
    };
    await launch(jobs[0]);
    const rest = await Promise.allSettled(jobs.slice(1).map(launch));
    const failed = rest.find((out) => out.status === "rejected");
    if (failed) throw failed.reason;
    viewer = (await call("console", ...target)).block_id;
    console.log(
      "Select the console. Enter opens a worker and its response field. Esc goes back.\nHere, type o then Enter to reopen or press Enter to end the demo.",
    );
    const input = createInterface({ input: process.stdin });
    input.on("line", async (text) => {
      if (text === "o") {
        try {
          viewer = (await call("console", ...target)).block_id;
        } catch (error) {
          console.error(error.message);
        }
      } else stop();
    });
    input.on("close", stop);
    await stopped;
    input.close();
  } finally {
    const outcomes = await Promise.allSettled(workers.map((job) => call("cleanup", "--force", job.id)));
    for (const out of outcomes) if (out.status === "rejected") console.error(out.reason.message);
    if (viewer) await exec("rex", ["block", "close", "-s", home.sessionId, viewer]).catch(() => undefined);
    console.log("Demo finished.");
  }
}
if (process.argv[2] === "app-server") await provider();
else await demo();
