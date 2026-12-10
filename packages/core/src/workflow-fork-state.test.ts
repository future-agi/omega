// Deterministic, provider-free fork planning and real checkpoint resume.
import { describe, expect, it, vi } from "vitest";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";
import { planWorkflowFork, type WorkflowForkRequest, type WorkflowForkWorkflow } from "./workflow-fork.js";
import { WorkflowForkError } from "./workflow-fork.js";
import type { JsonObject, JsonValue } from "./types.js";
import { copyWorkflowOutputValue, isWorkflowStateValue } from "./workflow-validation.js";
import { EchoModelProvider, OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool } from "./index.js";

const channels = {
  items: { reducer: "append", default: [{ seed: true }] },
  meta: { reducer: "merge", default: { keep: true, shared: "old" } },
  count: { reducer: "sum", default: 10 },
  latest: { reducer: "last", default: "old" },
  messages: { reducer: "messages", default: [{ id: "a", content: "old" }, { id: "b", content: "remove" }] }
} satisfies NonNullable<AgentWorkflow["state"]>["channels"];

async function fixture() {
  const workflow: AgentWorkflow = {
    id: "fork-state", name: "Fork state", state: { channels }, outputNodeId: "out",
    nodes: [{ id: "start", kind: "input" }, { id: "out", kind: "output", config: { inputFrom: "state" } }],
    edges: [{ id: "edge", source: "start", target: "out" }]
  };
  const input = { input: { untouched: true } };
  const run = await new AgentWorkflowRunner().run(workflow, input);
  expect(run.status).toBe("succeeded");
  const checkpoint = run.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 0)!;
  expect(checkpoint.nextNodeIds).toEqual(["out"]);
  return { source: { workflow, input, steps: run.steps, checkpoints: run.checkpoints }, workflow, checkpointId: checkpoint.id, checkpoint };
}

// The RED commit can compile against the old request contract.
function fork(request: Awaited<ReturnType<typeof fixture>>, patch: unknown) {
  return planWorkflowFork({ ...request, patch } as WorkflowForkRequest);
}

