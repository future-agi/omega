// The tool sees the rendered arguments; without `arguments`, the object input itself, and a text
// input wrapped as { input }.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./arguments.ts";

test("arguments, and the input used when there are none", async () => {
  // The runner adds the step's own callId to every call; leave it out of the comparison.
  const seen = (await main()).map(({ callId: _callId, ...args }) => args);
  assert.deepEqual(seen, [{ sku: "MUG-01" }, { sku: "MUG-01", quantity: 2 }, { input: "MUG-01" }]);
});
