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

describe("the absent tool journal warning text", () => {
  it("says what to do and where the docs are, under the same code", async () => {
    const tools = new ToolRegistry().register(defineTool({
      name: "ask_tool", description: "Asks.", inputSchema: { type: "object", properties: {} },
      execute() { return { answer: workflowInterrupt("ok?") }; }
    }));
    const workflow: AgentWorkflow = {
      id: "j", name: "J", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [{ id: "input", kind: "input" }, { id: "ask", kind: "tool", config: { tool: "ask_tool", arguments: {} } }, { id: "final", kind: "output", config: { inputFrom: "nodes.ask.content" } }],
      edges: [{ id: "i-a", source: "input", target: "ask" }, { id: "a-f", source: "ask", target: "final" }]
    };
    await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) }).run(workflow, { input: "a" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("tool calls re-run on resume: no durable tool journal.");
    expect(seen[0]).toContain("Set up a tool journal, or move effects after the last workflowInterrupt() call;");
    expect(seen[0]).toContain("see https://docs.futureagi.com/docs/omega/orchestration/workflows-execution#pause-inside-a-tool-step");
  });
});
