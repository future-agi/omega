import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  agentWorkflowStreamEventToJson,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunnerOptions,
  type AgentWorkflowStreamEvent,
  type JsonObject
} from "./index.js";

// The child reuses the parent's node ids `in` and `out`, so a child checkpoint names only nodes the parent
// also has: resuming the parent from one would not throw, it would skip the child step.
const child: AgentWorkflow = {
  id: "subgraph-child", name: "Subgraph child", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output", config: { inputFrom: "nodes.in" } }],
  edges: [{ id: "in-out", source: "in", target: "out" }]
};

const approvalChild: AgentWorkflow = {
  id: "subgraph-approval-child", name: "Subgraph approval child", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [
    { id: "in", kind: "input" },
    { id: "approve", kind: "approval", config: { reason: "A person approves the reply." } },
    { id: "out", kind: "output", config: { inputFrom: "nodes.in" } }
  ],
  edges: [{ id: "in-approve", source: "in", target: "approve" }, { id: "approve-out", source: "approve", target: "out" }]
};

function parentOf(kind: "workflow" | "map", nested: AgentWorkflow = child): AgentWorkflow {
  const id = kind === "workflow" ? "W" : "M";
  return {
    id: `subgraph-parent-${kind}`, name: "Subgraph parent", entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [
      { id: "in", kind: "input" },
      { id, kind, config: { workflow: nested as unknown as JsonObject, inputFrom: kind === "workflow" ? "input.text" : "input.items" } },
      { id: "out", kind: "output", config: { inputFrom: `nodes.${id}` } }
    ],
    edges: [{ id: `in-${id}`, source: "in", target: id }, { id: `${id}-out`, source: id, target: "out" }]
  };
}

// A workflow step, then a map step over two items: three child runs.
const both: AgentWorkflow = {
  id: "subgraph-parent-both", name: "Subgraph parent with both", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [
    { id: "in", kind: "input" },
    { id: "W", kind: "workflow", config: { workflow: child as unknown as JsonObject, inputFrom: "input.text" } },
    { id: "M", kind: "map", config: { workflow: child as unknown as JsonObject, inputFrom: "input.items" } },
    { id: "out", kind: "output", config: { inputFrom: "nodes.M" } }
  ],
  edges: [{ id: "in-W", source: "in", target: "W" }, { id: "W-M", source: "W", target: "M" }, { id: "M-out", source: "M", target: "out" }]
};

const input = { input: { text: "hello", items: ["a", "b"] } };

async function observe(workflow: AgentWorkflow, options: Omit<AgentWorkflowRunnerOptions, "onEvent"> = {}) {
  const events: AgentWorkflowStreamEvent[] = [];
  const run = await new AgentWorkflowRunner({ ...options, onEvent: (event) => { events.push(event); } }).run(workflow, input);
  return { run, events };
}

const signature = (event: AgentWorkflowStreamEvent) => [event.kind, event.workflowId, event.nodeId ?? "", event.superstep ?? ""].join("|");

