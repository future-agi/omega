// A subworkflow step with `shareState` lets the child read the parent's committed values for the listed channels and
// reduces the child's writes to them back into the parent; channels the child alone declares stay private. A `state` root
// in `outputFrom` reads the child's final channel values. Deterministic tool steps only; no provider or network.
import { describe, expect, it } from "vitest";
import { subworkflowStep } from "./framework.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { JsonObject, JsonValue } from "./types.js";
import { validateAgentWorkflow } from "./workflow-validation.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";

const parentChannels = { notes: { reducer: "append" as const, default: [] }, total: { reducer: "sum" as const, default: 0 }, mode: { reducer: "last" as const, default: "none" } };
const childChannels = { ...parentChannels, scratch: { reducer: "last" as const, default: "empty" } };

const child: AgentWorkflow = {
  id: "child", name: "Child", entryNodeIds: ["in"], outputNodeId: "cout", state: { channels: childChannels },
  nodes: [
    { id: "in", kind: "input" },
    { id: "work", kind: "tool", config: { tool: "child_work" } },
    { id: "cout", kind: "output", config: { inputFrom: "state" } }
  ],
  edges: [{ id: "in-work", source: "in", target: "work" }, { id: "work-cout", source: "work", target: "cout" }]
};

function parent(config: JsonObject): AgentWorkflow {
  return {
    id: "parent", name: "Parent", entryNodeIds: ["start"], outputNodeId: "out", state: { channels: parentChannels },
    nodes: [
      { id: "start", kind: "input" },
      { id: "seed", kind: "tool", config: { tool: "parent_seed" } },
      { id: "sub", kind: "workflow", config: { workflow: child as unknown as JsonValue, ...config } },
      { id: "after", kind: "output" },
      { id: "out", kind: "output", config: { inputFrom: "state" } }
    ],
    edges: [
      { id: "start-seed", source: "start", target: "seed" }, { id: "seed-sub", source: "seed", target: "sub" },
      { id: "sub-after", source: "sub", target: "after" }, { id: "after-out", source: "after", target: "out" }
    ]
  };
}

function runner() {
  const tools = new ToolRegistry();
  tools.register(defineTool({ name: "parent_seed", description: "Write the parent's values.", inputSchema: { type: "object" }, returnsCommand: true,
    execute: () => ({ omegaCommand: { update: { notes: ["p1"], total: 5, mode: "parent" } } }) }));
  tools.register(defineTool({ name: "child_work", description: "Write the child's values.", inputSchema: { type: "object" }, returnsCommand: true,
    execute: () => ({ omegaCommand: { update: { notes: ["c1"], total: 2, scratch: "hidden" } } }) }));
  return new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) });
}

const stepOutput = (run: { steps: readonly { nodeId: string; output?: unknown }[] }, id: string) => run.steps.find((step) => step.nodeId === id)?.output;

describe("a state root in outputFrom", () => {
  it("reads the child's final channel values: state and state.<channel>", async () => {
    const whole = await runner().run(parent({ outputFrom: "state" }), { input: "x" });
    expect(whole.status).toBe("succeeded");
    expect(stepOutput(whole, "sub")).toEqual({ notes: ["c1"], total: 2, mode: "none", scratch: "hidden" });
    const one = await runner().run(parent({ outputFrom: "state.scratch" }), { input: "x" });
    expect(stepOutput(one, "sub")).toBe("hidden");
  });
});

describe("shareState", () => {
  it("seeds the child's shared channels from the parent's committed values and keeps the others at their defaults", async () => {
    const run = await runner().run(parent({ shareState: ["notes", "total"], outputFrom: "state" }), { input: "x" });
    expect(run.status).toBe("succeeded");
    // The child saw notes ["p1"] and total 5; mode is not shared, so it starts at its own default.
    const seen = (stepOutput(run, "sub") as JsonObject & { output?: JsonObject }).output;
    expect(seen).toEqual({ notes: ["p1", "c1"], total: 7, mode: "none", scratch: "hidden" });
  });

  it("reduces the child's writes back into the parent's channels once, and leaves private channels in the child", async () => {
    const run = await runner().run(parent({ shareState: ["notes", "total", "mode"] }), { input: "x" });
    expect(run.status).toBe("succeeded");
    // append adds only the child's items, sum adds only the child's 2 (not seed + final), last keeps the value the child still held.
    expect(run.output).toEqual({ notes: ["p1", "c1"], total: 7, mode: "parent" });
    expect(Object.keys(run.output as JsonObject)).not.toContain("scratch");
  });

  it("does not write back a channel that is not listed", async () => {
    const run = await runner().run(parent({ shareState: ["notes"] }), { input: "x" });
    expect(run.output).toEqual({ notes: ["p1", "c1"], total: 5, mode: "parent" });
  });

  it("hands the successors the child's output, not the command envelope", async () => {
    const run = await runner().run(parent({ shareState: ["notes"], outputFrom: "state.scratch" }), { input: "x" });
    expect(stepOutput(run, "after")).toBe("hidden");
  });

  it("changes nothing for a step without shareState", async () => {
    const run = await runner().run(parent({}), { input: "x" });
    expect(run.output).toEqual({ notes: ["p1"], total: 5, mode: "parent" });
  });

  it("is an option of subworkflowStep and is kept in the step's config", () => {
    const step = subworkflowStep("sub", child, { shareState: ["notes", "total"] });
    expect(step.node.config?.shareState).toEqual(["notes", "total"]);
  });
});

