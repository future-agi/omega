// The held-out gate's scorers and options, and the evaluation loop that withholds the gold.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runHeldOutEval, normalizedExactMatchScorer, rewardThresholdScorer } from "@omega/core";
import { main } from "./held-out.ts";

export const EXPECTED = [
  "exact, default normalize: true",
  'exact, trim only:         false, evidence "normalized output "l"',
  "reward 0.5, threshold 1: held-out reward 0.5 < threshold 1",
  "reward 0.5, threshold 0.5: held-out reward 0.5 ≥ threshold 0.5",
  "eval: 2/3 passed; level 1 2/2, level 2 0/1",
  "calibration: mean confidence on passes 0.7, on fails 0.9"
];

test("scorers, evidence limit, reward file and the evaluation summary", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines } = await main();
  assert.deepEqual(lines, EXPECTED);
});

test("the solver gets only the question and id; a throwing solve is a fail, not a skip", async () => {
  const seen: unknown[] = [];
  const summary = await runHeldOutEval({
    tasks: [{ id: "a", question: "Q?", level: 3 }, { id: "b", question: "R?" }],
    solve: (question, view) => {
      seen.push(view);
      if (view.id === "b") throw new Error("model timeout");
      return { answer: "x" };
    },
    scorer: normalizedExactMatchScorer(),
    sourceOf: () => () => ({ kind: "answer", gold: "x" })
  });
  assert.deepEqual(seen, [{ id: "a", level: 3 }, { id: "b" }]);
  assert.equal(summary.passed, 1);
  assert.match(summary.results[1]!.evidence, /solve failed — fail-closed: model timeout/);
  assert.equal(rewardThresholdScorer()("", { kind: "answer", gold: "x" }).pass, false,
    "a reward scorer given a gold answer does not pass");
});