describe("subgraph events reach the parent's onEvent by default", () => {
  it("forwards each child and map item event once by default, with its enclosing path; root events carry path []", async () => {
    const { run, events } = await observe(both);
    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual(["a", "b"]);
    const root = events.filter((event) => event.workflowRunId === run.id);
    expect(root.every((event) => Array.isArray(event.path) && event.path.length === 0)).toBe(true);
    const nested = events.filter((event) => event.workflowRunId !== run.id);
    expect(nested.length).toBeGreaterThan(0);
    expect(nested.every((event) => event.workflowId === child.id)).toBe(true);
    // One workflow child and two map items: each run starts and finishes once, under its step's id.
    expect(nested.filter((event) => event.kind === "workflow.started").map((event) => event.path)).toEqual([["W"], ["M"], ["M"]]);
    expect(nested.filter((event) => event.kind === "workflow.finished")).toHaveLength(3);
    const childRunIds = run.steps.flatMap((step) => (step.childRuns ?? []).map((childRun) => childRun.runId));
    expect(new Set(nested.map((event) => event.workflowRunId))).toEqual(new Set(childRunIds));
  });

  it("delivers a child's checkpoint as workflow.subgraph.checkpointed, so workflow.checkpointed events are exactly the parent's checkpoints", async () => {
    const { run, events } = await observe(both);
    const own = events.filter((event) => event.kind === "workflow.checkpointed");
    // The copies this run stores while a child runs (`inFlightChildRuns`) are its own too, but not among its `checkpoints`.
    const boundaries = own.filter((event) => !Object.hasOwn(event.checkpoint!.state, "inFlightChildRuns"));
    expect(boundaries.map((event) => event.checkpoint!.id)).toEqual(run.checkpoints.map((checkpoint) => checkpoint.id));
    expect(own.filter((event) => !boundaries.includes(event)).every((event) => !run.checkpoints.some((checkpoint) => checkpoint.id === event.checkpoint!.id))).toBe(true);
    expect(own.every((event) => event.workflowRunId === run.id && event.path?.length === 0)).toBe(true);
    const nested = events.filter((event) => event.kind === "workflow.subgraph.checkpointed");
    expect(nested.length).toBeGreaterThan(0);
    expect(nested.every((event) => event.workflowId === child.id && event.checkpoint !== undefined && (event.path?.length ?? 0) > 0)).toBe(true);
    const childRunIds = run.steps.flatMap((step) => (step.childRuns ?? []).map((childRun) => childRun.runId));
    expect(nested.every((event) => childRunIds.includes(event.workflowRunId))).toBe(true);
    // Each child's record archives its completed supersteps (after_superstep) for forks; all of them were forwarded.
    // A child's finished checkpoint is forwarded too, but no record archives it: one per child run.
    const archived = run.steps.flatMap((step) => (step.childRuns ?? []).flatMap((childRun) => (childRun.checkpoints ?? []).map((checkpoint) => checkpoint.id)));
    const forwarded = nested.map((event) => event.checkpoint!.id);
    expect(archived.length).toBeGreaterThan(0);
    expect(archived.every((id) => forwarded.includes(id))).toBe(true);
    expect(nested.filter((event) => !archived.includes(event.checkpoint!.id)).map((event) => event.checkpoint!.phase))
      .toEqual(childRunIds.map(() => "finished"));
  });

  it("names a grandchild by both enclosing step ids and renames each nested checkpoint once", async () => {
    // The middle graph's input is the outer step's text, which it hands to its own child whole.
    const shape = parentOf("workflow");
    const middle: AgentWorkflow = { ...shape, id: "subgraph-middle",
      nodes: shape.nodes.map((node) => node.id === "W" ? { ...node, config: { ...node.config, inputFrom: "input" } } : node) };
    const outer: AgentWorkflow = { ...parentOf("workflow", middle), id: "subgraph-outer" };
    const { run, events } = await observe(outer);
    expect(run).toMatchObject({ status: "succeeded", output: "hello" });
    expect(events.filter((event) => event.kind === "workflow.started").map((event) => [event.workflowId, event.path]))
      .toEqual([["subgraph-outer", []], ["subgraph-middle", ["W"]], [child.id, ["W", "W"]]]);
    expect(new Set(events.filter((event) => event.kind === "workflow.checkpointed").map((event) => event.workflowId))).toEqual(new Set(["subgraph-outer"]));
    expect(new Set(events.filter((event) => event.kind === "workflow.subgraph.checkpointed").map((event) => `${event.workflowId}:${event.path!.join("/")}`)))
      .toEqual(new Set(["subgraph-middle:W", `${child.id}:W/W`]));
  });

  it("keeps a nested event's path in its JSON and leaves root event JSON without one", async () => {
    const { run, events } = await observe(parentOf("workflow"));
    const nested = events.find((event) => event.workflowRunId !== run.id && event.kind === "workflow.step.finished")!;
    expect(nested).toBeDefined();
    expect(agentWorkflowStreamEventToJson(nested)).toMatchObject({ kind: "workflow.step.finished", workflowId: child.id, path: ["W"] });
    const root = events.find((event) => event.workflowRunId === run.id && event.kind === "workflow.step.finished")!;
    expect(agentWorkflowStreamEventToJson(root)).not.toHaveProperty("path");
  });

  it("leaves a forwarded child's checkpoint out of compact event JSON, and keeps it with includeForkHistory", async () => {
    // The parent's step record keeps the child's checkpoints (childRuns), so a stored `omega workflow` run need not copy them per event.
    const { run, events } = await observe(parentOf("workflow", approvalChild));
    expect(run.status).toBe("waiting");
    const nested = events.filter((event) => (event.path?.length ?? 0) > 0 && event.checkpoint !== undefined);
    // The child's own checkpoints, and its workflow.waiting, which carries its waiting checkpoint again.
    expect(new Set(nested.map((event) => event.kind))).toEqual(new Set(["workflow.subgraph.checkpointed", "workflow.waiting"]));
    for (const event of nested) {
      const compact = agentWorkflowStreamEventToJson(event);
      expect(compact).not.toHaveProperty("checkpoint");
      expect(compact).toMatchObject({ kind: event.kind, path: ["W"], workflowId: approvalChild.id, workflowRunId: event.workflowRunId });
      expect(agentWorkflowStreamEventToJson(event, true)).toMatchObject({ checkpoint: { id: event.checkpoint!.id } });
    }
    // The run's own checkpoints stay in its compact JSON.
    const own = events.filter((event) => event.path?.length === 0 && event.checkpoint !== undefined);
    expect(own.map((event) => event.kind)).toContain("workflow.checkpointed");
    expect(own.map((event) => event.kind)).toContain("workflow.waiting");
    // A copy stored while the child ran (`inFlightChildRuns`) is left out of compact JSON as before, whatever its path.
    for (const event of own) {
      const compact = agentWorkflowStreamEventToJson(event);
      if (Object.hasOwn(event.checkpoint!.state, "inFlightChildRuns")) expect(compact).not.toHaveProperty("checkpoint");
      else expect(compact).toMatchObject({ checkpoint: { id: event.checkpoint!.id } });
    }
  });

  it("subgraphs: false drops exactly the forwarded child events and the root path", async () => {
    const on = await observe(both);
    const off = await observe(both, { subgraphs: false });
    expect(off.run).toMatchObject({ status: "succeeded", output: ["a", "b"] });
    expect(on.events.length).toBeGreaterThan(off.events.length);
    expect(off.events.every((event) => event.workflowRunId === off.run.id)).toBe(true);
    expect(off.events.some((event) => Object.hasOwn(event, "path"))).toBe(false);
    expect(off.events.map(signature)).toEqual(on.events.filter((event) => event.workflowRunId === on.run.id).map(signature));
  });
});

