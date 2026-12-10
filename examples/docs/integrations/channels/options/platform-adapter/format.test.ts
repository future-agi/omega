import assert from "node:assert/strict";
import { test } from "node:test";
import { chunkMessage } from "@omega/gateway";
import { main } from "./format.ts";

test("the reply is cut by whole lines to maxMessageLength, then formatMessage runs on each piece, each a reply to the message", async () => {
  const sent = await main();
  assert.deepEqual(sent, [
    { chatId: "+15550100", content: "Order 88 ships today.", replyTo: "sms-7" },
    { chatId: "+15550100", content: "Tracking: ZX-4410-8812.", replyTo: "sms-7" }
  ]);
  assert.ok(sent.every((message) => message.content.length <= 30));
});

test("a line longer than maxMessageLength is cut", () => {
  assert.deepEqual(chunkMessage("abcdefghij", 4), ["abcd", "efgh", "ij"]);
});

test("an adapter with edit whose send returns no messageId: every progress update and the final reply are new messages", async () => {
  const { createGatewayRunner, deliverStreaming } = await import("@omega/gateway");
  const sent: string[] = [];
  const edited: string[] = [];
  const adapter = {
    platform: "pager",
    maxMessageLength: 100,
    async send(_chatId: string, content: string) { sent.push(content); return { success: true }; },
    async edit(_chatId: string, _messageId: string, content: string) { edited.push(content); return { success: true }; }
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  const runner = createGatewayRunner({
    authorize: () => true,
    brain: {
      async runTurn({ onProgress }) {
        onProgress?.("Checking");
        await tick();
        onProgress?.("Checking the depot");
        await tick();
        return "Order 88 ships today.";
      }
    }
  });
  const event = { source: { platform: "pager", chatId: "p1", userId: "u1", chatType: "dm" as const }, text: "where?", messageId: "m1" };
  await deliverStreaming({ adapter, runner, event });
  assert.deepEqual(sent, ["Checking", "Checking the depot", "Order 88 ships today."]);
  assert.deepEqual(edited, [], "with no messageId there is nothing to edit");
});

test("runner.handle(event, { onProgress }) hands your own callback to the brain", async () => {
  const { createGatewayRunner } = await import("@omega/gateway");
  const progress: string[] = [];
  const runner = createGatewayRunner({
    authorize: () => true,
    brain: { async runTurn({ onProgress }) { onProgress?.("half"); return "done"; } }
  });
  const event = { source: { platform: "pager", chatId: "p1", userId: "u1", chatType: "dm" as const }, text: "go" };
  const result = await runner.handle(event, { onProgress: (partial) => { progress.push(partial); } });
  assert.deepEqual([progress, result.reply], [["half"], "done"]);
});
