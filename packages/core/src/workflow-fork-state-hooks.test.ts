// Fork-state copy rule on MA16 step-hook paths (merge lens #5186 A): in a workflow with state channels, a value a
// beforeNode or afterNode hook returns is copied as data, like every other state-derived value, without consulting an
// inherited serializer. Without state channels a hook value still takes JSON's conversion, as before.
import { describe, expect, it } from "vitest";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";
import type { WorkflowStepHooks } from "./workflow-step-hooks.js";
import type { JsonValue } from "./types.js";

const channels = {
  items: { reducer: "append", default: [{ seed: true }] },
  count: { reducer: "sum", default: 10 }
} satisfies NonNullable<AgentWorkflow["state"]>["channels"];

function stateful(): AgentWorkflow {
  return {
    id: "fork-state-hooks", name: "Fork state hooks", state: { channels }, outputNodeId: "next",
    nodes: [{ id: "start", kind: "input" }, { id: "out", kind: "output", config: { inputFrom: "state" } },
      { id: "next", kind: "output", config: { inputFrom: "nodes.out" } }],
    edges: [{ id: "first", source: "start", target: "out" }, { id: "second", source: "out", target: "next" }]
  };
}

/** Run with an inherited toJSON on every plain object; count only calls on the state aggregate (own count + items). */
async function instrumented(hooks: WorkflowStepHooks | undefined) {
  const original = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
  let aggregateCalls = 0;
  Object.defineProperty(Object.prototype, "toJSON", { configurable: true, value(this: object) {
    if (Object.hasOwn(this, "count") && Object.hasOwn(this, "items")) aggregateCalls++;
    return this;
  } });
  try {
    const run = await new AgentWorkflowRunner(hooks === undefined ? {} : { stepHooks: hooks }).run(stateful(), { input: null });
    return { run, aggregateCalls };
  } finally {
    if (original) Object.defineProperty(Object.prototype, "toJSON", original);
    else Reflect.deleteProperty(Object.prototype, "toJSON");
  }
}

const expected = { items: [{ seed: true }], count: 10 };

describe("state-derived values returned by step hooks", () => {
  it("control: the run without hooks never calls the aggregate's inherited serializer", async () => {
    const { run, aggregateCalls } = await instrumented(undefined);
    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual(expected);
    expect(aggregateCalls).toBe(0);
  });

  it("a beforeNode hook that supplies the step's own state input keeps the aggregate as data", async () => {
    const hooks: WorkflowStepHooks = { beforeNode: (ctx) => ctx.node.id === "out" ? { output: ctx.nodeInput as JsonValue } : undefined };
    const { run, aggregateCalls } = await instrumented(hooks);
    expect(run.status).toBe("succeeded");
    expect(run.steps.find((step) => step.nodeId === "out")!.output).toEqual(expected);
    expect(run.output).toEqual(expected);
    expect(aggregateCalls).toBe(0);
  });

  it("an afterNode hook that returns the step's output unchanged keeps the aggregate as data", async () => {
    const hooks: WorkflowStepHooks = { afterNode: (ctx, outcome) => ctx.node.id === "out" ? { output: outcome.output as JsonValue } : undefined };
    const { run, aggregateCalls } = await instrumented(hooks);
    expect(run.status).toBe("succeeded");
    expect(run.steps.find((step) => step.nodeId === "out")!.output).toEqual(expected);
    expect(run.output).toEqual(expected);
    expect(aggregateCalls).toBe(0);
  });

  it("without state channels a hook value still takes JSON's conversion (a Date becomes its ISO string)", async () => {
    const at = new Date("2026-11-18T00:00:00.000Z");
    const workflow: AgentWorkflow = { id: "plain-hooks", name: "Plain hooks", outputNodeId: "out",
      nodes: [{ id: "start", kind: "input" }, { id: "out", kind: "output", config: { inputFrom: "input" } }],
      edges: [{ id: "edge", source: "start", target: "out" }] };
    const hooks: WorkflowStepHooks = { beforeNode: (ctx) => ctx.node.id === "out" ? { output: { at } as unknown as JsonValue } : undefined };
    const run = await new AgentWorkflowRunner({ stepHooks: hooks }).run(workflow, { input: null });
    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual({ at: at.toISOString() });
  });
});