describe("a checkpoint saver on onEvent keeps only the parent's checkpoints", () => {
  // The documented saver: keep every workflow.checkpointed event, resume from the newest.
  function saver() {
    const saved: AgentWorkflowCheckpoint[] = [];
    const seen: AgentWorkflowStreamEvent[] = [];
    let crashed = false;
    const onEvent = (event: AgentWorkflowStreamEvent) => {
      if (crashed) return; // The process is gone: nothing after the crash is saved.
      seen.push(event);
      // The process dies as the child starts its second round, after the child's first checkpoint.
      if (event.workflowId === child.id && event.kind === "workflow.step.started" && event.nodeId === "out") {
        crashed = true;
        return;
      }
      if (event.kind === "workflow.checkpointed") saved.push(JSON.parse(JSON.stringify(event.checkpoint)) as AgentWorkflowCheckpoint);
    };
    return { saved, seen, onEvent, crashed: () => crashed };
  }

  describe.each([["default", {}], ["subgraphs: true", { subgraphs: true }]] as const)("%s", (_label, options) => {
    it.each(["workflow", "map"] as const)("resumes the parent from the newest saved checkpoint after a crash inside a %s child", async (kind) => {
      const workflow = parentOf(kind);
      const first = saver();
      await new AgentWorkflowRunner({ ...options, onEvent: first.onEvent }).run(workflow, input);
      expect(first.crashed()).toBe(true);
      const stepId = kind === "workflow" ? "W" : "M";
      // The child's first checkpoint did reach the handler, under its own kind and path.
      expect(first.seen.filter((event) => event.kind === "workflow.subgraph.checkpointed").map((event) => event.path)).toContainEqual([stepId]);
      expect(first.saved.length).toBeGreaterThan(0);
      expect(first.saved.at(-1)).toMatchObject({ completedNodeIds: ["in"], nextNodeIds: [stepId] });
      const resumed = await new AgentWorkflowRunner({ ...options }).resume(workflow, input, { checkpoint: first.saved.at(-1)! });
      expect(resumed.status).toBe("succeeded");
      expect(resumed.output).toEqual(kind === "workflow" ? "hello" : ["a", "b"]);
      expect(resumed.steps.find((step) => step.nodeId === stepId)).toMatchObject({ status: "succeeded" });
    });
  });

  it("resumes a parent parked at an approval inside a child from the newest saved checkpoint", async () => {
    const workflow = parentOf("workflow", approvalChild);
    const saved: AgentWorkflowCheckpoint[] = [];
    const nestedKinds: string[] = [];
    const onEvent = (event: AgentWorkflowStreamEvent) => {
      if ((event.path?.length ?? 0) > 0) nestedKinds.push(event.kind);
      if (event.kind === "workflow.checkpointed") saved.push(JSON.parse(JSON.stringify(event.checkpoint)) as AgentWorkflowCheckpoint);
    };
    const parked = await new AgentWorkflowRunner({ onEvent }).run(workflow, input);
    expect(parked.status).toBe("waiting");
    expect(nestedKinds).toContain("workflow.subgraph.checkpointed");
    expect(nestedKinds).toContain("workflow.waiting");
    // Besides its own checkpoints, the parent saved the copy it stored while the child ran (`inFlightChildRuns`), no child's.
    const boundaries = saved.filter((checkpoint) => !Object.hasOwn(checkpoint.state, "inFlightChildRuns"));
    expect(boundaries.map((checkpoint) => checkpoint.id)).toEqual(parked.checkpoints.map((checkpoint) => checkpoint.id));
    expect(saved.filter((checkpoint) => !boundaries.includes(checkpoint)).every((checkpoint) => !parked.checkpoints.some((own) => own.id === checkpoint.id))).toBe(true);
    const resumed = await new AgentWorkflowRunner({ onEvent }).resume(workflow,
      { ...input, metadata: { workflowApprovals: { "W/approve": true } } }, { checkpoint: saved.at(-1)! });
    expect(resumed).toMatchObject({ status: "succeeded", output: "hello" });
  });
});
