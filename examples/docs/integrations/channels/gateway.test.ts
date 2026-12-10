// The gateway runner in front of a real agent run (OpenAI's wire format, replayed): one admitted
// customer, one redelivery, one stranger. The model sees the earlier turn because the brain keeps a
// conversation per session key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as output, RECORDED } from "./gateway-output.ts";
import { main } from "./gateway.ts";
import { createSupportBrain } from "./support-desk.ts";

test("the runner answers the customer, drops the redelivery and denies the stranger", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await output();

  assert.deepEqual(result.map((r) => r.status), ["ok", "duplicate", "ok", "denied"]);
  assert.deepEqual(result.map((r) => r.sessionKey), ["echo:dm:cust-1", "echo:dm:cust-1", "echo:dm:cust-1", "echo:dm:c-9"]);
  assert.equal(requests.length, RECORDED.length, "only the two admitted, new messages reach the model");
  // The second model call carries the first exchange: the brain's history for echo:dm:cust-1.
  assert.deepEqual(requests[1]!.view.messages.map((m) => `${m.role}: ${m.text}`), [
    "user: Invoice INV-2207 was charged twice.",
    "assistant: Sorry about that: I have flagged INV-2207 for a refund of the second charge.",
    "user: Which invoice did I mention?"
  ]);
  assert.equal(requests[0]!.view.system, "Answer customers in one sentence.");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "ok        echo:dm:cust-1 Sorry about that: I have flagged INV-2207 for a refund of the second charge.",
    "duplicate echo:dm:cust-1",
    "ok        echo:dm:cust-1 You mentioned invoice INV-2207.",
    "denied    echo:dm:c-9"
  ]);
});

test("gateway.ts itself runs the same four messages against the same replies", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, main);
  assert.equal(result.at(-1)!.reply, undefined, "a denied sender gets no reply from authorize");
});

test("the support-desk brain keeps one conversation per session key", async () => {
  const exchanges = [
    replyExchange(MODELS.openai, { id: "01", text: "Flagged." }),
    replyExchange(MODELS.openai, { id: "02", text: "Which invoice?" })
  ];
  const { requests } = await withReplay({ exchanges }, async () => {
    const brain = createSupportBrain();
    const source = { platform: "slack", chatId: "C1", userId: "U1", chatType: "group" } as const;
    await brain.runTurn({ sessionKey: "a", source, text: "Invoice INV-2207 was charged twice." });
    return brain.runTurn({ sessionKey: "b", source, text: "Which invoice did I mention?" });
  });
  assert.deepEqual(requests[1]!.view.messages.map((m) => m.text), ["Which invoice did I mention?"], "session b starts empty");
});
