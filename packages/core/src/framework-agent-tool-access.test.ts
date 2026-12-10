// LOW-5 and LOW-6 of the R1-core-runtime verify. `agent({ ...spec })` keeps a spec's `toolAccess: "all"`
// (DefineAgentOptions has the field), so the agent it builds is still offered every tool next to other
// agents; with a `tools` list as well it is refused, as the spec is. A prototype view of an app
// (`Object.create(app)`, as Studio's conversation apps are) runs each registered agent with that agent's own
// same-name tool, as the app does. Deterministic: function models and in-process tools; no network.
import { describe, expect, it } from "vitest";
import { agent, createOmega, type OmegaApp } from "./framework.js";
import { defineTool } from "./tools.js";
import { parseAgentSpec } from "./schema.js";
import { functionModel } from "./testing.js";
import type { ModelRequest } from "./types.js";
import type { AgentWorkflow } from "./workflow.js";

function lookupTool(label: string, seen: string[]) {
  return defineTool({
    name: "lookup",
    description: `lookup ${label}`,
    inputSchema: { type: "object", properties: {} },
    execute: async () => {
      seen.push(label);
      return label;
    }
  });
}

function lookupCaller() {
  return functionModel({
    id: "caller",
    respond: (request: ModelRequest) =>
      request.messages[request.messages.length - 1]?.role === "tool"
        ? "done"
        : { content: "", toolCalls: [{ id: "c1", name: "lookup", arguments: {} }] }
  });
}

const refund = defineTool({ name: "refund", description: "issue a refund", inputSchema: { type: "object", properties: {} }, execute: async () => "refunded" });

describe("agent({ ...spec }) keeps toolAccess (verify LOW-5)", () => {
  it("an agent built from a spread spec with toolAccess: \"all\" is offered every tool next to other agents", async () => {
    const spec = parseAgentSpec({ id: "triage", name: "Triage", instructions: "x", model: "recorder", tools: "all" });
    expect(spec.toolAccess).toBe("all");
    const triage = agent({ ...spec });
    expect(triage.spec.toolAccess).toBe("all");
    expect(triage.spec.tools).toBeUndefined();
    const offered: string[][] = [];
    const recorder = functionModel({ id: "recorder", respond: (request: ModelRequest) => { offered.push((request.tools ?? []).map((tool) => tool.name)); return "ok"; } });
    const billing = agent({ id: "billing", name: "Billing", instructions: "x", model: "recorder", tools: [refund] });
    const app = createOmega({ providers: [recorder], agents: [triage, billing] });
    await app.run("triage", "refund my order");
    expect(offered[0]).toEqual(["refund", "ask_agent", "ask_agent_result"]); // and the ask tools of an app with other agents
  });

  it("toolAccess: \"all\" together with a tools list is refused by agent(), as the spec is", () => {
    const spec = parseAgentSpec({ id: "triage", name: "Triage", instructions: "x", model: "echo", tools: "all" });
    expect(() => agent({ ...spec, tools: ["refund"] })).toThrow(/toolAccess "all" cannot be set together with a tools list/);
  });
});

describe("prototype views of an app (verify LOW-6)", () => {
  it("Object.create(app).run of each agent executes that agent's own same-name tool", async () => {
    const seen: string[] = [];
    const a1 = agent({ id: "a1", name: "A1", instructions: "x", model: "caller", tools: [lookupTool("A", seen)] });
    const a2 = agent({ id: "a2", name: "A2", instructions: "x", model: "caller", tools: [lookupTool("B", seen)] });
    const app = createOmega({ providers: [lookupCaller()], agents: [a1, a2] });
    const view = Object.create(app) as OmegaApp;
    await view.run("a2", "go");
    await view.run("a1", "go");
    expect(seen).toEqual(["B", "A"]);
  });

  it("a workflow step that names an agent by id, run through a prototype view, executes that agent's own tool", async () => {
    const seen: string[] = [];
    const a1 = agent({ id: "a1", name: "A1", instructions: "x", model: "caller", tools: [lookupTool("A", seen)] });
    const a2 = agent({ id: "a2", name: "A2", instructions: "x", model: "caller", tools: [lookupTool("B", seen)] });
    const app = createOmega({ providers: [lookupCaller()], agents: [a1, a2] });
    const view = Object.create(app) as OmegaApp;
    // A raw graph whose agent step names a2 by id (config.agentId), as framework-multi-agent-tools.test.ts builds it.
    const workflow: AgentWorkflow = {
      id: "by-id",
      name: "by-id",
      nodes: [{ id: "in", kind: "input" }, { id: "s0", kind: "agent", config: { agentId: "a2" } }, { id: "out", kind: "output" }],
      edges: [{ id: "e0", source: "in", target: "s0" }, { id: "e1", source: "s0", target: "out" }]
    };
    const run = await view.runWorkflow(workflow, "go");
    expect(run.status).toBe("succeeded");
    expect(seen).toEqual(["B"]);
  });
});
