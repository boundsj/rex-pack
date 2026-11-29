import type { HostSpec } from "../host/protocol.ts";
import type { ProviderSession, SessionHooks } from "../host/session.ts";
import { ClaudeSession } from "./claude.ts";
import { createCodexSession } from "./codex.ts";

interface Provider {
  cliDecisions: boolean;
  create(spec: HostSpec, hooks: SessionHooks): ProviderSession;
}

// cliDecisions lets approve, deny and answer resolve requests over the host socket. Keep it false
// until the release check (plan T7.8) shows the worker's unapproved tools cannot send their own decision.
export const providers: Readonly<Record<HostSpec["provider"], Readonly<Provider>>> = {
  claude: { cliDecisions: false, create: (spec, hooks) => new ClaudeSession(spec, hooks) },
  codex: { cliDecisions: false, create: createCodexSession },
};
