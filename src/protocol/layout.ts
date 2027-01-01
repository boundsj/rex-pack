import { z } from "zod";

/** The arguments rex-pack sends to each method. A server must accept all of them and require no others. */
const layoutArgs = {
  new_block: ["session_id", "flavor", "label", "options"],
  move_block: ["session_id", "block_id", "anchor_block_id", "direction"],
  detach_block: ["session_id", "block_id"],
  list_blocks: ["session_id"],
};

export type LayoutMethod = keyof typeof layoutArgs;
export type Placement = "placed" | "detached" | "unknown";

export const LAYOUT_METHODS = Object.keys(layoutArgs) as LayoutMethod[];
export const layoutMethodName = (method: LayoutMethod) => `session.${method}`;

export function supportsLayout(method: LayoutMethod, value: unknown): boolean | undefined {
  const schema = z.object({
    invoke: z.object({ method: z.literal(layoutMethodName(method)) }),
    input_schema: z.object({ properties: z.looseObject({}), required: z.array(z.string()).default([]) }),
  });
  const reply = schema.safeParse(value);
  if (!reply.success) return undefined;
  const { properties, required } = reply.data.input_schema;
  const sent = layoutArgs[method];
  return sent.every((arg) => Object.hasOwn(properties, arg)) && required.every((arg) => sent.includes(arg));
}

// The lowest API revision these calls were verified on, for both the CLI and the server.
export const LAYOUT_API = 31;
type Revision = { apiRevision: number } | null;

export function canPlace(methods: boolean | undefined, { cli, server }: { cli: Revision; server: Revision }): boolean {
  return !!methods && (cli?.apiRevision ?? 0) >= LAYOUT_API && (server?.apiRevision ?? 0) >= LAYOUT_API;
}

const created = z.object({ block_id: z.string().regex(/^block:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i) });
const listed = z.object({
  blocks: z.array(z.object({ block_id: z.string().min(1), placement: z.string() })).nullable(),
});

export const createdBlock = (value: unknown): string | null => created.safeParse(value).data?.block_id ?? null;

/** Every block in the reply, or null if the reply is malformed. A placement Rex added later is "unknown". */
export function placementsIn(value: unknown): Map<string, Placement> | null {
  const reply = listed.safeParse(value);
  if (!reply.success) return null;
  return new Map(
    (reply.data.blocks ?? []).map(({ block_id, placement: at }) => [
      block_id,
      at === "placed" || at === "detached" ? at : "unknown",
    ]),
  );
}

export const BOARD = "dev.rexpack.board";
const creator = z.object({
  name: z.literal("dev.rexpack"),
  flavors: z.array(z.object({ flavor: z.string(), ui: z.array(z.string()) })),
  api: z.object({
    methods: z.object({
      exchange: z.object({
        input_schema: z.object({
          properties: z.object({ data: z.object({ type: z.literal("string") }) }),
          required: z.array(z.string()),
        }),
      }),
      health: z.object({
        input_schema: z
          .object({ required: z.array(z.string()).optional() })
          .or(z.literal(true))
          .optional(),
      }),
    }),
  }),
});

export function supportsBoard(value: unknown): boolean {
  const result = z.object({ creators: z.array(z.unknown()) }).safeParse(value);
  return (
    result.success &&
    result.data.creators.some((item) => {
      const parsed = creator.safeParse(item);
      if (!parsed.success) return false;
      const { api, flavors } = parsed.data;
      const schema = api.methods.health.input_schema;
      return (
        flavors.some((f) => f.flavor === BOARD && f.ui.includes("terminal")) &&
        api.methods.exchange.input_schema.required.every((k) => k === "data") &&
        (schema === undefined || schema === true || !schema.required?.length)
      );
    })
  );
}

function localMethod(name: string) {
  return z.object({
    local: z.literal(true),
    invoke: z.object({ method: z.literal(name) }),
    input_schema: z.object({
      type: z.literal("object"),
      properties: z.record(z.string(), z.unknown()).optional(),
      required: z.array(z.string()).default([]),
    }),
  });
}

export function pluginHost(value: unknown) {
  const schema = localMethod("server.plugin_restart").safeParse(value).data?.input_schema;
  return (
    !!schema &&
    schema.required.every((k) => k === "name") &&
    z.object({ type: z.literal("string") }).safeParse(schema.properties?.name).success
  );
}

export function configReload(value: unknown) {
  return localMethod("server.config_reload").safeParse(value).data?.input_schema.required.length === 0;
}

export const DESCRIBE_BLOCK = "session.describe_block";

const describeBlock = z.object({
  invoke: z.object({ method: z.literal(DESCRIBE_BLOCK) }),
  output_schema: z.object({
    properties: z.object({
      api: z.object({
        properties: z.looseObject({}),
      }),
    }),
  }),
});

const methodKey = z.object({
  properties: z.object({
    key: z.object({ type: z.literal("string") }),
    action: z.object({ type: z.literal("string") }),
  }),
});

/** True when describe_block advertises method keys. False when that member is absent. */
export function supportsMethodKeys(value: unknown): boolean | undefined {
  const reply = describeBlock.safeParse(value);
  if (!reply.success) return undefined;
  const keys = reply.data.output_schema.properties.api.properties.keys;
  if (keys === undefined) return false;
  const items = z.object({ items: methodKey }).safeParse(keys);
  return items.success ? true : undefined;
}
