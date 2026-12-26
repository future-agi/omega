import { describe, expect, it, vi } from "vitest";
import * as workflowValues from "./workflow-scheduling.js";
import type { JsonObject, JsonValue } from "./types.js";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  InMemorySubagentSessionStore,
  OmegaRuntime,
  ProviderRegistry,
  SubagentSupervisor,
  ToolRegistry,
  agentWorkflowStreamEventToJson,
  createShellSubagentProfile,
  createSubagentSessionTools,
  defineTool,
  parseAgentWorkflow,
  validateAgentWorkflow,
  workflowRunApprovalRequests,
  workflowRunRecord,
  type AgentSpec,
  type AgentWorkflow,
  type AgentWorkflowStreamEvent,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type Sandbox,
  type SandboxRunCommand
} from "./index.js";

const analyst: AgentSpec = {
  id: "analyst",
  name: "Analyst",
  instructions: "Analyze the input.",
  model: "echo"
};

const reviewer: AgentSpec = {
  id: "reviewer",
  name: "Reviewer",
  instructions: "Review the prior step.",
  model: "echo"
};

function runtime(trace = new InMemoryTraceSink()): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider()),
    tools: new ToolRegistry().register(
      defineTool({
        name: "uppercase",
        description: "Uppercase the provided value.",
        inputSchema: { type: "object", properties: { value: { type: "string" } } },
        execute(input) {
          return { value: String(input.value ?? "").toUpperCase() };
        }
      })
    ),
    trace
  });
}

class WorkflowStreamingProvider implements ModelProvider {
  readonly id = "workflow-streaming";
  readonly supports = ["text", "audio", "event"] as const;
  readonly requests: ModelRequest[] = [];

  async generate(): Promise<ModelResponse> {
    return { content: "generate fallback" };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    yield { kind: "model.stream.raw", raw: { provider: this.id, phase: "start" } };
    yield { kind: "model.stream.delta", content: "graph " };
    yield { kind: "model.stream.delta", content: "stream" };
    yield { kind: "model.stream.completed", response: { content: "ignored" } };
  }
}

