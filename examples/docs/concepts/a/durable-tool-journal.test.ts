// With a durable journal, a tool call that already succeeded under the same run id is replayed
// from the journal: the tool body does not run again, and the model reads the recorded result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./durable-tool-journal.ts";
import { RECORDED, main as output } from "./durable-tool-journal-output.ts";

const MODEL = "openai:gpt-4o-mini";

test("the second run's charge is answered from the journal, so the card is charged once", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await output();

  assert.deepEqual(result.charges, ["42"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'first run:  {"orderId":"42","charged":30,"receipt":"rcpt-1"}',
    'second run: {"orderId":"42","charged":30,"receipt":"rcpt-1"}',
    "times the card was charged: 1"
  ]);
  // The model on the second run read the first run's receipt.
  assert.match(requests[3]!.view.toolResults[0]!.output, /rcpt-1/);
  assert.equal(result.again.toolResults[0]!.ok, true);
});

test("without the journal, the same two runs charge the card twice", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runAgent, tool } = await import("@omega/core");
  let charged = 0;
  const chargeCard = tool({
    name: "charge_card",
    description: "Charge the customer's card for an order.",
    inputSchema: { orderId: "string", amount: "number" },
    execute: () => ({ receipt: `rcpt-${++charged}` })
  });
  const agent = { name: "Checkout", instructions: "Charge it.", model: MODEL, tools: [chargeCard] };
  const charge = { name: "charge_card", arguments: { orderId: "42", amount: 30 } };
  const exchanges = [
    replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", ...charge }] }),
    replyExchange(MODEL, { id: "02", text: "Charged." }),
    replyExchange(MODEL, { id: "03", toolCalls: [{ id: "call_02", ...charge }] }),
    replyExchange(MODEL, { id: "04", text: "Charged." }, { toolResultIncludes: ["rcpt-2"] })
  ];
  await withReplay({ exchanges }, async () => {
    await runAgent(agent, "Charge order 42: 30 dollars.");
    await runAgent(agent, "Charge order 42: 30 dollars.");
  });
  assert.equal(charged, 2);
});

test("the replayed result is marked replayed and keys on the call's name and arguments", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, example);
  const [first, again] = [result.first.toolResults[0]!, result.again.toolResults[0]!];
  assert.equal(first.metadata?.replayed, undefined);
  assert.equal(again.metadata?.replayed, true);
  assert.equal(again.metadata?.journalStepId, first.metadata?.journalStepId, "same tool, same arguments, same step");
  assert.equal(again.id, "call_02", "the replayed result answers the new call");
});

test("a call that did not succeed stays open in the journal, and repeating it fails the run", async (t) => {
  t.mock.method(console, "log", () => {});
  const { InMemoryOmegaDurableTaskJournalStore, runAgent, tool } = await import("@omega/core");
  let attempts = 0;
  const chargeCard = tool({
    name: "charge_card",
    description: "Charge the customer's card for an order.",
    inputSchema: { orderId: "string", amount: "number" },
    execute: () => {
      attempts += 1;
      throw new Error("card network timed out");
    }
  });
  const agent = { name: "Checkout", instructions: "Charge it.", model: MODEL, tools: [chargeCard] };
  const journal = { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "checkout-order-42" };
  const charge = { name: "charge_card", arguments: { orderId: "42", amount: 30 } };
  const exchanges = [
    replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", ...charge }] }),
    replyExchange(MODEL, { id: "02", text: "The charge failed." }, { toolResultIncludes: ["card network timed out"] }),
    replyExchange(MODEL, { id: "03", toolCalls: [{ id: "call_02", ...charge }] })
  ];
  await withReplay({ exchanges }, async () => {
    const first = await runAgent(agent, "Charge order 42: 30 dollars.", { journal });
    assert.equal(first.toolResults[0]!.ok, false);
    await assert.rejects(
      runAgent(agent, "Charge order 42: 30 dollars.", { journal }),
      /Durable tool step tool-[0-9a-f]+-1 is started; its external effect is indeterminate, so Omega will not execute it again\./
    );
  });
  assert.equal(attempts, 1, "the second run did not call the tool");
});
