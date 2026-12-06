// `rex-pack update`: plan, confirm, run, and report. Works with or without REX_BLOCK.
import { parseArgs } from "node:util";
import type { Config, loadConfig } from "../config.ts";
import { durationMs } from "../ops.ts";
import { redactSecrets } from "../secrets.ts";
import {
  createLiveDisplay,
  DEFAULT_TARGET_TIMEOUT_MS,
  type ExecutedUpdateReport,
  executeUpdates,
  type LiveDisplay,
  type LiveDisplayStream,
  parseHostsFilter,
  parseOnlyFilter,
  planUpdates,
  type RexRestartConfirmRequest,
  renderPlan,
  resolveConfiguredTargets,
  resolveRenderOptions,
  toPublicUpdatePlan,
  toPublicUpdateReport,
  UpdateError,
  type UpdatePlan,
} from "./index.ts";
import { planOrReportFailed } from "./runner.ts";
import { redactHostText } from "./types.ts";

export interface PromptOptions {
  /** Plain output mode (--no-color, --ascii, NO_COLOR, TERM=dumb, or a pipe): no cursor control. */
  plain: boolean;
  /** Ctrl-C at the prompt: cancel the whole run (exit 130), never "declined". */
  onInterrupt: () => void;
}

/** Injectable pieces of `rex-pack update`, for tests. */
export interface UpdateCliDeps {
  planUpdates?: typeof planUpdates;
  executeUpdates?: typeof executeUpdates;
  /** Ask one question; `onInterrupt` must be called for Ctrl-C, `plain` means line I/O with no escapes. */
  prompt?: (question: string, signal: AbortSignal, opts?: PromptOptions) => Promise<string>;
  stdinIsTTY?: boolean;
  now?: () => number;
}

export interface UpdateIo {
  stdout: LiveDisplayStream;
  stderr: { write(chunk: string): unknown };
  readConfig: typeof loadConfig;
  env?: NodeJS.ProcessEnv | undefined;
  update?: UpdateCliDeps | undefined;
}

const MIN_UPDATE_TIMEOUT_MS = 5_000;
const MAX_UPDATE_TIMEOUT_MS = 30 * 60_000;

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

interface Parsed {
  values: Values;
  config: Config;
  timeoutMs: number;
  dryRun: boolean;
  yes: boolean;
  force: boolean;
  forceRexRestart: boolean;
}

async function defaultPrompt(question: string, signal: AbortSignal, opts?: PromptOptions): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  // In plain mode readline must not drive the terminal; Ctrl-C then arrives as a process SIGINT.
  const plain = opts?.plain ?? false;
  const terminal = !plain && Boolean(process.stdin.isTTY);
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal });
  rl.on("SIGINT", () => opts?.onInterrupt());
  try {
    return await rl.question(question, { signal });
  } finally {
    rl.close();
  }
}

/** Terminal-safe, credential-free text for errors and prompts. Endpoint-shaped words lose credentials and queries. */
function safeText(text: string): string {
  const words = text.replace(/[^\s"'`]+/g, (word) =>
    /:\/\/|^[^\s/@]+@[^\s/@]|[?#][^\s?#]/.test(word) ? redactHostText(word) : word,
  );
  return redactSecrets(words).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "?");
}

function parseTimeout(raw: string | undefined): number | null {
  if (raw === undefined) return DEFAULT_TARGET_TIMEOUT_MS;
  let ms: number;
  try {
    ms = durationMs(raw);
  } catch {
    ms = Number.NaN;
  }
  return Number.isFinite(ms) && ms >= MIN_UPDATE_TIMEOUT_MS && ms <= MAX_UPDATE_TIMEOUT_MS ? ms : null;
}

function parseUpdate(args: string[], io: UpdateIo, fail: (message: string, code?: number) => number): Parsed | number {
  let values: Values;
  try {
    ({ values } = parseArgs({ args, allowPositionals: false, strict: true, options: OPTIONS }));
  } catch (error) {
    return fail(error instanceof Error ? error.message : "invalid arguments");
  }
  const dryRun = values["dry-run"] === true;
  const yes = values.yes === true;
  const forceRexRestart = values["force-rex-restart"] === true;
  if (values.local && values.hosts !== undefined) return fail("--local and --hosts can't be used together");
  if (forceRexRestart && !yes) return fail("--force-rex-restart requires --yes");
  if (values.json === true && !yes && !dryRun) return fail("--json requires --yes or --dry-run");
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
    if (values.only !== undefined) {
      if (values.only.every((v) => v.trim() === "")) throw new UpdateError("--only needs at least one target name", 2);
      parseOnlyFilter(values.only, resolveConfiguredTargets(config));
    }
  } catch (error) {
    if (error instanceof UpdateError) return fail(error.message, error.exitCode);
    throw error;
  }
  const stdinIsTTY = io.update?.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  if (!stdinIsTTY && !yes && !dryRun) return fail("non-interactive mode requires --yes or --dry-run");
  return { values, config, timeoutMs, dryRun, yes, force: values.force === true, forceRexRestart };
}

