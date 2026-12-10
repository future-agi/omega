// What each option of createRegressionSuiteFromEvalResult selects and records.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./regressions.ts";

test("the default keeps the failed cases, with their judges, tags and source", async () => {
  const { failures } = await main();
  assert.equal(failures.id, "order-desk-regressions");
  assert.equal(failures.name, "Order desk regressions");
  assert.deepEqual(failures.cases.map((c) => c.id), ["order-desk-says-shipped", "order-desk-says-eta"]);
  const [shipped] = failures.cases;
  assert.equal(shipped!.input, "Where is order B-200?");
  assert.equal(shipped!.sessionId, "regression-order-desk-says-shipped");
  assert.deepEqual(shipped!.tags, ["regression", "failure"]);
  assert.deepEqual(shipped!.judges, [{ id: "expected-output", kind: "output.contains", params: { all: ["shipped"] } }]);
  assert.deepEqual(shipped!.metadata?.failedJudges, ["expected-output"]);
  assert.equal(shipped!.metadata?.sourceCaseId, "says-shipped");
  assert.equal(failures.metadata?.mode, "failed");
});

test("mode all, maxCases, id, name, description and metadata", async () => {
  const { baseline } = await main();
  assert.equal(baseline.id, "order-desk-baseline");
  assert.equal(baseline.name, "Order desk baseline");
  assert.equal(baseline.description, "Pinned from the 2.1 release run.");
  // all keeps passing cases too, tagged baseline; maxCases keeps the first two in result order.
  assert.deepEqual(baseline.cases.map((c) => [c.id, c.tags]), [
    ["order-desk-names-order", ["regression", "baseline"]],
    ["order-desk-says-shipped", ["regression", "failure"]]
  ]);
  assert.equal(baseline.metadata?.pinnedBy, "ci");
  assert.equal(baseline.metadata?.mode, "all");
  assert.equal(baseline.metadata?.sourceSuiteId, "order-desk");
});

test("the regression suite runs like any suite, and an all-pass result has no failures to keep", async () => {
  const { rerun, nothingFailed } = await main();
  assert.equal(rerun.id, "order-desk-regressions");
  assert.deepEqual(rerun.caseResults.map((c) => c.passed), [false, false]);
  assert.equal(nothingFailed, "No eval cases available for regression mode: failed");
});
