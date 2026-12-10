import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createOmega,
  defineTool,
  defineWorkflow,
  inputStep,
  mapStep,
  outputStep,
  tool,
  toolStep,
  validateAgentWorkflow,
  workflowApprovalQueue,
  workflowRunRecord,
  type AgentWorkflow,
  type JsonObject
} from "./index.js";

interface Probe {
  inFlight: number;
  maxInFlight: number;
  readonly calls: Map<string, number>;
  readonly failOnce: Set<string>;
}

function probe(): Probe {
  return { inFlight: 0, maxInFlight: 0, calls: new Map(), failOnce: new Set() };
}

/** A runtime whose `work` tool takes `delayMs`, counts calls per `key`, and fails once for keys in `failOnce`. */
function probeRuntime(state: Probe, trace = new InMemoryTraceSink()): OmegaRuntime {
  const registry = new ToolRegistry().register(
    defineTool({
      name: "work",
      description: "Do some work.",
      inputSchema: { type: "object" },
      async execute(input) {
        const key = String(input.key);
        state.calls.set(key, (state.calls.get(key) ?? 0) + 1);
        state.inFlight += 1;
        state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
        await new Promise((resolve) => setTimeout(resolve, Number(input.delayMs ?? 5)));
        state.inFlight -= 1;
        if (state.failOnce.has(key)) {
          state.failOnce.delete(key);
          throw new Error(`work on ${key} failed`);
        }
        return { done: key };
      }
    })
  );
  return new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools: registry, trace });
}

/** input -> five parallel `work` steps -> output. */
function wideWorkflow(): AgentWorkflow {
  const lanes = ["a", "b", "c", "d", "e"];
  return {
    id: "wide",
    name: "Wide",
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      ...lanes.map((lane) => ({ id: lane, kind: "tool" as const, config: { tool: "work", arguments: { key: lane, delayMs: 40 } } })),
      { id: "final", kind: "output", config: { joinInput: "array" } }
    ],
    edges: [
      ...lanes.map((lane) => ({ id: `in-${lane}`, source: "input", target: lane })),
      ...lanes.map((lane) => ({ id: `${lane}-out`, source: lane, target: "final" }))
    ]
  };
}

/** The per-item child: one `work` call keyed by the item's id. */
const perItem: AgentWorkflow = {
  id: "per-item",
  name: "Per item",
  entryNodeIds: ["in"],
  outputNodeId: "out",
  nodes: [
    { id: "in", kind: "input" },
    { id: "work", kind: "tool", config: { tool: "work", arguments: { key: "{{input.id}}", delayMs: "{{input.delayMs}}" } } },
    { id: "out", kind: "output", config: { inputFrom: "nodes.work.content.done" } }
  ],
  edges: [
    { id: "a", source: "in", target: "work" },
    { id: "b", source: "work", target: "out" }
  ]
};

function mapParent(config: JsonObject = {}, child: AgentWorkflow = perItem): AgentWorkflow {
  return {
    id: "batch",
    name: "Batch",
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "each", kind: "map", config: { workflow: child as unknown as JsonObject, inputFrom: "input.items", ...config } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.each" } }
    ],
    edges: [
      { id: "input-each", source: "input", target: "each" },
      { id: "each-final", source: "each", target: "final" }
    ]
  };
}

// Later items finish first, so the output order cannot come from completion order.
const items = (...ids: string[]) => ids.map((id, index) => ({ id, delayMs: 30 + 10 * (ids.length - index) }));

