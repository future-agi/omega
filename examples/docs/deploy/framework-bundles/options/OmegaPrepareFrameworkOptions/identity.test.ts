// The identity fields: `id` (or the slug of `name`) names every derived artifact; `description`,
// `version` and `metadata` are carried into the bundle and its manifest.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./identity.ts";

test("without id the bundle id is the slug of name; with id every derived name uses it", async () => {
  const { named, pinned } = await main();
  assert.equal(named.id, "support-desk-eu");
  assert.equal(named.description, undefined);
  assert.equal(named.version, undefined);
  assert.deepEqual(named.evalSuites.map((suite) => suite.id), ["support-desk-eu-support-agent-eval"]);

  assert.equal(pinned.id, "support-eu");
  assert.deepEqual(pinned.evalSuites.map((suite) => suite.id), ["support-eu-support-agent-eval"]);
  assert.deepEqual(pinned.optimizationPlans.map((plan) => plan.id), ["support-eu-support-agent-optimization"]);
  assert.deepEqual(pinned.releaseArtifacts.map((artifact) => artifact.uri), [
    "omega://framework/support-eu/agents/support.json",
    "omega://framework/support-eu/evals/support-eu-support-agent-eval.json",
    "omega://framework/support-eu/optimizations/support-eu-support-agent-optimization.json"
  ]);
});

test("description and version reach the manifest; metadata keeps your keys beside omega.framework", async () => {
  const { pinned, manifest } = await main();
  const content = manifest as { name: string; description: string; version: string };
  assert.deepEqual([content.name, content.description, content.version], [
    "Support Desk (EU)",
    "Refund answers for customers in the EU.",
    "2.1.0"
  ]);
  assert.equal(pinned.metadata.team, "support");
  assert.equal(pinned.metadata.ticket, "OPS-12");
  assert.deepEqual(pinned.metadata.omega, {
    framework: {
      bundleId: "support-eu",
      source: "@omega/core/framework",
      agents: 1,
      workflows: 0,
      evalSuites: 1,
      workflowEvalSuites: 0,
      optimizationPlans: 1,
      releaseArtifacts: 3
    }
  });
});
