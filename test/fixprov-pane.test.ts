import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PaneTransport, screenPath } from "../src/transports/pane.ts";
import type { Job } from "../src/store.ts";
import { FakeClock, FakeRex } from "./fake-rex.ts";

test("pane stop replaces a screen link and preserves its target", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rex-screen-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "job");
  const target = join(root, "keep.txt");
  const job = { job_dir: dir, block_id: "pane" } as Job;
  mkdirSync(dir);
  writeFileSync(target, "keep");
  symlinkSync(target, screenPath(job));
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  rex.screenText = "screen";
  assert.equal(await new PaneTransport(rex, clock).stop(job), "closed");
  assert.equal(readFileSync(target, "utf8"), "keep");
  assert.equal(readFileSync(screenPath(job), "utf8"), "screen");
});
