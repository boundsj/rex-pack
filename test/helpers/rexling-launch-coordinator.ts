import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startCoordinator } from "../../src/rexling/server.ts";
import { processInfo } from "../../src/sys/process.ts";
import { rexlingPaths } from "../../src/sys/rexling-paths.ts";

const paths = rexlingPaths();
const stage = process.argv[2];
const hold = () => new Promise<never>(() => undefined);
await startCoordinator(
  paths,
  "1.0.0",
  async () => {
    throw new Error("Unexpected status probe");
  },
  process.env,
  {
    async prepare() {
      return async (launchId) => {
        writeFileSync(join(paths.home, "launch"), launchId);
        if (stage === "before-create") return hold();
        const pane = { sessionId: `session:${randomUUID()}`, blockId: `block:${randomUUID()}` };
        writeFileSync(join(paths.home, "created"), JSON.stringify(pane));
        if (stage === "before-bind") return hold();
        return pane;
      };
    },
    async verify(_pane, pid) {
      return processInfo(pid)?.startedAt ?? null;
    },
  },
);
