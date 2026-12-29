import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { ReviewInput } from "../protocol/rexling-review.ts";
import {
  EVENT_DATA_SCHEMAS as data,
  IdToken,
  jsonByteLength,
  KNOWN_FOLDER_STATES,
  KNOWN_HISTORY_COVERAGES,
  Model,
  Turn,
  UnicodeString,
} from "../protocol/rexling-v1.ts";
import { inside } from "../sys/fs.ts";
import { WorkerHistory } from "./history.ts";
import { isolatedSocket } from "./launcher.ts";
import { ServiceError } from "./service-error.ts";

const delayMs = z.int().min(0).max(2_147_483_647).optional();
export const LiveChange = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("turn.started"), data: data["turn.started"], delayMs }),
  z.strictObject({ type: z.literal("text.delta"), data: data["text.delta"], delayMs }),
  z.strictObject({ type: z.literal("item.upsert"), data: data["item.upsert"], delayMs }),
  z.strictObject({ type: z.literal("turn.ended"), data: data["turn.ended"], delayMs }),
  z.strictObject({
    type: z.literal("warning"),
    data: data.warning.refine((v) => jsonByteLength(v) <= 262144),
    delayMs,
  }),
  z.strictObject({ type: z.literal("gap"), data: data.gap.refine((v) => v.refresh === "attach_history"), delayMs }),
]);
export type LiveChange = z.infer<typeof LiveChange>;

const Ask = ReviewInput.extend({ withdrawAfterMs: delayMs });
const Scenario = z.strictObject({
  matchText: UnicodeString.optional(),
  behavior: z.enum(["complete", "slow_for_cancel", "drop_before_dispatch", "drop_after_dispatch"]).default("complete"),
  replyText: UnicodeString.optional(),
  delayMs,
  allowSteer: z.boolean().default(false),
  requests: z.array(Ask).max(128).default([]),
});
export type SendScenario = z.infer<typeof Scenario>;

export const ScriptedFixture = z
  .strictObject({
    folder: z.strictObject({ initialState: z.enum(KNOWN_FOLDER_STATES), challengeExpiresMs: delayMs }).optional(),
    sendScenarios: z.array(Scenario).default([]),
    models: z
      .array(Model)
      .refine((v) => jsonByteLength(v) <= 786432)
      .optional(),
    title: UnicodeString.nullish(),
    turns: z.array(Turn).default([]),
    coverage: z.enum(KNOWN_HISTORY_COVERAGES).default("complete"),
    coverageReason: IdToken.nullish(),
    liveEvents: z.array(LiveChange).default([]),
  })
  .refine((fixture) => {
    const turns = new Set<string>();
    const items = new Set<string>();
    for (const { turnId, items: initial } of fixture.turns) {
      if (turns.has(turnId)) return false;
      turns.add(turnId);
      for (const { itemId } of initial) {
        if (items.has(itemId)) return false;
        items.add(itemId);
      }
    }
    const history = new WorkerHistory(fixture);
    return fixture.liveEvents.every((event) => history.apply(event)?.type !== "gap" || event.type === "gap");
  });
export type ScriptedFixture = z.infer<typeof ScriptedFixture>;

export function loadFixture(home: string, env: NodeJS.ProcessEnv): ScriptedFixture {
  const file = env.REX_PACK_REXLING_SCRIPTED_FIXTURE;
  if (file === undefined) return ScriptedFixture.parse({});
  const invalid = new ServiceError("install_blocked", "Expected a valid isolated scripted fixture.");
  try {
    if (
      (env.REX_PACK_REXLING_SCRIPTED_CLAUDE !== "1" && env.REX_PACK_REXLING_SCRIPTED_AGY !== "1") ||
      !isolatedSocket(home, env.REX_PACK_REXLING_TEST_SOCKET) ||
      !isAbsolute(file)
    )
      throw invalid;
    const path = realpathSync(file);
    if (!inside(realpathSync(home), path) && !inside(realpathSync("/tmp"), path)) throw invalid;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (
        !st.isFile() ||
        st.uid !== process.getuid?.() ||
        st.nlink !== 1 ||
        st.mode & 0o022 ||
        st.size > 16 * 1024 * 1024 ||
        realpathSync(file) !== path
      )
        throw invalid;
      const buf = Buffer.alloc(st.size);
      if (readSync(fd, buf) !== buf.length) throw invalid;
      return ScriptedFixture.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf)));
    } finally {
      closeSync(fd);
    }
  } catch {
    throw invalid;
  }
}
