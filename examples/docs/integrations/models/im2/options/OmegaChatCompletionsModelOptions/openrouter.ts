// Model parameters on integrations/models/openrouter: the request fields the prefix does not set,
// on a provider built for OpenRouter's endpoint with chatCompletionsModel, under a spend budget.
import { agent, chatCompletionsModel, runAgent } from "@omega/core";

export async function main(timeoutMs = 60_000) {
  const openrouter = chatCompletionsModel({
    id: "openrouter-qwen", // (1)
    baseUrl: "https://openrouter.ai/api/v1", // (2)
    model: "qwen/qwen3-coder",
    apiKey: process.env.OPENROUTER_API_KEY ?? "", // (3)
    defaultHeaders: { "X-Title": "Support desk" }, // (4)
    timeoutMs // (5)
  });
  const helper = agent({
    name: "Helper",
    instructions: "Answer in one sentence.",
    model: openrouter.id
  });
  return runAgent(
    { ...helper, spec: { ...helper.spec, temperature: 0.2 } }, // (6)
    "What is the capital of Portugal?",
    {
      providers: [openrouter],
      spendBudget: {
        maxRunUsd: 0.05,
        reserveOutputTokens: 512, // (7)
        priceTable: { [openrouter.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 4 } } // (8)
      }
    }
  );
}

if (process.argv[1] === import.meta.filename) await main();
