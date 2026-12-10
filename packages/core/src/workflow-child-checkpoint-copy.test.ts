// Fork-state copy rule on child-run records (lens #5263 conditional P2): when a stateful child workflow pauses, the
// parent keeps the child's checkpoint (its state and any state barrier) on the step record. That copy, and the copy
// read back on resume, keep the child's state-derived data as data, without consulting an inherited serializer.
import { describe, expect, it } from "vitest";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";
import type { JsonObject } from "./types.js";

const child: AgentWorkflow = {
  id: "stateful-child", name: "Stateful child", outputNodeId: "out",
  state: { channels: { items: { reducer: "append", default: [{ seed: true }] }, count: { reducer: "sum", default: 10 } } },
  nodes: [{ id: "in", kind: "input" }, { id: "hold", kind: "wait", config: { resumeKey: "reply" } },
    { id: "out", kind: "output", config: { inputFrom: "state" } }],
  edges: [{ id: "a", source: "in", target: "hold" }, { id: "b", source: "hold", target: "out" }]
};

const parent: AgentWorkflow = {
  id: "stateless-parent", name: "Stateless parent", outputNodeId: "out",
  nodes: [{ id: "start", kind: "input" }, { id: "W", kind: "workflow", config: { workflow: child as unknown as JsonObject } },
    { id: "out", kind: "output", config: { inputFrom: "nodes.W" } }],
  edges: [{ id: "first", source: "start", target: "W" }, { id: "second", source: "W", target: "out" }]
};

/** The same parent with one state channel, never written: it only selects the state-data copy rule for the parent's own outputs. */
const statefulParent: AgentWorkflow = { ...parent, id: "stateful-parent", state: { channels: { note: { reducer: "last", default: "" } } } };

/** Count inherited toJSON calls on the child's state aggregate (an object with own `count` and `items`). */
async function counting<T>(body: () => Promise<T>): Promise<{ result: T; calls: number }> {
  const original = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
  let calls = 0;
  Object.defineProperty(Object.prototype, "toJSON", { configurable: true, value(this: object) {
    if (Object.hasOwn(this, "count") && Object.hasOwn(this, "items")) calls++;
    return this;
  } });
  try { return { result: await body(), calls }; }
  finally {
    if (original) Object.defineProperty(Object.prototype, "toJSON", original);
    else Reflect.deleteProperty(Object.prototype, "toJSON");
  }
}

describe("a paused stateful child's checkpoint on the parent's step record", () => {
  it("is recorded and resumed without calling the child aggregate's inherited serializer", async () => {
    const runner = new AgentWorkflowRunner();
    const { result: parked, calls: parkCalls } = await counting(() => runner.run(parent, { input: null }));
    expect(parked.status).toBe("waiting");
    const step = parked.steps.find((item) => item.nodeId === "W")!;
    const saved = step.childRuns?.[0]?.checkpoint;
    expect(saved?.state.state).toEqual({ items: [{ seed: true }], count: 10 });
    expect(parkCalls).toBe(0);

    const { result: resumed } = await counting(() => runner.resume(parent,
      { input: null, metadata: { workflowResumes: { "W/reply": "done" } } }, { checkpoint: parked.checkpoints.at(-1)! }));
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual({ items: [{ seed: true }], count: 10 });
    // A stateless parent copies its own node outputs with JSON semantics (cloneFor's rule), so this case does not count
    // resume; the next case keeps the aggregate out of the parent's outputs and does (lens #5681).
  });

  it("with a stateless parent that keeps only a scalar, resuming reads the child checkpoint back without its serializer", async () => {
    // W projects the scalar `count`, so the parent's own outputs never hold the aggregate: any counted call on resume
    // comes from reading the paused child's checkpoint back, which must use the state-data copy whatever the parent is.
    const scalarParent: AgentWorkflow = { ...parent, id: "scalar-parent", nodes: [parent.nodes[0]!,
      { id: "W", kind: "workflow", config: { workflow: child as unknown as JsonObject, outputFrom: "output.count" } }, parent.nodes[2]!] };
    const runner = new AgentWorkflowRunner();
    const { result: parked, calls: parkCalls } = await counting(() => runner.run(scalarParent, { input: null }));
    expect(parked.status).toBe("waiting");
    expect(parkCalls).toBe(0);
    const { result: resumed, calls: resumeCalls } = await counting(() => runner.resume(scalarParent,
      { input: null, metadata: { workflowResumes: { "W/reply": "done" } } }, { checkpoint: parked.checkpoints.at(-1)! }));
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toBe(10);
    expect(resumeCalls).toBe(0);
  });

  it("with a stateful parent, park and resume never call the child aggregate's inherited serializer", async () => {
    const runner = new AgentWorkflowRunner();
    const { result: parked, calls: parkCalls } = await counting(() => runner.run(statefulParent, { input: null }));
    expect(parked.status).toBe("waiting");
    expect(parkCalls).toBe(0);
    const { result: resumed, calls: resumeCalls } = await counting(() => runner.resume(statefulParent,
      { input: null, metadata: { workflowResumes: { "W/reply": "done" } } }, { checkpoint: parked.checkpoints.at(-1)! }));
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual({ items: [{ seed: true }], count: 10 });
    expect(resumeCalls).toBe(0);
  });

  it.each(["map", "outputFrom"] as const)("a %s step over the paused stateful child keeps the child's outputs as data", async (shape) => {
    const step = shape === "map"
      ? { id: "W", kind: "map" as const, config: { workflow: child as unknown as JsonObject, input: [1, 2] } }
      : { id: "W", kind: "workflow" as const, config: { workflow: child as unknown as JsonObject, outputFrom: "output" } };
    const workflow: AgentWorkflow = { ...statefulParent, nodes: [parent.nodes[0]!, step, parent.nodes[2]!] };
    const runner = new AgentWorkflowRunner();
    const { result: parked, calls: parkCalls } = await counting(() => runner.run(workflow, { input: null }));
    expect(parked.status).toBe("waiting");
    expect(parkCalls).toBe(0);
    const keys = shape === "map" ? { "W[0]/reply": "done", "W[1]/reply": "done" } : { "W/reply": "done" };
    const { result: resumed, calls: resumeCalls } = await counting(() => runner.resume(workflow,
      { input: null, metadata: { workflowResumes: keys } }, { checkpoint: parked.checkpoints.at(-1)! }));
    expect(resumed.status).toBe("succeeded");
    const aggregate = { items: [{ seed: true }], count: 10 };
    expect(resumed.output).toEqual(shape === "map" ? [aggregate, aggregate] : aggregate);
    expect(resumeCalls).toBe(0);
  });

  it("control: without state channels the child's checkpoint still round-trips as JSON", async () => {
    const { state: _state, ...stateless } = child;
    const plainChild: AgentWorkflow = { ...stateless, id: "plain-child",
      nodes: [{ id: "in", kind: "input" }, { id: "hold", kind: "wait", config: { resumeKey: "reply" } },
        { id: "out", kind: "output", config: { inputFrom: "nodes.hold.value" } }] };
    const plainParent: AgentWorkflow = { ...parent, nodes: [parent.nodes[0]!,
      { id: "W", kind: "workflow", config: { workflow: plainChild as unknown as JsonObject } }, parent.nodes[2]!] };
    const runner = new AgentWorkflowRunner();
    const parked = await runner.run(plainParent, { input: null });
    expect(parked.status).toBe("waiting");
    const resumed = await runner.resume(plainParent,
      { input: null, metadata: { workflowResumes: { "W/reply": "done" } } }, { checkpoint: parked.checkpoints.at(-1)! });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toBe("done");
  });
});
