import { describe, expect, it } from "vitest";
import {
  agentStep, createOmega, defineWorkflow, entrypoint, InMemoryTraceSink, inputStep, mapStep, outputStep, streamWorkflow,
  type AgentSpec, type AgentWorkflow, type AgentWorkflowNode, type JsonObject, type ModelProvider, type OmegaWorkflowRunOptions,
  type WorkflowAgentRunOptions
} from "./index.js";

function fixture() {
  const provider: ModelProvider = {
    id: "channels-fixture", supports: ["text"],
    async generate() { return { content: "scripted answer" }; },
    async *stream() {
      yield { kind: "model.stream.delta", content: "scripted answer" };
      yield { kind: "model.stream.completed", response: { content: "scripted answer" } };
    }
  };
  const worker: AgentSpec = {
    id: "worker", name: "Worker", instructions: "Answer.", model: provider.id, tools: [],
    sandbox: { mode: "none" }, learning: { mode: "off" }
  };
  return { worker, app: createOmega({ providers: [provider], agents: [worker], tools: [], trace: new InMemoryTraceSink() }) };
}
async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of stream) out.push(item);
  return out;
}
const three = (worker: AgentSpec) => defineWorkflow({ name: "Three", steps: [
  inputStep("input"), agentStep("first", worker), agentStep("second", worker), outputStep("output")
] });
// Two shared-state writes in a row: `a` appends "a", `b` appends "b", and `out` writes nothing.
const counter: AgentWorkflow = {
  id: "counter", name: "Counter", entryNodeIds: ["a"], outputNodeId: "out",
  state: { channels: { items: { reducer: "append" } } },
  nodes: [
    { id: "a", kind: "decision", config: { input: { omegaCommand: { goto: "b", update: { items: ["a"] } } } } },
    { id: "b", kind: "decision", config: { input: { omegaCommand: { goto: "out", update: { items: ["b"] } } } } },
    { id: "out", kind: "output", config: { inputFrom: "state" } }
  ],
  edges: [{ id: "a-b", source: "a", target: "b" }, { id: "b-out", source: "b", target: "out" }]
};
// A state graph: `a` writes, then `inner` runs a child of two supersteps. After each child superstep the parent
// records a copy of its last checkpoint (superstep 0, with `a`'s write) that also holds `inFlightChildRuns`.
const twoSteps: AgentWorkflow = {
  id: "two-steps", name: "Two steps", entryNodeIds: ["x"], outputNodeId: "y",
  nodes: [{ id: "x", kind: "input", config: { input: { step: "x" } } }, { id: "y", kind: "output", config: {} }],
  edges: [{ id: "x-y", source: "x", target: "y" }]
};
const writeThenChild: AgentWorkflow = {
  id: "write-then-child", name: "Write then child", entryNodeIds: ["a"], outputNodeId: "out",
  state: { channels: { items: { reducer: "append" } } },
  nodes: [
    { id: "a", kind: "decision", config: { input: { omegaCommand: { goto: "inner", update: { items: ["a"] } } } } },
    { id: "inner", kind: "workflow", config: { workflow: twoSteps as unknown as JsonObject } },
    { id: "out", kind: "output", config: { inputFrom: "state" } }
  ],
  edges: [{ id: "a-inner", source: "a", target: "inner" }, { id: "inner-out", source: "inner", target: "out" }]
};
// A state graph where `write` commits in superstep 0 beside a sibling that ends the run there (declared after it,
// so `write` reduces first).
const besideWrite = (sibling: AgentWorkflowNode): AgentWorkflow => ({
  id: `write-beside-${sibling.id}`, name: "Write beside", entryNodeIds: ["write", sibling.id], outputNodeId: "out",
  state: { channels: { items: { reducer: "append" } } },
  nodes: [
    { id: "write", kind: "decision", config: { input: { omegaCommand: { goto: "out", update: { items: ["w"] } } } } },
    sibling,
    { id: "out", kind: "output", config: { inputFrom: "state" } }
  ],
  edges: [{ id: "write-out", source: "write", target: "out" }, { id: `${sibling.id}-out`, source: sibling.id, target: "out" }]
});

