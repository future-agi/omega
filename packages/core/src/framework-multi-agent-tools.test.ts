// F-L07-03: two agents that bring different tools under one name each run their OWN tool.
// F-L07-04: in an app or workflow run with more than one agent, an agent without a
// `tools` key is offered no tools; `tools: "all"` is the explicit opt-in to every registered tool.
// Deterministic: a function model and in-process tools; no network.
import { describe, expect, it } from "vitest";
import { agent, createOmega, defineTeam, evalSuite, simulationScenario } from "./framework.js";
import { defineTool } from "./tools.js";
import { parseAgentSpec, validateAgentSpec } from "./schema.js";
import { functionModel } from "./testing.js";
import type { AgentSpec, JsonObject, ModelRequest } from "./types.js";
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

// Calls `lookup` once, then answers.
function lookupCaller() {
  return functionModel({
    id: "caller",
    respond: (request: ModelRequest) =>
      request.messages[request.messages.length - 1]?.role === "tool"
        ? "done"
        : { content: "", toolCalls: [{ id: "c1", name: "lookup", arguments: {} }] }
  });
}

const refund = defineTool({
  name: "refund",
  description: "issue a refund",
  inputSchema: { type: "object", properties: {} },
  execute: async () => "refunded"
});

// Records the registered tool names offered to each agent id. The ask tools an app offers an agent with other agents to
// ask (ask_agent, ask_agent_result) are left out: these tests are about the registered tools.
const ASK_TOOLS = new Set(["ask_agent", "ask_agent_result"]);
function offerRecorder(offered: Map<string, string[]>) {
  return functionModel({
    id: "recorder",
    respond: (request: ModelRequest) => {
      const agentId = (request as { agent?: { id?: string } }).agent?.id ?? "?";
      offered.set(agentId, (request.tools ?? []).map((tool) => tool.name).filter((name) => !ASK_TOOLS.has(name)));
      return `${agentId} ok`;
    }
  });
}

