import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { Model } from "../protocol/rexling-v1.ts";
import { checkClaudeAccount } from "../providers/claude-auth.ts";
import { loadClaudeSdk } from "../providers/claude-sdk.ts";
import { rexlingPaths } from "../sys/rexling-paths.ts";
import { devAgySmoke, type ProbeEvidence, probeAgyChat, probeDevAgy } from "./dev-agy-smoke.ts";
import { devClaudeSmoke, devSmokeEnv } from "./dev-claude-smoke.ts";
import { devPiSmoke, devPiSmokeEnv } from "./dev-pi-smoke.ts";
import { type ReaderProvider, readerCommand } from "./launcher.ts";
import { productionProvidersEnabled } from "./prod-providers.ts";

export type Evidence = ProbeEvidence;

export const isolatedEnv = (home: string) => ({ HOME: home, PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null" });

const UNSUPPORTED_FLAG = /flags provided but not defined|unknown flag|unknown command/i;
const CREDENTIAL_ERROR =
  /keyring|keychain|\/usr\/bin\/security|operation not permitted|permission denied|fork\/exec|failed to load/i;
const CLEAN_SIGNED_OUT = /^(?:error:\s*)?not signed in(?:;\s*run\s+agy\s+login\s+to\s+sign\s+in)?\.?$/i;

const FakeAgyStatus = z.strictObject({
  readerTestApprovalVerified: z.literal(true),
  models: z.array(Model).optional(),
});

async function probeAgy(command: string, home: string, signal: AbortSignal): Promise<Evidence> {
  const clean = isolatedEnv(home);
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [command, "login", "--status"], {
      cwd: home,
      env: clean,
      signal,
      maxBuffer: 256 * 1024,
      timeout: 4000,
    });
    // SAFETY: real agy 1.6.4 cannot guarantee pre-execution approval under local/managed overrides.
    // Only the pinned fake helper's explicit test marker enables ready:true in isolated tests.
    let parsed: z.infer<typeof FakeAgyStatus> | null = null;
    try {
      parsed = FakeAgyStatus.safeParse(JSON.parse(stdout)).data ?? null;
    } catch {
      parsed = null;
    }
    if (parsed) {
      return {
        installed: true,
        sdk: "not_required",
        signIn: "signed_in",
        ...(parsed.models ? { models: parsed.models } : {}),
      };
    }
    return { installed: true, sdk: "not_required", signIn: "signed_in", reason: "approval_unverified" };
  } catch (error) {
    const failed = error as { code?: number | string; stdout?: string; stderr?: string };
    const output = `${failed.stdout ?? ""}\n${failed.stderr ?? ""}`.trim();
    if (UNSUPPORTED_FLAG.test(output)) {
      return { installed: true, sdk: "not_required", signIn: "unverified", reason: "discovery_unsupported" };
    }
    if (CREDENTIAL_ERROR.test(output)) {
      return { installed: true, sdk: "not_required", signIn: "unverified" };
    }
    if (failed.code === 1 && CLEAN_SIGNED_OUT.test(output)) {
      return { installed: true, sdk: "not_required", signIn: "signed_out" };
    }
    return { installed: null, sdk: "not_required", signIn: "unverified" };
  }
}

const PI_VERSION_LINE = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PI_REQUIRED_FLAGS = [
  "--no-tools",
  "--exclude-tools",
  "--no-mcp",
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
  "--no-approve",
  "--no-session",
] as const;
const PI_NO_MODELS = /no models available|configure a provider|not signed in/i;

function piVersionSupported(stdout: string): boolean {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const match = lines.length === 1 ? PI_VERSION_LINE.exec(lines[0]!) : null;
  if (!match) return false;
  const [major, minor, prerelease] = [Number(match[1]), Number(match[2]), match[4] ?? ""];
  if (major !== 1) return major > 1;
  if (minor !== 1) return minor > 1;
  return prerelease.length === 0;
}