describe("AgentWorkflowRunner", () => {
  it("does not expose a compiled-flow registry through the root or workflow module namespaces", async () => {
    // Source entrypoints for @omega/core and @omega/core/workflow, respectively.
    for (const namespace of [await import("./index.js"), await import("./workflow.js")]) {
      const keys = Object.keys(namespace);
      expect(keys).not.toContain("default");
      expect(keys.some((key) => /compiledAgentFlows|register.*[Ff]low/.test(key))).toBe(false);
      expect(Object.values(namespace).some((value) => value instanceof WeakSet || value instanceof WeakMap)).toBe(false);
    }
  });

  it("leaves ordinary workflow outputs mutable and still serializes the state root", async () => {
    const input = { content: "original" };
    const workflow: AgentWorkflow = {
      id: "ordinary-completion", name: "Ordinary completion", outputNodeId: "selected",
      nodes: [{ id: "source", kind: "input" }, { id: "selected", kind: "output", config: { inputFrom: "nodes.source.content" } }],
      edges: [{ id: "source-selected", source: "source", target: "selected" }]
    };
    const serialize = vi.spyOn(workflowValues, "jsonForWorkflowValue");
    let serializedRoot = false;
    let mutable = false;
    let result: Awaited<ReturnType<AgentWorkflowRunner["run"]>>;
    try {
      result = await new AgentWorkflowRunner({ runtime: runtime(), onEvent: (event) => {
        if (event.kind === "workflow.step.started" && event.nodeId === "selected") serialize.mockClear();
        if (event.kind !== "workflow.step.finished") return;
        if (event.nodeId === "source") {
          const output = event.step!.output as JsonObject;
          mutable = !Object.isFrozen(output) && Reflect.set(output, "content", "changed");
        } else if (event.nodeId === "selected") {
          serializedRoot = serialize.mock.calls.some(([value]) => value === input);
        }
      } }).run(workflow, { input });
    } finally { serialize.mockRestore(); }
    expect(result.status).toBe("succeeded");
    expect(result.output).toBe("changed");
    expect(mutable).toBe(true);
    expect(serializedRoot).toBe(true);
  });

  it("runs a sequential multi-agent workflow with lineage outputs", async () => {
    const trace = new InMemoryTraceSink();
    const workflow: AgentWorkflow = {
      id: "review-flow",
      name: "Review Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "draft", kind: "agent", config: { agentId: "analyst" } },
        { id: "review", kind: "agent", config: { agentId: "reviewer", inputFrom: "nodes.draft.content" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.review.content" } }
      ],
      edges: [
        { id: "input-draft", source: "input", target: "draft" },
        { id: "draft-review", source: "draft", target: "review" },
        { id: "review-final", source: "review", target: "final" }
      ]
    };

    const result = await new AgentWorkflowRunner({
      runtime: runtime(trace),
      agents: [analyst, reviewer]
    }).run(workflow, { input: "ship omega" });

    expect(result.status).toBe("succeeded");
    expect(result.output).toBe("Echo: Echo: ship omega");
    expect(result.steps.map((step) => step.nodeId)).toEqual(["input", "draft", "review", "final"]);
    expect(result.steps.filter((step) => step.runtimeRunId)).toHaveLength(2);
    expect(result.checkpoints.map((checkpoint) => checkpoint.phase)).toEqual([
      "after_superstep",
      "after_superstep",
      "after_superstep",
      "after_superstep",
      "finished"
    ]);
    expect(result.checkpoints.at(-1)?.completedNodeIds).toEqual(["input", "draft", "review", "final"]);
    expect(result.checkpoints.at(-1)?.state.nodes.review).toEqual(result.steps.find((step) => step.nodeId === "review")?.output);
    expect(trace.events.map((event) => event.kind)).toContain("workflow.step.finished");
    expect(trace.events.map((event) => event.kind)).toContain("workflow.checkpointed");
    expect(trace.events.filter((event) => event.kind === "agent.message.sent")).toHaveLength(3);
    expect(trace.events.filter((event) => event.kind === "agent.task.delegated")).toHaveLength(2);
    expect(trace.events.find((event) => event.kind === "agent.message.sent" && event.data.message.intent === "handoff")?.data.message).toMatchObject({
      from: { agentId: "analyst" },
      to: { agentId: "reviewer" },
      metadata: { edgeId: "draft-review" }
    });
  });

  it.each(["", ".content"])("keeps ordinary nodes.<id>%s on the state-root slow path and matches interpolation", async (suffix) => {
    const length = 96;
    const input = { content: { items: ["answer", { nested: true }] }, extra: "kept for whole-node mappings" };
    const workflow: AgentWorkflow = {
      id: "linear-input-resolution", name: "Linear input resolution", outputNodeId: `step_${length - 1}`,
      nodes: Array.from({ length }, (_, index) => ({
        id: `step_${index}`, kind: "output" as const,
        config: { inputFrom: index === 0 ? "input" : `nodes.step_${index - 1}${index === length - 1 ? suffix : ""}` }
      })),
      edges: Array.from({ length: length - 1 }, (_, index) => ({ id: `edge_${index}`, source: `step_${index}`, target: `step_${index + 1}` }))
    };
    const copiesPerStep: number[] = [];
    const checkpointCopies: number[] = [];
    const serialize = vi.spyOn(workflowValues, "jsonForWorkflowValue");
    let fast: Awaited<ReturnType<AgentWorkflowRunner["run"]>>;
    try {
      fast = await new AgentWorkflowRunner({ runtime: runtime(), maxSupersteps: length, onEvent: (event) => {
        if (event.kind === "workflow.step.started") serialize.mockClear();
        if (event.kind === "workflow.step.finished") copiesPerStep.push(serialize.mock.calls.length);
        if (event.kind === "workflow.checkpointed") checkpointCopies.push(serialize.mock.calls.length);
      } }).run(workflow, { input });
    } finally {
      serialize.mockRestore();
    }
    const slow = await new AgentWorkflowRunner({ runtime: runtime(), maxSupersteps: length }).run({
      ...workflow,
      nodes: workflow.nodes.map((node) => ({ ...node, config: { input: `{{${node.config!.inputFrom}}}` } }))
    }, { input });
    expect(fast.status).toBe("succeeded");
    expect(slow.status).toBe("succeeded");
    expect(fast.steps.map((step) => step.input)).toEqual(slow.steps.map((step) => step.input));
    expect(fast.output).toEqual(slow.output);
    expect(fast.output).toEqual(suffix === "" ? input : input.content);
    expect(copiesPerStep).toHaveLength(length);
    // The root copies the input and every prior output; a finished step was copied once, for the first checkpoint after it.
    expect(copiesPerStep.every((count, index) => count >= 1 + index && count <= 8 + index)).toBe(true);
    expect(checkpointCopies.at(-1)).toBeGreaterThan(length);
    expect(Object.keys(fast.checkpoints.at(-1)!.state.nodes!)).toHaveLength(length);
    const previous = fast.steps.at(-2)!.output as typeof input;
    expect(fast.output).not.toBe(suffix === "" ? previous : previous.content);
    const selected = fast.output as typeof input | typeof input.content;
    const items = "content" in selected ? selected.content.items : selected.items;
    expect(items).not.toBe(previous.content.items);
  });

  it.each<[string, JsonValue, string, JsonValue]>([
    ["object content", { content: { nested: [1, false, null] }, ignored: "other field" }, "nodes.source.content", { nested: [1, false, null] }],
    ["empty text", { content: "" }, "nodes.source.content", ""],
    ["false", { content: false }, "nodes.source.content", false],
    ["zero", { content: 0 }, "nodes.source.content", 0],
    ["null", { content: null }, "nodes.source.content", null],
    ["absent content", { other: "value" }, "nodes.source.content", null],
    ["primitive source", "value", "nodes.source.content", null],
    ["array content", [{ content: "not an array index" }], "nodes.source.content", null],
    ["whole array", [{ agentId: "A", content: "a" }, { agentId: "B", content: "b" }], "nodes.source", [{ agentId: "A", content: "a" }, { agentId: "B", content: "b" }]],
    ["missing node", { content: "unused" }, "nodes.missing.content", null],
    ["root-prefixed fallback", { content: "answer" }, "$.nodes.source.content", "answer"],
    ["nested fallback", { content: { nested: "answer" } }, "nodes.source.content.nested", "answer"],
    ["array-index fallback", ["answer"], "nodes.source.0", "answer"]
  ])("keeps direct inputFrom equivalent to interpolation for %s", async (_label, input, path, expected) => {
    const graph = (config: { inputFrom: string } | { input: string }): AgentWorkflow => ({
      id: "input-equivalence", name: "Input equivalence", outputNodeId: "selected",
      nodes: [
        { id: "source", kind: "input", config: { inputFrom: "input" } },
        { id: "selected", kind: "output", config }
      ],
      edges: [{ id: "source-selected", source: "source", target: "selected" }]
    });
    const fast = await new AgentWorkflowRunner({ runtime: runtime() }).run(graph({ inputFrom: path }), { input });
    const slow = await new AgentWorkflowRunner({ runtime: runtime() }).run(graph({ input: `{{${path}}}` }), { input });
    expect(fast.status).toBe("succeeded");
    expect(slow.status).toBe("succeeded");
    expect(fast.output).toEqual(expected);
    expect(fast.output).toEqual(slow.output);
  });

  it.each<[string, () => JsonObject]>([
    ["top-level Proxy with trap-only toJSON", () => new Proxy({ content: "private" }, {
      get(target, key, receiver) {
        return key === "toJSON" ? () => ({ content: "public" }) : Reflect.get(target, key, receiver);
      }
    })],
    ["top-level Proxy with transformed content", () => new Proxy({ content: "private" }, {
      get(target, key, receiver) {
        return key === "content" ? "public" : Reflect.get(target, key, receiver);
      }
    })],
    ["selected Proxy content", () => ({ content: new Proxy({ value: "private" }, {
      get(target, key, receiver) {
        return key === "toJSON" ? () => "public" : Reflect.get(target, key, receiver);
      }
    }) })]
  ])("serializes %s command updates before selecting content, matching the slow path and resume", async (_label, makeUpdate) => {
    const fixture = (config: { inputFrom: string } | { input: string }) => {
      const update = makeUpdate();
      // A tool Command keeps its raw update in nodeOutputs; initial workflow input is already serialized.
      const execute = vi.fn(() => ({ omegaCommand: { goto: "selected", update } }));
      const runtime = new OmegaRuntime({ tools: new ToolRegistry().register(defineTool({
        name: "proxy-update", returnsCommand: true, description: "Return a Proxy-backed command update.",
        inputSchema: { type: "object" }, execute
      })) });
      const workflow: AgentWorkflow = {
        id: "proxy-input-resolution", name: "Proxy input resolution", entryNodeIds: ["source"], outputNodeId: "selected",
        nodes: [
          { id: "source", kind: "tool", config: { tool: "proxy-update", arguments: {} } },
          { id: "selected", kind: "output", config }
        ],
        edges: [{ id: "source-selected", source: "source", target: "selected" }]
      };
      return { update, execute, runtime, workflow };
    };
    const direct = fixture({ inputFrom: "nodes.source.content" });
    expect(Object.hasOwn(direct.update, "toJSON")).toBe(false);
    const serialize = vi.spyOn(workflowValues, "jsonForWorkflowValue");
    let serializedUpdate = false;
    let fast: Awaited<ReturnType<AgentWorkflowRunner["run"]>>;
    try {
      fast = await new AgentWorkflowRunner({ runtime: direct.runtime, onEvent: (event) => {
        if (event.nodeId !== "selected") return;
        if (event.kind === "workflow.step.started") serialize.mockClear();
        if (event.kind === "workflow.step.finished") {
          serializedUpdate = serialize.mock.calls.some(([value]) => value === direct.update);
        }
      } }).run(direct.workflow, { input: null });
    } finally {
      serialize.mockRestore();
    }
    const interpolated = fixture({ input: "{{nodes.source.content}}" });
    const slow = await new AgentWorkflowRunner({ runtime: interpolated.runtime }).run(interpolated.workflow, { input: null });
    const checkpoint = fast.checkpoints.find((item) => item.phase === "after_superstep" && item.nextNodeIds.includes("selected"))!;
    expect(checkpoint.state.nodes).toEqual({ source: { content: "public" } });
    const resumed = await new AgentWorkflowRunner({ runtime: direct.runtime }).resume(direct.workflow, { input: null }, {
      checkpoint: JSON.parse(JSON.stringify(checkpoint)) as typeof checkpoint
    });

    expect(fast.status).toBe("succeeded");
    expect(slow.status).toBe("succeeded");
    expect(resumed.status).toBe("succeeded");
    expect(slow.output).toBe("public");
    expect(resumed.output).toBe("public");
    expect(direct.execute).toHaveBeenCalledTimes(1);
    expect(fast.steps.find((step) => step.nodeId === "selected")?.input).toBe("public");
    expect(fast.output).toBe(slow.output);
    expect(fast.output).toBe(resumed.output);
    // Check during input resolution, not checkpointing: selected Proxy content must also take the slow path.
    expect(serializedUpdate).toBe(true);
  });

  it("preserves nested sibling toJSON hooks and unrelated earlier getters for direct input, interpolation, and resume", async () => {
    const fixture = (config: { inputFrom: string } | { input: string }) => {
      let earlierRead = false;
      const update: JsonObject = {
        before: { toJSON() { update.content = earlierRead ? "public" : "earlier getter skipped"; return null; } } as unknown as JsonObject,
        content: "private",
        after: { toJSON() { update.content = "private"; earlierRead = false; return null; } } as unknown as JsonObject
      };
      const earlier: JsonObject = { get observed() { earlierRead = true; return "visited"; } };
      const executeEarlier = vi.fn(() => ({ omegaCommand: { goto: "source", update: earlier } }));
      const executeSource = vi.fn(() => ({ omegaCommand: { goto: "selected", update } }));
      const runtime = new OmegaRuntime({ tools: new ToolRegistry()
        .register(defineTool({ name: "earlier-update", returnsCommand: true, description: "Return an unrelated raw update.", inputSchema: { type: "object" }, execute: executeEarlier }))
        .register(defineTool({ name: "source-update", returnsCommand: true, description: "Return nested serialization hooks.", inputSchema: { type: "object" }, execute: executeSource }))
      });
      const workflow: AgentWorkflow = {
        id: "nested-hook-resolution", name: "Nested hook resolution", entryNodeIds: ["earlier"], outputNodeId: "selected",
        nodes: [
          { id: "earlier", kind: "tool", config: { tool: "earlier-update", arguments: {} } },
          { id: "source", kind: "tool", config: { tool: "source-update", arguments: {} } },
          { id: "selected", kind: "output", config }
        ],
        edges: [
          { id: "earlier-source", source: "earlier", target: "source" },
          { id: "source-selected", source: "source", target: "selected" }
        ]
      };
      return { runtime, workflow, update, earlier, executeEarlier, executeSource,
        reset() { earlierRead = false; update.content = "private"; } };
    };
    const setup = fixture({ inputFrom: "nodes.source.content" });
    const serialize = vi.spyOn(workflowValues, "jsonForWorkflowValue");
    let serializedRoot = false;
    let direct: Awaited<ReturnType<AgentWorkflowRunner["run"]>>;
    try {
      direct = await new AgentWorkflowRunner({ runtime: setup.runtime, onEvent: (event) => {
        if (event.nodeId !== "selected") return;
        if (event.kind === "workflow.step.started") { setup.reset(); serialize.mockClear(); }
        if (event.kind === "workflow.step.finished") {
          serializedRoot = [null, setup.earlier, setup.update].every((expected) =>
            serialize.mock.calls.some(([value]) => value === expected));
        }
      } }).run(setup.workflow, { input: null });
    } finally {
      serialize.mockRestore();
    }
    const interpolated = fixture({ input: "{{nodes.source.content}}" });
    const slow = await new AgentWorkflowRunner({ runtime: interpolated.runtime, onEvent: (event) => {
      if (event.nodeId === "selected" && event.kind === "workflow.step.started") interpolated.reset();
    } }).run(interpolated.workflow, { input: null });
    const checkpoint = direct.checkpoints.find((item) => item.phase === "after_superstep" && item.nextNodeIds.includes("selected"))!;
    expect(checkpoint.state.nodes).toEqual({ earlier: { observed: "visited" }, source: { before: null, content: "public", after: null } });
    const resumed = await new AgentWorkflowRunner({ runtime: setup.runtime }).resume(setup.workflow, { input: null }, {
      checkpoint: JSON.parse(JSON.stringify(checkpoint)) as typeof checkpoint
    });
    expect(direct.status).toBe("succeeded");
    expect(slow.status).toBe("succeeded");
    expect(resumed.status).toBe("succeeded");
    expect(slow.output).toBe("public");
    expect(resumed.output).toBe("public");
    expect(direct.steps.find((step) => step.nodeId === "selected")?.input).toBe("public");
    expect(direct.output).toBe(slow.output);
    expect(direct.output).toBe(resumed.output);
    expect(serializedRoot).toBe(true);
    expect(setup.executeEarlier).toHaveBeenCalledTimes(1);
    expect(setup.executeSource).toHaveBeenCalledTimes(1);
  });

  describe("descriptor-only input resolution", () => {
    function fixture(update: JsonObject, config: { inputFrom: string } | { input: string }) {
      // Commands retain the raw update, unlike already-serialized initial workflow input.
      const execute = vi.fn(() => ({ omegaCommand: { goto: "selected", update } }));
      const runtime = new OmegaRuntime({ tools: new ToolRegistry().register(defineTool({
        name: "descriptor-update", returnsCommand: true, description: "Return a raw command update.",
        inputSchema: { type: "object" }, execute
      })) });
      const workflow: AgentWorkflow = {
        id: "descriptor-input-resolution", name: "Descriptor input resolution", entryNodeIds: ["source"], outputNodeId: "selected",
        nodes: [
          { id: "source", kind: "tool", config: { tool: "descriptor-update", arguments: {} } },
          { id: "selected", kind: "output", config }
        ],
        edges: [{ id: "source-selected", source: "source", target: "selected" }]
      };
      return { execute, runtime, workflow };
    }

    it.each(["", ".content"])("does not speculatively read a versioned Proxy getter for nodes.source%s", async (suffix) => {
      const run = async (config: { inputFrom: string } | { input: string }) => {
        let reads = 0;
        let resolutionReads = -1;
        const update: JsonObject = {
          get content() { return new Proxy({ version: ++reads }, {}); }
        };
        const setup = fixture(update, config);
        const result = await new AgentWorkflowRunner({ runtime: setup.runtime, onEvent: (event) => {
          if (event.nodeId !== "selected") return;
          // Isolate input resolution from the earlier trace/checkpoint serializations.
          if (event.kind === "workflow.step.started") reads = 0;
          if (event.kind === "workflow.step.finished") resolutionReads = reads;
        } }).run(setup.workflow, { input: null });
        return { result, resolutionReads };
      };
      const direct = await run({ inputFrom: `nodes.source${suffix}` });
      const slow = await run({ input: `{{nodes.source${suffix}}}` });
      expect(direct.result.status).toBe("succeeded");
      expect(slow.result.status).toBe("succeeded");
      expect(slow.result.output).toEqual(suffix === "" ? { content: { version: 1 } } : { version: 1 });
      expect(direct.result.output).toEqual(slow.result.output);
      expect(direct.result.steps.find((step) => step.nodeId === "selected")?.input).toEqual(slow.result.output);
      expect(slow.resolutionReads).toBeGreaterThan(0);
      expect(direct.resolutionReads).toBe(slow.resolutionReads);
    });

    it("preserves sibling getter order for direct content, interpolation, and checkpoint resume", async () => {
      const makeUpdate = (): JsonObject => ({
        get before() { this.content = "public"; return null; },
        content: "private",
        get after() { this.content = "private"; return null; }
      });
      const update = makeUpdate();
      const direct = fixture(update, { inputFrom: "nodes.source.content" });
      const fast = await new AgentWorkflowRunner({ runtime: direct.runtime }).run(direct.workflow, { input: null });
      const interpolated = fixture(makeUpdate(), { input: "{{nodes.source.content}}" });
      const slow = await new AgentWorkflowRunner({ runtime: interpolated.runtime }).run(interpolated.workflow, { input: null });
      const checkpoint = fast.checkpoints.find((item) => item.phase === "after_superstep" && item.nextNodeIds.includes("selected"))!;
      expect(checkpoint.state.nodes).toEqual({ source: { before: null, content: "public", after: null } });
      const resumed = await new AgentWorkflowRunner({ runtime: direct.runtime }).resume(direct.workflow, { input: null }, {
        checkpoint: JSON.parse(JSON.stringify(checkpoint)) as typeof checkpoint
      });
      expect(fast.status).toBe("succeeded");
      expect(slow.status).toBe("succeeded");
      expect(resumed.status).toBe("succeeded");
      expect(update.content).toBe("private");
      expect(slow.output).toBe("public");
      expect(resumed.output).toBe("public");
      expect(fast.steps.find((step) => step.nodeId === "selected")?.input).toBe("public");
      expect(fast.output).toBe(slow.output);
      expect(fast.output).toBe(resumed.output);
      expect(direct.execute).toHaveBeenCalledTimes(1);
    });

    it.each(["ordinary", "null-prototype"])("serializes the state root for plain %s data in ordinary workflows", async (kind) => {
      const update = { content: { items: ["answer", { nested: true }] }, sibling: "plain data" };
      if (kind === "null-prototype") Object.setPrototypeOf(update, null);
      const direct = fixture(update, { inputFrom: "nodes.source.content" });
      const serialize = vi.spyOn(workflowValues, "jsonForWorkflowValue");
      let serializedUpdate: boolean | undefined;
      let fast: Awaited<ReturnType<AgentWorkflowRunner["run"]>>;
      try {
        fast = await new AgentWorkflowRunner({ runtime: direct.runtime, onEvent: (event) => {
          if (event.nodeId !== "selected") return;
          if (event.kind === "workflow.step.started") serialize.mockClear();
          if (event.kind === "workflow.step.finished") {
            serializedUpdate = serialize.mock.calls.some(([value]) => value === update);
          }
        } }).run(direct.workflow, { input: null });
      } finally {
        serialize.mockRestore();
      }
      const interpolated = fixture(update, { input: "{{nodes.source.content}}" });
      const slow = await new AgentWorkflowRunner({ runtime: interpolated.runtime }).run(interpolated.workflow, { input: null });
      expect(fast.status).toBe("succeeded");
      expect(slow.status).toBe("succeeded");
      expect(fast.output).toEqual(slow.output);
      expect(fast.output).toEqual(update.content);
      expect(fast.output).not.toBe(update.content);
      expect(serializedUpdate).toBe(true);
    });

    it.each(["fastPath", "compiledAgentFlow", "agentFlow"])("ignores a public %s flag attempting to enable fast input resolution", async (flag) => {
      const update = { content: { value: "answer" } };
      const setup = fixture(update, { inputFrom: "nodes.source.content", [flag]: true });
      const serialize = vi.spyOn(workflowValues, "jsonForWorkflowValue");
      let serializedUpdate = false;
      let result: Awaited<ReturnType<AgentWorkflowRunner["run"]>>;
      try {
        result = await new AgentWorkflowRunner({ runtime: setup.runtime, onEvent: (event) => {
          if (event.nodeId !== "selected") return;
          if (event.kind === "workflow.step.started") serialize.mockClear();
          if (event.kind === "workflow.step.finished") {
            serializedUpdate = serialize.mock.calls.some(([value]) => value === update);
          }
        } }).run({ ...setup.workflow, [flag]: true, metadata: { [flag]: true } }, { input: null });
      } finally {
        serialize.mockRestore();
      }
      expect(result.status).toBe("succeeded");
      expect(result.output).toEqual(update.content);
      expect(serializedUpdate).toBe(true);
    });

    it.each<[string, () => JsonObject]>([
      ["non-enumerable sibling getter", () => Object.defineProperty({ content: "answer" }, "hidden", { get: () => "unused" })],
      ["setter-only sibling", () => Object.defineProperty({ content: "answer" }, "hidden", { set: (_value: unknown) => {}, enumerable: true })],
      ["own non-enumerable toJSON", () => Object.defineProperty({ content: "answer" }, "toJSON", { value: null })],
      ["non-enumerable content", () => Object.defineProperty({}, "content", { value: "hidden" })],
      ["missing content", () => ({ sibling: "answer" })]
    ])("falls back structurally for %s without reading descriptors as values", async (_label, makeUpdate) => {
      const update = makeUpdate();
      const direct = fixture(update, { inputFrom: "nodes.source.content" });
      const serialize = vi.spyOn(workflowValues, "jsonForWorkflowValue");
      let serializedUpdate: boolean | undefined;
      let fast: Awaited<ReturnType<AgentWorkflowRunner["run"]>>;
      try {
        fast = await new AgentWorkflowRunner({ runtime: direct.runtime, onEvent: (event) => {
          if (event.nodeId !== "selected") return;
          if (event.kind === "workflow.step.started") serialize.mockClear();
          if (event.kind === "workflow.step.finished") {
            serializedUpdate = serialize.mock.calls.some(([value]) => value === update);
          }
        } }).run(direct.workflow, { input: null });
      } finally {
        serialize.mockRestore();
      }
      const interpolated = fixture(makeUpdate(), { input: "{{nodes.source.content}}" });
      const slow = await new AgentWorkflowRunner({ runtime: interpolated.runtime }).run(interpolated.workflow, { input: null });
      expect(fast.status).toBe("succeeded");
      expect(slow.status).toBe("succeeded");
      expect(fast.output).toEqual(slow.output);
      expect(serializedUpdate).toBe(true);
    });
  });

  it("streams nested model events from multimodal agent graph nodes", async () => {
    const provider = new WorkflowStreamingProvider();
    const trace = new InMemoryTraceSink();
    const streamEvents: AgentWorkflowStreamEvent[] = [];
    const streamingRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      trace
    });
    const streamingAgent: AgentSpec = {
      id: "streaming-analyst",
      name: "Streaming Analyst",
      instructions: "Stream graph node output.",
      model: "workflow-streaming",
      modalities: ["text", "audio"]
    };
    const workflow: AgentWorkflow = {
      id: "streaming-graph",
      name: "Streaming Graph",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "agent", kind: "agent", config: { agentId: streamingAgent.id } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.agent.content" } }
      ],
      edges: [
        { id: "input-agent", source: "input", target: "agent" },
        { id: "agent-final", source: "agent", target: "final" }
      ]
    };

    const result = await new AgentWorkflowRunner({
      runtime: streamingRuntime,
      agents: [streamingAgent],
      onEvent: (event) => {
        streamEvents.push(event);
      }
    }).run(workflow, {
      input: [
        { type: "text", text: "watch this" },
        { type: "audio", data: "AAAA", mimeType: "audio/pcm" }
      ],
      sessionId: "workflow-streaming-session"
    });
    const modelStreamEvents = streamEvents.filter((event) => event.kind === "workflow.model.stream");
    const modelStreamJson = modelStreamEvents.map(agentWorkflowStreamEventToJson);

    expect(result.output).toBe("graph stream");
    expect(provider.requests[0]?.modalities).toEqual(["text", "audio"]);
    expect(modelStreamEvents.map((event) => event.modelStream?.kind)).toEqual([
      "model.stream.started",
      "model.stream.raw",
      "model.stream.delta",
      "model.stream.delta",
      "model.stream.completed"
    ]);
    expect(modelStreamJson.find((event) => event.modelStream?.kind === "model.stream.delta")).toMatchObject({
      kind: "workflow.model.stream",
      nodeId: "agent",
      nodeKind: "agent",
      model: "workflow-streaming",
      turn: 0,
      runtimeRunId: result.steps.find((step) => step.nodeId === "agent")?.runtimeRunId,
      runtimeTraceId: result.steps.find((step) => step.nodeId === "agent")?.runtimeTraceId
    });
    expect(trace.events.map((event) => event.kind)).toContain("workflow.model.stream");
  });

  it("binds target shared memory blocks into workflow context leases", async () => {
    const trace = new InMemoryTraceSink();
    const memory = new InMemoryMemoryStore();
    const block = await memory.createBlock({
      label: "Release review packet",
      content: "Reviewer must cite launch evidence before approval.",
      scope: "workspace",
      workspaceId: "workspace_release",
      agentIds: ["reviewer"],
      tags: ["release", "evidence"],
      readOnly: true
    });
    const reviewerWithMemory: AgentSpec = {
      ...reviewer,
      memory: {
        enabled: true,
        scopes: ["workspace"],
        sharedBlockIds: [block.id],
        contextBudget: 512
      }
    };
    const workflow: AgentWorkflow = {
      id: "shared-memory-review-flow",
      name: "Shared Memory Review Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "draft", kind: "agent", config: { agentId: "analyst" } },
        { id: "review", kind: "agent", config: { agentId: "reviewer", inputFrom: "nodes.draft.content" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.review.content" } }
      ],
      edges: [
        { id: "input-draft", source: "input", target: "draft" },
        { id: "draft-review", source: "draft", target: "review" },
        { id: "review-final", source: "review", target: "final" }
      ]
    };

    const result = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        tools: new ToolRegistry(),
        memory,
        trace
      }),
      agents: [analyst, reviewerWithMemory]
    }).run(workflow, { input: "ship omega", workspaceId: "workspace_release" });
    const handoffLease = trace.events
      .filter((event) => event.kind === "agent.context_lease.created")
      .map((event) => event.data.contextLease as {
        readonly holder?: { readonly agentId?: string };
        readonly refs?: readonly unknown[];
        readonly metadata?: { readonly edgeId?: string };
      })
      .find((lease) => lease.metadata?.edgeId === "draft-review");

    expect(result.status).toBe("succeeded");
    expect(trace.events.find((event) => event.kind === "memory.recalled")?.data.contextPack.blocks).toEqual([
      expect.objectContaining({ blockId: block.id, agentIds: ["reviewer"], readOnly: true })
    ]);
    expect(handoffLease).toMatchObject({
      holder: { agentId: "reviewer" },
      refs: expect.arrayContaining([
        expect.objectContaining({ kind: "trace" }),
        expect.objectContaining({ kind: "memory", id: block.id })
      ])
    });
  });

  it("emits typed workflow stream events for live graph execution", async () => {
    const events: AgentWorkflowStreamEvent[] = [];
    const workflow: AgentWorkflow = {
      id: "stream-flow",
      name: "Stream Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "draft", kind: "agent", config: { agentId: "analyst" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.draft.content" } }
      ],
      edges: [
        { id: "input-draft", source: "input", target: "draft" },
        { id: "draft-final", source: "draft", target: "final" }
      ]
    };

    const result = await new AgentWorkflowRunner({
      runtime: runtime(),
      agents: [analyst],
      onEvent(event) {
        events.push(event);
      }
    }).run(workflow, { input: "stream omega" });

    expect(result.status).toBe("succeeded");
    expect(events[0]).toMatchObject({ kind: "workflow.started", workflowId: "stream-flow", currentNodeIds: ["input"] });
    expect(events.map((event) => event.kind)).toEqual(expect.arrayContaining([
      "workflow.superstep.started",
      "workflow.step.started",
      "workflow.step.finished",
      "workflow.checkpointed",
      "workflow.finished"
    ]));
    expect(events.filter((event) => event.kind === "workflow.step.finished").map((event) => event.nodeId)).toEqual(["input", "draft", "final"]);
    const finished = events.at(-1)!;
    expect(finished).toMatchObject({ kind: "workflow.finished", output: "Echo: stream omega" });
    expect(agentWorkflowStreamEventToJson(finished)).toMatchObject({
      kind: "workflow.finished",
      workflowId: "stream-flow",
      output: "Echo: stream omega"
    });
    const draftEvent = events.find((event) => event.kind === "workflow.step.finished" && event.nodeId === "draft");
    expect(agentWorkflowStreamEventToJson(draftEvent!)).toMatchObject({
      step: {
        nodeId: "draft",
        runtimeRunId: expect.any(String),
        output: {
          content: "Echo: stream omega"
        }
      }
    });
  });

  it("runs tool nodes and template arguments", async () => {
    const workflow: AgentWorkflow = {
      id: "tool-flow",
      name: "Tool Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        {
          id: "up",
          kind: "tool",
          config: {
            tool: "uppercase",
            arguments: { value: "{{input}}" }
          }
        },
        { id: "final", kind: "output", config: { inputFrom: "nodes.up.content.value" } }
      ],
      edges: [
        { id: "input-up", source: "input", target: "up" },
        { id: "up-final", source: "up", target: "final" }
      ]
    };

    const result = await new AgentWorkflowRunner({ runtime: runtime() }).run(workflow, { input: "omega" });

    expect(result.status).toBe("succeeded");
    expect(result.output).toBe("OMEGA");
    expect(result.steps.find((step) => step.nodeId === "up")?.toolResult?.ok).toBe(true);
  });

  describe("handoff routes that require approval", () => {
    const gated: AgentSpec = { ...analyst, handoffPolicies: [{ toAgentId: "reviewer", requireApproval: true }] };
    const handoffFlow: AgentWorkflow = {
      id: "gated-handoff",
      name: "Gated handoff",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "analyze", kind: "agent", config: { agentId: "analyst" } },
        { id: "review", kind: "agent", config: { agentId: "reviewer" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.review.content" } }
      ],
      edges: [
        { id: "input-analyze", source: "input", target: "analyze" },
        { id: "analyze-review", source: "analyze", target: "review" },
        { id: "review-final", source: "review", target: "final" }
      ]
    };

    it("does not run the target step until the route is approved, then runs it on resume", async () => {
      const runner = new AgentWorkflowRunner({ runtime: runtime(), agents: [gated, reviewer] });
      const parked = await runner.run(handoffFlow, { input: "ship it" });
      expect(parked.status).toBe("waiting");
      expect(parked.steps.find((step) => step.nodeId === "review")).toMatchObject({
        status: "waiting",
        waiting: { kind: "approval", approvalId: "handoff:analyze-review" }
      });
      expect(parked.steps.some((step) => step.nodeId === "review" && step.runtimeRunId !== undefined)).toBe(false);
      // The pending approval is in the queue `omega workflow approve` reads.
      const queued = workflowRunApprovalRequests(workflowRunRecord({ workflow: handoffFlow, input: { input: "ship it" }, run: parked }));
      expect(queued.map((request) => [request.nodeId, request.approvalId])).toEqual([["review", "handoff:analyze-review"]]);

      const checkpoint = parked.checkpoints.at(-1)!;
      const approved = await runner.resume(handoffFlow, {
        input: "ship it",
        metadata: { workflowApprovals: { "handoff:analyze-review": { approved: true, reason: "ok" } } }
      }, { checkpoint, previousSteps: parked.steps, previousCheckpoints: parked.checkpoints });
      expect(approved.status).toBe("succeeded");
      expect(approved.steps.find((step) => step.nodeId === "review" && step.status === "succeeded")?.runtimeRunId).toBeDefined();

      const rejected = await runner.resume(handoffFlow, {
        input: "ship it",
        metadata: { workflowApprovals: { "handoff:analyze-review": { approved: false, reason: "not yet" } } }
      }, { checkpoint, previousSteps: parked.steps, previousCheckpoints: parked.checkpoints });
      expect(rejected.status).toBe("failed");
      expect(rejected.steps.find((step) => step.nodeId === "review" && step.status === "failed")?.error)
        .toBe("Handoff handoff:analyze-review was rejected: not yet");
    });

    it("gates a selected unconditional fallback and resumes only after approval", async () => {
      const flow: AgentWorkflow = {
        ...handoffFlow,
        edges: handoffFlow.edges.map((edge) => edge.id === "analyze-review" ? { ...edge, kind: "fallback" } : edge)
      };
      const runner = new AgentWorkflowRunner({ runtime: runtime(), agents: [gated, reviewer] });
      const parked = await runner.run(flow, { input: "ship it" });
      expect(parked.status).toBe("waiting");
      expect(parked.checkpoints.at(-1)?.matchedEdgeIds).toContain("analyze-review");
      expect(parked.steps.find((step) => step.nodeId === "review")?.runtimeRunId).toBeUndefined();
      const resumed = await runner.resume(flow, {
        input: "ship it",
        metadata: { workflowApprovals: { "handoff:analyze-review": true } }
      }, { checkpoint: parked.checkpoints.at(-1)!, previousSteps: parked.steps });
      expect(resumed.status).toBe("succeeded");
      expect(resumed.steps.filter((step) => step.nodeId === "review" && step.runtimeRunId)).toHaveLength(1);
    });

    it("does not gate an unselected conditional fallback into a node reached by a primary route", async () => {
      const flow: AgentWorkflow = {
        ...handoffFlow,
        edges: [
          ...handoffFlow.edges,
          { id: "unused-fallback", source: "analyze", target: "review", kind: "fallback", condition: { path: "output.content", exists: true } }
        ]
      };
      const result = await new AgentWorkflowRunner({ runtime: runtime(), agents: [gated, reviewer] }).run(flow, {
        input: "ship it", metadata: { workflowApprovals: { "handoff:analyze-review": true } }
      });
      expect(result.status).toBe("succeeded");
      expect(result.checkpoints.at(-1)?.matchedEdgeIds).not.toContain("unused-fallback");
    });

    it("runs the route straight through when the policy does not require approval", async () => {
      const open: AgentSpec = { ...analyst, handoffPolicies: [{ toAgentId: "reviewer", requireApproval: false }] };
      const result = await new AgentWorkflowRunner({ runtime: runtime(), agents: [open, reviewer] }).run(handoffFlow, { input: "ship it" });
      expect(result.status).toBe("succeeded");
    });
  });

  describe("node timeouts and run cancellation", () => {
    function hangingRuntime(seen: { signal?: AbortSignal }): OmegaRuntime {
      return new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        tools: new ToolRegistry().register(
          defineTool({
            name: "hang",
            description: "Never settles.",
            inputSchema: { type: "object", properties: {} },
            execute(_input, context) {
              seen.signal = context.signal;
              return new Promise(() => undefined);
            }
          })
        )
      });
    }
    const hangFlow = (config: Record<string, number> = {}): AgentWorkflow => ({
      id: "hang-flow",
      name: "Hang Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "slow", kind: "tool", config: { tool: "hang", arguments: {}, ...config } },
        { id: "final", kind: "output" }
      ],
      edges: [
        { id: "input-slow", source: "input", target: "slow" },
        { id: "slow-final", source: "slow", target: "final" }
      ]
    });

    it("fails a node that runs past config.timeoutMs and aborts its signal", async () => {
      const seen: { signal?: AbortSignal } = {};
      const result = await new AgentWorkflowRunner({ runtime: hangingRuntime(seen) }).run(hangFlow({ timeoutMs: 40 }), { input: "x" });
      expect(result.status).toBe("failed");
      expect(result.steps.find((step) => step.nodeId === "slow")).toMatchObject({
        status: "failed",
        error: "Workflow node slow timed out after 40 ms."
      });
      expect(seen.signal?.aborted).toBe(true);
    });

    it("retries a timed-out node when it has a retry policy", async () => {
      const seen: { signal?: AbortSignal } = {};
      const result = await new AgentWorkflowRunner({ runtime: hangingRuntime(seen) }).run(hangFlow({ timeoutMs: 20, maxAttempts: 2 }), { input: "x" });
      expect(result.steps.find((step) => step.nodeId === "slow")).toMatchObject({ status: "failed", attempts: 2 });
    });

    it("cancels the run when its signal aborts: the step fails, is not retried, and no later step runs", async () => {
      const seen: { signal?: AbortSignal } = {};
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("user stopped")), 30);
      const result = await new AgentWorkflowRunner({ runtime: hangingRuntime(seen) }).run(
        hangFlow({ maxAttempts: 3 }),
        { input: "x", signal: controller.signal }
      );
      expect(result.status).toBe("failed");
      expect(result.steps.find((step) => step.nodeId === "slow")).toMatchObject({
        status: "failed",
        attempts: 1,
        error: "Workflow run was aborted: user stopped"
      });
      expect(result.steps.some((step) => step.nodeId === "final")).toBe(false);
      expect(seen.signal?.aborted).toBe(true);
    });

    it("does not start a run whose signal already fired", async () => {
      const seen: { signal?: AbortSignal } = {};
      const controller = new AbortController();
      controller.abort();
      const result = await new AgentWorkflowRunner({ runtime: hangingRuntime(seen) }).run(hangFlow(), { input: "x", signal: controller.signal });
      expect(result.status).toBe("failed");
      expect(result.steps).toHaveLength(0);
      expect(seen.signal).toBeUndefined();
    });
  });

  it("gives a join with joinInput 'array' { inputs: [...] } even when one incoming edge matched", async () => {
    const join = (config?: { joinInput: string }): AgentWorkflow => ({
      id: "join-flow",
      name: "Join Flow",
      entryNodeIds: ["input"],
      outputNodeId: "join",
      nodes: [
        { id: "input", kind: "input" },
        {
          id: "up",
          kind: "tool",
          config: { tool: "uppercase", arguments: { value: "{{input}}" } }
        },
        { id: "join", kind: "output", ...(config !== undefined ? { config } : {}) }
      ],
      edges: [
        { id: "input-up", source: "input", target: "up", condition: { path: "input", equals: "never" } },
        { id: "input-join", source: "input", target: "join" },
        { id: "up-join", source: "up", target: "join" }
      ]
    });
    const runner = new AgentWorkflowRunner({ runtime: runtime() });

    const arrayJoin = await runner.run(join({ joinInput: "array" }), { input: "omega" });
    expect(arrayJoin.status).toBe("succeeded");
    expect(arrayJoin.output).toEqual({ inputs: ["omega"] });
    // Default unchanged: one matched edge delivers the bare output.
    const defaultJoin = await runner.run(join(), { input: "omega" });
    expect(defaultJoin.output).toBe("omega");
    expect(validateAgentWorkflow(join({ joinInput: "list" }))).toContainEqual(
      expect.objectContaining({ severity: "error", path: "$.nodes[2].config.joinInput", nodeId: "join" })
    );
  });

  it("preserves non-string JSON values for exact workflow templates", async () => {
    const tools = new ToolRegistry().register(
      defineTool({
        name: "typed",
        description: "Echoes argument types.",
        inputSchema: {
          type: "object",
          properties: {
            flag: { type: "boolean" },
            count: { type: "number" },
            mixed: { type: "string" }
          }
        },
        execute(input) {
          return {
            flag: input.flag,
            count: input.count,
            mixed: input.mixed,
            flagType: typeof input.flag,
            countType: typeof input.count
          };
        }
      })
    );
    const workflow: AgentWorkflow = {
      id: "typed-template-flow",
      name: "Typed Template Flow",
      entryNodeIds: ["typed"],
      outputNodeId: "final",
      nodes: [
        {
          id: "typed",
          kind: "tool",
          config: {
            tool: "typed",
            arguments: {
              flag: "{{input.flag}}",
              count: "{{input.count}}",
              mixed: "count {{input.count}}"
            }
          }
        },
        { id: "final", kind: "output", config: { inputFrom: "nodes.typed.content" } }
      ],
      edges: [
        { id: "typed-final", source: "typed", target: "final" }
      ]
    };

    const result = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        tools
      })
    }).run(workflow, { input: { flag: true, count: 7 } });

    expect(result.output).toMatchObject({
      flag: true,
      count: 7,
      mixed: "count 7",
      flagType: "boolean",
      countType: "number"
    });
  });

  it("inherits workflow and node budgets into subagent session tool calls", async () => {
    let capturedCommand: SandboxRunCommand | undefined;
    const sandbox: Sandbox = {
      mode: "local",
      async run(command) {
        capturedCommand = command;
        return {
          exitCode: 0,
          stdout: "delegated",
          stderr: "",
          timedOut: false,
          timeoutMs: command.timeoutMs
        };
      },
      async readFile() {
        return "";
      },
      async writeFile() {},
      async listFiles() {
        return [];
      }
    };
    const store = new InMemorySubagentSessionStore();
    const supervisor = new SubagentSupervisor({ store });
    const [startTool] = createSubagentSessionTools({
      supervisor,
      profiles: [
        createShellSubagentProfile({
          id: "delegate",
          name: "Delegate",
          command: "node",
          args: ["-e", "process.stdout.write('delegated')"],
          timeoutMs: 4_000
        })
      ]
    });
    const tools = new ToolRegistry().register(startTool!);
    const workflow: AgentWorkflow = {
      id: "subagent-budget-flow",
      name: "Subagent Budget Flow",
      entryNodeIds: ["delegate"],
      outputNodeId: "final",
      metadata: {
        subagentBudget: { maxDurationMs: 75 }
      },
      nodes: [
        {
          id: "delegate",
          kind: "tool",
          config: {
            tool: "subagent_session_start",
            budget: { maxDurationMs: 50 },
            sandbox: { mode: "local", root: ".", commandAllowlist: ["node"] },
            arguments: {
              profileId: "delegate",
              task: "Run delegated review.",
              timeoutMs: 5_000
            }
          }
        },
        { id: "final", kind: "output", config: { inputFrom: "nodes.delegate.content.id" } }
      ],
      edges: [
        { id: "delegate-final", source: "delegate", target: "final" }
      ]
    };

    const result = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        tools,
        sandboxFactory: () => sandbox
      })
    }).run(workflow, {
      input: "delegate work",
      metadata: {
        workflowBudget: { maxDurationMs: 100 }
      }
    });

    const sessionId = String(result.output);
    const session = await supervisor.wait(sessionId);

    expect(result.status).toBe("succeeded");
    expect(capturedCommand?.timeoutMs).toBe(50);
    expect(session.budget.maxDurationMs).toBe(50);
    expect(session.parent).toMatchObject({
      workflowRunId: result.id,
      workflowNodeId: "delegate"
    });
    expect(session.metadata?.subagentBudget).toMatchObject({
      maxDurationMs: 50,
      constraints: expect.arrayContaining([
        { source: "payload.timeoutMs", maxDurationMs: 5000 },
        { source: "profile.timeoutMs", maxDurationMs: 4000 },
        { source: "context.subagentBudget.maxDurationMs", maxDurationMs: 50 }
      ])
    });
  });

  it("keeps successful parallel sibling output when another node waits", async () => {
    let passRuns = 0;
    const tools = new ToolRegistry().register(
      defineTool({
        name: "pass",
        description: "Returns a reviewable value.",
        inputSchema: { type: "object", properties: { value: { type: "string" } } },
        execute(input) {
          passRuns += 1;
          return { value: input.value };
        }
      })
    );
    const workflow: AgentWorkflow = {
      id: "parallel-wait-flow",
      name: "Parallel Wait Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "gate", kind: "approval", config: { approvalId: "gate", reason: "Approve delegated branch." } },
        { id: "pass", kind: "tool", config: { tool: "pass", arguments: { value: "{{input}}" } } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.pass.content.value" } }
      ],
      edges: [
        { id: "input-gate", source: "input", target: "gate" },
        { id: "input-pass", source: "input", target: "pass" },
        { id: "gate-final", source: "gate", target: "final" },
        { id: "pass-final", source: "pass", target: "final" }
      ]
    };
    const first = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        tools
      })
    }).run(workflow, { input: "ready" });
    const waiting = first.checkpoints.at(-1)!;

    expect(first.status).toBe("waiting");
    expect(waiting.state.nodes.pass).toMatchObject({ content: { value: "ready" } });
    expect(waiting.completedNodeIds).toContain("pass");
    expect(passRuns).toBe(1);

    const resumed = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        tools
      })
    }).resume(workflow, {
      input: "ready",
      metadata: {
        workflowApprovals: {
          gate: { approved: true }
        }
      }
    }, {
      checkpoint: waiting,
      previousCheckpoints: first.checkpoints
    });

    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toBe("ready");
    expect(resumed.steps.find((step) => step.nodeId === "pass")?.superstep).toBe(1);
    expect(passRuns).toBe(1);
  });

  it("does not schedule a downstream join before a pending parent completes", async () => {
    const tools = new ToolRegistry().register(
      defineTool({
        name: "pass",
        description: "Returns a value.",
        inputSchema: { type: "object", properties: { value: { type: "string" } } },
        execute(input) {
          return { value: input.value };
        }
      })
    );
    const workflow: AgentWorkflow = {
      id: "join-flow",
      name: "Join Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "final", kind: "output", config: { inputFrom: "nodes.b.content.value" } },
        { id: "b", kind: "tool", config: { tool: "pass", arguments: { value: "{{input}}" } } }
      ],
      edges: [
        { id: "input-b", source: "input", target: "b" },
        { id: "input-final", source: "input", target: "final" },
        { id: "b-final", source: "b", target: "final" }
      ]
    };

    const result = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        tools
      })
    }).run(workflow, { input: "joined" });

    expect(result.output).toBe("joined");
    expect(result.steps.map((step) => step.nodeId)).toEqual(["input", "b", "final"]);
  });

  it("does not schedule a downstream join before a transitively pending parent completes", async () => {
    const tools = new ToolRegistry()
      .register(
        defineTool({
          name: "first",
          description: "Returns an intermediate value.",
          inputSchema: { type: "object", properties: { value: { type: "string" } } },
          execute(input) {
            return { value: `${input.value}:a` };
          }
        })
      )
      .register(
        defineTool({
          name: "second",
          description: "Returns a final value.",
          inputSchema: { type: "object", properties: { value: { type: "string" } } },
          execute(input) {
            return { value: `${input.value}:b` };
          }
        })
      );
    const workflow: AgentWorkflow = {
      id: "transitive-join-flow",
      name: "Transitive Join Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "final", kind: "output", config: { inputFrom: "nodes.b.content.value" } },
        { id: "a", kind: "tool", config: { tool: "first", arguments: { value: "{{input}}" } } },
        { id: "b", kind: "tool", config: { tool: "second", arguments: { value: "{{nodes.a.content.value}}" } } }
      ],
      edges: [
        { id: "input-a", source: "input", target: "a" },
        { id: "a-b", source: "a", target: "b" },
        { id: "input-final", source: "input", target: "final" },
        { id: "b-final", source: "b", target: "final" }
      ]
    };

    const result = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        tools
      })
    }).run(workflow, { input: "joined" });

    expect(result.output).toBe("joined:a:b");
    expect(result.steps.map((step) => step.nodeId)).toEqual(["input", "a", "b", "final"]);
  });

  it("retries transient workflow node failures before failing the graph", async () => {
    const trace = new InMemoryTraceSink();
    let attempts = 0;
    const tools = new ToolRegistry().register(
      defineTool({
        name: "flaky",
        description: "Fail once, then succeed.",
        inputSchema: { type: "object", properties: { value: { type: "string" } } },
        execute(input) {
          attempts += 1;
          if (attempts === 1) {
            throw new Error("transient fault");
          }
          return { value: input.value };
        }
      })
    );
    const workflow: AgentWorkflow = {
      id: "retry-flow",
      name: "Retry Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        {
          id: "flaky",
          kind: "tool",
          config: {
            tool: "flaky",
            arguments: { value: "{{input}}" },
            retry: { maxAttempts: 2, backoffMs: 0 }
          }
        },
        { id: "final", kind: "output", config: { inputFrom: "nodes.flaky.content.value" } }
      ],
      edges: [
        { id: "input-flaky", source: "input", target: "flaky" },
        { id: "flaky-final", source: "flaky", target: "final" }
      ]
    };

    const result = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        tools,
        trace
      })
    }).run(workflow, { input: "omega" });

    expect(result.status).toBe("succeeded");
    expect(result.output).toBe("omega");
    expect(result.steps.find((step) => step.nodeId === "flaky")?.attempts).toBe(2);
    expect(trace.events.map((event) => event.kind)).toContain("workflow.step.retrying");
  });

  it("resumes from a workflow checkpoint without rerunning completed nodes", async () => {
    const workflow: AgentWorkflow = {
      id: "resume-flow",
      name: "Resume Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "draft", kind: "agent", config: { agentId: "analyst" } },
        { id: "review", kind: "agent", config: { agentId: "reviewer", inputFrom: "nodes.draft.content" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.review.content" } }
      ],
      edges: [
        { id: "input-draft", source: "input", target: "draft" },
        { id: "draft-review", source: "draft", target: "review" },
        { id: "review-final", source: "review", target: "final" }
      ]
    };
    const first = await new AgentWorkflowRunner({
      runtime: runtime(),
      agents: [analyst, reviewer]
    }).run(workflow, { input: "resume omega" });
    const checkpoint = first.checkpoints.find((item) => item.superstep === 1 && item.phase === "after_superstep")!;

    const resumed = await new AgentWorkflowRunner({
      runtime: runtime(),
      agents: [analyst, reviewer]
    }).resume(workflow, { input: "resume omega" }, {
      checkpoint,
      previousSteps: first.steps.filter((step) => step.superstep <= checkpoint.superstep),
      previousCheckpoints: first.checkpoints.filter((item) => item.superstep <= checkpoint.superstep)
    });

    expect(resumed.output).toBe("Echo: Echo: resume omega");
    expect(resumed.steps.map((step) => step.nodeId)).toEqual(["input", "draft", "review", "final"]);
    expect(resumed.steps.filter((step) => step.runtimeRunId)).toHaveLength(2);
    expect(resumed.checkpoints.map((item) => item.phase)).toEqual([
      "after_superstep",
      "after_superstep",
      "after_superstep",
      "after_superstep",
      "finished"
    ]);
  });

  it("pauses approval nodes at a waiting checkpoint and resumes with a decision", async () => {
    const trace = new InMemoryTraceSink();
    const workflow: AgentWorkflow = {
      id: "approval-flow",
      name: "Approval Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "gate", kind: "approval", config: { approvalId: "ship-gate", reason: "Approve release." } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.gate.approved" } }
      ],
      edges: [
        { id: "input-gate", source: "input", target: "gate" },
        { id: "gate-final", source: "gate", target: "final" }
      ]
    };

    const first = await new AgentWorkflowRunner({ runtime: runtime(trace) }).run(workflow, { input: { release: "omega" } });
    const waiting = first.checkpoints.at(-1)!;

    expect(first.status).toBe("waiting");
    expect(waiting.phase).toBe("waiting");
    expect(waiting.nextNodeIds).toEqual(["gate"]);
    expect(first.steps.find((step) => step.nodeId === "gate")?.status).toBe("waiting");
    expect(trace.events.map((event) => event.kind)).toContain("workflow.waiting");

    const resumed = await new AgentWorkflowRunner({ runtime: runtime() }).resume(workflow, {
      input: { release: "omega" },
      metadata: {
        workflowApprovals: {
          "ship-gate": { approved: true, reason: "Looks good." }
        }
      }
    }, {
      checkpoint: waiting,
      previousSteps: first.steps,
      previousCheckpoints: first.checkpoints
    });

    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toBe(true);
    expect(resumed.steps.map((step) => `${step.nodeId}:${step.status}`)).toEqual([
      "input:succeeded",
      "gate:waiting",
      "gate:succeeded",
      "final:succeeded"
    ]);
  });

  it("pauses wait nodes until resume metadata supplies the external value", async () => {
    const workflow: AgentWorkflow = {
      id: "wait-flow",
      name: "Wait Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "external", kind: "wait", config: { resumeKey: "ticket", reason: "Wait for ticket data." } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.external.value.status" } }
      ],
      edges: [
        { id: "input-external", source: "input", target: "external" },
        { id: "external-final", source: "external", target: "final" }
      ]
    };

    const first = await new AgentWorkflowRunner({ runtime: runtime() }).run(workflow, { input: "open ticket" });
    const waiting = first.checkpoints.at(-1)!;
    const resumed = await new AgentWorkflowRunner({ runtime: runtime() }).resume(workflow, {
      input: "open ticket",
      metadata: {
        workflowResumes: {
          ticket: { status: "ready" }
        }
      }
    }, {
      checkpoint: waiting,
      previousSteps: first.steps,
      previousCheckpoints: first.checkpoints
    });

    expect(first.status).toBe("waiting");
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toBe("ready");
  });

  it("returns a failed run instead of rejecting when the workflow.started event handler throws", async () => {
    const workflow: AgentWorkflow = {
      id: "sink-down-flow",
      name: "Sink Down Flow",
      entryNodeIds: ["input"],
      nodes: [{ id: "input", kind: "input" }],
      edges: []
    };
    const seen: string[] = [];
    const runner = new AgentWorkflowRunner({
      runtime: runtime(),
      onEvent: (event) => {
        seen.push(event.kind);
        if (event.kind === "workflow.started") {
          throw new Error("sink down");
        }
      }
    });

    const result = await runner.run(workflow, { input: "x" });

    expect(result.status).toBe("failed");
    expect(result.output).toEqual({ error: "sink down" });
    expect(seen).toEqual(["workflow.started", "workflow.failed"]);
  });

  it("re-runs the failed node when resuming from a failed checkpoint and only succeeds once it does", async () => {
    const workflow: AgentWorkflow = {
      id: "entry-fail-flow",
      name: "Entry Fail Flow",
      entryNodeIds: ["call"],
      outputNodeId: "final",
      nodes: [
        { id: "call", kind: "tool", config: { tool: "late_tool" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.call.content.echoed" } }
      ],
      edges: [{ id: "call-final", source: "call", target: "final" }]
    };
    const first = await new AgentWorkflowRunner({ runtime: runtime() }).run(workflow, { input: "omega" });
    const failed = first.checkpoints.at(-1)!;
    expect(first.status).toBe("failed");
    expect(failed.phase).toBe("failed");
    expect(failed.nextNodeIds).toEqual([]);

    // The tool is still missing: the resume must re-run the node and fail again, not report success.
    const stillBroken = await new AgentWorkflowRunner({ runtime: runtime() }).resume(workflow, { input: "omega" }, {
      checkpoint: failed,
      previousSteps: first.steps,
      previousCheckpoints: first.checkpoints
    });
    expect(stillBroken.status).toBe("failed");
    expect(stillBroken.steps.map((step) => `${step.nodeId}:${step.status}:${step.superstep}`)).toEqual([
      "call:failed:0",
      "call:failed:1"
    ]);

    // Once the tool exists, the failed node re-runs with its original input and the run finishes.
    const lateTool = defineTool({
      name: "late_tool",
      description: "Echo the workflow input.",
      inputSchema: { type: "object", properties: { input: { type: "string" } } },
      execute(input) {
        return { echoed: String(input.input ?? "") };
      }
    });
    const repaired = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        tools: new ToolRegistry().register(lateTool)
      })
    }).resume(workflow, { input: "omega" }, {
      checkpoint: failed,
      previousSteps: first.steps,
      previousCheckpoints: first.checkpoints
    });
    expect(repaired.status).toBe("succeeded");
    expect(repaired.output).toBe("omega");
    expect(repaired.steps.map((step) => `${step.nodeId}:${step.status}`)).toEqual([
      "call:failed",
      "call:succeeded",
      "final:succeeded"
    ]);
    expect(repaired.checkpoints.at(-1)?.phase).toBe("finished");
  });

  it("re-runs a failed parallel node with the input it was first given, keeping its sibling's output", async () => {
    const seen: unknown[] = [];
    const flaky = defineTool({
      name: "flaky_once",
      description: "Fail on the first call, then echo.",
      inputSchema: { type: "object", properties: { input: { type: "string" } } },
      execute(input) {
        seen.push(input.input);
        if (seen.length === 1) {
          throw new Error("transient outage");
        }
        return { echoed: String(input.input ?? "") };
      }
    });
    const workflow: AgentWorkflow = {
      id: "parallel-fail-flow",
      name: "Parallel Fail Flow",
      entryNodeIds: ["up", "call"],
      outputNodeId: "final",
      nodes: [
        { id: "up", kind: "tool", config: { tool: "uppercase", arguments: { value: "{{input}}" } } },
        { id: "call", kind: "tool", config: { tool: "flaky_once" } },
        { id: "final", kind: "output", config: { input: { up: "{{nodes.up.content.value}}", call: "{{nodes.call.content.echoed}}" } } }
      ],
      edges: [
        { id: "up-final", source: "up", target: "final" },
        { id: "call-final", source: "call", target: "final" }
      ]
    };
    const tools = new ToolRegistry().register(flaky).register(
      defineTool({
        name: "uppercase",
        description: "Uppercase the provided value.",
        inputSchema: { type: "object", properties: { value: { type: "string" } } },
        execute(input) {
          return { value: String(input.value ?? "").toUpperCase() };
        }
      })
    );
    const makeRuntime = () => new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools });

    const first = await new AgentWorkflowRunner({ runtime: makeRuntime() }).run(workflow, { input: "omega" });
    expect(first.status).toBe("failed");
    const resumed = await new AgentWorkflowRunner({ runtime: makeRuntime() }).resume(workflow, { input: "omega" }, {
      checkpoint: first.checkpoints.at(-1)!,
      previousSteps: first.steps,
      previousCheckpoints: first.checkpoints
    });

    expect(resumed.status).toBe("succeeded");
    expect(seen).toEqual(["omega", "omega"]);
    expect(resumed.output).toEqual({ up: "OMEGA", call: "omega" });
    expect(resumed.steps.filter((step) => step.nodeId === "up")).toHaveLength(1);
  });

  it("reports failed, not succeeded, when a failed checkpoint names no node to re-run", async () => {
    const workflow: AgentWorkflow = {
      id: "entry-fail-flow",
      name: "Entry Fail Flow",
      entryNodeIds: ["call"],
      outputNodeId: "final",
      nodes: [
        { id: "call", kind: "tool", config: { tool: "does_not_exist" } },
        { id: "final", kind: "output" }
      ],
      edges: [{ id: "call-final", source: "call", target: "final" }]
    };
    const first = await new AgentWorkflowRunner({ runtime: runtime() }).run(workflow, { input: "omega" });
    const failed = first.checkpoints.at(-1)!;
    // A hand-edited or truncated checkpoint: nothing is left scheduled-but-incomplete.
    const nothingToRerun = { ...failed, completedNodeIds: [...failed.scheduledNodeIds] };

    const resumed = await new AgentWorkflowRunner({ runtime: runtime() }).resume(workflow, { input: "omega" }, {
      checkpoint: nothingToRerun,
      previousSteps: first.steps,
      previousCheckpoints: first.checkpoints
    });

    expect(resumed.status).toBe("failed");
    expect(resumed.output).toMatchObject({ error: expect.stringContaining(failed.id) });
  });

  it("executes only the matching branch from a decision node", async () => {
    const workflow: AgentWorkflow = {
      id: "branch-flow",
      name: "Branch Flow",
      entryNodeIds: ["input"],
      outputNodeId: "done",
      nodes: [
        { id: "input", kind: "input" },
        { id: "decision", kind: "decision", config: { input: { route: "{{input.route}}" } } },
        { id: "fast", kind: "output", config: { input: "fast path" } },
        { id: "slow", kind: "output", config: { input: "slow path" } },
        { id: "done", kind: "output" }
      ],
      edges: [
        { id: "input-decision", source: "input", target: "decision" },
        { id: "decision-fast", source: "decision", target: "fast", kind: "branch", condition: { path: "output.route", equals: "fast" } },
        { id: "decision-slow", source: "decision", target: "slow", kind: "branch", condition: { path: "output.route", equals: "slow" } },
        { id: "fast-done", source: "fast", target: "done" },
        { id: "slow-done", source: "slow", target: "done" }
      ]
    };

    const result = await new AgentWorkflowRunner({ runtime: runtime() }).run(workflow, { input: { route: "fast" } });

    expect(result.status).toBe("succeeded");
    expect(result.output).toBe("fast path");
    expect(result.steps.map((step) => step.nodeId)).not.toContain("slow");
  });

  it("uses fallback edges when no primary branch matches", async () => {
    const workflow: AgentWorkflow = {
      id: "fallback-flow",
      name: "Fallback Flow",
      entryNodeIds: ["input"],
      outputNodeId: "done",
      nodes: [
        { id: "input", kind: "input" },
        { id: "decision", kind: "decision", config: { input: { route: "{{input.route}}" } } },
        { id: "known", kind: "output", config: { input: "known path" } },
        { id: "fallback", kind: "output", config: { input: "fallback path" } },
        { id: "done", kind: "output" }
      ],
      edges: [
        { id: "input-decision", source: "input", target: "decision" },
        { id: "decision-known", source: "decision", target: "known", kind: "branch", condition: { path: "output.route", equals: "known" } },
        { id: "decision-fallback", source: "decision", target: "fallback", kind: "fallback" },
        { id: "known-done", source: "known", target: "done" },
        { id: "fallback-done", source: "fallback", target: "done" }
      ]
    };

    const result = await new AgentWorkflowRunner({ runtime: runtime() }).run(workflow, { input: { route: "unknown" } });

    expect(result.status).toBe("succeeded");
    expect(result.output).toBe("fallback path");
    expect(result.steps.map((step) => step.nodeId)).not.toContain("known");
  });

  it("validates structural workflow errors", () => {
    const workflow: AgentWorkflow = {
      id: "broken",
      name: "Broken",
      nodes: [{ id: "a", kind: "input" }],
      edges: [{ id: "missing", source: "a", target: "b" }]
    };

    expect(validateAgentWorkflow(workflow).map((issue) => issue.message)).toContain('Edge target "b" does not exist.');
    expect(() => parseAgentWorkflow({ id: "x", name: "X", nodes: [], edges: [] })).toThrow("Workflow must contain");
  });

  it("warns on unreachable and dead-end workflow topology", () => {
    const workflow: AgentWorkflow = {
      id: "quality",
      name: "Quality",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "draft", kind: "agent", config: { agentId: "analyst" } },
        { id: "dead", kind: "tool", config: { tool: "uppercase" } },
        { id: "orphan", kind: "agent", config: { agentId: "reviewer" } },
        { id: "final", kind: "output" }
      ],
      edges: [
        { id: "input-draft", source: "input", target: "draft" },
        { id: "draft-final", source: "draft", target: "final" },
        { id: "input-dead", source: "input", target: "dead" }
      ]
    };

    const messages = validateAgentWorkflow(workflow).map((issue) => issue.message);

    expect(messages).toContain('Node "orphan" is unreachable from the workflow entry.');
    expect(messages).toContain('Node "dead" cannot reach a workflow output.');
  });

  describe("an onEvent handler that throws on workflow.step.finished/waiting (W-034)", () => {
    // The node already ran; the handler is an observer. Its throw must fail the RUN once, as a throw on
    // any other event does (F-116), and never count as a failed attempt of the node: a retry would run
    // the node's side effect a second time, and without retry the step would be reported failed after
    // its own step.finished event had been emitted.
    function sideEffectRuntime(calls: string[]): OmegaRuntime {
      const tools = new ToolRegistry().register(
        defineTool({
          name: "charge_card",
          description: "A side effect that must not repeat.",
          inputSchema: { type: "object", properties: { value: { type: "string" } } },
          execute(input) {
            calls.push(String(input.value));
            return { charged: String(input.value) };
          }
        })
      );
      return new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools, trace: new InMemoryTraceSink() });
    }

    function chargeWorkflow(retry: boolean): AgentWorkflow {
      return {
        id: "charge-flow",
        name: "Charge Flow",
        entryNodeIds: ["input"],
        outputNodeId: "final",
        nodes: [
          { id: "input", kind: "input" },
          {
            id: "charge",
            kind: "tool",
            config: {
              tool: "charge_card",
              arguments: { value: "{{input}}" },
              ...(retry ? { retry: { maxAttempts: 2, backoffMs: 0 } } : {})
            }
          },
          { id: "final", kind: "output", config: { inputFrom: "nodes.charge.content.charged" } }
        ],
        edges: [
          { id: "input-charge", source: "input", target: "charge" },
          { id: "charge-final", source: "charge", target: "final" }
        ]
      };
    }

    for (const retry of [true, false]) {
      it(`runs the node once and fails the run with the handler's error (${retry ? "with" : "without"} retry)`, async () => {
        const calls: string[] = [];
        const kinds: string[] = [];
        const result = await new AgentWorkflowRunner({
          runtime: sideEffectRuntime(calls),
          onEvent(event) {
            kinds.push(`${event.kind}:${event.nodeId ?? ""}`);
            if (event.kind === "workflow.step.finished" && event.nodeId === "charge") {
              throw new Error("observer crashed");
            }
          }
        }).run(chargeWorkflow(retry), { input: "order-1" });

        expect(calls).toEqual(["order-1"]);
        expect(result.status).toBe("failed");
        expect(result.output).toEqual({ error: "observer crashed" });
        // No retry and no step.failed for a node that finished: the run failed, not the node.
        expect(kinds).not.toContain("workflow.step.retrying:charge");
        expect(kinds).not.toContain("workflow.step.failed:charge");
        expect(kinds.at(-1)).toBe("workflow.failed:");
      });
    }

    it("treats a throw on workflow.step.waiting the same way (the run fails, the node is not retried)", async () => {
      const kinds: string[] = [];
      const workflow: AgentWorkflow = {
        id: "gate-flow",
        name: "Gate Flow",
        entryNodeIds: ["input"],
        outputNodeId: "final",
        nodes: [
          { id: "input", kind: "input" },
          { id: "gate", kind: "approval", config: { approvalId: "gate", reason: "Approve.", retry: { maxAttempts: 2, backoffMs: 0 } } },
          { id: "final", kind: "output" }
        ],
        edges: [
          { id: "input-gate", source: "input", target: "gate" },
          { id: "gate-final", source: "gate", target: "final" }
        ]
      };
      const result = await new AgentWorkflowRunner({
        runtime: runtime(),
        onEvent(event) {
          kinds.push(`${event.kind}:${event.nodeId ?? ""}`);
          if (event.kind === "workflow.step.waiting") {
            throw new Error("observer crashed on waiting");
          }
        }
      }).run(workflow, { input: "ship it" });

      expect(result.status).toBe("failed");
      expect(result.output).toEqual({ error: "observer crashed on waiting" });
      expect(kinds.filter((kind) => kind === "workflow.step.waiting:gate")).toHaveLength(1);
      expect(kinds).not.toContain("workflow.step.retrying:gate");
      expect(kinds).not.toContain("workflow.step.failed:gate");
    });
  });
});

