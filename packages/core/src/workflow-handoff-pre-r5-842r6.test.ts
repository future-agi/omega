import { expect, it, vi } from "vitest";
import { createOmega } from "./framework.js";
import { functionModel } from "./testing.js";
import type { AgentSpec, JsonObject } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint } from "./workflow.js";
import { WorkflowApprovalBindingError } from "./workflow-approval-scope.js";
import { workflowRunApprovalRequests, workflowRunRecord } from "./workflow-runs.js";

it("refuses a decision on a checkpoint that predates handoff routes", async () => {
  const respond = vi.fn(() => "ready");
  const model = functionModel({ id: "legacy-handoff-model", respond });
  const agents: AgentSpec[] = [
    { id: "source", name: "Source", instructions: "Prepare the handoff.", model: model.id, tools: [], handoffPolicies: [{ toAgentId: "target", requireApproval: true }] },
    { id: "target", name: "Target", instructions: "Handle the handoff.", model: model.id, tools: [] }
  ];
  const { runtime } = createOmega({ agents, providers: [model] });
  const workflow: AgentWorkflow = {
    id: "legacy-handoff", name: "Legacy handoff",
    nodes: agents.map(({ id }) => ({ id, kind: "agent", config: { agentId: id } })),
    edges: [{ id: "route", source: "source", target: "target" }]
  };
  const input = { input: "release" };
  const runner = new AgentWorkflowRunner({ runtime, agents });
  const run = await runner.run(workflow, input);
  expect(run.status).toBe("waiting");
  const checkpoint: AgentWorkflowCheckpoint = JSON.parse(JSON.stringify(run.checkpoints.at(-1)));
  const waiting = (checkpoint.state.steps as JsonObject[]).findLast(step => step.nodeId === "target")!.waiting as JsonObject;
  expect(waiting.handoffRoute).toEqual(expect.any(String));
  delete waiting.handoffRoute;
  const [gate] = workflowRunApprovalRequests(workflowRunRecord({ workflow, input, run: { ...run, checkpoints: [checkpoint] } }));
  expect(gate).toMatchObject({ approvalId: "handoff:route", checkpointId: checkpoint.id });
  const resume = new AgentWorkflowRunner({ runtime, agents }).resume(workflow,
    { ...input, metadata: { workflowApprovals: { [gate!.id]: true } } }, { checkpoint, runId: run.id });
  await expect(resume).rejects.toBeInstanceOf(WorkflowApprovalBindingError);
  await expect(resume).rejects.toThrow(/checkpoint (?:predates|was (?:recorded|written) before) handoff routes/i);
  expect(respond).toHaveBeenCalledTimes(1);
});
