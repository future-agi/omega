// A command replaces ordinary condition routing, so it must not carry a step around an approval that the step's
// own output leads to. Deterministic tools and a spied runtime only: no provider and no network.
import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { AgentSpec, JsonObject, JsonValue, RunOutput, ToolResult } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowEdge, type AgentWorkflowNode } from "./workflow.js";

const refusal = "Workflow command cannot route around an approval step.";
const names = ["payReviewed", "payDirect", "pay", "prepare", "billing", "support", "done"];

/** Real tool steps: `route` returns `routerOutput`; every other tool records its own name in `ran`. */
function fixture(routerOutput: JsonValue, workflow: Pick<AgentWorkflow, "nodes" | "edges">) {
  const ran: string[] = [];
  const tools = new ToolRegistry().register(defineTool({
    name: "route", returnsCommand: true,
    description: "Return a deterministic routing result.",
    inputSchema: { type: "object" },
    execute() { ran.push("router"); return routerOutput; }
  }));
  for (const name of names) {
    tools.register(defineTool({
      name,
      description: "Record that the step ran.",
      inputSchema: { type: "object" },
      execute() { ran.push(name); return { served: name }; }
    }));
  }
  const runtime = new OmegaRuntime({ tools });
  const graph: AgentWorkflow = {
    id: "command-approval", name: "Command approval", entryNodeIds: ["router"],
    nodes: workflow.nodes, edges: workflow.edges
  };
  return { ran, graph, runner: new AgentWorkflowRunner({ runtime }) };
}

const toolNode = (id: string): AgentWorkflowNode => ({ id, kind: "tool", config: { tool: id, arguments: {} } });
const edge = (source: string, target: string, extra: Partial<AgentWorkflowEdge> = {}): AgentWorkflowEdge =>
  ({ id: `${source}-${target}`, source, target, ...extra });
const never = { path: "output.never", equals: true };

/** The decision-step graph: a high value must be approved before payment; a low value pays directly. */
function whyGraph(): Pick<AgentWorkflow, "nodes" | "edges"> {
  return {
    nodes: [
      { id: "router", kind: "decision" }, { id: "approve", kind: "approval" },
      toolNode("payReviewed"), toolNode("payDirect")
    ],
    edges: [
      edge("router", "approve", { condition: { path: "output.highValue", equals: true } }),
      edge("router", "payDirect", { condition: { path: "output.highValue", equals: false } }),
      edge("approve", "payReviewed")
    ]
  };
}

/** A router decision step: its run input is its output. */
async function runWhy(input: JsonObject, graph: Pick<AgentWorkflow, "nodes" | "edges"> = whyGraph()) {
  const made = fixture({}, graph);
  const run = await made.runner.run(made.graph, { input });
  return { ...made, run };
}

function expectRefused(run: { readonly status: string; readonly output?: unknown }, ran: readonly string[], expected: readonly string[] = []): void {
  expect(run.status).toBe("failed");
  expect(run.output).toEqual({ error: refusal });
  expect(ran).toEqual(expected);
}

