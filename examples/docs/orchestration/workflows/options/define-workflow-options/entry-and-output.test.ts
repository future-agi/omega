// With the default outputNodeId (the first output step), a run that ends at the second output step
// reports null; naming that step returns its output.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./entry-and-output.ts";

test("outputNodeId defaults to the first output step", async () => {
  const { defaultOutputNode, heldByDefault, heldExplicit } = await main();
  assert.equal(defaultOutputNode, "published");
  assert.equal(heldByDefault.status, "succeeded");
  assert.ok(heldByDefault.steps.some((step) => step.nodeId === "held"));
  assert.equal(heldByDefault.output, null);
  assert.equal(heldExplicit.output, "held");
});
