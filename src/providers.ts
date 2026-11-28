// Provider adapters: how to start each signed-in coding CLI as an interactive Rex worker.
// Each adapter only builds the agent command line. Rex owns the process; the vendored
// rex-orchestrator driver handles startup dialogs, typing, and status-based waiting.

import { fileURLToPath } from "node:url";

export const CLAUDE_WORKER = fileURLToPath(new URL("../libexec/claude-worker", import.meta.url));

export type ProviderId = "claude" | "codex" | "neon";

export interface LaunchSpec {
  /** Agent command the driver runs in the pane. */
  agent: string;
  /** Dialog handling the driver should use (its --kind). */
  kind: "claude" | "codex" | "gemini";
  /** Arguments after `--`, passed to the agent. */
  args: string[];
  /** Whether wait should approve file writes inside the job folder (claude and agy ask per write). */
  approveWritesInJobDir: boolean;
}

export interface Provider {
  id: ProviderId;
  label: string;
  defaultModel: string;
  launch(opts: { model: string; jobDir: string }): LaunchSpec;
}

export const providers: Record<ProviderId, Provider> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    defaultModel: "claude-sonnet-5-5",
    launch: ({ model, jobDir }) => ({
      // Wrapper unsets ANTHROPIC_API_KEY so the worker uses the claude.ai plan sign-in.
      agent: CLAUDE_WORKER,
      kind: "claude",
      // Default permission mode: writes prompt, and wait approves only those inside jobDir.
      args: ["--model", model, "--add-dir", jobDir],
      approveWritesInJobDir: true,
    }),
  },
  codex: {
    id: "codex",
    label: "Codex",
    // Override with -m; `codex debug models` lists the IDs your account can use.
    defaultModel: "gpt-6.1-terra",
    launch: ({ model, jobDir }) => ({
      agent: "codex",
      kind: "codex",
      // workspace-write lets codex write in its cwd and jobDir without asking; anything else
      // escalates through on-request approval and surfaces as `blocked`.
      args: ["-m", model, "-s", "workspace-write", "-a", "on-request", "--add-dir", jobDir],
      approveWritesInJobDir: false,
    }),
  },
  neon: {
    id: "neon",
    label: "Google Neon (Antigravity agy)",
    defaultModel: "gemini-4-neon-medium",
    launch: ({ model, jobDir }) => ({
      agent: "agy",
      kind: "gemini",
      args: ["--model", model, "--add-dir", jobDir],
      approveWritesInJobDir: true,
    }),
  },
};

const aliases: Record<string, ProviderId> = {
  claude: "claude",
  "claude-code": "claude",
  codex: "codex",
  neon: "neon",
  agy: "neon",
  gemini: "neon",
  antigravity: "neon",
};

export function resolveProvider(name: string): Provider {
  const id = aliases[name.toLowerCase()];
  if (!id) throw new Error(`unknown provider "${name}" (use claude, codex, or neon)`);
  return providers[id];
}
