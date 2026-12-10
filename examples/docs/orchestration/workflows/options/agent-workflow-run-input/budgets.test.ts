// The tool step receives the smallest of the three limits and where each came from, plus the
// workflow, run and step it runs in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./budgets.ts";

test("metadata budgets reach tool steps as subagentBudget", async () => {
  const output = (await main()) as { budget: Record<string, unknown>; workflow: Record<string, unknown> };
  assert.equal(output.budget.maxDurationMs, 30_000);
  assert.deepEqual(output.budget.constraints, [
    { source: "workflow.metadata.budget.maxDurationMs", maxDurationMs: 120_000 },
    { source: "input.metadata.workflowBudget.maxDurationMs", maxDurationMs: 60_000 },
    { source: "nodes.fetch.config.timeoutMs", maxDurationMs: 30_000 }
  ]);
  assert.equal(output.workflow.workflowId, "budgets");
  assert.equal(output.workflow.workflowNodeId, "fetch");
});