describe("streamWorkflow on a state graph", () => {
  it("values is the shared channel state", async () => {
    const { app } = fixture();
    expect(await collect(streamWorkflow(app, counter, "go", { streamMode: "values" }))).toEqual([
      { path: [], superstep: 0, state: { items: ["a"] } },
      { path: [], superstep: 1, state: { items: ["a", "b"] } },
      { path: [], superstep: 2, state: { items: ["a", "b"] } }
    ]);
  });

  it("updates is each node's channel write, null for a node that wrote none", async () => {
    const { app } = fixture();
    expect(await collect(streamWorkflow(app, counter, "go", { streamMode: "updates" }))).toEqual([
      { path: [], nodeId: "a", output: { items: ["a"] } },
      { path: [], nodeId: "b", output: { items: ["b"] } },
      { path: [], nodeId: "out", output: null }
    ]);
  });

  it("updates sends a writing node once while a later workflow step's child runs several supersteps", async () => {
    const { app } = fixture();
    let copies = 0;
    const chunks = await collect(streamWorkflow(app, writeThenChild, "go", {
      streamMode: "updates",
      onEvent(event) {
        // The precondition: the parent re-records its superstep-0 checkpoint while the child runs, at least twice.
        if (event.kind === "workflow.checkpointed" && (event.path ?? []).length === 0 && event.checkpoint !== undefined
          && Object.hasOwn(event.checkpoint.state, "inFlightChildRuns")) copies += 1;
      }
    }));
    expect(copies).toBeGreaterThanOrEqual(2);
    const root = chunks.filter((chunk) => chunk.path.length === 0);
    expect(root.map((chunk) => chunk.nodeId)).toEqual(["a", "inner", "out"]);
    expect(root[0]).toEqual({ path: [], nodeId: "a", output: { items: ["a"] } });
  });

  it("updates sends the committed writes of a waiting or failed superstep once", async () => {
    const { app } = fixture();
    const cases: [AgentWorkflowNode, string][] = [
      [{ id: "hold", kind: "wait", config: {} }, "waiting"],
      // A string into an append channel does not reduce: the step fails after `write` has committed.
      [{ id: "bad", kind: "decision", config: { input: { omegaCommand: { goto: "out", update: { items: "bad" } } } } }, "failed"]
    ];
    for (const [sibling, phase] of cases) {
      const phases: string[] = [];
      const chunks = await collect(streamWorkflow(app, besideWrite(sibling), "go", {
        streamMode: "updates",
        onEvent(event) {
          if (event.kind === "workflow.checkpointed" && (event.path ?? []).length === 0 && event.checkpoint !== undefined) phases.push(event.checkpoint.phase);
        }
      }));
      expect(phases.at(-1)).toBe(phase);
      // A waiting run also ends with its __interrupt__ chunk (stream-mode-parity.test.ts); the writes are sent once.
      expect(chunks.filter((chunk) => !("__interrupt__" in chunk))).toEqual([{ path: [], nodeId: "write", output: { items: ["w"] } }]);
      expect(chunks.filter((chunk) => "__interrupt__" in chunk)).toHaveLength(phase === "waiting" ? 1 : 0);
    }
  });

  it("a graph without state keeps node outputs in updates and values", async () => {
    const { app, worker } = fixture();
    const updates = await collect(streamWorkflow(app, three(worker), "go", { streamMode: "updates" }));
    expect(updates.map((chunk) => chunk.nodeId)).toEqual(["input", "first", "second", "output"]);
    const values = await collect(streamWorkflow(app, three(worker), "go", { streamMode: "values" }));
    expect(values.map((chunk) => Object.keys(chunk.state))).toEqual([
      ["input"], ["input", "first"], ["input", "first", "second"], ["input", "first", "second", "output"]
    ]);
  });
});

