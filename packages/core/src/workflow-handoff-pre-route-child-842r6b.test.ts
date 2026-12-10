import { functionModel } from "@omega/core/testing";
import { expect, it, vi } from "vitest";
import { createOmega } from "./framework.js";
import type { AgentSpec, JsonObject } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint } from "./workflow.js";
import { WorkflowApprovalBindingError } from "./workflow-approval-scope.js";
import { workflowRunApprovalRequests, workflowRunRecord } from "./workflow-runs.js";

function enclose(id: string, kind: "workflow" | "map", child: AgentWorkflow): AgentWorkflow {
  return {
    id: `${id}-workflow`, name: id,
    nodes: [{ id, kind, config: { workflow: child as unknown as JsonObject } }], edges: []
  };
}

function removeHandoffRoutes(value: unknown): number {
  if (value === null || typeof value !== "object") return 0;
  const record = value as Record<string, unknown>;
  const count = Object.hasOwn(record, "handoffRoute") ? 1 : 0;
  delete record.handoffRoute;
  return Object.values(record).reduce<number>((sum, member) => sum + removeHandoffRoutes(member), count);
}

it.each([
  { kind: "workflow", alias: "nested/handoff:route" },
  { kind: "map", alias: "nested[0]/handoff:route" },
  { kind: "grandchild", alias: "outer/nested/handoff:route" }
] as const)("refuses a pre-route $kind handoff decision before dispatch", async ({ kind, alias }) => {
  const respond = vi.fn(() => "ready");
  const model = functionModel({ id: "legacy-child-handoff-model", respond });
  const agents: AgentSpec[] = [
    { id: "source", name: "Source", instructions: "Prepare the handoff.", model: model.id, tools: [], handoffPolicies: [{ toAgentId: "target", requireApproval: true }] },
    { id: "target", name: "Target", instructions: "Handle the handoff.", model: model.id, tools: [] }
  ];
  const { runtime } = createOmega({ agents, providers: [model] });
  const leaf: AgentWorkflow = {
    id: "legacy-handoff", name: "Legacy handoff",
    nodes: agents.map(({ id }) => ({ id, kind: "agent", config: { agentId: id } })),
    edges: [{ id: "route", source: "source", target: "target" }]
  };
  const nested = enclose("nested", kind === "map" ? "map" : "workflow", leaf);
  const workflow = kind === "grandchild" ? enclose("outer", "workflow", nested) : nested;
  const input = { input: kind === "map" ? ["release"] : "release" };
  const run = await new AgentWorkflowRunner({ runtime, agents }).run(workflow, input);
  expect(run.status).toBe("waiting");

  // Model a pre-route checkpoint at each layer that records the wait.
  const checkpoint: AgentWorkflowCheckpoint = JSON.parse(JSON.stringify(run.checkpoints.at(-1)));
  expect(removeHandoffRoutes(checkpoint)).toBeGreaterThanOrEqual(kind === "grandchild" ? 3 : 2);
  const pending = workflowRunApprovalRequests(workflowRunRecord({ workflow, input, run: { ...run, checkpoints: [checkpoint] } }));
  expect(pending).toMatchObject([{ approvalId: alias, id: expect.stringMatching(/^approval:v1:/), checkpointId: checkpoint.id }]);

  const onEvent = vi.fn();
  const onCheckpoint = vi.fn();
  const resume = new AgentWorkflowRunner({ runtime, agents, onEvent, onCheckpoint }).resume(workflow,
    { ...input, metadata: { workflowApprovals: { [pending[0]!.id]: true } } }, { checkpoint, runId: run.id });
  const outcome = await resume.then(({ status }) => status, (error: unknown) => error);
  expect(outcome).toBeInstanceOf(WorkflowApprovalBindingError);
  expect(outcome).toHaveProperty("message", expect.stringMatching(/checkpoint was recorded before handoff routes/));
  expect(respond).toHaveBeenCalledTimes(1);
  expect(onEvent).not.toHaveBeenCalled();
  expect(onCheckpoint).not.toHaveBeenCalled();
});
