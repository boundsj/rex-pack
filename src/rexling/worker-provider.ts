import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { HostSpec } from "../protocol/host.ts";
import type { ReaderReview } from "../protocol/rexling-review.ts";
import { Choice, type Selection, type Tool } from "../protocol/rexling-v1.ts";
import type { ProviderSession, SessionEvent, SessionHooks, TurnConfirmationEvidence } from "../protocol/session.ts";
import { AcpSession } from "../providers/acp.ts";
import { ClaudeSession } from "../providers/claude.ts";
import { loadClaudeSdk } from "../providers/claude-sdk.ts";
import { PiSession } from "../providers/pi.ts";
import { readerSettingsBlock, watchReaderSettings } from "../providers/reader-settings.ts";
import { agyReaderAcp } from "../providers/registry.ts";
import { within } from "../sys/process.ts";
import type { RexlingPaths } from "../sys/rexling-paths.ts";
import { hasProjectHooks } from "../trust.ts";
import { createAgyChatSession, DEV_AGY_SMOKE_MAX_SENDS, devAgySession, devAgySmoke } from "./dev-agy-smoke.ts";
import {
  DEV_SMOKE_MAX_BUDGET_USD,
  DEV_SMOKE_MAX_SENDS,
  DEV_SMOKE_MAX_TURNS,
  devClaudeSmoke,
  devSmokeEnv,
  devSmokeSystemPrompt,
  wrapDevSmokeCanUseTool,
  wrapDevSmokeHooks,
} from "./dev-claude-smoke.ts";
import {
  createPiAttestation,
  DEV_PI_SMOKE_MAX_SENDS,
  devPiSmoke,
  devPiSmokeEnv,
  devPiSmokeSystemPrompt,
} from "./dev-pi-smoke.ts";
import { type ReaderProvider, readerCommand } from "./launcher.ts";
import { productionProvidersEnabled, wrapProdClaudeCanUseTool, wrapProdClaudeHooks } from "./prod-providers.ts";
import { isolatedEnv } from "./provider-probe.ts";
import type { LiveChange } from "./scripted.ts";

export type WorkerProfile = {
  paths: RexlingPaths;
  provider: ReaderProvider;
  project: string;
  selection: Selection;
};
type Emit = (event: LiveChange) => void;
type Status = "completed" | "interrupted" | "failed";
type Callbacks = {
  emit: Emit;
  review: ReaderReview;
  valid: () => boolean;
  accepted: (id: string, text: string) => void;
  settled: (id: string, evidence: TurnConfirmationEvidence | null) => void;
  unavailable: () => void;
  blocked: () => void;
  end: (id: string, status: Status) => void;
  effective: (selection: Selection) => void;
};

function transcript(turnId: string, emit: Emit) {
  const row = () => ({ itemId: randomUUID(), itemRevision: 0 });
  let message = row();
  const tools = new Map<string, ReturnType<typeof row>>();
  function upsert(entry: ReturnType<typeof row>, text: string, tool: Tool | null) {
    const item = {
      ...entry,
      itemRevision: ++entry.itemRevision,
      role: tool ? "tool" : "assistant",
      text,
      tool,
      partial: false,
      truncated: false,
      operationId: null,
    };
    emit({ type: "item.upsert", data: { turnId, item } });
  }
  return (event: SessionEvent) => {
    if (event.type === "text.delta") {
      const { itemId, itemRevision: baseItemRevision } = message;
      emit({
        type: "text.delta",
        data: { turnId, itemId, baseItemRevision, itemRevision: ++message.itemRevision, text: event.text },
      });
    } else if (event.type === "message") {
      upsert(message, event.text, null);
      message = row();
    } else if (event.type === "tool") {
      const {
        id,
        status,
        kind,
        summary,
        paths,
        title,
        progress,
        nativeTurnId: _native,
        type: _type,
        ...fields
      } = event;
      const entry = tools.get(id) ?? row();
      tools.set(id, entry);
      const name = kind ?? "other";
      // Tool events can precede review. Keep write targets inside the ephemeral review only.
      const edit = name === "edit";
      const tool: Tool = {
        ...fields,
        toolId: entry.itemId,
        status,
        kind: name,
        name,
        title: edit ? "File change" : title,
        summary: edit ? null : (summary ?? null),
        paths: edit ? [] : (paths ?? []),
      };
      if (progress)
        tool.progress = { current: progress.current, total: progress.total ?? null, label: progress.label ?? null };
      upsert(entry, tool.summary ?? tool.title, tool);
    }
  };
}

