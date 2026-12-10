import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./budgets.ts";

test("missing endpoints fail by default; maxClusterSize bounds a supersession cluster; reviewerId decides nothing", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const results = await main();

  assert.equal(results["dangling link, defaults"]!.gate, "memory.write.rejected");
  assert.equal(results["dangling link, allowMissingEndpoints"]!.gate, "memory.write.admitted");
  assert.equal(results["six versions, strict"]!.gate, "memory.write.rejected");
  assert.equal(results["six versions, maxClusterSize 5"]!.gate, "memory.write.admitted");
  const withReviewer = results["six versions, maxClusterSize 5, reviewerId"]!;
  assert.equal(withReviewer.gate, "memory.write.admitted");
  assert.notEqual(withReviewer.reviewId, results["six versions, maxClusterSize 5"]!.reviewId, "the reviewer is part of the review's fingerprint");
  assert.equal(log.mock.calls.length, 5);
});
