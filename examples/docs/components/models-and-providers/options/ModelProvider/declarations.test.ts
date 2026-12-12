// With the declarations, the budget prices the call at zero and sends the declared output limit as
// the call's cap. Without any one of them, the budget refuses the call before generate() runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OmegaSpendBudgetExceededError, runAgent, type ModelProvider } from "@omega/core";
import { main, rulesModel } from "./declarations.ts";

test("declared: the call runs with the declared output limit as its cap, at no cost", async () => {
  const seen: number[] = [];
  const result = await main(seen);
  assert.equal(result.content, "You asked: What is the capital of Portugal?");
  assert.deepEqual(seen, [2048]);
  assert.equal(result.usage?.costUsd, 0);
});

for (const [missing, message] of [
  ["honorsMaxOutputTokens", /does not declare provider-side maxOutputTokens enforcement/],
  ["hardBudget", /does not declare a provider-owned hard input-token estimator/],
  ["billing", /Paid model provider rules has no valid positive price-table entry/]
] as const) {
  test(`without ${missing}: refused before generate()`, async () => {
    const seen: number[] = [];
    const provider = { ...rulesModel(seen) } as Record<string, unknown>;
    delete provider[missing];
    await assert.rejects(
      runAgent({ name: "H", instructions: "Answer.", model: "rules" }, "hi", {
        providers: [provider as unknown as ModelProvider],
        spendBudget: { maxRunUsd: 1, maxRunTokens: 10_000 }
      }),
      (error: Error) => {
        assert.ok(error instanceof OmegaSpendBudgetExceededError);
        assert.equal(error.dimension, missing === "billing" ? "usd" : "capability");
        assert.match(error.message, message);
        return true;
      }
    );
    assert.deepEqual(seen, []);
  });
}
