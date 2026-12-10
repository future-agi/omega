import { expect, it, vi } from "vitest";
import { createOmega } from "./framework.js";
import { functionModel } from "./testing.js";
import type { AgentSpec, JsonObject } from "./types.js";
import {
  AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowRunOutput
} from "./workflow.js";
import { workflowRunApprovalRequests, workflowRunRecord } from "./workflow-runs.js";

const child: AgentWorkflow = {
  id: "handoff-review", name: "Handoff review",
  nodes: [
    { id: "source", kind: "agent", config: { agentId: "a" } },
    { id: "other", kind: "agent", config: { agentId: "d" } },
    { id: "target", kind: "agent", config: { agentId: "b", inputFrom: "input" } }
  ],
  edges: [
    { id: "first", source: "source", target: "target" },
    { id: "second", source: "other", target: "target" }
  ]
};

function fixture(kind?: "workflow" | "map") {
  const model = functionModel({ id: "handoff-replay", respond: () => "ok" });
  const agents: AgentSpec[] = ["a", "b", "c", "d"].map(id => ({
    id, name: id, instructions: "Answer the request.", model: model.id, tools: [],
    handoffPolicies: id === "b" ? [] : [{ toAgentId: "b", requireApproval: true }]
  }));
  const { runtime } = createOmega({ agents, providers: [model] });
  const calls = vi.spyOn(runtime, "run");
  const fresh = () => new AgentWorkflowRunner({ runtime, agents });
  const workflow: AgentWorkflow = kind === undefined ? child : {
    id: `handoff-${kind}`, name: "Nested handoff review",
    nodes: [{ id: "nested", kind, config: { workflow: child as unknown as JsonObject } }], edges: []
  };
  const input = { input: kind === "map" ? ["same", "same"] : "same" };
  const pending = (run: AgentWorkflowRunOutput) => workflowRunApprovalRequests(workflowRunRecord({ workflow, input, run }));
  const resume = (run: AgentWorkflowRunOutput, ids: string[], graph = workflow, checkpoint = snapshot(run)) => fresh().resume(
    graph, { ...input, metadata: { workflowApprovals: Object.fromEntries(ids.map(id => [id, true])) } },
    { checkpoint, runId: run.id, ...(graph === workflow ? {} : { allowGraphChange: true }) }
  );
  const partial = async () => {
    const run = await fresh().run(workflow, input);
    expect(pending(run).map(request => request.approvalId)).toEqual(kind === "map"
      ? ["nested[0]/handoff:first", "nested[1]/handoff:first"] : [kind === "workflow" ? "nested/handoff:first" : "handoff:first"]);
    const second = await resume(run, pending(run).map(request => request.id));
    expect(second.status).toBe("waiting");
    expect(pending(second).map(request => request.approvalId)).toEqual(kind === "map"
      ? ["nested[0]/handoff:second", "nested[1]/handoff:second"] : [kind === "workflow" ? "nested/handoff:second" : "handoff:second"]);
    return second;
  };
  return { calls, pending, resume, partial };
}

function snapshot(run: AgentWorkflowRunOutput): AgentWorkflowCheckpoint {
  return JSON.parse(JSON.stringify(run.checkpoints.at(-1)));
}

function waiting(checkpoint: AgentWorkflowCheckpoint, item?: number): JsonObject {
  const steps = checkpoint.state.steps as JsonObject[];
  const nested = steps.findLast(step => step.nodeId === "nested");
  if (nested !== undefined) {
    const record = (nested.childRuns as JsonObject[]).find(run => run.index === item)!;
    return waiting(record.checkpoint as unknown as AgentWorkflowCheckpoint);
  }
  return steps.findLast(step => step.nodeId === "target")!.waiting as JsonObject;
}

it("requires a decision for a changed route with the same edge ID, target and shown input", async () => {
  const f = fixture();
  const run = await f.partial();
  const changed = { ...child, nodes: child.nodes.map(node => node.id === "source"
    ? { ...node, config: { agentId: "c" } } : node) };
  f.calls.mockClear();
  const replay = await f.resume(run, [f.pending(run)[0]!.id], changed);
  expect(replay.status).toBe("waiting");
  expect(f.pending(replay)).toMatchObject([{
    approvalId: "handoff:first", reason: "Handoff from c to b requires approval (handoffPolicies requireApproval).", input: "same"
  }]);
  expect(f.calls).not.toHaveBeenCalled();
});

it("discards an acceptance copied from an earlier wait of the same gate", async () => {
  const f = fixture();
  const first = await f.partial();
  const second = await f.resume(first, []);
  const checkpoint = snapshot(second);
  expect(checkpoint.id).not.toBe(snapshot(first).id);
  waiting(checkpoint).acceptedHandoffs = waiting(snapshot(first)).acceptedHandoffs!;
  f.calls.mockClear();
  const replay = await f.resume(second, [f.pending(second)[0]!.id], child, checkpoint);
  expect(replay.status).toBe("waiting");
  expect(f.pending(replay)[0]?.approvalId).toBe("handoff:first");
  expect(f.calls).not.toHaveBeenCalled();
});

it.each(["workflow", "map"] as const)("keeps acceptance on its own %s invocation", async kind => {
  const f = fixture(kind);
  const source = await f.partial();
  const other = kind === "map" ? source : await f.partial();
  const checkpoint = snapshot(other);
  const item = kind === "map" ? 1 : undefined;
  waiting(checkpoint, item).acceptedHandoffs = waiting(snapshot(source), kind === "map" ? 0 : undefined).acceptedHandoffs!;
  f.calls.mockClear();
  const replay = await f.resume(other, [f.pending(other).at(-1)!.id], undefined, checkpoint);
  expect(replay.status).toBe("waiting");
  expect(f.pending(replay).at(-1)?.approvalId).toBe(kind === "map" ? "nested[1]/handoff:first" : "nested/handoff:first");
  expect(f.calls).not.toHaveBeenCalled();
});

it.each([undefined, "workflow", "map"] as const)("retains acceptance across a waiting checkpoint in %s", async kind => {
  const f = fixture(kind);
  const run = await f.partial();
  const waitingAgain = await f.resume(run, []);
  expect(waitingAgain.status).toBe("waiting");
  expect(f.pending(waitingAgain).map(request => request.approvalId)).toEqual(f.pending(run).map(request => request.approvalId));
  f.calls.mockClear();
  const resumed = await f.resume(waitingAgain, f.pending(waitingAgain).map(request => request.id));
  expect(resumed.status).toBe("succeeded");
  expect(f.calls).toHaveBeenCalledTimes(kind === "map" ? 2 : 1);
});
