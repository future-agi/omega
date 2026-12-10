import assert from "node:assert/strict";
import { test } from "node:test";
import { chunkMessage, createGatewayRunner, deliverStreaming, type PlatformAdapter } from "@omega/gateway";
import { main } from "./deliver-streaming.ts";

test("the first partial is sent, then edited into the first chunk; the overflow goes as a new message", async () => {
  const { result, screen, log } = await main();
  assert.equal(result.status, "ok");
  assert.deepEqual(screen, ["Order 88 left the warehouse today.", "Tracking: ZX-4410-8812, arriving Friday."]);
  assert.equal(log[0], "typing");
  assert.equal(log[1], 'send "Checking your order"');
  assert.equal(log.at(-1), 'send "Tracking: ZX-4410-8812, arriving Friday."');
});

test("chunkMessage packs whole lines up to the limit and hard-splits a longer line", () => {
  assert.deepEqual(chunkMessage("ab\ncd\nef", 5), ["ab\ncd", "ef"]);
  assert.deepEqual(chunkMessage("abcdefgh", 3), ["abc", "def", "gh"]);
});

test("a failed final edit sends every chunk fresh, so the answer is not lost", async () => {
  const sent: string[] = [];
  const adapter: PlatformAdapter = {
    platform: "demo",
    maxMessageLength: 100,
    send: async (_chat, content) => { sent.push(content); return { success: true, messageId: "0" }; },
    edit: async () => ({ success: false, error: "429" })
  };
  const runner = createGatewayRunner({
    authorize: () => true,
    brain: { runTurn: async ({ onProgress }) => { onProgress?.("..."); return "final answer"; } }
  });
  await deliverStreaming({ adapter, runner, event: { source: { platform: "demo", chatId: "c", userId: "u", chatType: "dm" }, text: "q" } });
  assert.deepEqual(sent, ["...", "final answer"]);
});

test("an adapter without edit gets one final message and the brain gets no onProgress", async () => {
  const sent: string[] = [];
  let progress: unknown = "unset";
  const adapter: PlatformAdapter = {
    platform: "demo",
    maxMessageLength: 100,
    send: async (_chat, content) => { sent.push(content); return { success: true } ; }
  };
  const runner = createGatewayRunner({
    authorize: () => true,
    brain: { runTurn: async ({ onProgress }) => { progress = onProgress; return "only this"; } }
  });
  await deliverStreaming({ adapter, runner, event: { source: { platform: "demo", chatId: "c", userId: "u", chatType: "dm" }, text: "q" } });
  assert.deepEqual(sent, ["only this"]);
  assert.equal(progress, undefined);
});

test("a denied sender sees no typing indicator, and nothing is sent", async () => {
  const log: string[] = [];
  const adapter: PlatformAdapter = {
    platform: "demo",
    maxMessageLength: 100,
    send: async (_chat, content) => { log.push(`send ${content}`); return { success: true }; },
    typing: async () => { log.push("typing"); }
  };
  const runner = createGatewayRunner({ brain: { runTurn: async () => "never" } });
  const result = await deliverStreaming({ adapter, runner, event: { source: { platform: "demo", chatId: "c", userId: "u", chatType: "dm" }, text: "q" } });
  assert.equal(result.status, "denied");
  assert.deepEqual(log, []);
});
