import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROVIDER_IDS, PROVIDER_LABELS, type ProviderId } from "../protocol/common.ts";
import type { HostSpec } from "../protocol/host.ts";
import type { ProviderSession, SessionHooks } from "../protocol/session.ts";
import { type AcpAgent, AcpSession } from "./acp.ts";
import { ClaudeSession } from "./claude.ts";
import {
  checkClaudeAuthStatus,
  claudeConfigDirEnv,
  claudeEnvironment,
  isClaudeCredentialVariable,
} from "./claude-auth.ts";
import { claudePaneCommand } from "./claude-pane.ts";
import { createCodexSession } from "./codex.ts";
import { DshSession } from "./dsh.ts";
import { MuseSession } from "./muse.ts";
import { PiSession } from "./pi.ts";
import { asRecord, hasAgyProjectConfig } from "./shared.ts";

export type AuthStatus = "signed_in" | "signed_out" | "unverified";
type PaneCommand = { command: string; args: string[] };

export interface ProviderDescriptor {
  label: string;
  /** The variable that moves the CLI's config folder; the host sets or clears it to match the worker. */
  configDirEnv?: string;
  /** Whether the CLI expands a leading `~` in `configDirEnv`. */
  expandConfigDirHome?: boolean;
  /** The CLI's config folder under the home folder. */
  configDirectory: string;
  /** "none" for an agent that never asks whether a folder is trusted, so there is nothing to record. */
  folderTrust: "saved" | "none";
  /** Whether approve, deny and answer may resolve requests over the host socket. */
  cliDecisions: boolean;
  /** Folders the provider's sandbox also grants, so job state must never live there. */
  extraForbiddenStateRoots(): string[];
  /** Host environment variables removed before the provider starts. */
  scrubHostEnv(key: string): boolean;
  /** Wraps a pane launch in a check that refuses sign-in the worker must not use. */
  panePreflight?(command: string, args: string[], report: string, speed?: string | null): PaneCommand;
  /** Whether the CLI is signed in, without starting a turn. */
  checkAuth(command: string, timeoutMs?: number): Promise<AuthStatus>;
  createSession(spec: HostSpec, hooks: SessionHooks): ProviderSession;
}

export const agyAcp: AcpAgent = {
  args: ["acp"],
  authProbe: { method: "session/list", params: {}, valid: (result) => Array.isArray(asRecord(result)?.sessions) },
  signInHint: "Run `agy` to sign in.",
  addJobDirectory: {
    required:
      "agy acp does not advertise additionalDirectories; update agy or use `rex-pack config set agy.transport pane`",
  },
  splitModelEffort: true,
  approvalModes: { auto: "auto" },
  modeUnavailableHint: "agy auto mode is unavailable here; use `rex-pack config set agy.transport pane`",
  // SAFETY: agy acp runs workspace hooks, plugins, custom agents, MCP servers, and customization
  // redirects with no CLI flag to suppress them, so fail closed unless --trust-hooks was passed.
  hasProjectCode: hasAgyProjectConfig,
  reportWriteTools: ["write_file", "edit_file"],
  reportWriteTarget: (input) => (typeof input.Path === "string" ? input.Path : undefined),
};

export const grokAcp: AcpAgent = {
  args: ["agent", "stdio"],
  cachedAuthMethod: "cached_token",
  signInHint: "Sign in with `grok`.",
  reportWriteTarget: (input) =>
    input.variant === "Write" || input.variant === "SearchReplace" ? input.file_path : undefined,
};

export const opencodeAcp: AcpAgent = {
  args: ["acp"],
  signInHint: "Run `opencode auth login` to sign in.",
  addJobDirectory: true,
  // SAFETY: OpenCode loads project config (plugins, MCP servers, formatters) as code, so it is
  // suppressed unless the launch passed --trust-hooks. Only built-in write tools may be the report write.
  disableProjectConfig: true,
  reportWriteTools: ["write", "edit", "patch"],
  reportWriteTarget: (input) => (typeof input.path === "string" ? input.path : undefined),
};

type Probe = { code: number; text: string; stdout: string } | null;

/** INVARIANT: the timeout bounds the probe and its pipes, which a helper the command left behind may hold open. */
function probe(command: string, args: string[], timeoutMs: number, env = process.env): Promise<Probe> {
  return new Promise((done) => {
    const chunks: Buffer[][] = [[], []];
    let size = 0;
    let child: ReturnType<typeof spawn> | undefined;
    let finished = false;
    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (code === null) {
        child?.kill("SIGKILL");
        for (const stream of [child?.stdout, child?.stderr]) stream?.destroy();
        child?.unref();
      }
      const [stdout = "", stderr = ""] = chunks.map((list) => Buffer.concat(list).toString("utf8"));
      done(code === null ? null : { code, text: `${stdout}\n${stderr}`, stdout });
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      child = spawn(command, args, { env, cwd: tmpdir(), stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      return finish(null);
    }
    [child.stdout, child.stderr].forEach((stream, i) => {
      stream?.on("error", ignore);
      stream?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 128 * 1024) finish(null);
        else chunks[i]?.push(chunk);
      });
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
  });
}

const ignore = () => undefined;
const silentHooks: SessionHooks = { emit: ignore, request: async () => ({ kind: "cancel" }), policyDecision: ignore };
const keepEnv = () => false;
const noRoots = () => [];
const signedOutWhen = (pattern: RegExp, unless?: RegExp) => (text: string) =>
  pattern.test(text) && !unless?.test(text) ? "signed_out" : "unverified";

function cliAuth(args: string[], defaultTimeoutMs: number, signedOut: (text: string) => AuthStatus) {
  return async (command: string, timeoutMs = defaultTimeoutMs): Promise<AuthStatus> => {
    const run = await probe(command, args, timeoutMs);
    return !run ? "unverified" : run.code === 0 ? "signed_in" : signedOut(run.text);
  };
}

