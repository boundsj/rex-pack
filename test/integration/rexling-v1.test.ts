import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AUTH_CHALLENGE_DOMAIN,
  buildAuthChallengeBytes,
  buildAuthChallengePayload,
  buildWireError,
  type Challenge,
  decodeBase64Url,
  ERROR_CODE_RECOVERY,
  encodeNdjsonFrame,
  isKnownEnum,
  isWithinDecisionBudget,
  jsonByteLength,
  KNOWN_ERROR_RECOVERIES,
  KNOWN_REQUEST_KINDS,
  MAX_ANSWER_BYTES,
  MAX_DECISION_BYTES,
  MAX_ERROR_MESSAGE_BYTES,
  MAX_FRAME_BYTES,
  MAX_ITEM_TEXT_CODE_UNITS,
  MAX_ITEM_TEXT_JSON_BYTES,
  MAX_PROMPT_BYTES,
  NdjsonFrameDecoder,
  NdjsonFramingError,
  parseEvent,
  parseMethodResult,
  parseNdjsonLineBytes,
  parseRpcRequest,
  parseWireFrame,
  REXLING_V1_EVENT_TYPES,
  REXLING_V1_METHODS,
  type RexlingMethod,
  serializeNdjsonFrame,
  truncateItemText,
  utf8ByteLength,
  WireError,
} from "../../src/protocol/rexling-v1.ts";

import { Device, describeDevice, Enrollment, hasSupportedScope } from "../../src/rexling/store.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURES_PATH = resolve(ROOT, "docs/rexling-v1-fixtures.jsonl");
const FIXTURE_ED25519_PUBLIC_KEY_B64U = "XdGr91CTA-iCYga34L-2Pg4WjYeqGDfII3cIdEY_o2o";
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function ed25519PublicKeyFromRawB64u(rawB64u: string) {
  const raw = decodeBase64Url(rawB64u);
  assert.ok(raw && raw.byteLength === 32, "expected 32-byte raw Ed25519 public key");
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" });
}

