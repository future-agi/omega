// Breakpoints on the direct children of workflow and map steps. Deterministic tools only.
import { describe, expect, it } from "vitest";
import { approvalStep, defineWorkflow, inputStep, mapStep, outputStep, subworkflowStep, tool, toolStep } from "./framework.js";
import { OmegaRuntime } from "./runtime.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint } from "./workflow.js";
import {
  assertWorkflowBreakpoints,
  childBreakpointSource,
  resolveWorkflowBreakpoints,
  workflowRunBreakpointPause,
  type WorkflowBreakpoints
} from "./workflow-breakpoints.js";

function copy<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }

function refusal(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** A child graph: entry (a counting tool) -> final (output). */
function counted() {
  const calls: string[] = [];
  const effect = tool({
    name: "child_effect", description: "Record the item and return it.", inputSchema: { value: "string" },
    execute: ({ value }: { value: string }) => { calls.push(value); return { value }; }
  });
  const child = defineWorkflow({
    id: "child", name: "Child", outputNodeId: "effect",
    steps: [inputStep("start"), toolStep("effect", effect, { arguments: { value: "{{input.value}}" } })],
    edges: [{ id: "start-effect", source: "start", target: "effect" }]
  });
  const runtime = new OmegaRuntime();
  runtime.tools.register(effect);
  return { calls, child, runtime };
}

function graph(id: string, nodeIds: readonly string[]): AgentWorkflow {
  return { id, name: id, nodes: nodeIds.map(node => ({ id: node, kind: "input" as const })), edges: [] };
}

function parentOf(children: Record<string, AgentWorkflow>): AgentWorkflow {
  return {
    id: "parent", name: "Parent", edges: [],
    nodes: Object.entries(children).map(([id, workflow]) => ({ id, kind: "workflow" as const, config: { workflow: workflow as never } }))
  };
}

describe("breakpoints on direct child steps", () => {
  it("refuses a qualified id that two parents both produce as ambiguous", () => {
    const parent = parentOf({ a: graph("first", ["b:c"]), "a:b": graph("second", ["c"]) });
    for (const side of ["before", "after"] as const) {
      expect(refusal(() => assertWorkflowBreakpoints(parent, { [side]: ["a:b:c"] }))).toMatchObject({
        code: "breakpoint_invalid", nodeId: "a:b:c", message: expect.stringMatching(/^Ambiguous breakpoint a:b:c: /)
      });
    }
  });

  it("refuses a child id a child graph declares twice as ambiguous", () => {
    const parent = parentOf({ route: graph("child", ["entry", "entry"]) });
    expect(refusal(() => assertWorkflowBreakpoints(parent, { before: ["route:entry"] }))).toMatchObject({
      code: "breakpoint_invalid", nodeId: "route:entry", message: expect.stringMatching(/^Ambiguous breakpoint route:entry: /)
    });
  });

  it("reads a child graph its config holds below Object.prototype, never from Object.prototype", () => {
    const declared = (config: object): AgentWorkflow => ({ id: "parent", name: "Parent", edges: [], nodes: [{ id: "route", kind: "workflow", config: config as never }] });
    expect(refusal(() => assertWorkflowBreakpoints(declared(Object.create({ workflow: graph("base", ["entry"]) }) as object), { before: ["route:entry"] }))).toBeUndefined();
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "workflow");
    Object.defineProperty(Object.prototype, "workflow", { configurable: true, value: graph("polluted", ["entry"]) });
    try {
      expect(refusal(() => assertWorkflowBreakpoints(declared({}), { before: ["route:entry"] }))).toMatchObject({ code: "breakpoint_unknown_node" });
    } finally {
      if (previous) Object.defineProperty(Object.prototype, "workflow", previous);
      else Reflect.deleteProperty(Object.prototype, "workflow");
    }
  });

  it("never refuses projected child breakpoints that the running child no longer declares", () => {
    const parent = parentOf({ route: graph("declared", ["entry", "gone"]) });
    let points: WorkflowBreakpoints = { before: ["route:entry"] };
    const source = childBreakpointSource(() => points, parent, "route");
    const running = graph("running", ["entry"]);
    expect(refusal(() => assertWorkflowBreakpoints(running, resolveWorkflowBreakpoints(source)))).toBeUndefined();
    points = { before: ["route:gone"], after: ["route:gone"] };
    expect(refusal(() => assertWorkflowBreakpoints(running, resolveWorkflowBreakpoints(source)))).toBeUndefined();
  });

  it("ignores breakpoint lists that are not arrays at a live checkpoint", async () => {
    const flow = defineWorkflow({ name: "Plain", steps: [inputStep("start"), outputStep("end")] });
    let points: WorkflowBreakpoints = {};
    const runner = new AgentWorkflowRunner({ breakpoints: () => points, onEvent(event) {
      if (event.kind === "workflow.step.finished") points = { before: "end", after: "start" } as unknown as WorkflowBreakpoints;
    } });
    const run = await runner.run(flow.workflow, { input: "x" });
    expect(run.status).toBe("succeeded");
  });

  it("continues a child from an older child-pause checkpoint that has no deferred-barrier flag", async () => {
    const { calls, child, runtime } = counted();
    const flow = defineWorkflow({ name: "Parent", steps: [subworkflowStep("nested", child)], edges: [] });
    const input = { input: { value: "original" } };
    const baseline = await new AgentWorkflowRunner({ runtime }).run(flow.workflow, input);
    calls.length = 0;
    const runner = new AgentWorkflowRunner({ runtime, breakpoints: { after: ["nested:effect"] } });
    const paused = await runner.run(flow.workflow, input);
    expect(workflowRunBreakpointPause(paused)).toMatchObject({ after: ["nested:effect"] });
    const legacy = copy(paused.checkpoints.at(-1)!) as AgentWorkflowCheckpoint;
    expect(legacy).toMatchObject({ phase: "waiting", superstep: 0, state: { deferredChildBarrier: true } });
    delete (legacy.state as Record<string, unknown>).deferredChildBarrier;
    const resumed = await runner.resume(flow.workflow, input, { checkpoint: legacy });
    expect(resumed).toMatchObject({ status: "succeeded", supersteps: baseline.supersteps });
    expect(resumed.steps.filter(step => step.nodeId === "nested")).toMatchObject([{ superstep: 0, status: "succeeded", childRuns: [{ status: "succeeded" }] }]);
    expect(resumed.output).toMatchObject({ content: { value: "original" } });
    expect(calls).toEqual(["original"]);
  });

  it("does not spend a parent superstep when a resume pauses at its start before a child entry pause", async () => {
    const { calls, child, runtime } = counted();
    const flow = defineWorkflow({ name: "Parent", steps: [inputStep("begin"), subworkflowStep("nested", child)] });
    const input = { input: { value: "original" } };
    const baseline = await new AgentWorkflowRunner({ runtime }).run(flow.workflow, input);
    const runner = new AgentWorkflowRunner({ runtime, breakpoints: { after: ["begin"], before: ["nested:start"] } });
    const first = await runner.run(flow.workflow, input);
    expect(workflowRunBreakpointPause(first)).toMatchObject({ after: ["begin"], nextNodeIds: ["nested"] });
    expect(first.checkpoints.at(-1)).toMatchObject({ phase: "after_superstep", superstep: 0 });

    const held = await runner.resume(flow.workflow, input, { checkpoint: copy(first.checkpoints.at(-1)!), pauseAtStart: true });
    expect(workflowRunBreakpointPause(held)).toMatchObject({ before: ["nested"], checkpointId: first.checkpoints.at(-1)!.id });
    expect(held.checkpoints.map(cp => [cp.phase, cp.superstep])).toEqual([["after_superstep", 0]]);

    const entered = await runner.resume(flow.workflow, input, { checkpoint: copy(held.checkpoints.at(-1)!) });
    expect(workflowRunBreakpointPause(entered)).toMatchObject({ before: ["nested:start"] });
    expect(entered.checkpoints.at(-1)).toMatchObject({ phase: "waiting", superstep: 1 });

    const again = await runner.resume(flow.workflow, input, { checkpoint: copy(entered.checkpoints.at(-1)!), pauseAtStart: true });
    expect(workflowRunBreakpointPause(again)).toMatchObject({ before: ["nested"], checkpointId: entered.checkpoints.at(-1)!.id });
    expect(again.checkpoints.at(-1)).toMatchObject({ phase: "waiting", superstep: 1 });

    const done = await runner.resume(flow.workflow, input, { checkpoint: copy(again.checkpoints.at(-1)!) });
    expect(done.status).toBe("succeeded");
    expect(done.supersteps).toBe(baseline.supersteps);
    expect(done.steps.filter(step => step.nodeId === "nested").map(step => [step.superstep, step.status])).toEqual([[1, "succeeded"]]);
    expect(done.steps.map(step => [step.nodeId, step.superstep])).toEqual(baseline.steps.map(step => [step.nodeId, step.superstep]));
    expect(done.checkpoints.slice(1).map(cp => [cp.phase, cp.superstep])).toEqual(baseline.checkpoints.slice(1).map(cp => [cp.phase, cp.superstep]));
    expect(done.output).toMatchObject({ content: { value: "original" } });
    expect(baseline.output).toMatchObject({ content: { value: "original" } });
    expect(calls).toEqual(["original", "original"]);
  });

  it("pauses once after every map item's terminal step and finishes each item once, in item order", async () => {
    const { calls, child, runtime } = counted();
    const flow = defineWorkflow({ name: "Batch", steps: [mapStep("items", child)] });
    const input = { input: [{ value: "one" }, { value: "two" }] };
    const baseline = await new AgentWorkflowRunner({ runtime }).run(flow.workflow, input);
    expect(baseline.output).toMatchObject([{ content: { value: "one" } }, { content: { value: "two" } }]);
    calls.length = 0;
    const breakpoints = { after: ["items:effect"] };
    const runner = new AgentWorkflowRunner({ runtime, breakpoints });
    const paused = await runner.run(flow.workflow, input);
    expect(paused.status).toBe("waiting");
    expect(workflowRunBreakpointPause(paused)).toMatchObject({ kind: "breakpoint", after: ["items:effect"], before: [], nextNodeIds: [] });
    expect([...calls].sort()).toEqual(["one", "two"]);
    const done = await runner.resume(flow.workflow, input, { checkpoint: copy(paused.checkpoints.at(-1)!), previousSteps: paused.steps });
    expect(done.status).toBe("succeeded");
    expect(done.output).toMatchObject([{ content: { value: "one" } }, { content: { value: "two" } }]);
    expect(done.output).toHaveLength(2);
    expect([...calls].sort()).toEqual(["one", "two"]);
  });
});

