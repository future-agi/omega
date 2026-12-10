import { describe, expect, it } from "vitest";
import { createAgentMemoryRecall } from "./agent-memory-recall.js";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { createRunCappedModelProvider, createSpendBudgetedModelProvider, createSpendBudgetLedger,
  generateModelWithFailureProvenance } from "./spend-budget.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const agent = { id: "a", name: "A", model: "host", instructions: "Recall." };
const request: ModelRequest = { agent, messages: [{ role: "user", content: "orbit" }], tools: [], modalities: ["text"], maxOutputTokens: 2048 };
const base: Omit<ModelProvider, "generate"> = { id: "host", supports: ["text"], billing: "free", billingSource: "managed",
  honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 10 },
  route: { providerId: "fixture", endpointId: "fixture", modelId: "fixture" } };

describe("Route B fields and call-local selector receipts", () => {
  it("preserves funding, route and gateway response evidence through both ledgers and selector observation", async () => {
    const gatewayEvidence = Object.freeze({ dispatched: true as const, requestId: "FAKE-1", clientRequestId: "FAKE-2" });
    const response: ModelResponse = { content: "[m4] [m1]", gatewayEvidence, usage: { inputTokens: 10, outputTokens: 1 } };
    const physical: ModelProvider = { ...base, async generate() { return response; } };
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100000 } });
    const run = createSpendBudgetLedger({ policy: { maxRunTokens: 10000 } });
    const provider = createRunCappedModelProvider(createSpendBudgetedModelProvider(physical, shared), run);
    expect(provider.billingSource).toBe("managed"); expect(provider.route).toBe(physical.route);
    const seen: ModelResponse[] = [];
    const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (let i = 0; i < 4; i += 1) await memory.put({ scope: "workspace", workspaceId: "w", content: `orbit ${i}`, tags: [], importance: 0.5 });
    await createAgentMemoryRecall({ agent, provider, beforeDispatch: async () => (result) => { seen.push(result); } })!(memory,
      { text: "orbit", scopes: ["workspace"], workspaceId: "w", limit: 2 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.gatewayEvidence).toBe(gatewayEvidence);
    expect(shared.snapshot().totalTokens).toBe(11); expect(run.snapshot().totalTokens).toBe(11);
  });

  it("does not reuse a genuine prior refusal as proof on a different physical call", async () => {
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 1 } });
    const firstRun = createSpendBudgetLedger({ policy: { maxRunTokens: 10000 } });
    const physical: ModelProvider = { ...base, async generate() { return { content: "unreachable" }; } };
    let prior: unknown;
    try {
      await generateModelWithFailureProvenance(createRunCappedModelProvider(createSpendBudgetedModelProvider(physical, shared), firstRun), request);
    } catch (error) { prior = error; }
    expect(prior).toBeDefined(); expect(firstRun.snapshot().totalTokens).toBe(0);
    const nextRun = createSpendBudgetLedger({ policy: { maxRunTokens: 10000 } });
    const replay: ModelProvider = { ...base, async generate() { throw prior; } };
    await expect(generateModelWithFailureProvenance(createSpendBudgetedModelProvider(replay, nextRun), request)).rejects.toBe(prior);
    expect(nextRun.snapshot().totalTokens).toBe(2058);
  });

  it("does not trust a mutated wrapper generate method as an immediate ledger boundary", async () => {
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 1 } });
    const run = createSpendBudgetLedger({ policy: { maxRunTokens: 10000 } });
    const physical: ModelProvider = { ...base, async generate() { return { content: "unreachable" }; } };
    const inner = createSpendBudgetedModelProvider(physical, shared);
    const original = inner.generate.bind(inner);
    let physicalWork = 0;
    inner.generate = async (given) => {
      try { return await original(given); }
      catch (error) { physicalWork += 1; throw error; }
    };
    await expect(generateModelWithFailureProvenance(createRunCappedModelProvider(inner, run), request)).rejects.toBeDefined();
    expect(physicalWork).toBe(1);
    expect(run.snapshot().totalTokens).toBe(2058);
  });
});
