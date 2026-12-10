// lowConfidence's effect after the first tool turn. The estimate is the average of the sources that
// report: recall coverage (recalled items / 4) and, when consulted, the judge's confidence.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./low-confidence.ts";
import { answer, readCall } from "./replies.ts";

test("without a recall source the rule does not fire; with recall the estimate decides", async () => {
  const exchanges = [
    readCall("01", 1), answer("02", "Page 1 is the summary."),
    readCall("03", 1), answer("04", "Page 1 is the summary."),
    readCall("05", 1), answer("06", "Page 1 is the summary.")
  ];
  const { result, requests } = await withReplay({ exchanges }, main);

  // No recall source: no coverage to report, so the low-confidence rule does not fire.
  assert.deepEqual(result.noRecall, { events: ["turn 0: continue"], content: "Page 1 is the summary." });
  // Two recalled notes: coverage 0.5, estimate 0.5: continue.
  assert.deepEqual(result.withRecall, { events: ["turn 0: continue"], content: "Page 1 is the summary." });
  // The judge says 0.05: estimate (0.05 + 0.5) / 2 = 0.275 < 0.3, and recall found something,
  // so the run starts fresh instead of escalating.
  assert.deepEqual(result.unsureJudge.events, [
    "turn 0: freshStart (confidence from model)",
    "turn 0: fresh start 1"
  ]);
  assert.equal(requests.length, 6);
});
