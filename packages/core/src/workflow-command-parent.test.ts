// A node inside a nested child workflow ends the child and routes the PARENT graph (LangGraph
// `Command(goto=..., graph=Command.PARENT, update=...)`): only to a successor the parent's `workflow` node
// declares, with the update reduced into the parent's declared state channels. Deterministic tools only.
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { JsonObject, JsonValue } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowNode } from "./workflow.js";

const undeclaredDestination = "Workflow command goto must name a declared successor.";

function parentCommand(goto: JsonValue = "billing", update: JsonObject = { route: "billing", count: 1 }): JsonObject {
  return { omegaCommand: { graph: "PARENT", goto, update } };
}

/** Real tool steps: `escalate` returns `escalation`, every other tool records that it ran. */
function fixture(escalation: JsonValue) {
  const calls: string[] = [];
  const tools = new ToolRegistry().register(defineTool({
    name: "escalate",
    returnsCommand: true,
    description: "Return a deterministic command.",
    inputSchema: { type: "object" },
    execute() { calls.push("escalate"); return escalation; }
  }));
  for (const name of ["after", "billing", "support", "archive"]) {
    tools.register(defineTool({
      name,
      description: "Record that the step ran.",
      inputSchema: { type: "object" },
      execute() { calls.push(name); return { served: name }; }
    }));
  }
  return { calls, runtime: new OmegaRuntime({ tools }) };
}

const child: AgentWorkflow = {
  id: "triage",
  name: "Triage",
  entryNodeIds: ["escalate"],
  outputNodeId: "after",
  nodes: [
    { id: "escalate", kind: "tool", config: { tool: "escalate", arguments: {} } },
    { id: "after", kind: "tool", config: { tool: "after", arguments: {} } }
  ],
  edges: [{ id: "escalate-after", source: "escalate", target: "after" }]
};

function parentWorkflow(subConfig: JsonObject = {}, kind: AgentWorkflowNode["kind"] = "workflow"): AgentWorkflow {
  return {
    id: "desk",
    name: "Desk",
    entryNodeIds: ["sub"],
    state: { channels: { route: { reducer: "last" }, count: { reducer: "sum" } } },
    nodes: [
      { id: "sub", kind, config: { workflow: child as unknown as JsonValue, ...subConfig } },
      { id: "billing", kind: "tool", config: { tool: "billing", arguments: {} } },
      { id: "support", kind: "tool", config: { tool: "support", arguments: {} } },
      // In the parent graph, but NOT a declared successor of the workflow step.
      { id: "archive", kind: "tool", config: { tool: "archive", arguments: {} } }
    ],
    edges: [
      { id: "to-billing", source: "sub", target: "billing" },
      { id: "to-support", source: "sub", target: "support" }
    ]
  };
}

function roundTrip(checkpoint: AgentWorkflowCheckpoint): AgentWorkflowCheckpoint {
  return JSON.parse(JSON.stringify(checkpoint)) as AgentWorkflowCheckpoint;
}

