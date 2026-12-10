// The observe hook sees every verdict; the gate denies the verdict on "4", which abandons that term
// and the root; runId, treeId and idgen name the run and its nodes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./hooks.ts";

test("organ hooks and identity", async () => {
  const result = await main();
  assert.equal(result.verified, false);
  assert.equal(result.runId, "sum-run-1");
  assert.equal(result.treeId, "sum-tree");
  assert.deepEqual(result.abandoned, ["step-1 2+3+4", "step-4 4"]);
  assert.deepEqual(result.audit, ["2+3+4: fail", "2+3+4: fail", "2: pass", "3: pass", "4: pass"]);
  assert.equal(result.gateDenials, 1);
  assert.deepEqual(result.firstEvents, ["enter step-1", "certify step-1", "certify step-1"]);
});