describe("per-agent tool resolution", () => {
  it("app.run of each agent executes that agent's own same-name tool", async () => {
    const seen: string[] = [];
    const a1 = agent({ id: "a1", name: "A1", instructions: "x", model: "caller", tools: [lookupTool("A", seen)] });
    const a2 = agent({ id: "a2", name: "A2", instructions: "x", model: "caller", tools: [lookupTool("B", seen)] });
    const app = createOmega({ providers: [lookupCaller()], agents: [a1, a2] });
    await app.run("a2", "go");
    await app.run("a1", "go");
    expect(seen).toEqual(["B", "A"]);
  });

  it("an agent registered again with a rebuilt tool runs the rebuilt tool", async () => {
    const seen: string[] = [];
    const app = createOmega({ providers: [lookupCaller()] });
    app.registerAgent(agent({ id: "a1", name: "A1", instructions: "x", model: "caller", tools: [lookupTool("old", seen)] }));
    app.registerAgent(agent({ id: "a1", name: "A1", instructions: "x", model: "caller", tools: [lookupTool("new", seen)] }));
    await app.run("a1", "go");
    expect(seen).toEqual(["new"]);
  });

  it("a workflow step that names a registered agent by id executes that agent's own same-name tool", async () => {
    const seen: string[] = [];
    const a1 = agent({ id: "a1", name: "A1", instructions: "x", model: "caller", tools: [lookupTool("A", seen)] });
    const a2 = agent({ id: "a2", name: "A2", instructions: "x", model: "caller", tools: [lookupTool("B", seen)] });
    const app = createOmega({ providers: [lookupCaller()], agents: [a1, a2] });
    const run = await app.runWorkflow(byIdWorkflow(["a2"]), "go");
    expect(run.status).toBe("succeeded");
    expect(seen).toEqual(["B"]);
  });

  it("a workflow that names two registered agents with different same-name tools is refused", async () => {
    const seen: string[] = [];
    const a1 = agent({ id: "a1", name: "A1", instructions: "x", model: "caller", tools: [lookupTool("A", seen)] });
    const a2 = agent({ id: "a2", name: "A2", instructions: "x", model: "caller", tools: [lookupTool("B", seen)] });
    const app = createOmega({ providers: [lookupCaller()], agents: [a1, a2] });
    await expect(app.runWorkflow(byIdWorkflow(["a1", "a2"]), "go")).rejects.toThrow(/^Tool already registered: lookup/);
    expect(seen).toEqual([]);
  });

  it("a step of a workflow step's child graph that names a registered agent by id executes that agent's own tool", async () => {
    const seen: string[] = [];
    const a1 = agent({ id: "a1", name: "A1", instructions: "x", model: "caller", tools: [lookupTool("A", seen)] });
    const a2 = agent({ id: "a2", name: "A2", instructions: "x", model: "caller", tools: [lookupTool("B", seen)] });
    const app = createOmega({ providers: [lookupCaller()], agents: [a1, a2] });
    const run = await app.runWorkflow(parentOf("workflow", byIdWorkflow(["a2"])), "go");
    expect(run.status).toBe("succeeded");
    expect(seen).toEqual(["B"]);
  });

  it("a step of a map step's child graph that names a registered agent by id executes that agent's own tool", async () => {
    const seen: string[] = [];
    const a1 = agent({ id: "a1", name: "A1", instructions: "x", model: "caller", tools: [lookupTool("A", seen)] });
    const a2 = agent({ id: "a2", name: "A2", instructions: "x", model: "caller", tools: [lookupTool("B", seen)] });
    const app = createOmega({ providers: [lookupCaller()], agents: [a1, a2] });
    const run = await app.runWorkflow(parentOf("map", byIdWorkflow(["a2"])), ["go"]);
    expect(run.status).toBe("succeeded");
    expect(seen).toEqual(["B"]);
  });

  it("a handoff hop to an agent executes the hop target's own same-name tool", async () => {
    const seen: string[] = [];
    const a1 = agent({ id: "a1", name: "A1", instructions: "x", model: "hand-to-a2", tools: [lookupTool("A", seen)], handoffs: ["a2"] });
    const a2 = agent({ id: "a2", name: "A2", instructions: "x", model: "caller", tools: [lookupTool("B", seen)] });
    const app = createOmega({ providers: [handoffCaller("hand-to-a2", "a2"), lookupCaller()], agents: [a1, a2] });
    const output = await app.run("a1", "go", { maxHandoffs: 1 });
    expect(output.metadata?.handoffChain).toEqual(["a1", "a2"]);
    expect(seen).toEqual(["B"]);
  });

  it("app.evaluate of an agent executes that agent's own same-name tool", async () => {
    const seen: string[] = [];
    const a1 = agent({ id: "a1", name: "A1", instructions: "x", model: "caller", tools: [lookupTool("A", seen)] });
    const a2 = agent({ id: "a2", name: "A2", instructions: "x", model: "caller", tools: [lookupTool("B", seen)] });
    const app = createOmega({ providers: [lookupCaller()], agents: [a1, a2] });
    await app.evaluate(evalSuite({ name: "own tool", cases: [{ input: "go" }] }), { agentId: "a2" });
    expect(seen).toEqual(["B"]);
  });

  it("app.simulate of an agent executes that agent's own same-name tool", async () => {
    const seen: string[] = [];
    const a1 = agent({ id: "a1", name: "A1", instructions: "x", model: "caller", tools: [lookupTool("A", seen)] });
    const a2 = agent({ id: "a2", name: "A2", instructions: "x", model: "caller", tools: [lookupTool("B", seen)] });
    const app = createOmega({ providers: [lookupCaller()], agents: [a1, a2] });
    await app.simulate(simulationScenario({ name: "own tool", persona: { id: "p" }, turns: [{ input: "go" }] }), { agentId: "a2" });
    expect(seen).toEqual(["B"]);
  });
});