describe("streamWorkflow options", () => {
  it("an inherited streamMode is ignored", async () => {
    const { app, worker } = fixture();
    const inherited = Object.create({ streamMode: "updates" }) as OmegaWorkflowRunOptions;
    const events = await collect(streamWorkflow(app, three(worker), "go", inherited));
    expect(events.every((event) => typeof event === "object" && event !== null && "channel" in event)).toBe(true);
    expect(events.at(-1)?.channel).toBe("final");
  });

  it("an inherited stepHooks is ignored with streamMode messages", async () => {
    const { app, worker } = fixture();
    let called = false;
    // A stepHooks inherited by every object: only an own stepHooks on the options may reach the runner.
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "stepHooks");
    try {
      Object.defineProperty(Object.prototype, "stepHooks", {
        configurable: true,
        writable: true,
        value: { agentRunOptions: (): WorkflowAgentRunOptions => { called = true; return {}; } }
      });
      const chunks = await collect(streamWorkflow(app, three(worker), "go", { streamMode: "messages" }));
      expect(called).toBe(false);
      expect(chunks.map((chunk) => chunk.nodeId)).toEqual(expect.arrayContaining(["first", "second"]));
      expect(chunks.every((chunk) => !("context" in chunk))).toBe(true);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "stepHooks");
      else Object.defineProperty(Object.prototype, "stepHooks", previous);
    }
  });

  it("an own stepHooks listener hears every event and the messages chunks keep their shape", async () => {
    const { app, worker } = fixture();
    const heard: string[] = [];
    const chunks = await collect(streamWorkflow(app, three(worker), "go", {
      streamMode: "messages",
      stepHooks: { agentRunOptions: (): WorkflowAgentRunOptions => ({ onModelStreamEvent: (event) => { heard.push(event.kind); } }) }
    }));
    expect(heard.length).toBeGreaterThan(0);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((chunk) => Object.keys(chunk).sort().join() === "event,nodeId,path")).toBe(true);
  });

  it("map items that share a path get separate values chunks", async () => {
    const { app, worker } = fixture();
    const leaf = defineWorkflow({ name: "Leaf", steps: [inputStep("input"), agentStep("answer", worker), outputStep("output")] });
    const root = defineWorkflow({ name: "Root", steps: [inputStep("input"), mapStep("items", leaf, { maxConcurrency: 2 }), outputStep("output")] });
    const chunks = await collect(streamWorkflow(app, root, ["one", "two"], { streamMode: "values" }));
    // Both item runs report at the path ["items"]; each has its own supersteps and its own committed outputs.
    const items = chunks.filter((chunk) => chunk.path.join("/") === "items");
    const bySuperstep = [...items].sort((a, b) => a.superstep - b.superstep);
    expect(bySuperstep.map((chunk) => [chunk.superstep, Object.keys(chunk.state)])).toEqual([
      [0, ["input"]], [0, ["input"]],
      [1, ["input", "answer"]], [1, ["input", "answer"]],
      [2, ["input", "answer", "output"]], [2, ["input", "answer", "output"]]
    ]);
    // Each item's first chunk holds that item's own input.
    const firsts = items.filter((chunk) => chunk.superstep === 0).map((chunk) => chunk.state["input"]);
    expect(firsts).toHaveLength(2);
    expect(firsts).toEqual(expect.arrayContaining(["one", "two"]));
  });

  it("map items that share a path keep their updates apart", async () => {
    const { app, worker } = fixture();
    const leaf = defineWorkflow({ name: "Leaf", steps: [inputStep("input"), agentStep("answer", worker), outputStep("output")] });
    const root = defineWorkflow({ name: "Root", steps: [inputStep("input"), mapStep("items", leaf, { maxConcurrency: 2 }), outputStep("output")] });
    const chunks = await collect(streamWorkflow(app, root, ["one", "two"], { streamMode: "updates" }));
    const items = chunks.filter((chunk) => chunk.path.join("/") === "items");
    expect(items.map((chunk) => chunk.nodeId).sort()).toEqual(["answer", "answer", "input", "input", "output", "output"]);
    expect(items.filter((chunk) => chunk.nodeId === "input").map((chunk) => chunk.output).sort()).toEqual(["one", "two"]);
  });
});

describe("unknown stream modes", () => {
  it("entrypoint(...).stream throws the same message as streamWorkflow", () => {
    const { app, worker } = fixture();
    const run = entrypoint({ name: "alpha-flow" }, () => "end");
    for (const streamMode of ["bogus-mode", ["updates", "bogus-mode"]]) {
      let fromWorkflow: unknown, fromEntrypoint: unknown;
      try { streamWorkflow(app, three(worker), "go", { streamMode: streamMode as never }); } catch (caught) { fromWorkflow = caught; }
      try { run.stream(null, { threadId: "t-1", streamMode: streamMode as never }); } catch (caught) { fromEntrypoint = caught; }
      expect(fromWorkflow).toBeInstanceOf(TypeError);
      expect(fromEntrypoint).toBeInstanceOf(TypeError);
      expect((fromEntrypoint as Error).message).toBe((fromWorkflow as Error).message);
      expect((fromWorkflow as Error).message).toBe("Unknown stream mode: bogus-mode");
    }
  });
});
