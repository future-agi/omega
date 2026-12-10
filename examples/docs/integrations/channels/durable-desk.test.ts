import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createGatewayRunner } from "@omega/gateway";
import { replyExchange, withReplay } from "@omega/core/testing";
import { createDurableBrain } from "./durable-desk.ts";

const message = (chatId: string, text: string, messageId: string) => ({
  source: { platform: "echo", chatId, userId: chatId, chatType: "dm" as const },
  text,
  messageId
});

test("a new process over the same file recalls the earlier turn of the same session, and only that session", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-durable-desk-"));
  const file = path.join(dir, "memory.json");
  try {
    const exchanges = [
      replyExchange("openai:gpt-4o-mini", { id: "01", text: "Sorry: I have flagged INV-2207 for a refund." }),
      replyExchange("openai:gpt-4o-mini", { id: "02", text: "You mentioned invoice INV-2207." }),
      replyExchange("openai:gpt-4o-mini", { id: "03", text: "Which invoice do you mean?" })
    ];
    const { requests } = await withReplay({ exchanges }, async () => {
      const before = createGatewayRunner({ brain: createDurableBrain(file), authorize: () => true });
      await before.handle(message("cust-1", "Invoice INV-2207 was charged twice.", "m1"));
      const after = createGatewayRunner({ brain: createDurableBrain(file), authorize: () => true }); // a restart
      await after.handle(message("cust-1", "Which invoice did I mention?", "m2"));
      await after.handle(message("cust-2", "Which invoice did I mention?", "m3"));
    });
    assert.match(requests[1]!.view.system, /INV-2207/, "the restarted desk recalls the first turn");
    assert.deepEqual(requests[1]!.view.messages.map((m) => m.text), ["Which invoice did I mention?"]);
    assert.doesNotMatch(requests[2]!.view.system, /INV-2207/, "another session key recalls nothing of it");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