function sessionEnv(
  provider: ReaderProvider,
  home: string,
  runtime: string,
  prod: boolean,
  smoke: ReturnType<typeof devClaudeSmoke>,
  piSmoke: ReturnType<typeof devPiSmoke>,
): NodeJS.ProcessEnv {
  if (smoke) return devSmokeEnv(smoke.realHome, home);
  if (piSmoke) return devPiSmokeEnv(piSmoke.realHome, home);
  if (prod && provider === "claude") return { ...devSmokeEnv(home, runtime), CLAUDE_CODE_SAFE_MODE: "1" };
  if (prod && provider === "pi") return devPiSmokeEnv(home, runtime);
  return isolatedEnv(home);
}

function claudeExtra(
  workdir: string,
  prod: boolean,
  smoke: ReturnType<typeof devClaudeSmoke>,
  options: Parameters<NonNullable<Awaited<ReturnType<typeof loadClaudeSdk>>>["query"]>[0]["options"],
) {
  if (smoke) {
    return {
      tools: ["Write"],
      maxTurns: DEV_SMOKE_MAX_TURNS,
      maxBudgetUsd: DEV_SMOKE_MAX_BUDGET_USD,
      allowDangerouslySkipPermissions: false,
      settingSources: [],
      skills: [],
      systemPrompt: devSmokeSystemPrompt(smoke.project),
      hooks: wrapDevSmokeHooks(smoke.project, options?.hooks),
      canUseTool: wrapDevSmokeCanUseTool(smoke.project, options!.canUseTool!),
    };
  }
  if (!prod) return {};
  return {
    tools: ["Write"],
    allowDangerouslySkipPermissions: false,
    settingSources: [],
    skills: [],
    extraArgs: { "safe-mode": null, "disable-slash-commands": null },
    hooks: wrapProdClaudeHooks(workdir, options?.hooks),
    canUseTool: wrapProdClaudeCanUseTool(workdir, options!.canUseTool!),
  };
}

async function createSession(
  profile: WorkerProfile,
  hooks: SessionHooks,
  reader: ReaderReview,
  onPolicyBlocked: () => void,
): Promise<ProviderSession> {
  const { paths, project: workdir, provider, selection } = profile;
  const { home, state, runtime } = paths;
  const command = readerCommand(home, process.env, provider);
  if (!command) throw new Error("Provider disabled.");
  const prod = productionProvidersEnabled(paths, process.env);
  const smoke = provider === "claude" ? devClaudeSmoke(home, process.env) : null;
  const piSmoke = provider === "pi" ? devPiSmoke(home, process.env) : null;
  const agySmoke = provider === "agy" ? devAgySmoke(home, process.env) : null;
  if (smoke && workdir !== smoke.project) throw new Error("Dev Claude smoke project mismatch.");
  if (piSmoke && workdir !== piSmoke.project) throw new Error("Dev Pi smoke project mismatch.");
  if (agySmoke && workdir !== agySmoke.project) throw new Error("Dev Agy smoke project mismatch.");
  if (agySmoke) return devAgySession(home, process.env, hooks);
  if (prod && provider === "agy")
    return createAgyChatSession({ command, project: workdir, realHome: home }, runtime, hooks, null);
  const env = sessionEnv(provider, home, runtime, prod, smoke, piSmoke);
  const spec = HostSpec.parse({
    version: 1,
    jobId: randomUUID(),
    stateDir: state,
    hostDir: runtime,
    jobDir: runtime,
    workdir,
    provider,
    command,
    model: selection.model,
    effort: selection.effort,
    ...(selection.speed ? { speed: selection.speed } : {}),
    approvals: provider === "pi" ? "auto" : "ask",
    trust: { folder: true, hooks: false, reason: "Reader folder grant" },
    configHome: join(home, ".claude"),
    configDirEnv: null,
    cliDecisions: false,
  });
  if (provider === "pi") {
    const direct = Boolean(piSmoke || prod);
    return new PiSession(
      { ...spec, command: direct ? command : process.execPath, ...(prod ? { workdir: runtime } : {}) },
      hooks,
      {
        reader: {
          chatOnly: true,
          env,
          onPolicyBlocked,
          ...(direct
            ? {
                systemPrompt: devPiSmokeSystemPrompt(piSmoke ? piSmoke.project : workdir),
                attestation: createPiAttestation(runtime),
              }
            : { commandArgsPrefix: [command] }),
        },
      },
    );
  }
  if (provider === "agy") {
    const agent = agyReaderAcp(reader);
    return new AcpSession({ ...spec, command: process.execPath }, hooks, {
      ...agent,
      args: [command, ...agent.args],
      readerEnv: env,
    });
  }
  const sdk = await loadClaudeSdk();
  if (!sdk) throw new Error("SDK unavailable.");
  const directClaude = Boolean(smoke || prod);
  return new ClaudeSession(spec, hooks, {
    reader,
    onPolicyBlocked,
    ...(prod ? { strictIsolation: { allowedTools: ["Write"] } } : {}),
    query: ({ prompt, options }) => {
      const launch = options.spawnClaudeCodeProcess!;
      return sdk.query({
        prompt,
        options: {
          ...options,
          env,
          persistSession: false,
          settingsDelivery: "initialize",
          strictMcpConfig: true,
          mcpServers: {},
          ...claudeExtra(workdir, prod, smoke, options),
          spawnClaudeCodeProcess: (opts) =>
            launch({ ...opts, env, command: directClaude ? command : process.execPath }),
        },
      });
    },
  });
}