export const PROVIDERS = {
  claude: {
    label: PROVIDER_LABELS.claude,
    configDirEnv: "CLAUDE_CONFIG_DIR",
    configDirectory: ".claude",
    folderTrust: "saved",
    cliDecisions: false,
    extraForbiddenStateRoots: noRoots,
    scrubHostEnv: isClaudeCredentialVariable,
    panePreflight: claudePaneCommand,
    async checkAuth(command, timeoutMs = 5_000) {
      const run = await probe(
        command,
        ["auth", "status", "--json"],
        timeoutMs,
        claudeEnvironment(claudeConfigDirEnv()),
      );
      return run?.code === 0 && !checkClaudeAuthStatus(run.stdout) ? "signed_in" : "unverified";
    },
    createSession: (spec, hooks) => new ClaudeSession(spec, hooks),
  },
  codex: {
    label: PROVIDER_LABELS.codex,
    configDirEnv: "CODEX_HOME",
    configDirectory: ".codex",
    folderTrust: "saved",
    cliDecisions: false,
    // Codex workspace-write also grants the temporary folders.
    extraForbiddenStateRoots: () => ["/tmp", tmpdir()],
    scrubHostEnv: keepEnv,
    checkAuth: cliAuth(["login", "status"], 5_000, signedOutWhen(/^Not logged in\.?$/im)),
    createSession: createCodexSession,
  },
  agy: {
    label: PROVIDER_LABELS.agy,
    configDirectory: ".gemini/antigravity-cli",
    folderTrust: "saved",
    cliDecisions: false,
    // agy's terminal sandbox also grants the temporary folders.
    extraForbiddenStateRoots: () => ["/tmp", tmpdir()],
    scrubHostEnv: keepEnv,
    async checkAuth(command, timeoutMs = 10_000) {
      let workdir: string;
      try {
        workdir = mkdtempSync(join(tmpdir(), "rex-pack-agy-auth-"));
      } catch {
        return "unverified";
      }
      try {
        const spec = { command, workdir, jobDir: workdir, model: null, effort: null, approvals: "auto" } as const;
        return await new AcpSession(spec, silentHooks, agyAcp).checkAuth(timeoutMs);
      } finally {
        rmSync(workdir, { recursive: true, force: true });
      }
    },
    createSession: (spec, hooks) => new AcpSession(spec, hooks, agyAcp),
  },
  grok: {
    label: PROVIDER_LABELS.grok,
    configDirEnv: "GROK_HOME",
    configDirectory: ".grok",
    folderTrust: "saved",
    cliDecisions: false,
    extraForbiddenStateRoots: noRoots,
    scrubHostEnv: keepEnv,
    async checkAuth(command, timeoutMs) {
      const workdir = tmpdir();
      const spec = { command, workdir, jobDir: workdir, model: null, effort: null, approvals: "auto" } as const;
      return new AcpSession(spec, silentHooks, grokAcp).checkAuth(timeoutMs);
    },
    createSession: (spec, hooks) => new AcpSession(spec, hooks, grokAcp),
  },
  opencode: {
    label: PROVIDER_LABELS.opencode,
    configDirEnv: "OPENCODE_CONFIG_DIR",
    configDirectory: ".config/opencode",
    folderTrust: "none",
    cliDecisions: false,
    extraForbiddenStateRoots: noRoots,
    scrubHostEnv: keepEnv,
    // Neither ACP authenticate nor a saved connection proves OpenCode will accept a turn.
    checkAuth: async () => "unverified",
    createSession: (spec, hooks) => new AcpSession(spec, hooks, opencodeAcp),
  },
  pi: {
    label: PROVIDER_LABELS.pi,
    configDirEnv: "PI_CODING_AGENT_DIR",
    expandConfigDirHome: true,
    configDirectory: ".pi/agent",
    folderTrust: "none",
    cliDecisions: false,
    extraForbiddenStateRoots: noRoots,
    scrubHostEnv: keepEnv,
    // Pi can run local models with no sign-in, so a credential probe proves nothing.
    checkAuth: async () => "unverified",
    createSession: (spec, hooks) => new PiSession(spec, hooks),
  },
  muse: {
    label: PROVIDER_LABELS.muse,
    configDirectory: ".config/muse",
    folderTrust: "saved",
    cliDecisions: false,
    extraForbiddenStateRoots: noRoots,
    scrubHostEnv: keepEnv,
    checkAuth: cliAuth(
      ["usage"],
      20_000,
      signedOutWhen(/muse usage: not logged in/i, /couldn't read your saved .*credentials/i),
    ),
    createSession: (spec, hooks) => new MuseSession(spec, hooks),
  },
  dsh: {
    label: PROVIDER_LABELS.dsh,
    configDirEnv: "DSH_HOME",
    expandConfigDirHome: true,
    configDirectory: ".dsh",
    folderTrust: "none",
    cliDecisions: false,
    // dsh's workspace-write sandbox also grants the temporary folders.
    extraForbiddenStateRoots: () => ["/tmp", tmpdir()],
    scrubHostEnv: keepEnv,
    // dsh has no sign-in check: its key can come from the environment, a .env file or another provider.
    checkAuth: async () => "unverified",
    createSession: (spec, hooks) => new DshSession(spec, hooks),
  },
} satisfies Record<ProviderId, ProviderDescriptor>;

/** The descriptor for a worker adapter name, or undefined when it has no structured provider. */
export function providerFor(name: string): ProviderDescriptor | undefined {
  return (PROVIDER_IDS as readonly string[]).includes(name) ? PROVIDERS[name as ProviderId] : undefined;
}