describe("reducer-backed fork state patches", () => {
  // Merge with child forks (lens #4996 P2): a state patch changes the aggregate, so the parent's saved replacement
  // barrier (base + contributions) is stale. Keeping it would let a later child fork at this superstep refold the
  // unpatched base and silently drop the edit; dropping it makes such a child fork take the existing refusal.
  it("a state-patched fork drops the parent's saved state barrier and child-fork marker; a nodes-only fork keeps them", async () => {
    const request = await fixture();
    const barrier = { base: { count: 10 }, contributions: [{ nodeId: "start", update: { count: 1 } }] } as unknown as JsonValue;
    const checkpoints = request.source.checkpoints.map((item) => item.id !== request.checkpointId ? item
      : { ...item, state: { ...item.state, stateBarrier: barrier, childForkState: true } });
    const withBarrier = { ...request, source: { ...request.source, checkpoints } };
    const patched = fork(withBarrier, { state: [{ channel: "count", update: 3 }] });
    expect(Object.hasOwn(patched.checkpoint.state, "stateBarrier")).toBe(false);
    expect(Object.hasOwn(patched.checkpoint.state, "childForkState")).toBe(false);
    const replay = fork(withBarrier, []);
    expect(replay.checkpoint.state).toMatchObject({ stateBarrier: barrier, childForkState: true });
  });

  it.each([
    ["items", [{ next: true }], [{ seed: true }, { next: true }]],
    ["meta", { shared: "new", added: true }, { keep: true, shared: "new", added: true }],
    ["count", 3, 13],
    ["latest", null, null],
    ["messages", [{ id: "a", content: "new" }, { id: "b", remove: true }, { id: "c", content: "added" }], [{ id: "a", content: "new" }, { id: "c", content: "added" }]]
  ] satisfies Array<[string, JsonValue, JsonValue]>)("reduces %s and resumes inputFrom:state with the reduced value", async (channel, update, expected) => {
    const request = await fixture();
    const before = JSON.stringify(request.source);
    const patch = { state: [{ channel, update }] };
    const patchBefore = JSON.stringify(patch);
    const plan = fork(request, patch);
    expect(plan.kind).toBe("fork");
    expect(plan.editedNodeIds).toEqual([]);
    expect(plan.checkpoint.id).not.toBe(request.checkpoint.id);
    expect(plan.checkpoint.state.state).toEqual({ ...(request.checkpoint.state.state as JsonObject), [channel]: expected });
    expect(plan.reroute).toEqual({ removedEdgeIds: [], addedEdgeIds: [] });
    expect(plan.frontier).toEqual(["out"]);
    const resumed = await new AgentWorkflowRunner().resume(request.workflow, plan.input, {
      checkpoint: JSON.parse(JSON.stringify(plan.checkpoint)), previousSteps: plan.previousSteps, previousCheckpoints: plan.previousCheckpoints
    });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.steps.at(-1)?.output).toEqual(plan.checkpoint.state.state);
    expect(JSON.stringify(request.source)).toBe(before);
    expect(JSON.stringify(patch)).toBe(patchBefore);
    // Neither untouched nor updated nested values alias caller-owned data.
    ((plan.checkpoint.state.state as JsonObject).meta as JsonObject).shared = "mutated";
    const items = (plan.checkpoint.state.state as JsonObject).items as JsonObject[];
    items[0]!.seed = false;
    if (channel === "items") items[1]!.next = false;
    expect(JSON.stringify(request.source)).toBe(before);
    expect(JSON.stringify(patch)).toBe(patchBefore);
  });

  it.each(["saved state", "patch state", "channel", "update"] as const)("refuses accessor-backed %s without reading it when planning", async (field) => {
    const request = await fixture();
    const op = { channel: "count", update: 2 };
    const patch = { state: [op] };
    const [target, key, value] = field === "saved state" ? [request.checkpoint.state, "state", request.checkpoint.state.state] as const
      : field === "patch state" ? [patch, "state", patch.state] as const : [op, field, op[field]] as const;
    const get = vi.fn(() => value);
    Object.defineProperty(target, key, { enumerable: true, get });
    const refusal = field === "saved state" ? { code: "checkpoint_not_forkable" }
      : { stateCode: field === "channel" ? "state_channel_undeclared" : "state_channel_type_mismatch" };
    expect(() => fork(request, patch)).toThrowError(expect.objectContaining(refusal));
    expect(get).not.toHaveBeenCalled();
  });

  it.each(["object", "array"])("Boolean state validation refuses an enumerable %s accessor without reading it", (kind) => {
    const value = kind === "array" ? [] : {};
    const get = vi.fn(() => 2);
    Object.defineProperty(value, kind === "array" ? "0" : "count", { enumerable: true, get });
    expect(isWorkflowStateValue(value)).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });

  it("refuses an accessor on the saved state slot without reading it on resume", async () => {
    const { workflow, checkpoint, source } = await fixture();
    const saved = checkpoint.state.state;
    const get = vi.fn(() => saved);
    Object.defineProperty(checkpoint.state, "state", { enumerable: true, get });
    await expect(new AgentWorkflowRunner().resume(workflow, source.input, { checkpoint })).rejects.toMatchObject({
      name: "WorkflowStateUpdateError", code: "state_channel_type_mismatch"
    });
    expect(get).not.toHaveBeenCalled();
  });

  it("keeps exact substitutions of one state object independent", async () => {
    const { workflow, checkpoint, source } = await fixture();
    const mapped = { ...workflow, nodes: [workflow.nodes[0]!, { id: "out", kind: "output" as const,
      config: { input: { first: "{{state.items}}", second: "{{state.items}}" } } }] };
    const resumed = await new AgentWorkflowRunner().resume(mapped, source.input, { checkpoint, allowGraphChange: true });
    expect(resumed.status).toBe("succeeded");
    const { first, second } = resumed.output as { first: JsonObject[]; second: JsonObject[] };
    first[0]!.seed = false;
    expect(second).toEqual([{ seed: true }]);
    expect(resumed.state?.items).toEqual([{ seed: true }]);
  });

  it("preserves a state aggregate returned by one node and selected by its successor without calling its inherited serializer", async () => {
    const { workflow, checkpoint, source } = await fixture();
    const mapped: AgentWorkflow = { ...workflow, outputNodeId: "next", nodes: [...workflow.nodes,
      { id: "next", kind: "output", config: { inputFrom: "nodes.out" } }],
      edges: [...workflow.edges, { id: "second", source: "out", target: "next" }] };
    const expected = checkpoint.state.state;
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    let aggregateCalls = 0;
    // Identity-only instrumentation: unrelated serializers in the runner are outside this assertion.
    Object.defineProperty(Object.prototype, "toJSON", { configurable: true, value(this: object) {
      if (Object.hasOwn(this, "count") && Object.hasOwn(this, "items")) aggregateCalls++;
      return this;
    } });
    let resumed: Awaited<ReturnType<AgentWorkflowRunner["resume"]>>;
    try { resumed = await new AgentWorkflowRunner().resume(mapped, source.input, { checkpoint, allowGraphChange: true }); }
    finally {
      if (original) Object.defineProperty(Object.prototype, "toJSON", original);
      else Reflect.deleteProperty(Object.prototype, "toJSON");
    }
    expect(resumed.status).toBe("succeeded");
    expect(resumed.steps.slice(-2).map(({ nodeId, input, output }) => [nodeId, input, output])).toEqual([
      ["out", expected, expected], ["next", expected, expected]
    ]);
    expect(resumed.state).toEqual(expected);
    expect(aggregateCalls).toBe(0);
  });

  it("rejects an untouched two-valued saved accessor without reading it", async () => {
    const request = await fixture();
    const saved = request.checkpoint.state.state as JsonObject;
    const first = { label: "validated" };
    let reads = 0;
    Object.defineProperty(saved, "latest", {
      enumerable: true,
      get() { return ++reads === 1 ? first : Number.NaN; }
    });
    expect(() => fork(request, { state: [{ channel: "count", update: 2 }] })).toThrowError(expect.objectContaining({
      name: "WorkflowForkStateError", stateCode: "state_channel_type_mismatch"
    }));
    expect(reads).toBe(0);
    expect(saved.count).toBe(10);
  });

  it("resumes a state-mapped node with the detached reducer result under inherited toJSON", async () => {
    const request = await fixture();
    const before = JSON.stringify(request.source);
    const expected = { ...(request.checkpoint.state.state as JsonObject), count: 12 };
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    let plan: ReturnType<typeof fork>;
    let resumed: Awaited<ReturnType<AgentWorkflowRunner["resume"]>>;
    Object.defineProperty(Object.prototype, "toJSON", {
      configurable: true,
      value(this: JsonObject) { return Object.hasOwn(this, "count") && typeof this.count === "number" ? { count: 0 } : this; }
    });
    try {
      plan = fork(request, { state: [{ channel: "count", update: 2 }] });
      resumed = await new AgentWorkflowRunner().resume(request.workflow, plan.input, {
        checkpoint: plan.checkpoint, previousSteps: plan.previousSteps, previousCheckpoints: plan.previousCheckpoints
      });
    } finally {
      if (descriptor) Object.defineProperty(Object.prototype, "toJSON", descriptor);
      else Reflect.deleteProperty(Object.prototype, "toJSON");
    }
    expect(plan.checkpoint.state.state).toEqual(expected);
    expect(resumed.status).toBe("succeeded");
    expect(resumed.steps.at(-1)).toMatchObject({ nodeId: "out", status: "succeeded" });
    expect(resumed.steps.at(-1)?.input).toEqual(expected);
    expect(resumed.output).toEqual(expected);
    expect(resumed.state).toEqual(expected);
    ((plan.checkpoint.state.state as JsonObject).meta as JsonObject).keep = false;
    expect(JSON.stringify(request.source)).toBe(before);
  });

  describe.each(["saved", "incoming"] as const)("%s JSON state", (boundary) => {
    it.each([null, false, 0, "data", { nested: true }] satisfies JsonValue[])(
      "detaches nested data beneath own noncallable toJSON=%j without inherited calls", async (toJSON) => {
        const request = await fixture();
        const value = Object.assign(Object.create(null) as JsonObject, {
          toJSON,
          nested: JSON.parse('{"items":[{"keep":true}],"__proto__":{"data":true}}') as JsonValue
        });
        if (boundary === "saved") (request.checkpoint.state.state as JsonObject).latest = value;
        const patch = { state: [{ channel: boundary === "saved" ? "count" : "latest", update: boundary === "saved" ? 2 : value }] };
        const before = JSON.stringify(request.source);
        const patchBefore = JSON.stringify(patch);
        const expected = JSON.parse(JSON.stringify(value)) as JsonObject;
        const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
        let inheritedCalls = 0;
        let plan: ReturnType<typeof fork>;
        Object.defineProperty(Object.prototype, "toJSON", {
          configurable: true,
          value() { inheritedCalls += 1; return { rewritten: true }; }
        });
        try {
          plan = fork(request, patch);
        } finally {
          if (descriptor) Object.defineProperty(Object.prototype, "toJSON", descriptor);
          else Reflect.deleteProperty(Object.prototype, "toJSON");
        }
        expect(inheritedCalls).toBe(0);
        const actual = (plan.checkpoint.state.state as JsonObject).latest as JsonObject;
        expect(actual).toEqual(expected);
        expect(Object.hasOwn(actual, "toJSON")).toBe(true);
        expect(Object.hasOwn(actual.nested as JsonObject, "__proto__")).toBe(true);
        (((actual.nested as JsonObject).items as JsonObject[])[0]!).keep = false;
        expect(JSON.stringify(request.source)).toBe(before);
        expect(JSON.stringify(patch)).toBe(patchBefore);
      }
    );
  });

  it("rejects invalid saved JSON before reduction even if a valid last write would replace it", async () => {
    const request = await fixture();
    const saved = request.checkpoint.state.state as JsonObject;
    const toJSON = vi.fn(() => "serialized");
    const invalid = { toJSON };
    saved.latest = invalid as unknown as JsonValue;
    const reducer = vi.fn(() => 12);
    const workflow: WorkflowForkWorkflow = { ...request.workflow, state: { channels: { ...channels, count: { reducer } } } };
    const patch = { state: [{ channel: "count", update: 2 }, { channel: "latest", update: "replacement" }] };

    expect(() => planWorkflowFork({ ...request, workflow, patch, allowGraphChange: true })).toThrowError(expect.objectContaining({
      name: "WorkflowForkStateError", stateCode: "state_channel_type_mismatch"
    }));
    expect(toJSON).not.toHaveBeenCalled();
    expect(reducer).not.toHaveBeenCalled();
    expect(saved.latest).toBe(invalid);
    expect(saved.count).toBe(10);
  });

  it.each([
    ["callable toJSON", { toJSON: () => ({ accepted: false }) }],
    ["undefined", { nested: undefined }],
    ["nonfinite number", { nested: Number.POSITIVE_INFINITY }],
    ["sparse array", new Array(1)],
    ["cycle", (() => { const value: Record<string, unknown> = {}; value.self = value; return value; })()]
  ])("rejects invalid incoming JSON: %s", async (_name, update) => {
    const request = await fixture();
    const before = JSON.stringify(request.source);
    expect(() => fork(request, { state: [{ channel: "latest", update }] })).toThrow(WorkflowForkError);
    expect(JSON.stringify(request.source)).toBe(before);
  });

  it("copies null-prototype arrays using their own indices", async () => {
    const request = await fixture();
    const update = Object.setPrototypeOf([{ nested: { keep: true } }], null) as JsonObject[];
    const plan = fork(request, { state: [{ channel: "latest", update }] });
    const actual = (plan.checkpoint.state.state as JsonObject).latest as JsonObject[];
    expect(actual).toEqual([{ nested: { keep: true } }]);
    (actual[0]!.nested as JsonObject).keep = false;
    expect((update[0]!.nested as JsonObject).keep).toBe(true);
  });

  it("applies repeated channels in list order and combines node edits without reapplying contributions", async () => {
    const request = await fixture();
    const plan = fork(request, {
      nodes: [{ nodeId: "start", op: "add", path: "/count", value: 999 }],
      state: [{ channel: "items", update: ["first"] }, { channel: "count", update: 2 }, { channel: "items", update: ["second"] }, { channel: "count", update: 3 }]
    });
    expect(plan.checkpoint.state.state).toMatchObject({ items: [{ seed: true }, "first", "second"], count: 15 });
    expect(plan.checkpoint.state.nodes).toMatchObject({ start: { untouched: true, count: 999 } });
    expect(plan.editedNodeIds).toEqual(["start"]);
  });

  it("uses a code-defined callback reducer on detached snapshots", async () => {
    const request = await fixture();
    const reducer = vi.fn((values: readonly JsonValue[]): JsonValue => {
      const first = values[0] as JsonObject[];
      first[0] = { callback: true };
      return [...first, ...(values[1] as JsonValue[])];
    });
    // Channel callbacks are a planner-only code extension: the runner's JSON workflow validator rejects them.
    const unrelated = vi.fn(() => "should not run");
    const workflow: WorkflowForkWorkflow = { ...request.workflow, state: { channels: { ...channels, items: { reducer }, latest: { reducer: unrelated } } } };
    const before = JSON.stringify(request.source);
    const plan = planWorkflowFork({ ...request, workflow, allowGraphChange: true, patch: { state: [{ channel: "items", update: ["new"] }] } });
    expect(reducer).toHaveBeenCalledTimes(1);
    expect(unrelated).not.toHaveBeenCalled();
    expect(plan.checkpoint.state.state).toMatchObject({ items: [{ callback: true }, "new"] });
    expect(JSON.stringify(request.source)).toBe(before);
  });

  it.each(["missing", "toString", "__proto__"])("rejects undeclared channel %s with the existing typed state error", async (channel) => {
    const request = await fixture();
    const before = JSON.stringify(request.source);
    let error: unknown;
    try { fork(request, { state: [{ channel, update: 1 }] }); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(WorkflowForkError);
    expect(error).toMatchObject({ name: "WorkflowForkStateError", code: "patch_out_of_scope", stateCode: "state_channel_undeclared", details: { failure: "state_channel_undeclared" } });
    expect(JSON.stringify(request.source)).toBe(before);
  });

  it("rejects a bad reducer update atomically", async () => {
    const request = await fixture();
    const before = JSON.stringify(request.source);
    expect(() => fork(request, { state: [{ channel: "count", update: 2 }, { channel: "count", update: "bad" }] }))
      .toThrow(WorkflowForkError);
    expect(JSON.stringify(request.source)).toBe(before);
  });

  it("preserves legacy node-output patches and treats empty state patches as replay", async () => {
    const request = await fixture();
    const nodes = [{ nodeId: "start", op: "add", path: "/count", value: 99 }];
    const legacy = fork(request, nodes);
    const extended = fork(request, { nodes, state: [] });
    expect(extended.checkpoint.state).toEqual(legacy.checkpoint.state);
    expect(extended.checkpoint.state.state).toEqual(request.checkpoint.state.state);
    expect(fork(request, { state: [] }).checkpoint).toBe(request.checkpoint);
  });

  it.each(["channel", "update"])("ignores polluted absent operation %s", async (field) => {
    const request = await fixture();
    const operation = field === "channel" ? { update: 2 } : { channel: "count" };
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, field);
    Object.defineProperty(Object.prototype, field, { configurable: true, value: field === "channel" ? "count" : 2 });
    try {
      expect(() => fork(request, { state: [operation] })).toThrow(WorkflowForkError);
    } finally {
      if (descriptor) Object.defineProperty(Object.prototype, field, descriptor);
      else Reflect.deleteProperty(Object.prototype, field);
    }
  });

  it("refuses edits at a finished checkpoint and missing shared snapshots", async () => {
    const request = await fixture();
    const patch = { state: [{ channel: "count", update: 1 }] };
    const finished = request.source.checkpoints.at(-1)!;
    expect(() => fork({ ...request, checkpointId: finished.id }, patch)).toThrow(WorkflowForkError);
    const { state: _shared, ...legacyState } = request.checkpoint.state;
    const legacy = { ...request.checkpoint, state: legacyState };
    expect(() => fork({ ...request, source: { ...request.source, checkpoints: [legacy] } }, patch)).toThrow(WorkflowForkError);
  });

  it("ignores polluted absent request patch and workflow declarations", async () => {
    const request = await fixture();
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "patch");
    Object.defineProperty(Object.prototype, "patch", { configurable: true, value: { state: [{ channel: "count", update: 999 }] } });
    try {
      expect(planWorkflowFork(request).checkpoint).toBe(request.checkpoint);
    } finally {
      if (descriptor) Object.defineProperty(Object.prototype, "patch", descriptor);
      else Reflect.deleteProperty(Object.prototype, "patch");
    }
    const { state: _declaration, ...workflow } = request.workflow;
    expect(() => fork({ ...request, workflow, allowGraphChange: true }, { state: [{ channel: "count", update: 1 }] }))
      .toThrow(WorkflowForkError);
  });

  it("ignores Object.prototype.state when the patch field is absent", async () => {
    const request = await fixture();
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "state");
    Object.defineProperty(Object.prototype, "state", { configurable: true, value: [{ channel: "count", update: 999 }] });
    try {
      const plan = fork(request, {});
      expect(plan.kind).toBe("replay");
      expect(plan.checkpoint).toBe(request.checkpoint);
    } finally {
      if (descriptor) Object.defineProperty(Object.prototype, "state", descriptor);
      else Reflect.deleteProperty(Object.prototype, "state");
    }
  });
});

