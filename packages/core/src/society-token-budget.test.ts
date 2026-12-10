import { describe, expect, it } from "vitest";
import {
  createSocietyTokenBudget,
  SocietyTokenBudgetExceededError,
  tokenBudgetedModelProvider,
} from "./society-token-budget.js";
import { OMEGA_MODEL_PROVIDER_SPEND_BINDING, type ModelProvider, type ModelRequest, type ModelStreamEvent } from "./types.js";

const request = {
  agent: { id: "worker", name: "Worker", instructions: "", model: "m" },
  messages: [{ role: "user", content: "x".repeat(400) }],
  tools: [],
} as unknown as ModelRequest;

describe("tokenBudgetedModelProvider", () => {
  it("counts reported usage and refuses the next call once the budget is spent", async () => {
    const budget = createSocietyTokenBudget(50);
    const provider = tokenBudgetedModelProvider({ id: "p", supports: ["text"],
      generate: async () => ({ content: "ok", usage: { inputTokens: 30, outputTokens: 25 } }) }, budget);
    await provider.generate(request);
    expect(budget.used()).toBe(55);
    expect(budget.blockReason()).toBe("tokens:50");
    await expect(provider.generate(request)).rejects.toBeInstanceOf(SocietyTokenBudgetExceededError);
  });

  it("estimates a call with no usage unless the provider is free", async () => {
    const paid = createSocietyTokenBudget(10_000);
    await tokenBudgetedModelProvider({ id: "p", supports: ["text"], generate: async () => ({ content: "y".repeat(40) }) }, paid)
      .generate(request);
    expect(paid.used()).toBe(100 + 10);
    const free = createSocietyTokenBudget(10_000);
    await tokenBudgetedModelProvider({ id: "f", supports: ["text"], billing: "free",
      generate: async () => ({ content: "y".repeat(40) }) }, free).generate(request);
    expect(free.used()).toBe(0);
  });

  it("counts a streamed call from its completed response", async () => {
    const budget = createSocietyTokenBudget(1_000);
    const events: ModelStreamEvent[] = [
      { kind: "model.stream.delta", content: "partial" },
      { kind: "model.stream.completed", response: { content: "partial", usage: { totalTokens: 42 } } },
    ];
    const provider = tokenBudgetedModelProvider({ id: "s", supports: ["text"], generate: async () => ({ content: "" }),
      async *stream() { yield* events; } }, budget);
    const seen: string[] = [];
    for await (const event of provider.stream!(request)) seen.push(event.kind);
    expect(seen).toEqual(["model.stream.delta", "model.stream.completed"]);
    expect(budget.used()).toBe(42);
  });

  it("keeps the provider's spend-ledger binding and declaration", () => {
    const binding = { protocol: "binding" } as unknown as NonNullable<ModelProvider[typeof OMEGA_MODEL_PROVIDER_SPEND_BINDING]>;
    const inner: ModelProvider = { id: "bound", supports: ["text"], billing: "paid",
      [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: binding, generate: async () => ({ content: "" }) };
    const wrapped = tokenBudgetedModelProvider(inner, createSocietyTokenBudget(1));
    expect(wrapped[OMEGA_MODEL_PROVIDER_SPEND_BINDING]).toBe(binding);
    expect(wrapped.id).toBe("bound");
    expect(wrapped.billing).toBe("paid");
  });
});
