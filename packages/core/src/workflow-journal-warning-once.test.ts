import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OmegaRuntime, ToolRegistry, defineTool, workflowInterrupt } from "./index.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";

const CODE = "OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT";
const WARNED = Symbol.for("omega.workflowToolJournalWarned");
const holder = globalThis as unknown as Record<symbol, unknown>;

let seen: string[] = [];
const listener = (warning: Error & { code?: string }) => { if (warning.code === CODE) seen.push(warning.message); };
let saved: unknown;

beforeEach(() => { seen = []; saved = holder[WARNED]; delete holder[WARNED]; process.on("warning", listener); });
afterEach(() => { process.off("warning", listener); holder[WARNED] = saved; });

describe("the absent tool journal warning", () => {
  it("is emitted once per process across two pausing runs and a resume", async () => {
    const tools = new ToolRegistry().register(defineTool({
      name: "ask_tool", description: "Asks.", inputSchema: { type: "object", properties: {} },
      execute() { return { answer: workflowInterrupt("ok?") }; }
    }));
    const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) });
    const workflow: AgentWorkflow = {
      id: "j", name: "J", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [{ id: "input", kind: "input" }, { id: "ask", kind: "tool", config: { tool: "ask_tool", arguments: {} } }, { id: "final", kind: "output", config: { inputFrom: "nodes.ask.content" } }],
      edges: [{ id: "i-a", source: "input", target: "ask" }, { id: "a-f", source: "ask", target: "final" }]
    };
    const one = await runner.run(workflow, { input: "a" });
    const two = await runner.run(workflow, { input: "b" });
    expect(one.status).toBe("waiting");
    expect(two.status).toBe("waiting");
    await runner.resume(workflow, { input: "a", metadata: { workflowResumes: { "ask:interrupt:0": "y" } } }, { checkpoint: one.checkpoints.at(-1)! });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^tool calls re-run on resume: no durable tool journal\. /);
  });
});
