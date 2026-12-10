// A whole-string template keeps the value's type (3 stays a number) and a missing value is null;
// inside a longer string it becomes text and a missing value is empty. inputFrom wins over input.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./input.ts";

test("input templates, inputFrom and the default input", async () => {
  const nodes = await main();
  assert.deepEqual(nodes.previous, { sku: "MUG-01", quantity: 3 });
  assert.deepEqual(nodes.templated, {
    quantity: 3,
    label: "3 x MUG-01",
    missing: null,
    missingInText: "coupon: "
  });
  assert.equal(nodes.picked, "3 x MUG-01");
});
