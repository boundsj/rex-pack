// `rex-pack update`: plan, confirm, run, and report. Works with or without REX_BLOCK.
import { parseArgs } from "node:util";
import type { Config, loadConfig } from "../config.ts";
import type { ServiceCheck } from "../install.ts";
import { durationMs } from "../ops.ts";
import { redactSecrets } from "../secrets.ts";
import { parseOnlyFilter, resolveConfiguredTargets } from "./adapters.ts";
import { parseHostsFilter } from "./fleet.ts";
import { createLiveDisplay, type LiveDisplay, type LiveDisplayStream } from "./live.ts";
import { renderPlan, resolveRenderOptions } from "./render.ts";
import {
  DEFAULT_TARGET_TIMEOUT_MS,
  executeUpdates,
  planOrReportFailed,
  planUpdates,
  type RexRestartConfirmRequest,
} from "./runner.ts";
import { formatSelf, updateSelf, WARNING } from "./self.ts";
import { redactHostText, replaceUnsafeText, toPublicUpdatePlan, toPublicUpdateReport, UpdateError } from "./types.ts";

interface PromptOptions {
  plain: boolean;
  onInterrupt: () => void;
}
export interface UpdateCliDeps {
  planUpdates?: typeof planUpdates;
  executeUpdates?: typeof executeUpdates;
  prompt?: (question: string, signal: AbortSignal, opts?: PromptOptions) => Promise<string>;
  stdinIsTTY?: boolean;
  now?: () => number;
}
interface UpdateIo {
  service: ServiceCheck;
  stdout: LiveDisplayStream;
  stderr: { write(chunk: string): unknown };
  readConfig: typeof loadConfig;
  env?: NodeJS.ProcessEnv | undefined;
  update?: UpdateCliDeps | undefined;
}

const OPTIONS = {
  local: { type: "boolean" },
  hosts: { type: "string", multiple: true },
  only: { type: "string", multiple: true },
  "dry-run": { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  force: { type: "boolean" },
  "force-rex-restart": { type: "boolean" },
  json: { type: "boolean" },
  "no-color": { type: "boolean" },
  ascii: { type: "boolean" },
  timeout: { type: "string" },
} as const;
type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>["values"];
type Parsed = { values: Values; config: Config; timeoutMs: number; dryRun: boolean; yes: boolean };

async function defaultPrompt(question: string, signal: AbortSignal, opts?: PromptOptions): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  const terminal = !(opts?.plain ?? false) && Boolean(process.stdin.isTTY);
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal });
  rl.on("SIGINT", () => opts?.onInterrupt());
  try {
    return await rl.question(question, { signal });
  } finally {
    rl.close();
  }
}