describe("maxConcurrency on the runner", () => {
  it("never runs more than the cap at once, and keeps the steps in node order", async () => {
    const state = probe();
    const run = await new AgentWorkflowRunner({ runtime: probeRuntime(state), maxConcurrency: 2 }).run(wideWorkflow(), { input: null });
    expect(run.status).toBe("succeeded");
    expect(state.maxInFlight).toBe(2);
    expect(run.steps.filter((step) => step.superstep === 1).map((step) => step.nodeId)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("without a cap, every ready step starts at once, as before", async () => {
    const state = probe();
    const run = await new AgentWorkflowRunner({ runtime: probeRuntime(state) }).run(wideWorkflow(), { input: null });
    expect(run.status).toBe("succeeded");
    expect(state.maxInFlight).toBe(5);
  });

  it("refuses a cap that is not a positive integer", () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => new AgentWorkflowRunner({ maxConcurrency: bad })).toThrow(/maxConcurrency must be a positive integer/);
    }
  });

  it("app.runWorkflow takes the cap as a run option", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const slow = (name: string) =>
      tool({
        name,
        description: "Slow work.",
        inputSchema: {},
        execute: async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlight -= 1;
          return name;
        }
      });
    const flow = defineWorkflow({
      name: "Three lookups",
      steps: [
        inputStep(),
        toolStep("one", slow("one"), { arguments: {} }),
        toolStep("two", slow("two"), { arguments: {} }),
        toolStep("three", slow("three"), { arguments: {} }),
        outputStep("final", { input: "done" })
      ],
      edges: [
        { id: "i1", source: "input", target: "one" },
        { id: "i2", source: "input", target: "two" },
        { id: "i3", source: "input", target: "three" },
        { id: "o1", source: "one", target: "final" },
        { id: "o2", source: "two", target: "final" },
        { id: "o3", source: "three", target: "final" }
      ]
    });
    const run = await createOmega().runWorkflow(flow, null, { maxConcurrency: 1 });
    expect(run.status).toBe("succeeded");
    expect(maxInFlight).toBe(1);
  });
});

