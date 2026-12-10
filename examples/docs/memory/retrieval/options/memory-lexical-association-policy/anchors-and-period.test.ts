// With six candidates the default ten seeds cover everything, so nothing moves. Two seeds and a
// period of 3 give slots 3 and 6 to the records that share a rare term with a seed; period 2 gives
// slots 2 and 4; period 1 is refused back to the default of 5.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./anchors-and-period.ts";

test("MemoryLexicalAssociationPolicy sets the seeds and the channel's slots", (t) => {
  t.mock.method(console, "log", () => {});
  const orders = main();
  assert.equal(orders["defaults"], "etl pricing coffee parking maintenance discount");
  assert.equal(orders["anchors 2, period 3"],
    "etl pricing maintenance(slot 3 via etl) coffee parking discount(slot 6 via pricing)");
  assert.equal(orders["anchors 2, period 2"],
    "etl maintenance(slot 2 via etl) pricing discount(slot 4 via pricing) coffee parking");
  assert.equal(orders["anchors 2, period 1"], "etl pricing coffee parking maintenance(slot 5 via etl) discount");
});
