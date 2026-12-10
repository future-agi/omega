import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OmegaRuntime, ToolRegistry, defineTool, workflowInterrupt } from "./index.js";
import type { JsonValue } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";

const CODE = "OMEGA_WORKFLOW_RESUME_KEY_UNMATCHED";

let warnings: { code: string; message: string }[] = [];
const listener = (warning: Error & { code?: string }) => {
  if (warning.code === CODE) warnings.push({ code: warning.code, message: warning.message });
};

beforeEach(() => { warnings = []; process.on("warning", listener); });
afterEach(() => { process.off("warning", listener); });

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

function bookFlow(): AgentWorkflow {
  return {
    id: "booking", name: "Booking", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "book", kind: "tool", config: { tool: "book_trip", arguments: {} } },
      { id: "approve", kind: "wait", config: { resumeKey: "approve-key" } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.book.content" } }
    ],
    edges: [
      { id: "i-b", source: "input", target: "book" },
      { id: "b-a", source: "book", target: "approve" },
      { id: "a-f", source: "approve", target: "final" }
    ]
  };
}

function setup() {
  const tools = new ToolRegistry().register(defineTool({
    name: "book_trip",
    description: "Books a trip after two answers.",
    inputSchema: { type: "object", properties: {} },
    execute() {
      return { first: workflowInterrupt("dates ok?") as JsonValue, second: workflowInterrupt("pay?") as JsonValue };
    }
  }));
  return new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) });
}

async function resumeWith(runner: AgentWorkflowRunner, workflow: AgentWorkflow, checkpoint: Parameters<AgentWorkflowRunner["resume"]>[2]["checkpoint"], resumes: Record<string, JsonValue>) {
  const run = await runner.resume(workflow, { input: "x", metadata: { workflowResumes: resumes } }, { checkpoint });
  await flush();
  return run;
}

describe("workflowResumes keys that match no pause", () => {
  it("warns with the exact text when :1 is answered while :0 waits, and the run keeps waiting on :0", async () => {
    const runner = setup();
    const workflow = bookFlow();
    const first = await runner.run(workflow, { input: "x" });
    expect(first.status).toBe("waiting");
    const run = await resumeWith(runner, workflow, first.checkpoints.at(-1)!, { "book:interrupt:1": "yes" });
    expect(run.status).toBe("waiting");
    expect(run.steps.at(-1)?.waiting?.resumeKey).toBe("book:interrupt:0");
    expect(warnings.map((w) => w.message)).toEqual([`No pause at checkpoint ${first.checkpoints.at(-1)!.id} has key book:interrupt:1. Waiting keys: book:interrupt:0.`]);
  });

  it("warns once per unmatched key for a typo'd key", async () => {
    const runner = setup();
    const workflow = bookFlow();
    const first = await runner.run(workflow, { input: "x" });
    const run = await resumeWith(runner, workflow, first.checkpoints.at(-1)!, { "bok:interrupt:0": "yes", aproove: true, "book:interrupt:0": "yes" });
    expect(warnings.map((w) => w.message).sort()).toEqual([
      `No pause at checkpoint ${first.checkpoints.at(-1)!.id} has key aproove. Waiting keys: book:interrupt:0.`,
      `No pause at checkpoint ${first.checkpoints.at(-1)!.id} has key bok:interrupt:0. Waiting keys: book:interrupt:0.`
    ]);
  });

  it("does not warn for the waiting key", async () => {
    const runner = setup();
    const workflow = bookFlow();
    const first = await runner.run(workflow, { input: "x" });
    await resumeWith(runner, workflow, first.checkpoints.at(-1)!, { "book:interrupt:0": "yes" });
    expect(warnings).toEqual([]);
  });

  it("does not warn when an earlier answer is sent again", async () => {
    const runner = setup();
    const workflow = bookFlow();
    const first = await runner.run(workflow, { input: "x" });
    const second = await resumeWith(runner, workflow, first.checkpoints.at(-1)!, { "book:interrupt:0": "yes" });
    expect(second.steps.at(-1)?.waiting?.resumeKey).toBe("book:interrupt:1");
    warnings = [];
    await resumeWith(runner, workflow, second.checkpoints.at(-1)!, { "book:interrupt:0": "yes", "book:interrupt:1": "ok" });
    expect(warnings).toEqual([]);
  });

  it("does not warn for a pre-answer to a wait step the run has not reached, and not for the wait node id", async () => {
    const runner = setup();
    const workflow = bookFlow();
    const first = await runner.run(workflow, { input: "x" });
    await resumeWith(runner, workflow, first.checkpoints.at(-1)!, { "book:interrupt:0": "yes", "approve-key": "ok", approve: "ok" });
    expect(warnings).toEqual([]);
  });

  it("does not warn when a plain wait step is resumed by its node id", async () => {
    const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: new ToolRegistry() }) });
    const workflow: AgentWorkflow = {
      id: "plain", name: "Plain", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [{ id: "input", kind: "input" }, { id: "ask", kind: "wait" }, { id: "final", kind: "output", config: { inputFrom: "nodes.ask.value" } }],
      edges: [{ id: "i-a", source: "input", target: "ask" }, { id: "a-f", source: "ask", target: "final" }]
    };
    const first = await runner.run(workflow, { input: "x" });
    expect(first.status).toBe("waiting");
    const run = await resumeWith(runner, workflow, first.checkpoints.at(-1)!, { ask: "yes" });
    expect(run.status).toBe("succeeded");
    expect(warnings).toEqual([]);
  });
});