// Hands off to `target` through the reserved omega_handoff tool on its first turn.
function handoffCaller(id: string, target: string) {
  return functionModel({
    id,
    respond: () => ({ content: "", toolCalls: [{ id: "h1", name: "omega_handoff", arguments: { agent: target, reason: "yours" } }] })
  });
}

// input -> one `workflow` or `map` step that runs `child` -> output.
function parentOf(kind: "workflow" | "map", child: AgentWorkflow): AgentWorkflow {
  return {
    id: `parent-${kind}`,
    name: `parent-${kind}`,
    nodes: [
      { id: "in", kind: "input" },
      { id: "sub", kind, config: { workflow: child as unknown as JsonObject } },
      { id: "out", kind: "output" }
    ],
    edges: [{ id: "e0", source: "in", target: "sub" }, { id: "e1", source: "sub", target: "out" }]
  };
}

// input -> one agent step per id, named by `config.agentId` -> output.
function byIdWorkflow(agentIds: readonly string[]): AgentWorkflow {
  const steps = agentIds.map((agentId, index) => ({ id: `s${index}`, kind: "agent" as const, config: { agentId } }));
  const ids = ["in", ...steps.map((step) => step.id), "out"];
  return {
    id: "by-id",
    name: "by-id",
    nodes: [{ id: "in", kind: "input" }, ...steps, { id: "out", kind: "output" }],
    edges: ids.slice(1).map((target, index) => ({ id: `e${index}`, source: ids[index]!, target }))
  };
}

