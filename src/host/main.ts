import { readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute } from "node:path";
import { isClaudeCredentialVariable } from "../providers/claude-auth.ts";
import { providers } from "../providers/index.ts";
import { fakeProvider } from "./fake.ts";
import { runHost } from "./host.ts";
import { validateState } from "./hoststate.ts";
import { HostSpec } from "../protocol/host.ts";
import { BACKOFF_SCHEDULE_MS } from "./retry.ts";
import { safeText } from "./render.ts";
import type { SessionHooks } from "../protocol/session.ts";

async function main(args: string[]): Promise<void> {
  if (args.length === 1 && args[0] === "--version") {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
    console.log(pkg.version);
    return;
  }
  const [specFlag, file, fakeFlag, fakeArg] = args;
  if (specFlag !== "--spec" || !file || !isAbsolute(file)
    || (args.length !== 2 && (args.length !== 4 || fakeFlag !== "--fake" || !fakeArg))) {
    throw new Error("usage: rex-pack host --spec <absolute path>");
  }
  const spec = HostSpec.parse(JSON.parse(readFileSync(file, "utf8")));
  if (!spec.trust.folder || !spec.trust.hooks) throw new Error(spec.trust.reason || "worker trust has not been resolved");
  // Resolve the fake script before scrubbing the environment.
  const fakeFile = fakeArg ?? process.env.REX_PACK_FAKE_PROVIDER;
  const fake = fakeFile ? realpathSync(fakeFile) : undefined;
  // Codex workspace-write also grants temporary roots by default.
  validateState(spec, !fake && spec.provider === "codex" ? ["/tmp", tmpdir()] : []);
  const fakeTimeout = fake && process.env.REX_PACK_FAKE_OPEN_TIMEOUT_MS
    ? Number(process.env.REX_PACK_FAKE_OPEN_TIMEOUT_MS)
    : undefined;
  if (fakeTimeout !== undefined && (!Number.isSafeInteger(fakeTimeout) || fakeTimeout <= 0)) {
    throw new Error("invalid fake open timeout");
  }
  const fakeSteerDeadline = fake && process.env.REX_PACK_FAKE_STEER_DEADLINE_MS
    ? Number(process.env.REX_PACK_FAKE_STEER_DEADLINE_MS)
    : undefined;
  if (fakeSteerDeadline !== undefined && (!Number.isSafeInteger(fakeSteerDeadline) || fakeSteerDeadline <= 0)) {
    throw new Error("invalid fake steer deadline");
  }
  const crashBeforeDispatch = fake !== undefined && process.env.REX_PACK_FAKE_CRASH_BEFORE_DISPATCH === "1";
  // Fast backoff for tests: one delay per attempt ("10,20,40"), or one delay for every attempt ("10").
  const fakeBackoff = fake && process.env.REX_PACK_FAKE_BACKOFF_MS
    ? process.env.REX_PACK_FAKE_BACKOFF_MS.split(",").map((part) => Number(part.trim()))
    : undefined;
  if (fakeBackoff !== undefined && (fakeBackoff.length === 0 || !fakeBackoff.every((ms) => Number.isSafeInteger(ms) && ms >= 0))) {
    throw new Error("invalid fake backoff schedule");
  }
  const backoffScheduleMs = fakeBackoff?.length === 1 ? BACKOFF_SCHEDULE_MS.map(() => fakeBackoff[0]!) : fakeBackoff;
  const fakeBackoffBudget = fake && process.env.REX_PACK_FAKE_BACKOFF_BUDGET_MS
    ? Number(process.env.REX_PACK_FAKE_BACKOFF_BUDGET_MS)
    : undefined;
  if (fakeBackoffBudget !== undefined && (!Number.isSafeInteger(fakeBackoffBudget) || fakeBackoffBudget <= 0)) {
    throw new Error("invalid fake backoff budget");
  }
  const fakeQuietProbe = fake && process.env.REX_PACK_FAKE_QUIET_PROBE_MS
    ? Number(process.env.REX_PACK_FAKE_QUIET_PROBE_MS)
    : undefined;
  if (fakeQuietProbe !== undefined && (!Number.isSafeInteger(fakeQuietProbe) || fakeQuietProbe <= 0)) {
    throw new Error("invalid fake quiet probe threshold");
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("REX_PACK_") || (spec.provider === "claude" && isClaudeCredentialVariable(key))) {
      delete process.env[key];
    }
  }
  const provider = providers[spec.provider];
  const { configVariable } = provider;
  if (configVariable) {
    if (spec.configDirEnv === null) delete process.env[configVariable];
    else process.env[configVariable] = spec.configDirEnv;
  }
  if (!fake) spec.cliDecisions &&= provider.cliDecisions;
  const factory = fake ? (launchSpec: HostSpec, hooks: SessionHooks) =>
    fakeProvider(fake, launchSpec, hooks) : provider.create;
  await runHost(spec, factory, {
    ...(fakeTimeout === undefined ? {} : { openTimeoutMs: fakeTimeout }),
    ...(fakeSteerDeadline === undefined ? {} : { steerDeadlineMs: fakeSteerDeadline }),
    ...(crashBeforeDispatch ? { crashBeforeDispatch } : {}),
    ...(backoffScheduleMs === undefined ? {} : { backoffScheduleMs }),
    ...(fakeBackoffBudget === undefined ? {} : { backoffBudgetMs: fakeBackoffBudget }),
    ...(fakeQuietProbe === undefined ? {} : { quietProbeMs: fakeQuietProbe }),
  });
}

void main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(safeText(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