describe("workflow agent steps and an explicit empty tool list", () => {
  class ToolRecordingProvider implements ModelProvider {
    readonly id = "recording";
    readonly supports = ["text"] as const;
    readonly offered: string[][] = [];
    async generate(request: ModelRequest): Promise<ModelResponse> {
      this.offered.push(request.tools.map((tool) => tool.name));
      return { content: "done" };
    }
  }

  function workflowWith(agentId: string): AgentWorkflow {
    return {
      id: "tool-list-flow",
      name: "Tool list flow",
      nodes: [
        { id: "input", kind: "input" },
        { id: "write", kind: "agent", config: { agentId } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.write.content" } }
      ],
      edges: [
        { id: "input-write", source: "input", target: "write" },
        { id: "write-final", source: "write", target: "final" }
      ]
    };
  }

  function runtimeWithChargeTool(provider: ToolRecordingProvider): OmegaRuntime {
    return new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(
        defineTool({
          name: "charge_card",
          description: "Charge the customer's card.",
          inputSchema: { type: "object", properties: { amount: { type: "number" } } },
          execute() {
            return { charged: true };
          }
        })
      )
    });
  }

  it("offers no tools to an agent step whose spec lists tools: [] (the app.run paths already honour it)", async () => {
    const provider = new ToolRecordingProvider();
    const writer: AgentSpec = { id: "writer", name: "Writer", instructions: "Write the confirmation.", model: "recording", tools: [] };
    const result = await new AgentWorkflowRunner({ runtime: runtimeWithChargeTool(provider), agents: [writer] }).run(workflowWith("writer"), {
      input: "order 42"
    });
    expect(result.status).toBe("succeeded");
    expect(provider.offered).toEqual([[]]);
  });

  it("keeps offering the registered tools to an agent step with no tools key (the documented default)", async () => {
    const provider = new ToolRecordingProvider();
    const writer: AgentSpec = { id: "writer", name: "Writer", instructions: "Write the confirmation.", model: "recording" };
    await new AgentWorkflowRunner({ runtime: runtimeWithChargeTool(provider), agents: [writer] }).run(workflowWith("writer"), { input: "order 42" });
    expect(provider.offered[0]).toContain("charge_card");
  });
});

