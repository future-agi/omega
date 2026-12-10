// The WhatsApp adapter's real code against a stand-in for the Cloud API (platform-fake.ts), and the
// agent's model call against a recorded OpenAI reply.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WHATSAPP_GRAPH_API_VERSION, WHATSAPP_PLATFORM, decodeWhatsAppMessages, signHmacHeader } from "@omega/gateway";
import { CONFIG, main as output, RECORDED } from "./whatsapp-output.ts";
import { main as requests } from "./whatsapp-requests.ts";
import { createWhatsAppWebhook } from "./whatsapp.ts";
import { withReplay } from "@omega/core/testing";
import { withPlatformApis } from "./platform-fake.ts";

test("the GET check echoes the challenge; a message is answered from the business number; a receipt is ignored", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, calls } = await output();
  assert.deepEqual(result, {
    subscribe: { status: 200, text: "1158201444" },
    message: { status: 202, body: { ok: true, status: "accepted" } },
    receipt: { status: 200, body: { ok: true, ignored: true } }
  });
  assert.deepEqual(calls.map((c) => [new URL(c.url).pathname, c.headers.authorization, c.body]), [
    [`/${WHATSAPP_GRAPH_API_VERSION}/1098765432/messages`, "Bearer <redacted>", {
      messaging_product: "whatsapp", recipient_type: "individual", to: "15550100", type: "text",
      text: { body: "Yes: order 88 left the warehouse this morning." }, context: { message_id: "wamid.A1" }
    }]
  ]);
  assert.equal(log.mock.calls.length, 4);
});

test("a wrong verify token gets 403; a body signed with another secret gets 401", async (t) => {
  t.mock.method(console, "log", () => {});
  const registry = createWhatsAppWebhook(CONFIG);
  const wrong = registry.handleChallenge({ platform: WHATSAPP_PLATFORM, query: (n) => ({ "hub.mode": "subscribe", "hub.verify_token": "nope", "hub.challenge": "1" } as Record<string, string>)[n] });
  assert.deepEqual(wrong, { status: 403, body: { ok: false, reason: "challenge_failed" } });
  const rawBody = JSON.stringify({ entry: [] });
  const forged = await registry.handle({ platform: WHATSAPP_PLATFORM, rawBody, header: () => signHmacHeader("another-secret", rawBody) });
  assert.equal(forged.status, 401);
});

test("every text message of a delivery is read, in order; other types are skipped", () => {
  const body = (messages: object[]) => JSON.stringify({ entry: [{ changes: [{ value: { messages } }] }] });
  const text = (id: string, said: string) => ({ from: "1555", id, type: "text", text: { body: said } });
  assert.deepEqual(decodeWhatsAppMessages(body([text("a", "first"), text("b", "second")])).map((m) => m.text), ["first", "second"]);
  assert.deepEqual(decodeWhatsAppMessages(body([{ from: "1555", id: "c", type: "image" }, text("d", "kept")])).map((m) => m.text), ["kept"]);
  assert.equal(decodeWhatsAppMessages(body([text("e", "hi")]))[0]!.source.chatType, "dm");
});

test("whatsapp-requests.ts runs the handshake and both deliveries against any configuration", async (t) => {
  t.mock.method(console, "log", () => {});
  const config = { ...CONFIG, appSecret: "another-app-secret", verifyToken: "another-token" };
  const { result } = await withReplay({ exchanges: RECORDED }, () => withPlatformApis(() => requests(config)));
  assert.deepEqual([result.result.subscribe.status, result.result.message.status, result.result.receipt.status], [200, 202, 200]);
});
