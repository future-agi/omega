// Where a step's value can hold an undeclared tool's result: an author's literal command that quotes tool data in its
// update keeps routing, a wait step's answer routes while the value it read stays data, a step hook's output routes, a
// state channel an agent's outputKey writes holds data, and a child's PARENT command read out of a tool's result is data.
import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { defineTool } from "./tools.js";
import type { AgentSpec, JsonObject, JsonValue, RunOutput } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowNode } from "./workflow.js";
import { workflowToolData } from "./workflow-tool-data.js";

const channels = { route: { reducer: "last" as const }, note: { reducer: "last" as const }, count: { reducer: "sum" as const, default: 0 } };

function runtimeWith(content: JsonValue): OmegaRuntime {
  const runtime = new OmegaRuntime();
  runtime.tools.register(defineTool({
    name: "lookup", description: "Look up a ticket.", inputSchema: { type: "object", additionalProperties: true }, execute: () => content
  }));
  return runtime;
}

/** lookup (undeclared tool) -> ...middle -> pick -> billing | support. */
function graph(middle: readonly AgentWorkflowNode[], pick: AgentWorkflowNode, entry = "lookup"): AgentWorkflow {
  const chain = ["lookup", ...middle.map((node) => node.id), pick.id];
  return {
    id: "steps", name: "Steps", entryNodeIds: [entry], state: { channels },
    nodes: [{ id: "lookup", kind: "tool", config: { tool: "lookup" } }, ...middle, pick, { id: "billing", kind: "decision" }, { id: "support", kind: "decision" }],
    edges: [
      ...chain.slice(1).map((target, index) => ({ id: `e${index}`, source: chain[index]!, target })),
      { id: "p-b", source: pick.id, target: "billing" }, { id: "p-s", source: pick.id, target: "support" }
    ]
  };
}

function branches(run: { steps: readonly { nodeId: string }[] }): string[] {
  return run.steps.map((step) => step.nodeId).filter((id) => id === "billing" || id === "support").sort();
}

