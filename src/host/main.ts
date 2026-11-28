import { readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute } from "node:path";
import { fakeProvider } from "./fake.ts";
import { runHost } from "./host.ts";
import { validateState } from "./hoststate.ts";
import { HostSpec } from "./protocol.ts";
import { safeText } from "./render.ts";

async function main(args: string[]): Promise<void> {
  if (args.length === 1 && args[0] === "--version") {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
    console.log(pkg.version);
    return;
  }
  const [specFlag, file, fakeFlag, fakeArg] = args;
  if (specFlag !== "--spec" || !file || !isAbsolute(file)
    || (args.length !== 2 && (args.length !== 4 || fakeFlag !== "--fake" || !fakeArg))) {
    throw new Error("usage: rex-pack host --spec <absolute path>");
  }
  const spec = HostSpec.parse(JSON.parse(readFileSync(file, "utf8")));
  if (!spec.trust.folder || !spec.trust.hooks) throw new Error(spec.trust.reason || "worker trust has not been resolved");
  // Resolve the fake script before scrubbing the environment. T6 supplies the real factory.
  const fakeFile = fakeArg ?? process.env.REX_PACK_FAKE_PROVIDER;
  const fake = fakeFile ? realpathSync(fakeFile) : undefined;
  // Codex workspace-write also grants temporary roots by default.
  validateState(spec, !fake && spec.provider === "codex" ? ["/tmp", tmpdir()] : []);
  const fakeTimeout = fake && process.env.REX_PACK_FAKE_OPEN_TIMEOUT_MS
    ? Number(process.env.REX_PACK_FAKE_OPEN_TIMEOUT_MS)
    : undefined;
  if (fakeTimeout !== undefined && (!Number.isSafeInteger(fakeTimeout) || fakeTimeout <= 0)) {
    throw new Error("invalid fake open timeout");
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("REX_PACK_") || spec.scrubEnv.includes(key)
      || (spec.provider === "claude" && key.startsWith("CLAUDE_CODE_"))) delete process.env[key];
  }
  process.env[spec.provider === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"] = spec.configHome;
  await runHost(spec, (launchSpec, hooks) => {
    if (!fake) throw { class: "not_installed", message: "real host providers are not wired yet", code: null, retryable: false };
    return fakeProvider(fake, launchSpec, hooks);
  }, fakeTimeout === undefined ? {} : { openTimeoutMs: fakeTimeout });
}

void main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(safeText(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