async function probePi(command: string, home: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<Evidence> {
  const smoke = devPiSmoke(home, env);
  const prod = !smoke && productionProvidersEnabled(home, env);
  const runtimeDir = prod ? rexlingPaths({ ...env, HOME: home }).runtime : home;
  const probeEnv = smoke
    ? { ...devPiSmokeEnv(smoke.realHome, home), PI_OFFLINE: "1" }
    : prod
      ? { ...devPiSmokeEnv(home, runtimeDir), PI_OFFLINE: "1" }
      : { ...isolatedEnv(home), PI_OFFLINE: "1" };
  const probeCwd = smoke ? smoke.project : home;
  const direct = Boolean(smoke || prod);
  const bin = direct ? command : process.execPath;
  const prefix = direct ? [] : [command];
  const exec = (args: string[]) =>
    promisify(execFile)(bin, [...prefix, ...args], {
      cwd: probeCwd,
      env: probeEnv,
      signal,
      maxBuffer: 256 * 1024,
      timeout: 4000,
    });
  try {
    const version = await exec(["--version"]);
    if (!piVersionSupported(version.stdout)) {
      return { installed: true, sdk: "not_required", signIn: "unverified", reason: "discovery_unsupported" };
    }
    const help = await exec(["--help"]);
    if (!PI_REQUIRED_FLAGS.every((flag) => help.stdout.includes(flag))) {
      return { installed: true, sdk: "not_required", signIn: "unverified", reason: "discovery_unsupported" };
    }
    const listed = await exec(["--offline", "--no-extensions", "--no-mcp", "--no-approve", "--list-models"]);
    const rows = listed.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !/^provider\s+model/i.test(line) && !/^-+$/.test(line));
    if (rows.length === 0 || PI_NO_MODELS.test(listed.stdout)) {
      return { installed: true, sdk: "not_required", signIn: "signed_out" };
    }
    return { installed: true, sdk: "not_required", signIn: "signed_in" };
  } catch (error) {
    const failed = error as { code?: number | string; stdout?: string; stderr?: string };
    const output = `${failed.stdout ?? ""}\n${failed.stderr ?? ""}`.trim();
    if (UNSUPPORTED_FLAG.test(output)) {
      return { installed: true, sdk: "not_required", signIn: "unverified", reason: "discovery_unsupported" };
    }
    if (CREDENTIAL_ERROR.test(output)) {
      return { installed: true, sdk: "not_required", signIn: "unverified" };
    }
    if (failed.code === 1 && PI_NO_MODELS.test(output)) {
      return { installed: true, sdk: "not_required", signIn: "signed_out" };
    }
    return { installed: null, sdk: "not_required", signIn: "unverified" };
  }
}

export async function probeProvider(
  home: string,
  env: NodeJS.ProcessEnv,
  provider: ReaderProvider,
  signal: AbortSignal,
): Promise<Evidence> {
  const prod = productionProvidersEnabled(home, env);
  const command = readerCommand(home, env, provider);
  if (!command) {
    if (prod)
      return { installed: false, sdk: provider === "claude" ? "unverified" : "not_required", signIn: "unverified" };
    throw new Error("No provider configured.");
  }
  const clean = isolatedEnv(home);
  if (provider === "agy") {
    if (devAgySmoke(home, env)) return probeDevAgy(home, env, signal);
    if (prod) {
      const runtime = rexlingPaths({ ...env, HOME: home }).runtime;
      mkdirSync(runtime, { recursive: true, mode: 0o700 });
      const probeDir = mkdtempSync(join(runtime, "agy-probe-"));
      try {
        return await probeAgyChat({ command, project: probeDir, realHome: home }, signal);
      } finally {
        rmSync(probeDir, { recursive: true, force: true });
      }
    }
    return probeAgy(command, home, signal);
  }
  if (provider === "pi") return probePi(command, home, env, signal);
  const sdk = await loadClaudeSdk();
  if (!sdk) return { installed: true, sdk: "missing", signIn: "unverified" };
  signal.throwIfAborted();
  const smoke = devClaudeSmoke(home, env);
  const direct = Boolean(smoke || prod);
  const runtimeDir = prod ? rexlingPaths({ ...env, HOME: home }).runtime : home;
  const probeEnv = smoke
    ? devSmokeEnv(smoke.realHome, home)
    : prod
      ? { ...devSmokeEnv(home, runtimeDir), CLAUDE_CODE_SAFE_MODE: "1" }
      : clean;
  const probeCwd = smoke ? smoke.project : home;
  const end = Promise.withResolvers<IteratorResult<SDKUserMessage>>();
  const prompt = { [Symbol.asyncIterator]: () => ({ next: () => end.promise }) };
  const abortController = new AbortController();
  const stop = () => abortController.abort();
  signal.addEventListener("abort", stop, { once: true });
  const query = sdk.query({
    prompt,
    options: {
      cwd: probeCwd,
      pathToClaudeCodeExecutable: command,
      env: probeEnv,
      abortController,
      persistSession: false,
      settingSources: [],
      skills: [],
      strictMcpConfig: true,
      mcpServers: {},
      ...(direct ? { tools: [] } : {}),
      spawnClaudeCodeProcess: ({ args }) =>
        spawn(direct ? command : process.execPath, args, {
          cwd: probeCwd,
          env: probeEnv,
          stdio: ["pipe", "pipe", "ignore"],
        }),
    },
  });
  try {
    void (async () => {
      for await (const frame of query) void frame;
    })().catch(() => undefined);
    const account = await query.accountInfo();
    const models = (await query.supportedModels()).map((m) =>
      Model.parse({
        id: m.value,
        label: m.displayName,
        isDefault: false,
        efforts: m.supportedEffortLevels ?? [],
        speeds: m.supportsFastMode ? ["fast"] : [],
      }),
    );
    return { installed: true, sdk: "ready", signIn: checkClaudeAccount(account) ? "unverified" : "signed_in", models };
  } finally {
    signal.removeEventListener("abort", stop);
    end.resolve({ done: true, value: undefined });
    query.close();
  }
}