// Sol #3878: state-derived subtrees stay data inside non-JSON outputs, live and across a checkpoint roundtrip.
describe("state-derived subtrees in mixed node outputs", () => {
  function mixedRunner(): AgentWorkflowRunner {
    const tools = new ToolRegistry().register(defineTool({
      name: "mix", description: "Return the mapped aggregate beside a non-JSON value.", inputSchema: { type: "object" },
      execute(input) { return { aggregate: input.state, timestamp: new Date(0) } as unknown as JsonValue; }
    }));
    return new AgentWorkflowRunner({ runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools }) });
  }

  async function mixedFixture() {
    const { workflow, checkpoint, source } = await fixture();
    const mapped: AgentWorkflow = { ...workflow, outputNodeId: "next", nodes: [workflow.nodes[0]!,
      { id: "out", kind: "tool", config: { tool: "mix", arguments: { state: "{{state}}" } } },
      { id: "next", kind: "output", config: { inputFrom: "nodes.out.content.aggregate" } }],
      edges: [...workflow.edges, { id: "second", source: "out", target: "next" }] };
    return { mapped, checkpoint, source, expected: checkpoint.state.state as JsonObject };
  }

  // An inherited serializer that would rewrite the aggregate if any conversion consulted it.
  async function withRewritingToJSON<T>(body: () => Promise<T>): Promise<{ result: T; calls: number }> {
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    let calls = 0;
    Object.defineProperty(Object.prototype, "toJSON", { configurable: true, value(this: object) {
      if (Object.hasOwn(this, "count") && Object.hasOwn(this, "items")) { calls++; return { count: 0 }; }
      return this;
    } });
    try { return { result: await body(), calls }; }
    finally {
      if (original) Object.defineProperty(Object.prototype, "toJSON", original);
      else Reflect.deleteProperty(Object.prototype, "toJSON");
    }
  }

  it("keeps a mapped aggregate beside a Date intact for the successor under a rewriting inherited toJSON", async () => {
    const { mapped, checkpoint, source, expected } = await mixedFixture();
    const { result: resumed, calls } = await withRewritingToJSON(() => mixedRunner().resume(mapped, source.input, { checkpoint, allowGraphChange: true }));
    expect(resumed.status).toBe("succeeded");
    const [out, next] = resumed.steps.slice(-2);
    expect(out).toMatchObject({ nodeId: "out", status: "succeeded" });
    // The live step keeps the tool's own result; only the aggregate is asserted here.
    expect(((out!.output as JsonObject).content as JsonObject).aggregate).toEqual(expected);
    expect([next!.nodeId, next!.input, next!.output]).toEqual(["next", expected, expected]);
    expect(resumed.output).toEqual(expected);
    expect(resumed.state).toEqual(expected);
    expect(calls).toBe(0);
  });

  it.each(["plain", "mixed"] as const)("restores a %s first-hop output and step I/O from its checkpoint before the successor runs", async (shape) => {
    const plain = await fixture();
    const mixed = await mixedFixture();
    const { checkpoint, source } = plain;
    const expected = checkpoint.state.state as JsonObject;
    const mapped: AgentWorkflow = shape === "mixed" ? mixed.mapped : { ...plain.workflow, outputNodeId: "next", nodes: [...plain.workflow.nodes,
      { id: "next", kind: "output", config: { inputFrom: "nodes.out" } }],
      edges: [...plain.workflow.edges, { id: "second", source: "out", target: "next" }] };
    const firstHop = shape === "mixed" ? { aggregate: expected, timestamp: new Date(0).toJSON() } : expected;
    const read = (output: JsonValue | undefined) => shape === "mixed" ? (output as JsonObject | undefined)?.content : output;
    const { result, calls } = await withRewritingToJSON(async () => {
      const first = await mixedRunner().resume(mapped, source.input, { checkpoint, allowGraphChange: true });
      // The checkpoint after the first hop: `out` done, `next` still to run.
      const captured = first.checkpoints.find((item) => item.phase === "after_superstep"
        && item.nextNodeIds.length === 1 && item.nextNodeIds[0] === "next")!;
      const resumed = await mixedRunner().resume(mapped, source.input, { checkpoint: captured });
      return { first, captured, resumed };
    });
    expect(result.first.status).toBe("succeeded");
    expect(result.captured).toBeDefined();
    expect(read((result.captured.state.nodes as JsonObject).out)).toEqual(firstHop);
    const savedOut = (result.captured.state.steps as JsonObject[]).find((step) => step.nodeId === "out")!;
    expect(read(savedOut.output)).toEqual(firstHop);
    expect(result.resumed.status).toBe("succeeded");
    const restoredOut = result.resumed.steps.find((step) => step.nodeId === "out")!;
    expect(read(restoredOut.output)).toEqual(firstHop);
    const next = result.resumed.steps.find((step) => step.nodeId === "next")!;
    expect([next.input, next.output]).toEqual([expected, expected]);
    expect(result.resumed.output).toEqual(expected);
    expect(calls).toBe(0);
  });
});

