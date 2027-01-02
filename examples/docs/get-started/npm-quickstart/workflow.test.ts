import assert from "node:assert/strict";
import { test } from "node:test";
import { app, workflow } from "./workflow.ts";

test("a small refund is paid without a person", async () => {
  const run = await app().runWorkflow(workflow, { order: "A-7", amount: 40 });
  assert.equal(run.status, "succeeded");
  assert.equal(run.output, "Echo: Order A-7: pay now");
});
