// A reply cut by the output cap is charged what the vendor reported, not the reservation it was sent with.
import { describe, expect, it } from "vitest";
import { createSpendBudgetedModelProvider, createSpendBudgetLedger } from "./spend-budget.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

const PRICE = { "cut-model": { inputPerMillionUsd: 1_000_000, outputPerMillionUsd: 1_000_000 } };
const usage = { inputTokens: 12, outputTokens: 30, totalTokens: 42 };

function cutProvider(): ModelProvider {
  const response: ModelResponse = { content: "a long answer that the cap cut o", usage };
  return {
    id: "cut-model",
    supports: ["text"],
    honorsMaxOutputTokens: true,
    billing: "paid",
    hardBudget: { estimateInputTokens: () => 548 },
    async generate(_request: ModelRequest) { return response; },
    async *stream(): AsyncIterable<ModelStreamEvent> {
      yield { kind: "model.stream.completed", response };
    }
  } as ModelProvider;
}

describe("a budget-capped, truncated reply", () => {
  for (const mode of ["generate", "stream"] as const) {
    it(`is charged the usage the vendor reported (${mode}), not the reservation`, async () => {
      const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 5000, reserveOutputTokens: 30, priceTable: PRICE } });
      const provider = createSpendBudgetedModelProvider(cutProvider(), ledger);
      const request = { agent: { name: "a", instructions: "x", model: "cut-model" }, messages: [{ role: "user", content: "hi" }] } as unknown as ModelRequest;
      if (mode === "generate") await provider.generate(request);
      else for await (const _event of provider.stream!(request)) { /* drain */ }
      const spent = ledger.snapshot();
      expect(spent.inputTokens).toBe(12); // the estimate said 548
      expect(spent.outputTokens).toBe(30);
      expect(ledger.reservedSnapshot().totalTokens).toBe(0);
    });
  }
});