describe("tools default in a multi-agent app", () => {
  it("app.run offers no tools to an agent without a tools key", async () => {
    const offered = new Map<string, string[]>();
    const triage = agent({ id: "triage", name: "Triage", instructions: "x", model: "recorder" });
    const billing = agent({ id: "billing", name: "Billing", instructions: "x", model: "recorder", tools: [refund] });
    const app = createOmega({ providers: [offerRecorder(offered)], agents: [triage, billing] });
    await app.run("triage", "hi");
    expect(offered.get("triage")).toEqual([]);
  });

  it("a team run offers no tools to an agent without a tools key", async () => {
    const offered = new Map<string, string[]>();
    const triage = agent({ id: "triage", name: "Triage", instructions: "x", model: "recorder" });
    const billing = agent({ id: "billing", name: "Billing", instructions: "x", model: "recorder", tools: [refund] });
    const app = createOmega({ providers: [offerRecorder(offered)] });
    const run = await app.runWorkflow(defineTeam({ name: "T", agents: [triage, billing] }), "hi");
    expect(run.status).toBe("succeeded");
    expect(offered.get("triage")).toEqual([]);
    expect(offered.get("billing")).toEqual(["refund"]);
  });

  it("tools: \"all\" offers every registered tool in a multi-agent app", async () => {
    const offered = new Map<string, string[]>();
    const triage = agent({ id: "triage", name: "Triage", instructions: "x", model: "recorder", tools: "all" });
    const billing = agent({ id: "billing", name: "Billing", instructions: "x", model: "recorder", tools: [refund] });
    const app = createOmega({ providers: [offerRecorder(offered)], agents: [triage, billing] });
    await app.run("triage", "hi");
    expect(offered.get("triage")).toEqual(["refund"]);
  });

  it("a plain spec with toolAccess: \"all\" offers every registered tool in a multi-agent app", async () => {
    const offered = new Map<string, string[]>();
    const triage: AgentSpec = { id: "triage", name: "Triage", instructions: "x", model: "recorder", toolAccess: "all" };
    const billing = agent({ id: "billing", name: "Billing", instructions: "x", model: "recorder", tools: [refund] });
    const app = createOmega({ providers: [offerRecorder(offered)], agents: [triage, billing] });
    await app.run("triage", "hi");
    expect(offered.get("triage")).toEqual(["refund"]);
  });

  it("a handoff hop offers no tools to a target without a tools key", async () => {
    const offered = new Map<string, string[]>();
    const triage = agent({ id: "triage", name: "Triage", instructions: "x", model: "hand-to-helper", tools: [], handoffs: ["helper"] });
    const helper = agent({ id: "helper", name: "Helper", instructions: "x", model: "recorder" });
    const billing = agent({ id: "billing", name: "Billing", instructions: "x", model: "recorder", tools: [refund] });
    const app = createOmega({ providers: [handoffCaller("hand-to-helper", "helper"), offerRecorder(offered)], agents: [triage, helper, billing] });
    const output = await app.run("triage", "hi", { maxHandoffs: 1 });
    expect(output.metadata?.handoffChain).toEqual(["triage", "helper"]);
    expect(offered.get("helper")).toEqual([]);
  });

  it("app.runJson offers no tools to an agent without a tools key", async () => {
    const offered = new Map<string, string[]>();
    const recorder = functionModel({
      id: "json-recorder",
      respond: (request: ModelRequest) => {
        offered.set("triage", (request.tools ?? []).map((tool) => tool.name));
        return "{\"ok\":true}";
      }
    });
    const triage = agent({ id: "triage", name: "Triage", instructions: "x", model: "json-recorder" });
    const billing = agent({ id: "billing", name: "Billing", instructions: "x", model: "json-recorder", tools: [refund] });
    const app = createOmega({ providers: [recorder], agents: [triage, billing] });
    await app.runJson("triage", "hi");
    expect(offered.get("triage")).toEqual([]);
  });

  it("a workflow whose child graph runs a second agent offers no tools to a parent step's agent without a tools key", async () => {
    const offered = new Map<string, string[]>();
    const triage = agent({ id: "triage", name: "Triage", instructions: "x", model: "recorder" });
    // The child graph's only step is an inline billing agent; the parent's first step is triage.
    const billing: JsonObject = { id: "billing", name: "Billing", instructions: "x", model: "recorder", tools: ["refund"] };
    const child: AgentWorkflow = {
      id: "child",
      name: "child",
      nodes: [{ id: "in", kind: "input" }, { id: "s0", kind: "agent", config: { agent: billing } }, { id: "out", kind: "output" }],
      edges: [{ id: "e0", source: "in", target: "s0" }, { id: "e1", source: "s0", target: "out" }]
    };
    const graph: AgentWorkflow = {
      id: "parent",
      name: "parent",
      nodes: [
        { id: "in", kind: "input" },
        { id: "first", kind: "agent", config: { agentId: "triage" } },
        { id: "sub", kind: "workflow", config: { workflow: child as unknown as JsonObject } },
        { id: "out", kind: "output" }
      ],
      edges: [{ id: "e0", source: "in", target: "first" }, { id: "e1", source: "first", target: "sub" }, { id: "e2", source: "sub", target: "out" }]
    };
    const app = createOmega({ providers: [offerRecorder(offered)], tools: [refund], agents: [triage] });
    const run = await app.runWorkflow(graph, "hi");
    expect(run.status).toBe("succeeded");
    expect(offered.get("billing")).toEqual(["refund"]);
    expect(offered.get("triage")).toEqual([]);
  });

  it("a single-agent app keeps offering every registered tool to an agent without a tools key", async () => {
    const offered = new Map<string, string[]>();
    const solo = agent({ id: "solo", name: "Solo", instructions: "x", model: "recorder" });
    const app = createOmega({ providers: [offerRecorder(offered)], tools: [refund], agents: [solo] });
    await app.run("solo", "hi");
    expect(offered.get("solo")).toEqual(["refund"]);
  });

  it("validateAgentSpec warns on a missing tools key and accepts tools: \"all\"", () => {
    const base: AgentSpec = { id: "a", name: "A", instructions: "x", model: "echo" };
    const missing = validateAgentSpec(base);
    expect(missing.ok).toBe(true);
    expect(missing.warnings).toEqual([expect.objectContaining({ path: "$.tools" })]);
    const all = validateAgentSpec({ ...base, tools: "all" });
    expect(all).toEqual({ ok: true, issues: [] });
  });

  it("a spec that sets toolAccess: \"all\" together with a tools list is refused", async () => {
    const both: AgentSpec = { id: "both", name: "Both", instructions: "x", model: "echo", tools: ["refund"], toolAccess: "all" };
    expect(validateAgentSpec(both).issues).toEqual([expect.objectContaining({ path: "$.toolAccess" })]);
    expect(() => createOmega({ tools: [refund], agents: [both] })).toThrow(/toolAccess "all" cannot be set together with a tools list/);
  });

  it("parseAgentSpec reads a spec file's tools: \"all\" as toolAccess: \"all\"", () => {
    const parsed = parseAgentSpec({ id: "a", name: "A", instructions: "x", model: "echo", tools: "all" });
    expect(parsed).toEqual({ id: "a", name: "A", instructions: "x", model: "echo", toolAccess: "all" });
  });
});

