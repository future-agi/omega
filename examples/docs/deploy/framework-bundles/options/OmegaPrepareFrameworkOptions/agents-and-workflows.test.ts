// `agents` picks the agents (the app's own by default); `workflows` adds each workflow, its agents,
// its eval suite and its optimization plan; a bundle with neither is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./agents-and-workflows.ts";

test("agents defaults to every agent on the app, and a list narrows it", async () => {
  const { everyAgent, oneAgent } = await main();
  assert.deepEqual(everyAgent.agentSpecs.map((spec) => spec.id), ["triage", "support"]);
  assert.deepEqual(everyAgent.evalSuites.map((suite) => suite.id), ["desk-triage-agent-eval", "desk-support-agent-eval"]);
  assert.deepEqual(oneAgent.agentSpecs.map((spec) => spec.id), ["support"]);
  assert.deepEqual(oneAgent.evalSuites.map((suite) => suite.id), ["desk-support-agent-eval"]);
});

test("a workflow brings its own agents, a workflow eval suite and a workflow optimization plan", async () => {
  const { teamOnly } = await main();
  assert.deepEqual(teamOnly.workflows.map((workflow) => workflow.id), ["refund-team"]);
  assert.deepEqual(teamOnly.agentSpecs.map((spec) => spec.id), ["triage", "support"], "the team's agents, with agents: []");
  assert.deepEqual(teamOnly.workflowEvalSuites.map((suite) => suite.id), ["desk-refund-team-workflow-eval"]);
  assert.deepEqual(teamOnly.optimizationPlans.map((plan) => [plan.id, plan.kind]), [
    ["desk-triage-agent-optimization", "agent"],
    ["desk-support-agent-optimization", "agent"],
    ["desk-refund-team-workflow-optimization", "workflow"]
  ]);
});

test("no agent and no workflow is an error", async () => {
  const { empty } = await main();
  assert.equal(empty, "createFrameworkBundle requires at least one agent or workflow.");
});
