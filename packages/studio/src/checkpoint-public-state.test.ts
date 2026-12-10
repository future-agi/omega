// `state.gotoRuns` is scheduling input for the runner: no read model shows it, and a goto does not carry an older goto's list forward.
import type { AgentWorkflowCheckpoint } from "@omega/core";
import { describe, expect, it } from "vitest";
import { publicCheckpointState, publicStreamEvent } from "./checkpoint-public-state.js";
import { plannedWithGoto } from "./interrupts/decision-goto.js";

describe("gotoRuns in checkpoint state", () => {
  it("is left out of the public state and nothing else is", () => {
    expect(publicCheckpointState({ steps: [], gotoRuns: ["d"] })).toEqual({ steps: [] });
    expect(publicCheckpointState({ steps: [], gotoRun: { arrived: {} } })).toEqual({ steps: [] });
    expect(publicCheckpointState({ steps: [], gotoRuns: ["d"], gotoRun: {} })).toEqual({ steps: [] });
    const plain = { steps: [] };
    expect(publicCheckpointState(plain)).toBe(plain);
    expect(publicCheckpointState(null)).toBeNull();
    expect(publicCheckpointState([1])).toEqual([1]);
  });

  it("is not carried forward by a goto that adds no plain node", () => {
    const base = { id: "c1", phase: "waiting", superstep: 2, nextNodeIds: ["ask", "d"], completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], createdAt: "now",
      state: { steps: [], gotoRuns: ["d"] } } as unknown as AgentWorkflowCheckpoint;
    const planned = { core: { checkpoint: base, previousCheckpoints: [base], frontier: base.nextNodeIds }, plan: { frontier: base.nextNodeIds } } as never;
    const next = plannedWithGoto(planned, { targets: [{ node: "d" }] }) as unknown as { core: { checkpoint: AgentWorkflowCheckpoint } };
    expect(next.core.checkpoint.state).not.toHaveProperty("gotoRuns");
    expect(base.state).toHaveProperty("gotoRuns");
  });
});

describe("publicStreamEvent", () => {
  const checkpoint = (state: object) => ({ id: "c", phase: "waiting", superstep: 1, nextNodeIds: ["ask"], state });
  const event = (rest: object) => ({ kind: "workflow.waiting", workflowId: "w", ...rest }) as never;

  it("strips the goto marker from an event's checkpoint, the checkpoints of a run output and the checkpoints of a nested child run", () => {
    const marked = { steps: [], gotoRun: { arrived: {} }, gotoRuns: ["d"] };
    const served = publicStreamEvent(event({
      checkpoint: checkpoint(marked),
      step: { nodeId: "sub", childRuns: [{ checkpoints: [checkpoint(marked)], steps: [{ nodeId: "deep", childRuns: [{ checkpoints: [checkpoint(marked)] }] }] }] }
    })) as unknown as { checkpoint: { state: object }; step: { childRuns: Array<{ checkpoints: Array<{ state: object }>; steps: Array<{ childRuns: Array<{ checkpoints: Array<{ state: object }> }> }> }> } };
    expect(served.checkpoint.state).toEqual({ steps: [] });
    expect(served.step.childRuns[0]!.checkpoints[0]!.state).toEqual({ steps: [] });
    expect(served.step.childRuns[0]!.steps[0]!.childRuns[0]!.checkpoints[0]!.state).toEqual({ steps: [] });
    expect(JSON.stringify(served)).not.toMatch(/gotoRuns?"/);
  });

  it("leaves a graph's own output alone, also when it looks like a checkpoint's state", () => {
    const look = { state: { gotoRun: 1, gotoRuns: ["x"] }, nextNodeIds: [] };
    const original = event({ output: look, step: { nodeId: "n", output: look, input: look, childRuns: [{ output: look, steps: [{ output: look }] }] } });
    const served = publicStreamEvent(original);
    expect(served).toBe(original);
    expect(JSON.stringify(served)).toContain('"gotoRun":1');
  });
});