function skipClaudeUserHome(profile: WorkerProfile) {
  return profile.provider === "claude" && productionProvidersEnabled(profile.paths, process.env);
}

export function projectBlocked(profile: WorkerProfile) {
  const { provider, project, paths } = profile;
  if (provider === "agy" && (devAgySmoke(paths.home, process.env) || productionProvidersEnabled(paths, process.env)))
    return null;
  if (provider === "pi") return null;
  return (
    readerSettingsBlock(provider, paths.home, project, { skipUserHome: skipClaudeUserHome(profile) }) ??
    (hasProjectHooks(provider, project, join(paths.home, ".claude")) ? "hooks" : null)
  );
}

type ActiveTurn = {
  id: string;
  render: ReturnType<typeof transcript>;
  reply: (result: unknown) => void;
  ended: PromiseWithResolvers<void>;
  timer?: NodeJS.Timeout;
  nativeTurnId?: string;
  buffered?: SessionEvent[];
};

export class WorkerProvider {
  private readonly profile: WorkerProfile;
  private readonly callbacks: Callbacks;
  private readonly create: typeof createSession;
  private readonly interruptMs: number;
  private readonly maxSends: number | undefined;
  private session: ProviderSession | undefined;
  private observer: { close: () => void } | undefined;
  private retiring: Promise<void> | undefined;
  private shuttingDown = false;
  private dispatched = false;
  private sequence = 0;
  private active: ActiveTurn | undefined;
  private effective?: Selection;

  constructor(
    profile: WorkerProfile,
    callbacks: Callbacks,
    options: { interruptMs?: number; create?: typeof createSession } = {},
  ) {
    this.profile = profile;
    this.callbacks = callbacks;
    this.interruptMs = options.interruptMs ?? 2500;
    this.create = options.create ?? createSession;
    this.maxSends =
      profile.provider === "claude" && devClaudeSmoke(profile.paths.home, process.env)
        ? DEV_SMOKE_MAX_SENDS
        : profile.provider === "pi" && devPiSmoke(profile.paths.home, process.env)
          ? DEV_PI_SMOKE_MAX_SENDS
          : profile.provider === "agy" && devAgySmoke(profile.paths.home, process.env)
            ? DEV_AGY_SMOKE_MAX_SENDS
            : undefined;
  }

  private finish(status: Status) {
    const turn = this.active;
    if (!turn) return;
    this.active = undefined;
    if (!turn.nativeTurnId) this.callbacks.settled(turn.id, null);
    turn.reply(turn.nativeTurnId ? "unknown" : "not_sent");
    this.callbacks.end(turn.id, status);
    turn.ended.resolve();
  }

  private model(value: unknown) {
    const model = Choice.safeParse(value).data;
    if (!model || !this.effective || this.effective.model === model) return;
    this.effective = { ...this.effective, model };
    this.callbacks.effective(this.effective);
  }

  private receive(event: SessionEvent) {
    if (event.type === "exited") return void this.retire("failed");
    if (event.type === "session.identified") return this.model(event.effectiveModel);
    const turn = this.active;
    if (!turn || !("nativeTurnId" in event)) return;
    if (!turn.nativeTurnId) {
      if (event.nativeTurnId === turn.id) {
        turn.buffered ??= [];
        turn.buffered.push(event);
      }
      return;
    }
    if (event.nativeTurnId !== turn.nativeTurnId) return;
    if (event.type === "model") this.model(event.model);
    else if (event.type === "turn.ended") this.finish(event.status);
    else if (event.type === "turn.confirmed") {
      this.callbacks.settled(turn.id, event.evidence);
      turn.reply({ echo: turn.id, evidence: event.evidence });
    } else turn.render(event);
  }

