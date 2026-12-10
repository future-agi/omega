import { describe, expect, it } from "vitest";
import {
  continueWorkflowRunRecord,
  summarizeWorkflowRunLineage,
  workflowRunContinuations,
  workflowRunLineageRunIds
} from "./workflow-run-lineage.js";
import {
  InMemoryWorkflowRunStore,
  workflowApprovalQueue,
  workflowRunRecord,
  type WorkflowRunRecord
} from "./workflow-runs.js";
import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowRunOutput } from "./workflow.js";

const workflow: AgentWorkflow = {
  id: "approval-workflow",
  name: "Approval Workflow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input", label: "User input" },
    {
      id: "approval",
      kind: "approval",
      label: "Policy approval",
      config: { approvalId: "policy-approval", reason: "Review before publication.", required: true }
    },
    { id: "final", kind: "output", label: "Final output" }
  ],
  edges: [
    { id: "input-approval", source: "input", target: "approval", kind: "next" },
    { id: "approval-final", source: "approval", target: "final", kind: "next" }
  ]
};

describe("workflow run lineage", () => {
  it("continues the original durable run instead of spawning a second one", async () => {
    const store = new InMemoryWorkflowRunStore();
    const original = await store.save({ workflow, input: { input: "rc-1" }, run: waitingRun("run_original") });

    const continued = await store.save(continueWorkflowRunRecord({
      record: original,
      workflow,
      input: { input: "rc-1" },
      run: succeededRun("run_resumed"),
      checkpointId: "cp_waiting",
      source: "omega-cli-approval",
      approval: { approvalId: "policy-approval", approved: true, reason: "Approved." }
    }));

    expect(continued.id).toBe("run_original");
    expect(continued.status).toBe("succeeded");
    expect(await store.list()).toHaveLength(1);
    expect(continued.createdAt).toBe(original.createdAt);
    expect(continued.run.id).toBe("run_original");
  });

  it("records every continuation run id as lineage", async () => {
    const store = new InMemoryWorkflowRunStore();
    const original = await store.save({ workflow, input: { input: "rc-1" }, run: waitingRun("run_original") });

    const first = await store.save(continueWorkflowRunRecord({
      record: original,
      workflow,
      input: { input: "rc-1" },
      run: waitingRun("run_resume_1"),
      checkpointId: "cp_waiting",
      source: "omega-cli-resume"
    }));
    const second = await store.save(continueWorkflowRunRecord({
      record: first,
      workflow,
      input: { input: "rc-1" },
      run: succeededRun("run_resume_2"),
      checkpointId: "cp_waiting",
      source: "omega-cli-approval",
      approval: { approvalId: "policy-approval", approved: true, reason: "Approved." }
    }));

    expect(workflowRunContinuations(second).map((item) => item.runId)).toEqual(["run_resume_1", "run_resume_2"]);
    expect(workflowRunLineageRunIds(second)).toEqual(["run_original", "run_resume_1", "run_resume_2"]);
    expect(summarizeWorkflowRunLineage(second)).toMatchObject({
      runId: "run_original",
      status: "succeeded",
      continuationCount: 2
    });
    expect(second.metadata).toMatchObject({ approvalId: "policy-approval", approved: true });
  });

  it("drops the approval from the queue once the original run is resolved", async () => {
    const store = new InMemoryWorkflowRunStore();
    const original = await store.save({ workflow, input: { input: "rc-1" }, run: waitingRun("run_original") });
    expect(workflowApprovalQueue([original])).toHaveLength(1);

    const continued = await store.save(continueWorkflowRunRecord({
      record: original,
      workflow,
      input: { input: "rc-1" },
      run: succeededRun("run_resumed"),
      checkpointId: "cp_waiting",
      source: "omega-cli-approval",
      approval: { approvalId: "policy-approval", approved: true, reason: "Approved." }
    }));

    expect(workflowApprovalQueue(await store.list())).toEqual([]);
    expect(continued.status).toBe("succeeded");
  });

  it("keeps a still-waiting continuation visible in the approval queue", async () => {
    const store = new InMemoryWorkflowRunStore();
    const original = await store.save({ workflow, input: { input: "rc-1" }, run: waitingRun("run_original") });

    // Resume with no approval decision: the run waits on the same approval and
    // must not suppress itself out of the queue.
    await store.save(continueWorkflowRunRecord({
      record: original,
      workflow,
      input: { input: "rc-1" },
      run: waitingRun("run_resumed"),
      checkpointId: "cp_waiting",
      source: "omega-cli-resume"
    }));

    const queue = workflowApprovalQueue(await store.list());
    expect(queue.map((request) => [request.runId, request.approvalId])).toEqual([["run_original", "policy-approval"]]);
  });

  it("keeps a legacy cross-run supersede suppression working", () => {
    const original = workflowRunRecord({ workflow, input: { input: "rc-1" }, run: waitingRun("run_original") });
    const legacySuccessor: WorkflowRunRecord = workflowRunRecord({
      workflow,
      input: { input: "rc-1" },
      run: succeededRun("run_successor"),
      metadata: { resumedFromRunId: "run_original", resumedFromCheckpointId: "cp_waiting" }
    });

    expect(workflowApprovalQueue([original, legacySuccessor])).toEqual([]);
  });
});

