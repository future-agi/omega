// A Responses-compatible endpoint that accepts less than OpenAI's: no temperature, no output cap, no
// `tool_choice: "none"`, no original image detail, and streaming only. Declare what it lacks, and the
// provider leaves those fields out (or refuses a request that needs them) instead of sending them.
import { runAgent, structuredResponsesModel } from "@omega/core";

export async function main() {
  const gateway = structuredResponsesModel({
    id: "responses-gateway",
    baseUrl: "https://responses.internal.example/v1",
    model: "qwen2.5-7b-instruct",
    supportsTemperature: false, // (1)
    honorsMaxOutputTokens: false, // (2)
    supportsToolChoiceNone: false, // (3)
    supportsOriginalImageDetail: false, // (4)
    requireStream: true // (5)
  });
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: gateway.id },
    "What is the capital of Portugal?",
    { providers: [gateway], streaming: "off" }
  );
}

if (process.argv[1] === import.meta.filename) await main();
