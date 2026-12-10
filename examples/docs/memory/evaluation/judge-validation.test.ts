// A judge that accepts everything fails on specificity; a judge that returns nothing is inconclusive;
// neither is validated. The validation runs the full 24-case set, 3 runs each.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./judge-validation.ts";

test("judge validation refuses a constant judge and a silent one", async () => {
  const { lines, cases } = await main();
  assert.equal(cases, 24);
  assert.deepEqual(lines, [
    "always-correct: 24 cases, accuracy 0.5000, sensitivity 1.0000, specificity 0.0000",
    "  refused: accuracy 0.5000 < 0.9",
    "  refused: specificity 0.0000 < 0.83",
    "  refused: kappa 0.0000 < 0.8",
    "  refused: accuracy 0.5000 does not beat the fitted token-overlap floor 0.8333",
    "silent: 24 cases, accuracy 0.5000, sensitivity 0.0000, specificity 1.0000",
    "  refused: INCONCLUSIVE: the judge returned nothing on 24 of 24 cases",
    "  refused: accuracy 0.5000 < 0.9",
    "  refused: sensitivity 0.0000 < 0.83",
    "  refused: kappa 0.0000 < 0.8",
    "  refused: accuracy 0.5000 does not beat the fitted token-overlap floor 0.8333"
  ]);
  assert.ok(!lines.includes("  validated"));
});