describe("shareState validation", () => {
  const issues = (config: JsonObject) => validateAgentWorkflow(parent(config)).filter((issue) => issue.severity === "error").map((issue) => `${issue.path}: ${issue.message}`);
  it("accepts channels both graphs declare with the same reducer", () => {
    expect(issues({ shareState: ["notes", "total", "mode"] })).toEqual([]);
  });
  it("refuses a value that is not a list of distinct channel names", () => {
    for (const shareState of ["notes", [1], [""], ["notes", "notes"]] as JsonValue[]) expect(issues({ shareState }), JSON.stringify(shareState)).not.toEqual([]);
  });
  it("refuses a channel the child does not declare, the parent does not declare, or the two declare with different reducers", () => {
    expect(issues({ shareState: ["missing"] }).join("\n")).toContain("shareState");
    expect(issues({ shareState: ["scratch"] }).join("\n")).toContain("shareState");
    const other = { ...parent({ shareState: ["total"] }), state: { channels: { ...parentChannels, total: { reducer: "last" as const } } } };
    expect(validateAgentWorkflow(other).filter((issue) => issue.severity === "error").map((issue) => issue.message).join("\n")).toContain("shareState");
  });
  it("is only supported on workflow steps", () => {
    const wrong: AgentWorkflow = { ...parent({}), nodes: parent({}).nodes.map((node) => node.id === "seed" ? { ...node, config: { ...node.config, shareState: ["notes"] } } : node) };
    expect(validateAgentWorkflow(wrong).filter((issue) => issue.severity === "error").map((issue) => issue.message).join("\n")).toContain("shareState");
  });
});

import { sharedStateUpdate } from "./workflow-subgraph-state.js";

describe("what a child writes back, per reducer", () => {
  const withChannels = (channels: Record<string, { reducer: string }>) => ({ ...child, state: { channels } }) as unknown as AgentWorkflow;
  const all = withChannels({ mode: { reducer: "last" }, bag: { reducer: "merge" }, log: { reducer: "messages" }, notes: { reducer: "append" }, total: { reducer: "sum" } });
  const keys = ["mode", "bag", "log", "notes", "total"];
  it("last: a value the child overwrote is written, an unchanged one is not", () => {
    expect(sharedStateUpdate(all, ["mode"], { mode: "a" }, { mode: "b" })).toEqual({ mode: "b" });
    expect(sharedStateUpdate(all, ["mode"], { mode: "a" }, { mode: "a" })).toEqual({});
  });
  it("merge writes the changed keys, messages the new or changed ones (a repeated id-less message counts), append and sum the change", () => {
    const user = { role: "user", content: "yes" };
    const update = sharedStateUpdate(all, keys,
      { mode: "a", bag: { x: 1, y: 2 }, log: [user], notes: ["p"], total: 5 },
      { mode: "a", bag: { x: 1, y: 3, z: 4 }, log: [user, user, { id: "m", role: "assistant", content: "ok" }], notes: ["p", "c"], total: 7 });
    expect(update).toEqual({ bag: { y: 3, z: 4 }, log: [user, { id: "m", role: "assistant", content: "ok" }], notes: ["c"], total: 2 });
  });
  it("a message the child removed stays in the parent", () => {
    expect(sharedStateUpdate(all, ["log"], { log: [{ id: "m", role: "user", content: "x" }] }, { log: [] })).toEqual({});
  });
});

describe("shareState with a condition on the step's edges", () => {
  it("documents that the step's recorded output is the envelope while the successor's input is the child's output", async () => {
    const run = await runner().run(parent({ shareState: ["notes"], outputFrom: "state.scratch" }), { input: "x" });
    expect((stepOutput(run, "sub") as JsonObject).omegaCommand).toBeDefined();
    expect(stepOutput(run, "after")).toBe("hidden");
  });
});

