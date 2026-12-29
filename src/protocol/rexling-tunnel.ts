import { z } from "zod";

export const DIAL = "com.superlogical.tunnel.dial";
export const BYTES = "rex.data.bytes.v1";
export const TUNNEL_METHODS = [
  "com.superlogical.tunnel.info",
  "com.superlogical.terminal.process",
  "session.create",
  "session.new_block",
  "session.own_block",
  "data.connect",
  "block.close",
] as const;
export type TunnelMethod = (typeof TUNNEL_METHODS)[number];
export type TunnelStatus = "supported" | "missing" | "partial" | "unknown";
type Decision = { status: TunnelStatus; reason: string };
type Version = { version: string; apiRevision: number } | null;
export type TunnelEvidence = {
  cli: Version;
  server: Version;
  negotiatedApiRevision?: number;
  creators: unknown;
  methods: Partial<Record<TunnelMethod, unknown>>;
  missing?: readonly TunnelMethod[];
};

const field = z.looseObject({
  type: z.union([z.string(), z.array(z.string())]).optional(),
  enum: z.array(z.unknown()).optional(),
});
const schema = z.object({
  type: z.literal("object"),
  properties: z.record(z.string(), field).default({}),
  required: z.array(z.string()).default([]),
});
type Schema = z.infer<typeof schema>;
type Fields = Schema["properties"];

function matches(f: Fields[string] | undefined, type: string, value?: unknown): boolean {
  if (!f || !(f.type === type || (Array.isArray(f.type) && f.type.includes(type)))) return false;
  return (
    value === undefined || ((!f.enum || f.enum.includes(value)) && (!Object.hasOwn(f, "const") || f.const === value))
  );
}

function has(fields: Fields, key: string, type: string, value?: unknown): boolean {
  return matches(fields[key], type, value);
}

function accepts(input: Schema, args: Record<string, string>): boolean {
  return (
    input.required.every((k) => Object.hasOwn(args, k)) &&
    Object.entries(args).every(([k, t]) => has(input.properties, k, t))
  );
}

const unknown = (reason: string): Decision => ({ status: "unknown", reason });
const missing = (reason: string): Decision => ({ status: "missing", reason });
const check = (ok: boolean, reason: string): Decision =>
  ok ? { status: "supported", reason: "Compatible advertised schema" } : { status: "partial", reason };

function dial(value: unknown): Decision {
  const list = z
    .object({
      creators: z.array(
        z.object({
          name: z.string(),
          flavors: z.array(
            z.object({
              flavor: z.string(),
              options_schema: z.unknown(),
            }),
          ),
        }),
      ),
    })
    .safeParse(value).data;
  if (!list) return unknown("Invalid or unavailable creator list");
  const flavor = list.creators
    .find((c) => c.name === "com.superlogical.tunnel")
    ?.flavors.find((f) => f.flavor === DIAL);
  if (!flavor) return missing("Dial creator absent");
  const options = schema.safeParse(flavor.options_schema).data;
  return check(!!options && accepts(options, { path: "string" }), "Dial must accept path:string alone");
}

function nested(value: unknown): Fields {
  return z.object({ properties: z.record(z.string(), field) }).safeParse(value).data?.properties ?? {};
}

const ids = { session_id: "string", block_id: "string" };
function compatible(method: TunnelMethod, input: Schema, out: Fields): Decision {
  const p = input.properties;
  switch (method) {
    case "com.superlogical.tunnel.info":
      return check(
        accepts(input, {}) && has(out, "flavor", "string", "dial") && has(out, "requested_path", "string"),
        "Need empty args and flavor/requested_path strings",
      );
    case "com.superlogical.terminal.process":
      return check(
        accepts(input, {}) &&
          ["child", "foreground"].every((k) => has(out, k, "object") && has(nested(out[k]), "pid", "integer")),
        "Need empty args and child/foreground PIDs",
      );
    case "session.create":
      return check(
        accepts(input, { label: "string", idempotency_key: "string" }) && has(out, "session_id", "string"),
        "Cannot create an empty labeled session with idempotency_key",
      );
    case "session.new_block":
      return check(
        accepts(input, { session_id: "string", flavor: "string", idempotency_key: "string", options: "object" }) &&
          has(p, "flavor", "string", DIAL) &&
          has(out, "block_id", "string"),
        "Need detached dial creation with options, idempotency_key and block_id",
      );
    case "session.own_block": {
      const items = nested(out.blocks?.items);
      return check(
        accepts(input, { session_id: "string", block_ids: "array", mode: "string" }) &&
          has(p, "mode", "string", "request") &&
          matches(field.safeParse(p.block_ids?.items).data, "string") &&
          has(out, "blocks", "array") &&
          has(items, "block_id", "string") &&
          has(items, "owner", "string"),
        "Need request mode, block_ids and per-block owner",
      );
    }
    case "data.connect":
      return check(
        accepts(input, { ...ids, data_ref_id: "string", subprotocol: "string" }) &&
          has(p, "subprotocol", "string", BYTES) &&
          has(out, "ticket", "string") &&
          has(out, "expires_in_ms", "integer"),
        "Need byte subprotocol, data_ref_id and expiring ticket",
      );
    case "block.close":
      return check(closeField(input) !== null, "Need exact block close with keep_last and an immediate undo setting");
    default:
      throw new Error("Unexpected tunnel method");
  }
}