describe("direct Core fork envelopes", () => {
  it("treats an own data state slot holding undefined as omitted and still applies node edits", async () => {
    const request = await fixture();
    const nodes = [{ nodeId: "start", op: "add", path: "/count", value: 99 }];
    const plan = fork(request, { nodes, state: undefined });
    expect(plan.kind).toBe("fork");
    expect(plan.editedNodeIds).toEqual(["start"]);
    expect(plan.checkpoint.state.nodes).toMatchObject({ start: { untouched: true, count: 99 } });
    expect(plan.checkpoint.state.state).toEqual(request.checkpoint.state.state);
    expect(plan.checkpoint.state).toEqual(fork(request, nodes).checkpoint.state);
  });

  it.each([undefined, []])("refuses an accessor state slot returning %j without invoking it", async (value) => {
    const request = await fixture();
    const patch = { nodes: [{ nodeId: "start", op: "add", path: "/count", value: 99 }] };
    const get = vi.fn(() => value);
    Object.defineProperty(patch, "state", { enumerable: true, get });
    expect(() => fork(request, patch)).toThrowError(expect.objectContaining({ stateCode: "state_channel_type_mismatch" }));
    expect(get).not.toHaveBeenCalled();
  });

  it.each([null, {}, "count", 1])("still refuses a non-array state slot %j", async (state) => {
    const request = await fixture();
    expect(() => fork(request, { nodes: [], state })).toThrowError(expect.objectContaining({ stateCode: "state_channel_type_mismatch" }));
  });
});

