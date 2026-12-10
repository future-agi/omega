// failure.ts: a bad argument, a throwing body and an unlisted tool each fail one call, not the run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "./failure-output.ts";
import { getOrder, main } from "./failure.ts";

test("the run finishes with an answer, and only the valid, listed call ran its body", async (t) => {
  t.mock.method(console, "log", () => {});
  const ran: unknown[] = [];
  const original = getOrder.execute;
  t.mock.method(getOrder, "execute", (input: { orderId: string }, context: never) => {
    ran.push(input.orderId);
    return original(input, context);
  });
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);

  assert.equal(result.content, "A-1 has shipped. I could not refund it or find the others.");
  assert.deepEqual(result.toolResults.map((call) => call.ok), [false, false, false, true]);
  assert.deepEqual(ran, ["A-404", "A-1"], "the call with orderId 42 never reached execute");
  assert.equal(result.toolResults[2]!.metadata?.runtimeToolDenied, true);
  assert.deepEqual(requests[0]!.view.tools, ["get_order"], "refund_order is registered but not offered");
});
