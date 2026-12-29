import {
  evaluateTunnel,
  TUNNEL_METHODS,
  type TunnelMethod,
  type TunnelProbeResult,
} from "../protocol/rexling-tunnel.ts";
import { probeMethod, type RunOptions, rexVersions, run } from "./rex-command.ts";

export type { TunnelProbeResult };

async function creators(opts: RunOptions): Promise<unknown> {
  const reply = await run(["api", "call", "block_creator.list", "--autostart=false"], undefined, opts);
  if (reply.code !== 0) return undefined;
  try {
    return JSON.parse(reply.stdout);
  } catch {
    return undefined;
  }
}

export async function probeTunnel(
  options: RunOptions & { negotiatedApiRevision?: number } = {},
): Promise<TunnelProbeResult> {
  const { negotiatedApiRevision, ...rest } = options;
  const opts = { ...rest, timeoutMs: Math.min(5000, Math.max(1, Math.floor(options.timeoutMs || 5000))) };
  const methods: Partial<Record<TunnelMethod, unknown>> = {};
  const missing: TunnelMethod[] = [];
  const versions = await rexVersions(opts);
  if (!versions.server) return evaluateTunnel({ ...versions, creators: undefined, methods });
  const [list] = await Promise.all([
    creators(opts),
    Promise.all(
      TUNNEL_METHODS.map(async (name) => {
        const found = await probeMethod(
          name,
          (reply) => {
            methods[name] = reply;
            return true;
          },
          opts,
        );
        if (found === false) missing.push(name);
      }),
    ),
  ]);
  return evaluateTunnel({
    ...versions,
    creators: list,
    methods,
    missing,
    ...(negotiatedApiRevision === undefined ? {} : { negotiatedApiRevision }),
  });
}