describe("stateful output conversion parity", () => {
  class Point { constructor(readonly x: number) {} toJSON(key: string) { return { point: this.x, key }; } }
  it.each([
    ["Date", { when: new Date(0), plain: { keep: true } }],
    ["omitted values", { a: undefined, f: () => 1, s: Symbol("s"), keep: [undefined, () => 1, 1] }],
    ["non-finite numbers", { nan: Number.NaN, inf: [Number.POSITIVE_INFINITY], ok: 1 }],
    ["class with toJSON(key)", { nested: { p: new Point(2) }, list: [new Point(3)] }],
    ["boxed primitives and Map", { n: Object(1), s: Object("x"), b: Object(false), m: new Map([["a", 1]]) }],
    ["__proto__ data key", JSON.parse('{"wrap":{"__proto__":{"x":1},"d":"1970"}}') as JsonValue],
    ["top-level Date", new Date(0)]
  ])("matches JSON.stringify for %s", (_name, value) => {
    expect(copyWorkflowOutputValue(value)).toEqual(JSON.parse(JSON.stringify(value)));
  });

  it("refuses cycles and BigInt as JSON.stringify does", () => {
    const cycle: Record<string, unknown> = { when: new Date(0) };
    cycle.self = cycle;
    expect(() => copyWorkflowOutputValue(cycle)).toThrow(TypeError);
    expect(() => copyWorkflowOutputValue({ big: 1n })).toThrow(TypeError);
  });
});

