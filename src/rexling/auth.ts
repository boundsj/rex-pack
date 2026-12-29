import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import {
  buildAuthChallengeBytes,
  type Caps,
  CHALLENGE_TTL_MS,
  type Challenge,
  MAX_DECISION_BYTES,
  MAX_FRAME_BYTES,
  MAX_PROMPT_BYTES,
  type MethodParams,
  REXLING_V1_MAJOR,
} from "../protocol/rexling-v1.ts";
import type { RexlingPaths } from "../sys/rexling-paths.ts";
import { enrolledDevice } from "./store.ts";

export const capabilities: Caps = {
  features: ["threads.list", "threads.follow", "threads.unfollow"],
  maxFrameBytes: MAX_FRAME_BYTES,
  maxPromptBytes: MAX_PROMPT_BYTES,
  maxDecisionBytes: MAX_DECISION_BYTES,
};

export function readerCaps(enabled: boolean, answers = true, extraFeatures: readonly string[] = []): Caps {
  return enabled
    ? {
        ...capabilities,
        features: [
          ...capabilities.features,
          "providers.list",
          "providers.models",
          "threads.attach",
          "threads.history",
          "threads.start",
          "threads.start.new_pane",
          "threads.check_start",
          "threads.send",
          "threads.cancel",
          "threads.check_delivery",
          "requests.get",
          "requests.approve",
          "requests.deny",
          ...(answers ? ["requests.answer"] : []),
          "requests.check",
          ...extraFeatures,
        ],
      }
    : capabilities;
}

export function issueChallenge(paths: RexlingPaths, hello: MethodParams<"hello">) {
  const { hostId, accountId, deviceId } = hello;
  const device = enrolledDevice(paths, deviceId, hello);
  if (!device) return null;
  const { publicKey, enrolledAt } = device;
  const challenge: Challenge = {
    version: REXLING_V1_MAJOR,
    hostId,
    accountId,
    deviceId,
    algorithm: "Ed25519",
    connectionId: randomUUID(),
    nonce: randomBytes(32).toString("base64url"),
    expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS).toISOString(),
  };
  let used = false;
  function current() {
    const now = enrolledDevice(paths, deviceId, challenge);
    return now?.publicKey === publicKey && now.enrolledAt === enrolledAt;
  }
  function authenticate(signature: string) {
    if (used) return false;
    used = true;
    if (Date.now() >= Date.parse(challenge.expiresAt) || !current()) return false;
    const key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: publicKey } });
    return verify(null, buildAuthChallengeBytes(challenge), key, Buffer.from(signature, "base64url"));
  }
  const principal = createHash("sha256")
    .update(JSON.stringify([deviceId, publicKey, enrolledAt]))
    .digest("base64url");
  return { challenge, current, authenticate, principal };
}
