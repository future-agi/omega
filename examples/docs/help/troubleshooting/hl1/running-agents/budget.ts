import { runAgent } from "@omega/core";

export async function main() {
  const price = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 }; // your vendor's rates
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: "openai:gpt-4o-mini" },
    "What is the capital of Portugal?",
    { spendBudget: { maxRunUsd: 0.05, priceTable: { "openai:gpt-4o-mini": price } } } // (1)
  );
  return result.content;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
