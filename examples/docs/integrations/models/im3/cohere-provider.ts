// The provider example under "Options" on integrations/models/cohere: build the Cohere provider with
// options the cohere: prefix does not set, and run an agent on it.
import { createCohereChatProvider, runAgent } from "@omega/core";

export function cohereReasoning(apiKey = process.env.COHERE_API_KEY ?? "") {
  return createCohereChatProvider({
    model: "command-a-reasoning-08-2025",
    apiKey, // (1)
    thinking: { type: "enabled", tokenBudget: 2048 }, // (2)
    timeoutMs: 120_000 // (3)
  });
}

export async function main() {
  const cohere = cohereReasoning();
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: cohere.id }, // (4)
    "What is the capital of Portugal?",
    { providers: [cohere] }
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
