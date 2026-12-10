import assert from "node:assert/strict";
import { test } from "node:test";
import { createTelegramAdapter } from "@omega/gateway";
import { withPlatformApis } from "../../platform-fake.ts";
import { main } from "./adapter.ts";

test("every call goes through the injected fetch, to a URL that carries the token", async () => {
  const { result, calls } = await withPlatformApis(() => main("123456:demo-token"));
  assert.deepEqual(result.log, [
    "https://api.telegram.org/bot<token>/sendMessage",
    "https://api.telegram.org/bot<token>/editMessageText",
    "https://api.telegram.org/bot<token>/sendChatAction"
  ]);
  assert.deepEqual(result.sent, { success: true, messageId: "101" });
  assert.deepEqual(result.edited, { success: true, messageId: "101" });
  assert.equal(result.maxMessageLength, 4096);
  assert.deepEqual(calls[0]!.body, { chat_id: "42", text: "Checking order 88...", reply_parameters: { message_id: 17 } });
  assert.deepEqual(calls[1]!.body, { chat_id: "42", message_id: 101, text: "Order 88 left today." });
});

test("a refused send is success: false with Telegram's description; nothing throws", async () => {
  const { result } = await withPlatformApis(() => main("123456:demo-token"), { failSends: true });
  assert.deepEqual(result.sent, { success: false, error: "Forbidden: bot was blocked by the user", retryable: false });
});

test("an edit that Telegram answers 'message is not modified' counts as success", async () => {
  const telegram = createTelegramAdapter({
    botToken: "t",
    fetch: async () => Response.json({ ok: false, error_code: 400, description: "Bad Request: message is not modified" })
  });
  assert.deepEqual(await telegram.edit!("42", "5", "same text"), { success: true, messageId: "5" });
});
