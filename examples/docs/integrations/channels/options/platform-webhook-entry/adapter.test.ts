import assert from "node:assert/strict";
import { test } from "node:test";
import { createGatewayRunner, createGatewayWebhookRegistry, decodeEchoBody, signHmacHeader } from "@omega/gateway";
import { main } from "./adapter.ts";

test("no adapter: 200 with the reply; adapter: 202 accepted for every outcome, and the reply goes out through it in the background", async () => {
  const { inline, viaAdapter, deniedViaAdapter, outbox } = await main();
  assert.deepEqual(inline, { status: 200, body: { ok: true, status: "ok", sessionKey: "echo:dm:c1", reply: "You said hi." } });
  assert.deepEqual(viaAdapter, { status: 202, body: { ok: true, status: "accepted" } });
  assert.deepEqual(deniedViaAdapter, { status: 202, body: { ok: true, status: "accepted" } });
  assert.deepEqual(outbox, ["c1: You said hi."]);
});

test("with ackFirst: false the same adapter entry answers with the outcome", async () => {
  const sent: string[] = [];
  const registry = createGatewayWebhookRegistry({
    runner: createGatewayRunner({ brain: { runTurn: async () => "ok" }, authorize: (source) => source.userId !== "blocked" })
  });
  registry.register({
    platform: "push",
    secret: "s",
    ackFirst: false,
    decode: (rawBody) => {
      const event = decodeEchoBody(rawBody);
      return { ...event, source: { ...event.source, platform: "push" } };
    },
    adapter: { platform: "push", maxMessageLength: 1000, async send(chatId, content) { sent.push(`${chatId}: ${content}`); return { success: true }; } }
  });
  const post = (payload: object) => {
    const rawBody = JSON.stringify(payload);
    return registry.handle({ platform: "push", rawBody, header: () => signHmacHeader("s", rawBody) });
  };
  assert.deepEqual((await post({ chatId: "c1", text: "hi" })).body, { ok: true, status: "delivered", sessionKey: "push:dm:c1" });
  assert.deepEqual((await post({ chatId: "c2", userId: "blocked", text: "hi" })).body, { ok: false, status: "denied", sessionKey: "push:dm:c2" });
  assert.deepEqual(sent, ["c1: ok"]);
});
