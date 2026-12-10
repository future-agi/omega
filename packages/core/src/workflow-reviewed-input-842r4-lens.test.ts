import { expect, it, vi } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { workflowRunApprovalRequests, workflowRunRecord } from "./workflow-runs.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";

it("runs an approved step with the checked reducer input", async () => {
  const reduce = vi.fn(() => "different").mockReturnValueOnce("reviewed").mockReturnValueOnce("reviewed");
  const workflow: AgentWorkflow = {
    id: "review-reduced-input", name: "Review reduced input", entryNodeIds: ["source"], outputNodeId: "review",
    nodes: [
      { id: "source", kind: "input" },
      { id: "review", kind: "approval", reduce: { label: reduce } }
    ],
    edges: [{ id: "source-review", source: "source", target: "review" }]
  };
  const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime() });
  const input = { input: { label: "fixture" } };
  const waiting = await runner.run(workflow, input);
  const [approval] = workflowRunApprovalRequests(workflowRunRecord({ workflow, input, run: waiting }));
  expect(approval?.input).toEqual({ label: "reviewed" });

  const continued = await runner.resume(workflow, { ...input, metadata: { workflowApprovals: { [approval!.id]: true } } }, {
    checkpoint: waiting.checkpoints.at(-1)!, runId: waiting.id
  });
  expect(continued.status).toBe("succeeded");
  expect(continued.steps.at(-1)?.input).toEqual(approval!.input);
  expect(reduce).toHaveBeenCalledTimes(2);
});
