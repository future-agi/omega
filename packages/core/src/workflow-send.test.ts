import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { agent, agentStep, createOmega } from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink } from "./tracing.js";
import { planWorkflowFork, WorkflowForkError } from "./workflow-fork.js";
import { sha256Hex } from "./canonical-json.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { JsonObject, JsonValue } from "./types.js";
import { workflowCommandForStep } from "./workflow-command.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint } from "./workflow.js";

function instanceId(source: string, superstep: number, index: number): string {
  return `send:${sha256Hex(JSON.stringify([source, superstep, index]))}`;
}

function fixture(send: JsonValue) {
  let routerCalls = 0;
  const tools = new ToolRegistry().register(defineTool({ returnsCommand: true,
    name: "route-items",
    description: "Return deterministic Send items without a provider.",
    inputSchema: { type: "object" },
    execute() { routerCalls += 1; return { omegaCommand: { send } }; }
  }));
  const workflow: AgentWorkflow = {
    id: "send-items",
    name: "Send items",
    entryNodeIds: ["router"],
    outputNodeId: "join",
    nodes: [
      { id: "router", kind: "tool", config: { tool: "route-items", arguments: {}, retry: { maxAttempts: 3 } } },
      { id: "worker", kind: "decision" },
      { id: "other", kind: "decision" },
      { id: "archive", kind: "decision" },
      { id: "join", kind: "output" }
    ],
    edges: [
      { id: "router-worker", source: "router", target: "worker" },
      { id: "router-other", source: "router", target: "other" },
      { id: "worker-join", source: "worker", target: "join" },
      { id: "other-join", source: "other", target: "join" }
    ]
  };
  return { tools, workflow, routerCalls: () => routerCalls };
}

function sharedLoopFixture() {
  let routerCalls = 0;
  const tools = new ToolRegistry().register(defineTool({ returnsCommand: true,
    name: "shared-loop-router", description: "Send two loop decisions, then exit together on pass two.", inputSchema: { type: "object" },
    execute() {
      routerCalls += 1;
      const done = routerCalls > 1;
      return { omegaCommand: { send: [
        ...["a", "b"].map((item) => ({ node: "worker", input: { done, items: [item] } })),
        ...(done ? [{ node: "note", input: { items: ["original"] } }] : [])
      ] } };
    }
  }));
  const workflow: AgentWorkflow = {
    id: "shared-send-loop", name: "Shared Send loop", entryNodeIds: ["router"], outputNodeId: "join",
    nodes: [
      { id: "router", kind: "tool", config: { tool: "shared-loop-router" } },
      { id: "worker", kind: "decision" }, { id: "note", kind: "decision" },
      { id: "join", kind: "output", reduce: { items: "append" } }
    ],
    edges: [
      { id: "forward", source: "router", target: "worker" },
      { id: "note", source: "router", target: "note" },
      { id: "repeat", source: "worker", target: "router", loop: { until: { path: "output.done", equals: true }, maxPasses: 3 } },
      { id: "worker-join", source: "worker", target: "join", kind: "fallback" },
      { id: "note-join", source: "note", target: "join" }
    ]
  };
  return { tools, workflow, routerCalls: () => routerCalls };
}

async function expectMixedLoopForkRefusal(nodeId: string) {
  let routerCalls = 0;
  const tools = new ToolRegistry().register(defineTool({ returnsCommand: true,
    name: "mixed-loop-router", description: "Run ordinary and Send loop decisions together, then exit on pass two.", inputSchema: { type: "object" },
    execute() {
      routerCalls += 1;
      const done = routerCalls > 1;
      return { omegaCommand: { goto: "worker", payload: { worker: { done } }, send: [{ node: "worker", input: { done } }] } };
    }
  }));
  const workflow: AgentWorkflow = {
    id: "mixed-send-loop", name: "Mixed Send loop", entryNodeIds: ["router"],
    nodes: [{ id: "router", kind: "tool", config: { tool: "mixed-loop-router" } }, { id: "worker", kind: "decision" }],
    edges: [
      { id: "forward", source: "router", target: "worker" },
      { id: "repeat", source: "worker", target: "router", loop: { until: { path: "output.done", equals: true }, maxPasses: 3 } }
    ]
  };
  const input = { input: {} };
  const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).run(workflow, input);
  expect(run.status).toBe("succeeded");
  expect(routerCalls).toBe(2);
  const source = { workflow, input, steps: run.steps, checkpoints: run.checkpoints.map(roundTrip) };
  const original = JSON.stringify(source), originalRun = JSON.stringify(run);
  const checkpoint = source.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 1)!;
  const sendId = instanceId("router", 0, 0);
  const deciding = source.steps.filter((item) => item.superstep === checkpoint.superstep);
  expect(deciding.map((item) => item.nodeId).sort()).toEqual(["worker", sendId].sort());
  for (const item of deciding) expect(item).toMatchObject({ status: "succeeded", input: { done: false }, output: { done: false } });
  expect(checkpoint.nextNodeIds).toEqual(["router"]);
  expect(checkpoint.state.loops).toMatchObject({ repeat: { pass: 2, status: "running" } });
  expect(new Set(checkpoint.matchedEdgeIds)).toEqual(new Set(["repeat", JSON.stringify(["send-edge", sendId, "repeat"])]));
  let refusal: unknown;
  try {
    planWorkflowFork({ source, workflow, checkpointId: checkpoint.id,
      patch: [{ nodeId, op: "replace", path: "/done", value: true }] });
  } catch (error) { refusal = error; }
  expect(refusal).toBeInstanceOf(WorkflowForkError);
  expect(refusal).toMatchObject({ code: "checkpoint_not_forkable",
    message: "Forking one Send instance of a shared loop decision is not supported; fork the checkpoint before the Send or after the loop.",
    details: { nodeId, edgeId: "repeat" } });
  expect(planWorkflowFork({ source, workflow, checkpointId: checkpoint.id }).frontier).toEqual(["router"]);
  expect(routerCalls).toBe(2);
  expect(JSON.stringify(source)).toBe(original);
  expect(JSON.stringify(run)).toBe(originalRun);
}

