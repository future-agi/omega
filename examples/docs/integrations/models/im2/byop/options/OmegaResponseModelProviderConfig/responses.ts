// createOmegaResponseModelProvider on integrations/models/bring-your-own-provider-options: an endpoint
// that speaks OpenAI's Responses API, as a packaged provider.
import { runAgent } from "@omega/core";
import {
  createOmegaResponseModelProvider,
  isOmegaResponseModelProvider
} from "@omega/model-response-provider";

export async function main(apiKey: string) {
  const responses = createOmegaResponseModelProvider({
    id: "team-responses", // (1)
    baseUrl: "https://llm.internal.example/v1", // (2)
    model: "qwen3-32b",
    apiKey,
    credentialRef: "TEAM_GATEWAY_KEY",
    store: false, // (3)
    metadata: { team: "support" }, // (4)
    maxOutputTokens: 800 // (5)
  });
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: responses.id },
    "What is the capital of Portugal?",
    { providers: [responses] }
  );
  const isResponses = isOmegaResponseModelProvider(responses);
  return { isResponses, descriptor: responses.descriptor, result };
}