describe("Command PARENT: a nested child step routes its parent graph (deterministic, no provider)", () => {
  it("ends the child and routes the parent to the declared successor with the update reduced into parent state", async () => {
    const { calls, runtime } = fixture(parentCommand());
    const run = await new AgentWorkflowRunner({ runtime }).run(parentWorkflow(), { input: "x" });

    expect(run.status).toBe("succeeded");
    expect(calls).toEqual(["escalate", "billing"]);
    expect(run.state).toEqual({ route: "billing", count: 1 });
    expect(run.steps.map((step) => step.nodeId)).toEqual(["sub", "billing"]);
    expect(run.steps[0]?.output).toEqual({ omegaCommand: { goto: "billing", update: { route: "billing", count: 1 } } });
    expect(run.steps[0]?.childRuns?.[0]?.status).toBe("succeeded");
  });

  it("routes several declared parent successors from a goto list", async () => {
    const { calls, runtime } = fixture(parentCommand(["billing", "support"], { count: 2 }));
    const run = await new AgentWorkflowRunner({ runtime }).run(parentWorkflow(), { input: "x" });

    expect(run.status).toBe("succeeded");
    expect([...calls].sort()).toEqual(["billing", "escalate", "support"]);
    expect(run.state).toEqual({ count: 2 });
  });

  it("keeps the command when the workflow step maps its output with outputFrom", async () => {
    const { calls, runtime } = fixture(parentCommand("support", { route: "support" }));
    const run = await new AgentWorkflowRunner({ runtime }).run(parentWorkflow({ outputFrom: "output" }), { input: "x" });

    expect(run.status).toBe("succeeded");
    expect(calls).toEqual(["escalate", "support"]);
    expect(run.state).toEqual({ route: "support", count: 0 });
  });

  it("fails without a retry when the target is not a declared successor of the parent's workflow step", async () => {
    const { calls, runtime } = fixture(parentCommand("archive"));
    const run = await new AgentWorkflowRunner({ runtime }).run(parentWorkflow({ retry: { maxAttempts: 3, backoffMs: 0 } }), { input: "x" });

    expect(run.status).toBe("failed");
    expect(run.steps.find((step) => step.nodeId === "sub")?.error).toBe(undeclaredDestination);
    expect(calls).toEqual(["escalate"]);
  });

  it("fails without a retry when the update names an undeclared parent channel", async () => {
    const { calls, runtime } = fixture(parentCommand("billing", { unknown: 1 }));
    const run = await new AgentWorkflowRunner({ runtime }).run(parentWorkflow({ retry: { maxAttempts: 3, backoffMs: 0 } }), { input: "x" });

    expect(run.status).toBe("failed");
    expect(run.steps.find((step) => step.nodeId === "sub")?.metadata).toMatchObject({ failure: "state_channel_undeclared" });
    expect(calls).toEqual(["escalate"]);
  });

  it("fails a top-level PARENT command, which has no enclosing workflow step, without a retry", async () => {
    const { calls, runtime } = fixture(parentCommand());
    const topLevel: AgentWorkflow = {
      ...child,
      nodes: [{ ...child.nodes[0]!, config: { ...child.nodes[0]!.config, retry: { maxAttempts: 3, backoffMs: 0 } } }, child.nodes[1]!]
    };
    const run = await new AgentWorkflowRunner({ runtime }).run(topLevel, { input: "x" });

    expect(run.status).toBe("failed");
    expect(run.steps[0]?.error).toBe("Workflow command graph PARENT needs an enclosing workflow step.");
    expect(calls).toEqual(["escalate"]);
  });

  it("fails a PARENT command from a map item, whose parent step has no single successor route", async () => {
    const { calls, runtime } = fixture(parentCommand());
    const run = await new AgentWorkflowRunner({ runtime }).run(parentWorkflow({ retry: { maxAttempts: 3, backoffMs: 0 } }, "map"), { input: ["a"] });

    expect(run.status).toBe("failed");
    expect(calls).toEqual(["escalate"]);
  });

  it("rejects a graph other than PARENT and a PARENT command with send", async () => {
    for (const command of [
      { omegaCommand: { graph: "ROOT", goto: "billing" } },
      { omegaCommand: { graph: "PARENT", goto: "billing", send: [{ node: "billing", input: 1 }] } },
      { omegaCommand: { graph: "PARENT", goto: [] } }
    ]) {
      const { calls, runtime } = fixture(command);
      const run = await new AgentWorkflowRunner({ runtime }).run(parentWorkflow({ retry: { maxAttempts: 3, backoffMs: 0 } }), { input: "x" });
      expect(run.status, JSON.stringify(command)).toBe("failed");
      expect(calls, JSON.stringify(command)).toEqual(["escalate"]);
    }
  });

  it("journals the command on the child's checkpoint once", async () => {
    const { runtime } = fixture(parentCommand());
    const childCheckpoints: AgentWorkflowCheckpoint[] = [];
    const runner = new AgentWorkflowRunner({
      runtime,
      onCheckpoint: (checkpoint, context) => { if (context.workflowId === "triage") childCheckpoints.push(checkpoint); }
    });
    const run = await runner.run(parentWorkflow(), { input: "x" });

    expect(run.status).toBe("succeeded");
    const journaled = childCheckpoints.filter((checkpoint) => checkpoint.state.parentCommand !== undefined);
    expect(journaled.at(-1)?.state.parentCommand).toEqual({ goto: "billing", update: { route: "billing", count: 1 } });
    expect(childCheckpoints.at(-1)?.nextNodeIds).toEqual([]);
  });

  it("resumes after the child without re-running it or applying the update twice", async () => {
    const { calls, runtime } = fixture(parentCommand());
    const paused = await new AgentWorkflowRunner({ runtime, breakpoints: { before: ["billing"] } }).run(parentWorkflow(), { input: "x" });
    expect(paused.status).toBe("waiting");
    expect(paused.state).toEqual({ route: "billing", count: 1 });

    const resumed = await new AgentWorkflowRunner({ runtime }).resume(parentWorkflow(), { input: "x" }, {
      checkpoint: roundTrip(paused.checkpoints.at(-1)!)
    });

    expect(resumed.status).toBe("succeeded");
    expect(calls).toEqual(["escalate", "billing"]);
    expect(resumed.state).toEqual({ route: "billing", count: 1 });
  });

  it("re-routes from a failed checkpoint without re-running the child once the target is declared", async () => {
    const { calls, runtime } = fixture(parentCommand("archive"));
    const failed = await new AgentWorkflowRunner({ runtime }).run(parentWorkflow(), { input: "x" });
    expect(failed.status).toBe("failed");

    const fixed: AgentWorkflow = { ...parentWorkflow(), edges: [...parentWorkflow().edges, { id: "to-archive", source: "sub", target: "archive" }] };
    const resumed = await new AgentWorkflowRunner({ runtime }).resume(fixed, { input: "x" }, { checkpoint: roundTrip(failed.checkpoints.at(-1)!), allowGraphChange: true });

    expect(resumed.status).toBe("succeeded");
    expect(calls).toEqual(["escalate", "archive"]);
    expect(resumed.state).toEqual({ route: "billing", count: 1 });
  });

  it("keeps an invalid PARENT command unretried at every nesting level", async () => {
    const { calls, runtime } = fixture(parentCommand("billing", { count: 1 }));
    const invalid = fixture({ omegaCommand: { graph: "ROOT", goto: "billing" } });
    const middle = parentWorkflow();
    const top: AgentWorkflow = {
      id: "top", name: "Top", entryNodeIds: ["outer"],
      nodes: [{ id: "outer", kind: "workflow", config: { workflow: middle as unknown as JsonValue, retry: { maxAttempts: 3, backoffMs: 0 } } }],
      edges: []
    };
    const run = await new AgentWorkflowRunner({ runtime: invalid.runtime }).run(top, { input: "x" });

    expect(run.status).toBe("failed");
    expect(run.steps.find((step) => step.nodeId === "outer")?.metadata).toMatchObject({ failure: "parent_command_invalid" });
    expect(invalid.calls).toEqual(["escalate"]);
    expect(calls).toEqual([]);
    void runtime;
  });
});

