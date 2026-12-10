import { afterEach, describe, expect, it, vi } from "vitest";
import * as toolAllowlist from "./agent-tool-allowlist.js";
import { createOmega } from "./framework.js";
import { functionModel } from "./testing.js";
import { defineTool } from "./tools.js";
import type { AgentSpec, JsonObject } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowNode } from "./workflow.js";

// Deterministic dispatch counts, not timings. The real runtime and function provider still run.
afterEach(() => vi.restoreAllMocks());

function spec(id: string, access: Partial<AgentSpec> = {}): AgentSpec {
  return { id, name: id, instructions: "Answer ok.", model: "recorder", ...access };
}

function fixture(agents: AgentSpec[] = []) {
  const offered: string[][] = [];
  const app = createOmega({
    agents,
    providers: [functionModel({
      id: "recorder",
      respond: (request) => {
        offered.push((request.tools ?? []).map((tool) => tool.name));
        return "ok";
      }
    })],
    tools: [defineTool({
      name: "lookup",
      description: "Local fixture tool",
      inputSchema: { type: "object", properties: {} },
      execute: async () => "found"
    })]
  });
  return { app, offered, runSpy: vi.spyOn(app.runtime, "run") };
}

function graph(nodes: AgentWorkflowNode[], shape: "chain" | "fanout" = "chain"): AgentWorkflow {
  const ids = ["in", ...nodes.map((node) => node.id), "out"];
  return {
    id: `classification-${shape}`,
    name: "Classification fixture",
    nodes: [{ id: "in", kind: "input" }, ...nodes, { id: "out", kind: "output" }],
    edges: shape === "chain"
      ? ids.slice(1).map((target, index) => ({ id: `e${index}`, source: ids[index]!, target }))
      : nodes.flatMap((node, index) => [
        { id: `in-${index}`, source: "in", target: node.id },
        { id: `out-${index}`, source: node.id, target: "out" }
      ])
  };
}

function agentNode(agent: AgentSpec, inline = false): AgentWorkflowNode {
  return { id: agent.id, kind: "agent", config: inline ? { agent: agent as unknown as JsonObject } : { agentId: agent.id } };
}

