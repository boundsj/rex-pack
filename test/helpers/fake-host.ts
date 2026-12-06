// Test-only host entrypoint: the real host loop (src/host/host.ts) driven by the scripted fake provider.
// Usage: node --experimental-strip-types test/helpers/fake-host.ts --spec <abs path> [--fake <script.json>]
// The script may also come from REX_PACK_FAKE_PROVIDER. Timing knobs come from REX_PACK_FAKE_* variables.
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runHost } from "../../src/host/host.ts";
import { BACKOFF_SCHEDULE_MS } from "../../src/host/retry.ts";
import { dispatchLockDirectory, validateState } from "../../src/host/state.ts";
import { HostSpec } from "../../src/protocol/host.ts";
import { takeLockSync } from "../../src/sys/locks.ts";
import { fakeProvider } from "./fake-provider.ts";

/** This file's absolute path, for HostTransport's `hostEntrypoint` option. */
export const FAKE_HOST = fileURLToPath(import.meta.url);

/**
 * Rewrite a host command line (as HostTransport builds it for Rex) to run this fake host instead of
 * src/host/main.ts or dist/host/main.js, optionally naming the fake script.
 */
export function fakeHostArgs(args: readonly string[], script?: string): string[] {
  const entry = args.findIndex((arg) => /[/\\]host[/\\](main\.(js|ts)|fake-host\.ts)$/.test(arg));
  if (entry < 0) return [...args];
  const rest = args.slice(entry + 1);
  return ["--experimental-strip-types", "--no-warnings", FAKE_HOST, ...rest, ...(script ? ["--fake", script] : [])];
}

function positiveEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`invalid ${name}`);
  return value;
}

function backoffSchedule(): readonly number[] | undefined {
  const raw = process.env.REX_PACK_FAKE_BACKOFF_MS;
  if (!raw) return undefined;
  const delays = raw.split(",").map((part) => Number(part.trim()));
  if (!delays.every((ms) => Number.isSafeInteger(ms) && ms >= 0)) throw new Error("invalid fake backoff schedule");
  return delays.length === 1 ? BACKOFF_SCHEDULE_MS.map(() => delays[0]!) : delays;
}

/**
 * Hold the job's dispatch lock from this process and SIGKILL it once a turn is accepted: the host
 * dies after acceptance and before it can log turn.dispatching, with no hook in the host itself.
 */
function crashBeforeDispatch(spec: HostSpec): void {
  takeLockSync(dispatchLockDirectory(spec.stateDir, spec.jobId));
  const log = join(spec.hostDir, "events.jsonl");
  const timer = setInterval(() => {
    let text = "";
    try {
      text = readFileSync(log, "utf8");
    } catch {
      return;
    }
    if (text.includes('"type":"turn.accepted"')) process.kill(process.pid, "SIGKILL");
  }, 2);
  timer.unref();
}

async function main(args: string[]): Promise<void> {
  const [specFlag, file, fakeFlag, fakeArg] = args;
  const extra = args.length === 4 && fakeFlag === "--fake" && fakeArg;
  if (specFlag !== "--spec" || !file || !isAbsolute(file) || (args.length !== 2 && !extra)) {
    throw new Error("usage: fake-host --spec <absolute path> [--fake <script>]");
  }
  const scriptFile = fakeArg ?? process.env.REX_PACK_FAKE_PROVIDER;
  if (!scriptFile) throw new Error("fake-host needs --fake <script> or REX_PACK_FAKE_PROVIDER");
  const script = realpathSync(scriptFile);
  const spec = HostSpec.parse(JSON.parse(readFileSync(file, "utf8")));
  if (!spec.trust.folder || !spec.trust.hooks)
    throw new Error(spec.trust.reason || "worker trust has not been resolved");
  validateState(spec);
  const openTimeoutMs = positiveEnv("REX_PACK_FAKE_OPEN_TIMEOUT_MS");
  const steerDeadlineMs = positiveEnv("REX_PACK_FAKE_STEER_DEADLINE_MS");
  const backoffBudgetMs = positiveEnv("REX_PACK_FAKE_BACKOFF_BUDGET_MS");
  const quietProbeMs = positiveEnv("REX_PACK_FAKE_QUIET_PROBE_MS");
  const backoffScheduleMs = backoffSchedule();
  const crash = process.env.REX_PACK_FAKE_CRASH_BEFORE_DISPATCH === "1";
  for (const key of Object.keys(process.env)) if (key.startsWith("REX_PACK_")) delete process.env[key];
  if (crash) crashBeforeDispatch(spec);
  await runHost(spec, (launchSpec, hooks) => fakeProvider(script, launchSpec, hooks), {
    ...(openTimeoutMs === undefined ? {} : { openTimeoutMs }),
    ...(steerDeadlineMs === undefined ? {} : { steerDeadlineMs }),
    ...(backoffScheduleMs === undefined ? {} : { backoffScheduleMs }),
    ...(backoffBudgetMs === undefined ? {} : { backoffBudgetMs }),
    ...(quietProbeMs === undefined ? {} : { quietProbeMs }),
  });
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