describe("rexling v1 golden fixtures", () => {
  const rawBytes = readFileSync(FIXTURES_PATH);

  it("checks the enrollment, stored grant, --list-devices and revocation examples separately from RPC frames", () => {
    const fixtures = JSON.parse(readFileSync(resolve(ROOT, "docs/rexling-grant-fixtures.json"), "utf8"));
    const { enrolledAt, ...enrollment } = fixtures.storedDevice;
    const grant = Enrollment.parse(enrollment);
    assert.equal(grant.scopeVersion, 1);
    assert.deepEqual(grant.permissions, ["threads.read", "threads.act_with_project_trust"]);
    assert.deepEqual(fixtures.plan.enroll, describeDevice(grant));
    const { scopeVersion, permissions, ...identity } = enrollment;
    assert.deepEqual(fixtures.legacy.storedDevice, { ...identity, enrolledAt });
    for (const example of [fixtures, fixtures.legacy]) {
      const stored = Device.parse(example.storedDevice);
      assert.equal(hasSupportedScope(stored), example === fixtures);
      if (example === fixtures) assert.deepEqual(stored, fixtures.storedDevice);
      else assert.deepEqual(stored, { ...identity, enrolledAt, scopeVersion: null, permissions: [] });
      assert.deepEqual(example.listDevices.devices, [describeDevice(stored)]);
      assert.deepEqual(example.plan.revoking, describeDevice(stored));
    }
  });

  it("decodes every fixture frame via streaming NDJSON and covers all 23 methods, 13 events, and heartbeat", () => {
    const wholeDecoder = new NdjsonFrameDecoder();
    const frames = wholeDecoder.push(rawBytes);
    wholeDecoder.finish();
    assert.ok(frames.length >= 100);

    const chunkedDecoder = new NdjsonFrameDecoder();
    const chunkedFrames: Record<string, unknown>[] = [];
    for (let i = 0; i < rawBytes.byteLength; i += 7) {
      chunkedFrames.push(...chunkedDecoder.push(rawBytes.subarray(i, i + 7)));
    }
    chunkedDecoder.finish();
    assert.deepEqual(chunkedFrames, frames);

    const methodsById = new Map<string, RexlingMethod>();
    const connections = new Set<string>();
    const terminalErrors: string[] = [];
    const seenMethods = new Set<string>();
    const seenEvents = new Set<string>();
    let advertisedFeatures: string[] = [];
    let heartbeats = 0;
    let sawUnknownKind = false;
    let sawIndexGap = false;
    let sawThreadGap = false;

    const normalizedRequests = new Map<string, unknown>();

    for (const raw of frames) {
      const encoded = encodeNdjsonFrame(raw);
      assert.ok(encoded.byteLength <= MAX_FRAME_BYTES);
      const envelope = parseWireFrame(raw);
      switch (envelope.kind) {
        case "request": {
          const parsed = parseRpcRequest(raw);
          assert.equal(parsed.ok, true, `request ${envelope.frame.id} (${envelope.frame.method}) should parse`);
          if (parsed.ok) {
            if (parsed.id === "r43" || parsed.id === "r44") {
              assert.equal(parsed.method, "threads.start");
              assert.ok(advertisedFeatures.includes("threads.start"));
              assert.ok(advertisedFeatures.includes("threads.start.new_pane"));
            }
            methodsById.set(parsed.id, parsed.method);
            seenMethods.add(parsed.method);
            normalizedRequests.set(parsed.id, parsed.params);
          }
          break;
        }
        case "result": {
          const method = methodsById.get(envelope.frame.id);
          assert.ok(method, `result ${envelope.frame.id} must follow a known request`);
          if (method === "hello")
            connections.add(parseMethodResult("hello", envelope.frame.result).challenge.connectionId);
          else if (method === "auth")
            advertisedFeatures = parseMethodResult(method, envelope.frame.result).capabilities.features;
          else if (method === "status")
            assert.deepEqual(
              parseMethodResult(method, envelope.frame.result).capabilities.features,
              advertisedFeatures,
            );
          else if (method === "capabilities")
            assert.deepEqual(parseMethodResult(method, envelope.frame.result).features, advertisedFeatures);
          else parseMethodResult(method, envelope.frame.result);
          break;
        }
        case "error": {
          if (connections.has(envelope.frame.id)) {
            assert.ok(!methodsById.has(envelope.frame.id));
            terminalErrors.push(envelope.frame.error.code);
            assert.equal(envelope.frame.error.recovery, "pair");
            assert.equal(envelope.frame.error.effect, "none");
          } else assert.ok(methodsById.has(envelope.frame.id), "expected a matching request or connection ID");
          WireError.parse(envelope.frame.error);
          break;
        }
        case "event": {
          const parsed = parseEvent(envelope.frame.event);
          assert.equal(parsed.known, true, `fixture event ${parsed.type} should be known`);
          seenEvents.add(parsed.type);
          if (parsed.known && parsed.type === "request.opened") {
            const data = parsed.data as { kind: string };
            if (!isKnownEnum(KNOWN_REQUEST_KINDS, data.kind)) {
              assert.equal(data.kind, "future_review");
              sawUnknownKind = true;
            }
          }
          if (parsed.known && parsed.type === "gap") {
            if (parsed.event.readerId === null) sawIndexGap = true;
            else sawThreadGap = true;
          }
          break;
        }
        case "heartbeat": {
          heartbeats++;
          break;
        }
        default: {
          assert.fail("unexpected envelope kind");
        }
      }
    }

    assert.equal(REXLING_V1_METHODS.length, 23);
    assert.deepEqual([...seenMethods].sort(), [...REXLING_V1_METHODS].sort());
    assert.equal(REXLING_V1_EVENT_TYPES.length, 13);
    assert.deepEqual([...seenEvents].sort(), [...REXLING_V1_EVENT_TYPES].sort());
    assert.deepEqual(terminalErrors, ["revoked", "unauthorized"]);
    assert.equal(heartbeats, 1);
    assert.equal(sawUnknownKind, true);
    assert.equal(sawIndexGap, true);
    assert.equal(sawThreadGap, true);

    assert.deepEqual(normalizedRequests.get("r8"), normalizedRequests.get("r9"));
    assert.deepEqual(normalizedRequests.get("r45"), normalizedRequests.get("r46"));
    assert.deepEqual(normalizedRequests.get("r45"), {
      operationId: "aa000000-0000-4000-8000-000000001131",
      provider: "claude",
      project: null,
      placement: { kind: "new_session", label: null },
      selection: { model: null, effort: null, speed: null },
    });
    assert.deepEqual(normalizedRequests.get("r42"), {
      operationId: "aa000000-0000-4000-8000-000000001101",
      provider: "claude",
      project: "/Users/test/Developer/demo",
      placement: { kind: "new_session", label: "Reader · claude" },
      selection: { model: "demo-claude", effort: "high", speed: null },
    });
    assert.deepEqual(normalizedRequests.get("r43"), {
      operationId: "aa000000-0000-4000-8000-000000001111",
      provider: "claude",
      project: "/Users/test/Developer/demo",
      placement: {
        kind: "new_pane",
        sessionId: "session:aa000000-0000-4000-8000-000000001103",
        windowId: "window:aa000000-0000-4000-8000-000000001104",
        splitFrom: "block:aa000000-0000-4000-8000-000000001105",
      },
      selection: { model: null, effort: null, speed: null },
    });
    assert.deepEqual(normalizedRequests.get("r44"), {
      operationId: "aa000000-0000-4000-8000-000000001121",
      provider: "claude",
      project: "/Users/test/Developer/demo",
      placement: {
        kind: "new_pane",
        sessionId: "session:aa000000-0000-4000-8000-000000001103",
        windowId: null,
        splitFrom: null,
      },
      selection: { model: null, effort: null, speed: null },
    });
  });

  it("verifies the Ed25519 challenge test vector and rejects any altered field", () => {
    const decoder = new NdjsonFrameDecoder();
    const frames = decoder.push(rawBytes);
    decoder.finish();

    const r1Result = parseMethodResult("hello", (frames[1] as { result: unknown }).result);
    const r2Req = parseRpcRequest(frames[2]);
    assert.equal(r2Req.ok, true);
    if (!r2Req.ok || r2Req.method !== "auth") assert.fail("expected auth request");

    const challenge: Challenge = r1Result.challenge;
    const payload = buildAuthChallengePayload(challenge);
    const lines = payload.split("\n");
    assert.equal(lines.length, 8);
    assert.equal(payload.endsWith("\n"), false);
    assert.equal(lines[0], AUTH_CHALLENGE_DOMAIN);
    assert.equal(AUTH_CHALLENGE_DOMAIN, "rex-pack.rexling.auth");
    assert.equal(lines[1], "1");
    assert.equal(lines[2], "mac1");
    assert.equal(lines[3], "a1");
    assert.equal(lines[4], "phone1");
    assert.equal(lines[5], "con1");
    assert.equal(lines[6], "PEgoW0XzEB3mIvH3M1hVVFcQKfZTZZIXU4nqJjUMegQ");
    assert.equal(lines[7], "2026-12-27T20:00:10.000Z");

    const sigBytes = decodeBase64Url((r2Req.params as { signature: string }).signature);
    assert.ok(sigBytes && sigBytes.byteLength === 64);
    const publicKey = ed25519PublicKeyFromRawB64u(FIXTURE_ED25519_PUBLIC_KEY_B64U);
    assert.equal(verify(null, buildAuthChallengeBytes(challenge), publicKey, sigBytes), true);

    const mutations: Challenge[] = [
      { ...challenge, version: 2 },
      { ...challenge, hostId: "mac2" },
      { ...challenge, accountId: "a2" },
      { ...challenge, deviceId: "phone2" },
      { ...challenge, connectionId: "con2" },
      { ...challenge, nonce: "QEgoW0XzEB3mIvH3M1hVVFcQKfZTZZIXU4nqJjUMegQ" },
      { ...challenge, expiresAt: "2026-12-27T20:00:11.000Z" },
    ];
    for (const mutated of mutations) {
      assert.equal(verify(null, buildAuthChallengeBytes(mutated), publicKey, sigBytes), false);
    }
    assert.equal(verify(null, Buffer.from(`${payload}\n`, "utf8"), publicKey, sigBytes), false);
    assert.equal(
      verify(null, Buffer.from(payload.replace(AUTH_CHALLENGE_DOMAIN, "other.domain")), publicKey, sigBytes),
      false,
    );

    const fresh = generateKeyPairSync("ed25519");
    const freshSig = sign(null, buildAuthChallengeBytes(challenge), fresh.privateKey);
    assert.equal(verify(null, buildAuthChallengeBytes(challenge), fresh.publicKey, freshSig), true);
  });
});

