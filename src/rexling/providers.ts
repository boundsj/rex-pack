import { randomUUID } from "node:crypto";
import { PROVIDER_IDS, type ProviderId } from "../protocol/common.ts";
import { buildWireError, type MethodParams, type Model, type Readiness } from "../protocol/rexling-v1.ts";
import type { RexlingPaths } from "../sys/rexling-paths.ts";

import { type ReaderProvider, readerCommand, readerRoutes } from "./launcher.ts";
import { type Evidence, probeProvider } from "./provider-probe.ts";
import { loadFixture } from "./scripted.ts";

type Probe = (signal: AbortSignal) => Promise<Evidence>;
const unknown: Evidence = { installed: null, signIn: "unverified", sdk: "unverified" };
const demo: Model = {
  id: "demo-claude",
  label: "Demo Claude",
  isDefault: true,
  efforts: ["low", "high"],
  speeds: ["fast"],
};

function failure({ installed, signIn, sdk, reason }: Evidence) {
  if (reason) return reason;
  if (installed === false) return "provider_missing";
  if (installed !== true) return "provider_unavailable";
  if (signIn === "signed_out") return "sign_in_required";
  if (signIn !== "signed_in") return "identity_unverified";
  return sdk === "ready" || sdk === "not_required" ? null : `sdk_${sdk}`;
}

function readiness(
  provider: ProviderId,
  evidence: Evidence,
  checkedAt: string | null,
  enabled: boolean,
  bridge: boolean,
  chatOnly = false,
): Readiness {
  if (!enabled)
    return {
      provider,
      installed: null,
      signIn: "unverified",
      sdk: "not_required",
      ready: false,
      reason: "unsupported_action",
      actions: [],
      catalog: "none",
      checkedAt: null,
      recovery: ["Use an existing supported pane."],
    };
  const { installed, signIn, models } = evidence;
  const sdk = provider === "agy" || provider === "pi" ? "not_required" : evidence.sdk;
  const reason = failure({ ...evidence, sdk });
  const actions = ["start", "models", "attach", "history"];
  if (provider === "pi" || chatOnly) {
    actions.push("send", "cancel", "folder");
  } else if (provider === "agy" || bridge) {
    actions.push("send", "cancel", "approve", "deny", ...(provider === "claude" ? ["answer"] : []), "folder");
  }
  return {
    provider,
    installed,
    signIn,
    sdk,
    ready: !reason,
    reason,
    actions: reason ? [] : actions,
    catalog: models?.length ? "advisory" : "none",
    checkedAt,
    recovery: reason
      ? [
          provider === "agy"
            ? "Check Antigravity installation and sign-in."
            : provider === "pi"
              ? "Check Pi installation (>= 1.1.0 with --no-tools) and configured provider on the host."
              : "Check Claude installation, sign-in and SDK on the host.",
        ]
      : [],
  };
}

type Entry = { probe: Probe; source: string; initial?: Evidence; chatOnly?: boolean };
function catalog({ probe, source, initial, chatOnly }: Entry) {
  let evidence = initial ?? unknown;
  let asOf = initial ? new Date().toISOString() : null;
  let version = randomUUID();
  let refreshing: Promise<void> | undefined;
  async function inspect() {
    const previous = evidence.models;
    const signal = AbortSignal.timeout(5000);
    const timeout = new Promise<Evidence>((resolve) =>
      signal.addEventListener("abort", () => resolve(unknown), { once: true }),
    );
    try {
      evidence = await Promise.race([probe(signal), timeout]);
    } catch {
      evidence = unknown;
    }
    asOf = new Date().toISOString();
    if (JSON.stringify(evidence.models) !== JSON.stringify(previous)) version = randomUUID();
  }
  function refresh() {
    refreshing ??= inspect().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  }
  return {
    refresh,
    status: (provider: ProviderId) => readiness(provider, evidence, asOf, true, source === "bridge", chatOnly),
    async models({ provider, refresh: requested, page, limit }: MethodParams<"providers.models">) {
      if (requested && !page) await refresh();
      const { catalog, reason } = readiness(provider, evidence, asOf, true, source === "bridge", chatOnly);
      const models = evidence.models ?? [];
      const token = (offset: number) => `${version}.${provider}.${offset}`;
      const start = page ? Number(page.split(".").at(-1)) : 0;
      if (page && (!Number.isSafeInteger(start) || start <= 0 || start >= models.length || token(start) !== page))
        return { error: buildWireError("model_unavailable", "Refresh the model catalog.") };
      return {
        result: {
          provider,
          catalog,
          models: models.slice(start, start + limit),
          source: models.length ? source : null,
          asOf,
          stale: false,
          reason: models.length ? null : (reason ?? null),
          next: start + limit < models.length ? token(start + limit) : null,
        },
      };
    },
  };
}