describe("workflow dispatch classification", () => {
  for (const shape of ["chain", "fanout"] as const) {
    it.each([8, 32])(`${shape} with %i registered agents performs zero classification flattenings`, async (count) => {
      const agents = Array.from({ length: count }, (_, index) => spec(`a${index}`));
      const { app, offered, runSpy } = fixture(agents);
      const workflow = graph(agents.map((agent) => agentNode(agent)), shape);
      const flatten = vi.spyOn(toolAllowlist, "workflowAgentSteps");
      const result = await new AgentWorkflowRunner({ runtime: app.runtime, agents }).run(workflow, { input: "go" });

      expect(result.status).toBe("succeeded");
      expect(result.steps.map((step) => step.nodeId)).toEqual(workflow.nodes.map((node) => node.id));
      expect(result.steps.filter((step) => step.kind === "agent").map((step) => (step.output as JsonObject).content)).toEqual(Array(count).fill("ok"));
      expect(result.checkpoints.map((checkpoint) => checkpoint.phase)).toEqual([
        ...Array(shape === "chain" ? count + 2 : 3).fill("after_superstep"), "finished"
      ]);
      expect(offered).toEqual(Array.from({ length: count }, () => []));
      expect(runSpy).toHaveBeenCalledTimes(count);
      for (const [agent, , options] of runSpy.mock.calls) {
        expect(agent.tools).toEqual([]);
        expect(options?.strictToolAllowlist).toBe(true);
      }
      // Direct runner: unlike app.prepareWorkflowRun, only classification calls this helper.
      expect(flatten).toHaveBeenCalledTimes(0);
    });
  }

  it.each([
    { name: "omitted tools", access: {}, tools: [], strict: true, offered: [] },
    { name: "explicit empty tools", access: { tools: [] }, tools: [], strict: true, offered: [] },
    { name: "all tools opt-in", access: { toolAccess: "all" as const }, tools: undefined, strict: undefined, offered: ["lookup"] }
  ])("preserves runtime options for $name with multiple registered agents", async ({ access, tools, strict, offered: expected }) => {
    const agents = [spec("primary", access), spec("unused")];
    const { app, offered, runSpy } = fixture(agents);
    const result = await new AgentWorkflowRunner({ runtime: app.runtime, agents }).run(graph([agentNode(agents[0]!)]), { input: "go" });
    expect(result.status).toBe("succeeded");
    expect(offered).toEqual([expected]);
    expect(runSpy.mock.calls[0]?.[0].tools).toEqual(tools);
    expect(runSpy.mock.calls[0]?.[2]?.strictToolAllowlist).toBe(strict);
  });

  for (const registered of [0, 1]) {
    it.each([false, true])(`keeps ${registered}-registry inline fallback with nested=%s`, async (nested) => {
      const first = spec("first");
      const second = spec("second", { tools: [] });
      const agents = registered === 1 ? [first] : [];
      const { app, offered, runSpy } = fixture(agents);
      const child = graph([agentNode(second, true)]);
      const workflow = graph([
        agentNode(first, registered === 0),
        nested
          ? { id: "child", kind: "workflow", config: { workflow: child as unknown as JsonObject } }
          : agentNode(second, true)
      ]);
      const flatten = vi.spyOn(toolAllowlist, "workflowAgentSteps");
      const result = await new AgentWorkflowRunner({ runtime: app.runtime, agents }).run(workflow, { input: "go" });
      expect(result.status).toBe("succeeded");
      expect(offered).toEqual([[], []]);
      expect(runSpy.mock.calls[0]?.[0].tools).toEqual([]);
      expect(runSpy.mock.calls[0]?.[2]?.strictToolAllowlist).toBe(true);
      expect(flatten).toHaveBeenCalledWith(workflow);
    });

    it(`keeps ${registered}-registry single-agent missing-tools behavior`, async () => {
      const solo = spec("solo");
      const agents = registered === 1 ? [solo] : [];
      const { app, offered, runSpy } = fixture(agents);
      const result = await new AgentWorkflowRunner({ runtime: app.runtime, agents }).run(graph([agentNode(solo, registered === 0)]), { input: "go" });
      expect(result.status).toBe("succeeded");
      expect(offered).toEqual([["lookup"]]);
      expect(runSpy.mock.calls[0]?.[0].tools).toBeUndefined();
      expect(runSpy.mock.calls[0]?.[2]?.strictToolAllowlist).toBeUndefined();
    });
  }

  it("observes app registration after graph construction and an earlier run", async () => {
    const solo = spec("solo");
    const workflow = graph([agentNode(solo)]);
    const { app, offered, runSpy } = fixture([solo]);
    expect((await app.runWorkflow(workflow, "before registration")).status).toBe("succeeded");
    app.registerAgent(spec("late"));
    expect((await app.runWorkflow(workflow, "after registration")).status).toBe("succeeded");
    expect(offered).toEqual([["lookup"], ["ask_agent", "ask_agent_result"]]); // with a peer registered, an app-registered step is offered the ask tools, as on app.run
    expect(runSpy.mock.calls.map(([, , options]) => options?.strictToolAllowlist)).toEqual([undefined, undefined]) // the step is held to the ask tools by its tools list;
  });

  it("still runs runtime validation after the registry short circuit", async () => {
    const invalid = spec("invalid", { tools: [], toolAccess: "all" });
    const { app, offered, runSpy } = fixture();
    const result = await new AgentWorkflowRunner({ runtime: app.runtime, agents: [invalid, spec("other")] })
      .run(graph([agentNode(invalid)]), { input: "go" });
    expect(result.status).toBe("failed");
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(offered).toEqual([]);
    expect(result.steps.find((step) => step.nodeId === "invalid")?.error).toMatch(/toolAccess "all" cannot be set together with a tools list/);
  });
});
