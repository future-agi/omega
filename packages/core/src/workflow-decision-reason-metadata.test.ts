import { describe, expect, it } from "vitest";
import * as core from "@omega/core";
import { continueWorkflowRunRecord, type AgentWorkflow, type AgentWorkflowRunOutput, type JsonValue } from "./index.js";

// Defect 4 of proof #15513: a decision `continueWorkflowRunRecord` takes reaches the run two ways, the `approval`
// argument and the `metadata.workflowApprovals` bag of the resumed input. A reject without a reason is refused on both
// when the continuation takes a decision. A continuation that takes no decision keeps its rules.

const MESSAGE = "Add a reason to reject: it is kept on the receipt and passed to the workflow";

const workflow: AgentWorkflow = {
  id: "reason-metadata-workflow",
  name: "Reason Metadata Workflow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input", label: "Input" },
    { id: "approval", kind: "approval", label: "Approval", config: { approvalId: "policy-approval", required: true } },
    { id: "later", kind: "approval", label: "Later", config: { approvalId: "later-approval", required: true } },
    { id: "final", kind: "output", label: "Final" }
  ],
  edges: [
    { id: "input-approval", source: "input", target: "approval", kind: "next" },
    { id: "approval-later", source: "approval", target: "later", kind: "next" },
    { id: "later-final", source: "later", target: "final", kind: "next" }
  ]
};

function run(id: string, status: "waiting" | "succeeded"): AgentWorkflowRunOutput {
  return {
    id, workflowId: workflow.id, traceId: `trace_${id}`, status,
    startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:00:01.000Z",
    steps: [], checkpoints: [], output: {}
  } as unknown as AgentWorkflowRunOutput;
}

function record(): any {
  return {
    id: "run_original", workflowId: workflow.id, traceId: "trace_original", status: "waiting",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    startedAt: "2026-01-01T00:00:00.000Z", workflow, input: { input: "x" }, run: run("run_original", "waiting"),
    streamEvents: [], metadata: {}
  };
}

const cont = (approvals: Record<string, JsonValue>, approval?: any) => continueWorkflowRunRecord({
  record: record(), workflow, input: { input: "x", metadata: { workflowApprovals: approvals } }, run: run("run_resumed", "succeeded"),
  checkpointId: "cp", source: "omega-cli-approval", ...(approval !== undefined ? { approval } : {})
});

function thrown(fn: () => unknown): any {
  try { fn(); } catch (error) { return error; }
  return undefined;
}

describe("defect 4: a reasonless reject in metadata.workflowApprovals is refused like the approval argument", () => {
  it.each([
    ["false", false],
    ["{ approved: false }", { approved: false }],
    ["{ approved: false, reason: blank }", { approved: false, reason: "   " }],
    ["{ decision: \"rejected\" }", { decision: "rejected" }],
    ["an empty string", ""]
  ] as const)("D4-METADATA-REJECT %s beside an approve: WorkflowDecisionError for that key", (_name, stored) => {
    const error = thrown(() => cont(
      { "policy-approval": { approved: true }, "later-approval": stored as JsonValue },
      { approvalId: "policy-approval", approved: true, reason: "" }
    ));
    expect(error, "no error was thrown").toBeDefined();
    expect(error).toBeInstanceOf((core as any).WorkflowDecisionError);
    expect(error.code).toBe("invalid_decision");
    expect(error.field).toBe("reason");
    expect(error.approvalId).toBe("later-approval");
    expect(error.message).toBe(MESSAGE);
  });
});

describe("CONTROL (same at both)", () => {
  it("a reasonless reject in the approval argument is refused with the reason message", () => {
    const error = thrown(() => cont({}, { approvalId: "policy-approval", approved: false }));
    expect(error?.message).toBe(MESSAGE);
    expect(error?.approvalId).toBe("policy-approval");
  });

  it("an approve without a reason passes, beside a stored approve without a reason and a stored reject with one", () => {
    const created = cont(
      { "policy-approval": true, "later-approval": { approved: false, reason: "Not this one." }, other: "approved" },
      { approvalId: "policy-approval", approved: true, reason: "" }
    );
    expect(created.metadata).toMatchObject({ approvalId: "policy-approval", approved: true });
  });

  it("a continuation that takes no decision keeps its rules: a stored reasonless reject does not throw", () => {
    const created = cont({ "later-approval": false });
    expect(created.run.id).toBe("run_original");
  });
});

// Proof finding F1: a stored `null` is read as the runner reads it. An approval step treats a null decision as an
// approve (`rawDecision ?? true`, workflow.ts), so it passes; a handoff route reads it as a reject with no reason.
describe("F1: a stored null decision is read as the runner reads it", () => {
  it("F1-NULL-APPROVAL-KEY: a null under an approval key passes, as the approval step approves it", () => {
    const created = thrown(() => cont({ "later-approval": null }, { approvalId: "policy-approval", approved: true, reason: "" }));
    expect(created).toBeUndefined();
  });

  it("F1-NULL-HANDOFF-KEY: a null under a handoff key is a reasonless reject, refused under that key", () => {
    const error = thrown(() => cont({ "handoff:edge-1": null }, { approvalId: "policy-approval", approved: true, reason: "" }));
    expect(error?.message).toBe(MESSAGE);
    expect(error?.approvalId).toBe("handoff:edge-1");
  });
});
