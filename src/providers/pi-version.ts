import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { transportFailure } from "../protocol/session.ts";
import { classifyPiError, ProviderFailure } from "./errors.ts";

const MIN_PI_VERSION = [1, 1, 0] as const;
const MIN_PI_VERSION_LABEL = MIN_PI_VERSION.join(".");
const VERSION_LINE = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const MAX_PROBE_BYTES = 64 * 1024;
const LABEL = "Pi";

const ignore = () => undefined;

function tryKill(child: ReturnType<typeof spawn>): void {
  try {
    child.kill("SIGKILL");
  } catch {
    return;
  }
}

function unverifiablePiVersion(): ProviderFailure {
  return new ProviderFailure({
    class: "provider",
    message: `Could not verify the installed Pi version (need >= ${MIN_PI_VERSION_LABEL} for --no-approve and native RPC). Update Pi or run \`rex-pack config set pi.transport pane\`.`,
    code: "pi_unsupported_version",
    retryable: false,
  });
}

function unsupportedPiVersion(version: string): ProviderFailure {
  return new ProviderFailure({
    class: "provider",
    message: `Pi ${version} is too old for structured RPC (need >= ${MIN_PI_VERSION_LABEL} for --no-approve and native RPC). Update Pi or run \`rex-pack config set pi.transport pane\`.`,
    code: "pi_unsupported_version",
    retryable: false,
  });
}

type Version = readonly [number, number, number];

function isVersionAtLeast(version: Version, prerelease: boolean, min: Version): boolean {
  for (let i = 0; i < min.length; i++) {
    if (version[i]! !== min[i]!) return version[i]! > min[i]!;
  }
  return !prerelease;
}

function checkPiVersionOutput(stdout: Buffer[]): ProviderFailure | undefined {
  const lines = Buffer.concat(stdout)
    .toString("utf8")
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const match = lines.length === 1 ? VERSION_LINE.exec(lines[0]!) : null;
  if (!match) return unverifiablePiVersion();
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const prerelease = match[4] ?? "";
  return isVersionAtLeast([major, minor, patch], prerelease.length > 0, MIN_PI_VERSION)
    ? undefined
    : unsupportedPiVersion(`${major}.${minor}.${patch}${prerelease}`);
}

export function probePiVersion(opts: {
  command: string;
  argsPrefix?: readonly string[] | undefined;
  env: NodeJS.ProcessEnv;
  probeMs: number;
  setAbort: (abort: (() => void) | undefined) => void;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(opts.command, [...(opts.argsPrefix ?? []), "--version"], {
        cwd: tmpdir(),
        env: opts.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      const enoent = (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
      reject(enoent ? new ProviderFailure(classifyPiError(error)) : unverifiablePiVersion());
      return;
    }

    const stdout: Buffer[] = [];
    let bytes = 0;
    let settled = false;

    const teardown = () => {
      tryKill(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    };

    const settle = (outcome: { ok: true } | { ok: false; error: ProviderFailure; kill?: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.setAbort(undefined);
      if (!outcome.ok && outcome.kill) teardown();
      if (outcome.ok) resolve();
      else reject(outcome.error);
    };

    const abort = () =>
      settle({ ok: false, error: new ProviderFailure(transportFailure(`${LABEL} closed`)), kill: true });
    opts.setAbort(abort);

    const timer = setTimeout(() => {
      settle({ ok: false, error: unverifiablePiVersion(), kill: true });
    }, opts.probeMs);

    const onData = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > MAX_PROBE_BYTES) {
        settle({ ok: false, error: unverifiablePiVersion(), kill: true });
        return;
      }
      if (stream === "stdout") stdout.push(chunk);
    };

    child.stdout?.on("error", ignore);
    child.stderr?.on("error", ignore);
    child.stdout?.on("data", onData("stdout"));
    child.stderr?.on("data", onData("stderr"));

    child.once("error", (error: NodeJS.ErrnoException) => {
      const failure = error.code === "ENOENT" ? new ProviderFailure(classifyPiError(error)) : unverifiablePiVersion();
      settle({ ok: false, error: failure, kill: true });
    });

    child.once("close", (code) => {
      const failure = code === 0 ? checkPiVersionOutput(stdout) : unverifiablePiVersion();
      settle(failure ? { ok: false, error: failure } : { ok: true });
    });
  });
}
