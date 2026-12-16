// How much a stored run of a map step grows when its items' approvals are answered one at a time.
import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  InMemoryTraceSink,
  OmegaRuntime,
  agentWorkflowStreamEventToJson,
  continueWorkflowRunRecord,
  workflowApprovalQueue,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough,
  workflowRunRecord,
  type AgentWorkflow,
  type JsonObject,
  type WorkflowRunRecord
} from "./index.js";

const reviewOne: AgentWorkflow = {
  id: "review-one",
  name: "Review one",
  entryNodeIds: ["in"],
  outputNodeId: "out",
  nodes: [
    { id: "in", kind: "input" },
    { id: "approve", kind: "approval", config: { reason: "Approve this refund." } },
    { id: "out", kind: "output", config: { inputFrom: "input.id" } }
  ],
  edges: [
    { id: "a", source: "in", target: "approve" },
    { id: "b", source: "approve", target: "out" }
  ]
};

const batch: AgentWorkflow = {
  id: "batch",
  name: "Batch",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "each", kind: "map", config: { workflow: reviewOne as unknown as JsonObject, inputFrom: "input.items" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.each" } }
  ],
  edges: [
    { id: "input-each", source: "input", target: "each" },
    { id: "each-final", source: "each", target: "final" }
  ]
};

const roundTrip = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Approves the first queued approval and stores the continuation, the way `omega workflow approve` does. */
async function approveNext(runtime: OmegaRuntime, record: WorkflowRunRecord): Promise<WorkflowRunRecord> {
  const [approval] = workflowApprovalQueue([record]);
  const checkpoint = workflowRunCheckpoint(record, approval!.checkpointId);
  const approvals = (record.input.metadata?.workflowApprovals ?? {}) as JsonObject;
  const input = { ...record.input, metadata: { ...(record.input.metadata ?? {}), workflowApprovals: { ...approvals, [approval!.approvalId]: true } } };
  const streamEvents: JsonObject[] = [];
  const run = await new AgentWorkflowRunner({ runtime, onEvent: (event) => { streamEvents.push(agentWorkflowStreamEventToJson(event)); } }).resume(record.workflow, input, {
    checkpoint,
    previousSteps: record.run.steps.filter((step) => step.superstep <= checkpoint.superstep),
    previousCheckpoints: workflowRunCheckpointsThrough(record, checkpoint)
  });
  return roundTrip(workflowRunRecord(continueWorkflowRunRecord({
    record, workflow: record.workflow, input, run, streamEvents, checkpointId: checkpoint.id, source: "test"
  })));
}

/** The positions, among the records of `nodeId`, of those whose child runs still hold a checkpoint. */
function recordsWithChildCheckpoints(steps: readonly unknown[], nodeId: string): { readonly count: number; readonly holding: number[] } {
  const records = steps.filter((step) => (step as { nodeId?: unknown }).nodeId === nodeId) as Array<{ childRuns?: Array<{ checkpoint?: unknown }> }>;
  const holding = records.flatMap((step, index) => (step.childRuns ?? []).some((run) => run.checkpoint !== undefined) ? [index] : []);
  return { count: records.length, holding };
}

describe("a map step's stored run", () => {
  // Twenty approvals, each resuming the run and round-tripping its stored record through JSON, take 4 to 32 seconds on a
  // busy 4-core runner, more than vitest's 5-second default. The test bounds the stored size, not the time.
  it("keeps child checkpoints only on each step's latest record, so approving items one by one stays small", { timeout: 60_000 }, async () => {
    const items = 20;
    const runtime = new OmegaRuntime({ trace: new InMemoryTraceSink() });
    const input = { input: { items: Array.from({ length: items }, (_, index) => ({ id: `r${index}` })) } };
    const streamEvents: JsonObject[] = [];
    const parked = await new AgentWorkflowRunner({ runtime, onEvent: (event) => { streamEvents.push(agentWorkflowStreamEventToJson(event)); } }).run(batch, input);
    let record = roundTrip(workflowRunRecord({ workflow: batch, input, run: parked, streamEvents }));
    let approvals = 0;
    while (record.status === "waiting") {
      record = await approveNext(runtime, record);
      approvals += 1;
      // Only the step's newest record keeps its items' checkpoints: in the run, and in every checkpoint.
      for (const steps of [record.run.steps, ...record.run.checkpoints.map((checkpoint) => checkpoint.state.steps as unknown[])]) {
        const { count, holding } = recordsWithChildCheckpoints(steps, "each");
        expect(holding.every((index) => index === count - 1)).toBe(true);
      }
    }
    expect(approvals).toBe(items);
    expect(record.status).toBe("succeeded");
    expect(record.run.output).toEqual(Array.from({ length: items }, (_, index) => `r${index}`));
    // About 10 MB (the same 20 approvals as parallel steps of one graph store about 14 MB); about 40 MB
    // while every superseded record of the step kept its items' checkpoints.
    expect(JSON.stringify(record).length).toBeLessThan(20_000_000);
  });
});
