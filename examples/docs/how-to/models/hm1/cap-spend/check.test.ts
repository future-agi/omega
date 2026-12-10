// Pins what the "Check that it works" command prints, line for line.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OmegaSpendBudgetExceededError } from "@omega/core";
import { ANSWER, main } from "./check.ts";

test("the check prints one answered run and one refused run, with the caps each request carried", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const [answered, refused] = await main();
  assert.equal((answered!.result as { content: string }).content, ANSWER);
  assert.ok(refused!.result instanceof OmegaSpendBudgetExceededError);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["cap $0.01:"],
    [`answer: ${ANSWER}`],
    ["spent: $0.000900"],
    ["requests sent: 2, max_output_tokens 372, 283"],
    ["cap $0.003:"],
    ["refused (usd): No output token fits the remaining USD budget $0.003000 before physical attempt on openai:gpt-4o-mini."],
    ["requests sent: 1, max_output_tokens 22"]
  ]);
});
