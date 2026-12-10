import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./event.ts";

test("the source makes the session key; the message id makes the redelivery a duplicate", async () => {
  const { first, again } = await main();
  assert.deepEqual(first, {
    status: "ok",
    sessionKey: "support-chat:group:room-3:u:U7:t:ticket-88",
    reply: "Noted: I will check the refund."
  });
  assert.deepEqual(again, { status: "duplicate", sessionKey: "support-chat:group:room-3:u:U7:t:ticket-88" });
});

test("the brain gets the source whole and the message id as dedupeKey; replyToMessageId goes nowhere", async () => {
  const { seen } = await main();
  assert.deepEqual(seen, [
    {
      sessionKey: "support-chat:group:room-3:u:U7:t:ticket-88",
      source: { platform: "support-chat", chatId: "room-3", userId: "U7", userName: "Ana", chatType: "group", threadId: "ticket-88" },
      text: "Any news on my refund?",
      dedupeKey: "msg-501"
    }
  ]);
  assert.doesNotMatch(JSON.stringify(seen), /msg-499/);
});
