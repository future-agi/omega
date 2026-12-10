// Without outputFrom the step's output is the child's result; with it, the value at that path.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./output-from.ts";

test("outputFrom picks the step's output from the child's final state", async () => {
  const { whole, status } = await main();
  assert.deepEqual(whole, { orderId: "A-1042", status: "shipped", eta: "4 October" });
  assert.equal(status, "shipped");
});
