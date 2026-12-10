// rounds + stopOnConverged + keyOf: variants that share one keyOf bucket, with no improvement and no
// child, converge the round, and the loop stops early unless stopOnConverged is false.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./convergence.ts";

test("bucketing the variants converges the first round", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "defaults              5 of 5 rounds, best 2000 ms",
    "keyOf to the second   1 of 5 rounds, best 2000 ms",
    "keyOf, no early stop  5 of 5 rounds, best 2000 ms"
  ]);
});
