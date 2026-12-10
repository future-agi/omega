// A hook runs at most budget.maxInvocations times per runner, and a gate never judges a node whose
// producer shares its lineage; both skips deny, and a lineage skip does not use up the budget.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./budget.ts";

test("maxInvocations and the producer-lineage check skip a gate, and a skipped gate denies", async () => {
  const result = await main();
  assert.equal(result.first, true);
  assert.deepEqual(result.second, {
    allowed: false,
    evidence: ["hook invocation budget exhausted at 1/1"]
  });
  assert.deepEqual(result.ownTeam, {
    allowed: false,
    evidence: ["gate producer lineage overlaps node producer \"solver-7\""]
  });
  assert.equal(result.otherTeam, true, "the lineage skip did not use the one allowed invocation");
  assert.deepEqual(result.skipped, [
    "sum-run-1: hook invocation budget exhausted at 1/1",
    "sum-run-2: producer-lineage-conflict"
  ]);
});