describe("unregistering a registered agent's inline tool", () => {
  it("a workflow step that names a registered agent does not run its inline tool after unregister", async () => {
    const seen: string[] = [];
    const a2 = agent({ id: "a2", name: "A2", instructions: "x", model: "caller", tools: [lookupTool("B", seen)] });
    const app = createOmega({ providers: [lookupCaller()], agents: [a2] });
    expect(app.tools.unregister("lookup")).toBe(true);
    const settled = await app.runWorkflow(byIdWorkflow(["a2"]), "go").then((run) => run.status, () => "rejected");
    expect(seen).toEqual([]);
    expect(settled).not.toBe("succeeded");
  });

  it("ask tools stay offered after an inline tool is unregistered mid-run", async () => {
    const x = defineTool({ name: "x", description: "x", inputSchema: { type: "object", properties: {} }, execute: async () => "x ran" });
    const keep = defineTool({ name: "keep", description: "keep", inputSchema: { type: "object", properties: {} }, execute: async () => "kept" });
    const offeredByTurn: string[][] = [];
    const model = functionModel({
      id: "asker",
      respond: (request: ModelRequest) => {
        offeredByTurn.push((request.tools ?? []).map((tool) => tool.name));
        return request.messages.some((message) => message.role === "tool")
          ? "done"
          : { content: "", toolCalls: [{ id: "k1", name: "keep", arguments: {} }] };
      }
    });
    const a1 = agent({ id: "a1", name: "A1", instructions: "x", model: "asker", tools: [x, keep] });
    const a2 = agent({ id: "a2", name: "A2", instructions: "x", model: "asker" });
    const app = createOmega({ providers: [model], agents: [a1, a2] });
    await app.run("a1", "go", { onToolResult: () => { app.tools.unregister("x"); } });
    expect(offeredByTurn).toHaveLength(2);
    expect(offeredByTurn[0]).toContain("ask_agent");
    expect(offeredByTurn[1]).toContain("ask_agent");
  });

  it("a workflow-carried agent's inline tool is registered again for each run", async () => {
    const seen: string[] = [];
    const c = agent({ id: "c", name: "C", instructions: "x", model: "caller", tools: [lookupTool("C", seen)] });
    const app = createOmega({ providers: [lookupCaller()] });
    const first = await app.runWorkflow(byIdWorkflow(["c"]), "go", { agents: [c] });
    expect(app.tools.unregister("lookup")).toBe(true);
    const second = await app.runWorkflow(byIdWorkflow(["c"]), "go", { agents: [c] });
    expect(first.status).toBe("succeeded");
    expect(second.status).toBe("succeeded");
    expect(seen).toEqual(["C", "C"]);
  });
});
