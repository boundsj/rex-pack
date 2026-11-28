import type { HostSpec } from "../host/protocol.ts";
import type { ProviderSession, SessionHooks } from "../host/session.ts";
import { ClaudeSession } from "./claude.ts";
import { createCodexSession } from "./codex.ts";

interface Provider {
  cliDecisions: boolean;
  create(spec: HostSpec, hooks: SessionHooks): ProviderSession;
}

// Enable each decision gate only after that provider passes the socket isolation check.
export const providers: Readonly<Record<HostSpec["provider"], Readonly<Provider>>> = {
  claude: { cliDecisions: false, create: (spec, hooks) => new ClaudeSession(spec, hooks) },
  codex: { cliDecisions: false, create: createCodexSession },
};
