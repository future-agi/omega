// What each WorkflowEvalRunRecordInput and WorkflowEvalRunRecordFilter field does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryEvalRegistry, agentEvalFingerprint, agent, defineWorkflow, agentStep, type WorkflowEvalSuite, type WorkflowEvalSuiteResult } from "@omega/core";
import { main } from "./runs.ts";

test("a run keeps the suite version, the workflow, one ref per agent, and the result's totals", async () => {
  const { passing, failing } = await main();
  // suiteRecord links the run to the saved version.
  assert.equal(passing.suiteVersion, 1);
  assert.match(passing.suiteRecordId ?? "", /^wfevalsuite_/);
  // workflow: its id, name and a fingerprint of the whole graph.
  assert.deepEqual([passing.workflowId, passing.workflowName], ["reply", "Reply"]);
  assert.match(passing.workflowFingerprint, /^[0-9a-f]{64}$/);
  // agents: one ref per id (the repeated writer is kept once), sorted by id, each with a fingerprint.
  assert.deepEqual(passing.agents.map((ref) => ref.id), ["reviewer", "writer"]);
  const writer = agent({ name: "Writer", instructions: "Draft a reply.", model: "echo" });
  assert.equal(passing.agents[1]?.fingerprint, agentEvalFingerprint(writer.spec));
  // result: totals, trace ids and workflow run ids come from it.
  assert.deepEqual([passing.passed, passing.passedCases, passing.failedCases], [true, 1, 0]);
  assert.equal(passing.workflowRunIds.length, 1);
  assert.deepEqual([passing.label, passing.metadata], ["baseline", { build: "2026.09.25" }]);
  // Without suiteRecord, a run keeps only the suite id and the fingerprint of the suite that ran.
  assert.deepEqual([failing.suiteRecordId, failing.suiteVersion, failing.suiteId], [undefined, undefined, "reply-flow"]);
  assert.equal(failing.suiteFingerprint, passing.suiteFingerprint);
  // Without agents, the run stores an empty list.
  assert.deepEqual(failing.agents, []);
  assert.equal(failing.passed, false);
});

test("the filter keeps runs that match every set field; limit keeps the most recent", async () => {
  const { passing, failing, bySuite, byVersion, byWorkflow, failed, lastOne, shorthand } = await main();
  // Runs are listed oldest first: by the time they were recorded, then by record id.
  const newest = [passing, failing].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).at(-1);
  assert.deepEqual([...bySuite].sort(), ["baseline", "capped"]);
  assert.deepEqual(byVersion, ["baseline"]);
  assert.deepEqual(byWorkflow, ["capped"]);
  assert.deepEqual(failed, ["capped"]);
  assert.deepEqual(lastOne, [newest?.label]);
  assert.deepEqual(shorthand, bySuite);
});

test("nothing checks that the result came from the suite and workflow", async () => {
  const registry = new InMemoryEvalRegistry();
  const suite: WorkflowEvalSuite = { id: "a", cases: [{ id: "c", input: "x" }] };
  const other = defineWorkflow({ name: "Other", steps: [agentStep("s", agent({ name: "S", instructions: "x", model: "echo" }))] });
  const result: WorkflowEvalSuiteResult = { id: "b", workflowId: "b", passed: true, score: 1, passedCases: 0, failedCases: 0, caseResults: [] };
  const run = await registry.recordWorkflowRun({ suite, workflow: other.workflow, result });
  assert.deepEqual([run.suiteId, run.workflowId, run.passed], ["a", "other", true]);
});
