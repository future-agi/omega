// Model parameters on integrations/models/groq: the request fields the prefix does not set, on a
// provider built for Groq's endpoint with chatCompletionsModel, under a spend budget.
import { agent, chatCompletionsModel, runAgent } from "@omega/core";

export async function main(timeoutMs = 60_000) {
  const groq = chatCompletionsModel({
    id: "groq-reasoning", // (1)
    baseUrl: "https://api.groq.com/openai/v1", // (2)
    model: "openai/gpt-oss-120b",
    apiKey: process.env.GROQ_API_KEY ?? "", // (3)
    reasoningEffort: "low", // (4)
    timeoutMs // (5)
  });
  const helper = agent({
    name: "Helper",
    instructions: "Answer in one sentence.",
    model: groq.id
  });
  return runAgent(
    { ...helper, spec: { ...helper.spec, temperature: 0.2 } }, // (6)
    "What is the capital of Portugal?",
    {
      providers: [groq],
      spendBudget: {
        maxRunUsd: 0.05,
        reserveOutputTokens: 512, // (7)
        priceTable: { [groq.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 4 } } // (8)
      }
    }
  );
}

if (process.argv[1] === import.meta.filename) await main();
