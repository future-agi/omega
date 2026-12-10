// A reconciled report is returned unchanged; each unreconciled denominator, empty metric, partial
// breakdown or two-system metric name is refused with a reason.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./denominator-and-metrics.ts";

test("buildReport accepts a reconciled report and refuses the rest", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { report, refusals } = await main();
  assert.equal(report.denominator.scored, 419);
  assert.deepEqual(report.notes, ["Illustrative values, not a measurement."]);
  assert.equal("total" in report, false);
  assert.match(refusals.unexplainedDrop, /^Denominator does not reconcile: 470 available - 419 scored = 51, but the exclusion reasons account for 0/);
  assert.match(refusals.moreScoredThanAvailable, /^Denominator is impossible: scored 471 of 470 available/);
  assert.match(refusals.emptyMetric, /^Metric "recall_all@10" has n=0/);
  assert.match(refusals.partialBreakdown, /reports a by-type breakdown over 298 questions but the metric itself is over 419/);
  assert.match(refusals.comparison, /names a DIFFERENCE between two systems/);
  assert.equal(log.mock.callCount(), 5);
});