/** outer (workflow) -> inner (workflow or map) -> the counted child: `outer:inner:effect` is a grandchild. */
function grandchild(kind: "workflow" | "map", options: { readonly innerPersistence?: "stateless" } = {}) {
  const { calls, child, runtime } = counted();
  const embed = kind === "workflow" ? subworkflowStep : mapStep;
  const middle = defineWorkflow({
    id: "middle", name: "Middle", outputNodeId: "inner",
    steps: [inputStep("begin"), embed("inner", child, options.innerPersistence ? { persistence: options.innerPersistence } : {})]
  });
  const flow = defineWorkflow({ name: "Root", steps: [inputStep("start"), subworkflowStep("outer", middle)] });
  const input = kind === "workflow" ? { input: { value: "original" } } : { input: [{ value: "one" }, { value: "two" }] };
  return { calls, flow, runtime, input };
}

/** A chain of `levels` embedded workflows `n1:n2:...` ending in a plain `leaf` node. */
function chain(levels: number): AgentWorkflow {
  let workflow = graph(`g${levels}`, ["leaf"]);
  for (let level = levels; level >= 1; level -= 1) {
    workflow = { id: `g${level - 1}`, name: `g${level - 1}`, edges: [], nodes: [{ id: `n${level}`, kind: "workflow", config: { workflow: workflow as never } }] };
  }
  return workflow;
}

