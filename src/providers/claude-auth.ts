import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { AccountInfo } from "@anthropic-ai/claude-agent-sdk";
import type { Failure } from "../protocol/session.ts";
import { asRecord } from "./shared.ts";

const record = (value: unknown): Record<string, unknown> => asRecord(value) ?? {};
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

// Sources are metadata, but do not copy arbitrary output (or account emails) into the log.
function source(value: unknown): string {
  if (value === undefined) return "absent";
  return typeof value === "string" && /^[\w./ -]{1,64}$/.test(value) ? JSON.stringify(value) : "unrecognized";
}

export function signIn(code: string, message: string): Failure {
  return { class: "sign_in", message, code, retryable: false };
}

const unverified = (fields: Record<string, string | boolean>) =>
  signIn(
    "subscription_unverified",
    `Claude subscription sign-in could not be verified (${Object.entries(fields)
      .map(([key, value]) => `${key}=${value}`)
      .join(", ")}).`,
  );

export function checkClaudeAccount(value: unknown): Failure | null {
  const { apiProvider, subscriptionType, apiKeySource, tokenSource } = record(value);
  // SAFETY: a plan sign-in reports no tokenSource, so any reported token source is refused
  // until one is observed on a plan login.
  const keyless = apiKeySource === undefined || apiKeySource === "none";
  if (apiProvider === "firstParty" && nonempty(subscriptionType) && keyless && tokenSource === undefined) return null;
  return unverified({
    apiProvider: source(apiProvider),
    subscriptionType: source(subscriptionType),
    apiKeySource: source(apiKeySource),
    tokenSource: source(tokenSource),
  });
}

/** A private, stable digest of the signed-in account. Null when Claude reports too little. */
export function claudeAccountFingerprint(account: AccountInfo): string | null {
  const { email, organization, subscriptionType, apiProvider } = account;
  if (!email && !(organization && subscriptionType)) return null;
  const fields = ["claude", email ?? null, organization ?? null, subscriptionType ?? null, apiProvider ?? null];
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export function checkClaudeAuthStatus(stdout: string): Failure | null {
  let status: Record<string, unknown>;
  try {
    status = record(JSON.parse(stdout));
  } catch {
    return signIn("auth_status_invalid", "Claude auth status did not return valid JSON.");
  }
  const { loggedIn, authMethod, apiProvider, subscriptionType } = status;
  if (loggedIn === true && authMethod === "claude.ai" && apiProvider === "firstParty" && nonempty(subscriptionType)) {
    return null;
  }
  return unverified({
    loggedIn: loggedIn === true,
    authMethod: source(authMethod),
    apiProvider: source(apiProvider),
    subscriptionType: source(subscriptionType),
  });
}

export interface ClaudeSettingsFile {
  path: string;
  text: string;
}

// Pass the readable user, project, local and managed settings files. The caller owns filesystem IO.
export function checkClaudePaneSettings(
  args: readonly string[],
  settings: readonly ClaudeSettingsFile[],
): Failure | null {
  if (args.some((arg) => arg === "--settings" || arg.startsWith("--settings="))) {
    return signIn("auth_settings_override", "Claude pane args include --settings.");
  }
  for (const { path, text } of settings) {
    let value: Record<string, unknown>;
    try {
      value = record(JSON.parse(text));
    } catch {
      return signIn("auth_settings_invalid", `Could not read Claude auth settings in ${path}.`);
    }
    if (Object.hasOwn(value, "apiKeyHelper")) {
      return signIn("auth_settings_key_helper", `Claude settings in ${path} define apiKeyHelper.`);
    }
    const variable = Object.keys(record(value.env)).find(
      (key) => key.startsWith("ANTHROPIC_") || key.startsWith("CLAUDE_CODE_USE_") || key === "CLAUDE_CODE_OAUTH_TOKEN",
    );
    if (variable) return signIn("auth_settings_env", `Claude settings in ${path} define env.${variable}.`);
  }
  return null;
}

export function claudeConfigDirEnv(): string | null {
  const value = process.env.CLAUDE_CONFIG_DIR;
  return value ? resolve(value) : (value ?? null);
}

// libexec/claude-worker applies the same pattern in shell.
export function isClaudeCredentialVariable(key: string): boolean {
  return key === "CLAUDECODE" || key.startsWith("CLAUDE_CODE_") || key.startsWith("ANTHROPIC_");
}

export function claudeEnvironment(
  configDirEnv: string | null,
  inherited: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = { ...inherited };
  for (const key of Object.keys(env)) {
    if (isClaudeCredentialVariable(key) || key.startsWith("REX_PACK_")) delete env[key];
  }
  if (configDirEnv === null) delete env.CLAUDE_CONFIG_DIR;
  else env.CLAUDE_CONFIG_DIR = configDirEnv;
  return env;
}
