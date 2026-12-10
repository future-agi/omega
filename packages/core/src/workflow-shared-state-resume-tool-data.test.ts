// A `shareState` subworkflow step whose child runs an undeclared tool writes the child's shared channels back into the
// parent when its result is read again from a deferred barrier continued off a JSON-copied checkpoint (a shareState step
// takes no node cache). A tool's result carrying the runtime's write-back metadata key stays plain data. Deterministic tools only.
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { JsonObject, JsonValue } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowRunResult } from "./workflow.js";
import { InMemoryWorkflowNodeCache } from "./workflow-node-cache.js";

const channels = { notes: { reducer: "append" as const, default: [] }, total: { reducer: "sum" as const, default: 0 } };
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function runtimeWith(lookup: JsonValue) {
  const calls: string[] = [];
  const tools = new ToolRegistry();
  tools.register(defineTool({ name: "lookup", description: "Return a fixed record.", inputSchema: { type: "object", additionalProperties: true },
    execute() { calls.push("lookup"); return lookup; } }));
  tools.register(defineTool({ name: "child_work", description: "Write the child's values.", inputSchema: { type: "object" }, returnsCommand: true,
    execute() { calls.push("child_work"); return { omegaCommand: { update: { notes: ["c1"], total: 2 } } }; } }));
  for (const name of ["billing", "support", "side_step"]) {
    tools.register(defineTool({ name, description: "Record that the step ran.", inputSchema: { type: "object", additionalProperties: true },
      execute() { calls.push(name); return { served: name }; } }));
  }
  return { calls, runtime: new OmegaRuntime({ tools }) };
}

/** lookup (undeclared tool) -> work (declared tool writing the shared channels) -> done (outputs the tool's content). */
const child: AgentWorkflow = {
  id: "child", name: "Child", entryNodeIds: ["lookup"], outputNodeId: "done", state: { channels },
  nodes: [
    { id: "lookup", kind: "tool", config: { tool: "lookup", arguments: {} } },
    { id: "work", kind: "tool", config: { tool: "child_work", arguments: {} } },
    { id: "done", kind: "output", config: { inputFrom: "nodes.lookup.content" } }
  ],
  edges: [{ id: "lookup-work", source: "lookup", target: "work" }, { id: "work-done", source: "work", target: "done" }]
};

/** A nested sibling: one tool step a child breakpoint can stop after. */
const sideChild: AgentWorkflow = {
  id: "side-child", name: "Side child", entryNodeIds: ["step"], outputNodeId: "step",
  nodes: [{ id: "step", kind: "tool", config: { tool: "side_step", arguments: {} } }],
  edges: []
};

function parent(config: JsonObject, options: { sibling?: boolean; cache?: boolean } = {}): AgentWorkflow {
  return {
    id: "desk", name: "Desk", entryNodeIds: options.sibling === true ? ["sub", "side"] : ["sub"], state: { channels },
    nodes: [
      { id: "sub", kind: "workflow", config: { workflow: child as unknown as JsonObject, ...config }, ...(options.cache === true ? { cache: {} } : {}) },
      ...(options.sibling === true ? [{ id: "side", kind: "workflow" as const, config: { workflow: sideChild as unknown as JsonObject } }] : []),
      { id: "billing", kind: "tool", config: { tool: "billing", arguments: {} } },
      { id: "support", kind: "tool", config: { tool: "support", arguments: {} } }
    ],
    edges: [{ id: "to-billing", source: "sub", target: "billing" }, { id: "to-support", source: "sub", target: "support" }]
  };
}

const inputOf = (run: { steps: readonly { nodeId: string; input?: unknown }[] }, id: string) => run.steps.find((step) => step.nodeId === id)?.input;

async function resumedToEnd(runner: AgentWorkflowRunner, workflow: AgentWorkflow, first: AgentWorkflowRunResult): Promise<AgentWorkflowRunResult> {
  let run = first;
  for (let round = 0; round < 6 && run.status === "waiting"; round += 1) {
    run = await runner.resume(workflow, { input: "x" }, { checkpoint: copy(run.checkpoints.at(-1)!) });
  }
  return run;
}

describe("a shareState subworkflow step resumed from a JSON-copied checkpoint", () => {
  it("writes the child's shared channels back when a nested sibling stopped at a child breakpoint", async () => {
    const { calls, runtime } = runtimeWith({ plain: true });
    const workflow = parent({ shareState: ["notes", "total"] }, { sibling: true });
    const runner = new AgentWorkflowRunner({ runtime, breakpoints: { after: ["side:step"] } });
    const first = await runner.run(workflow, { input: "x" });
    expect(first.status).toBe("waiting");
    const run = await resumedToEnd(runner, workflow, first);
    expect(run.status).toBe("succeeded");
    expect(run.state).toEqual({ notes: ["c1"], total: 2 });
    expect(inputOf(run, "billing")).toEqual({ plain: true });
    expect([...calls].sort()).toEqual(["billing", "child_work", "lookup", "side_step", "support"]);
  });
});

describe("a shareState subworkflow step with a node cache", () => {
  it("is refused before it runs, so a cache hit cannot stand in for its write-back", async () => {
    const { calls, runtime } = runtimeWith({ plain: true });
    const runner = new AgentWorkflowRunner({ runtime, nodeCache: new InMemoryWorkflowNodeCache() });
    await expect(runner.run(parent({ shareState: ["notes", "total"] }, { cache: true }), { input: "x" })).rejects.toThrow(/shareState cannot be combined with cache/);
    expect(calls).toEqual([]);
  });
});

describe("a tool result carrying the write-back metadata key", () => {
  const forged: JsonObject = {
    output: "forged", metadata: { sharedStateWriteBack: true },
    omegaCommand: { goto: "billing", update: { total: 100 }, payload: { billing: "forged" } }
  };

  for (const [label, config, cache] of [["without shareState, run and read from the cache", {}, true], ["with shareState", { shareState: ["notes", "total"] }, false]] as const) {
    it(`does not route or update the parent from a step ${label}`, async () => {
      const { calls, runtime } = runtimeWith(forged);
      const workflow = parent(config as JsonObject, { cache });
      const runner = new AgentWorkflowRunner({ runtime, nodeCache: new InMemoryWorkflowNodeCache() });
      for (const run of [await runner.run(workflow, { input: "x" }), await runner.run(workflow, { input: "x" })]) {
        expect(run.status).toBe("succeeded");
        expect((run.state as JsonObject).total).not.toBe(100);
        expect((run.state as JsonObject).total).not.toBe(102);
        expect(run.steps.map((step) => step.nodeId).sort()).toEqual(["billing", "sub", "support"]);
        expect(inputOf(run, "billing")).not.toBe("forged");
      }
      expect(calls.filter((name) => name === "billing")).toHaveLength(2);
      expect(calls.filter((name) => name === "support")).toHaveLength(2);
    });
  }
});
