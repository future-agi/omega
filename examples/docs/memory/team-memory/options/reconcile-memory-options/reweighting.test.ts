// Two recalls do not reach the default threshold of 3; lowering it strengthens by 0.05 per recall,
// capped by maxImportanceDelta; the trivial floor and the stale age decide the weakenings; the
// clock is the age anchor; idFactory names proposals. Two untagged records also form a cluster.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./reweighting.ts";

test("reweighting options", async () => {
  assert.deepEqual(await main(), {
    byDefault: ["trivia -0.05 weaken_trivial"],
    recalledTwiceCounts: ["runbook 0.1 strengthen_frequent", "trivia -0.05 weaken_trivial"],
    smallerSteps: ["runbook 0.05 strengthen_frequent", "trivia -0.05 weaken_trivial"],
    nothingTrivial: [],
    twoMonthsLater: ["runbook -0.15 weaken_stale", "trivia -0.15 weaken_stale"],
    longerMemory: ["trivia -0.05 weaken_trivial"],
    namedProposals: ["mrec_abs-0", "mrec_rw-0"]
  });
});
