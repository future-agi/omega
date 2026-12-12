// How each EvalJudgeSpec field changes a judge result and the case verdict.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./scoring.ts";

test("threshold, default id, weight and required", async () => {
  const { optionalPolite, requiredPolite } = await main();
  const [optional] = optionalPolite.caseResults;
  assert.deepEqual(
    optional!.judgeResults.map((j) => [j.id, j.kind, Number(j.score.toFixed(3)), j.passed, j.weight, j.required]),
    [
      // 2 of 3 fragments: 0.667, which passes at threshold 0.6.
      ["facts", "output.contains", 0.667, true, 1, true],
      // No id: the judge is reported under its kind.
      ["output.regex", "output.regex", 1, true, 1, true],
      ["polite", "output.contains", 0, false, 0.5, false]
    ]
  );
  assert.equal(optional!.judgeResults[0]!.reason, 'Output contained 2/3 expected text fragment(s). Missing expected text: "refunded".');
  // Weighted mean: (0.667*1 + 1*1 + 0*0.5) / 2.5 = 0.667, at or above passThreshold 0.6.
  assert.equal(Number(optional!.score.toFixed(3)), 0.667);
  assert.equal(optional!.passed, true);

  // Same scores; the required judge that failed now fails the case.
  const [required] = requiredPolite.caseResults;
  assert.equal(Number(required!.score.toFixed(3)), 0.667);
  assert.equal(required!.passed, false);
});
