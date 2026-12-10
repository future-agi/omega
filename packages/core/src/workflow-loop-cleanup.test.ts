import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { functionModel } from "./testing.js";
import * as scheduling from "./workflow-scheduling.js";
import { workflowGraphFingerprint } from "./workflow-graph-fingerprint.js";
import {
  AgentWorkflowRunner,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent
} from "./workflow.js";

const input = { message: "routing fixture", nested: { values: [1, false, null] } };
afterEach(() => vi.restoreAllMocks());

function runtime() {
  return new OmegaRuntime({
    autoTracing: false,
    providers: new ProviderRegistry().register(functionModel({
      id: "unused",
      respond: () => { throw new Error("Pass-through routing must not call a model."); }
    }))
  });
}

function chain(count: number): AgentWorkflow {
  const nodes = Array.from({ length: count }, (_, index) => ({
    id: `n${index}`,
    kind: index === 0 ? "input" as const : index === count - 1 ? "output" as const : "decision" as const
  }));
  return {
    id: "loop-free-cleanup", name: "Loop-free cleanup", entryNodeIds: ["n0"], outputNodeId: `n${count - 1}`,
    nodes,
    edges: nodes.slice(1).map((node, index) => ({ id: `e${index}`, source: `n${index}`, target: node.id }))
  };
}

// Normalize only generated checkpoint identity and clocks; preserve every other checkpoint field and array order.
function normalized(checkpoints: readonly AgentWorkflowCheckpoint[]): unknown {
  return checkpoints.map(({ id: _id, createdAt: _createdAt, ...checkpoint }) => JSON.parse(JSON.stringify(checkpoint,
    (key, value) => key === "startedAt" || key === "endedAt" ? "<time>" : value)));
}

// Explicit baseline contents, not a comparison between two runs of the optimized implementation.
function expectedCheckpoints(workflow: AgentWorkflow) {
  const snapshots = workflow.nodes.map((_, superstep) => {
    const completed = workflow.nodes.slice(0, superstep + 1);
    return {
      phase: "after_superstep", superstep,
      graphFingerprint: workflowGraphFingerprint(workflow),
      completedNodeIds: completed.map((node) => node.id),
      scheduledNodeIds: completed.map((node) => node.id),
      matchedEdgeIds: workflow.edges.slice(0, Math.min(superstep + 1, workflow.edges.length)).map((edge) => edge.id),
      nextNodeIds: workflow.nodes.slice(superstep + 1, superstep + 2).map((node) => node.id),
      state: {
        input,
        nodes: Object.fromEntries(completed.map((node) => [node.id, input])),
        steps: completed.map((node, index) => ({
          nodeId: node.id, kind: node.kind, status: "succeeded", superstep: index,
          startedAt: "<time>", endedAt: "<time>", input, output: input
        }))
      }
    };
  });
  return [...snapshots, { ...snapshots.at(-1)!, phase: "finished" }];
}

describe("loop-free post-step routing cleanup", () => {
  it.each([8, 32])("%i-node chain inspects loop fields only on current outgoing edges during routing", async (count) => {
    const workflow = chain(count);
    let routing = false;
    let barrier = -1;
    let excludedReads = 0;
    const reads = Array.from({ length: count }, () => Array<number>(workflow.edges.length).fill(0));
    for (const [index, edge] of workflow.edges.entries()) {
      // An own getter returning undefined preserves a loop-free edge while counting field inspections.
      Object.defineProperty(edge, "loop", { enumerable: true, get() {
        if (routing) reads[barrier]![index]! += 1;
        else excludedReads += 1;
        return undefined;
      } });
    }
    // Measure after step execution and before frontier scheduling. In particular, validation,
    // loop-tracker construction and readiness checks are deliberately outside this routing counter.
    const nodeIsReady = scheduling.nodeIsReady;
    vi.spyOn(scheduling, "nodeIsReady").mockImplementation((...args) => {
      routing = false;
      return nodeIsReady(...args);
    });
    const onEvent = (event: AgentWorkflowStreamEvent) => {
      if (event.kind === "workflow.step.finished") {
        barrier = event.superstep!;
        routing = true;
      } else if (event.kind === "workflow.checkpointed") {
        routing = false; // The final barrier has no unscheduled node and hence no readiness call.
      }
    };
    const result = await new AgentWorkflowRunner({ runtime: runtime(), onEvent }).run(workflow, { input });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual(input);
    expect(normalized(result.checkpoints)).toEqual(expectedCheckpoints(workflow));
    expect(excludedReads).toBeGreaterThan(0);
    // One inspection discovers deciding loops, one checks each taken route; no graph-wide cleanup.
    expect(reads.flat().reduce((sum, value) => sum + value, 0)).toBe(2 * workflow.edges.length);
    expect(reads).toEqual(Array.from({ length: count }, (_, step) =>
      workflow.edges.map((_, index) => step === index ? 2 : 0)));
  });

  it.each([8, 32])("%i-node chain preserves complete checkpoint contents and matched-edge order", async (count) => {
    const workflow = chain(count);
    const result = await new AgentWorkflowRunner({ runtime: runtime() }).run(workflow, { input });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual(input);
    expect(normalized(result.checkpoints)).toEqual(expectedCheckpoints(workflow));
  });

  it("resumes every intermediate chain checkpoint with the same checkpoint suffix", async () => {
    const workflow = chain(8);
    const result = await new AgentWorkflowRunner({ runtime: runtime() }).run(workflow, { input });
    expect(result.status).toBe("succeeded");
    for (const checkpoint of result.checkpoints.filter((item) => item.nextNodeIds.length > 0)) {
      const resumed = await new AgentWorkflowRunner({ runtime: runtime() }).resume(workflow, { input }, {
        checkpoint: JSON.parse(JSON.stringify(checkpoint)) as AgentWorkflowCheckpoint
      });
      expect(resumed.status).toBe("succeeded");
      expect(resumed.output).toEqual(input);
      // Resume retains its supplied checkpoint, then appends the same later snapshots.
      expect(normalized(resumed.checkpoints)).toEqual(expectedCheckpoints(workflow).slice(checkpoint.superstep));
    }
  });
});