  private valid() {
    return !this.shuttingDown && !this.retiring && this.callbacks.valid() && !projectBlocked(this.profile);
  }

  private async open(turn: ActiveTurn) {
    const hooks: SessionHooks = {
      request: async () => ({ kind: "deny" }),
      policyDecision: () => {
        throw new Error("Unexpected automatic decision.");
      },
      emit: (event) => {
        if (this.session === session) this.receive(event);
      },
    };
    const review: ReaderReview = (detail, signal) => {
      const active = this.active;
      if (!active || this.session !== session || !this.valid()) return Promise.resolve({ kind: "cancel" });
      active.reply("unknown");
      return this.callbacks.review({ ...detail, turnId: active.id }, signal);
    };
    const session = await this.create(this.profile, hooks, review, () => this.callbacks.blocked());
    if (this.active !== turn || !this.valid()) throw new Error("Provider unavailable.");
    this.session = session;
    this.observer?.close();
    this.observer =
      this.profile.provider === "agy" &&
      (devAgySmoke(this.profile.paths.home, process.env) || productionProvidersEnabled(this.profile.paths, process.env))
        ? undefined
        : watchReaderSettings(
            this.profile.provider,
            this.profile.paths.home,
            this.profile.project,
            () => Boolean(projectBlocked(this.profile)),
            () => this.callbacks.blocked(),
            { skipUserHome: skipClaudeUserHome(this.profile) },
          );
    const { model, effectiveModel, effective, speed } = await session.open();
    if (this.session !== session) return;
    const effort = effective.reasoningEffort ?? effective.effort;
    this.effective = {
      model: Choice.safeParse(effectiveModel ?? model).data ?? null,
      effort: typeof effort === "string" ? effort : null,
      speed: speed ?? null,
    };
    this.callbacks.effective(this.effective);
  }

  private async start(turn: ActiveTurn, text: string) {
    if (!this.valid()) throw new Error("Changed folder.");
    if (this.maxSends !== undefined && this.sequence >= this.maxSends) {
      this.finish("failed");
      return;
    }
    if (!this.session) await this.open(turn);
    if (this.active !== turn || !this.session || !this.valid()) throw new Error("Provider unavailable.");
    turn.timer = setTimeout(() => turn.reply("unknown"), 5000);
    const { nativeTurnId, confirmed } = await this.session.startTurn(this.sequence + 1, text, turn.id);
    if (this.active !== turn) return;
    this.sequence++;
    turn.nativeTurnId = nativeTurnId;
    this.dispatched = true;
    this.callbacks.accepted(turn.id, text);
    if (confirmed) {
      this.callbacks.settled(turn.id, "result_echo");
      turn.reply({ echo: turn.id, evidence: "result_echo" });
    }
    const buffered = turn.buffered;
    delete turn.buffered;
    if (buffered) for (const event of buffered) this.receive(event);
  }

  send(id: string, text: string) {
    const { promise, resolve } = Promise.withResolvers<unknown>();
    const turn: ActiveTurn = {
      id,
      render: transcript(id, this.callbacks.emit),
      reply: resolve,
      ended: Promise.withResolvers<void>(),
    };
    this.active = turn;
    void this.start(turn, text).catch(() => {
      if (this.active === turn) void this.retire("failed");
    });
    return promise.finally(() => clearTimeout(turn.timer));
  }

  // Detach before closing so a delayed exit or turn failure cannot end a replacement turn.
  private retire(status: Status) {
    if (this.retiring) return this.retiring;
    this.observer?.close();
    this.observer = undefined;
    const session = this.session;
    this.session = undefined;
    this.retiring = Promise.resolve().then(async () => {
      let reusable = !this.dispatched;
      try {
        await session?.close();
      } catch {
        reusable = false;
      }
      if (!reusable && !this.shuttingDown) this.callbacks.unavailable();
      this.finish(status);
      if (reusable) this.retiring = undefined;
    });
    return this.retiring;
  }

  close() {
    this.shuttingDown = true;
    return this.retire("interrupted");
  }

  async cancel() {
    const turn = this.active;
    const session = this.session;
    if (!turn || !session || !turn.nativeTurnId) await this.retire("interrupted");
    else {
      try {
        await within(
          async () => {
            await session.interrupt();
            await turn.ended.promise;
          },
          this.interruptMs,
          "Provider did not interrupt.",
        );
      } catch {
        if (this.active === turn) await this.retire("interrupted");
      }
    }
    return "ok";
  }
}