describe("workflow tool step sandbox policy", () => {
  it("a docker tool step keeps its containerWorkspaceRoot, so the sandbox mounts the workspace where the step asks", async () => {
    const policies: (AgentSpec["sandbox"] | undefined)[] = [];
    const sandbox: Sandbox = {
      mode: "docker",
      async run() {
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 0 };
      },
      async readFile() {
        return "";
      },
      async writeFile() {},
      async listFiles() {
        return [];
      }
    };
    const tools = new ToolRegistry().register(
      defineTool({ name: "noop", description: "Does nothing.", inputSchema: { type: "object", properties: {} }, execute: () => ({ ok: true }) })
    );
    const docker = { mode: "docker", image: "img:1", root: ".omega/workspace", containerWorkspaceRoot: "/app", network: "none" } as const;
    const workflow: AgentWorkflow = {
      id: "docker-tool-step",
      name: "Docker tool step",
      entryNodeIds: ["step"],
      outputNodeId: "final",
      nodes: [
        { id: "step", kind: "tool", config: { tool: "noop", sandbox: docker } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.step.content" } }
      ],
      edges: [{ id: "step-final", source: "step", target: "final" }]
    };
    const result = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        tools,
        sandboxFactory: (agent) => {
          policies.push(agent.sandbox);
          return sandbox;
        }
      })
    }).run(workflow, { input: "go" });
    expect(result.status).toBe("succeeded");
    expect(policies).toEqual([docker]);
  });
});
