// A failed child team makes its parent partial under the default childPolicy "all", unless the parent's verifyNode
// covers it; "best-effort" lets the parent's own run decide. A root's tokens cap its whole tree, and every node
// reports its usage.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./children.ts";

test("child teams and the tree budget", async () => {
  const result = await main();
  assert.deepEqual(result.all, {
    succeeded: false,
    terminationReason: 'partial: 1 of 2 delegated child teams failed: team-2 ("Research SQLite": failed)',
    failedChildren: ["team-2 failed"]
  });
  assert.deepEqual(result.covered, { succeeded: true, terminationReason: "succeeded", failedChildren: ["team-2 failed, covered by verifyNode"] });
  assert.deepEqual(result.bestEffort, { succeeded: true, terminationReason: "succeeded", failedChildren: ["team-2 failed"] });
  assert.deepEqual(result.open.tree, { modelCalls: 3, tokens: 75, subtreeModelCalls: 9, subtreeTokens: 225 });
  assert.equal(result.capped.modelCalls, 4);
  assert.deepEqual(result.capped.tree, { modelCalls: 0, tokens: 0, subtreeModelCalls: 4, subtreeTokens: 100, tokenLimit: 60 });
  assert.deepEqual(result.capped.teams, ["team-1: 50 tokens, terminated: tokens:60", "team-2: 50 tokens, terminated: tokens:60"]);
});
