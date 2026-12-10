// The tree-goal example, keyless and model-free: deterministic solve and certify ports on the real
// verified task tree, and the real held-out gate grading the root's answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tree-goal.ts";

export const EXPECTED = [
  "A: root failed its check 2 times, split into 3 lines",
  "A: tree verified true, held-out true",
  'A: verified true, held-out true: normalized output "44.50" == gold "44.50"',
  'B: verified true, held-out false: normalized output "44.50" != gold "49.50"'
];

test("the tree verifies its own nodes, and only the held-out grade says whether the answer counts", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { one, portfolio } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.deepEqual(one.nodes.map((n) => n.status), ["verified", "verified", "verified", "verified"]);
  assert.deepEqual(portfolio.map((p) => p.id), ["A", "B"], "results keep the portfolio order");
  assert.equal(portfolio[1]!.result.verified, true);
  assert.equal(portfolio[1]!.result.heldOutProven, false);
});
