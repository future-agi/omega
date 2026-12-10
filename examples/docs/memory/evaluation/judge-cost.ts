/**
 * Price a judged run before it is sent: count the exact prompts, multiply by the runs, and refuse
 * the run when the estimate is above a ceiling. Nothing here calls a model.
 */
import {
  LOCOMO_JSCORE_SYSTEM_PROMPT,
  assertCostCeiling,
  estimateJudgeCost,
  locomoJScorePrompt,
  priceFor
} from "@omega/memory/eval";

/** 200 judge prompts: two questions, a hundred times each, with a 120-character stand-in answer. */
const prompts = Array.from({ length: 200 }, (_, index) =>
  index % 2 === 0
    ? locomoJScorePrompt("When did Maria start her new job?", "3 March 2023", "x".repeat(120))
    : locomoJScorePrompt("What does Tom's sister do?", "She is a nurse", "x".repeat(120))
);

export async function main() {
  const rates = { inputUsdPerMillion: 2, outputUsdPerMillion: 8 };
  const price = priceFor("my-judge-model", rates); // (1)
  const estimate = estimateJudgeCost({
    prompts,
    runs: 3, // (2)
    price,
    systemPrompt: LOCOMO_JSCORE_SYSTEM_PROMPT
  });
  const { calls, inputTokens, outputTokens, usd } = estimate;
  console.log(`${calls} calls, ${inputTokens} input and ${outputTokens} output tokens`);
  console.log(`estimated $${usd.toFixed(2)}`);
  for (const ceiling of [5, 1]) {
    try {
      assertCostCeiling(estimate, ceiling); // (3)
      console.log(`ceiling $${ceiling}: allowed`);
    } catch (error) {
      console.log(`ceiling $${ceiling}: ${(error as Error).message.split(" and ")[0]}`);
    }
  }
  return estimate;
}

if (process.argv[1] === import.meta.filename) await main();
