// A rejected root grows one helper team when depth is left, then passes on a second check; with no
// depth it fails; maxDepth 0 lets the helper form but not run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./verify.ts";

test("verifyNode and maxDepth", async () => {
  const result = await main();
  assert.deepEqual(result.depthLeft, {
    succeeded: true, nodes: 2, helpers: ["succeeded"], checked: ["db-choice", "team-19", "db-choice"]
  });
  assert.deepEqual(result.noDepth, { succeeded: false, nodes: 1, helpers: [], checked: ["db-choice"] });
  assert.deepEqual(result.capped, {
    succeeded: false, nodes: 2, helpers: ["maxDepth exceeded at depth 1"], checked: ["db-choice"]
  });
});
