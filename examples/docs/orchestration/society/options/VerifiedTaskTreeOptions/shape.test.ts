// Root attempts follow maxAttemptsPerNode and deadRouteThreshold; maxDepth 0 forbids the split unless
// depthPolicy allows it; concurrency and concurrencyOf bound how many terms are solved at once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./shape.ts";

test("attempts, depth and width", async () => {
  const result = await main();
  assert.deepEqual(result.defaults, { verified: true, rootAttempts: 2, peakSolving: 4 });
  assert.equal(result.oneTry.rootAttempts, 1);
  assert.equal(result.patientRoute.rootAttempts, 3);
  assert.deepEqual(result.noSplit, { verified: false, rootAttempts: 2, peakSolving: 1 });
  assert.equal(result.policySplit.verified, true);
  assert.equal(result.serial.peakSolving, 1);
  assert.equal(result.pairs.peakSolving, 2);
});
