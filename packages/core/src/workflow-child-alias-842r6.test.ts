import { expect, it } from "vitest";
import type { JsonObject } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";
import { WorkflowApprovalBindingError } from "./workflow-approval-scope.js";
import { workflowRunApprovalRequests, workflowRunRecord } from "./workflow-runs.js";

const child: AgentWorkflow = {
  id: "parallel-reviews", name: "Parallel reviews", outputNodeId: "result",
  nodes: [
    { id: "left", kind: "approval", config: { approvalId: "release", inputFrom: "input.left" } },
    { id: "right", kind: "approval", config: { approvalId: "release", inputFrom: "input.right" } },
    { id: "result", kind: "output" }
  ],
  edges: ["left", "right"].map(source => ({ id: `${source}-result`, source, target: "result", condition: { path: "output.kind", equals: "approval" } }))
};
const workflow: AgentWorkflow = {
  id: "parent-review", name: "Parent review", outputNodeId: "review", edges: [],
  nodes: [{ id: "review", kind: "workflow", config: { workflow: child as unknown as JsonObject } }]
};
const input = { input: { left: "document A", right: "document B" } };

async function waiting() {
  const run = await new AgentWorkflowRunner({}).run(workflow, input);
  expect(run.status).toBe("waiting");
  const gates = workflowRunApprovalRequests(workflowRunRecord({ workflow, input, run }));
  expect(gates).toMatchObject([
    { approvalId: "review/release", id: expect.stringMatching(/^approval:v1:/), input: "document A" },
    { approvalId: "review/release", id: expect.stringMatching(/^approval:v1:/), input: "document B" }
  ]);
  expect(gates[0]!.id).not.toBe(gates[1]!.id);
  const resume = (workflowApprovals: JsonObject) => new AgentWorkflowRunner({}).resume(workflow,
    { ...input, metadata: { workflowApprovals } }, { checkpoint: run.checkpoints.at(-1)!, runId: run.id });
  return { gates, resume };
}

it("routes exact bound IDs to their own parallel child approvals", async () => {
  const { gates: [left, right], resume } = await waiting();
  const run = await resume({ [left!.id]: true, [right!.id]: { approved: false, reason: "Hold document B" } });
  expect(run.status).toBe("succeeded");
  expect(run.output).toMatchObject({ inputs: [
    { nodeId: "left", approved: true, input: "document A" },
    { nodeId: "right", approved: false, input: "document B", reason: "Hold document B" }
  ] });
});

it("refuses a shared child alias and names both exact bound IDs", async () => {
  const { gates, resume } = await waiting();
  const decision = resume({ "review/release": true });
  await expect(decision).rejects.toBeInstanceOf(WorkflowApprovalBindingError);
  for (const { id } of gates) await expect(decision).rejects.toThrow(id);
});