describe("a map step runs a workflow once per item of a list", () => {
  it("runs one child per item and returns their outputs in item order", async () => {
    const state = probe();
    const runner = new AgentWorkflowRunner({ runtime: probeRuntime(state) });
    const run = await runner.run(mapParent(), { input: { items: items("t1", "t2", "t3") } });

    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual(["t1", "t2", "t3"]);
    const step = run.steps.find((item) => item.nodeId === "each")!;
    expect(step.kind).toBe("map");
    expect(step.childRuns!.map((child) => [child.index, child.status, child.output])).toEqual([
      [0, "succeeded", "t1"],
      [1, "succeeded", "t2"],
      [2, "succeeded", "t3"]
    ]);
    expect(state.maxInFlight).toBe(3);
  });

  it("maxConcurrency bounds the items in flight; the runner's cap is the default", async () => {
    const capped = probe();
    const run = await new AgentWorkflowRunner({ runtime: probeRuntime(capped) }).run(mapParent({ maxConcurrency: 2 }), {
      input: { items: items("a", "b", "c", "d", "e") }
    });
    expect(run.output).toEqual(["a", "b", "c", "d", "e"]);
    expect(capped.maxInFlight).toBe(2);

    const inherited = probe();
    await new AgentWorkflowRunner({ runtime: probeRuntime(inherited), maxConcurrency: 3 }).run(mapParent(), {
      input: { items: items("a", "b", "c", "d", "e") }
    });
    expect(inherited.maxInFlight).toBe(3);
  });

  it("an empty list gives an empty output", async () => {
    const run = await new AgentWorkflowRunner({ runtime: probeRuntime(probe()) }).run(mapParent(), { input: { items: [] } });
    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual([]);
  });

  it("fails when its input is not a list", async () => {
    const run = await new AgentWorkflowRunner({ runtime: probeRuntime(probe()) }).run(mapParent(), { input: { items: "t1" } });
    expect(run.status).toBe("failed");
    expect((run.output as { error: string }).error).toMatch(/Map step each needs a list as its input; got string/);
  });

  it("a failed item fails the step; resuming the parent re-runs only that item", async () => {
    const state = probe();
    state.failOnce.add("t2");
    const runner = new AgentWorkflowRunner({ runtime: probeRuntime(state) });
    const workflow = mapParent({ maxConcurrency: 1 });
    const input = { input: { items: items("t1", "t2", "t3") } };
    const failed = await runner.run(workflow, input);

    expect(failed.status).toBe("failed");
    expect((failed.output as { error: string }).error).toMatch(/Map step each failed at item 1 .*work on t2 failed/);
    expect(state.calls.get("t3")).toBeUndefined();

    const resumed = await runner.resume(workflow, input, { checkpoint: failed.checkpoints.at(-1)! });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual(["t1", "t2", "t3"]);
    expect([state.calls.get("t1"), state.calls.get("t2"), state.calls.get("t3")]).toEqual([1, 2, 1]);
  });

  it("each item's approval is queued under its own id and answered on its own", async () => {
    const state = probe();
    const runner = new AgentWorkflowRunner({ runtime: probeRuntime(state) });
    const reviewed: AgentWorkflow = {
      ...perItem,
      nodes: [
        { id: "in", kind: "input" },
        { id: "approve", kind: "approval", config: { reason: "Approve this refund." } },
        { id: "work", kind: "tool", config: { tool: "work", arguments: { key: "{{input.id}}" } } },
        { id: "out", kind: "output", config: { inputFrom: "nodes.work.content.done" } }
      ],
      edges: [
        { id: "a", source: "in", target: "approve" },
        { id: "b", source: "approve", target: "work" },
        { id: "c", source: "work", target: "out" }
      ]
    };
    const workflow = mapParent({}, reviewed);
    const input = { input: { items: items("r1", "r2") } };
    const parked = await runner.run(workflow, input);

    expect(parked.status).toBe("waiting");
    const queue = workflowApprovalQueue([workflowRunRecord({ workflow, input, run: parked })]);
    expect(queue.map((request) => [request.nodeId, request.approvalId])).toEqual([
      ["each", "each[0]/approve"],
      ["each", "each[1]/approve"]
    ]);

    const first = await runner.resume(workflow, { ...input, metadata: { workflowApprovals: { "each[0]/approve": true } } }, {
      checkpoint: parked.checkpoints.at(-1)!
    });
    expect(first.status).toBe("waiting");
    expect(state.calls.get("r1")).toBe(1);
    expect(state.calls.get("r2")).toBeUndefined();
    const stillQueued = workflowApprovalQueue([workflowRunRecord({ workflow, input, run: first })]);
    expect(stillQueued.map((request) => request.approvalId)).toEqual(["each[1]/approve"]);

    const second = await runner.resume(workflow, { ...input, metadata: { workflowApprovals: { "each[1]/approve": true } } }, {
      checkpoint: first.checkpoints.at(-1)!
    });
    expect(second.status).toBe("succeeded");
    expect(second.output).toEqual(["r1", "r2"]);
    expect([state.calls.get("r1"), state.calls.get("r2")]).toEqual([1, 1]);
  });

  it("validation requires config.workflow and a positive integer maxConcurrency", () => {
    const errors = (workflow: AgentWorkflow) => validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error").map((issue) => issue.path);
    expect(errors(mapParent({ workflow: null }))).toContain("$.nodes[1].config.workflow");
    expect(errors(mapParent({ maxConcurrency: 0 }))).toContain("$.nodes[1].config.maxConcurrency");
    expect(errors(mapParent({ maxConcurrency: 2 }))).toEqual([]);
  });
});

describe("mapStep", () => {
  it("builds a map step that carries the child's tools", async () => {
    const classify = tool({
      name: "classify_ticket",
      description: "Classify one ticket.",
      inputSchema: { text: "string" },
      execute: ({ text }: { text: string }) => (text.includes("refund") ? "billing" : "general")
    });
    const triageOne = defineWorkflow({
      name: "Triage one ticket",
      steps: [inputStep(), toolStep("classify", classify, { arguments: { text: "{{input.text}}" } })]
    });
    const triage = defineWorkflow({
      name: "Triage inbox",
      steps: [inputStep(), mapStep("each", triageOne, { inputFrom: "input.tickets", maxConcurrency: 2 }), outputStep("final", { inputFrom: "nodes.each" })]
    });
    expect(triage.workflow.nodes.find((node) => node.id === "each")).toMatchObject({ kind: "map", config: { maxConcurrency: 2 } });
    expect(triage.tools.map((item) => item.name)).toEqual(["classify_ticket"]);

    const run = await createOmega().runWorkflow(triage, { tickets: [{ text: "I want a refund" }, { text: "Hello" }] });
    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual(["billing", "general"]);
  });
});