function closeField(input: Schema): "undoable" | "undoable_for_secs" | null {
  const args = { ...ids, keep_last: "boolean" };
  if (!has(input.properties, "keep_last", "boolean", true)) return null;
  if (
    accepts(input, { ...args, undoable_for_secs: "integer" }) &&
    has(input.properties, "undoable_for_secs", "integer", 0)
  )
    return "undoable_for_secs";
  if (accepts(input, { ...args, undoable: "boolean" }) && has(input.properties, "undoable", "boolean", false))
    return "undoable";
  return null;
}

function describe(method: TunnelMethod, e: TunnelEvidence) {
  if (e.missing?.includes(method)) return { decision: missing("Method not found") };
  const key = method.startsWith("com.") ? "args_schema" : "input_schema";
  const reply = z
    .object({
      invoke: z.object({ method: z.literal(method) }),
      args_schema: schema.optional(),
      input_schema: schema.optional(),
      output_schema: schema,
    })
    .safeParse(e.methods[method]).data;
  const input = reply?.[key];
  if (!input || !reply) return { decision: unknown("Invalid or unavailable method descriptor") };
  // Rex leaves creator-specific options unconstrained. Validate path against the creator separately.
  if (
    method === "session.new_block" &&
    input.properties.options &&
    Object.keys(input.properties.options).every((key) => key === "description")
  )
    input.properties.options = { type: "object" };
  return { input, decision: compatible(method, input, reply.output_schema.properties) };
}

function revisions({ cli, server, negotiatedApiRevision: n }: TunnelEvidence): Decision {
  if (!cli || !server) return unknown("CLI or server revision unavailable");
  const hostRevision = Math.min(cli.apiRevision, server.apiRevision);
  if (n !== undefined && (!Number.isSafeInteger(n) || n > server.apiRevision))
    return unknown("Invalid negotiated API revision");
  if (hostRevision < 31 || (n !== undefined && n < 31)) return check(false, "Requires API 31 or later at both ends");
  if (n !== undefined && n !== hostRevision) return unknown("Recheck descriptors on the negotiated connection");
  return { status: "supported", reason: "Host API meets the experimental floor of 31" };
}

/** Descriptors establish argument compatibility only. Recheck placement, ownership and replies on the attached connection. */
export function evaluateTunnel(e: TunnelEvidence) {
  const methods = {} as Record<TunnelMethod, Decision>;
  let close: ReturnType<typeof closeField> = null;
  let initialWindows: Decision = unknown("Session descriptor unavailable");
  for (const method of TUNNEL_METHODS) {
    const { decision, input } = describe(method, e);
    methods[method] = decision;
    if (method === "block.close" && input) close = closeField(input);
    if (method === "session.create")
      initialWindows = input
        ? check(
            accepts(input, { label: "string", initial_windows: "array", idempotency_key: "string" }) &&
              has(nested(input.properties.initial_windows?.items), "layout", "object"),
            "Cannot supply initial window layout",
          )
        : decision;
  }
  const capabilities = { revision: revisions(e), dial: dial(e.creators), ...methods };
  const failures = Object.entries(capabilities).filter(([, d]) => d.status !== "supported");
  const tunnel: TunnelStatus =
    failures.length === 0
      ? "supported"
      : capabilities.dial.status === "missing"
        ? "missing"
        : failures.some(([, d]) => d.status !== "unknown")
          ? "partial"
          : "unknown";
  return {
    cli: e.cli,
    negotiatedApiRevision: e.negotiatedApiRevision ?? null,
    server: e.server,
    tunnel,
    capabilities,
    initialWindows,
    closeField: close,
    reason:
      failures.map(([name, d]) => `${name} – ${d.reason}`).join(", ") ||
      "Host schemas compatible. Verify the attached stream separately.",
  };
}
export type TunnelProbeResult = ReturnType<typeof evaluateTunnel>;