describe("shareState across a wait or a retry", () => {
  // `start` fans out to `sub` (a child that writes, then waits on an approval, or fails once) and `side`, which writes the
  // same channels in the same superstep. The side write commits while the child waits, so the parent's values move on.
  const gated: AgentWorkflow = {
    ...child, id: "gated-child",
    nodes: [
      { id: "in", kind: "input" }, { id: "work", kind: "tool", config: { tool: "child_work" } },
      { id: "gate", kind: "approval", config: { reason: "Approve." } }, { id: "cout", kind: "output", config: { inputFrom: "state" } }
    ],
    edges: [{ id: "in-work", source: "in", target: "work" }, { id: "work-gate", source: "work", target: "gate" }, { id: "gate-cout", source: "gate", target: "cout" }]
  };
  const flaky: AgentWorkflow = {
    ...child, id: "flaky-child",
    nodes: [
      { id: "in", kind: "input" }, { id: "work", kind: "tool", config: { tool: "child_work" } },
      { id: "flake", kind: "tool", config: { tool: "flaky" } }, { id: "cout", kind: "output", config: { inputFrom: "state" } }
    ],
    edges: [{ id: "in-work", source: "in", target: "work" }, { id: "work-flake", source: "work", target: "flake" }, { id: "flake-cout", source: "flake", target: "cout" }]
  };
  const fanOut = (sub: AgentWorkflow, config: JsonObject = {}): AgentWorkflow => ({
    id: "fan", name: "Fan", entryNodeIds: ["start"], outputNodeId: "out", state: { channels: parentChannels },
    nodes: [
      { id: "start", kind: "input" },
      { id: "sub", kind: "workflow", config: { workflow: sub as unknown as JsonValue, shareState: ["notes", "total", "mode"], ...config } },
      { id: "side", kind: "tool", config: { tool: "side_work" } },
      { id: "out", kind: "output", config: { inputFrom: "state" } }
    ],
    edges: [
      { id: "start-sub", source: "start", target: "sub" }, { id: "start-side", source: "start", target: "side" },
      { id: "sub-out", source: "sub", target: "out" }, { id: "side-out", source: "side", target: "out" }
    ]
  });
  function setup() {
    let flaked = false;
    const tools = new ToolRegistry();
    tools.register(defineTool({ name: "child_work", description: "Write the child's values.", inputSchema: { type: "object" }, returnsCommand: true,
      execute: () => ({ omegaCommand: { update: { notes: ["c1"], total: 2 } } }) }));
    tools.register(defineTool({ name: "side_work", description: "Write the sibling's values.", inputSchema: { type: "object" }, returnsCommand: true,
      execute: () => ({ omegaCommand: { update: { notes: ["s1"], total: 10, mode: "side" } } }) }));
    tools.register(defineTool({ name: "flaky", description: "Fails the first time.", inputSchema: { type: "object" },
      execute: () => { if (!flaked) { flaked = true; throw new Error("flake"); } return "ok"; } }));
    return new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) });
  }

  it("reduces the child's change once when it resumes after a sibling wrote the shared channels", async () => {
    const r = setup();
    const workflow = fanOut(gated);
    const waiting = await r.run(workflow, { input: "x" });
    expect(waiting.status).toBe("waiting");
    const resumed = await r.resume(workflow, { input: "x", metadata: { workflowApprovals: { "gate": true, "sub/gate": true } } }, { checkpoint: waiting.checkpoints.at(-1)! });
    expect(resumed.status).toBe("succeeded");
    // The child added total 2 and notes ["c1"] to what it was seeded with; the sibling's 10 and ["s1"] stay.
    expect(resumed.output).toEqual({ notes: ["s1", "c1"], total: 12, mode: "side" });
  });

  it("reduces the child's change once when a failed child is retried after a sibling wrote the shared channels", async () => {
    const r = setup();
    const workflow = fanOut(flaky);
    const failed = await r.run(workflow, { input: "x" });
    expect(failed.status).toBe("failed");
    const retried = await r.resume(workflow, { input: "x" }, { checkpoint: failed.checkpoints.at(-1)! });
    expect(retried.status).toBe("succeeded");
    expect(retried.output).toEqual({ notes: ["s1", "c1"], total: 12, mode: "side" });
  });
});

describe("the run's output when a shareState step ends the workflow", () => {
  const ending = (config: JsonObject, outputNodeId?: string): AgentWorkflow => ({
    id: "ending", name: "Ending", entryNodeIds: ["start"], ...(outputNodeId !== undefined ? { outputNodeId } : {}), state: { channels: parentChannels },
    nodes: [{ id: "start", kind: "input" }, { id: "sub", kind: "workflow", config: { workflow: child as unknown as JsonValue, shareState: ["notes", "total"], ...config } }],
    edges: [{ id: "start-sub", source: "start", target: "sub" }]
  });
  it("is the child's result when the step is the output node", async () => {
    const run = await runner().run(ending({ outputFrom: "state.scratch" }, "sub"), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.output).toBe("hidden");
  });
  it("is the child's result when the step is the last step", async () => {
    const run = await runner().run(ending({ outputFrom: "state.scratch" }), { input: "x" });
    expect(run.output).toBe("hidden");
  });
});

describe("a shareState step whose child result is null", () => {
  it("gives null as the run's output, not the change the step wrote", async () => {
    const run = await runner().run({
      id: "nulls", name: "Nulls", entryNodeIds: ["start"], outputNodeId: "sub", state: { channels: parentChannels },
      nodes: [{ id: "start", kind: "input" }, { id: "sub", kind: "workflow", config: { workflow: child as unknown as JsonValue, shareState: ["total"], outputFrom: "state.missing" } }],
      edges: [{ id: "start-sub", source: "start", target: "sub" }]
    }, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.output).toBeNull();
  });
});
