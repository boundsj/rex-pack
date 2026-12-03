// Keep long tool calls (wait, run, resume) alive: MCP clients reset their request timeout on each
// progress notification, so a worker that takes ten minutes doesn't look like a hung server.
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";

export type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export const PROGRESS_INTERVAL_MS = 15_000;

/**
 * Run `fn`, sending `notifications/progress` every `intervalMs` while it runs when the client sent a
 * progress token. The timer never keeps the process alive and always stops when `fn` settles.
 */
export async function withProgressHeartbeat<T>(
  extra: Pick<ToolExtra, "_meta" | "sendNotification">,
  { intervalMs = PROGRESS_INTERVAL_MS, label }: { intervalMs?: number; label: string },
  fn: () => Promise<T>,
): Promise<T> {
  const progressToken = extra._meta?.progressToken;
  // A token may be 0 or "": only its absence means "no progress wanted".
  if (progressToken === undefined) return await fn();
  const started = Date.now();
  let tick = 0;
  const timer = setInterval(() => {
    tick += 1;
    const elapsed = Math.round((Date.now() - started) / 1000);
    extra.sendNotification({
      method: "notifications/progress",
      params: { progressToken, progress: tick, message: `${label} (${elapsed}s)` },
    }).catch(() => {
      // The transport is closing; the call itself reports how it ended.
    });
  }, intervalMs);
  timer.unref();
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}

/** The client's cancellation for this call, combined with server shutdown. */
export function callSignal(extra: Pick<ToolExtra, "signal">, shutdown: AbortSignal): AbortSignal {
  return AbortSignal.any([extra.signal, shutdown]);
}
