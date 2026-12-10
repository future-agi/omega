import assert from "node:assert/strict";
import { test } from "node:test";
import { createGatewayRunner, createGatewayWebhookRegistry, decodeEchoBody } from "@omega/gateway";
import { main } from "./handshakes.ts";

test("intercept answers a signed handshake directly; an unsigned one never reaches it", async () => {
  const { signedPing, unsignedPing } = await main();
  assert.deepEqual(signedPing, { status: 200, body: { pong: "n-7" } });
  assert.deepEqual(unsignedPing, { status: 401, body: { ok: false, reason: "invalid_signature" } });
});

test("handleChallenge answers the GET handshake as text, 403 when verifyChallenge declines, 404 for no platform", async () => {
  const { getOk, getWrongToken, getUnknown } = await main();
  assert.deepEqual(getOk, { status: 200, text: "c-42" });
  assert.deepEqual(getWrongToken, { status: 403, body: { ok: false, reason: "challenge_failed" } });
  assert.deepEqual(getUnknown, { status: 404, body: { ok: false, reason: "unknown_platform", platform: "sms" } });
});

test("a platform with no verifyChallenge answers 400", () => {
  const registry = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: { runTurn: async () => "" } }) });
  registry.register({ platform: "echo", secret: "s", decode: decodeEchoBody });
  assert.deepEqual(registry.handleChallenge({ platform: "echo", query: () => undefined }), {
    status: 400, body: { ok: false, reason: "no_challenge_for_platform" }
  });
});
