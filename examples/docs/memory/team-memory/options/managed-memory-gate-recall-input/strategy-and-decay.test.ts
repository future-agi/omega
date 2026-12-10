// With a query, the default recall reports the law its wording selected; a literal name pins one;
// "off" leaves no strategy key on the pack. A decay override flips the order of an observation and
// a lesson; a weight above 1 is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./strategy-and-decay.ts";

const RULE = "Deploys go out on Thursdays.";
const LESSON = "How many deploys failed last month? Two, both on Fridays.";

test("strategy names the law; off removes the stamp; decay reorders", async () => {
  const result = await main();
  assert.equal(result.auto?.strategy, "aggregate");
  assert.equal(result.auto?.selection, "auto");
  assert.deepEqual(result.auto?.matched, ["aggregate:how many"]);
  assert.equal(result.pinned?.strategy, "entity");
  assert.equal(result.pinned?.selection, "pinned");
  assert.match(result.pinned?.why ?? "", /auto would have chosen "aggregate"/);
  assert.equal(result.offHasStrategy, false);
  assert.deepEqual(result.byDefault, [RULE, LESSON]);
  assert.deepEqual(result.reweighted, [LESSON, RULE]);
  assert.equal(result.invalid, "MEMREAD_INVALID_CONFIG");
});
