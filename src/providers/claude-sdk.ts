import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { Failure } from "../protocol/session.ts";
import { UNSAFE_NAME_RE } from "../ui/format.ts";
import { CLAUDE_SDK_VERSION } from "./errors.ts";

const SDK = "@anthropic-ai/claude-agent-sdk";
const ROOT = resolve(import.meta.dirname, "../..");

export async function loadClaudeSdk() {
  try {
    const manifest = new URL("package.json", import.meta.resolve(SDK));
    const { name, version } = JSON.parse(readFileSync(manifest, "utf8"));
    if (name !== SDK || version !== CLAUDE_SDK_VERSION) return null;
    const sdk = await import("@anthropic-ai/claude-agent-sdk");
    return typeof sdk.query === "function" ? sdk : null;
  } catch {
    return null;
  }
}

const quote = (value: string) => (/^[\w./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);

function canonicalRexlingPrefix() {
  const home = process.env.HOME || homedir();
  if (!isAbsolute(home)) return null;
  const normalized = process.platform === "darwin" ? home.replace(/^\/(tmp|var)(?=\/|$)/, "/private/$1") : home;
  const prefix = resolve(normalized, ".rexling/prefix");
  try {
    return realpathSync(prefix);
  } catch {
    return prefix;
  }
}

function reinstall() {
  const fallback = "Reinstall the same version of rex-pack in its original location.";
  if (UNSAFE_NAME_RE.test(ROOT)) return fallback;
  const globalPrefix = resolve(ROOT, "../../..");
  const rexlingPrefix = canonicalRexlingPrefix();
  const isGlobal = ROOT === join(globalPrefix, "lib/node_modules/rex-pack");
  const isPrivate = !isGlobal && rexlingPrefix !== null && ROOT === join(rexlingPrefix, "node_modules/rex-pack");
  if (!isGlobal && !isPrivate) {
    if (!existsSync(join(ROOT, "package-lock.json")) || !existsSync(join(ROOT, "src/cli.ts"))) return fallback;
    return `Run \`cd ${quote(ROOT)} && npm ci && npm run build\`.`;
  }
  try {
    const { name, version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    if (name !== "rex-pack" || typeof version !== "string" || !/^\d+\.\d+\.\d+([-+][\w.+-]+)?$/.test(version))
      return fallback;
    if (isPrivate && rexlingPrefix) {
      return `Run \`npm install --prefix ${quote(rexlingPrefix)} --no-save --package-lock=false --omit=optional --ignore-scripts rex-pack@${version}\`.`;
    }
    return `Run \`npm install -g --prefix ${quote(globalPrefix)} rex-pack@${version}\`.`;
  } catch {
    return fallback;
  }
}

export function claudeSdkRepair() {
  return `Could not load ${SDK}@${CLAUDE_SDK_VERSION}. ${reinstall()}`;
}

export function missingClaudeSdk(worker = "claude"): Failure {
  const pane =
    UNSAFE_NAME_RE.test(worker) || worker.includes(".") || worker.startsWith("-") || worker === "stack"
      ? "Or set this worker's transport to pane in the rex-pack config."
      : `Or run \`rex-pack config set ${quote(`${worker}.transport`)} pane\`.`;
  return {
    class: "not_installed",
    code: "claude_sdk_import",
    retryable: false,
    message: `${claudeSdkRepair()} ${pane}`,
  };
}