describe("a workflow command cannot route around an approval step (deterministic, no provider)", () => {
  it("a decision step's command cannot take an unmatched branch around the approval its input matched", async () => {
    const direct = await runWhy({ highValue: true, omegaCommand: { goto: "payDirect" } });
    expectRefused(direct.run, direct.ran);
    expect(direct.run.steps.map((step) => step.nodeId)).toEqual(["router"]);

    // The command's own update is caller-controlled: it must not change which branches the step matched.
    const hostile = await runWhy({ highValue: true, omegaCommand: { goto: "payDirect", update: { highValue: false } } });
    expectRefused(hostile.run, hostile.ran);

    // The input matched no approval branch, so there is nothing to keep: a command may still pick the approval.
    const picked = await runWhy({ highValue: false, omegaCommand: { goto: "approve" } });
    expect(picked.run.status).toBe("waiting");
    expect(picked.ran).toEqual([]);
  });

  it("a tool step's command cannot take an unmatched branch around a matched approval branch", async () => {
    const graph = whyGraph();
    const toolGraph = {
      nodes: [{ id: "router", kind: "tool", config: { tool: "route", arguments: {} } } satisfies AgentWorkflowNode, ...graph.nodes.slice(1)],
      edges: [
        edge("router", "approve", { condition: { path: "output.content.highValue", equals: true } }),
        edge("router", "payDirect", { condition: { path: "output.content.highValue", equals: false } }),
        edge("approve", "payReviewed")
      ]
    };
    const { ran, graph: workflow, runner } = fixture({ highValue: true, omegaCommand: { goto: "payDirect" } }, toolGraph);
    const run = await runner.run(workflow, { input: "pay" });
    expectRefused(run, ran, ["router"]);
    expect(run.steps.map((step) => step.nodeId)).toEqual(["router"]);
  });

  it("an agent step's tool command cannot take an unmatched branch around a matched approval branch", async () => {
    const runtime = new OmegaRuntime();
  // The mocked run reports results of a local `route` tool, which declares that it returns a Command.
  runtime.tools.register(defineTool({ name: "route", description: "Route the step.", inputSchema: { type: "object" }, returnsCommand: true, execute: () => ({}) }));
    const ran: string[] = [];
    const result: ToolResult = { id: "call_1", name: "route", ok: true, content: { command: { goto: "payDirect" } } };
    vi.spyOn(runtime, "run").mockImplementation(async (spec: AgentSpec) => {
      ran.push(spec.id);
      return {
        id: `run-${spec.id}-${ran.length}`, agentId: spec.id, sessionId: "fixture-session", traceId: `trace-${spec.id}`,
        content: `${spec.id} answered`, messages: [], toolResults: spec.id === "router" ? [result] : [],
        learningItems: [], memoriesWritten: []
      } as RunOutput;
    });
    const agents: AgentSpec[] = ["router", "payDirect", "payReviewed"].map((id) => ({ id, name: id, instructions: "Answer.", model: "fixture", tools: [], memory: false }));
    const workflow: AgentWorkflow = {
      id: "agent-command-approval", name: "Agent command approval", entryNodeIds: ["router"],
      nodes: [
        { id: "router", kind: "agent", config: { agentId: "router" } }, { id: "approve", kind: "approval" },
        { id: "payDirect", kind: "agent", config: { agentId: "payDirect" } }, { id: "payReviewed", kind: "agent", config: { agentId: "payReviewed" } }
      ],
      edges: [edge("router", "approve"), edge("router", "payDirect", { condition: never }), edge("approve", "payReviewed")]
    };
    const run = await new AgentWorkflowRunner({ runtime, agents }).run(workflow, { input: "pay" });
    expectRefused(run, ran, ["router"]);
    expect(run.steps.find((step) => step.nodeId === "router")?.error).toBe(refusal);
  });

  it("a goto that keeps the approval branch still cannot add an unmatched branch", async () => {
    const { run, ran } = await runWhy({ highValue: true, omegaCommand: { goto: ["approve", "payDirect"] } });
    expectRefused(run, ran);
    expect(run.steps.map((step) => step.nodeId)).toEqual(["router"]);
  });

  it("a send to a node outside the matched branches is refused when one leads to an approval", async () => {
    const { run, ran } = await runWhy({ highValue: true, omegaCommand: { goto: "approve", send: [{ node: "payDirect", input: { amount: 5000 } }] } });
    expectRefused(run, ran);
    expect(run.steps.map((step) => step.nodeId)).toEqual(["router"]);
  });

  it("a join cannot run its gated step through the sibling branch that skips the approval", async () => {
    const graph = {
      nodes: [{ id: "router", kind: "decision" } satisfies AgentWorkflowNode, { id: "approve", kind: "approval" } satisfies AgentWorkflowNode, toolNode("prepare"), toolNode("pay")],
      edges: [edge("router", "approve"), edge("approve", "pay"), edge("prepare", "pay"), edge("router", "prepare", { condition: never })]
    };
    const { run, ran } = await runWhy({ omegaCommand: { goto: "prepare" } }, graph);
    expectRefused(run, ran);
    expect(run.steps.some((step) => step.nodeId === "pay" || step.nodeId === "prepare")).toBe(false);
  });

  it("a PARENT command cannot route the enclosing step around its approval branch", async () => {
    const ran: string[] = [];
    const tools = new ToolRegistry().register(defineTool({ returnsCommand: true,
      name: "escalate", description: "Return a parent command.", inputSchema: { type: "object" },
      execute() { ran.push("escalate"); return { omegaCommand: { graph: "PARENT", goto: "payDirect" } }; }
    }));
    for (const name of ["payReviewed", "payDirect"]) {
      tools.register(defineTool({ name, description: "Record that the step ran.", inputSchema: { type: "object" }, execute() { ran.push(name); return { served: name }; } }));
    }
    const child: AgentWorkflow = {
      id: "triage", name: "Triage", entryNodeIds: ["escalate"],
      nodes: [toolNode("escalate")], edges: []
    };
    const parent: AgentWorkflow = {
      id: "desk", name: "Desk", entryNodeIds: ["sub"],
      nodes: [
        { id: "sub", kind: "workflow", config: { workflow: child as unknown as JsonValue } }, { id: "approve", kind: "approval" },
        toolNode("payReviewed"), toolNode("payDirect")
      ],
      edges: [edge("sub", "approve"), edge("approve", "payReviewed"), edge("sub", "payDirect", { condition: never })]
    };
    const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).run(parent, { input: "x" });
    expectRefused(run, ran, ["escalate"]);
    expect(run.steps.some((step) => step.nodeId === "payDirect")).toBe(false);
  });

  it("in a graph that ends in one approval, a command may pick any branch that reaches it but not one that skips it", async () => {
    const graph = {
      nodes: [
        { id: "router", kind: "decision" } satisfies AgentWorkflowNode, toolNode("billing"), toolNode("support"),
        { id: "approve", kind: "approval" } satisfies AgentWorkflowNode, { id: "done", kind: "output" } satisfies AgentWorkflowNode, toolNode("payDirect")
      ],
      edges: [
        edge("router", "billing", { condition: { path: "output.route", equals: "billing" } }),
        edge("router", "support", { kind: "fallback" }),
        edge("billing", "approve"), edge("support", "approve"), edge("approve", "done"),
        edge("router", "payDirect", { condition: never })
      ]
    };
    const allowed = await runWhy({ route: "billing", omegaCommand: { goto: "support" } }, graph);
    expect(allowed.run.status).toBe("waiting");
    expect(allowed.ran).toEqual(["support"]);
    expect(allowed.run.steps.some((step) => step.nodeId === "billing")).toBe(false);

    const skipped = await runWhy({ route: "billing", omegaCommand: { goto: "payDirect" } }, graph);
    expectRefused(skipped.run, skipped.ran);
  });

  it("a command cannot take an unmatched branch around a workflow step whose child holds the approval", async () => {
    const review: AgentWorkflow = {
      id: "review", name: "Review", entryNodeIds: ["gate"],
      nodes: [{ id: "gate", kind: "approval" }], edges: []
    };
    const graph = {
      nodes: [
        { id: "router", kind: "decision" } satisfies AgentWorkflowNode,
        { id: "sub", kind: "workflow", config: { workflow: review as unknown as JsonValue } } satisfies AgentWorkflowNode,
        toolNode("payReviewed"), toolNode("payDirect")
      ],
      edges: [
        edge("router", "sub", { condition: { path: "output.highValue", equals: true } }),
        edge("router", "payDirect", { condition: { path: "output.highValue", equals: false } }),
        edge("sub", "payReviewed")
      ]
    };
    const { run, ran } = await runWhy({ highValue: true, omegaCommand: { goto: "payDirect" } }, graph);
    expectRefused(run, ran);
    expect(run.steps.map((step) => step.nodeId)).toEqual(["router"]);
  });

  it("a branch whose condition throws counts as not matched when guarding a command", async () => {
    // JSON.stringify cannot serialize a bigint, so evaluating this condition throws; the approval branch still matched.
    const throwing = { path: "output.never", equals: 1n as unknown as JsonValue };
    const graph = whyGraph();
    const edges = [graph.edges[0]!, edge("router", "payDirect", { condition: throwing }), graph.edges[2]!];
    const { run, ran } = await runWhy({ highValue: true, omegaCommand: { goto: "payDirect" } }, { nodes: graph.nodes, edges });
    expectRefused(run, ran);
  });
});
