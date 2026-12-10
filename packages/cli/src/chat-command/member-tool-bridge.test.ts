import { expect, it } from "vitest";
import { defineTool, OmegaRuntime, ProviderRegistry, ToolRegistry, type ModelProvider } from "@omega/core";
import { createChatCommandMemberToolBridge } from "./member-tool-bridge.js";
import { createTurnToolCallBudget } from "../chat/turn-tool-call-budget.js";

it("forwards explicitly supplied fixed and elastic budgets through the configured classic bridge", async () => {
  const provider: ModelProvider = { id: "classic-budget", supports: ["text"], generate: async (request) => {
    if (request.toolChoice === "none" || request.messages.some((message) => message.role === "tool")) return { content: "Evidence read." };
    return { content: "", toolCalls: [1, 2, 3].map((i) => ({ id: `read-${i}`, name: "probe", arguments: {} })) };
  } };
  let executed = 0;
  const probe = defineTool({ name: "probe", description: "Read fixture", inputSchema: { type: "object" },
    annotations: { readOnly: true, provenance: { kind: "local" } }, execute: () => { executed++; return { read: true }; } });
  const bridge = createChatCommandMemberToolBridge();
  bridge.configure({
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(probe) }),
    baseAgent: { id: "parent", name: "Parent", model: provider.id, instructions: "Read fixture", tools: [probe.name] },
    tools: [probe], sessionId: "bridge", workspaceId: "fixture",
  });
  const fixedBudget = createTurnToolCallBudget(1);
  const elasticBudget = createTurnToolCallBudget(1);
  const fixed = bridge.createSocietyMemberRunner({ toolCallBudget: fixedBudget })!;
  const elastic = bridge.createElasticMemberRunner({ toolCallBudget: elasticBudget })!;
  const fixedInput = { societyId: "society", assignee: "reader", subtaskId: "read", objective: "Read", meshInbox: "",
    context: { subtask: { id: "read", role: "researcher", successCriterion: "Read", dependsOn: [] },
      dependencyContext: "", recalledMemory: "", adoptedCapabilities: "" } };
  await fixed(fixedInput);
  await elastic({ question: "Read", unit: { id: "elastic", subtask: "Read" }, priorKnowledge: "" });
  expect(executed).toBe(2);
  expect(fixedBudget.snapshot()).toMatchObject({ admitted: 1, remaining: 0 });
  expect(elasticBudget.snapshot()).toMatchObject({ admitted: 1, remaining: 0 });
  await bridge.createSocietyMemberRunner()!(fixedInput);
  expect(executed).toBe(5); // An unspecified budget remains unspecified.
});
