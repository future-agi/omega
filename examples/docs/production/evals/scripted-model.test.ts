// The scripted-model eval runs with no key: the suite sees the same verdicts as the recorded run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./scripted-model.ts";

test("a scripted model drives the eval: one case passes, one fails the required judge", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, model } = await main();
  assert.equal(model.calls, 3);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["PASS  shipped  score 1.00"],
    ["FAIL  processing  score 0.50"],
    ["order-desk: 1/2 cases passed"]
  ]);
  assert.equal(result.score, 0.75);
});