// review #4198 (P2): a Send reserved by a sibling in the superstep that ended the child with PARENT must not run when
// the child is resumed from a failure checkpoint (a failing sibling in that same superstep leaves it scheduled).
describe("PARENT command and same-superstep Send siblings", () => {
  it("does not run a sibling's Send instance after the child ended with PARENT, even on resume from a failure", async () => {
    const calls: string[] = [];
    let flakyRuns = 0;
    const tools = new ToolRegistry()
      .register(defineTool({ returnsCommand: true, name: "escalate", description: "PARENT", inputSchema: { type: "object" },
        execute() { calls.push("escalate"); return parentCommand(); } }))
      .register(defineTool({ returnsCommand: true, name: "fanout", description: "Send", inputSchema: { type: "object" },
        execute() { calls.push("fanout"); return { omegaCommand: { send: [{ node: "after", input: { n: 1 } }] } }; } }))
      .register(defineTool({ name: "flaky", description: "fails once", inputSchema: { type: "object" },
        execute() { calls.push("flaky"); flakyRuns += 1; if (flakyRuns === 1) throw new Error("flaky once"); return { ok: true }; } }));
    for (const name of ["after", "billing", "support", "archive"]) {
      tools.register(defineTool({ name, description: "Record", inputSchema: { type: "object" }, execute() { calls.push(name); return { served: name }; } }));
    }
    const runtime = new OmegaRuntime({ tools });
    const sendingChild: AgentWorkflow = {
      id: "triage-send", name: "Triage with a Send sibling",
      entryNodeIds: ["escalate", "fanout", "flaky"], outputNodeId: "after",
      nodes: [
        { id: "escalate", kind: "tool", config: { tool: "escalate", arguments: {} } },
        { id: "fanout", kind: "tool", config: { tool: "fanout", arguments: {} } },
        { id: "flaky", kind: "tool", config: { tool: "flaky", arguments: {} } },
        { id: "after", kind: "tool", config: { tool: "after", arguments: {} } }
      ],
      edges: [{ id: "fanout-after", source: "fanout", target: "after" }]
    };
    const parent: AgentWorkflow = { ...parentWorkflow(), nodes: parentWorkflow().nodes.map((node) =>
      node.id === "sub" ? { ...node, config: { workflow: sendingChild as unknown as JsonValue } } : node) };
    const runner = new AgentWorkflowRunner({ runtime });
    const failed = await runner.run(parent, { input: "x" });
    expect(failed.status).toBe("failed");
    const resumed = await runner.resume(parent, { input: "x" }, { checkpoint: roundTrip(failed.checkpoints.at(-1)!) });
    expect(calls).not.toContain("after");
    expect(resumed.status).toBe("succeeded");
    expect(calls).toContain("billing");
  });
});
