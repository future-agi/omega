// With the default of one attempt the first error fails the run. With maxAttempts 3 the step
// succeeds on its third attempt, after two retrying events, and records `attempts: 3`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./retry.ts";

test("retry re-runs a failing step up to maxAttempts", async () => {
  const { once, thrice, retried } = await main();
  assert.equal(once.status, "failed");
  assert.deepEqual(once.output, { error: "rates service busy (call 1)" });

  assert.equal(thrice.status, "succeeded");
  const step = thrice.steps.find((item) => item.nodeId === "rates")!;
  assert.equal(step.attempts, 3);
  assert.deepEqual(retried, ["rates service busy (call 1)", "rates service busy (call 2)"]);
});
