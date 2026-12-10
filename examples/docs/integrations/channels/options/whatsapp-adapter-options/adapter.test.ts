import assert from "node:assert/strict";
import { test } from "node:test";
import { WHATSAPP_GRAPH_API_VERSION } from "@omega/gateway";
import { withPlatformApis } from "../../platform-fake.ts";
import { main } from "./adapter.ts";

test("send posts a text message from the business number, with the access token as a bearer token", async () => {
  const { result, calls } = await withPlatformApis(() => main("EAAG-demo"));
  assert.deepEqual(result.urls, [`https://graph.facebook.com/${WHATSAPP_GRAPH_API_VERSION}/1098765432/messages`]);
  assert.equal(calls[0]!.headers.authorization, "Bearer <redacted>");
  assert.deepEqual(calls[0]!.body, {
    messaging_product: "whatsapp", recipient_type: "individual", to: "15550100", type: "text",
    text: { body: "Order 88 left the warehouse today." }
  });
  assert.deepEqual(result.sent, { success: true, messageId: "wamid.docs101" });
  assert.deepEqual([result.maxMessageLength, result.canEdit, result.canType], [4096, false, false]);
});

test("a Cloud API error is success: false with its message", async () => {
  const { result } = await withPlatformApis(() => main("EAAG-demo"), { failSends: true });
  assert.deepEqual(result.sent, { success: false, error: "(#131047) Re-engagement message", retryable: false });
});
