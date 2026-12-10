// The cycle is an error, so parseAgentWorkflow throws. Without it, what is left are warnings: nodes
// that cannot reach an output and a decision with no branch edges. `notes` has no incoming edge, so
// with no entryNodeIds it is an entry of its own, not an unreachable node.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./validation.ts";

test("validateAgentWorkflow reports errors and warnings; parseAgentWorkflow throws on errors", async () => {
  const { issues, thrown, fixed } = await main();
  assert.deepEqual(issues.map((issue) => [issue.severity, issue.message]), [
    ["error", "Workflow graph must be acyclic; cycle includes \"route\"."]
  ]);
  assert.equal(thrown, "Invalid AgentWorkflow:\n$.edges: Workflow graph must be acyclic; cycle includes \"route\".");
  assert.deepEqual(fixed.map((issue) => [issue.severity, issue.message]), [
    ["warning", "Node \"input\" cannot reach a workflow output."],
    ["warning", "Node \"route\" cannot reach a workflow output."],
    ["warning", "Node \"draft\" cannot reach a workflow output."],
    ["warning", "Node \"notes\" cannot reach a workflow output."],
    ["warning", "Decision node \"route\" has no branch or fallback edges."]
  ]);
});
