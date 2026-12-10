// Model parameters on integrations/models/mistral: the request fields the prefix does not set, on a
// provider built for Mistral's endpoint with chatCompletionsModel, under a spend budget.
import { agent, chatCompletionsModel, runAgent } from "@omega/core";

export async function main(timeoutMs = 60_000) {
  const mistral = chatCompletionsModel({
    id: "mistral", // (1)
    baseUrl: "https://api.mistral.ai/v1", // (2)
    model: "mistral-large-latest",
    apiKey: process.env.MISTRAL_API_KEY ?? "", // (3)
    timeoutMs // (4)
  });
  const helper = agent({
    name: "Helper",
    instructions: "Answer in one sentence.",
    model: mistral.id
  });
  return runAgent(
    { ...helper, spec: { ...helper.spec, temperature: 0.2 } }, // (5)
    "What is the capital of Portugal?",
    {
      providers: [mistral],
      spendBudget: {
        maxRunUsd: 0.05,
        reserveOutputTokens: 512, // (6)
        priceTable: { [mistral.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 4 } } // (7)
      }
    }
  );
}

if (process.argv[1] === import.meta.filename) await main();
