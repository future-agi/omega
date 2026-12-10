import { afterEach, describe, expect, it, vi } from "vitest";
import { createOmega } from "./framework.js";
import { functionModel } from "./testing.js";
import { defineTool } from "./tools.js";
import type { AgentSpec, JsonObject } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowEdge, type AgentWorkflowNode } from "./workflow.js";

afterEach(() => vi.restoreAllMocks());

function agent(id: string, targets: string[] = []): AgentSpec {
  return { id, name: id, model: "approval-fixture", instructions: "Answer ok.", tools: [],
    handoffPolicies: targets.map((toAgentId) => ({ toAgentId, requireApproval: true })) };
}
function node(id: string): AgentWorkflowNode {
  return { id, kind: "agent", config: { agentId: id } };
}
function fixture(agents: AgentSpec[]) {
  const app = createOmega({ agents, providers: [functionModel({ id: "approval-fixture", respond: () => "ok" })] });
  const runner = new AgentWorkflowRunner({ runtime: app.runtime, agents });
  return { app, runner, calls: vi.spyOn(app.runtime, "run") };
}

type GateCount = { node: string; incoming: number; matched: number; edges: number; sourceScans: number; sourceGets: number };
/** Scope counters to the synchronous gate only, excluding validation, scheduling and policy identity scans.
 * The wrapper observes the actual executed graph (including Send replacements). No production test hook.
 * Extra arguments are optional here so the identical test runs against the pre-index implementation.
 */
function countGate(runner: AgentWorkflowRunner) {
  const counts: GateCount[] = [];
  const target = runner as unknown as { handoffApprovalGate: (...args: unknown[]) => unknown };
  const gate = target.handoffApprovalGate;
  vi.spyOn(target, "handoffApprovalGate").mockImplementation((...args) => {
    const workflow = args[0] as AgentWorkflow;
    const current = args[1] as AgentWorkflowNode;
    const state = args[4] as { matchedEdges: Set<string> };
    const incoming = workflow.edges.filter((edge) => edge.target === current.id);
    const count: GateCount = { node: current.id, incoming: incoming.length,
      matched: incoming.filter((edge) => state.matchedEdges.has(edge.id)).length,
      edges: 0, sourceScans: 0, sourceGets: 0 };
    counts.push(count);
    const edgeArrays = new Set([workflow.edges, ...(args[5] === undefined ? [] : [args[5] as AgentWorkflowEdge[]])]);
    const edgeSpies = [...edgeArrays].map((edges) => {
      const iterator = edges[Symbol.iterator];
      return vi.spyOn(edges, Symbol.iterator).mockImplementation(function* () {
        for (const edge of { [Symbol.iterator]: () => iterator.call(edges) }) {
          count.edges += 1;
          yield edge;
        }
      });
    });
    const find = workflow.nodes.find;
    const findSpy = vi.spyOn(workflow.nodes, "find").mockImplementation((predicate, thisArg) => find.call(workflow.nodes, (candidate, index, array) => {
      count.sourceScans += 1;
      return predicate.call(thisArg, candidate, index, array);
    }));
    const nodes = args[6] as Map<string, AgentWorkflowNode> | undefined;
    const get = nodes?.get;
    const getSpy = nodes === undefined ? undefined : vi.spyOn(nodes, "get").mockImplementation((id) => {
      count.sourceGets += 1;
      return get!.call(nodes, id);
    });
    try { return gate.apply(runner, args); }
    finally { for (const spy of edgeSpies) spy.mockRestore(); findSpy.mockRestore(); getSpy?.mockRestore(); }
  });
  return counts;
}

function assertIndexed(counts: GateCount[]) {
  expect(counts.length).toBeGreaterThan(0);
  for (const count of counts) {
    expect(count.edges, `${count.node}: gate edge visits`).toBeLessThanOrEqual(count.incoming);
    expect(count.sourceScans, `${count.node}: linear source candidates`).toBe(0);
    expect(count.sourceGets, `${count.node}: indexed source lookups`).toBe(count.matched);
  }
}

