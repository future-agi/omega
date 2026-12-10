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

// The warning for a key that matches no pause names the run the user resumed (the checkpoint's run), not the fresh id
// of the resumed run, which the user has not seen yet.
describe("workflowResumes keys that match no pause: the warning names the source run", () => {
  it("names the run passed as runId, the run the checkpoint belongs to", async () => {
    const runner = setup();
    const workflow = bookFlow();
    const first = await runner.run(workflow, { input: "x" });
    const run = await runner.resume(workflow, { input: "x", metadata: { workflowResumes: { "book:interrupt:1": "yes" } } }, { checkpoint: first.checkpoints.at(-1)!, runId: first.id });
    await flush();
    expect(run.id).not.toBe(first.id);
    expect(warnings.map((w) => w.message)).toEqual([`No pause in run ${first.id} has key book:interrupt:1. Waiting keys: book:interrupt:0.`]);
  });

  it("without runId, names the checkpoint resumed from, not the new run", async () => {
    const runner = setup();
    const workflow = bookFlow();
    const first = await runner.run(workflow, { input: "x" });
    const checkpoint = first.checkpoints.at(-1)!;
    const run = await resumeWith(runner, workflow, checkpoint, { "book:interrupt:1": "yes" });
    expect(warnings.map((w) => w.message)).toEqual([`No pause at checkpoint ${checkpoint.id} has key book:interrupt:1. Waiting keys: book:interrupt:0.`]);
    expect(warnings[0]!.message).not.toContain(run.id);
  });
});