describe("stateful output conversion serializer edges", () => {
  it("consults an array subclass toJSON and a non-enumerable own toJSON, as JSON.stringify does", () => {
    class Tagged extends Array<number> { toJSON() { return { tagged: [...this] }; } }
    const inner = {};
    Object.defineProperty(inner, "toJSON", { value: () => "custom" });
    const value = { t: Tagged.from([1, 2]), inner, when: new Date(0) };
    expect(copyWorkflowOutputValue(value)).toEqual(JSON.parse(JSON.stringify(value)));
  });

  it("keeps an object a getter changed after it was judged as data", () => {
    const shared: Record<string, unknown> = { n: 1 };
    const value = { x: [shared], get a() { shared.d = new Date(0); return 1; }, b: shared };
    expect(copyWorkflowOutputValue(value)).toEqual({ x: [{ n: 1 }], a: 1, b: { n: 1, d: new Date(0).toJSON() } });
  });
});

// Sol #4281: every successor path of a stateful workflow keeps a state-derived output as data.
describe("state-derived outputs on plain-edge, fan-in and command successor paths", () => {
  async function withRewritingToJSON<T>(body: () => Promise<T>): Promise<{ result: T; calls: number }> {
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    let calls = 0;
    Object.defineProperty(Object.prototype, "toJSON", { configurable: true, value(this: object) {
      if (Object.hasOwn(this, "count") && Object.hasOwn(this, "items")) { calls++; return { count: 0 }; }
      return this;
    } });
    try { return { result: await body(), calls }; }
    finally {
      if (original) Object.defineProperty(Object.prototype, "toJSON", original);
      else Reflect.deleteProperty(Object.prototype, "toJSON");
    }
  }
  function runner(): AgentWorkflowRunner {
    const tools = new ToolRegistry().register(defineTool({
      name: "mix", description: "Return the mapped aggregate beside a non-JSON value.", inputSchema: { type: "object" },
      execute(input) { return { aggregate: input.state, timestamp: new Date(0) } as unknown as JsonValue; }
    })).register(defineTool({ returnsCommand: true,
      name: "command", description: "Send the mapped aggregate to the successor as a command payload.", inputSchema: { type: "object" },
      execute(input) { return { omegaCommand: { goto: "next", payload: { next: { aggregate: input.state } } } } as unknown as JsonValue; }
    }));
    return new AgentWorkflowRunner({ runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools }) });
  }
  const aggregateOf = (value: JsonValue | undefined, path: readonly string[]) => path.reduce<JsonValue | undefined>((v, key) => (v as JsonObject | undefined)?.[key], value);

  it.each([
    ["a plain aggregate output", "output", [] as string[]],
    ["a mixed output beside a Date", "mix", ["content", "aggregate"]]
  ] as const)("P1 a plain single-edge successor receives %s intact, live and after a checkpoint resume", async (_name, kind, path) => {
    const { workflow, checkpoint, source } = await fixture();
    const expected = checkpoint.state.state as JsonObject;
    const out = kind === "output" ? workflow.nodes[1]! : { id: "out", kind: "tool" as const, config: { tool: "mix", arguments: { state: "{{state}}" } } };
    const mapped: AgentWorkflow = { ...workflow, outputNodeId: "next", nodes: [workflow.nodes[0]!, out, { id: "next", kind: "output" }],
      edges: [...workflow.edges, { id: "second", source: "out", target: "next" }] };
    const { result, calls } = await withRewritingToJSON(async () => {
      const live = await runner().resume(mapped, source.input, { checkpoint, allowGraphChange: true });
      const captured = live.checkpoints.find((item) => item.phase === "after_superstep" && item.nextNodeIds.length === 1 && item.nextNodeIds[0] === "next")!;
      const resumed = await runner().resume(mapped, source.input, { checkpoint: captured });
      return { live, resumed };
    });
    for (const run of [result.live, result.resumed]) {
      expect(run.status).toBe("succeeded");
      const next = run.steps.find((step) => step.nodeId === "next")!;
      expect(aggregateOf(next.input, path)).toEqual(expected);
    }
    expect(calls).toBe(0);
  });

  it("P2 a fan-in successor receives each predecessor's aggregate intact", async () => {
    const { workflow, checkpoint, source } = await fixture();
    const expected = checkpoint.state.state as JsonObject;
    const mapped: AgentWorkflow = { ...workflow, outputNodeId: "next", nodes: [workflow.nodes[0]!, workflow.nodes[1]!,
      { id: "other", kind: "output", config: { inputFrom: "state" } }, { id: "next", kind: "output" }],
      edges: [...workflow.edges, { id: "e2", source: "start", target: "other" }, { id: "j1", source: "out", target: "next" }, { id: "j2", source: "other", target: "next" }] };
    const { result, calls } = await withRewritingToJSON(() => runner().run(mapped, source.input));
    expect(result.status).toBe("succeeded");
    const next = result.steps.find((step) => step.nodeId === "next")!;
    expect((next.input as JsonObject).inputs).toEqual([expected, expected]);
    expect(calls).toBe(0);
  });

  it("P2 a command payload carrying the aggregate reaches its destination intact", async () => {
    const { workflow, checkpoint, source } = await fixture();
    const expected = checkpoint.state.state as JsonObject;
    const mapped: AgentWorkflow = { ...workflow, outputNodeId: "next", nodes: [workflow.nodes[0]!,
      { id: "out", kind: "tool", config: { tool: "command", arguments: { state: "{{state}}" } } }, { id: "next", kind: "output" }],
      edges: [...workflow.edges, { id: "second", source: "out", target: "next" }] };
    const { result, calls } = await withRewritingToJSON(() => runner().resume(mapped, source.input, { checkpoint, allowGraphChange: true }));
    expect(result.status).toBe("succeeded");
    expect(result.steps.find((step) => step.nodeId === "next")!.input).toEqual({ aggregate: expected });
    expect(calls).toBe(0);
  });
});