describe("rexling v1 normalization and strict request validation", () => {
  it("normalizes uppercase UUIDs and omitted-vs-null optional fields without case-folding opaque IDs", () => {
    const sendA = parseRpcRequest({
      id: "Req_Upper-1",
      method: "threads.send",
      params: {
        readerId: "AA000000-0000-4000-8000-000000000201",
        binding: 1,
        operationId: "BB000000-0000-4000-8000-000000000202",
        text: "Hello",
      },
    });
    const sendB = parseRpcRequest({
      id: "Req_Upper-1",
      method: "threads.send",
      params: {
        readerId: "aa000000-0000-4000-8000-000000000201",
        binding: 1,
        operationId: "bb000000-0000-4000-8000-000000000202",
        text: "Hello",
        activeTurnId: null,
      },
    });
    assert.equal(sendA.ok, true);
    assert.equal(sendB.ok, true);
    if (sendA.ok && sendB.ok) {
      assert.equal(sendA.id, "Req_Upper-1");
      assert.deepEqual(sendA.params, sendB.params);
    }

    const usageOmitted = parseRpcRequest({
      id: "u1",
      method: "usage.get",
      params: { provider: "claude", refresh: false },
    });
    const usageNull = parseRpcRequest({
      id: "u1",
      method: "usage.get",
      params: { provider: "claude", refresh: false, thread: null },
    });
    assert.equal(usageOmitted.ok, true);
    assert.equal(usageNull.ok, true);
    if (usageOmitted.ok && usageNull.ok) assert.deepEqual(usageOmitted.params, usageNull.params);

    const listOmitted = parseRpcRequest({ id: "l1", method: "threads.list", params: { limit: 10 } });
    const listNull = parseRpcRequest({
      id: "l1",
      method: "threads.list",
      params: { page: null, limit: 10, startId: null },
    });
    assert.equal(listOmitted.ok, true);
    assert.equal(listNull.ok, true);
    if (listOmitted.ok && listNull.ok) assert.deepEqual(listOmitted.params, listNull.params);
  });

  it("rejects hello anchor field, extra fields, unsupported methods, and invalid inputs", () => {
    const withAnchor = parseRpcRequest({
      id: "h1",
      method: "hello",
      params: {
        versions: [1],
        deviceId: "d1",
        hostId: "h1",
        accountId: "a1",
        clientVersion: "1.0",
        anchor: "block:aa000000-0000-4000-8000-000000000001",
      },
    });
    assert.equal(withAnchor.ok, false);
    if (!withAnchor.ok) assert.equal(withAnchor.error.code, "invalid_request");

    const unknownMethod = parseRpcRequest({ id: "x1", method: "threads.magic", params: {} });
    assert.equal(unknownMethod.ok, false);
    if (!unknownMethod.ok) {
      assert.equal(unknownMethod.id, "x1");
      assert.equal(unknownMethod.error.code, "unsupported_method");
      assert.equal(unknownMethod.error.recovery, "use_terminal");
    }

    const badPaths = [
      "relative/path",
      "/Users/test/../etc",
      "/Users/test/./repo",
      "/Users/test/bad\nline",
      `/${"a".repeat(1023)}`,
    ];
    for (const project of badPaths) {
      const r = parseRpcRequest({
        id: "p1",
        method: "threads.start",
        params: { operationId: "aa000000-0000-4000-8000-000000000001", provider: "claude", project },
      });
      assert.equal(r.ok, false, `path should be rejected: ${JSON.stringify(project)}`);
    }

    const opaqueChoice = parseRpcRequest({
      id: "c1",
      method: "threads.start",
      params: {
        operationId: "aa000000-0000-4000-8000-000000000001",
        provider: "claude",
        selection: { model: "Gemini Neon (High)", effort: "very high" },
      },
    });
    assert.equal(opaqueChoice.ok, true);

    const blankPrompt = parseRpcRequest({
      id: "s1",
      method: "threads.send",
      params: {
        readerId: "aa000000-0000-4000-8000-000000000001",
        binding: 1,
        operationId: "aa000000-0000-4000-8000-000000000002",
        text: "   \n\t  ",
      },
    });
    assert.equal(blankPrompt.ok, false);

    const nulPrompt = parseRpcRequest({
      id: "s2",
      method: "threads.send",
      params: {
        readerId: "aa000000-0000-4000-8000-000000000001",
        binding: 1,
        operationId: "aa000000-0000-4000-8000-000000000002",
        text: "hi\0there",
      },
    });
    assert.equal(nulPrompt.ok, false);

    const exactPrompt = parseRpcRequest({
      id: "s3",
      method: "threads.send",
      params: {
        readerId: "aa000000-0000-4000-8000-000000000001",
        binding: 1,
        operationId: "aa000000-0000-4000-8000-000000000002",
        text: "a".repeat(MAX_PROMPT_BYTES),
      },
    });
    assert.equal(exactPrompt.ok, true);

    const oversizePrompt = parseRpcRequest({
      id: "s4",
      method: "threads.send",
      params: {
        readerId: "aa000000-0000-4000-8000-000000000001",
        binding: 1,
        operationId: "aa000000-0000-4000-8000-000000000002",
        text: "a".repeat(MAX_PROMPT_BYTES + 1),
      },
    });
    assert.equal(oversizePrompt.ok, false);

    const lowHistoryBytes = parseRpcRequest({
      id: "hb1",
      method: "threads.history",
      params: { readerId: "aa000000-0000-4000-8000-000000000001", binding: 1, limit: 10, maxBytes: 262_143 },
    });
    assert.equal(lowHistoryBytes.ok, false);

    const dupAnswers = parseRpcRequest({
      id: "a1",
      method: "requests.answer",
      params: {
        readerId: "aa000000-0000-4000-8000-000000000001",
        binding: 1,
        operationId: "aa000000-0000-4000-8000-000000000002",
        requestId: "aa000000-0000-4000-8000-000000000003",
        seq: 1,
        answers: [
          { id: "q1", value: "Blue" },
          { id: "q1", value: "Gold" },
        ],
      },
    });
    assert.equal(dupAnswers.ok, false);

    const hugeAnswers = parseRpcRequest({
      id: "a2",
      method: "requests.answer",
      params: {
        readerId: "aa000000-0000-4000-8000-000000000001",
        binding: 1,
        operationId: "aa000000-0000-4000-8000-000000000002",
        requestId: "aa000000-0000-4000-8000-000000000003",
        seq: 1,
        answers: [{ id: "q1", value: "x".repeat(MAX_ANSWER_BYTES) }],
      },
    });
    assert.equal(hugeAnswers.ok, false);

    const badSigPadding = parseRpcRequest({
      id: "auth1",
      method: "auth",
      params: { signature: `${"A".repeat(85)}=` },
    });
    assert.equal(badSigPadding.ok, false);

    const nonCanonicalSig = parseRpcRequest({
      id: "auth2",
      method: "auth",
      params: { signature: `${"A".repeat(85)}B` },
    });
    assert.equal(nonCanonicalSig.ok, false);
  });

  it("enforces event invariants and forward-compatible decoding", () => {
    assert.throws(() =>
      parseEvent({
        subscriptionId: "sub1",
        cursor: "c1",
        at: "2026-12-27T20:00:00.000Z",
        type: "warning",
        readerId: null,
        binding: null,
        metaRevision: null,
        data: { code: "w", message: "m" },
      }),
    );

    assert.throws(() =>
      parseEvent({
        subscriptionId: "sub1",
        cursor: "c2",
        at: "2026-12-27T20:00:00.000Z",
        type: "text.delta",
        readerId: "aa000000-0000-4000-8000-000000000001",
        binding: 1,
        metaRevision: 1,
        data: { turnId: "t1", itemId: "i1", baseItemRevision: 2, itemRevision: 2, text: "x" },
      }),
    );

    const futureEvent = parseEvent({
      subscriptionId: "sub1",
      cursor: "c3",
      at: "2026-12-27T20:00:00.000Z",
      type: "future.feature",
      readerId: "aa000000-0000-4000-8000-000000000001",
      binding: 1,
      metaRevision: 5,
      data: { anything: true },
    });
    assert.equal(futureEvent.known, false);
    assert.equal(futureEvent.type, "future.feature");

    const pingWithExtra = parseMethodResult("ping", { at: "2026-12-27T20:00:00.000Z", serverClockSkewMs: 0 });
    assert.equal(pingWithExtra.at, "2026-12-27T20:00:00.000Z");

    assert.throws(() => parseMethodResult("ping", { at: "2026-02-30T20:00:00.000Z" }));
    assert.throws(() => parseWireFrame({ id: "r1", result: {}, error: buildWireError("internal", "err") }));
    assert.throws(() => parseWireFrame({ id: "r1" }));
  });
});