interface Run {
  p: Parsed;
  io: UpdateIo;
  controller: AbortController;
  abortCode: () => number;
  planOpts: Parameters<typeof planUpdates>[0];
  setDisplay: (display: LiveDisplay) => void;
}

async function runJson({ p, io, controller, abortCode, planOpts }: Run): Promise<number> {
  const u = io.update ?? {};
  const plan = await (u.planUpdates ?? planUpdates)(planOpts, { config: p.config });
  if (controller.signal.aborted) return abortCode();
  if (p.dryRun) {
    io.stdout.write(`${JSON.stringify(toPublicUpdatePlan(plan), null, 2)}\n`);
    return planOrReportFailed(plan) ? 1 : 0;
  }
  const execOpts = { yes: true, ...(p.force ? { force: true } : {}), forceRexRestart: p.forceRexRestart };
  const report = await (u.executeUpdates ?? executeUpdates)(
    plan,
    { ...execOpts, timeoutMs: p.timeoutMs, signal: controller.signal },
    { config: p.config },
  );
  io.stdout.write(`${JSON.stringify(toPublicUpdateReport(report), null, 2)}\n`);
  return report.exitCode;
}

async function runLive({ p, io, controller, abortCode, planOpts, setDisplay }: Run): Promise<number> {
  const u = io.update ?? {};
  const { stdout } = io;
  const env = io.env ?? process.env;
  const renderOpts = resolveRenderOptions({ noColor: p.values["no-color"], ascii: p.values.ascii, stdout, env });
  const live = createLiveDisplay(stdout, renderOpts, u.now ? { now: u.now } : {});
  setDisplay(live);
  const plan: UpdatePlan = await (u.planUpdates ?? planUpdates)(
    { ...planOpts, onEvent: (e) => live.onEvent(e) },
    { config: p.config },
  );
  if (controller.signal.aborted) return abortCode();
  live.pause();
  if (p.dryRun) {
    live.stop();
    stdout.write(`${renderPlan(plan, { ...renderOpts, showCommands: true })}\n`);
    return planOrReportFailed(plan) ? 1 : 0;
  }
  live.print(`${renderPlan(plan, renderOpts)}\n\n`);
  const prompt = u.prompt ?? defaultPrompt;
  const promptOpts: PromptOptions = {
    plain: !renderOpts.color || !renderOpts.utf8,
    onInterrupt: () => controller.abort("SIGINT"),
  };
  const ask = async (question: string): Promise<boolean> => {
    try {
      return /^y(es)?$/i.test((await prompt(question, controller.signal, promptOpts)).trim());
    } catch {
      return false;
    }
  };
  let declined = false;
  const confirmPlan = async (): Promise<boolean> => {
    const ok = await ask("Proceed with updates? [y/N] ");
    if (ok) live.resume();
    else declined = true;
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
  const execOpts = { yes: p.yes, ...(p.force ? { force: true } : {}), forceRexRestart: p.forceRexRestart };
  const report: ExecutedUpdateReport = await (u.executeUpdates ?? executeUpdates)(
    plan,
    { ...execOpts, timeoutMs: p.timeoutMs, signal: controller.signal, onEvent: (e) => live.onEvent(e) },
    { config: p.config, confirmPlan, confirmRexRestart },
  );
  if (declined) {
    live.stop();
    // Ctrl-C at the prompt cancels the run; it is not a "no".
    if (controller.signal.aborted) return abortCode();
    stdout.write("No changes made.\n");
    return report.exitCode;
  }
  live.finish(report);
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
  const onSigint = () => controller.abort("SIGINT");
  const onSigterm = () => controller.abort("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  const abortCode = (): number => (controller.signal.reason === "SIGTERM" ? 143 : 130);
  const { values } = p;
  const planOpts = {
    ...(values.local ? { localOnly: true } : {}),
    ...(values.hosts !== undefined ? { hosts: values.hosts } : {}),
    ...(values.only !== undefined ? { only: values.only } : {}),
    ...(p.force ? { force: true } : {}),
    timeoutMs: p.timeoutMs,
    dryRun: p.dryRun,
    signal: controller.signal,
  };
  let display: LiveDisplay | null = null;
  const run: Run = { p, io, controller, abortCode, planOpts, setDisplay: (d) => (display = d) };
  try {
    return values.json === true ? await runJson(run) : await runLive(run);
  } catch (error) {
    (display as LiveDisplay | null)?.stop();
    if (controller.signal.aborted) return abortCode();
    if (error instanceof UpdateError) return fail(error.message, error.exitCode);
    return fail(error instanceof Error ? error.message : String(error), 1);
  } finally {
    (display as LiveDisplay | null)?.stop();
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }
}
