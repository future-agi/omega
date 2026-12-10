// baseline, candidate, maxRegressions and minNetImprovement: the gate's decision for each, and the
// spec only changes on promote.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyAgentSpecModification, proposeAgentSpecModification } from "@omega/core";
import { main } from "./gate.ts";

test("regressions and net improvement decide; unmatched tasks are listed and not compared", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "defaults                      reject: 4 holdout tasks compared: 3 improved, 1 regressed, 0 unchanged (net 2); 1 regressions exceed the 0 allowed (anti-forgetting)",
    "maxRegressions: 1             promote: 4 holdout tasks compared: 3 improved, 1 regressed, 0 unchanged (net 2)",
    "maxRegressions: 1, minNet: 3  reject: 4 holdout tasks compared: 3 improved, 1 regressed, 0 unchanged (net 2); net improvement 2 < required 3",
    "extra task q5                 promote: 4 holdout tasks compared: 3 improved, 1 regressed, 0 unchanged (net 2); 1 task(s) present on only one side (holdout mismatch)"
  ]);
});

test("with no task in common the gate rejects, even with minNetImprovement 0; a changed spec is refused", () => {
  const spec = { id: "b", name: "B", instructions: "x", model: "openai:gpt-4o-mini", tools: ["search_kb"] };
  const proposal = proposeAgentSpecModification(spec, { toolFailures: { search_kb: 2 } }, { toolFailureThreshold: 2, fallbackTools: { search_kb: "faq" } });
  const empty = applyAgentSpecModification(spec, proposal, { baseline: { a: { passed: true } }, candidate: { b: { passed: true } }, minNetImprovement: 0 });
  assert.equal(empty.decision, "reject");
  assert.equal(empty.gate.comparedTasks, 0);
  assert.throws(
    () => applyAgentSpecModification({ ...spec, instructions: "edited" }, proposal, { baseline: {}, candidate: {} }),
    /does not match supplied spec fingerprint/
  );
});
