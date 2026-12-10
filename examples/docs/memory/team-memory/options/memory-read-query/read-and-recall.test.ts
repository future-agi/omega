// read hides unpromoted claims unless asked and follows the subtree unless told not to; recall
// includes claims by default, drops whole items that do not fit the budget or fall under the stale
// floor, and a consolidate write needs the consolidate right.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./read-and-recall.ts";

const ROTA = "The pager rota changes on Mondays.";
const CLAIM = "The staging database is being retired in October.";
const LESSON = "Ask for the change ticket before restarting a service.";

test("read and recall options change what comes back", async () => {
  const { reads, recalls, consolidate } = await main();
  assert.deepEqual(reads.default, [ROTA, LESSON]);
  assert.deepEqual(reads.withClaims, [ROTA, CLAIM, LESSON]);
  assert.deepEqual(reads.nodeOnly, [ROTA]);

  assert.deepEqual(recalls.default, [ROTA, CLAIM, LESSON]);
  assert.deepEqual(recalls.tightBudget, { items: 1, dropped: ["budget", "budget"] });
  assert.deepEqual(recalls.staleFloor, { items: 0, dropped: ["stale", "stale", "stale"] });
  assert.equal(recalls.noClaims, 2);
  assert.equal(consolidate, "MMS_ACCESS_DENIED");
});
