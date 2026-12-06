// A second process that claims and publishes a host epoch while a test holds a critical section.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";

const hoststate = fileURLToPath(new URL("../src/host/state.ts", import.meta.url));
const sysProcess = fileURLToPath(new URL("../src/sys/process.ts", import.meta.url));

const CHILD = `
import { writeFileSync } from "node:fs";
const [mod, proc, hostDir, epoch, marker, done] = process.argv.slice(1);
const { claimHostEpoch, publishHostLease } = await import(mod);
const { processInfo } = await import(proc);
writeFileSync(marker, "");
try {
  const me = { pid: process.pid, startedAt: processInfo(process.pid).startedAt, socketPath: hostDir + "/host-e" + epoch + ".sock" };
  publishHostLease(hostDir, claimHostEpoch(hostDir, Number(epoch), me));
  writeFileSync(done, String(Date.now()));
} catch (error) {
  process.stderr.write(String(error && error.message));
  process.exit(1);
}
`;

const pause = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms: number) => Atomics.wait(pause, 0, 0, ms);

/**
 * Start a process that claims and publishes `epoch` for `hostDir`. `blocked()` waits, without
 * yielding, until it is about to claim and then a little longer, so it is waiting on any lock the
 * caller holds. `published()` says whether its publication has landed.
 */
export function racer(t: TestContext, hostDir: string, epoch: number) {
  const scratch = mkdtempSync(join(tmpdir(), "rex-pack-racer-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const marker = join(scratch, "claiming");
  const done = join(scratch, "published");
  let output = "";
  const child = spawn(process.execPath, [
    "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", CHILD, hoststate, sysProcess, hostDir, String(epoch), marker, done,
  ], { stdio: ["ignore", "ignore", "pipe"] });
  child.stderr.on("data", (data: Buffer) => { output += data.toString(); });
  const exited = once(child, "exit") as Promise<[number | null, string | null]>;
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  return {
    blocked(waitMs = 300): void {
      const deadline = Date.now() + 15_000;
      while (!existsSync(marker)) {
        if (Date.now() > deadline) throw new Error("racer never started");
        sleepSync(10);
      }
      sleepSync(waitMs);
    },
    published: () => existsSync(done),
    publishedAt: () => Number(readFileSync(done, "utf8")),
    async result(): Promise<{ code: number | null; output: string }> {
      const [code] = await exited;
      return { code, output };
    },
  };
}
