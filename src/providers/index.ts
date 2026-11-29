import type { HostSpec } from "../host/protocol.ts";
import type { ProviderSession, SessionHooks } from "../host/session.ts";
import { grokAcp, museAcp } from "../workers.ts";
import { AcpSession } from "./acp.ts";
import { ClaudeSession } from "./claude.ts";
import { createCodexSession } from "./codex.ts";

interface Provider {
  cliDecisions: boolean;
  configVariable?: string;
  configDirectory: string;
  create(spec: HostSpec, hooks: SessionHooks): ProviderSession;
}

// cliDecisions lets approve, deny and answer resolve requests over the host socket. Keep it false
// until the release check (plan T7.8) shows the worker's unapproved tools cannot send their own decision.
export const providers: Readonly<Record<HostSpec["provider"], Readonly<Provider>>> = {
  claude: { cliDecisions: false, configVariable: "CLAUDE_CONFIG_DIR", configDirectory: ".claude",
    create: (spec, hooks) => new ClaudeSession(spec, hooks) },
  codex: { cliDecisions: false, configVariable: "CODEX_HOME", configDirectory: ".codex",
    create: createCodexSession },
  grok: { cliDecisions: false, configVariable: "GROK_HOME", configDirectory: ".grok",
    create: (spec, hooks) => new AcpSession(spec, hooks, grokAcp) },
  muse: { cliDecisions: false, configDirectory: ".config/muse",
    create: (spec, hooks) => new AcpSession(spec, hooks, {
      ...museAcp,
      args: [
        "acp", "--disable-request-user-input",
        ...(spec.trust.folder ? ["--trust-workspace"] : []),
      ],
    }) },
};
