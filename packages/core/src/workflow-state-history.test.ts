// Deterministic local workflows and stored fixtures only; no providers or network.
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint } from "./workflow.js";
import { InMemoryWorkflowRunStore } from "./workflow-runs.js";
import { planWorkflowFork, WorkflowForkError, type WorkflowForkRequest } from "./workflow-fork.js";
import type { JsonObject, JsonValue } from "./types.js";
import type { WorkflowStateUpdateOptions } from "./workflow-state-history.js";

const workflow: AgentWorkflow = {
  id: "state-history", name: "State history", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "left", kind: "decision" },
    { id: "right", kind: "decision" },
    { id: "final", kind: "output", config: { inputFrom: "nodes.input" } }
  ],
  edges: [
    { id: "input-left", source: "input", target: "left", kind: "branch", condition: { path: "output.route", equals: "left" } },
    { id: "input-right", source: "input", target: "right", kind: "branch", condition: { path: "output.route", equals: "right" } },
    { id: "left-final", source: "left", target: "final" },
    { id: "right-final", source: "right", target: "final" }
  ]
};

async function fixture(paused = false) {
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ providers: new ProviderRegistry() }),
    ...(paused ? { breakpoints: { after: ["input"] } } : {})
  });
  const input = { input: { route: "left", nested: { count: 1 }, removed: true } };
  const run = await runner.run(workflow, input);
  const store = new InMemoryWorkflowRunStore();
  const record = await store.save({ workflow, input, run });
  return { runner, input, run, store, record, checkpoint: run.checkpoints[0]! };
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => { throw new Error("Expected refusal"); }, (error: unknown) => error);
}

function forkRefusal(request: WorkflowForkRequest): WorkflowForkError {
  try { planWorkflowFork(request); } catch (error) {
    if (error instanceof WorkflowForkError) return error;
    throw error;
  }
  throw new Error("Expected fork refusal");
}

