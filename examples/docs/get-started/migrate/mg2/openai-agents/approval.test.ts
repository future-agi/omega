// needsApproval -> annotations.approval + approveTool: the small order is cancelled, the large one is
// refused before its body runs, and the model reads the refusal and its reason.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTraceSink, runAgent } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { cancelOrder, decide, main } from "./approval.ts";

const MODEL = "openai:gpt-4o-mini";
const RECORDED = [
  replyExchange(MODEL, {
    id: "01",
    toolCalls: [
      { id: "call_01", name: "cancel_order", arguments: { orderId: "A-1", amountUsd: 20 } },
      { id: "call_02", name: "cancel_order", arguments: { orderId: "B-2", amountUsd: 400 } }
    ]
  }),
  replyExchange(
    MODEL,
    { id: "02", text: "A-1 is cancelled. B-2 needs a manager because it is over 50 USD." },
    { toolResultIncludes: ["Orders over 50 USD need a manager."] }
  )
];

test("the handler approves the small order and refuses the large one before it runs", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const ran: string[] = [];
  const original = cancelOrder.execute;
  t.mock.method(cancelOrder, "execute", (input: { orderId: string; amountUsd: number }, context: never) => {
    ran.push(input.orderId);
    return original(input, context);
  });
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);

  assert.deepEqual(ran, ["A-1"], "the refused call's body never ran");
  assert.deepEqual(result.toolResults.map((call) => call.ok), [true, false]);
  assert.deepEqual(result.toolResults[1]!.content, {
    approval: "rejected",
    reason: "Orders over 50 USD need a manager."
  });
  assert.equal(
    requests[1]!.view.toolResults[1]!.output,
    '{"approval":"rejected","reason":"Orders over 50 USD need a manager."}'
  );
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ['cancel_order {"orderId":"A-1","cancelled":true}'],
    ['cancel_order {"approval":"rejected","reason":"Orders over 50 USD need a manager."}']
  ]);
});

test("with no handler, a tool that asks is refused, never run unasked", async () => {
  const trace = new InMemoryTraceSink();
  const exchanges = [
    replyExchange(MODEL, {
      id: "01",
      toolCalls: [{ id: "call_01", name: "cancel_order", arguments: { orderId: "A-1", amountUsd: 20 } }]
    }),
    replyExchange(MODEL, { id: "02", text: "I could not cancel it." })
  ];
  const { result } = await withReplay({ exchanges }, () =>
    runAgent(
      { name: "Order desk", instructions: "Cancel orders.", model: MODEL, tools: [cancelOrder] },
      "Cancel order A-1 (20 USD).",
      { trace }
    )
  );
  assert.equal(result.toolResults[0]!.ok, false);
  assert.match(JSON.stringify(result.toolResults[0]!.content), /no approval handler is configured/);
  const requested = trace.events.filter((event) => event.kind === "tool.approval.requested");
  assert.equal(requested[0]!.data.reason, "Cancelling refunds the customer.");
  assert.equal(typeof decide, "function");
});
