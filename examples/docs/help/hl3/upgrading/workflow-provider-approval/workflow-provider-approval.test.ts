// The upgrade pair for the workflow providers' request boundary: every call needs the provider's bearer
// token, and an approval comes through the approval call, which names the approver, never through
// metadata.workflowApprovals. before.ts is code written for the old behaviour; after.ts is the upgrade.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";
import { shipWorkflow } from "./ship-workflow.ts";

test("before.ts: a call without the token is refused, so neither the run nor the resume happens", async () => {
  assert.deepEqual(await before(), ["failed", "failed"]);
});

test("the pair runs one workflow, which waits at the approval ship", () => {
  assert.deepEqual(shipWorkflow.nodes.map((node) => node.kind), ["input", "approval", "output"]);
});

test("after.ts: with the token and the approval call, the run waits and the resume succeeds", async () => {
  assert.deepEqual(await after(), ["waiting", "succeeded"]);
});
