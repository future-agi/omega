import { describe, expect, it } from "vitest";
import * as core from "@omega/core";
import { AgentWorkflowRunner, OmegaRuntime, continueWorkflowRunRecord, type AgentWorkflow, type AgentWorkflowRunOutput } from "./index.js";

const MESSAGE = "Add a reason to reject: it is kept on the receipt and passed to the workflow";

const workflow: AgentWorkflow = {
  id: "reason-workflow",
  name: "Reason Workflow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input", label: "Input" },
    { id: "approval", kind: "approval", label: "Approval", config: { approvalId: "policy-approval", reason: "Review.", required: true } },
    { id: "final", kind: "output", label: "Final" }
  ],
  edges: [
    { id: "input-approval", source: "input", target: "approval", kind: "next" },
    { id: "approval-final", source: "approval", target: "final", kind: "next" }
  ]
};

function run(id: string, status: "waiting" | "succeeded"): AgentWorkflowRunOutput {
  return {
    id, workflowId: workflow.id, traceId: `trace_${id}`, status,
    startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:00:01.000Z",
    steps: [], checkpoints: [], output: {}
  } as unknown as AgentWorkflowRunOutput;
}

const record = () => {
  const created = {
    id: "run_original", workflowId: workflow.id, traceId: "trace_original", status: "waiting",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    startedAt: "2026-01-01T00:00:00.000Z", workflow, input: { input: "x" }, run: run("run_original", "waiting"),
    streamEvents: [], metadata: {}
  };
  return created as any;
};

const cont = (approval?: any) => continueWorkflowRunRecord({
  record: record(), workflow, input: { input: "x" }, run: run("run_resumed", "succeeded"),
  checkpointId: "cp", source: "omega-cli-approval", ...(approval ? { approval } : {})
});

function thrown(fn: () => unknown): any {
  try { fn(); } catch (error) { return error; }
  return undefined;
}

function expectDecisionError(error: any, approvalId: string) {
  const c = core as any;
  expect(typeof c.WorkflowDecisionError).toBe("function");
  expect(error).toBeInstanceOf(c.WorkflowDecisionError);
  expect(error).toBeInstanceOf(Error);
  expect(error.code).toBe("invalid_decision");
  expect(error.field).toBe("reason");
  expect(error.approvalId).toBe(approvalId);
  expect(error.message).toBe(MESSAGE);
}

describe("workflow reject reason", () => {
  it("exports the exact message", () => {
    expect((core as any).WORKFLOW_REJECT_REASON_REQUIRED).toBe(MESSAGE);
  });

  it("validator throws for a reject with no reason", () => {
    const c = core as any;
    expect(typeof c.assertWorkflowDecisionReason).toBe("function");
    expectDecisionError(thrown(() => c.assertWorkflowDecisionReason({ approvalId: "a1", approved: false })), "a1");
  });

  it.each(["", "   ", "\n\t"])("validator throws for a blank reason %j", (reason) => {
    const c = core as any;
    expect(typeof c.assertWorkflowDecisionReason).toBe("function");
    expectDecisionError(thrown(() => c.assertWorkflowDecisionReason({ approvalId: "a2", approved: false, reason })), "a2");
  });

  it("validator passes an approve with no reason and a reject with a reason", () => {
    const c = core as any;
    expect(typeof c.assertWorkflowDecisionReason).toBe("function");
    expect(() => c.assertWorkflowDecisionReason({ approvalId: "a", approved: true })).not.toThrow();
    expect(() => c.assertWorkflowDecisionReason({ approvalId: "a", approved: false, reason: "No." })).not.toThrow();
  });

  it("continueWorkflowRunRecord throws for a reasonless or blank reject", () => {
    expectDecisionError(thrown(() => cont({ approvalId: "policy-approval", approved: false })), "policy-approval");
    expectDecisionError(thrown(() => cont({ approvalId: "policy-approval", approved: false, reason: "  " })), "policy-approval");
  });

  it("continueWorkflowRunRecord accepts a reasonless approve", () => {
    const created = thrown(() => cont({ approvalId: "policy-approval", approved: true }));
    expect(created).toBeUndefined();
    expect((core as any).WORKFLOW_REJECT_REASON_REQUIRED).toBe(MESSAGE);
  });
});

describe("GUARD", () => {
  it("continueWorkflowRunRecord without approval is unchanged", () => {
    const created = cont();
    expect(created.run.id).toBe("run_original");
    expect(created.metadata).not.toHaveProperty("approvalId");
    expect(created.metadata).not.toHaveProperty("approved");
  });

  it("a reject with a reason routes as before", () => {
    const created = cont({ approvalId: "policy-approval", approved: false, reason: "Not this one" });
    expect(created.metadata).toMatchObject({ approvalId: "policy-approval", approved: false, reason: "Not this one" });
  });

  it("a reasonless approve is recorded", () => {
    const created = cont({ approvalId: "policy-approval", approved: true, reason: "" });
    expect(created.metadata).toMatchObject({ approvalId: "policy-approval", approved: true });
  });

  it("runner.resume with a reasonless reject does not throw and acts as before", async () => {
    const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime() });
    const waiting = await runner.run(workflow, { input: "x" });
    expect(waiting.status).toBe("waiting");
    const checkpoint = waiting.checkpoints.at(-1)!;
    const resumed = await runner.resume(
      workflow,
      { input: "x", metadata: { workflowApprovals: { "policy-approval": { approved: false } } } },
      { checkpoint }
    );
    expect(resumed.status).toBe("refused");
  });
});