function roundTrip(checkpoint: AgentWorkflowCheckpoint): AgentWorkflowCheckpoint {
  return JSON.parse(JSON.stringify(checkpoint)) as AgentWorkflowCheckpoint;
}

function commandStep(command: JsonObject) {
  return { kind: "decision" as const, output: { omegaCommand: command } };
}

describe("workflow Send instances (deterministic, no provider)", () => {
  it("a node's Send items run the target once per item in the next superstep with each item's input", async () => {
    const inputs: JsonValue[] = [{ item: "first" }, null, [1, 2], "{{input}}", false, 0];
    const { tools, workflow, routerCalls } = fixture(inputs.map((input) => ({ node: "worker", input })));
    const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), maxConcurrency: 2 });
    const result = await runner.run(workflow, { input: "not the Send input" });

    expect(result.status).toBe("succeeded");
    expect(routerCalls()).toBe(1);
    const workers = result.steps.filter((step) => step.kind === "decision");
    expect(workers.map((step) => step.input)).toEqual(inputs);
    expect(workers.map((step) => step.output)).toEqual(inputs);
    expect(workers.map((step) => step.nodeId)).toEqual(inputs.map((_, index) => instanceId("router", 0, index)));
    expect(workers.every((step) => step.superstep === 1)).toBe(true);
    expect(result.checkpoints[0]?.nextNodeIds).toEqual(workers.map((step) => step.nodeId));
    expect(result.checkpoints.at(-1)?.completedNodeIds).toEqual(expect.arrayContaining(workers.map((step) => step.nodeId)));
    expect(result.steps.filter((step) => step.nodeId === "join")).toHaveLength(1);
    expect(result.output).toEqual({ inputs });

    // Resume from serialized scheduling state before any instance has run, in a fresh runner.
    const resumed = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).resume(workflow, { input: "resume" }, {
      checkpoint: roundTrip(result.checkpoints[0]!)
    });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.steps.filter((step) => step.kind === "decision").map((step) => step.input)).toEqual(inputs);
    expect(routerCalls()).toBe(1);
  });

  it("a join reduces Send instance outputs in item order (declarative and callback reducer)", async () => {
    const inputs = [
      { items: ["other-first"], count: 1 },
      { items: ["worker-second"], count: 2 },
      { items: ["other-third"], count: 3 }
    ];
    for (const callback of [false, true]) {
      const { tools, workflow } = fixture(inputs.map((input, index) => ({ node: index === 1 ? "worker" : "other", input })));
      let releaseFirst!: () => void;
      const lastFinished = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const completion: string[] = [];
      const callbackValues: (readonly JsonValue[])[] = [];
      const graph: AgentWorkflow = {
        ...workflow,
        nodes: workflow.nodes.map((node) => node.id === "join" ? {
          ...node,
          reduce: {
            items: callback ? (values) => { callbackValues.push(values); return values.flatMap((value) => value as JsonValue[]); } : "append",
            count: "sum"
          }
        } : node)
      };
      const result = await new AgentWorkflowRunner({
        runtime: new OmegaRuntime({ tools }),
        onEvent: async (event) => {
          if (event.kind !== "workflow.step.finished" || !event.nodeId?.startsWith("send:")) return;
          if (event.nodeId === instanceId("router", 0, 0)) await lastFinished;
          completion.push(event.nodeId);
          if (event.nodeId === instanceId("router", 0, 2)) releaseFirst();
        }
      }).run(graph, { input: null });

      expect(result.status).toBe("succeeded");
      expect(completion.at(-1)).toBe(instanceId("router", 0, 0));
      expect(result.output).toEqual({ items: ["other-first", "worker-second", "other-third"], count: 6 });
      expect(result.steps.find((step) => step.nodeId === "join")?.superstep).toBe(2);
      if (callback) expect(callbackValues).toEqual([[...inputs.map((input) => input.items)]]);
    }
  });

  it("Send to a node with no declared edge from the source is refused before running", async () => {
    for (const node of ["archive", "missing"]) {
      const { tools, workflow, routerCalls } = fixture([{ node: "worker", input: { item: "valid-first" } }, { node, input: null }]);
      const result = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).run(workflow, { input: null });
      expect(result.status).toBe("failed");
      expect(result.output).toEqual({ error: "Workflow command send must name a declared successor." });
      expect(result.steps).toHaveLength(1);
      expect(result.steps[0]?.attempts).toBe(1);
      expect(routerCalls()).toBe(1);
    }
  });

  it("a failed Send instance keeps completed sibling instances checkpointed and resume does not re-run them", async () => {
    const { tools, workflow, routerCalls } = fixture(["a", "b", "c"].map((item) => ({ node: "worker", input: { item } })));
    const calls: string[] = [];
    let fail = true;
    tools.register(defineTool({ returnsCommand: true,
      name: "process-item",
      description: "Fail one deterministic item, then allow its retry on resume.",
      inputSchema: { type: "object", properties: { item: { type: "string" } }, required: ["item"] },
      execute(args) {
        const item = String(args.item);
        calls.push(item);
        if (item === "b" && fail) throw new Error("item failed");
        return { omegaCommand: { goto: "join", update: { items: [item] } } };
      }
    }));
    const graph: AgentWorkflow = {
      ...workflow,
      nodes: workflow.nodes.map((node) => node.id === "worker"
        ? { ...node, kind: "tool", config: { tool: "process-item", retry: { maxAttempts: 2, backoffMs: 0 } } }
        : node.id === "join" ? { ...node, reduce: { items: "append" } } : node)
    };
    const failed = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), maxConcurrency: 1 }).run(graph, { input: null });
    expect(failed.status).toBe("failed");
    expect(calls).toEqual(["a", "b", "b", "c"]);
    const checkpoint = roundTrip(failed.checkpoints.at(-1)!);
    expect(checkpoint.phase).toBe("failed");
    expect(checkpoint.completedNodeIds).toEqual(expect.arrayContaining([instanceId("router", 0, 0), instanceId("router", 0, 2)]));
    expect(checkpoint.completedNodeIds).not.toContain(instanceId("router", 0, 1));
    expect(failed.steps.find((step) => step.nodeId === instanceId("router", 0, 1))?.attempts).toBe(2);
    expect(checkpoint.state.nodes).toMatchObject({
      [instanceId("router", 0, 0)]: { items: ["a"] },
      [instanceId("router", 0, 2)]: { items: ["c"] }
    });

    fail = false;
    const resumed = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).resume(graph, { input: "different" }, { checkpoint });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual({ items: ["a", "b", "c"] });
    expect(calls).toEqual(["a", "b", "b", "c", "b"]);
    expect(routerCalls()).toBe(1);
    for (const index of [0, 2]) expect(resumed.steps.filter((step) => step.nodeId === instanceId("router", 0, index))).toHaveLength(1);
    expect(resumed.steps.filter((step) => step.nodeId === "join")).toHaveLength(1);
  });

  it("a graph without Send behaves exactly as before", async () => {
    const workflow: AgentWorkflow = {
      id: "without-send", name: "Without Send", entryNodeIds: ["start"], outputNodeId: "join",
      nodes: [
        { id: "start", kind: "input" },
        { id: "worker", kind: "decision" },
        { id: "join", kind: "output", reduce: { items: "append" } }
      ],
      edges: [{ id: "start-worker", source: "start", target: "worker" }, { id: "worker-join", source: "worker", target: "join" }]
    };
    const result = await new AgentWorkflowRunner({ runtime: new OmegaRuntime() }).run(workflow, { input: { items: ["unchanged"] } });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual({ items: ["unchanged"] });
    expect(result.steps.map((step) => [step.nodeId, step.superstep])).toEqual([["start", 0], ["worker", 1], ["join", 2]]);
    expect(result.checkpoints.map((checkpoint) => checkpoint.nextNodeIds)).toEqual([["worker"], ["join"], [], []]);
    for (const checkpoint of result.checkpoints) expect(Object.keys(checkpoint.state).sort()).toEqual(["input", "nodes", "steps"]);
  });

  it("restores a plain join's matched instance inputs from a serialized checkpoint", async () => {
    const inputs = [{ item: "a" }, { item: "b" }];
    const { tools, workflow, routerCalls } = fixture(inputs.map((input) => ({ node: "worker", input })));
    const result = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).run(workflow, { input: null });
    expect(result.status).toBe("succeeded");
    const checkpoint = roundTrip(result.checkpoints.find((item) => item.superstep === 1)!);
    expect(checkpoint.nextNodeIds).toEqual(["join"]);
    const resumed = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).resume(workflow, { input: "different" }, { checkpoint });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual({ inputs });
    expect(routerCalls()).toBe(1);
    expect(resumed.steps.filter((step) => step.kind === "decision")).toHaveLength(2);
  });

  it("counts each Send instance once when multiple outgoing edges match the same join", async () => {
    const { tools, workflow } = fixture(["a", "b"].map((item) => ({ node: "worker", input: { items: [item] } })));
    const result = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).run({
      ...workflow,
      nodes: workflow.nodes.map((node) => node.id === "join" ? { ...node, reduce: { items: "append" } } : node),
      edges: [...workflow.edges, { id: "worker-join-again", source: "worker", target: "join" }]
    }, { input: null });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual({ items: ["a", "b"] });
  });

  it("keeps fresh Send instances separate across bounded loop passes", async () => {
    const { tools, workflow, routerCalls } = fixture(["a", "b"].map((item) => ({ node: "worker", input: { items: [item] } })));
    const graph: AgentWorkflow = {
      ...workflow,
      nodes: workflow.nodes.map((node) => node.id === "join" ? { ...node, reduce: { items: "append" } } : node),
      edges: [...workflow.edges, { id: "repeat", source: "join", target: "router", loop: { until: { path: "output.done", equals: true }, maxPasses: 2 } }]
    };
    const result = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).run(graph, { input: null });
    expect(result.status).toBe("succeeded");
    expect(routerCalls()).toBe(2);
    expect(result.steps.filter((step) => step.kind === "decision")).toHaveLength(4);
    expect(result.steps.filter((step) => step.nodeId === "join").map((step) => step.output)).toEqual([{ items: ["a", "b"] }, { items: ["a", "b"] }]);
    expect(result.steps.filter((step) => step.kind === "decision").map((step) => step.loopPasses?.[0]?.pass)).toEqual([1, 1, 2, 2]);
    expect(result.stopReason?.loops[0]?.exit?.reason).toBe("max_passes");
    const resumed = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).resume(graph, { input: null }, {
      checkpoint: roundTrip(result.checkpoints.find((checkpoint) => checkpoint.superstep === 2)!)
    });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual({ items: ["a", "b"] });
    expect(routerCalls()).toBe(3);
  });

  it("a Send loop route obeys its bound without an extra ordinary target invocation", async () => {
    const calls: string[] = [];
    const tools = new ToolRegistry();
    for (const [name, target] of [["router", "worker"], ["worker", "router"]]) tools.register(defineTool({ returnsCommand: true,
      name: name!, description: "Follow one declared Send route.", inputSchema: { type: "object" },
      execute() { calls.push(name!); return { omegaCommand: { send: [{ node: target!, input: {} }] } }; }
    }));
    const workflow: AgentWorkflow = {
      id: "send-loop", name: "Send loop", entryNodeIds: ["router"],
      nodes: [{ id: "router", kind: "tool", config: { tool: "router" } }, { id: "worker", kind: "tool", config: { tool: "worker" } }],
      edges: [
        { id: "forward", source: "router", target: "worker" },
        { id: "repeat", source: "worker", target: "router", loop: { until: { path: "output.done", equals: true }, maxPasses: 2 } }
      ]
    };
    const result = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).run(workflow, { input: {} });
    expect(result.status).toBe("succeeded");
    expect(calls).toEqual(["router", "worker", "router", "worker"]);
    expect(result.steps.filter((step) => step.nodeId === "router")).toHaveLength(1);
    expect(result.stopReason?.loops[0]?.exit?.reason).toBe("max_passes");
  });

  it("an inherited send on Object.prototype does not add instances to a legacy goto command", async () => {
    const calls: string[] = [];
    const tools = new ToolRegistry();
    tools.register(defineTool({ returnsCommand: true,
      name: "legacy-route", description: "Select an ordinary successor.", inputSchema: { type: "object" },
      execute() { calls.push("router"); return { omegaCommand: { goto: "worker", payload: { worker: { legacy: true } } } }; }
    }));
    tools.register(defineTool({
      name: "legacy-worker", description: "Count ordinary executions.", inputSchema: { type: "object" },
      execute() { calls.push("worker"); return { done: true }; }
    }));
    const workflow: AgentWorkflow = {
      id: "legacy-inherited-send", name: "Legacy inherited Send", entryNodeIds: ["router"],
      nodes: [{ id: "router", kind: "tool", config: { tool: "legacy-route" } }, { id: "worker", kind: "tool", config: { tool: "legacy-worker" } }],
      edges: [{ id: "route", source: "router", target: "worker" }]
    };
    const prior = Object.getOwnPropertyDescriptor(Object.prototype, "send");
    try {
      Object.defineProperty(Object.prototype, "send", { configurable: true, writable: true, value: [{ node: "worker", input: { injected: true } }] });
      const result = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).run(workflow, { input: {} });
      expect(result.status).toBe("succeeded");
      expect(calls).toEqual(["router", "worker"]);
      expect(result.steps.map((step) => step.nodeId)).toEqual(["router", "worker"]);
      expect(result.steps[1]?.input).toEqual({ legacy: true });
      expect(result.checkpoints.every((checkpoint) => !Object.hasOwn(checkpoint.state, "sendInstances"))).toBe(true);
    } finally {
      if (prior === undefined) Reflect.deleteProperty(Object.prototype, "send");
      else Object.defineProperty(Object.prototype, "send", prior);
    }
  });

  it("a three-pass Send loop delivers only the current loop-back payload, across a serialized resume", async () => {
    const tools = new ToolRegistry();
    tools.register(defineTool({ returnsCommand: true,
      name: "loop-router", description: "Send the current pass to a worker.", inputSchema: { type: "object" },
      execute(args) { return { omegaCommand: { send: [{ node: "worker", input: { pass: args.pass ?? -1 } }] } }; }
    }));
    tools.register(defineTool({ returnsCommand: true,
      name: "loop-worker", description: "Return the next pass as a destination payload.", inputSchema: { type: "object" },
      execute(args) { return { omegaCommand: { goto: "router", payload: { router: { pass: Number(args.pass) + 1 } } } }; }
    }));
    const workflow: AgentWorkflow = {
      id: "send-loop-payload", name: "Send loop payload", entryNodeIds: ["router"],
      nodes: [{ id: "router", kind: "tool", config: { tool: "loop-router" } }, { id: "worker", kind: "tool", config: { tool: "loop-worker" } }],
      edges: [
        { id: "forward", source: "router", target: "worker" },
        { id: "repeat", source: "worker", target: "router", loop: { until: { path: "output.done", equals: true }, maxPasses: 3 } }
      ]
    };
    const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).run(workflow, { input: { pass: 1 } });
    const checkpoint = roundTrip(run.checkpoints.find((item) => item.superstep === 1)!);
    const resumed = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).resume(workflow, { input: { pass: 1 } }, { checkpoint });
    for (const result of [run, resumed]) {
      expect(result.status).toBe("succeeded");
      expect(result.steps.filter((step) => step.nodeId === "router").map((step) => step.input)).toEqual([{ pass: 1 }, { pass: 2 }, { pass: 3 }]);
      expect(result.steps.filter((step) => step.nodeId.startsWith("send:")).map((step) => step.input)).toEqual([{ pass: 1 }, { pass: 2 }, { pass: 3 }]);
      expect(result.stopReason?.loops).toMatchObject([{ edgeId: "repeat", pass: 3, exit: { reason: "max_passes" } }]);
      expect(Object.keys(result.checkpoints.at(-1)!.state.loops as JsonObject)).toEqual(["repeat"]);
    }
  });

  it("before and after breakpoints on a Send target pause its instances", async () => {
    const { tools, workflow, routerCalls } = fixture(["a", "b"].map((item) => ({ node: "worker", input: { item } })));
    const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), breakpoints: { before: ["worker"], after: ["worker"] } });
    const ids = [instanceId("router", 0, 0), instanceId("router", 0, 1)];
    const before = await runner.run(workflow, { input: null });
    expect(before.status).toBe("waiting");
    expect(before.steps.map((step) => step.nodeId)).toEqual(["router"]);
    expect(before.output).toMatchObject({ waiting: { kind: "breakpoint", before: ids, after: [], nextNodeIds: ids } });
    expect(before.checkpoints.at(-1)?.nextNodeIds).toEqual(ids);
    const after = await runner.resume(workflow, { input: null }, { checkpoint: roundTrip(before.checkpoints.at(-1)!) });
    expect(after.status).toBe("waiting");
    expect(after.output).toMatchObject({ waiting: { kind: "breakpoint", before: [], after: ids, nextNodeIds: ["join"] } });
    expect(after.checkpoints.at(-1)?.completedNodeIds).toEqual(expect.arrayContaining(ids));
    const finished = await runner.resume(workflow, { input: null }, { checkpoint: roundTrip(after.checkpoints.at(-1)!) });
    expect(finished.status).toBe("succeeded");
    expect(finished.steps.map((step) => step.nodeId)).toEqual(["router", ...ids, "join"]);
    expect(routerCalls()).toBe(1);
  });

  it("an unchanged-graph fork replays from a Send scheduling checkpoint and from a later checkpoint", async () => {
    const inputs = [{ item: "a" }, { item: "b" }];
    const { tools, workflow, routerCalls } = fixture(inputs.map((input) => ({ node: "worker", input })));
    const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).run(workflow, { input: null });
    const source = { workflow, input: { input: null }, steps: run.steps, checkpoints: run.checkpoints.map(roundTrip) };
    const original = JSON.stringify(source);
    for (const superstep of [0, 1]) {
      const checkpoint = source.checkpoints.find((item) => item.superstep === superstep)!;
      const plan = planWorkflowFork({ source, workflow, checkpointId: checkpoint.id });
      expect(plan.kind).toBe("replay");
      expect(plan.changedNodeIds).toEqual([]);
      expect(plan.frontier).toEqual(superstep === 0 ? [instanceId("router", 0, 0), instanceId("router", 0, 1)] : ["join"]);
      expect(plan.willRun).toEqual(expect.arrayContaining([...plan.frontier, "join"]));
      const replayed = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).resume(workflow, plan.input, plan);
      expect(replayed.status).toBe("succeeded");
      expect(replayed.output).toEqual({ inputs });
      expect(replayed.steps.filter((step) => step.nodeId.startsWith("send:"))).toHaveLength(2);
    }
    expect(routerCalls()).toBe(1);
    expect(JSON.stringify(source)).toBe(original);
  });

  it("an unchanged-graph fork that patches a non-command sibling in the Send scheduling superstep still runs every pending instance and the join exactly once (after a serialized plan checkpoint)", async () => {
    for (const looped of [false, true]) {
      const { tools, workflow, routerCalls } = fixture(["a", "b"].map((item) => ({ node: "worker", input: { items: [item] } })));
      const calls: string[] = [];
      let sideCalls = 0, joinCalls = 0;
      const createRunner = () => new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), onEvent(event) {
        if (event.kind !== "workflow.step.finished") return;
        if (event.nodeId === "side") sideCalls += 1;
        if (event.nodeId === "join") joinCalls += 1;
        if (event.nodeId?.startsWith("send:")) calls.push(...(event.step!.output as { items: string[] }).items);
      } });
      const graph: AgentWorkflow = {
        ...workflow, entryNodeIds: ["router", "side"],
        // Decision nodes expose items directly; tool nodes would wrap them in content.
        nodes: [...workflow.nodes.map((node) => node.id === "join" ? { ...node, reduce: { items: "append" as const } } : node),
          { id: "side", kind: "decision", config: { input: { items: ["original"] } } }],
        edges: [...workflow.edges, { id: "side-join", source: "side", target: "join" },
          ...(looped ? [{ id: "repeat", source: "join", target: "router", loop: { until: { path: "output.done", equals: true }, maxPasses: 1 } }] : [])]
      };
      const run = await createRunner().run(graph, { input: {} });
      expect(run.status).toBe("succeeded");
      expect(run.output).toEqual({ items: ["original", "a", "b"] });
      const checkpoint = roundTrip(run.checkpoints.find((item) => item.superstep === 0)!);
      expect(checkpoint.state.nodes).toMatchObject({ side: { items: ["original"] } });
      expect(checkpoint.state.commandPayloads).not.toHaveProperty("side");
      const pending = Object.keys(checkpoint.state.sendInstances as JsonObject);
      expect(pending).toHaveLength(2);
      expect(checkpoint.nextNodeIds).toEqual(pending);
      expect(checkpoint.scheduledNodeIds).toEqual(expect.arrayContaining(pending));
      expect(pending.every((id) => !checkpoint.completedNodeIds.includes(id))).toBe(true);
      const source = { workflow: graph, input: { input: {} }, steps: run.steps, checkpoints: run.checkpoints.map(roundTrip) };
      const original = JSON.stringify(source);
      const plan = planWorkflowFork({ source, workflow: graph, checkpointId: checkpoint.id,
        patch: [{ nodeId: "side", op: "replace", path: "/items", value: ["patched"] }] });
      expect(plan.kind).toBe("fork");
      expect(plan.changedNodeIds).toEqual([]);
      expect(plan.frontier).toEqual(pending);
      expect(plan.willRun).toEqual(expect.arrayContaining([...pending, "join"]));
      const serialized = JSON.parse(JSON.stringify(plan)) as typeof plan;
      calls.length = 0;
      joinCalls = 0;
      const forked = await createRunner().resume(graph, serialized.input, serialized);
      expect(forked.status).toBe("succeeded");
      expect(forked.output).toEqual({ items: ["patched", "a", "b"] });
      expect(calls).toEqual(["a", "b"]);
      expect(joinCalls).toBe(1);
      expect(routerCalls()).toBe(1);
      expect(sideCalls).toBe(1);
      for (const id of [...pending, "join"]) expect(forked.steps.filter((item) => item.nodeId === id)).toHaveLength(1);
      expect(JSON.stringify(source)).toBe(original);
    }
  });

  it("an unchanged-graph fork that flips a completed Send loop-source instance from done:true to done:false runs the next declared pass exactly once, checkpoints only the canonical loop counter, and leaves the parent unchanged (after a serialized fork plan)", async () => {
    const calls: JsonObject[] = [];
    const tools = new ToolRegistry().register(defineTool({ returnsCommand: true,
      name: "fork-loop-router", description: "Send a completed decision for each declared pass.", inputSchema: { type: "object" },
      execute(args) {
        calls.push({ pass: args.pass! });
        return { omegaCommand: { send: [{ node: "worker", input: { done: true, pass: Number(args.pass) + 1 } }] } };
      }
    }));
    const workflow: AgentWorkflow = {
      id: "fork-send-loop", name: "Fork Send loop", entryNodeIds: ["router"],
      nodes: [{ id: "router", kind: "tool", config: { tool: "fork-loop-router" } }, { id: "worker", kind: "decision" }],
      edges: [
        { id: "forward", source: "router", target: "worker" },
        { id: "repeat", source: "worker", target: "router", loop: { until: { path: "output.done", equals: true }, maxPasses: 3 } }
      ]
    };
    const input = { input: { pass: 0 } };
    const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).run(workflow, input);
    expect(run.status).toBe("succeeded");
    expect(calls).toEqual([{ pass: 0 }]);
    const firstId = instanceId("router", 0, 0);
    const checkpoint = roundTrip(run.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 1)!);
    expect(checkpoint.completedNodeIds).toContain(firstId);
    expect(checkpoint.nextNodeIds).toEqual([]);
    expect(checkpoint.state.loops).toMatchObject({ repeat: { pass: 1, status: "exited", exit: { reason: "until_met" } } });
    const source = { workflow, input, steps: run.steps, checkpoints: run.checkpoints.map(roundTrip) };
    const original = JSON.stringify(source), originalRun = JSON.stringify(run);
    const plan = planWorkflowFork({ source, workflow, checkpointId: checkpoint.id,
      patch: [{ nodeId: firstId, op: "replace", path: "/done", value: false }] });
    expect(plan.kind).toBe("fork");
    expect(plan.changedNodeIds).toEqual([]);
    expect(plan.frontier).toEqual(["router"]);
    expect(plan.willRun).toContain("router");
    expect(plan.checkpoint.matchedEdgeIds).toEqual([JSON.stringify(["send-edge", firstId, "repeat"])]);
    expect(plan.checkpoint.completedNodeIds).not.toContain("router");
    expect(plan.checkpoint.completedNodeIds).toContain(firstId);
    expect(plan.checkpoint.state.nodes).toMatchObject({ [firstId]: { done: false, pass: 1 } });
    expect(plan.loops).toMatchObject([{ edgeId: "repeat", pass: 2, status: "running" }]);
    const serialized = JSON.parse(JSON.stringify(plan)) as typeof plan;
    const executed: string[] = [];
    calls.length = 0;
    const forked = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), onEvent(event) {
      if (event.kind === "workflow.step.finished") executed.push(event.nodeId!);
    } }).resume(workflow, serialized.input, serialized);
    const secondId = instanceId("router", 2, 0);
    expect(forked.status).toBe("succeeded");
    // A non-command loop edge reuses the run input; the declared pass is recorded separately.
    expect(calls).toEqual([{ pass: 0 }]);
    expect(executed).toEqual(["router", secondId]);
    expect(forked.steps.map((item) => item.nodeId)).toEqual(["router", firstId, "router", secondId]);
    expect(forked.steps.map((item) => item.loopPasses?.[0]?.pass)).toEqual([1, 1, 2, 2]);
    expect(forked.steps.at(-1)?.output).toEqual({ done: true, pass: 1 });
    expect(forked.stopReason?.loops).toMatchObject([{ edgeId: "repeat", pass: 2, exit: { reason: "until_met" } }]);
    for (const saved of [serialized.checkpoint, ...forked.checkpoints]) {
      expect(Object.keys(saved.state.loops as JsonObject)).toEqual(["repeat"]);
    }
    expect(forked.checkpoints.at(-1)?.matchedEdgeIds).toEqual([]);
    expect(JSON.stringify(source)).toBe(original);
    expect(JSON.stringify(run)).toBe(originalRun);
  });

  it("an output fork that patches one of two Send loop-source instances from the same deciding superstep is refused before planning", async () => {
    const { tools, workflow, routerCalls } = sharedLoopFixture();
    const input = { input: {} };
    const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).run(workflow, input);
    expect(run.status).toBe("succeeded");
    expect(routerCalls()).toBe(2);
    const source = { workflow, input, steps: run.steps, checkpoints: run.checkpoints.map(roundTrip) };
    const original = JSON.stringify(source), originalRun = JSON.stringify(run);
    const checkpoint = source.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 1)!;
    const siblings = [instanceId("router", 0, 0), instanceId("router", 0, 1)];
    expect(checkpoint.nextNodeIds).toEqual(["router"]);
    expect(checkpoint.state.loops).toMatchObject({ repeat: { pass: 2, status: "running" } });
    expect(checkpoint.matchedEdgeIds).toEqual(siblings.map((id) => JSON.stringify(["send-edge", id, "repeat"])));
    for (const nodeId of siblings) {
      expect(source.steps.find((item) => item.nodeId === nodeId)).toMatchObject({ superstep: 1, status: "succeeded", output: { done: false } });
      let refusal: unknown;
      try {
        planWorkflowFork({ source, workflow, checkpointId: checkpoint.id,
          patch: [{ nodeId, op: "replace", path: "/done", value: true }] });
      } catch (error) { refusal = error; }
      expect(refusal).toBeInstanceOf(WorkflowForkError);
      expect(refusal).toMatchObject({ code: "checkpoint_not_forkable",
        message: "Forking one Send instance of a shared loop decision is not supported; fork the checkpoint before the Send or after the loop." });
    }
    // A replay does not edit the shared decision and remains available.
    expect(planWorkflowFork({ source, workflow, checkpointId: checkpoint.id }).frontier).toEqual(["router"]);
    expect(routerCalls()).toBe(2);
    expect(JSON.stringify(source)).toBe(original);
    expect(JSON.stringify(run)).toBe(originalRun);
  });

  it("both siblings exiting (no patch to a loop source) still forks normally without an extra pass", async () => {
    const { tools, workflow, routerCalls } = sharedLoopFixture();
    const input = { input: {} };
    const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).run(workflow, input);
    expect(run.status).toBe("succeeded");
    expect(routerCalls()).toBe(2);
    const source = { workflow, input, steps: run.steps, checkpoints: run.checkpoints.map(roundTrip) };
    const original = JSON.stringify(source), originalRun = JSON.stringify(run);
    const checkpoint = source.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 3)!;
    const siblings = [instanceId("router", 2, 0), instanceId("router", 2, 1)];
    for (const nodeId of siblings) expect(source.steps.find((item) => item.nodeId === nodeId))
      .toMatchObject({ superstep: 3, status: "succeeded", output: { done: true } });
    expect(checkpoint.nextNodeIds).toEqual(["join"]);
    expect(checkpoint.state.loops).toMatchObject({ repeat: { pass: 2, status: "exited", exit: { reason: "until_met" } } });
    expect(checkpoint.matchedEdgeIds.some((id) => id.includes("repeat"))).toBe(false);
    const noteId = instanceId("router", 2, 2);
    const plan = planWorkflowFork({ source, workflow, checkpointId: checkpoint.id,
      patch: [{ nodeId: noteId, op: "replace", path: "/items", value: ["patched"] }] });
    expect(plan.kind).toBe("fork");
    expect(plan.changedNodeIds).toEqual([]);
    expect(plan.frontier).toEqual(["join"]);
    expect(plan.checkpoint.matchedEdgeIds.some((id) => id.includes("repeat"))).toBe(false);
    expect(plan.loops).toMatchObject([{ edgeId: "repeat", pass: 2, status: "exited", remainingPasses: 0 }]);
    const serialized = JSON.parse(JSON.stringify(plan)) as typeof plan;
    const executed: string[] = [];
    const forked = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), onEvent(event) {
      if (event.kind === "workflow.step.finished") executed.push(event.nodeId!);
    } }).resume(workflow, serialized.input, serialized);
    expect(forked.status).toBe("succeeded");
    expect(forked.output).toEqual({ items: ["a", "b", "patched"] });
    expect(executed).toEqual(["join"]);
    expect(routerCalls()).toBe(2);
    expect(forked.steps.filter((item) => item.nodeId === "router")).toHaveLength(2);
    expect(forked.steps.filter((item) => item.nodeId === "join")).toHaveLength(1);
    expect(forked.stopReason?.loops).toMatchObject([{ edgeId: "repeat", pass: 2, exit: { reason: "until_met" } }]);
    for (const saved of [serialized.checkpoint, ...forked.checkpoints]) expect(Object.keys(saved.state.loops as JsonObject)).toEqual(["repeat"]);
    expect(JSON.stringify(source)).toBe(original);
    expect(JSON.stringify(run)).toBe(originalRun);
  });

  it("a mixed goto + Send deciding superstep refuses a fork that patches the Send instance", async () => {
    await expectMixedLoopForkRefusal(instanceId("router", 0, 0));
  });

  it("a mixed goto + Send deciding superstep refuses a fork that patches the ordinary source", async () => {
    await expectMixedLoopForkRefusal("worker");
  });

  it("a 6-pass Send-to-Send loop keeps every instance id under 128 characters and runs the expected number of executions", async () => {
    const calls: { node: string; hop: number }[] = [];
    const tools = new ToolRegistry();
    for (const [name, target] of [["router", "worker"], ["worker", "router"]] as const) tools.register(defineTool({ returnsCommand: true,
      name, description: "Send the next hop through a bounded loop.", inputSchema: { type: "object" },
      execute(args) {
        const hop = Number(args.hop);
        calls.push({ node: name, hop });
        return { omegaCommand: { send: [{ node: target, input: { hop: hop + 1 } }] } };
      }
    }));
    const collision = `send:${sha256Hex(JSON.stringify(["router", 0, 0]))}`;
    const workflow: AgentWorkflow = {
      id: "bounded-send-ids", name: "Bounded Send ids", entryNodeIds: ["router"],
      nodes: [{ id: "router", kind: "tool", config: { tool: "router" } }, { id: "worker", kind: "tool", config: { tool: "worker" } },
        { id: collision, kind: "decision" }],
      edges: [
        { id: "forward", source: "router", target: "worker" },
        { id: "repeat", source: "worker", target: "router", loop: { until: { path: "output.done", equals: true }, maxPasses: 6 } }
      ]
    };
    const expected = Array.from({ length: 12 }, (_, hop) => ({ node: hop % 2 === 0 ? "router" : "worker", hop }));
    const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).run(workflow, { input: { hop: 0 } });
    expect(calls).toEqual(expected);
    calls.length = 0;
    const resumed = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).resume(workflow, { input: { hop: 0 } }, {
      checkpoint: roundTrip(run.checkpoints.find((item) => item.superstep === 4)!)
    });
    expect(calls).toEqual(expected.slice(5));
    for (const result of [run, resumed]) {
      expect(result.status).toBe("succeeded");
      expect(result.steps).toHaveLength(12);
      expect(result.steps.map((step) => step.input)).toEqual(expected.map(({ hop }) => ({ hop })));
      const ids = result.steps.filter((step) => step.nodeId.startsWith("send:")).map((step) => step.nodeId);
      expect(ids).toHaveLength(11);
      expect(new Set(ids).size).toBe(11);
      expect(ids).not.toContain(collision);
      for (const id of ids) expect(id.length).toBeLessThan(128);
      expect(Object.keys(result.checkpoints.at(-1)!.state.sendInstances as JsonObject)).toEqual(ids);
      expect(result.stopReason?.loops).toMatchObject([{ edgeId: "repeat", pass: 6, exit: { reason: "max_passes" } }]);
    }
    expect(resumed.steps.map((step) => step.nodeId)).toEqual(run.steps.map((step) => step.nodeId));
    expect(resumed.checkpoints.at(-1)!.state.sendInstances).toEqual(run.checkpoints.at(-1)!.state.sendInstances);
  });

  it("a governed workflow that Sends two items to one agent target reaches a decision when both succeed, and records failure evidence when one fails", async () => {
    for (const mode of ["success", "failure", "unselected"] as const) {
      const { tools, workflow } = fixture(["a", "b"].map((item) => ({ node: "worker", input: { item } })));
      const model = scriptedModel({ id: "send-governed", turns: ["first done", mode === "failure" ? new Error("second item failed") : "second done"] });
      const worker = agent({ id: "send-worker", name: "Send worker", model: model.id, instructions: "Process the item.", tools: [], memory: false });
      const trace = new InMemoryTraceSink();
      const app = createOmega({ providers: [model], trace });
      app.tools.register(tools.get("route-items")!);
      const graph: AgentWorkflow = {
        ...workflow,
        metadata: { omega: { framework: { communicationProfileId: "send-governed", communicationProfile: { minSocieties: 1 } } } },
        nodes: workflow.nodes.map((node) => node.id === "worker" ? agentStep("worker", worker, { inline: true }).node
          : node.id === "other" && mode === "unselected" ? agentStep("other", worker, { inline: true }).node : node)
      };
      const result = await new AgentWorkflowRunner({ runtime: app.runtime, maxConcurrency: 1 }).run(graph, { input: null });
      expect(result.status).toBe(mode === "failure" ? "failed" : "succeeded");
      expect(model.calls).toBe(2);
      const events = trace.events.filter((event) => event.runId === result.id);
      const society = events.find((event) => event.kind === "agent.society.formed")!.data.society as JsonObject;
      expect(society.members).toHaveLength(mode === "unselected" ? 2 : 1);
      const contributions = events.filter((event) => event.kind === "agent.society.deliberation").map((event) => event.data.deliberation as JsonObject);
      expect(contributions.map((item) => item.stance)).toEqual(["support", mode === "failure" ? "block" : "support"]);
      contributions.forEach((item, index) => expect(item.evidenceRefs).toContain(`workflow-step:${result.id}/${instanceId("router", 0, index)}`));
      const commitments = events.filter((event) => event.kind === "agent.commitment.updated").map((event) => event.data.commitment as JsonObject);
      expect(commitments.map((item) => item.status)).toEqual(["fulfilled", mode === "failure" ? "failed" : "fulfilled"]);
      const decisions = events.filter((event) => event.kind === "agent.society.decision");
      if (mode === "failure") expect(decisions).toEqual([]);
      else {
        expect(decisions).toHaveLength(1);
        const decision = decisions[0]!.data.decision as JsonObject;
        expect(decision).toMatchObject({ status: mode === "unselected" ? "deferred" : "approved", outcome: mode === "unselected" ? "no_quorum" : "accepted", quorum: mode === "unselected" ? 2 : 1, participantCount: 1 });
        const votes = decision.votes as JsonObject[];
        expect(votes).toHaveLength(1);
        expect(votes[0]!.evidenceRefs).toEqual(contributions.map((item) => item.id));
      }
    }
  });

  it("validates Send own fields and JSON inputs atomically", () => {
    const outgoing = [{ id: "edge", source: "router", target: "worker" }];
    const inheritedNode = Object.assign(Object.create({ node: "worker" }) as JsonObject, { input: null });
    const inheritedInput = Object.assign(Object.create({ input: null }) as JsonObject, { node: "worker" });
    const malformed: JsonValue[] = [null, {}, [null], [{ node: "worker" }], [{ node: "worker", input: NaN }], [inheritedNode], [inheritedInput]];
    for (const send of malformed) expect(() => workflowCommandForStep(commandStep({ send }), outgoing)).toThrow();
    expect(() => workflowCommandForStep(commandStep({ send: [{ node: "worker", input: null }] }), outgoing)).not.toThrow();
    expect(() => workflowCommandForStep(commandStep({ send: [] }), outgoing)).not.toThrow();
    const inheritedCommand = Object.create({ send: [{ node: "worker", input: null }] }) as JsonObject;
    expect(() => workflowCommandForStep(commandStep(inheritedCommand), outgoing)).toThrow();
  });
});
