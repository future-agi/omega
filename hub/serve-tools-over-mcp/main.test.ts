// The keyless test `omega hub check` runs: the server lists what it serves, withholds the refund tool
// until a handler exists, and the handler decides each refund.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withApproval, withoutApproval } from "./main.ts";

test("without a handler the refund tool is withheld and bad arguments are errors", async () => {
  const result = await withoutApproval();
  assert.deepEqual(result.served, ["lookup_order"]);
  assert.equal(result.withheld.length, 1);
  assert.deepEqual(result.listed, ["lookup_order"]);
  assert.match(result.found, /shipped/);
  assert.equal(result.invalid.isError, true);
});

test("with a handler, TEST- orders are refunded and others are refused", async () => {
  const result = await withApproval();
  assert.deepEqual(result.served, ["lookup_order", "refund_order"]);
  assert.equal(result.asked.length, 2);
  assert.match(result.results[0]!, /isError false/);
  assert.match(result.results[1]!, /isError true/);
});
