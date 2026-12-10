import { describe, expect, it } from "vitest";
import { defineTool, OmegaRuntime, ProviderRegistry, ToolRegistry, type AgentSpec, type ModelProvider, type ToolResult } from "@omega/core";
import { createToolCapableElasticMemberRunner, createToolCapableSocietyMemberRunner } from "../society/tool-member-runner.js";
import { backgroundToolCallBudget } from "./background-tool-call-budget.js";
import { delegatedToolCallBudget } from "./delegated-tool-call-budget.js";
import { createTurnToolCallBudget } from "./turn-tool-call-budget.js";

describe("delegated finalization capacity", () => {
  it("bounds mixed real background, elastic and fixed member runtimes on one captured ledger", async () => {
    let batch = 0;
    const provider: ModelProvider = {
      id: "mixed-budget", supports: ["text"],
      async generate(request) {
        if (request.toolChoice === "none" || request.messages.some((message) => message.role === "tool")) {
          return { content: "bounded artifact" };
        }
        const current = ++batch;
        return { content: "reading", toolCalls: Array.from({ length: 12 }, (_, index) => ({
          id: `call-${current}-${index}`, name: "probe", arguments: {},
        })) };
      },
    };
    let executed = 0;
    const probe = defineTool({ name: "probe", description: "read fixture", inputSchema: { type: "object" },
      // A read tool defined in code: its read-only claim counts for a member, a bare one would not.
      annotations: { readOnly: true, provenance: { kind: "local", source: "delegated-tool-call-budget.test" } }, execute: () => { executed += 1; return { ok: true }; } });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(probe) });
    const agent: AgentSpec = { id: "parent", name: "Parent", model: provider.id, instructions: "Read fixture.", tools: [probe.name] };
    const oldTurn = createTurnToolCallBudget(32);
    oldTurn.claim(2); // root status and dispatch
    let activeTurn = oldTurn;
    const settled: ToolResult[] = [];
    const common = { runtime, baseAgent: agent, tools: [probe], sessionId: "mixed", workspaceId: "fixture" };
    const elastic = createToolCapableElasticMemberRunner({ ...common, toolCallBudget: delegatedToolCallBudget(activeTurn)!,
      onToolResult: ({ result }) => { settled.push(result); } });
    const fixed = createToolCapableSocietyMemberRunner({ ...common, toolCallBudget: delegatedToolCallBudget(activeTurn)!,
      onToolResult: ({ result }) => { settled.push(result); } });
    const backgroundBudget = backgroundToolCallBudget(activeTurn)!;
    activeTurn = createTurnToolCallBudget(32);
    await Promise.all([
      runtime.run(agent, { input: "background read" }, { toolCallBudget: backgroundBudget, onToolResult: (result) => { settled.push(result); } }),
      elastic({ question: "inspect fixture", unit: { id: "elastic", subtask: "read fixture" }, priorKnowledge: "" }),
      fixed({ societyId: "society", assignee: "reader", subtaskId: "fixed", objective: "read fixture", meshInbox: "",
        context: { subtask: { id: "fixed", role: "researcher", successCriterion: "read", dependsOn: [] },
          dependencyContext: "", recalledMemory: "", adoptedCapabilities: "" } }),
    ]);
    expect(executed).toBe(22);
    expect(settled).toHaveLength(36);
    expect(settled.filter((result) => result.metadata?.runtimeSharedToolCallBudgetDenied === true)).toHaveLength(14);
    expect(oldTurn.snapshot()).toEqual({ limit: 32, admitted: 24, remaining: 8, deniedResultCount: 14 });
    expect(activeTurn.snapshot()).toMatchObject({ admitted: 0, remaining: 32 });
    await runtime.run(agent, { input: "parent inspection" }, { toolCallBudget: oldTurn });
    expect(executed).toBe(30); // plus the two parent coordination admissions
    expect(oldTurn.snapshot()).toEqual({ limit: 32, admitted: 32, remaining: 0, deniedResultCount: 18 });
    expect(backgroundBudget.claim(1).admitted).toBe(0);
    expect(delegatedToolCallBudget(oldTurn)!.claim(1).admitted).toBe(0);
  });

  it("preserves an explicit strict lane policy without adding another reserve", () => {
    const turn = createTurnToolCallBudget(32);
    const strictLane = turn.withReservedRemainingAndAdmissionLimit(4, 3);
    expect(delegatedToolCallBudget(turn, strictLane)).toBe(strictLane);
    expect(delegatedToolCallBudget(turn, strictLane)!.claim(10)).toEqual({ admitted: 3, remaining: 0 });
    expect(turn.snapshot()).toMatchObject({ admitted: 3, remaining: 29 });
    expect(delegatedToolCallBudget(undefined)).toBeUndefined();
  });
});
