// The id comes from the name when absent; version, description and metadata are copied as given.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./identity.ts";

test("id is derived from name, and the labels are copied", async () => {
  const { derivedId, workflow } = await main();
  assert.equal(derivedId, "refund-review-eu");
  assert.equal(workflow.id, "refund-review");
  assert.equal(workflow.name, "Refund review");
  assert.equal(workflow.version, "2026-09");
  assert.equal(workflow.description, "Review refunds over 100 EUR.");
  assert.deepEqual(workflow.metadata, { team: "payments" });
});