/** The tool results a run produced, without their per-call ids. */
function contents(output: unknown): unknown {
  return Array.isArray(output) ? output.map(contents) : (output as { content?: unknown } | undefined)?.content;
}

const chainId = (levels: number) => [...Array.from({ length: levels }, (_, index) => `n${index + 1}`), "leaf"].join(":");

describe("breakpoints at any nesting depth", () => {
  for (const kind of ["workflow", "map"] as const) {
    it(`pauses before a grandchild step of a ${kind} inside a workflow and runs it once on continue`, async () => {
      const { calls, flow, runtime, input } = grandchild(kind);
      const baseline = await new AgentWorkflowRunner({ runtime }).run(flow.workflow, input);
      expect(baseline.status).toBe("succeeded");
      calls.length = 0;
      const runner = new AgentWorkflowRunner({ runtime, breakpoints: { before: ["outer:inner:effect"] } });
      const paused = await runner.run(flow.workflow, input);
      expect(paused.status).toBe("waiting");
      expect(workflowRunBreakpointPause(paused)).toMatchObject({ kind: "breakpoint", before: ["outer:inner:effect"], after: [] });
      expect(paused.checkpoints.at(-1)).toMatchObject({ phase: "waiting" });
      expect(calls).toEqual([]);
      const done = await runner.resume(flow.workflow, input, { checkpoint: copy(paused.checkpoints.at(-1)!), previousSteps: paused.steps });
      expect(done.status).toBe("succeeded");
      expect(contents(done.output)).toEqual(contents(baseline.output));
      expect(done.steps.filter(step => step.nodeId === "outer").map(step => step.status)).toEqual(["succeeded"]);
      expect([...calls].sort()).toEqual(kind === "workflow" ? ["original"] : ["one", "two"]);
    });

    it(`pauses after a grandchild step of a ${kind} inside a workflow and does not repeat it on continue`, async () => {
      const { calls, flow, runtime, input } = grandchild(kind);
      const baseline = await new AgentWorkflowRunner({ runtime }).run(flow.workflow, input);
      calls.length = 0;
      const runner = new AgentWorkflowRunner({ runtime, breakpoints: { after: ["outer:inner:effect"] } });
      const paused = await runner.run(flow.workflow, input);
      expect(paused.status).toBe("waiting");
      expect(workflowRunBreakpointPause(paused)).toMatchObject({ kind: "breakpoint", before: [], after: ["outer:inner:effect"] });
      const ran = [...calls].sort();
      expect(ran).toEqual(kind === "workflow" ? ["original"] : ["one", "two"]);
      const done = await runner.resume(flow.workflow, input, { checkpoint: copy(paused.checkpoints.at(-1)!), previousSteps: paused.steps });
      expect(done.status).toBe("succeeded");
      expect(contents(done.output)).toEqual(contents(baseline.output));
      expect([...calls].sort()).toEqual(ran);
    });
  }

  it("accepts a deep id the declared graph names once, at every level up to the nesting cap", () => {
    const { flow } = grandchild("workflow");
    for (const side of ["before", "after"] as const) {
      expect(refusal(() => assertWorkflowBreakpoints(flow.workflow, { [side]: ["outer:inner:effect", "outer:inner:start", "outer:begin"] }))).toBeUndefined();
    }
    const steps = Array.from({ length: 16 }, (_, index) => chainId(index + 1).replace(/:leaf$/, ""));
    expect(refusal(() => assertWorkflowBreakpoints(chain(16), { before: [...steps.slice(1), chainId(16)], after: [chainId(16)] }))).toBeUndefined();
  });

  it("refuses a deep id below the nesting cap as unknown", () => {
    expect(refusal(() => assertWorkflowBreakpoints(chain(17), { before: [chainId(17)] }))).toMatchObject({ code: "breakpoint_unknown_node", nodeId: chainId(17) });
  });

  it("refuses a deep id that no declared grandchild has as unknown", () => {
    const { flow } = grandchild("workflow");
    for (const id of ["outer:inner:missing", "outer:missing:effect", "outer:inner:effect:more"]) {
      expect(refusal(() => assertWorkflowBreakpoints(flow.workflow, { before: [id] }))).toMatchObject({ code: "breakpoint_unknown_node", nodeId: id });
    }
  });

  it("refuses a deep id that two paths produce as ambiguous", () => {
    const literal = parentOf({ a: parentOf({ b: graph("c-graph", ["c"]) }) });
    (literal.nodes[0]!.config!.workflow as unknown as AgentWorkflow).nodes.push({ id: "b:c", kind: "input" });
    const viaRoot = parentOf({ a: parentOf({ b: graph("c-graph", ["c"]) }), "a:b": graph("other", ["c"]) });
    const viaMiddle = parentOf({ a: parentOf({ b: parentOf({ c: graph("d-graph", ["d"]) }), "b:c": graph("other", ["d"]) }) });
    for (const [workflow, id] of [[literal, "a:b:c"], [viaRoot, "a:b:c"], [viaMiddle, "a:b:c:d"]] as const) {
      for (const side of ["before", "after"] as const) {
        expect(refusal(() => assertWorkflowBreakpoints(workflow, { [side]: [id] }))).toMatchObject({
          code: "breakpoint_invalid", nodeId: id, message: expect.stringMatching(new RegExp(`^Ambiguous breakpoint ${id}: `))
        });
      }
    }
  });

  it("refuses a deep id inside a stateless child at any level", () => {
    const { flow } = grandchild("workflow", { innerPersistence: "stateless" });
    expect(refusal(() => assertWorkflowBreakpoints(flow.workflow, { before: ["outer:inner:effect"] }))).toMatchObject({ code: "breakpoint_unknown_node", nodeId: "outer:inner:effect" });
    expect(refusal(() => assertWorkflowBreakpoints(flow.workflow, { before: ["outer:inner"] }))).toBeUndefined();
    const statelessOuter = parentOf({ outer: parentOf({ inner: graph("leaf", ["effect"]) }) });
    (statelessOuter.nodes[0]!.config as Record<string, unknown>).persistence = "stateless";
    expect(refusal(() => assertWorkflowBreakpoints(statelessOuter, { after: ["outer:inner:effect"] }))).toMatchObject({ code: "breakpoint_unknown_node" });
  });

  it("projects only the remainder below each direct child, and never refuses it in the child", () => {
    const declared = parentOf({ outer: parentOf({ inner: graph("leaf", ["effect", "gone"]) }) });
    let points: WorkflowBreakpoints = { before: ["outer:inner:effect"], after: ["outer:inner"] };
    const source = childBreakpointSource(() => points, declared, "outer");
    expect(resolveWorkflowBreakpoints(source)).toEqual({ before: ["inner:effect"], after: ["inner"] });
    const middle = declared.nodes[0]!.config!.workflow as unknown as AgentWorkflow;
    const deeper = childBreakpointSource(source, middle, "inner");
    expect(resolveWorkflowBreakpoints(deeper)).toEqual({ before: ["effect"], after: [] });
    points = { before: ["outer:inner:gone", "outer:inner:never"], after: ["outer:inner:gone"] };
    const running = graph("running", ["effect"]);
    expect(refusal(() => assertWorkflowBreakpoints(running, resolveWorkflowBreakpoints(deeper)))).toBeUndefined();
    expect(resolveWorkflowBreakpoints(deeper)).toEqual({ before: ["gone"], after: ["gone"] });
  });

  it("fires a deep pause point added while the run is live, and never refuses an unknown or ambiguous one", async () => {
    const { calls, flow, runtime, input } = grandchild("workflow");
    let points: WorkflowBreakpoints = {};
    const runner = new AgentWorkflowRunner({ runtime, breakpoints: () => points, onEvent(event) {
      if (event.kind === "workflow.step.finished" && event.nodeId === "start") {
        points = { before: ["outer:inner:effect", "outer:inner:nowhere", "outer:nowhere:effect"], after: ["outer:inner:nowhere"] };
      }
    } });
    const paused = await runner.run(flow.workflow, input);
    expect(paused.status).toBe("waiting");
    expect(workflowRunBreakpointPause(paused)).toMatchObject({ before: ["outer:inner:effect"], after: [] });
    expect(calls).toEqual([]);
    points = {};
    const done = await runner.resume(flow.workflow, input, { checkpoint: copy(paused.checkpoints.at(-1)!), previousSteps: paused.steps });
    expect(done.status).toBe("succeeded");
    expect(calls).toEqual(["original"]);
  });

  it("names a deep pause by its full qualified id when a sibling approval in the middle graph waits beside it", async () => {
    for (const side of ["before", "after"] as const) {
      const { calls, child, runtime } = counted();
      const middle = defineWorkflow({
        id: "middle", name: "Middle", outputNodeId: "inner",
        steps: [inputStep("begin"), subworkflowStep("inner", child), approvalStep("ok")],
        edges: [{ id: "begin-inner", source: "begin", target: "inner" }, { id: "begin-ok", source: "begin", target: "ok" }]
      });
      const flow = defineWorkflow({ name: "Root", steps: [inputStep("start"), subworkflowStep("outer", middle)] });
      const paused = await new AgentWorkflowRunner({ runtime, breakpoints: { [side]: ["outer:inner:effect"] } }).run(flow.workflow, { input: { value: "original" } });
      expect(paused.status).toBe("waiting");
      const waiting = (paused.output as { waiting: { pending?: { kind?: string }[] } }).waiting;
      const states = [waiting, ...(waiting.pending ?? [])].filter(state => state.kind === "breakpoint");
      expect(states.length).toBeGreaterThan(0);
      for (const state of states) {
        expect(state).toMatchObject({ [side]: ["outer:inner:effect"], reason: `Paused ${side} outer:inner:effect.` });
        if (side === "before") expect(state).toMatchObject({ nextNodeIds: ["outer:inner:effect"] });
      }
      expect(calls).toEqual(side === "before" ? [] : ["original"]);
    }
  });
});
