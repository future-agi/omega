// More resume keys: answers for several calls of one waiting tool step in one bag, and the tool step's own id.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OmegaRuntime, ToolRegistry, defineTool, workflowInterrupt } from "./index.js";
import type { JsonValue } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";

const CODE = "OMEGA_WORKFLOW_RESUME_KEY_UNMATCHED";
let warnings: string[] = [];
const listener = (warning: Error & { code?: string }) => { if (warning.code === CODE) warnings.push(warning.message); };
beforeEach(() => { warnings = []; process.on("warning", listener); });
afterEach(() => { process.off("warning", listener); });
const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

const workflow: AgentWorkflow = {
  id: "booking", name: "Booking", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "book", kind: "tool", config: { tool: "book_trip", arguments: {} } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.book.content" } }
  ],
  edges: [{ id: "i-b", source: "input", target: "book" }, { id: "b-f", source: "book", target: "final" }]
};
function runner() {
  const tools = new ToolRegistry().register(defineTool({
    name: "book_trip", description: "Books a trip after two answers.", inputSchema: { type: "object", properties: {} },
    execute: () => ({ first: workflowInterrupt("dates ok?") as JsonValue, second: workflowInterrupt("pay?") as JsonValue })
  }));
  return new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) });
}

describe("workflowResumes keys for a waiting tool step", () => {
  it("does not warn when one resume answers the waiting call and the next one", async () => {
    const run = runner();
    const first = await run.run(workflow, { input: "x" });
    const resumed = await run.resume(workflow, { input: "x", metadata: { workflowResumes: { "book:interrupt:0": "yes", "book:interrupt:1": "card" } } }, { checkpoint: first.checkpoints.at(-1)! });
    await flush();
    expect(resumed.status).toBe("succeeded");
    expect(warnings).toEqual([]);
  });

  it("warns for the tool step's own id, which answers none of its pauses", async () => {
    const run = runner();
    const first = await run.run(workflow, { input: "x" });
    const resumed = await run.resume(workflow, { input: "x", metadata: { workflowResumes: { book: "yes" } } }, { checkpoint: first.checkpoints.at(-1)! });
    await flush();
    expect(resumed.status).toBe("waiting");
    expect(warnings).toEqual([`No pause at checkpoint ${first.checkpoints.at(-1)!.id} has key book. Waiting keys: book:interrupt:0.`]);
  });
});