describe("rexling v1 byte caps, truncation, errors, and NDJSON framing", () => {
  it("caps item text by UTF-16 code units and JSON-encoded UTF-8 bytes at grapheme boundaries", () => {
    const short = truncateItemText("Hello world");
    assert.equal(short.truncated, false);
    assert.equal(short.text, "Hello world");

    const longAscii = truncateItemText("a".repeat(MAX_ITEM_TEXT_CODE_UNITS + 500));
    assert.equal(longAscii.truncated, true);
    assert.equal(longAscii.codeUnits, MAX_ITEM_TEXT_CODE_UNITS);
    assert.ok(longAscii.jsonBytes <= MAX_ITEM_TEXT_JSON_BYTES);

    const escapedControls = truncateItemText("\u0001".repeat(50_000));
    assert.equal(escapedControls.truncated, true);
    assert.ok(escapedControls.codeUnits < 40_000);
    assert.ok(escapedControls.jsonBytes <= MAX_ITEM_TEXT_JSON_BYTES);
    assert.equal(jsonByteLength(escapedControls.text), escapedControls.jsonBytes);

    const escapedQuotes = truncateItemText('"'.repeat(150_000));
    assert.equal(escapedQuotes.truncated, true);
    assert.ok(escapedQuotes.jsonBytes <= MAX_ITEM_TEXT_JSON_BYTES);

    const emojiCluster = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}\u200d\u{1F466}";
    const clusterCut = truncateItemText(`ab${emojiCluster}cd`, 5, 100);
    assert.equal(clusterCut.truncated, true);
    assert.equal(clusterCut.text, "ab");
    assert.equal(clusterCut.text.isWellFormed(), true);

    const combiningCut = truncateItemText("ae\u0301z", 2, 100);
    assert.equal(combiningCut.truncated, true);
    assert.equal(combiningCut.text, "a");

    const surrogateCut = truncateItemText("a\u{1F600}b", 2, 100);
    assert.equal(surrogateCut.truncated, true);
    assert.equal(surrogateCut.text, "a");
    assert.equal(surrogateCut.text.isWellFormed(), true);
  });

  it("checks decision payload budget and structured error builders", () => {
    const baseDetail = parseMethodResult("requests.get", {
      requestId: "aa000000-0000-4000-8000-000000000602",
      seq: 1,
      kind: "command",
      turnId: "turn601",
      expiresAt: null,
      title: "Run command",
      reason: null,
      project: "/Users/test/Developer/demo",
      cwd: "/Users/test/Developer/demo",
      method: "Bash",
      command: "echo ok",
      paths: [],
      input: { command: "echo ok" },
      inputComplete: true,
      outsideSandbox: false,
      sandboxEvidence: "provider",
      scope: "call",
      questions: [],
      allowed: ["approve", "deny"],
      blockedReason: null,
    });
    assert.equal(isWithinDecisionBudget(baseDetail), true);
    const oversizedDetail = { ...baseDetail, input: { payload: "x".repeat(MAX_DECISION_BYTES) } };
    assert.equal(isWithinDecisionBudget(oversizedDetail), false);

    const err = buildWireError("stale_request", "x".repeat(MAX_ERROR_MESSAGE_BYTES + 100), {
      operationId: "AA000000-0000-4000-8000-000000000703",
      currentSeq: 2,
    });
    assert.equal(err.recovery, ERROR_CODE_RECOVERY.stale_request);
    assert.equal(err.operationId, "aa000000-0000-4000-8000-000000000703");
    assert.equal(err.currentSeq, 2);
    assert.ok(utf8ByteLength(err.message) <= MAX_ERROR_MESSAGE_BYTES);

    const futureErr = WireError.parse({
      code: "future_error_code",
      message: "Future error",
      effect: "unknown",
      recovery: "future_recovery",
    });
    assert.equal(isKnownEnum(KNOWN_ERROR_RECOVERIES, futureErr.recovery), false);
  });

  it("handles split UTF-8 chunks, coalesced frames, exact size limit, and framing rejections", () => {
    const f1 = { id: "1", method: "ping", params: {} };
    const f2 = { heartbeat: { at: "2026-12-27T20:00:00.000Z" } };
    const unicodeFrame = { id: "2", result: { text: "Reader \u00b7 \u{1F680} \u2603" } };
    const combined = Buffer.concat([encodeNdjsonFrame(f1), encodeNdjsonFrame(f2), encodeNdjsonFrame(unicodeFrame)]);

    const byteByByte = new NdjsonFrameDecoder();
    const out: Record<string, unknown>[] = [];
    for (let i = 0; i < combined.byteLength; i++) {
      out.push(...byteByByte.push(combined.subarray(i, i + 1)));
    }
    byteByByte.finish();
    assert.deepEqual(out, [f1, f2, unicodeFrame]);

    const serialized = serializeNdjsonFrame(f1);
    assert.equal(serialized.endsWith("\n"), true);

    const prefix = '{"p":"';
    const suffix = '"}';
    const exactFill = MAX_FRAME_BYTES - 1 - prefix.length - suffix.length;
    const exactBytes = Buffer.from(`${prefix}${"a".repeat(exactFill)}${suffix}\n`, "utf8");
    assert.equal(exactBytes.byteLength, MAX_FRAME_BYTES);
    const exactDecoder = new NdjsonFrameDecoder();
    assert.equal(exactDecoder.push(exactBytes).length, 1);

    const tooLargeBytes = Buffer.from(`${prefix}${"a".repeat(exactFill + 1)}${suffix}\n`, "utf8");
    assert.equal(tooLargeBytes.byteLength, MAX_FRAME_BYTES + 1);
    assert.throws(
      () => new NdjsonFrameDecoder().push(tooLargeBytes),
      (e: unknown) => e instanceof NdjsonFramingError && e.code === "frame_too_large" && e.reason === "oversize",
    );

    assert.throws(
      () => new NdjsonFrameDecoder(64).push(Buffer.alloc(64, 0x61)),
      (e: unknown) => e instanceof NdjsonFramingError && e.code === "frame_too_large" && e.reason === "oversize",
    );

    const bomFrame = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}\n', "utf8")]);
    assert.throws(
      () => new NdjsonFrameDecoder().push(bomFrame),
      (e: unknown) => e instanceof NdjsonFramingError && e.reason === "bom",
    );

    assert.throws(
      () => new NdjsonFrameDecoder().push(Buffer.from([0x7b, 0xff, 0x7d, 0x0a])),
      (e: unknown) => e instanceof NdjsonFramingError && e.reason === "invalid_utf8",
    );

    assert.throws(
      () => new NdjsonFrameDecoder().push(Buffer.from("\n", "utf8")),
      (e: unknown) => e instanceof NdjsonFramingError && e.reason === "empty_line",
    );

    assert.throws(
      () => new NdjsonFrameDecoder().push(Buffer.from('{"a":1}\r\n', "utf8")),
      (e: unknown) => e instanceof NdjsonFramingError && e.reason === "cr_disallowed",
    );

    assert.throws(
      () => parseNdjsonLineBytes(Buffer.from('{"bad":"\\uD800"}', "utf8")),
      (e: unknown) => e instanceof NdjsonFramingError && e.reason === "invalid_unicode",
    );

    assert.throws(
      () => parseNdjsonLineBytes(Buffer.from('{"huge":1e400}', "utf8")),
      (e: unknown) => e instanceof NdjsonFramingError && e.reason === "non_finite_number",
    );

    assert.throws(
      () => parseNdjsonLineBytes(Buffer.from("[1,2,3]", "utf8")),
      (e: unknown) => e instanceof NdjsonFramingError && e.reason === "not_object",
    );

    assert.throws(
      () => parseNdjsonLineBytes(Buffer.from("{broken", "utf8")),
      (e: unknown) => e instanceof NdjsonFramingError && e.reason === "malformed_json",
    );

    const trailing = new NdjsonFrameDecoder();
    assert.deepEqual(trailing.push(Buffer.from('{"partial":true}', "utf8")), []);
    assert.throws(
      () => trailing.finish(),
      (e: unknown) => e instanceof NdjsonFramingError && e.reason === "incomplete_line",
    );
  });
});
