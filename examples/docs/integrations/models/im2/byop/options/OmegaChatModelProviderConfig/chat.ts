// createOmegaChatModelProvider on integrations/models/bring-your-own-provider-options: a team's
// OpenAI-compatible gateway as a packaged provider, with the descriptor its evidence carries.
import { runAgent } from "@omega/core";
import { createOmegaChatModelProvider, isOmegaChatModelProvider } from "@omega/model-chat-provider";

export async function main(apiKey: string) {
  const gateway = createOmegaChatModelProvider({
    id: "team-gateway", // (1)
    baseUrl: "https://llm.internal.example/v1", // (2)
    model: "qwen2.5-7b-instruct",
    apiKey,
    credentialRef: "TEAM_GATEWAY_KEY", // (3)
    supports: ["text"], // (4)
    packageId: "@acme/team-gateway", // (5)
    metadata: { team: "support" } // (6)
  });
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: gateway.id },
    "What is the capital of Portugal?",
    { providers: [gateway] }
  );
  return { isChat: isOmegaChatModelProvider(gateway), descriptor: gateway.descriptor, result };
}
