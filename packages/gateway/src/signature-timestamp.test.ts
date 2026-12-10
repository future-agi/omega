import { describe, expect, it } from "vitest";
import { createGatewayRunner } from "./runner.js";
import { signHmacHeader, signTimestampedRequest, verifyTimestampedSignature, GATEWAY_TIMESTAMP_HEADER } from "./signature.js";
import { createGatewayWebhookRegistry, GATEWAY_SIGNATURE_HEADER } from "./webhook-registry.js";
import { decodeEchoBody, ECHO_PLATFORM } from "./adapters/echo.js";

const SECRET = "echo-secret";
const NOW = 1_800_000_000_000;

function accessor(map: Record<string, string>) {
  return (name: string) => map[name.toLowerCase()];
}

describe("timestamped echo signatures", () => {
  const body = JSON.stringify({ chatId: "c1", text: "hi" });

  it("accepts a fresh timestamped request and rejects an old replay, a future stamp and a body-only signature", () => {
    const fresh = signTimestampedRequest(SECRET, body, NOW);
    expect(verifyTimestampedSignature(SECRET, body, accessor(fresh), { now: () => NOW + 60_000 })).toBe(true);
    // Replayed ten minutes later: outside the five-minute window.
    expect(verifyTimestampedSignature(SECRET, body, accessor(fresh), { now: () => NOW + 10 * 60_000 })).toBe(false);
    expect(verifyTimestampedSignature(SECRET, body, accessor(fresh), { now: () => NOW - 10 * 60_000 })).toBe(false);
    // A legacy body-only signature has no timestamp.
    expect(verifyTimestampedSignature(SECRET, body, accessor({ [GATEWAY_SIGNATURE_HEADER]: signHmacHeader(SECRET, body) }), { now: () => NOW })).toBe(false);
    // Moving the stamp forward breaks the signature.
    const moved = { ...fresh, [GATEWAY_TIMESTAMP_HEADER]: String(Math.floor(NOW / 1000) + 600) };
    expect(verifyTimestampedSignature(SECRET, body, accessor(moved), { now: () => NOW + 600_000 })).toBe(false);
  });

  it("an entry with replayWindowSec refuses a replayed request even when it carries no messageId", async () => {
    let t = NOW;
    const registry = createGatewayWebhookRegistry({
      runner: createGatewayRunner({ brain: { runTurn: async ({ text }) => text }, authorize: () => true }),
      now: () => t
    });
    registry.register({ platform: ECHO_PLATFORM, secret: SECRET, decode: decodeEchoBody, replayWindowSec: 300 });
    const headers = signTimestampedRequest(SECRET, body, t);
    const send = () => registry.handle({ platform: ECHO_PLATFORM, rawBody: body, header: accessor(headers) });
    expect((await send()).status).toBe(200);
    t += 10 * 60_000;
    expect(await send()).toEqual({ status: 401, body: { ok: false, reason: "invalid_signature" } });
    // A body-only signature is refused on such an entry.
    const legacy = await registry.handle({ platform: ECHO_PLATFORM, rawBody: body, header: accessor({ [GATEWAY_SIGNATURE_HEADER]: signHmacHeader(SECRET, body) }) });
    expect(legacy.status).toBe(401);
  });

  it("an echo entry with replayWindowSec: 0 accepts body-only signatures (the unsafe opt-out)", async () => {
    const registry = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: { runTurn: async ({ text }) => text }, authorize: () => true }) });
    registry.register({ platform: ECHO_PLATFORM, secret: SECRET, decode: decodeEchoBody, replayWindowSec: 0 });
    const result = await registry.handle({ platform: ECHO_PLATFORM, rawBody: body, header: accessor({ [GATEWAY_SIGNATURE_HEADER]: signHmacHeader(SECRET, body) }) });
    expect(result.status).toBe(200);
  });
});
