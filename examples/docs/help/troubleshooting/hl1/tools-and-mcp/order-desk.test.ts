// Three failed calls in one turn: bad arguments, a tool the agent does not have, and a call that
// needs approval with no handler. Each fails that call only; the run goes on and answers. With the
// page's approveTool handler, the refund of an A- order runs, and any other refund is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./order-desk.ts";
import { runWithoutHandler, threeFailedCalls } from "./what-you-see.ts";

const refund = (orderId: string, answer: string, seen: string) => ({
  exchanges: [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "call_1", name: "refund_order", arguments: { orderId } }] }),
    replyExchange(MODELS.openai, { id: "02", text: answer }, { toolResultIncludes: [seen] })
  ]
});

test("each failed call goes back to the model as a failed result, and the run still answers", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay(threeFailedCalls, () => runWithoutHandler());
  assert.equal(result.content, "I could not check or refund those orders.");
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok]), [
    ["get_order", false],
    ["lookup_order", false],
    ["refund_order", false]
  ]);
  const seen = requests[1]!.view.toolResults.map((r) => r.output);
  assert.match(seen[0]!, /Invalid input for get_order: input\.orderId must be a string/);
  assert.match(seen[1]!, /not in its runtime tool allowlist/);
  assert.match(seen[2]!, /Tool approval is required, but no approval handler is configured\./);
});

test("with the approveTool handler, the refund of an A- order runs", async (t) => {
  const said = t.mock.method(console, "log", () => {});
  const fixture = refund("A-1", "Order A-1 is refunded.", '"refunded":true');
  const { result } = await withReplay(fixture, () => main("Refund order A-1."));
  assert.equal(result.content, "Order A-1 is refunded.");
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok]), [["refund_order", true]]);
  assert.deepEqual(said.mock.calls.map((call) => call.arguments), [["refund_order ok=true"]]);
});

test("the handler refuses any other refund, and the model reads the reason", async (t) => {
  const said = t.mock.method(console, "log", () => {});
  const reason = "Refunds for order B-7 need a manager.";
  const fixture = refund("B-7", "A manager has to approve that refund.", reason);
  const { result } = await withReplay(fixture, () => main("Refund order B-7."));
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok]), [["refund_order", false]]);
  assert.deepEqual(said.mock.calls.map((call) => call.arguments), [[`refund_order ok=false error=${reason}`]]);
});
