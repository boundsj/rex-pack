import "../sys/node-version.ts";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { HostSpec } from "../protocol/host.ts";
import { PROVIDERS, type ProviderDescriptor } from "../providers/registry.ts";
import { stripUnsafeControls } from "../ui/format.ts";
import { runHost } from "./host.ts";
import { validateState } from "./state.ts";

async function main(args: string[]): Promise<void> {
  if (args.length === 1 && args[0] === "--version") {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
    console.log(pkg.version);
    return;
  }
  const [flag, file] = args;
  if (args.length !== 2 || flag !== "--spec" || !file || !isAbsolute(file)) {
    throw new Error("usage: rex-pack host --spec <absolute path>");
  }
  const spec = HostSpec.parse(JSON.parse(readFileSync(file, "utf8")));
  if (!spec.trust.folder || !spec.trust.hooks)
    throw new Error(spec.trust.reason || "worker trust has not been resolved");
  const provider: ProviderDescriptor = PROVIDERS[spec.provider];
  validateState(spec, provider.extraForbiddenStateRoots());
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("REX_PACK_") || provider.scrubHostEnv(key)) delete process.env[key];
  }
  const { configDirEnv } = provider;
  if (configDirEnv && spec.configDirEnv === null) delete process.env[configDirEnv];
  else if (configDirEnv && spec.configDirEnv !== null) process.env[configDirEnv] = spec.configDirEnv;
  spec.cliDecisions &&= provider.cliDecisions;
  await runHost(spec, provider.createSession);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(stripUnsafeControls(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