describe("workflowStateHistory", () => {
  it("returns all checkpoints newest first in stored order, with an exact copied snapshot shape", async () => {
    const { workflowStateHistory } = await import("./workflow-state-history.js");
    const { store, run, input } = await fixture();
    // Sequence, not timestamp/superstep sorting: terminal snapshots can share a superstep and clocks can skew.
    const checkpoints = run.checkpoints.map((checkpoint, index) => ({
      ...checkpoint, createdAt: index === 0 ? "2030-01-01T00:00:00.000Z" : "2020-01-01T00:00:00.000Z"
    }));
    await store.save({ workflow, input, run: { ...run, checkpoints } });
    const history = await workflowStateHistory(store, run.id);
    expect(history).toEqual([...checkpoints].reverse().map((checkpoint) => ({
      checkpointId: checkpoint.id, superstep: checkpoint.superstep,
      status: checkpoint.phase === "finished" ? "succeeded" : "running",
      nextNodeIds: checkpoint.nextNodeIds, createdAt: checkpoint.createdAt, state: checkpoint.state
    })));
    expect(history[0]).not.toBe(checkpoints.at(-1));
    expect(history[0]!.state).not.toBe(checkpoints.at(-1)!.state);
    expect(history[0]!.nextNodeIds).not.toBe(checkpoints.at(-1)!.nextNodeIds);
  });

  it("paginates exclusively before a checkpoint ID, with limit applied after the cursor", async () => {
    const { workflowStateHistory } = await import("./workflow-state-history.js");
    const { store, run } = await fixture();
    const all = await workflowStateHistory(store, run.id);
    const first = await workflowStateHistory(store, run.id, { limit: 2 });
    const second = await workflowStateHistory(store, run.id, { before: first.at(-1)!.checkpointId, limit: 2 });
    expect([...first, ...second]).toEqual(all);
    expect(await workflowStateHistory(store, run.id, { before: all[0]!.checkpointId, limit: 1 })).toEqual([all[1]]);
    expect(await workflowStateHistory(store, run.id, { before: all.at(-1)!.checkpointId })).toEqual([]);
    expect(await workflowStateHistory(store, run.id, { limit: 100 })).toEqual(all);
  });

  it("deep-copies nested state and frontier arrays so mutations never reach stored or later snapshots", async () => {
    const { workflowStateHistory } = await import("./workflow-state-history.js");
    const { store, run } = await fixture();
    const before = structuredClone(run);
    const history = await workflowStateHistory(store, run.id);
    const oldest = history.at(-1)!;
    const nodes = oldest.state.nodes as JsonObject;
    ((nodes.input as JsonObject).nested as JsonObject).count = 99;
    (oldest.nextNodeIds as string[]).push("unexpected");
    oldest.state.extra = { bad: true };
    expect((await store.get(run.id))!.run).toEqual(before);
    expect((history[0]!.state.nodes as JsonObject).input).toEqual({ route: "left", nested: { count: 1 }, removed: true });
    expect((await workflowStateHistory(store, run.id)).at(-1)!.state).toEqual(before.checkpoints[0]!.state);
  });

  it("maps phases, not the final run status, and omits absent createdAt", async () => {
    const { workflowStateHistory } = await import("./workflow-state-history.js");
    const { store, run, input, checkpoint } = await fixture();
    const phases = ["after_superstep", "waiting", "failed", "finished"] as const;
    const checkpoints = phases.map((phase, index) => ({ ...checkpoint, id: `phase-${index}`, phase }));
    const { createdAt: _createdAt, ...undated } = checkpoints[0]!;
    checkpoints[0] = undated as AgentWorkflowCheckpoint;
    await store.save({ workflow, input, run: { ...run, checkpoints } });
    const history = await workflowStateHistory(store, run.id);
    expect(history.map((snapshot) => snapshot.status)).toEqual(["succeeded", "failed", "waiting", "running"]);
    expect(history.at(-1)).not.toHaveProperty("createdAt");
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("refuses invalid limit %s", async (limit) => {
    const { workflowStateHistory } = await import("./workflow-state-history.js");
    const { store, run } = await fixture();
    await expect(workflowStateHistory(store, run.id, { limit })).rejects.toBeInstanceOf(RangeError);
  });

  it("ignores inherited option getters and accepts null-prototype own options", async () => {
    const { workflowStateHistory } = await import("./workflow-state-history.js");
    const { store, run } = await fixture();
    const inherited = Object.create({
      get limit() { throw new Error("inherited limit accessed"); },
      get before() { throw new Error("inherited cursor accessed"); }
    }) as { limit?: number; before?: string };
    expect(await workflowStateHistory(store, run.id, inherited)).toHaveLength(run.checkpoints.length);
    expect(await workflowStateHistory(store, run.id, Object.assign(Object.create(null), { limit: 1 }))).toHaveLength(1);
  });

  it("refuses unknown runs and cursors instead of returning unrelated history", async () => {
    const { workflowStateHistory } = await import("./workflow-state-history.js");
    const { store, run } = await fixture();
    await expect(workflowStateHistory(store, "missing-run")).rejects.toThrow("Workflow run not found: missing-run");
    const error = await caught(workflowStateHistory(store, run.id, { before: "missing-checkpoint" }));
    expect(error).toBeInstanceOf(WorkflowForkError);
    expect(error).toMatchObject({ code: "checkpoint_not_found", details: { checkpointId: "missing-checkpoint" } });
  });

  it("returns an empty history for a known run with no checkpoints but still refuses an unknown cursor", async () => {
    const { workflowStateHistory } = await import("./workflow-state-history.js");
    const { store, run, input } = await fixture();
    await store.save({ workflow, input, run: { ...run, checkpoints: [] } });
    expect(await workflowStateHistory(store, run.id)).toEqual([]);
    await expect(workflowStateHistory(store, run.id, { before: "missing" })).rejects.toMatchObject({ code: "checkpoint_not_found" });
  });
});

describe("updateWorkflowState", () => {
  const builtIns: [string, object][] = [
    ["Date", new Date(0)], ["nested Map", new Map([["count", 1]])], ["Set", new Set([1])],
    ["RegExp", /value/], ["Uint8Array", new Uint8Array([1])], ["Float64Array", new Float64Array([1])],
    ["ArrayBuffer", new ArrayBuffer(1)], ["DataView", new DataView(new ArrayBuffer(1))],
    ["Promise", Promise.resolve(1)], ["Error", new Error("value")],
    ["WeakMap", new WeakMap()], ["WeakSet", new WeakSet()],
    ["Boolean wrapper", new Boolean(false)], ["Number wrapper", new Number(1)], ["String wrapper", new String("value")]
  ];

  it.each(builtIns)("refuses %s output instead of silently copying a record", async (_label, value) => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run, checkpoint } = await fixture();
    const before = structuredClone(await store.get(run.id));
    await expect(updateWorkflowState(store, workflow, run.id, {
      checkpointId: checkpoint.id, nodeId: "input",
      output: { route: "right", nested: { value } } as unknown as JsonObject
    })).rejects.toBeInstanceOf(TypeError);
    expect(await store.get(run.id)).toEqual(before);
  });

  it("refuses nested Map entries iterator output and leaves the stored run unchanged", async () => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run, checkpoint } = await fixture();
    const before = structuredClone(await store.get(run.id));
    const error = await caught(updateWorkflowState(store, workflow, run.id, {
      checkpointId: checkpoint.id, nodeId: "input",
      output: { route: "right", values: new Map([["x", 1]]).entries() } as unknown as JsonObject
    }));
    expect(await store.get(run.id)).toEqual(before);
    expect(error).toBeInstanceOf(TypeError);
    expect(error).toHaveProperty("message", "Workflow state output must contain only finite, acyclic JSON data.");
  });

  it("refuses nested Set values iterator output and leaves the stored run unchanged", async () => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run, checkpoint } = await fixture();
    const before = structuredClone(await store.get(run.id));
    const error = await caught(updateWorkflowState(store, workflow, run.id, {
      checkpointId: checkpoint.id, nodeId: "input",
      output: { route: "right", values: new Set([1]).values() } as unknown as JsonObject
    }));
    expect(await store.get(run.id)).toEqual(before);
    expect(error).toBeInstanceOf(TypeError);
    expect(error).toHaveProperty("message", "Workflow state output must contain only finite, acyclic JSON data.");
  });

  it("refuses nested generator object output and leaves the stored run unchanged", async () => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run, checkpoint } = await fixture();
    const before = structuredClone(await store.get(run.id));
    const error = await caught(updateWorkflowState(store, workflow, run.id, {
      checkpointId: checkpoint.id, nodeId: "input",
      output: { route: "right", values: (function* () { yield 1; })() } as unknown as JsonObject
    }));
    expect(await store.get(run.id)).toEqual(before);
    expect(error).toBeInstanceOf(TypeError);
    expect(error).toHaveProperty("message", "Workflow state output must contain only finite, acyclic JSON data.");
  });

  it.each([
    ["SharedArrayBuffer", new SharedArrayBuffer(1)],
    ["vm-realm Date", runInNewContext("new Date(0)") as unknown]
  ])("refuses %s before planner refusal and leaves the stored run unchanged", async (_label, output) => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run, checkpoint } = await fixture();
    const before = structuredClone(await store.get(run.id));
    const options = { checkpointId: checkpoint.id, nodeId: "missing-node" };
    await expect(updateWorkflowState(store, workflow, run.id, { ...options, output: null })).rejects.toBeInstanceOf(WorkflowForkError);
    const error = await caught(updateWorkflowState(store, workflow, run.id, { ...options, output: output as JsonValue }));
    expect(await store.get(run.id)).toEqual(before);
    expect(error).toBeInstanceOf(TypeError);
  });

  it.each(builtIns)("accepts unbranded own-data records inheriting %s prototypes", async (_label, value) => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run, checkpoint } = await fixture();
    const prototype = Object.setPrototypeOf({
      inherited: "ignored",
      toJSON() { throw new Error("inherited serializer accessed"); }
    }, Object.getPrototypeOf(value)) as object;
    const output = Object.assign(Object.create(prototype), { route: "right" }) as JsonObject;
    const { plan } = await updateWorkflowState(store, workflow, run.id, {
      checkpointId: checkpoint.id, nodeId: "input", output
    });
    expect((plan.checkpoint.state.nodes as JsonObject).input).toEqual({ route: "right" });
    expect(plan.frontier).toEqual(["right"]);
  });

  it("accepts plain custom-prototype and null-prototype records, ignoring inherited values", async () => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run, checkpoint } = await fixture();
    const prototype = Object.create({
      get inherited() { throw new Error("inherited value accessed"); },
      get constructor() { throw new Error("inherited constructor accessed"); },
      get [Symbol.toStringTag]() { throw new Error("inherited tag accessed"); },
      toJSON() { throw new Error("inherited serializer accessed"); }
    }) as object;
    const nested = Object.assign(Object.create(null), { count: 2 }) as JsonObject;
    const output = Object.assign(Object.create(prototype), { route: "right", nested }) as JsonObject;
    const { plan } = await updateWorkflowState(store, workflow, run.id, {
      checkpointId: checkpoint.id, nodeId: "input", output
    });
    expect((plan.checkpoint.state.nodes as JsonObject).input).toEqual({ route: "right", nested: { count: 2 } });
    expect(plan.frontier).toEqual(["right"]);
  });

  it("ignores inherited toJSON when storing output and routing the resumed branch", async () => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run, checkpoint, runner } = await fixture();
    const output = Object.assign(Object.create({ toJSON() { return { route: "left" }; } }), { route: "right" }) as JsonObject;
    const { plan } = await updateWorkflowState(store, workflow, run.id, { checkpointId: checkpoint.id, nodeId: "input", output });
    expect((plan.checkpoint.state.nodes as JsonObject).input).toEqual({ route: "right" });
    expect(plan.frontier).toEqual(["right"]);
    const resumed = await runner.resume(workflow, plan.input, {
      checkpoint: plan.checkpoint, previousSteps: plan.previousSteps, previousCheckpoints: plan.previousCheckpoints
    });
    expect(resumed.steps.map((step) => step.nodeId)).toEqual(["input", "right", "final"]);
    expect(resumed.output).toEqual({ route: "right" });
  });

  it("copies nested own data, arrays and __proto__ keys without invoking inherited serializers", async () => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run, checkpoint } = await fixture();
    const nested = Object.assign(Object.create({ ignored: undefined, toJSON() { throw new Error("inherited serializer"); } }), { count: 2 }) as JsonObject;
    const list = [nested, null, true, "text", 3];
    Object.setPrototypeOf(list, Object.assign(Object.create(Array.prototype), { toJSON() { throw new Error("array serializer"); } }));
    const output = { route: "right", nested, list, safe: JSON.parse('{"__proto__":{"kept":true}}') as JsonValue };
    const { plan } = await updateWorkflowState(store, workflow, run.id, { checkpointId: checkpoint.id, nodeId: "input", output });
    expect((plan.checkpoint.state.nodes as JsonObject).input).toEqual({
      route: "right", nested: { count: 2 }, list: [{ count: 2 }, null, true, "text", 3],
      safe: JSON.parse('{"__proto__":{"kept":true}}')
    });
    nested.count = 99;
    expect(((plan.checkpoint.state.nodes as JsonObject).input as JsonObject).nested).toEqual({ count: 2 });
  });

  it.each([
    ["undefined field", { bad: undefined }], ["function field", { bad() {} }],
    ["symbol field", { bad: Symbol("bad") }], ["bigint field", { bad: 1n }],
    ["NaN field", { bad: NaN }], ["infinite field", { bad: Infinity }],
    ["own toJSON function", { toJSON() { return {}; } }],
    ["undefined array element", [undefined]], ["sparse array", new Array(1)],
    ["inherited array element", Object.setPrototypeOf(new Array(1), { 0: "inherited" })],
    ["cycle", (() => { const value: Record<string, unknown> = {}; value.self = value; return value; })()]
  ])("refuses non-JSON own data: %s", async (_label, output) => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run, checkpoint } = await fixture();
    await expect(updateWorkflowState(store, workflow, run.id, {
      checkpointId: checkpoint.id, nodeId: "input", output: output as JsonValue
    })).rejects.toBeInstanceOf(TypeError);
  });

  it("ignores Object.prototype option pollution and restores it in finally", async () => {
    const { workflowStateHistory, updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run } = await fixture(true);
    const pollution = { limit: 0, before: "missing", checkpointId: "missing", nodeId: "input", output: null };
    const saved = Object.getOwnPropertyDescriptors(Object.prototype);
    let history: unknown;
    let plan: unknown;
    const errors: unknown[] = [];
    try {
      for (const [key, value] of Object.entries(pollution)) {
        Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
      }
      history = await workflowStateHistory(store, run.id, {});
      plan = (await updateWorkflowState(store, workflow, run.id, { nodeId: "input", output: null })).plan;
      errors.push(await caught(updateWorkflowState(store, workflow, run.id, { output: null } as WorkflowStateUpdateOptions)));
      errors.push(await caught(updateWorkflowState(store, workflow, run.id, { nodeId: "input" } as WorkflowStateUpdateOptions)));
    } finally {
      for (const key of Object.keys(pollution)) {
        if (Object.hasOwn(saved, key)) Object.defineProperty(Object.prototype, key, saved[key]!);
        else Reflect.deleteProperty(Object.prototype, key);
      }
    }
    expect(history).toHaveLength(run.checkpoints.length);
    expect(plan).toMatchObject({ fromCheckpointId: run.checkpoints.at(-1)!.id });
    for (const error of errors) expect(error).toBeInstanceOf(TypeError);
  });

  it("matches direct planner refusals for child checkpoint and child node IDs", async () => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { runner, store } = await fixture();
    const child: AgentWorkflow = { id: "child", name: "Child", entryNodeIds: ["child-input"], outputNodeId: "child-input",
      nodes: [{ id: "child-input", kind: "wait" }], edges: [] };
    const nested: AgentWorkflow = { id: "nested", name: "Nested", entryNodeIds: ["input"], outputNodeId: "parent",
      nodes: [{ id: "input", kind: "input" }, { id: "parent", kind: "workflow", config: { workflow: child as unknown as JsonObject } }],
      edges: [{ id: "input-parent", source: "input", target: "parent" }] };
    const input = { input: { value: 1 } };
    const run = await runner.run(nested, input);
    expect(run.status).toBe("waiting");
    await store.save({ workflow: nested, input, run });
    const childCheckpoint = run.steps.find((step) => step.nodeId === "parent")!.childRuns![0]!.checkpoint!;
    expect(childCheckpoint).toBeDefined();
    const source = { workflow: nested, input, steps: run.steps, checkpoints: run.checkpoints };
    for (const options of [
      { checkpointId: childCheckpoint.id, nodeId: "parent", output: null },
      { checkpointId: run.checkpoints[0]!.id, nodeId: "child-input", output: null }
    ]) {
      const expected = forkRefusal({ source, workflow: nested, checkpointId: options.checkpointId,
        patch: [{ nodeId: options.nodeId, op: "replace", path: "", value: null }] });
      expect(expected.code).toBe("fork_child_level");
      const actual = await caught(updateWorkflowState(store, nested, run.id, options));
      expect(actual).toBeInstanceOf(WorkflowForkError);
      expect(actual).toMatchObject({ code: expected.code, message: expected.message, details: expected.details });
    }
  });

  it("replaces the whole output, reroutes a real resumed runner, and never writes the parent", async () => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run, checkpoint, runner } = await fixture();
    const before = structuredClone(await store.get(run.id));
    const output = { route: "right", nested: { count: 2 } };
    const { checkpoint: changed, plan } = await updateWorkflowState(store, workflow, run.id, {
      checkpointId: checkpoint.id, nodeId: "input", output
    });
    expect(changed).toBe(plan.checkpoint);
    expect(changed.id).not.toBe(checkpoint.id);
    expect((changed.state.nodes as JsonObject).input).toEqual(output);
    expect(plan).toMatchObject({ kind: "fork", fromCheckpointId: checkpoint.id, frontier: ["right"], wasFrontier: ["left"] });
    const resumed = await runner.resume(workflow, plan.input, {
      checkpoint: changed, previousSteps: plan.previousSteps, previousCheckpoints: plan.previousCheckpoints
    });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.steps.map((step) => step.nodeId)).toEqual(["input", "right", "final"]);
    expect(resumed.output).toEqual(output);
    expect((await store.list()).map((record) => record.id)).toEqual([run.id]);
    expect(await store.get(run.id)).toEqual(before);
  });

  it("defaults to the last stored checkpoint, including a breakpoint snapshot", async () => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run } = await fixture(true);
    expect(run.status).toBe("waiting");
    const { plan } = await updateWorkflowState(store, workflow, run.id, { nodeId: "input", output: { route: "right" } });
    expect(plan.fromCheckpointId).toBe(run.checkpoints.at(-1)!.id);
    expect(plan.frontier).toEqual(["right"]);
  });

  it("does not silently skip a finished latest checkpoint to find an editable one", async () => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run } = await fixture();
    await expect(updateWorkflowState(store, workflow, run.id, { nodeId: "input", output: null })).rejects.toMatchObject({
      code: "patch_requires_after_step_checkpoint", details: { checkpointId: run.checkpoints.at(-1)!.id, phase: "finished" }
    });
  });

  it("refuses unknown runs, unknown checkpoint IDs and checkpoint-less runs", async () => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run, input } = await fixture();
    const options = { nodeId: "input", output: null };
    await expect(updateWorkflowState(store, workflow, "missing-run", options)).rejects.toThrow("Workflow run not found: missing-run");
    await expect(updateWorkflowState(store, workflow, run.id, { ...options, checkpointId: "missing" })).rejects.toMatchObject({
      code: "checkpoint_not_found", details: { checkpointId: "missing" }
    });
    await store.save({ workflow, input, run: { ...run, checkpoints: [] } });
    await expect(updateWorkflowState(store, workflow, run.id, options)).rejects.toMatchObject({ code: "checkpoint_not_found" });
  });

  it("propagates planner refusal type, code, message and details for phase, scope, unknown node, graph and forbidden decisions", async () => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run, input, checkpoint } = await fixture();
    const source = { workflow, input, steps: run.steps, checkpoints: run.checkpoints };
    const requests = [
      { workflow, checkpointId: run.checkpoints.at(-1)!.id, nodeId: "input" },
      { workflow, checkpointId: checkpoint.id, nodeId: "final" },
      { workflow, checkpointId: checkpoint.id, nodeId: "missing-node" },
      { workflow: { ...workflow, nodes: workflow.nodes.filter((node) => node.id !== "input") }, checkpointId: checkpoint.id, nodeId: "input" },
      ...(["approval", "wait"] as const).map((kind) => ({
        workflow: { ...workflow, nodes: [...workflow.nodes, { id: "gate", kind }] }, checkpointId: checkpoint.id, nodeId: "gate"
      }))
    ];
    for (const request of requests) {
      const expected = forkRefusal({ source, workflow: request.workflow, checkpointId: request.checkpointId, allowGraphChange: true,
        patch: [{ nodeId: request.nodeId, op: "replace", path: "", value: null }] });
      const actual = await caught(updateWorkflowState(store, request.workflow, run.id, {
        checkpointId: request.checkpointId, nodeId: request.nodeId, output: null, allowGraphChange: true
      }));
      expect(actual).toBeInstanceOf(WorkflowForkError);
      expect(actual).toMatchObject({ code: expected.code, message: expected.message, details: expected.details });
    }
  });

  it("ignores inherited checkpointId and refuses inherited required nodeId or output without reading their getters", async () => {
    const { updateWorkflowState } = await import("./workflow-state-history.js");
    const { store, run } = await fixture(true);
    const inheritedCheckpoint = Object.assign(Object.create({
      get checkpointId() { throw new Error("inherited checkpoint accessed"); }
    }), { nodeId: "input", output: null }) as { checkpointId?: string; nodeId: string; output: null };
    const { plan } = await updateWorkflowState(store, workflow, run.id, inheritedCheckpoint);
    expect(plan.fromCheckpointId).toBe(run.checkpoints.at(-1)!.id);
    expect((plan.checkpoint.state.nodes as JsonObject).input).toBeNull();
    for (const key of ["nodeId", "output"] as const) {
      const options = { nodeId: "input", output: null } as { nodeId?: string; output?: null };
      delete options[key];
      Object.setPrototypeOf(options, Object.defineProperty({}, key, { get() { throw new Error("inherited required field accessed"); } }));
      await expect(updateWorkflowState(store, workflow, run.id, options as { nodeId: string; output: null })).rejects.toBeInstanceOf(TypeError);
    }
  });
});
