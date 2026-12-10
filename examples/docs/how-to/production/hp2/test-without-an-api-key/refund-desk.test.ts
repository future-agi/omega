// The tests on "Test without an API key": the refund desk runs on a scripted model, and each test
// asserts what the agent did and what the model was shown.
// Run: node --import tsx --test <this file>
import assert from "node:assert/strict";
import { test } from "node:test";
import { messageToText } from "@omega/core";
import { scriptedModel, toolOutputs } from "@omega/core/testing";
import { main } from "./refund-desk.ts";

test("refunds an order delivered 12 days ago, after looking it up", async () => {
  const model = scriptedModel({
    id: "openai:gpt-4o-mini",
    turns: [
      {
        toolCalls: [{ id: "call_1", name: "lookup_order", arguments: { orderId: "A-100" } }] // (1)
      },
      {
        toolCalls: [{ id: "call_2", name: "issue_refund", arguments: { orderId: "A-100" } }]
      },
      "Order A-100 is refunded." // (2)
    ]
  });

  const { result, refunds } = await main("Refund order A-100.", {
    providerFromModel: () => model // (3)
  });

  const [first, second] = model.requests;
  assert.deepEqual(first!.tools.map((t) => t.name), ["lookup_order", "issue_refund"]); // (1)
  assert.match(messageToText(first!.messages[0]), /Refund it only if it was delivered 30 days/);
  const shown = toolOutputs(second!).map((t) => t.output); // (2)
  assert.deepEqual(shown, [{ orderId: "A-100", deliveredDaysAgo: 12 }]);
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok]), [
    ["lookup_order", true],
    ["issue_refund", true]
  ]);
  assert.deepEqual(refunds, ["A-100"]); // (3)
  assert.equal(result.content, "Order A-100 is refunded.");
  assert.equal(model.calls, 3); // (4)
});

test("a tool that throws reaches the model as a failed result", async () => {
  const model = scriptedModel({
    id: "openai:gpt-4o-mini",
    turns: [
      {
        toolCalls: [{ id: "call_1", name: "lookup_order", arguments: { orderId: "C-300" } }]
      },
      (request) => {
        const [lookup] = toolOutputs(request); // (1)
        return lookup?.output.ok === false ? "I can't find order C-300." : "Found it.";
      }
    ]
  });

  const { result, refunds } = await main("Refund order C-300.", {
    providerFromModel: () => model
  });

  const shown = toolOutputs(model.requests[1]!).map((t) => t.output);
  assert.deepEqual(shown, [{ ok: false, error: "No order C-300" }]); // (2)
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok, call.error]), [
    ["lookup_order", false, "No order C-300"]
  ]);
  assert.deepEqual(refunds, []);
  assert.equal(result.content, "I can't find order C-300.");
});

test("an agent that calls the model more often than scripted fails the test", async () => {
  const model = scriptedModel({
    id: "openai:gpt-4o-mini",
    turns: [
      {
        toolCalls: [{ id: "call_1", name: "lookup_order", arguments: { orderId: "B-200" } }]
      }
    ]
  });

  await assert.rejects(
    main("Refund order B-200.", { providerFromModel: () => model }),
    /script exhausted\. The run asked for model call 2, but only 1 turn\(s\) are scripted/ // (1)
  );
});
