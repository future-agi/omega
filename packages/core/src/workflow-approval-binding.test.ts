import { expect, it, vi } from "vitest";
import { approvalStep, defineWorkflow, inputStep, mapStep, toolStep } from "./framework.js";
import { planWorkflowFork } from "./workflow-fork.js";
import { defineTool } from "./tools.js";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { AgentWorkflowRunner } from "./workflow.js";
import type { JsonObject } from "./types.js";
import { workflowRunApprovalRequests, workflowRunRecord } from "./workflow-runs.js";

function fixture() {
  const effect = vi.fn(() => "sent");
  const send = defineTool({ name: "send", description: "Send the order", inputSchema: { type: "object" }, execute: effect });
  const { workflow } = defineWorkflow({ name: "Two approvals", steps: [
    inputStep(), approvalStep("first", { approvalId: "release" }), approvalStep("second", { approvalId: "release" }), toolStep("send", send)
  ] });
  return { workflow, effect, runner: new AgentWorkflowRunner({ runtime: new OmegaRuntime({ providers: new ProviderRegistry() }) }) };
}

it("restricts a resume decision to the waiting gate when a later gate uses the same alias", async () => {
  const { workflow, runner, effect } = fixture();
  const input = { input: { amount: 10 } };
  const first = await runner.run(workflow, input);
  const next = await runner.resume(workflow, { ...input, metadata: { workflowApprovals: { release: true } } }, { checkpoint: first.checkpoints.at(-1)! });
  expect(next.steps.map(step => [step.nodeId, step.status])).not.toContainEqual(["second", "succeeded"]);
  expect(next.status).toBe("waiting");
  expect(next.steps.at(-1)).toMatchObject({ nodeId: "second", status: "waiting" });
  expect(effect).not.toHaveBeenCalled();
});

it("refuses a bound decision copied to another run, waiting checkpoint or different arguments", async () => {
  const { workflow, runner, effect } = fixture();
  const input = { input: { amount: 10 } };
  const left = await runner.run(workflow, input);
  const right = await runner.run(workflow, input);
  const [approval] = workflowRunApprovalRequests(workflowRunRecord({ workflow, input, run: left }));
  const decision = { ...input, metadata: { workflowApprovals: { [approval!.id]: true } } };
  const checkpoint = left.checkpoints.at(-1)!;
  await expect(runner.resume(workflow, decision, { checkpoint: right.checkpoints.at(-1)!, runId: right.id })).rejects.toThrow(/approval/i);
  await expect(runner.resume(workflow, { ...decision, input: { amount: 999 } }, { checkpoint, runId: left.id })).rejects.toThrow(/approval/i);
  const advanced = await runner.resume(workflow, decision, { checkpoint, runId: left.id });
  expect(advanced.steps.at(-1)).toMatchObject({ nodeId: "second", status: "waiting" });
  await expect(runner.resume(workflow, decision, { checkpoint: advanced.checkpoints.at(-1)!, runId: left.id })).rejects.toThrow(/approval/i);
  expect(effect).not.toHaveBeenCalled();
});

it("refuses a bound decision on replay from before the waiting checkpoint", async () => {
  const { workflow, runner, effect } = fixture();
  const input = { input: { amount: 10 } };
  const waiting = await runner.run(workflow, input);
  const [approval] = workflowRunApprovalRequests(workflowRunRecord({ workflow, input, run: waiting }));
  const source = { workflow, input, steps: waiting.steps, checkpoints: waiting.checkpoints };
  const beforeGate = waiting.checkpoints.find(checkpoint => checkpoint.phase === "after_superstep")!;
  const plan = planWorkflowFork({ source, workflow, checkpointId: beforeGate.id });
  await expect(runner.resume(workflow, {
    ...plan.input, metadata: { workflowApprovals: { release: true, [approval!.id]: true } }
  }, { checkpoint: plan.checkpoint, runId: waiting.id })).rejects.toThrow(/waiting checkpoint/);
  expect(effect).not.toHaveBeenCalled();
});

it("refuses a bound map approval if its restored item input differs from the displayed review", async () => {
  const item = defineWorkflow({ name: "Item review", steps: [approvalStep("review", { approvalId: "release", inputFrom: "input" })] });
  const { workflow } = defineWorkflow({ name: "Batch", steps: [mapStep("items", item)] });
  const events = vi.fn();
  const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ providers: new ProviderRegistry() }), onEvent: events });
  const input = { input: [{ amount: 10 }, { amount: 20 }] };
  const waiting = await runner.run(workflow, input);
  const request = workflowRunApprovalRequests(workflowRunRecord({ workflow, input, run: waiting }))[1]!;
  const checkpoint = structuredClone(waiting.checkpoints.at(-1)!);
  const steps = checkpoint.state.steps as JsonObject[];
  const map = steps.find(step => step.nodeId === "items")!;
  const child = (map.childRuns as JsonObject[]).find(run => run.index === 1)!;
  ((child.checkpoint as JsonObject).state as JsonObject).input = { amount: 900 };
  events.mockClear();
  await expect(runner.resume(workflow, { ...input, metadata: { workflowApprovals: { [request.id]: true } } }, { checkpoint, runId: waiting.id }))
    .rejects.toThrow(/current gate arguments/);
  expect(events).not.toHaveBeenCalled();
});