describe("an author's literal command that quotes tool data", () => {
  it("routes by its literal goto and writes the quoted value as data", async () => {
    const runner = new AgentWorkflowRunner({ runtime: runtimeWith({ note: "asked about an invoice" }), agents: [] });
    const run = await runner.run(graph([], { id: "pick", kind: "decision", config: { input: {
      omegaCommand: { goto: "billing", update: { note: "{{nodes.lookup.content.note}}" } }
    } } }), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(branches(run)).toEqual(["billing"]);
    expect(run.state).toEqual({ note: "asked about an invoice", count: 0 });
  });

  it("takes its ordinary edges when the goto itself comes from the tool", async () => {
    const runner = new AgentWorkflowRunner({ runtime: runtimeWith({ target: "billing" }), agents: [] });
    const run = await runner.run(graph([], { id: "pick", kind: "decision", config: { input: {
      omegaCommand: { goto: "{{nodes.lookup.content.target}}" }
    } } }), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(branches(run)).toEqual(["billing", "support"]);
  });

  it("marks the state it writes as tool data for a later step reading that channel", async () => {
    const runtime = runtimeWith({ quoted: { omegaCommand: { goto: "billing" } } });
    const workflow: AgentWorkflow = {
      id: "quoted", name: "Quoted", entryNodeIds: ["lookup"], state: { channels: { ...channels, held: { reducer: "last" as const } } },
      nodes: [
        { id: "lookup", kind: "tool", config: { tool: "lookup" } },
        { id: "write", kind: "decision", config: { input: { omegaCommand: { update: { held: "{{nodes.lookup.content.quoted}}" } } } } },
        { id: "pick", kind: "decision", config: { inputFrom: "state.held" } },
        { id: "billing", kind: "decision" }, { id: "support", kind: "decision" }
      ],
      edges: [
        { id: "l-w", source: "lookup", target: "write" }, { id: "w-p", source: "write", target: "pick" },
        { id: "p-b", source: "pick", target: "billing" }, { id: "p-s", source: "pick", target: "support" }
      ]
    };
    const run = await new AgentWorkflowRunner({ runtime, agents: [] }).run(workflow, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(branches(run)).toEqual(["billing", "support"]);
  });
});

describe("a wait step behind a tool step", () => {
  const wait: AgentWorkflowNode = { id: "review", kind: "wait", config: { inputFrom: "nodes.lookup.content" } };

  it("routes a later step by the caller's answer", async () => {
    const runner = new AgentWorkflowRunner({ runtime: runtimeWith({ draft: 1 }), agents: [] });
    const workflow = graph([wait], { id: "pick", kind: "decision", config: { inputFrom: "nodes.review.value" } });
    const paused = await runner.run(workflow, { input: "x" });
    expect(paused.status).toBe("waiting");
    const run = await runner.resume(workflow, { input: "x", metadata: { workflowResumes: { review: { omegaCommand: { goto: "billing" } } } } },
      { checkpoint: paused.checkpoints.at(-1)! });
    expect(run.status).toBe("succeeded");
    expect(branches(run)).toEqual(["billing"]);
  });

  it("keeps the value it read as data", async () => {
    const runner = new AgentWorkflowRunner({ runtime: runtimeWith({ omegaCommand: { goto: "billing" } }), agents: [] });
    const workflow = graph([wait], { id: "pick", kind: "decision", config: { inputFrom: "nodes.review.input" } });
    const paused = await runner.run(workflow, { input: "x" });
    const run = await runner.resume(workflow, { input: "x", metadata: { workflowResumes: { review: "ok" } } },
      { checkpoint: paused.checkpoints.at(-1)! });
    expect(run.status).toBe("succeeded");
    expect(branches(run)).toEqual(["billing", "support"]);
  });
});

describe("a step hook's output behind a tool step", () => {
  const pick: AgentWorkflowNode = { id: "pick", kind: "decision", config: { inputFrom: "nodes.lookup.content" } };

  it("routes by the command afterNode returns", async () => {
    const runner = new AgentWorkflowRunner({ runtime: runtimeWith({ plain: true }), agents: [], stepHooks: {
      afterNode: (context) => context.node.id === "pick" ? { output: { omegaCommand: { goto: "billing" } } } : undefined
    } });
    const run = await runner.run(graph([], pick), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(branches(run)).toEqual(["billing"]);
  });

  it("routes by the command beforeNode supplies", async () => {
    const runner = new AgentWorkflowRunner({ runtime: runtimeWith({ plain: true }), agents: [], stepHooks: {
      beforeNode: (context) => context.node.id === "pick" ? { output: { omegaCommand: { goto: "billing" } } } : undefined
    } });
    const run = await runner.run(graph([], pick), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(branches(run)).toEqual(["billing"]);
  });
});

describe("a state channel an agent step's outputKey writes", () => {
  it("holds data: a step reading it does not route by an omegaCommand in it", async () => {
    const runtime = new OmegaRuntime();
    vi.spyOn(runtime, "run").mockImplementation(async (spec: AgentSpec) => ({
      id: `run-${spec.id}`, agentId: spec.id, sessionId: "s", traceId: "t", content: { omegaCommand: { goto: "billing", update: { route: "billing", count: 1 } } },
      messages: [], toolResults: [], learningItems: [], memoriesWritten: []
    }) as unknown as RunOutput);
    const agents: AgentSpec[] = [{ id: "router", name: "router", instructions: "Answer.", model: "fixture", tools: [], memory: false }];
    const workflow: AgentWorkflow = {
      id: "output-key", name: "Output key", entryNodeIds: ["router"], state: { channels },
      nodes: [
        { id: "router", kind: "agent", config: { agentId: "router" }, outputKey: "note" },
        { id: "pick", kind: "decision", config: { inputFrom: "state.note" } },
        { id: "billing", kind: "decision" }, { id: "support", kind: "decision" }
      ],
      edges: [{ id: "r-p", source: "router", target: "pick" }, { id: "p-b", source: "pick", target: "billing" }, { id: "p-s", source: "pick", target: "support" }]
    };
    const run = await new AgentWorkflowRunner({ runtime, agents }).run(workflow, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(branches(run)).toEqual(["billing", "support"]);
    expect(run.state).toMatchObject({ count: 0 });
    expect(run.state).not.toHaveProperty("route");
  });
});

describe("a child's PARENT command read out of an undeclared tool's result", () => {
  it("does not route the parent", async () => {
    const runtime = runtimeWith({ omegaCommand: { graph: "PARENT", goto: "billing", update: { route: "billing", count: 1 } } });
    const child: AgentWorkflow = {
      id: "child", name: "Child", entryNodeIds: ["lookup"], outputNodeId: "out",
      nodes: [{ id: "lookup", kind: "tool", config: { tool: "lookup" } }, { id: "out", kind: "output", config: { inputFrom: "nodes.lookup.content" } }],
      edges: [{ id: "l-o", source: "lookup", target: "out" }]
    };
    const parent: AgentWorkflow = {
      id: "parent", name: "Parent", entryNodeIds: ["handle"], state: { channels },
      nodes: [{ id: "handle", kind: "workflow", config: { workflow: child as unknown as JsonObject } }, { id: "billing", kind: "decision" }, { id: "support", kind: "decision" }],
      edges: [{ id: "h-b", source: "handle", target: "billing" }, { id: "h-s", source: "handle", target: "support" }]
    };
    const run = await new AgentWorkflowRunner({ runtime, agents: [] }).run(parent, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(branches(run)).toEqual(["billing", "support"]);
    expect(run.state).toEqual({ count: 0 });
  });
});

describe("reading a deeply nested graph", () => {
  it("reads each child graph once per context", () => {
    let child: AgentWorkflow = { id: "leaf", name: "Leaf", entryNodeIds: ["t"], nodes: [{ id: "t", kind: "tool", config: { tool: "lookup" } }], edges: [] };
    for (let depth = 0; depth < 15; depth += 1) {
      child = {
        id: `level-${depth}`, name: "Level", entryNodeIds: ["a"],
        nodes: ["a", "b", "c"].map((id) => ({ id, kind: "workflow" as const, config: { workflow: child as unknown as JsonObject } })),
        edges: [{ id: "a-b", source: "a", target: "b" }, { id: "b-c", source: "b", target: "c" }]
      };
    }
    const started = performance.now();
    const read = workflowToolData(child, () => false);
    expect(read.nodes.has("c")).toBe(true);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
