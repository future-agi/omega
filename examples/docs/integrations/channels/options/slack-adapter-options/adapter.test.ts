import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlatformApis } from "../../platform-fake.ts";
import { main } from "./adapter.ts";

test("send posts with the bot token as a bearer token; edit updates by ts; the reply-to id is not sent", async () => {
  const { result, calls } = await withPlatformApis(() => main("xoxb-demo"));
  assert.deepEqual(result.apis, ["/api/chat.postMessage", "/api/chat.update"]);
  assert.deepEqual(calls.map((c) => c.headers.authorization), ["Bearer <redacted>", "Bearer <redacted>"]);
  assert.deepEqual(calls[0]!.body, { channel: "C0SUPPORT", text: "Checking order 88..." });
  assert.equal(result.sent.success, true);
  assert.deepEqual(calls[1]!.body, { channel: "C0SUPPORT", ts: result.sent.messageId, text: "Order 88 left today." });
  assert.equal(result.maxMessageLength, 3900);
  assert.equal(result.canType, false);
});

test("an error from Slack is success: false with Slack's error code", async () => {
  const { result } = await withPlatformApis(() => main("xoxb-demo"), { failSends: true });
  assert.deepEqual(result.sent, { success: false, error: "channel_not_found", retryable: false });
});