function graph(shape: "chain" | "fanout" | "join", size: number) {
  const ids = Array.from({ length: size }, (_, i) => `a${i}`);
  const edges: AgentWorkflowEdge[] = shape === "chain"
    ? ids.slice(1).map((target, i) => ({ id: `${ids[i]}-${target}`, source: ids[i]!, target }))
    : shape === "fanout"
      ? ids.slice(1).map((target) => ({ id: `a0-${target}`, source: "a0", target }))
      : ids.slice(0, -1).reverse().map((source) => ({ id: `${source}-${ids.at(-1)}`, source, target: ids.at(-1)! }));
  const agents = ids.map((id) => agent(id, edges.filter((edge) => edge.source === id).map((edge) => edge.target)));
  const workflow: AgentWorkflow = { id: `approval-${shape}`, name: "Approval indexes", nodes: ids.map(node), edges };
  const workflowApprovals = Object.fromEntries(edges.map((edge) => [`handoff:${edge.id}`, true]));
  return { agents, workflow, input: { input: "go", metadata: { workflowApprovals } } };
}

describe("handoff approval indexes (deterministic function provider)", () => {
  for (const shape of ["chain", "fanout", "join"] as const) {
    it.each([8, 32])(`${shape} with %i agents visits only incoming edges and uses indexed source lookups`, async (size) => {
      const { agents, workflow, input } = graph(shape, size);
      const { runner, calls } = fixture(agents);
      const counts = countGate(runner);
      const result = await runner.run(workflow, input);
      expect(result.status).toBe("succeeded");
      expect(calls).toHaveBeenCalledTimes(size);
      expect(result.steps.map((step) => step.nodeId)).toEqual(workflow.nodes.map((item) => item.id));
      expect(result.steps.map((step) => (step.output as JsonObject).content)).toEqual(Array(size).fill("ok"));
      console.info("approval gate counts", JSON.stringify({ shape, size, counts }));
      assertIndexed(counts);
    });
  }

  it("keeps declaration-order pending approvals, denial and successive approved resumes", async () => {
    // Node order is a0,a1,a2,a3; incoming declaration order is deliberately a2,a1,a0.
    const { agents, workflow } = graph("join", 4);
    const { runner, calls } = fixture(agents);
    const parked = await runner.run(workflow, { input: "go" });
    expect(parked.status).toBe("waiting");
    expect(calls).toHaveBeenCalledTimes(3);
    expect(parked.steps.at(-1)).toMatchObject({ nodeId: "a3", status: "waiting", waiting: {
      kind: "approval", approvalId: "handoff:a2-a3", reason: "Handoff from a2 to a3 requires approval (handoffPolicies requireApproval)."
    } });
    const checkpoint = parked.checkpoints.at(-1)!;
    expect(checkpoint).toMatchObject({ phase: "waiting", completedNodeIds: ["a0", "a1", "a2"],
      nextNodeIds: ["a3"], matchedEdgeIds: ["a0-a3", "a1-a3", "a2-a3"] });
    const denied = await runner.resume(workflow, { input: "go", metadata: { workflowApprovals: {
      "handoff:a2-a3": { approved: false, reason: "Denied" }
    } } }, { checkpoint });
    expect(denied.status).toBe("failed");
    expect(denied.steps.at(-1)).toMatchObject({ nodeId: "a3", status: "failed", error: "Handoff handoff:a2-a3 was rejected: Denied" });
    expect(calls).toHaveBeenCalledTimes(3);
    const decisions: JsonObject = {};
    let latest = checkpoint;
    for (const [index, source] of ["a2", "a1", "a0"].entries()) {
      decisions[`handoff:${source}-a3`] = true;
      const resumed = await runner.resume(workflow, { input: "go", metadata: { workflowApprovals: { ...decisions } } }, { checkpoint: latest });
      expect(resumed.status).toBe(index === 2 ? "succeeded" : "waiting");
      if (index < 2) expect(resumed.steps.at(-1)?.waiting?.approvalId).toBe(`handoff:${["a1", "a0"][index]}-a3`);
      latest = resumed.checkpoints.at(-1)!;
    }
    expect(calls).toHaveBeenCalledTimes(4);
    expect(latest.matchedEdgeIds).toEqual(checkpoint.matchedEdgeIds);
  });

  it("ignores an unmatched incoming approval even if its decision is denied", async () => {
    const { agents, workflow } = graph("join", 3);
    const branched = { ...workflow, edges: workflow.edges.map((edge) => edge.source === "a1"
      ? { ...edge, condition: { path: "output.content", equals: "never" } } : edge) };
    const { runner } = fixture(agents);
    const counts = countGate(runner);
    const result = await runner.run(branched, { input: "go", metadata: { workflowApprovals: {
      "handoff:a1-a2": false, "handoff:a0-a2": true
    } } });
    expect(result.status).toBe("succeeded");
    expect(result.checkpoints.at(-1)?.matchedEdgeIds).toEqual(["a0-a2"]);
    // Behavior assertion runs in RED too; count budgets are covered by the six named count tests.
    expect(counts.find((count) => count.node === "a2")?.matched).toBe(1);
  });

  it("reads the current policy on each run rather than caching a no-approval result", async () => {
    const source = agent("source", ["target"]);
    const policy = source.handoffPolicies![0]!;
    const { runner, calls } = fixture([source, agent("target")]);
    const workflow: AgentWorkflow = { id: "current-policy", name: "Current policy", nodes: [node("source"), node("target")],
      edges: [{ id: "route", source: "source", target: "target" }] };
    Object.defineProperty(policy, "requireApproval", { value: false, configurable: true });
    expect((await runner.run(workflow, { input: "go" })).status).toBe("succeeded");
    Object.defineProperty(policy, "requireApproval", { value: true, configurable: true });
    const parked = await runner.run(workflow, { input: "go" });
    expect(parked.status).toBe("waiting");
    expect(parked.steps.at(-1)?.waiting?.approvalId).toBe("handoff:route");
    expect(calls).toHaveBeenCalledTimes(3);
  });

  it("gates Send-expanded predecessor edges in order and resolves instance sources after resume", async () => {
    const { runner, app, calls } = fixture([agent("sender", ["reviewer"]), agent("reviewer")]);
    app.runtime.tools.register(defineTool({ returnsCommand: true, name: "send-items", description: "Local deterministic Send fixture", inputSchema: { type: "object" },
      execute: () => ({ omegaCommand: { send: [{ node: "sender", input: "one" }, { node: "sender", input: "two" }] } }) }));
    const workflow: AgentWorkflow = { id: "send-approval-index", name: "Send approval index", entryNodeIds: ["router"],
      nodes: [{ id: "router", kind: "tool", config: { tool: "send-items", arguments: {} } }, node("sender"), node("reviewer")],
      edges: [{ id: "router-sender", source: "router", target: "sender" }, { id: "sender-reviewer", source: "sender", target: "reviewer" }] };
    const counts = countGate(runner);
    const parked = await runner.run(workflow, { input: "go" });
    expect(parked.status).toBe("waiting");
    expect(calls).toHaveBeenCalledTimes(2);
    const checkpoint = parked.checkpoints.at(-1)!;
    const instances = Object.keys(checkpoint.state.sendInstances as JsonObject);
    expect(instances).toHaveLength(2);
    const edgeIds = instances.map((id) => JSON.stringify(["send-edge", id, "sender-reviewer"]));
    expect(checkpoint.matchedEdgeIds).toEqual(edgeIds);
    expect(parked.steps.at(-1)?.waiting?.approvalId).toBe(`handoff:${edgeIds[0]}`);
    const second = await runner.resume(workflow, { input: "go", metadata: { workflowApprovals: { [`handoff:${edgeIds[0]}`]: true } } },
      { checkpoint: JSON.parse(JSON.stringify(checkpoint)) });
    expect(second.status).toBe("waiting");
    expect(second.steps.at(-1)?.waiting?.approvalId).toBe(`handoff:${edgeIds[1]}`);
    const approved = await runner.resume(workflow, { input: "go", metadata: { workflowApprovals: Object.fromEntries(edgeIds.map((id) => [`handoff:${id}`, true])) } },
      { checkpoint: JSON.parse(JSON.stringify(second.checkpoints.at(-1)!)) });
    expect(approved.status).toBe("succeeded");
    expect(calls).toHaveBeenCalledTimes(3);
    expect(approved.checkpoints.at(-1)?.matchedEdgeIds).toEqual(edgeIds);
    expect(counts.filter((count) => count.node === "reviewer").map((count) => count.incoming)).toEqual([3, 3, 3]);
  });
});
