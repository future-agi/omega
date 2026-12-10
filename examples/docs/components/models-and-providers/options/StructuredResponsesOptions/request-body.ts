// The OpenAI Responses API with request fields set: storage, labels, reasoning effort, verbosity,
// an output cap and serial tool calls. `openai:` strings build this provider with none of them set.
import { runAgent, structuredResponsesModel } from "@omega/core";

// A reasoning model your OpenAI account can use.
const REASONING_MODEL = process.env.OPENAI_REASONING_MODEL ?? "your-reasoning-model";

export async function main() {
  const openai = structuredResponsesModel({
    id: "openai-reasoning", // (1)
    baseUrl: "https://api.openai.com/v1", // (2)
    model: REASONING_MODEL,
    apiKey: process.env.OPENAI_API_KEY ?? "",
    store: false, // (3)
    metadata: { team: "support" }, // (4)
    reasoningEffort: "low", // (5)
    verbosity: "low", // (6)
    maxOutputTokens: 2048, // (7)
    parallelToolCalls: false // (8)
  });
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: openai.id },
    "What is the capital of Portugal?",
    { providers: [openai] }
  );
}

if (process.argv[1] === import.meta.filename) await main();
