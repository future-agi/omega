import { describe, expect, it } from "vitest";
import { defineTool, OmegaRuntime, ProviderRegistry, ToolRegistry, type AgentSpec, type ModelProvider, type ModelRequest, type ModelResponse, type ToolResult } from "@omega/core";
import { createToolCapableElasticMemberRunner, createToolCapableSocietyMemberRunner } from "../society/tool-member-runner.js";
import { elasticMemberToolEventId, elasticMemberToolEventToToolResult, societyMemberToolEventId, societyMemberToolEventToToolResult } from "./elastic-member-tool-events.js";
import { buildChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { decideOrganismWorkflowChoice } from "./organism-workflow-choice.js";

function receipt(results: readonly ToolResult[]) {
  return buildChatWorkflowTurnReceipt({
    choice: decideOrganismWorkflowChoice({ text: "Inspect the assigned evidence" }),
    route: { routeMode: "auto", source: "auto" }, run: { toolResults: [...results] },
  }).execution.memberTools ?? [];
}

function fixture(family: "elastic" | "society", mode: "failure" | "denied" | "one-plan" = "failure") {
  const bodies: number[] = [];
  const results: ToolResult[] = [];
  const plannedIds: string[] = [];
  const provider: ModelProvider = {
    id: "reused-response-call-ids", supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const observed = request.messages.filter(message => message.role === "tool").length;
      if (observed >= 2) return { content: "Recorded the available observation and the later failure." };
      const steps = mode === "one-plan" ? [1, 2] : [observed + 1];
      return { content: "Inspecting the next observation.", toolCalls: steps.map(step => ({ id: "call_0", name: "probe", arguments: { step } })) };
    },
  };
  const probe = defineTool({
    name: "probe", description: "An in-process read-only test observation", inputSchema: { type: "object" },
    // A tool defined in code: a member takes its read-only claim; a bare claim would not count.
    annotations: { readOnly: true, risk: "low", provenance: { kind: "local", source: "member-observation-identity.test" } },
    execute: args => {
      const step = Number((args as { step: number }).step); bodies.push(step);
      if (step === 2) throw new Error("Second physical probe failed");
      return { observed: step };
    },
  });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(probe) });
  const baseAgent: AgentSpec = { id: "member-root", name: "Member identity test", model: provider.id, instructions: "Use the read-only probe and report its result.", tools: ["probe"] };
  let admitted = false;
  const common = { runtime, baseAgent, tools: [probe], sessionId: "member-identity", workspaceId: "in-process-fixture",
    ...(mode === "denied" ? { toolCallBudget: { claim: (requested: number) => {
      const count = admitted ? 0 : requested; admitted = true; return { admitted: count, remaining: 0 };
    } } } : {}) };
  const run = family === "elastic"
    ? (() => {
      const member = createToolCapableElasticMemberRunner({ ...common,
        onToolCall: event => { plannedIds.push(elasticMemberToolEventId(event)); },
        onToolResult: event => { results.push(elasticMemberToolEventToToolResult(event)); } });
      return () => member({ question: "Observe two ordered probes", unit: { id: "u0", subtask: "Inspect the evidence" } });
    })()
    : (() => {
      const member = createToolCapableSocietyMemberRunner({ ...common,
        onToolCall: event => { plannedIds.push(societyMemberToolEventId(event)); },
        onToolResult: event => { results.push(societyMemberToolEventToToolResult(event)); } });
      return () => member({ societyId: "fixed", assignee: "u0", subtaskId: "inspect", objective: "Observe two ordered probes", meshInbox: "",
        context: { subtask: { id: "inspect", role: "researcher", successCriterion: "Report observed outcomes", dependsOn: [] }, dependencyContext: "", recalledMemory: "", adoptedCapabilities: "" } });
    })();
  return { run, results, bodies, plannedIds };
}

describe("host member observation identity", () => {
  it.each(["elastic", "society"] as const)("preserves later failed %s results when provider IDs repeat across responses", async family => {
    const f = fixture(family); await f.run();
    expect(f.bodies).toEqual([1, 2]); // Count actual test tool bodies, not result callbacks.
    expect(f.results.map(result => result.ok)).toEqual([true, false]);
    expect(receipt(f.results).map(result => result.ok)).toEqual([true, false]);
    expect(new Set(f.results.map(result => result.id)).size).toBe(2);
    expect(f.results.map(result => result.id)).toEqual(f.plannedIds);
    expect(receipt([...f.results, f.results[0]!])).toHaveLength(2); // Same observation is still deduplicated.
    for (const result of f.results) expect(result.metadata?.[family === "elastic" ? "elasticMember" : "societyMember"]).toMatchObject({
      identityScope: "runtime-plan-entry", identity: { runId: expect.any(String), turn: expect.any(Number), callIndex: 0, callId: "call_0" },
    });
    expect(f.results[1]?.error).toContain("Second physical probe failed");
  });

  it.each(["elastic", "society"] as const)("keeps a denied %s observation without counting it as physical execution", async family => {
    const f = fixture(family, "denied"); await f.run();
    expect(f.bodies).toEqual([1]);
    expect(f.results.map(result => result.ok)).toEqual([true, false]);
    expect(receipt(f.results).map(result => result.ok)).toEqual([true, false]);
  });

  it.each(["elastic", "society"] as const)("separates repeated %s member invocations under the same session/member IDs", async family => {
    const f = fixture(family); await f.run(); await f.run();
    expect(f.bodies).toEqual([1, 2, 1, 2]);
    expect(receipt(f.results).map(result => result.ok)).toEqual([true, false, true, false]);
    expect(new Set(f.results.map(result => result.id)).size).toBe(4);
  });

  it.each(["elastic", "society"] as const)("separates distinct %s plan entries even if one response repeats its call ID", async family => {
    const f = fixture(family, "one-plan"); await f.run();
    expect(f.bodies).toEqual([1, 2]);
    expect(receipt(f.results).map(result => result.ok)).toEqual([true, false]);
    expect(new Set(f.results.map(result => result.id)).size).toBe(2);
    expect(f.results.map(result => result.id)).toEqual(f.plannedIds);
  });
});
