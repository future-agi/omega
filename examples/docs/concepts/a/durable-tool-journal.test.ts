// With a durable journal, a tool call that already succeeded under the same run id is replayed
// from the journal: the tool body does not run again, and the model reads the recorded result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./durable-tool-journal.ts";
import { RECORDED, main as output } from "./durable-tool-journal-output.ts";

const MODEL = "openai:gpt-6-luna";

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

/** A charge that always fails, under one journal. */
async function failingCharge() {
  const { InMemoryOmegaDurableTaskJournalStore, runAgent, tool } = await import("@omega/core");
  const attempts: string[] = [];
  const chargeCard = tool({
    name: "charge_card",
    description: "Charge the customer's card for an order.",
    inputSchema: { orderId: "string", amount: "number" },
    execute: ({ orderId }) => {
      attempts.push(String(orderId));
      throw new Error("card network timed out");
    }
  });
  const agent = { name: "Checkout", instructions: "Charge it.", model: MODEL, tools: [chargeCard] };
  const journal = { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "checkout-order-42" };
  return { runAgent, agent, journal, attempts };
}

const charge = { name: "charge_card", arguments: { orderId: "42", amount: 30 } };
const FAILED = { toolResultIncludes: ["card network timed out"] };

test("a call whose tool returned a failure is answered from the journal: the model reads the failure again", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runAgent, agent, journal, attempts } = await failingCharge();
  const exchanges = [
    replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", ...charge }] }),
    replyExchange(MODEL, { id: "02", text: "The charge failed." }, FAILED),
    replyExchange(MODEL, { id: "03", toolCalls: [{ id: "call_02", ...charge }] }),
    replyExchange(MODEL, { id: "04", text: "The charge failed." }, FAILED)
  ];
  await withReplay({ exchanges }, async () => {
    const first = await runAgent(agent, "Charge order 42: 30 dollars.", { journal });
    const again = await runAgent(agent, "Charge order 42: 30 dollars.", { journal });
    assert.equal(first.toolResults[0]!.ok, false);
    assert.equal(again.toolResults[0]!.ok, false);
    assert.equal(again.toolResults[0]!.error, first.toolResults[0]!.error);
    assert.equal(again.toolResults[0]!.metadata?.replayed, true);
  });
  assert.deepEqual(attempts, ["42"], "the second run did not call the tool");
});

test("a call whose error ended the run stays open in the journal, and repeating it fails the run", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runAgent, agent, journal, attempts } = await failingCharge();
  const exchanges = [
    replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", ...charge }] }),
    replyExchange(MODEL, { id: "02", toolCalls: [{ id: "call_02", ...charge }] })
  ];
  await withReplay({ exchanges }, async () => {
    await assert.rejects(
      runAgent(agent, "Charge order 42: 30 dollars.", { journal, run: { toolErrors: "raise" } }),
      /card network timed out/
    );
    await assert.rejects(
      runAgent(agent, "Charge order 42: 30 dollars.", { journal }),
      /Durable tool step tool-[0-9a-f]+-1 is started; its external effect is indeterminate, so Omega will not execute it again\. The step is a call of charge_card/
    );
  });
  assert.deepEqual(attempts, ["42"], "the second run did not call the tool");
});