describe("stateful output conversion P3 parity (Sol #4281)", () => {
  const legacy = (value: unknown) => JSON.parse(JSON.stringify(value)) as JsonValue;
  it("re-judges a judged-data object that gained a non-enumerable own toJSON before its next copy", () => {
    const shared: Record<string, unknown> = { kept: true };
    const holder = { get g() { Object.defineProperty(shared, "toJSON", { value: () => "serialized", enumerable: false, configurable: true }); return 1; } };
    const value = [{ first: shared }, holder, shared];
    const actual = copyWorkflowOutputValue(value) as JsonValue[];
    expect(actual[2]).toBe("serialized");
  });
  it("detects boxed primitives by internal slot, as JSON.stringify does", () => {
    const fake = Object.create(Number.prototype) as object;
    const spoofed = Object.assign(new Boolean(false), { valueOf: () => true });
    for (const value of [{ fake }, { spoofed }, { n: new Number(7), s: new String("x") }]) expect(copyWorkflowOutputValue(value)).toEqual(legacy(value));
  });
  it("emits a JSON.rawJSON value as its raw JSON, not as a { rawJSON } object", () => {
    const raw = (JSON as unknown as { rawJSON?: (text: string) => object }).rawJSON;
    if (raw === undefined) return;
    const value = { big: raw("12345678901234567890"), text: raw("\"x\"") };
    expect(copyWorkflowOutputValue(value)).toEqual(legacy(value));
  });
});

