// `cases` feeds every generated eval suite; `agentCases` and `workflowCases` replace it for one kind.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cases.ts";

test("with no cases, each suite gets one smoke case with the input hello", async () => {
  const { noCases } = await main();
  assert.deepEqual(noCases.evalSuites[0]?.cases.map((item) => [item.id, item.input, item.judges]), [["smoke", "hello", undefined]]);
});

test("cases reach the agent suites and the workflow suite, each with its expected-output judge", async () => {
  const { shared } = await main();
  for (const suite of shared.evalSuites) {
    assert.deepEqual(suite.cases.map((item) => [item.id, item.judges?.map((judge) => judge.kind)]), [["gift", ["output.contains"]]]);
  }
  const [workflowSuite] = shared.workflowEvalSuites;
  assert.deepEqual(workflowSuite?.cases.map((item) => [item.id, item.judges?.map((judge) => judge.kind)]), [
    ["gift", ["workflow.status", "output.contains"]]
  ]);
  assert.deepEqual(workflowSuite?.cases[0]?.judges?.[0]?.params, { status: "succeeded" });
});

test("agentCases and workflowCases split the cases between the two kinds of suite", async () => {
  const { split } = await main();
  assert.deepEqual(split.evalSuites.map((suite) => suite.cases.map((item) => item.id)), [["gift"], ["gift"]]);
  const [workflowSuite] = split.workflowEvalSuites;
  assert.deepEqual(workflowSuite?.cases.map((item) => [item.id, item.tags]), [["routed", ["routing"]]]);
});
