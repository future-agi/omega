// sendTo and broadcast options: where intent, topic and conversationId end up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./send-options.ts";

export const EXPECTED = [
  "asked: negotiation to coder, conversation pr-12-thread",
  "told: status to broadcast",
  "topics on the transport: pr-12, (none)",
  "reviewer's mailbox copy: negotiation, conversation undefined"
];

test("intent, topic and conversationId", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.deepEqual(result.asked, { intent: "negotiation", to: "coder", conversationId: "pr-12-thread" },
    "the returned message names the first addressee");
  assert.deepEqual(result.told, { intent: "status", to: "broadcast" });
  assert.deepEqual(result.topics, ["pr-12", "(none)"]);
  assert.equal(result.mailboxIntent, "negotiation", "the absent reviewer's mailbox copy keeps the intent");
  assert.equal(result.mailboxConversation, undefined, "but not the conversation id");
});
