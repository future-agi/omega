// The smallest workflow runs its four steps in order: the tool step fills the agent step's input
// template, the agent is offered no tools, and the output step returns the agent's reply.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { ORDER_REPLY, orderReplyExchanges } from "./replies.ts";
import { main } from "./smallest-example.ts";

test("the steps run in order and the output is the agent's reply", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: orderReplyExchanges }, main);

  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.steps.map((step) => [step.nodeId, step.kind, step.superstep]), [
    ["input", "input", 0],
    ["lookup", "tool", 1],
    ["reply", "agent", 2],
    ["final", "output", 3]
  ]);
  assert.equal(result.output, ORDER_REPLY);
  // The tool step ran without a model: one model request, from the agent step.
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]!.view.messages.map((m) => m.text), [
    "Order A-1042 is delayed, now due 4 October. Tell the customer."
  ]);
  const lookup = result.steps[1]!.output as { ok: boolean; content: unknown };
  assert.equal(lookup.ok, true);
  assert.deepEqual(lookup.content, { orderId: "A-1042", status: "delayed", eta: "4 October" });
});
