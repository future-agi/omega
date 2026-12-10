// The constraints are recorded on each optimization plan as given, and replace the strict defaults whole.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./optimization-constraints.ts";

const constraintsOf = (bundle: Awaited<ReturnType<typeof main>>["custom"]) =>
  bundle.optimizationPlans.map((plan) => [plan.kind, plan.constraints]);

test("with no constraints, every plan demands a full score and no failures", async () => {
  const { defaults } = await main();
  const agentDefaults = { minScore: 1, minImprovement: 0, requireAllPassed: true, maxFailedSuites: 0, maxFailedScenarios: 0 };
  const workflowDefaults = { minScore: 1, minImprovement: 0, requireAllPassed: true, maxFailedSuites: 0 };
  assert.deepEqual(constraintsOf(defaults), [
    ["agent", agentDefaults],
    ["agent", agentDefaults],
    ["workflow", workflowDefaults]
  ]);
});

test("given constraints replace the defaults whole: a partial object records only its own fields", async () => {
  const { custom, planFile } = await main();
  const agentConstraints = { minScore: 0.9, minImprovement: 0.05, requireAllPassed: true, maxFailedSuites: 0, maxFailedScenarios: 0 };
  assert.deepEqual(constraintsOf(custom), [
    ["agent", agentConstraints],
    ["agent", agentConstraints],
    ["workflow", { minImprovement: 0.1 }]
  ]);
  // The written plan file, which `omega optimize --plan` reads, carries the same partial object.
  assert.deepEqual((planFile as { constraints: unknown }).constraints, { minImprovement: 0.1 });
});
