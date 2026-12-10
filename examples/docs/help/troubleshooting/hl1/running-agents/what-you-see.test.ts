// The running-agents page quotes these errors as a reader's terminal shows them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./what-you-see.ts";

test("each SDK failure on the page, with its code, reason or dimension", async () => {
  assert.equal(
    await main("empty-response"),
    "OmegaFinalResponseRequiredError: The model returned no user-visible content during turn 1.\n" +
      "code: OMEGA_FINAL_RESPONSE_REQUIRED   reason: empty_response\nmodel calls: 2"
  );
  assert.equal(
    await main("final-turn-tool"),
    "OmegaFinalResponseRequiredError: The model called a tool during the required final-response turn 3.\n" +
      "code: OMEGA_FINAL_RESPONSE_REQUIRED   reason: tool_call_during_finalization\nmodel calls: 4"
  );
  assert.equal(await main("json-invalid"), "OmegaStructuredOutputError: Structured output failed validation: $.capital is required");
  assert.match(
    await main("unpriced-budget"),
    /^OmegaSpendBudgetExceededError: Paid model provider openai:gpt-4o-mini has no valid positive price-table entry: .*Physical attempt refused before dispatch\.\ndimension: usd$/s
  );
  assert.equal(await main("aborted"), "AbortError: This operation was aborted");
});