function safeText(text: string): string {
  const words = text.replace(/[^\s"'`]+/g, (w) =>
    /:\/\/|^[^\s/@]+@[^\s/@]|[?#][^\s?#]/.test(w) ? redactHostText(w) : w,
  );
  return replaceUnsafeText(redactSecrets(words));
}

function parseTimeout(raw: string | undefined): number | null {
  if (raw === undefined) return DEFAULT_TARGET_TIMEOUT_MS;
  let ms = Number.NaN;
  try {
    ms = durationMs(raw);
  } catch {
    ms = Number.NaN;
  }
  return ms >= 5_000 && ms <= 30 * 60_000 ? ms : null;
}

function parseUpdate(args: string[], io: UpdateIo, fail: (message: string, code?: number) => number): Parsed | number {
  let values: Values;
  try {
    ({ values } = parseArgs({ args, allowPositionals: false, strict: true, options: OPTIONS }));
  } catch (error) {
    return fail(error instanceof Error ? error.message : "invalid arguments");
  }
  const [dryRun, yes] = [values["dry-run"] === true, values.yes === true];
  if (values.only?.some((list) => list.split(",").some((name) => name.trim().toLowerCase() === "rex-pack"))) {
    if (
      values.only.length !== 1 ||
      values.only[0]?.trim().toLowerCase() !== "rex-pack" ||
      values.hosts ||
      values.force ||
      values["force-rex-restart"] ||
      values.timeout !== undefined
    )
      return fail("rex-pack updates are local only. Use --only rex-pack alone with --yes or --dry-run.");
    if (!yes && !dryRun) return fail("--only rex-pack requires --yes or --dry-run");
    try {
      io.stderr.write(`${WARNING}\n`);
      const result = updateSelf(io.env ?? process.env, io.service, dryRun);
      io.stdout.write(`${values.json ? JSON.stringify(result, null, 2) : formatSelf(result)}\n`);
      return 0;
    } catch (error) {
      return fail(error instanceof Error ? error.message : "rex-pack update failed", 1);
    }
  }
  if (values.local && values.hosts !== undefined) return fail("--local and --hosts can't be used together");
  if (values["force-rex-restart"] && !yes) return fail("--force-rex-restart requires --yes");
  if (values.json && !yes && !dryRun) return fail("--json requires --yes or --dry-run");
  const timeoutMs = parseTimeout(values.timeout);
  if (timeoutMs === null) return fail("--timeout must be between 5s and 30m");
  let config: Config;
  try {
    config = io.readConfig();
  } catch {
    return fail("invalid rex-pack config");
  }
  try {
    if (values.hosts !== undefined) parseHostsFilter(values.hosts);
    if (values.only?.every((v) => v.trim() === "")) throw new UpdateError("--only needs at least one target name", 2);
    if (values.only !== undefined) parseOnlyFilter(values.only, resolveConfiguredTargets(config));
  } catch (error) {
    if (error instanceof UpdateError) return fail(error.message, error.exitCode);
    throw error;
  }
  const stdinIsTTY = io.update?.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  if (!stdinIsTTY && !yes && !dryRun) return fail("non-interactive mode requires --yes or --dry-run");
  return { values, config, timeoutMs, dryRun, yes };
}

type Run = {
  p: Parsed;
  io: UpdateIo;
  controller: AbortController;
  abortCode: () => number;
  setDisplay: (d: LiveDisplay) => void;
};

function planOptions({ values, timeoutMs, dryRun }: Parsed, signal: AbortSignal): Parameters<typeof planUpdates>[0] {
  const filters = { ...(values.hosts ? { hosts: values.hosts } : {}), ...(values.only ? { only: values.only } : {}) };
  return {
    ...(values.local ? { localOnly: true } : {}),
    ...filters,
    ...(values.force ? { force: true } : {}),
    timeoutMs,
    dryRun,
    signal,
  };
}

function execOptions({ values, timeoutMs, yes }: Parsed, signal: AbortSignal): Parameters<typeof executeUpdates>[1] {
  return {
    yes,
    ...(values.force ? { force: true } : {}),
    forceRexRestart: values["force-rex-restart"] === true,
    timeoutMs,
    signal,
  };
}

async function runJson({ p, io, controller, abortCode }: Run): Promise<number> {
  const plan = await (io.update?.planUpdates ?? planUpdates)(planOptions(p, controller.signal), { config: p.config });
  if (controller.signal.aborted) return abortCode();
  if (p.dryRun) {
    io.stdout.write(`${JSON.stringify(toPublicUpdatePlan(plan), null, 2)}\n`);
    return planOrReportFailed(plan) ? 1 : 0;
  }
  const report = await (io.update?.executeUpdates ?? executeUpdates)(plan, execOptions(p, controller.signal), {
    config: p.config,
  });
  io.stdout.write(`${JSON.stringify(toPublicUpdateReport(report), null, 2)}\n`);
  return report.exitCode;
}

async function runLive({ p, io, controller, abortCode, setDisplay }: Run): Promise<number> {
  const u = io.update ?? {};
  const env = io.env ?? process.env;
  const renderOpts = resolveRenderOptions({
    noColor: p.values["no-color"],
    ascii: p.values.ascii,
    stdout: io.stdout,
    env,
  });
  const live = createLiveDisplay(io.stdout, renderOpts, u.now ? { now: u.now } : {});
  setDisplay(live);
  const onEvent = live.onEvent.bind(live);
  const plan = await (u.planUpdates ?? planUpdates)(
    { ...planOptions(p, controller.signal), onEvent },
    { config: p.config },
  );
  if (controller.signal.aborted) return abortCode();
  live.pause();
  if (p.dryRun) {
    live.stop();
    io.stdout.write(`${renderPlan(plan, { ...renderOpts, showCommands: true })}\n`);
    return planOrReportFailed(plan) ? 1 : 0;
  }
  live.print(`${renderPlan(plan, renderOpts)}\n\n`);
  const promptOpts: PromptOptions = {
    plain: !renderOpts.color || !renderOpts.utf8,
    onInterrupt: () => controller.abort("SIGINT"),
  };
  const ask = (question: string): Promise<boolean> =>
    (u.prompt ?? defaultPrompt)(question, controller.signal, promptOpts).then(
      (a) => /^y(es)?$/i.test(a.trim()),
      () => false,
    );
  let declined = false;
  const confirmPlan = async (): Promise<boolean> => {
    const ok = await ask("Proceed with updates? [y/N] ");
    if (ok) live.resume();
    declined = !ok;
    return ok;
  };
  const confirmRexRestart = async (req: RexRestartConfirmRequest): Promise<boolean> => {
    live.pause();
    const count = req.activeSessions === null || req.sessionStateUnknown ? "unknown" : String(req.activeSessions);
    const host = safeText(redactHostText(req.hostLabel));
    const ok = await ask(`Rex Server on ${host} has ${count} active session(s). Restart Rex Server anyway? [y/N] `);
    live.resume();
    return ok;
  };
  if (p.yes) live.resume();
  const deps = { config: p.config, confirmPlan, confirmRexRestart };
  const report = await (u.executeUpdates ?? executeUpdates)(
    plan,
    { ...execOptions(p, controller.signal), onEvent },
    deps,
  );
  if (!declined) {
    live.finish(report);
    return report.exitCode;
  }
  live.stop();
  if (controller.signal.aborted) return abortCode();
  io.stdout.write("No changes made.\n");
  return report.exitCode;
}

export async function runUpdate(args: string[], io: UpdateIo): Promise<number> {
  const fail = (message: string, code = 2): number => {
    io.stderr.write(`rex-pack: update: ${safeText(message)}\n`);
    return code;
  };
  const p = parseUpdate(args, io, fail);
  if (typeof p === "number") return p;
  const controller = new AbortController();
  const [onSigint, onSigterm] = [() => controller.abort("SIGINT"), () => controller.abort("SIGTERM")];
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  const abortCode = (): number => (controller.signal.reason === "SIGTERM" ? 143 : 130);
  let display: LiveDisplay | null = null;
  const run: Run = { p, io, controller, abortCode, setDisplay: (d) => (display = d) };
  try {
    return p.values.json ? await runJson(run) : await runLive(run);
  } catch (error) {
    if (controller.signal.aborted) return abortCode();
    if (error instanceof UpdateError) return fail(error.message, error.exitCode);
    return fail(error instanceof Error ? error.message : String(error), 1);
  } finally {
    (display as LiveDisplay | null)?.stop();
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }
}
