// The shared order tools: their expanded schemas and the destructive annotation the approval examples rely on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./order-tools.ts";

test("lookup_order is unannotated and refund_order is marked destructive", async () => {
  const { lookupOrder, refundOrder } = await main();
  assert.equal(lookupOrder.annotations, undefined);
  assert.deepEqual(refundOrder.annotations, { destructive: true });
  assert.deepEqual(refundOrder.inputSchema.required, ["orderId", "amountUsd"]);
});
