// direct gives every research lane to the best-fitting member; contract-net spreads the third to Cy;
// debate keeps the direct owner and has both members answer each lane in two rounds, then votes.
// maxConcurrentSubtasks runs lanes of one wave at once; maxPeerRounds runs that many peer rounds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./assignment.ts";

test("assignment policy, pool width and peer rounds", async () => {
  const result = await main();
  assert.deepEqual(result.direct, ["pricing:ana:done", "limits:ana:done", "regions:ana:done"]);
  assert.deepEqual(result.contractNet, ["pricing:ana:done", "limits:ana:done", "regions:cy:done"]);
  assert.deepEqual(result.debate, result.direct, "a debate keeps the direct owner");
  assert.equal(result.debateCalls, 3 * 2 * 2, "3 lanes x 2 members (the fan-out of 3 is capped) x 2 rounds");
  assert.deepEqual(result.debates, [
    "pricing: ana+cy over 2 rounds kept ana's answer, 2 of 2 votes",
    "limits: ana+cy over 2 rounds kept ana's answer, 2 of 2 votes",
    "regions: ana+cy over 2 rounds kept ana's answer, 2 of 2 votes"
  ]);
  assert.deepEqual(result.peakInFlight, { default: 1, maxConcurrentSubtasks2: 2 });
  assert.deepEqual(result.peerMessages, { rounds0: 0, rounds1: 2, rounds3: 6 });
});