function directory(entries: Map<ProviderId, ReturnType<typeof catalog>>) {
  return {
    failedProbe(provider: ProviderId) {
      const status = entries.get(provider)?.status(provider);
      return !!status?.checkedAt && !status.ready;
    },
    verifiedProbe(provider: ProviderId) {
      const status = entries.get(provider)?.status(provider);
      return Boolean(status?.checkedAt && status.ready);
    },
    async list({ refresh, provider }: MethodParams<"providers.list">) {
      if (refresh) {
        if (provider) await entries.get(provider)?.refresh();
        else await Promise.all([...entries.values()].map((entry) => entry.refresh()));
      }
      return {
        result: {
          providers: PROVIDER_IDS.map(
            (id) => entries.get(id)?.status(id) ?? readiness(id, unknown, null, false, false),
          ),
        },
      };
    },
    async models(params: MethodParams<"providers.models">) {
      const entry = entries.get(params.provider);
      if (entry) return entry.models(params);
      return {
        result: {
          provider: params.provider,
          catalog: "none",
          models: [],
          source: null,
          asOf: null,
          stale: false,
          reason: "unsupported_action",
          next: null,
        },
      };
    },
  };
}
export function providerDirectory(probe: Probe, source: string, initial?: Evidence) {
  return directory(new Map([["claude", catalog({ probe, source, ...(initial ? { initial } : {}) })]]));
}

export function scriptedProviders(home: string, env: NodeJS.ProcessEnv, paths?: RexlingPaths) {
  const routes = readerRoutes(env, paths);
  const entries = new Map<ProviderId, ReturnType<typeof catalog>>();
  function add(id: ReaderProvider) {
    if (!routes[id]) return;
    if (routes.production) {
      const chatOnly = id === "pi" || id === "agy";
      entries.set(id, catalog({ source: "bridge", chatOnly, probe: (signal) => probeProvider(home, env, id, signal) }));
      return;
    }
    if (routes.commands[id] !== undefined || id === "agy" || id === "pi") readerCommand(home, env, id);
    const chatOnly = id === "pi" || (id === "agy" && routes.devAgySmoke);
    if (routes.commands[id] !== undefined) {
      entries.set(id, catalog({ source: "bridge", chatOnly, probe: (signal) => probeProvider(home, env, id, signal) }));
      return;
    }
    const models = loadFixture(home, env).models ?? [
      id === "claude"
        ? demo
        : id === "pi"
          ? { ...demo, id: "demo-pi", label: "Demo Pi", speeds: [] }
          : { ...demo, id: "demo-agy", label: "Demo Antigravity", speeds: [] },
    ];
    const initial: Evidence = {
      installed: true,
      signIn: "signed_in",
      sdk: id === "agy" || id === "pi" ? "not_required" : "ready",
      models,
    };
    entries.set(id, catalog({ source: "scripted", chatOnly, initial, probe: async () => initial }));
  }
  add("claude");
  add("agy");
  add("pi");
  return entries.size ? directory(entries) : null;
}