function waitingCheckpoint(): AgentWorkflowCheckpoint {
  return {
    id: "cp_waiting",
    phase: "waiting",
    superstep: 1,
    createdAt: "2026-09-01T00:00:01.000Z",
    completedNodeIds: ["input"],
    scheduledNodeIds: ["input", "approval"],
    matchedEdgeIds: ["input-approval"],
    nextNodeIds: ["approval"],
    state: {
      input: "rc-1",
      nodes: { input: "rc-1" },
      steps: [
        {
          nodeId: "approval",
          kind: "approval",
          status: "waiting",
          superstep: 1,
          startedAt: "2026-09-01T00:00:01.000Z",
          endedAt: "2026-09-01T00:00:01.000Z",
          input: "rc-1",
          waiting: {
            kind: "approval",
            nodeId: "approval",
            label: "Policy approval",
            reason: "Review before publication.",
            approvalId: "policy-approval",
            input: "rc-1"
          }
        }
      ]
    }
  } as unknown as AgentWorkflowCheckpoint;
}

function waitingRun(id: string): AgentWorkflowRunOutput {
  return {
    id,
    workflowId: workflow.id,
    traceId: `trace_${id}`,
    status: "waiting",
    supersteps: 2,
    startedAt: "2026-09-01T00:00:00.000Z",
    endedAt: "2026-09-01T00:00:01.000Z",
    output: null,
    steps: [],
    checkpoints: [waitingCheckpoint()]
  } as unknown as AgentWorkflowRunOutput;
}

function succeededRun(id: string): AgentWorkflowRunOutput {
  return {
    id,
    workflowId: workflow.id,
    traceId: `trace_${id}`,
    status: "succeeded",
    supersteps: 4,
    startedAt: "2026-09-01T00:00:02.000Z",
    endedAt: "2026-09-01T00:00:03.000Z",
    output: "done",
    steps: [],
    checkpoints: [waitingCheckpoint(), {
      id: "cp_final",
      phase: "after_superstep",
      superstep: 3,
      createdAt: "2026-09-01T00:00:03.000Z",
      completedNodeIds: ["input", "approval", "final"],
      scheduledNodeIds: ["input", "approval", "final"],
      matchedEdgeIds: ["input-approval", "approval-final"],
      nextNodeIds: [],
      state: { input: "rc-1", nodes: {}, steps: [] }
    } as unknown as AgentWorkflowCheckpoint]
  } as unknown as AgentWorkflowRunOutput;
}