// Sol lens #4521 (merge with Command.PARENT): a PARENT command's payload/update is copied when the command is created.
// In a stateful workflow that copy must be the stateful output copy, so a state-derived subtree is not rewritten by an
// inherited toJSON; restoring a journaled command takes the same copy.
describe("PARENT command copies under the stateful output copy (Sol #4521)", () => {
  function polluted<T>(body: () => T): { result: T; calls: number } {
    let calls = 0;
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    Object.defineProperty(Object.prototype, "toJSON", { configurable: true, value() { calls += 1; return "rewritten"; } });
    try { return { result: body(), calls }; }
    finally {
      if (original === undefined) Reflect.deleteProperty(Object.prototype, "toJSON");
      else Object.defineProperty(Object.prototype, "toJSON", original);
    }
  }
  const aggregate = { totals: { a: 1, b: [2, 3] } };
  const step = { kind: "tool" as const, toolResult: { id: "t", name: "t", ok: true, content: {
    omegaCommand: { graph: "PARENT", goto: "next", update: { log: ["x"] }, payload: { next: { aggregate } } } } as unknown as JsonValue } };
  it("creates the command's payload and update through the given copy", async () => {
    const { workflowCommandForStep } = await import("./workflow-command.js");
    const { result, calls } = polluted(() => workflowCommandForStep(step, [], undefined, true, copyWorkflowOutputValue as (value: JsonObject) => JsonValue, () => true));
    const parent = (result as { parent?: { payload?: JsonValue; update?: JsonValue } } | undefined)?.parent;
    expect(calls).toBe(0);
    expect(JSON.parse(JSON.stringify(parent?.payload))).toEqual({ next: { aggregate } });
    expect(JSON.parse(JSON.stringify(parent?.update))).toEqual({ log: ["x"] });
  });
  it("restores a journaled command through the given copy", async () => {
    const { parentCommandFromCheckpoint } = await import("./workflow-command.js");
    const state = { parentCommand: { goto: "next", update: { log: ["x"] }, payload: { next: { aggregate } } } } as unknown as JsonObject;
    const { result, calls } = polluted(() => parentCommandFromCheckpoint(state, copyWorkflowOutputValue as (value: JsonObject) => JsonValue));
    expect(calls).toBe(0);
    expect(JSON.parse(JSON.stringify(result))).toEqual({ goto: "next", update: { log: ["x"] }, payload: { next: { aggregate } } });
  });
});
