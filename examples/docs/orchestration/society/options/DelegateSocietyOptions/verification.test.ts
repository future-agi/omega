// verifyNode grows a helper only with depth left; a criterion verifier that cannot confirm every lane
// fails the delegation; a budgeted worker provider needs the executor's ledger id; a host-bound
// memory plane is reported on the result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./verification.ts";

test("what executionSucceeded requires", async () => {
  const result = await main();
  assert.deepEqual(result.plain, {
    executionSucceeded: true, nodes: 1, helpers: 0, terminationReason: "succeeded", constrained: false, memory: "-"
  });
  assert.deepEqual([result.rejectedWithDepth.executionSucceeded, result.rejectedWithDepth.helpers], [true, 1]);
  assert.deepEqual([result.rejectedAtDepth0.executionSucceeded, result.rejectedAtDepth0.helpers], [false, 0]);
  assert.equal(result.rejectedAtDepth0.constrained, true);
  assert.equal(result.criterion.executionSucceeded, false);
  assert.equal(result.criterion.constrained, true);
  assert.match(result.unproven.terminationReason ?? "", /did not prove participation/);
  assert.equal(result.proven.executionSucceeded, true);
  assert.equal(result.memory.memory, "active");
});
