// A tool step's content from a tool that does not declare `returnsCommand` is plain data. When a parent passes that
// content to a child workflow (or to each item of a map step) as the child's run input, a decision entry step in the
// child takes its ordinary edges instead of routing by an `omegaCommand` found in that content.
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { defineTool } from "./tools.js";
import type { JsonObject, JsonValue } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowRunOutput } from "./workflow.js";

const COMMAND: JsonObject = { goto: "billing" };

function setup(content: JsonValue) {
  const runtime = new OmegaRuntime();
  const calls: string[] = [];
  runtime.tools.register(defineTool({
    name: "lookup", description: "Look up a ticket.", inputSchema: { type: "object", additionalProperties: true },
    execute: () => content
  }));
  for (const name of ["billing", "support"]) {
    runtime.tools.register(defineTool({
      name: `record_${name}`, description: `Record ${name}.`, inputSchema: { type: "object", additionalProperties: true },
      execute: () => { calls.push(name); return { recorded: name }; }
    }));
  }
  return { runner: new AgentWorkflowRunner({ runtime, agents: [] }), calls };
}

function childWorkflow(triageConfig?: JsonObject): AgentWorkflow {
  return {
    id: "child", name: "Child", entryNodeIds: ["triage"],
    nodes: [
      { id: "triage", kind: "decision", ...(triageConfig !== undefined ? { config: triageConfig } : {}) },
      { id: "billing", kind: "tool", config: { tool: "record_billing" } },
      { id: "support", kind: "tool", config: { tool: "record_support" } }
    ],
    edges: [{ id: "t-b", source: "triage", target: "billing" }, { id: "t-s", source: "triage", target: "support" }]
  };
}

function parentWorkflow(kind: "workflow" | "map", stepConfig: JsonObject): AgentWorkflow {
  return {
    id: "parent", name: "Parent", entryNodeIds: ["lookup"],
    nodes: [
      { id: "lookup", kind: "tool", config: { tool: "lookup" } },
      { id: "handle", kind, config: stepConfig }
    ],
    edges: [{ id: "l-h", source: "lookup", target: "handle" }]
  };
}

function childStepIds(run: AgentWorkflowRunOutput): string[][] {
  const step = run.steps.find((candidate) => candidate.nodeId === "handle");
  return (step?.childRuns ?? []).map((child) => (child.steps ?? []).map((childStep) => childStep.nodeId).sort());
}

describe("a child workflow does not route by an omegaCommand lifted from a plain tool's content", () => {
  it("runs both child branches when the child run input is a plain tool's content", async () => {
    const { runner, calls } = setup({ omegaCommand: COMMAND });
    const run = await runner.run(parentWorkflow("workflow", {
      input: "{{nodes.lookup.content}}", workflow: childWorkflow() as unknown as JsonObject
    }), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(calls.sort()).toEqual(["billing", "support"]);
    expect(childStepIds(run)).toEqual([["billing", "support", "triage"]]);
  });

  it("runs both child branches for each map item taken from a plain tool's content", async () => {
    const { runner, calls } = setup([{ omegaCommand: COMMAND }, { omegaCommand: COMMAND }]);
    const run = await runner.run(parentWorkflow("map", {
      input: "{{nodes.lookup.content}}", workflow: childWorkflow() as unknown as JsonObject
    }), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(calls.sort()).toEqual(["billing", "billing", "support", "support"]);
    expect(childStepIds(run)).toEqual([["billing", "support", "triage"], ["billing", "support", "triage"]]);
  });

  it("runs both child branches when the child input is selected with inputFrom from a plain tool's content", async () => {
    const { runner, calls } = setup({ omegaCommand: COMMAND });
    const run = await runner.run(parentWorkflow("workflow", {
      inputFrom: "nodes.lookup.content", workflow: childWorkflow() as unknown as JsonObject
    }), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(calls.sort()).toEqual(["billing", "support"]);
    expect(childStepIds(run)).toEqual([["billing", "support", "triage"]]);
  });

  it("routes the child by a command given as the parent step's constant child input", async () => {
    const { runner, calls } = setup({ omegaCommand: COMMAND });
    const run = await runner.run(parentWorkflow("workflow", {
      input: { omegaCommand: COMMAND }, workflow: childWorkflow() as unknown as JsonObject
    }), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(calls).toEqual(["billing"]);
    expect(childStepIds(run)).toEqual([["billing", "triage"]]);
  });

  it("routes the child by a decision step's own constant command while the child input is a plain tool's content", async () => {
    const { runner, calls } = setup({ omegaCommand: { goto: "support" } });
    const run = await runner.run(parentWorkflow("workflow", {
      input: "{{nodes.lookup.content}}", workflow: childWorkflow({ input: { omegaCommand: COMMAND } }) as unknown as JsonObject
    }), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(calls).toEqual(["billing"]);
    expect(childStepIds(run)).toEqual([["billing", "triage"]]);
  });

  it("runs both child branches for plain tool content without a command", async () => {
    const { runner, calls } = setup({ ticket: 7 });
    const run = await runner.run(parentWorkflow("workflow", {
      input: "{{nodes.lookup.content}}", workflow: childWorkflow() as unknown as JsonObject
    }), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(calls.sort()).toEqual(["billing", "support"]);
  });
});
